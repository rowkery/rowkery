//! Finds every row other programs write to a Postgres database between two
//! points in time, with a plain read-only login and nothing installed.
//!
//! At the start one session opens a transaction that only holds a snapshot:
//! no table is locked, so migrations and VACUUM run, but the server keeps
//! every old row version until it ends. A row version is new when it was
//! written by a transaction the snapshot can't see, and gone when such a
//! transaction deleted or replaced it. So a table is compared by reading
//! three things: old versions that were replaced or removed (through the
//! snapshot), new versions (as of now), and the old versions of those.
//! Rows only locked, by a foreign key check say, come up in the first and
//! are dropped when the same version is still there.
//!
//! What it can't see: which program wrote a row, a row's versions between
//! the first and the last, and rows added and removed again before any look
//! at them (the server's counters say how many there may have been).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

use futures::future::join_all;
use tokio_postgres::error::SqlState;
use tokio_postgres::types::ToSql;
use tokio_postgres::{Client, Row};

use super::{map_query_error, PostgresSession};
use crate::db::{DriverError, EngineKind};
use crate::recording::{
    clip, compare, report, ChangeKind, Origin, RecordedChange, RecordedColumn, RecordedTable,
    RecordingReport, TableState, Timed, TABLE_ROWS,
};

/// A server backend reports what it wrote to the counters at once, or this
/// much later when its connection then sits idle.
pub const COUNTERS_LAG: Duration = Duration::from_millis(10_500);

/// Always read while recording: the smallest tables, up to this many 8 KB
/// pages together (32 MB). A bigger one is read once its counters move.
const LIVE_PAGES: i64 = 4_096;
/// The biggest table read while recording (64 MB); past it, at Stop.
const LIVE_TABLE_PAGES: i64 = 8_192;
/// Always read at Stop: the smallest tables, up to 1 GB together.
const STOP_PAGES: i64 = 131_072;
/// Read in one transaction, so a migration waits for no more than these.
const CHUNK_PAGES: i64 = 32_768;
const CHUNK_TABLES: usize = 40;
/// The longest one statement may run while recording, and at Stop.
const LIVE_TIMEOUT: &str = "2s";
const STOP_TIMEOUT: &str = "60s";
/// Replaced or removed versions checked per table.
const GONE_ROWS: usize = 50_000;
/// While recording, no further table is started on after this long: what is
/// left waits for Stop.
const LIVE_BUDGET: Duration = Duration::from_secs(3);
/// The longest wait for a table another session has locked. Well under the
/// second after which Postgres looks for deadlocks, so if a migration and a
/// read ever wait on each other, it's the read that gives up.
const LOCK_TIMEOUT: &str = "250ms";
/// How far below the snapshot's newest transaction to look for savepoints
/// of one still open: they have numbers of their own that the snapshot
/// doesn't name.
const OPEN_BEFORE: i64 = 50_000;
/// The same, for the groups of transactions holding a row.
const GROUPS_BEFORE: u32 = 1_000;
/// Values longer than this come cut, with a hash of the whole.
const LONG_VALUE: usize = 8_192;

/// A table as the catalog has it.
#[derive(Clone, Debug)]
struct Facts {
    schema: String,
    name: String,
    /// Its file; TRUNCATE and a rewrite give it a new one.
    file: u32,
    /// What a rewrite changes besides the file.
    shape: String,
    pages: i64,
    readable: bool,
    /// Another session has it to itself, for a migration say.
    locked: bool,
    row_security: bool,
    columns: Vec<RecordedColumn>,
    /// Each column's number, which a rename leaves as it is.
    numbers: Vec<i16>,
    /// Places in `columns` of the primary key, else of a unique key that
    /// can't be NULL.
    key: Vec<usize>,
    /// Rows inserted, updated and deleted, as the server counts them.
    counts: [i64; 3],
}

impl Facts {
    /// The names `now` had when it was this.
    fn origin_of(&self, now: &Facts) -> Origin {
        let named = |n: &i16| {
            let place = self.numbers.iter().position(|was| was == n)?;
            Some(self.columns[place].name.clone())
        };
        Origin {
            schema: self.schema.clone(),
            name: self.name.clone(),
            columns: Some(now.numbers.iter().map(named).collect()),
        }
    }
}

/// What the last read of a table found.
struct Found {
    facts: Facts,
    state: TableState,
    changes: Vec<Timed>,
    more: u64,
    more_removed: bool,
    unseen: u64,
}

impl Found {
    fn new(facts: Facts, state: TableState) -> Self {
        Self {
            facts,
            state,
            changes: Vec::new(),
            more: 0,
            more_removed: false,
            unseen: 0,
        }
    }

    fn count(&self, kind: ChangeKind) -> i64 {
        let of = |c: &&Timed| c.change.kind == kind;
        self.changes.iter().filter(of).count() as i64
    }
}

/// When to read a table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Look {
    /// While recording.
    Live,
    /// At Stop.
    Stop,
    /// After Stop: only what the counters say moved since.
    Late,
}

/// A replaced or removed version.
struct Gone {
    key: Vec<String>,
    xmin: u32,
    by: u32,
    statement: i64,
}

/// A row version read whole.
struct Version {
    key: Vec<String>,
    xmin: u32,
    statement: i64,
    row: Vec<Option<String>>,
}

/// Starts a transaction that sees one moment, its first statement's.
const AS_OF_NOW: &str = "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY";
/// Keeps the server from ending one that only waits.
const NO_TIMEOUTS: &str = "SELECT set_config(name, '0', true) FROM pg_catalog.pg_settings
     WHERE name IN ('idle_in_transaction_session_timeout', 'transaction_timeout')";

/// Where tables are read as they were, and as they are. While recording both
/// are the reading session, in a transaction for each read; from Stop on
/// they are the two sessions that hold those moments.
struct Sides<'a> {
    old: &'a PostgresSession,
    now: &'a PostgresSession,
}

impl Sides<'_> {
    fn old(&self, snapshot: &str, look: Look) -> Side<'_> {
        let begin = format!("{AS_OF_NOW}; SET TRANSACTION SNAPSHOT '{snapshot}'");
        Side::new(&self.old.client, begin, look)
    }

    fn now(&self, look: Look) -> Side<'_> {
        Side::new(&self.now.client, AS_OF_NOW.into(), look)
    }
}

/// One session, and how a read on it begins and ends. Ending it lets go of
/// its table locks: a rollback does, to a savepoint too, which keeps the
/// moment the transaction around it holds.
struct Side<'a> {
    client: &'a Client,
    begin: String,
    end: &'static str,
}

impl<'a> Side<'a> {
    fn new(client: &'a Client, begin: String, look: Look) -> Self {
        let (begin, end, limit) = match look {
            Look::Live => (begin, "ROLLBACK", LIVE_TIMEOUT),
            _ => (
                "SAVEPOINT rowkery_read".into(),
                "ROLLBACK TO rowkery_read; RELEASE rowkery_read",
                STOP_TIMEOUT,
            ),
        };
        let limits = format!(
            "SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'; SET LOCAL statement_timeout = '{limit}'"
        );
        Self {
            client,
            begin: format!("{begin}; {limits}"),
            end,
        }
    }

    /// Runs one read of several tables. On an error, which of them it was,
    /// if it was one of them.
    async fn read<T>(
        &self,
        work: impl AsyncFnOnce(&Client) -> Vec<Result<T, tokio_postgres::Error>>,
    ) -> Result<Vec<T>, (Option<usize>, tokio_postgres::Error)> {
        let failed = |e| (None, e);
        self.client
            .batch_execute(&self.begin)
            .await
            .map_err(failed)?;
        let read = every(work(self.client).await);
        self.client.batch_execute(self.end).await.map_err(failed)?;
        read
    }
}

pub struct Recorder {
    snapshot: String,
    /// The first transaction number the snapshot can't see.
    first: u32,
    /// Transactions and savepoints open when recording started.
    open: String,
    /// Groups of transactions holding a row are looked into from this id on.
    multi: u32,
    started: Instant,
    /// How far transaction numbers had got, and when that was seen.
    ticks: Vec<(u32, u64)>,
    /// The last snapshot a tick saw, and when it was new.
    seen: (String, Instant),
    counting: bool,
    base: HashMap<u32, Facts>,
    found: BTreeMap<u32, Found>,
    /// Tables read at Stop.
    read_at_stop: HashSet<u32>,
}

impl Recorder {
    /// Starts recording. `hold` keeps the snapshot and must stay as it is,
    /// unused, until the recording ends; `reader` does the reading.
    pub async fn start(
        hold: &PostgresSession,
        reader: &PostgresSession,
    ) -> Result<Self, DriverError> {
        // Before the snapshot: a table that moves in between is read.
        let base = facts(reader).await?;
        let failed = |e: tokio_postgres::Error| query_error(hold, &e);
        hold.client
            .batch_execute(&format!("{AS_OF_NOW}; {NO_TIMEOUTS}"))
            .await
            .map_err(failed)?;
        let row = hold
            .client
            .query_one(
                "SELECT pg_export_snapshot(), txid_current_snapshot()::text,
                        mxid_age('1'::xid), mxid_age(d.datminmxid), current_setting('track_counts')::bool
                   FROM pg_catalog.pg_database d WHERE d.datname = current_database()",
                &[],
            )
            .await
            .map_err(failed)?;
        let seen: String = row.get(1);
        let mut parts = seen.split(':');
        let mut number = || parts.next().and_then(|p| p.parse::<i64>().ok());
        let (Some(oldest), Some(next)) = (number(), number()) else {
            return Err(DriverError::Message(format!(
                "Unexpected snapshot from the server: {seen}"
            )));
        };
        let mut open: HashSet<u32> = parts
            .next()
            .unwrap_or_default()
            .split(',')
            .filter_map(|x| x.parse::<i64>().ok())
            .map(|x| x as u32)
            .collect();
        // The next group id. With a transaction open, a row it holds may be
        // in an older group; ones the server has forgotten can't be asked for.
        let mut multi = (row.get::<_, i32>(2) as u32).wrapping_add(1);
        if !open.is_empty() {
            let savepoints = "SELECT x FROM generate_series($1::int8, $2::int8 - 1) x
                               WHERE txid_status(x) = 'in progress'";
            let from = oldest.max(next - OPEN_BEFORE);
            let rows = hold.client.query(savepoints, &[&from, &next]).await;
            let rows = rows.map_err(failed)?;
            open.extend(rows.iter().map(|r| r.get::<_, i64>(0) as u32));
            multi = multi.wrapping_sub(GROUPS_BEFORE.min(row.get::<_, i32>(3).max(0) as u32));
        }
        let open: Vec<String> = open.iter().map(u32::to_string).collect();
        Ok(Self {
            snapshot: row.get(0),
            first: next as u32,
            open: open.join(","),
            multi,
            started: Instant::now(),
            ticks: vec![(next as u32, 0)],
            counting: row.get(4),
            base,
            found: BTreeMap::new(),
            read_at_stop: HashSet::new(),
            seen: (seen, Instant::now()),
        })
    }

    /// Since the recording started.
    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// Since a transaction that writes was last seen to begin or end, in
    /// any database of the server.
    pub fn quiet_for(&self) -> Duration {
        self.seen.1.elapsed()
    }

    /// Notes how far transaction numbers have got, so each write can be
    /// timed; true when a transaction began or ended since the last tick.
    pub async fn tick(&mut self, reader: &PostgresSession) -> Result<bool, DriverError> {
        let sql = "SELECT s::text, txid_snapshot_xmax(s) FROM txid_current_snapshot() s";
        let row = reader
            .client
            .query_one(sql, &[])
            .await
            .map_err(|e| query_error(reader, &e))?;
        let (seen, next): (String, i64) = (row.get(0), row.get(1));
        if self.seen.0 == seen {
            return Ok(false);
        }
        self.seen = (seen, Instant::now());
        if self.ticks.last().is_none_or(|t| t.0 != next as u32) {
            let at_ms = self.elapsed().as_millis() as u64;
            self.ticks.push((next as u32, at_ms));
        }
        Ok(true)
    }

    /// Reads the small tables, and those the counters say were written to.
    /// It may be dropped halfway: `finish` starts clean.
    pub async fn look(&mut self, reader: &PostgresSession) -> Result<(), DriverError> {
        let sides = Sides {
            old: reader,
            now: reader,
        };
        self.pass(&sides, Look::Live).await
    }

    /// The read at Stop: every table but the big ones whose counters didn't
    /// move, as of this moment. From here on `reader` holds that moment as
    /// `hold` holds the start, so nothing written later is reported.
    pub async fn finish(
        &mut self,
        hold: &PostgresSession,
        reader: &PostgresSession,
    ) -> Result<(), DriverError> {
        let failed = |e: tokio_postgres::Error| query_error(reader, &e);
        // A look dropped halfway left its transaction open.
        let _ = reader.client.batch_execute("ROLLBACK").await;
        self.tick(reader).await?;
        reader
            .client
            .batch_execute(&format!("{AS_OF_NOW}; {NO_TIMEOUTS}"))
            .await
            .map_err(failed)?;
        let sides = Sides {
            old: hold,
            now: reader,
        };
        self.pass(&sides, Look::Stop).await
    }

    /// [`COUNTERS_LAG`] after the last write, with the sessions as `finish`
    /// left them: reads the big tables whose counters moved only now, and
    /// counts what no look caught.
    pub async fn finish_late(
        &mut self,
        hold: &PostgresSession,
        reader: &PostgresSession,
    ) -> Result<(), DriverError> {
        let sides = Sides {
            old: hold,
            now: reader,
        };
        self.pass(&sides, Look::Late).await
    }

    /// What was found so far.
    pub fn report(&self) -> RecordingReport {
        let mut tables = Vec::new();
        let mut changes = Vec::new();
        for (oid, found) in &self.found {
            let quiet = matches!(found.state, TableState::Compared | TableState::Created)
                && found.unseen == 0
                && found.more == 0
                && !found.more_removed;
            if quiet && found.changes.is_empty() {
                continue;
            }
            let place = tables.len();
            changes.extend(found.changes.iter().cloned().map(|mut c| {
                c.change.table = place;
                c
            }));
            tables.push(RecordedTable {
                schema: found.facts.schema.clone(),
                name: found.facts.name.clone(),
                columns: found.facts.columns.clone(),
                key: found.facts.key.clone(),
                state: found.state.clone(),
                more: found.more,
                more_removed: found.more_removed,
                unseen: found.unseen,
                row_security: found.facts.row_security,
                origin: self.base.get(oid).map(|was| was.origin_of(&found.facts)),
            });
        }
        report(tables, changes)
    }

    async fn pass(&mut self, sides: &Sides<'_>, look: Look) -> Result<(), DriverError> {
        let from = Instant::now();
        let now = facts(sides.now).await?;
        for (oid, was) in &self.base {
            if !now.contains_key(oid) {
                let found = self
                    .found
                    .entry(*oid)
                    .or_insert_with(|| Found::new(was.clone(), TableState::Dropped));
                found.state = TableState::Dropped;
            }
        }
        // Made and dropped again while recording: as if it never was.
        self.found
            .retain(|oid, _| now.contains_key(oid) || self.base.contains_key(oid));

        let mut chosen = self.choose(&now, look);
        while !chosen.is_empty() {
            if look == Look::Live && from.elapsed() > LIVE_BUDGET {
                for oid in chosen {
                    self.at_stop(oid, &now[&oid]);
                }
                break;
            }
            let mut pages = 0;
            let alone = now[&chosen[0]].locked;
            let fits = |oid: &&u32| {
                pages += now[*oid].pages;
                pages <= CHUNK_PAGES && !now[*oid].locked
            };
            let n = chosen.iter().take(CHUNK_TABLES).take_while(fits).count();
            let n = if alone { 1 } else { n.max(1) };
            let chunk: Vec<u32> = chosen.drain(..n).collect();
            self.read_chunk(sides, &now, chunk, look).await?;
        }
        if look != Look::Live {
            self.count_unseen(&now);
        }
        Ok(())
    }

    /// The table is new, or its counters or its file say it was written to.
    fn moved(&self, oid: u32, now: &Facts) -> bool {
        let base = self.base.get(&oid);
        base.is_none_or(|b| b.counts != now.counts || b.file != now.file)
    }

    /// Says why a table isn't read, keeping what was found in it before.
    fn mark(&mut self, oid: u32, facts: &Facts, state: TableState) {
        let new = || Found::new(facts.clone(), state.clone());
        self.found.entry(oid).or_insert_with(new).state = state.clone();
    }

    /// A table left for Stop, if it was written to.
    fn at_stop(&mut self, oid: u32, facts: &Facts) {
        if self.moved(oid, facts) {
            self.mark(oid, facts, TableState::AtStop);
        }
    }

    /// The tables to read, smallest first and locked ones last.
    fn choose(&mut self, now: &HashMap<u32, Facts>, look: Look) -> Vec<u32> {
        let mut all: Vec<(&u32, &Facts)> = now.iter().collect();
        all.sort_by_key(|(oid, f)| (f.locked, f.pages, **oid));
        let always = match look {
            Look::Live => LIVE_PAGES,
            Look::Stop => STOP_PAGES,
            Look::Late => 0,
        };
        let mut chosen = Vec::new();
        let mut pages = 0;
        for (oid, facts) in all {
            let moved = self.moved(*oid, facts);
            pages += facts.pages;
            let small = pages <= always;
            if !(moved || small || (!self.counting && look == Look::Stop)) {
                continue;
            }
            let too_big = !small && facts.pages > LIVE_TABLE_PAGES;
            if !facts.readable {
                if moved {
                    let message = "Your login can't read this table".into();
                    self.mark(*oid, facts, TableState::Unread { message });
                }
            } else if look == Look::Live && (too_big || facts.locked) {
                self.at_stop(*oid, facts);
            } else if look != Look::Late || !self.read_at_stop.contains(oid) {
                chosen.push(*oid);
            }
        }
        chosen
    }

    /// Reads `chunk`; a table that fails is reported and left out, and the
    /// rest are read again without it.
    async fn read_chunk(
        &mut self,
        sides: &Sides<'_>,
        now: &HashMap<u32, Facts>,
        mut chunk: Vec<u32>,
        look: Look,
    ) -> Result<(), DriverError> {
        while !chunk.is_empty() {
            match self.compare_tables(sides, now, &chunk, look).await {
                Ok(read) => {
                    for (oid, found) in chunk.into_iter().zip(read) {
                        self.keep(oid, found);
                        if look != Look::Live {
                            self.read_at_stop.insert(oid);
                        }
                    }
                    return Ok(());
                }
                Err((at, error)) => {
                    let gone = sides.old.is_closed() || sides.now.is_closed();
                    let Some(at) = at.filter(|_| !gone) else {
                        return Err(query_error(sides.now, &error));
                    };
                    // Too slow, locked, or changed under us: at Stop it's
                    // read again.
                    let oid = chunk.remove(at);
                    let facts = &now[&oid];
                    if look == Look::Live {
                        self.at_stop(oid, facts);
                    } else {
                        let message = unread(sides.now, &error);
                        self.mark(oid, facts, TableState::Unread { message });
                    }
                }
            }
        }
        Ok(())
    }

    /// Replaces what was known of a table. A row seen added by an earlier
    /// look that is no longer there came and went.
    fn keep(&mut self, oid: u32, mut found: Found) {
        let Some(mut before) = self.found.remove(&oid) else {
            self.found.insert(oid, found);
            return;
        };
        if found.state == TableState::Rebuilt {
            // What the earlier looks saw is all there is.
            before.state = found.state;
            self.found.insert(oid, before);
            return;
        }
        let same =
            before.facts.columns == found.facts.columns && before.facts.key == found.facts.key;
        if !found.facts.key.is_empty() && found.more == 0 && same {
            let key = |c: &Timed| -> Vec<Option<String>> {
                let at = |i: &usize| c.change.row[*i].clone();
                found.facts.key.iter().map(at).collect()
            };
            let there: HashSet<_> = found.changes.iter().map(key).collect();
            let gone: Vec<Timed> = before
                .changes
                .into_iter()
                .filter(|c| {
                    matches!(c.change.kind, ChangeKind::Added | ChangeKind::CameAndWent)
                        && !there.contains(&key(c))
                })
                .map(|mut c| {
                    c.change.kind = ChangeKind::CameAndWent;
                    c
                })
                .take(TABLE_ROWS)
                .collect();
            found.changes.extend(gone);
        }
        self.found.insert(oid, found);
    }

    /// The most rows added and removed again that no look saw: the server
    /// counted them, and nothing found accounts for them.
    fn count_unseen(&mut self, now: &HashMap<u32, Facts>) {
        for (oid, found) in &mut self.found {
            let Some(facts) = now.get(oid) else {
                continue;
            };
            let base = self.base.get(oid).map_or([0; 3], |b| b.counts);
            let went = found.count(ChangeKind::CameAndWent);
            let added = facts.counts[0] - base[0] - found.count(ChangeKind::Added) - went;
            let removed = facts.counts[2] - base[2] - found.count(ChangeKind::Removed) - went;
            let compared = matches!(found.state, TableState::Compared | TableState::Created);
            found.unseen = if compared && found.more == 0 && !found.more_removed {
                added.min(removed).max(0) as u64
            } else {
                0
            };
        }
    }

    /// Compares tables with how they were, letting go of their locks between
    /// three short reads: the old versions replaced or removed, then the new
    /// ones, then what the new ones were. On an error, which table it was.
    async fn compare_tables(
        &self,
        sides: &Sides<'_>,
        now: &HashMap<u32, Facts>,
        chunk: &[u32],
        look: Look,
    ) -> Result<Vec<Found>, (Option<usize>, tokio_postgres::Error)> {
        let tables: Vec<&Facts> = chunk.iter().map(|oid| &now[oid]).collect();
        let (then, today) = (sides.old(&self.snapshot, look), sides.now(look));
        let gone = then
            .read(async |client| {
                let each = chunk.iter().zip(&tables);
                join_all(each.map(|(oid, table)| self.gone(client, table, self.base.get(oid))))
                    .await
            })
            .await?;
        let fresh = today
            .read(async |client| {
                let each = tables.iter().zip(&gone);
                join_all(each.map(async |(table, (gone, state))| {
                    // Every row looks new, and none is known to be.
                    if *state == TableState::Rebuilt {
                        return Ok((Vec::new(), 0, HashSet::new()));
                    }
                    let (new, more) = self.fresh(client, table).await?;
                    Ok((new, more, still_there(client, table, gone).await?))
                }))
                .await
            })
            .await?;

        // Only rows that need their old values are read again.
        let mut wanted: Vec<Vec<Vec<String>>> = Vec::new();
        for ((gone, _), (new, _, there)) in gone.iter().zip(&fresh) {
            let mut keys: Vec<Vec<String>> = new.iter().map(|v| v.key.clone()).collect();
            let known: HashSet<&Vec<String>> = new.iter().map(|v| &v.key).collect();
            let removed = (0..gone.len())
                .filter(|i| !there.contains(i) && !known.contains(&gone[*i].key))
                .take(TABLE_ROWS)
                .map(|i| gone[i].key.clone());
            keys.extend(removed);
            wanted.push(keys);
        }
        let was = then
            .read(async |client| {
                let each = tables.iter().zip(&wanted);
                join_all(each.map(|(table, keys)| by_key(client, table, keys))).await
            })
            .await?;

        let read = tables.iter().zip(gone).zip(fresh).zip(was);
        Ok(read
            .map(|(((table, (gone, state)), (new, more, there)), was)| {
                let mut found = Found::new((*table).clone(), state);
                found.more = more;
                found.more_removed = gone.len() >= GONE_ROWS;
                self.changes(&mut found, gone, new, there, was);
                found
            })
            .collect())
    }

    /// Puts a table's old and new versions together.
    fn changes(
        &self,
        found: &mut Found,
        gone: Vec<Gone>,
        new: Vec<Version>,
        there: HashSet<usize>,
        was: Vec<Version>,
    ) {
        let mut was: HashMap<Vec<String>, Version> =
            was.into_iter().map(|v| (v.key.clone(), v)).collect();
        let mut listed = HashSet::new();
        for version in new {
            let old = was.remove(&version.key);
            listed.insert(version.key);
            // The snapshot could see this version: nothing wrote it since.
            if old.as_ref().is_some_and(|o| o.xmin == version.xmin) {
                continue;
            }
            let (kind, (row, was)) = match old {
                Some(old) => (ChangeKind::Changed, compare(old.row, version.row)),
                None => (ChangeKind::Added, (clip(version.row), Vec::new())),
            };
            found
                .changes
                .push(self.timed(version.xmin, version.statement, kind, row, was));
        }
        for (i, gone) in gone.into_iter().enumerate() {
            if there.contains(&i) || listed.contains(&gone.key) {
                continue;
            }
            match was.remove(&gone.key) {
                Some(old) => found.changes.push(self.timed(
                    gone.by,
                    gone.statement,
                    ChangeKind::Removed,
                    clip(old.row),
                    Vec::new(),
                )),
                None => found.more += 1,
            }
        }
    }

    fn timed(
        &self,
        by: u32,
        statement: i64,
        kind: ChangeKind,
        row: Vec<Option<String>>,
        was: Vec<crate::recording::OldValue>,
    ) -> Timed {
        let (at_ms, order) = self.written(by);
        Timed {
            at_ms,
            order: (order, statement),
            change: RecordedChange {
                table: 0,
                kind,
                row,
                was,
            },
        }
    }

    /// When transaction `by` first wrote: the first tick that saw its number
    /// taken. One open before the recording counts from its start.
    fn written(&self, by: u32) -> (u64, i64) {
        let after = |x: u32| i64::from(x.wrapping_sub(self.first) as i32);
        let order = after(by);
        let at = self
            .ticks
            .partition_point(|(next, _)| after(*next) <= order);
        let unseen = || self.elapsed().as_millis() as u64;
        (self.ticks.get(at).map_or_else(unseen, |t| t.1), order)
    }

    /// Old versions a later transaction replaced, removed or locked, and
    /// what to make of the table when its file changed.
    async fn gone(
        &self,
        client: &Client,
        table: &Facts,
        base: Option<&Facts>,
    ) -> Result<(Vec<Gone>, TableState), tokio_postgres::Error> {
        let rel = table.rel();
        if let Some(base) = base.filter(|b| b.file != table.file) {
            let any = format!("SELECT EXISTS (SELECT 1 FROM ONLY {rel})");
            // VACUUM FULL and CLUSTER keep old versions, and so the snapshot.
            if !client.query_one(&any, &[]).await?.get::<_, bool>(0) {
                let state = if base.shape == table.shape {
                    TableState::Emptied
                } else {
                    TableState::Rebuilt
                };
                return Ok((Vec::new(), state));
            }
            if table.key.is_empty() {
                return Ok((Vec::new(), TableState::Rebuilt));
            }
        }
        let state = match base {
            Some(_) => TableState::Compared,
            None => TableState::Created,
        };
        // A version locked and then removed carries the id of a group of
        // transactions instead of one.
        let group = format!(
            "mxid_age(t.xmax) BETWEEN 1 AND mxid_age('{}'::xid)",
            self.multi
        );
        let sql = format!(
            "SELECT {keys}, t.xmin::text,
                    CASE WHEN {group} THEN coalesce(
                        (SELECT m.xid::text FROM pg_get_multixact_members(t.xmax) m
                          WHERE m.mode IN ('nokeyupd', 'upd') LIMIT 1), t.xmax::text)
                         ELSE t.xmax::text END,
                    t.cmax::text
               FROM ONLY {rel} t
              WHERE t.xmax <> '0'::xid AND ({since} OR {group})
              LIMIT {GONE_ROWS}",
            keys = table.key_texts(),
            since = self.since("t.xmax"),
        );
        let width = table.key.len().max(1);
        let rows = client.query(&sql, &[]).await?;
        let gone = rows.iter().map(|row| Gone {
            key: key_of(row, 0, width),
            xmin: number(row, width),
            by: number(row, width + 1),
            statement: i64::from(number(row, width + 2)),
        });
        Ok((gone.collect(), state))
    }

    /// Versions written since the start, whole, and how many more there are.
    async fn fresh(
        &self,
        client: &Client,
        table: &Facts,
    ) -> Result<(Vec<Version>, u64), tokio_postgres::Error> {
        let since = self.since("t.xmin");
        let rel = table.rel();
        let sql = format!(
            "SELECT {}, t.xmin::text, t.cmin::text{} FROM ONLY {rel} t WHERE {since} LIMIT {}",
            table.key_texts(),
            table.values(),
            TABLE_ROWS + 1,
        );
        let mut rows = client.query(&sql, &[]).await?;
        let mut more = 0;
        if rows.len() > TABLE_ROWS {
            rows.truncate(TABLE_ROWS);
            let count = format!("SELECT count(*) FROM ONLY {rel} t WHERE {since}");
            let all: i64 = client.query_one(&count, &[]).await?.get(0);
            more = (all as u64).saturating_sub(TABLE_ROWS as u64);
        }
        Ok((rows.iter().map(|r| version(table, r, 0)).collect(), more))
    }

    /// `column` holds a transaction the snapshot can't see.
    fn since(&self, column: &str) -> String {
        let recent = format!("age({column}) BETWEEN 0 AND age('{}'::xid)", self.first);
        if self.open.is_empty() {
            recent
        } else {
            format!("{recent} OR {column} = ANY ('{{{}}}'::xid[])", self.open)
        }
    }
}

fn quote_ident(name: &str) -> String {
    crate::db::quote_ident(EngineKind::Postgres, name)
}

impl Facts {
    fn rel(&self) -> String {
        format!("{}.{}", quote_ident(&self.schema), quote_ident(&self.name))
    }

    /// What names a row: its key's values, or without a key its place on
    /// disk, which old versions keep while the snapshot is held.
    fn key_texts(&self) -> String {
        if self.key.is_empty() {
            return "t.ctid::text".into();
        }
        let text = |i: &usize| format!("t.{}::text", quote_ident(&self.columns[*i].name));
        self.key.iter().map(text).collect::<Vec<_>>().join(", ")
    }

    /// Every column as text, each after a comma. A very long one comes cut,
    /// with a hash to tell two of them apart.
    fn values(&self) -> String {
        self.columns
            .iter()
            .map(|c| {
                let name = quote_ident(&c.name);
                if SHORT_TYPES.contains(&c.type_name.as_str()) {
                    return format!(", t.{name}::text");
                }
                format!(
                    ", (SELECT CASE WHEN octet_length(v.x) > {LONG_VALUE}
                         THEN left(v.x, {LONG_VALUE}) || chr(1) || hashtext(v.x) ELSE v.x END
                         FROM (SELECT t.{name}::text AS x OFFSET 0) v)"
                )
            })
            .collect()
    }
}

/// Types whose text is never long.
const SHORT_TYPES: [&str; 9] = [
    "bigint",
    "integer",
    "smallint",
    "boolean",
    "uuid",
    "date",
    "timestamp with time zone",
    "timestamp without time zone",
    "double precision",
];

/// Every table the login can see in the catalog, by oid, without locking
/// any. Partitions are tables of their own; temporary ones are left out.
async fn facts(session: &PostgresSession) -> Result<HashMap<u32, Facts>, DriverError> {
    const SQL: &str = r"
        SELECT c.oid, n.nspname::text, c.relname::text, c.relfilenode,
               greatest(c.relpages::int8, pg_stat_get_live_tuples(c.oid) / 50),
               coalesce(has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT'), false),
               row_security_active(c.oid),
               a.names, a.types, a.numbers,
               concat_ws(',', c.relpersistence, c.relam, a.shape),
               coalesce((SELECT (string_to_array(i.indkey::text, ' ')::int2[])[1:i.indnkeyatts]
                  FROM pg_catalog.pg_index i
                 WHERE i.indrelid = c.oid AND i.indisunique AND i.indisvalid AND i.indimmediate
                   AND i.indpred IS NULL AND i.indexprs IS NULL
                   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute k
                        WHERE k.attrelid = c.oid AND NOT k.attnotnull
                          AND k.attnum = ANY ((string_to_array(i.indkey::text, ' ')::int2[])[1:i.indnkeyatts]))
                 ORDER BY i.indisprimary DESC, i.indnkeyatts, i.indexrelid LIMIT 1), '{}'),
               coalesce(pg_stat_get_tuples_inserted(c.oid), 0),
               coalesce(pg_stat_get_tuples_updated(c.oid), 0),
               coalesce(pg_stat_get_tuples_deleted(c.oid), 0),
               l.relation IS NOT NULL
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL (
               SELECT coalesce(array_agg(a.attname::text ORDER BY a.attnum), '{}') AS names,
                      coalesce(array_agg(format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum), '{}') AS types,
                      coalesce(array_agg(a.attnum ORDER BY a.attnum), '{}') AS numbers,
                      string_agg(a.attnum || ':' || a.atttypid || ':' || a.atttypmod, ',' ORDER BY a.attnum) AS shape
                 FROM pg_catalog.pg_attribute a
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) a
          LEFT JOIN (SELECT DISTINCT k.relation FROM pg_catalog.pg_locks k
                      WHERE k.locktype = 'relation' AND k.mode = 'AccessExclusiveLock' AND k.granted
                        AND k.database = (SELECT d.oid FROM pg_catalog.pg_database d
                                           WHERE d.datname = current_database())) l ON l.relation = c.oid
         WHERE c.relkind = 'r' AND c.relpersistence <> 't'
           AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_toast%'";
    // Inside a transaction the counters would stay as first read.
    let fresh = session
        .client
        .batch_execute("SELECT pg_stat_clear_snapshot()");
    fresh.await.map_err(|e| query_error(session, &e))?;
    let rows = session
        .client
        .query(SQL, &[])
        .await
        .map_err(|e| query_error(session, &e))?;
    let table = |row: &Row| {
        let names: Vec<String> = row.get(7);
        let types: Vec<String> = row.get(8);
        let numbers: Vec<i16> = row.get(9);
        let key: Vec<i16> = row.get(11);
        let place = |n: &i16| numbers.iter().position(|m| m == n);
        let columns = names.into_iter().zip(types);
        let facts = Facts {
            schema: row.get(1),
            name: row.get(2),
            file: row.get(3),
            pages: row.get(4),
            readable: row.get(5),
            locked: row.get(15),
            row_security: row.get(6),
            columns: columns
                .map(|(name, type_name)| RecordedColumn { name, type_name })
                .collect(),
            numbers: numbers.clone(),
            shape: row.get(10),
            key: key.iter().filter_map(place).collect(),
            counts: [row.get(12), row.get(13), row.get(14)],
        };
        (row.get(0), facts)
    };
    Ok(rows.iter().map(table).collect())
}

/// Rows of `t` joined to the keys given as one array of texts per key
/// column, numbered from 1.
fn join_keys(table: &Facts, select: &str) -> String {
    let on: Vec<String> = if table.key.is_empty() {
        vec!["t.ctid = k.k1::tid".into()]
    } else {
        let equal = |(n, i): (usize, &usize)| {
            let c = &table.columns[*i];
            format!("t.{} = k.k{}::{}", quote_ident(&c.name), n + 1, c.type_name)
        };
        table.key.iter().enumerate().map(equal).collect()
    };
    let width = on.len();
    let list = |f: &dyn Fn(usize) -> String| (1..=width).map(f).collect::<Vec<_>>().join(", ");
    format!(
        "SELECT k.n, {select} FROM unnest({}) WITH ORDINALITY k({}, n)
           JOIN ONLY {} t ON {}",
        list(&|n| format!("${n}::text[]")),
        list(&|n| format!("k{n}")),
        table.rel(),
        on.join(" AND "),
    )
}

/// `keys` turned into one array per key column.
fn key_arrays<'a>(keys: impl Iterator<Item = &'a Vec<String>>, width: usize) -> Vec<Vec<&'a str>> {
    let mut arrays = vec![Vec::new(); width];
    for key in keys {
        for (array, value) in arrays.iter_mut().zip(key) {
            array.push(value.as_str());
        }
    }
    arrays
}

fn params<'a>(arrays: &'a [Vec<&'a str>]) -> Vec<&'a (dyn ToSql + Sync)> {
    arrays.iter().map(|a| a as &(dyn ToSql + Sync)).collect()
}

/// Which of the old versions are still the current ones.
async fn still_there(
    client: &Client,
    table: &Facts,
    gone: &[Gone],
) -> Result<HashSet<usize>, tokio_postgres::Error> {
    if gone.is_empty() {
        return Ok(HashSet::new());
    }
    let sql = join_keys(table, "t.xmin::text");
    let arrays = key_arrays(gone.iter().map(|g| &g.key), table.key.len().max(1));
    let rows = client.query(&sql, &params(&arrays)).await?;
    let mut there = HashSet::new();
    for row in rows {
        let at = row.get::<_, i64>(0) as usize - 1;
        // Another version means it changed, and is among the new ones (or
        // counted, past the cap): not removed either way.
        if number(&row, 1) == gone[at].xmin || !table.key.is_empty() {
            there.insert(at);
        }
    }
    Ok(there)
}

/// The versions with these keys, whole.
async fn by_key(
    client: &Client,
    table: &Facts,
    keys: &[Vec<String>],
) -> Result<Vec<Version>, tokio_postgres::Error> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let select = format!(
        "{}, t.xmin::text, t.cmin::text{}",
        table.key_texts(),
        table.values()
    );
    let sql = join_keys(table, &select);
    let arrays = key_arrays(keys.iter(), table.key.len().max(1));
    let rows = client.query(&sql, &params(&arrays)).await?;
    // The key as it was asked for: a case-insensitive one may be written
    // differently in the old version.
    let found = rows.iter().map(|row| Version {
        key: keys[row.get::<_, i64>(0) as usize - 1].clone(),
        ..version(table, row, 1)
    });
    Ok(found.collect())
}

/// A row of keys, xmin, cmin, then every column, from column `at`.
fn version(table: &Facts, row: &Row, at: usize) -> Version {
    let width = table.key.len().max(1);
    let values = at + width + 2;
    Version {
        key: key_of(row, at, width),
        xmin: number(row, at + width),
        statement: i64::from(number(row, at + width + 1)),
        row: (values..row.len()).map(|i| row.get(i)).collect(),
    }
}

fn key_of(row: &Row, at: usize, width: usize) -> Vec<String> {
    (at..at + width).map(|i| row.get(i)).collect()
}

/// A transaction or command number, sent as text.
fn number(row: &Row, at: usize) -> u32 {
    row.get::<_, &str>(at).parse().unwrap_or_default()
}

/// All the results, or the error that failed the transaction and its place:
/// the statements after it fail too, only for that.
fn every<T>(
    results: Vec<Result<T, tokio_postgres::Error>>,
) -> Result<Vec<T>, (Option<usize>, tokio_postgres::Error)> {
    let mut good = Vec::with_capacity(results.len());
    let mut follow = None;
    for (i, result) in results.into_iter().enumerate() {
        match result {
            Ok(v) => good.push(v),
            Err(e) if e.code() == Some(&SqlState::IN_FAILED_SQL_TRANSACTION) => {
                follow.get_or_insert((Some(i), e));
            }
            Err(e) => return Err((Some(i), e)),
        }
    }
    follow.map_or(Ok(good), Err)
}

fn query_error(session: &PostgresSession, e: &tokio_postgres::Error) -> DriverError {
    map_query_error(e, &session.config.username, session.sql_ascii)
}

/// Why a table couldn't be read at Stop.
fn unread(session: &PostgresSession, e: &tokio_postgres::Error) -> String {
    match e.code() {
        Some(&SqlState::QUERY_CANCELED) => "Reading it took too long".into(),
        Some(&SqlState::LOCK_NOT_AVAILABLE) => "Another session holds it locked".into(),
        _ => query_error(session, e).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(pages: i64, inserted: i64) -> Facts {
        Facts {
            schema: "public".into(),
            name: "t".into(),
            file: 1,
            numbers: Vec::new(),
            shape: String::new(),
            pages,
            readable: true,
            locked: false,
            row_security: false,
            columns: Vec::new(),
            key: Vec::new(),
            counts: [inserted, 0, 0],
        }
    }

    fn recorder(base: &[(u32, Facts)]) -> Recorder {
        Recorder {
            snapshot: String::new(),
            first: 10,
            open: String::new(),
            multi: 1,
            started: Instant::now(),
            ticks: vec![(10, 0), (12, 200), (20, 900)],
            seen: (String::new(), Instant::now()),
            counting: true,
            base: base.iter().cloned().collect(),
            found: BTreeMap::new(),
            read_at_stop: HashSet::new(),
        }
    }

    /// 1 is small, 2 medium, 3 past what is read while recording, 4 past
    /// what is always read at Stop.
    const PAGES: [(u32, i64); 4] = [
        (1, 10),
        (2, LIVE_TABLE_PAGES - 1),
        (3, LIVE_TABLE_PAGES + 1),
        (4, STOP_PAGES),
    ];

    fn tables(written: &[u32]) -> HashMap<u32, Facts> {
        PAGES
            .iter()
            .map(|(oid, pages)| (*oid, table(*pages, written.contains(oid).into())))
            .collect()
    }

    #[test]
    fn big_tables_are_read_once_their_counters_move() {
        let base: Vec<(u32, Facts)> = tables(&[]).into_iter().collect();
        let mut rec = recorder(&base);
        assert_eq!(rec.choose(&tables(&[]), Look::Live), [1]);
        assert_eq!(rec.choose(&tables(&[]), Look::Stop), [1, 2, 3]);
        assert!(rec.choose(&tables(&[]), Look::Late).is_empty());

        assert_eq!(rec.choose(&tables(&[2, 3]), Look::Live), [1, 2]);
        assert_eq!(rec.found[&3].state, TableState::AtStop);
        assert_eq!(rec.choose(&tables(&[4]), Look::Stop), [1, 2, 3, 4]);
        // What Stop read isn't read again.
        rec.read_at_stop.extend([1, 2, 3]);
        assert_eq!(rec.choose(&tables(&[2, 4]), Look::Late), [4]);
        // Without counters nothing can be left out.
        rec.counting = false;
        assert_eq!(rec.choose(&tables(&[]), Look::Stop), [1, 2, 3, 4]);
    }

    #[test]
    fn what_was_seen_stays_when_a_table_is_left_for_stop() {
        let base: Vec<(u32, Facts)> = tables(&[]).into_iter().collect();
        let mut rec = recorder(&base);
        let mut seen = Found::new(table(10, 1), TableState::Compared);
        let row = vec![Some("1".into())];
        let added = rec.timed(11, 0, ChangeKind::Added, row, Vec::new());
        seen.changes.push(added);
        rec.found.insert(1, seen);
        // It grew past the limit, then a migration took it.
        let mut now = tables(&[1]);
        now.get_mut(&1).expect("table").pages = LIVE_TABLE_PAGES + 1;
        assert!(!rec.choose(&now, Look::Live).contains(&1));
        assert_eq!(rec.found[&1].state, TableState::AtStop);
        assert_eq!(rec.found[&1].changes.len(), 1);
        let mut now = tables(&[2]);
        now.get_mut(&2).expect("table").locked = true;
        assert_eq!(rec.choose(&now, Look::Live), [1]);
        assert_eq!(rec.choose(&now, Look::Stop), [1, 3, 2]);
    }

    #[test]
    fn a_write_is_timed_by_the_first_tick_that_saw_its_number() {
        let rec = recorder(&[]);
        assert_eq!(rec.written(10), (200, 0));
        assert_eq!(rec.written(11), (200, 1));
        assert_eq!(rec.written(12), (900, 2));
        assert_eq!(rec.written(7), (0, -3));
        // Numbers wrap around.
        let mut late = recorder(&[]);
        late.first = u32::MAX - 1;
        late.ticks = vec![(u32::MAX - 1, 0), (5, 300)];
        assert_eq!(late.written(3), (300, 5));
    }
}
