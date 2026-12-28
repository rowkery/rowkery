//! Records what other programs write to a SQLite file, without touching
//! it. One connection keeps the file as it was at Record, another reads it
//! as it is now, and the two are read side by side in the order of their
//! rows.
//!
//! In WAL mode the first is a read transaction held open: writers go on, and
//! only the WAL file can't be reset meanwhile. In any other mode a held read
//! would block every write, so the file is copied into a temporary database
//! of SQLite's own (`Connection::open("")`, gone when it closes), and reads
//! of the file itself are kept short.
//!
//! SQLite doesn't say which rows a commit wrote, only that one happened
//! (`PRAGMA data_version`), so a change is timed by the check that noticed
//! it.

use std::cmp::Ordering;
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::backup::{Backup, StepResult};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, InterruptHandle, OpenFlags, Row};

use super::{expand_home, file_id, map_query_error, FileId, SQLITE_LOCKED};
use crate::db::introspect::quote_ident;
use crate::db::{DriverError, EngineKind};
use crate::recording::{
    clip, report, ChangeKind, OldValue, Origin, RecordedChange, RecordedColumn, RecordedTable,
    RecordingReport, TableState, Timed, TABLE_ROWS,
};

/// The biggest file copied at Record.
const COPY_BYTES: u64 = 1024 * 1024 * 1024;
/// Copied at a time; between two steps other programs can write, and then
/// the copy starts over.
const COPY_PAGES: i32 = 16_384;
const COPY_LIMIT: Duration = Duration::from_secs(30);
/// A table that takes longer to compare is left for Stop.
const LIVE_TABLE: Duration = Duration::from_millis(150);
/// The same for the tables a look hasn't got to by then.
const LIVE_BUDGET: Duration = Duration::from_secs(1);
/// The longest wait for another program's lock, while recording and at Stop.
const LIVE_WAIT: Duration = Duration::from_millis(100);
const STOP_WAIT: Duration = Duration::from_secs(30);
/// Differences of a table without a primary key: held whole, and held as a
/// hash ([`settle`]).
const HELD_ROWS: usize = 5_000;
const HELD_HASHES: usize = 500_000;
/// The most bytes of one value turned into text.
const VALUE_BYTES: usize = 8_192;

pub struct SqliteRecorder {
    path: String,
    opened: Option<FileId>,
    was: Connection,
    now: Connection,
    wal: bool,
    base: BTreeMap<String, Table>,
    /// The file's tables, as of this `schema_version`.
    tables: (i64, BTreeMap<String, Table>),
    started: Instant,
    /// The last `data_version`, and when it last went up.
    version: i64,
    moved_at: Instant,
    /// Another program held the lock: look again though nothing moved since.
    again: bool,
    slow: HashSet<String>,
    found: BTreeMap<String, Found>,
    encoding: Encoding,
    /// When both connections give up what they're reading.
    until: Arc<Mutex<Option<Instant>>>,
}

/// What SQLite stores text in, and so the order BINARY sorts it in.
#[derive(Clone, Copy, PartialEq)]
enum Encoding {
    Utf8,
    Utf16le,
    Utf16be,
}

#[derive(Clone, Debug, PartialEq)]
struct Table {
    columns: Vec<RecordedColumn>,
    /// What each column holds unless written to, as SQL: its DEFAULT, or
    /// itself when it's generated.
    defaults: Vec<Option<String>>,
    key: Vec<usize>,
    /// The name that reads its rowid; none for WITHOUT ROWID.
    rowid: Option<&'static str>,
    /// Rows are matched by rowid: it is the key, or there is no key.
    by_rowid: bool,
    /// Where it starts in the file, which a rename leaves as it is.
    root: i64,
}

impl Table {
    /// Whether it's `was`, with columns added at most.
    fn extends(&self, was: &Table) -> bool {
        let named = |c: &(&RecordedColumn, &RecordedColumn)| c.0.name == c.1.name;
        self.columns.len() >= was.columns.len()
            && self.columns.iter().zip(&was.columns).all(|c| named(&c))
    }
}

/// `table`'s names when it was `was`. New columns go last, so any other
/// difference may be a rename, of any of them.
fn origin(name: &str, was: &Table, table: &Table) -> Origin {
    let columns = table.columns.iter().enumerate();
    let named = |(i, c): (usize, &RecordedColumn)| (i < was.columns.len()).then(|| c.name.clone());
    Origin {
        schema: "main".into(),
        name: name.into(),
        columns: table.extends(was).then(|| columns.map(named).collect()),
    }
}

#[derive(Default)]
struct Found {
    table: Option<Table>,
    origin: Option<Origin>,
    state: Option<TableState>,
    rows: Vec<FoundRow>,
    /// Rows added and gone again. Kept: no later read can find them.
    went: Vec<FoundRow>,
    more: u64,
    /// The same past the end of `went`.
    more_went: u64,
}

#[derive(Clone)]
struct FoundRow {
    /// Its rowid or key: the same row in the next look.
    id: Vec<Option<String>>,
    at_ms: u64,
    kind: ChangeKind,
    row: Vec<Option<String>>,
    was: Vec<OldValue>,
}

fn message(text: impl Into<String>) -> DriverError {
    DriverError::Message(text.into())
}

fn is_locked(e: &DriverError) -> bool {
    matches!(e, DriverError::Message(m) if m == SQLITE_LOCKED)
}

fn open(path: &str) -> Result<Connection, DriverError> {
    let conn = Connection::open_with_flags(expand_home(path), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(map_query_error)?;
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
        .map_err(map_query_error)?;
    Ok(conn)
}

/// To read with, in WAL mode. Whoever closes the file last folds the WAL
/// into it, which a read-only connection can't, and that may be this one.
fn open_wal(path: &str) -> Result<Connection, DriverError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
    let Ok(conn) = Connection::open_with_flags(expand_home(path), flags) else {
        return open(path);
    };
    conn.pragma_update(None, "query_only", true)
        .map_err(map_query_error)?;
    Ok(conn)
}

fn text_pragma(conn: &Connection, name: &str) -> Result<String, DriverError> {
    conn.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))
        .map_err(map_query_error)
}

fn pragma(conn: &Connection, name: &str) -> Result<i64, DriverError> {
    conn.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))
        .map_err(map_query_error)
}

impl SqliteRecorder {
    /// Starts recording. Rows committed from here on are listed.
    pub fn start(path: &str) -> Result<Self, DriverError> {
        let mut now = open(path)?;
        let wal = text_pragma(&now, "journal_mode")?.eq_ignore_ascii_case("wal");
        if wal {
            now = open_wal(path)?;
        }
        let encoding = match text_pragma(&now, "encoding")?.as_str() {
            "UTF-16le" => Encoding::Utf16le,
            "UTF-16be" => Encoding::Utf16be,
            _ => Encoding::Utf8,
        };
        // Before the snapshot: a write in between is looked at for nothing.
        let version = pragma(&now, "data_version")?;
        let mut was = if wal {
            let was = open(path)?;
            was.execute_batch("BEGIN; SELECT count(*) FROM sqlite_master;")
                .map_err(map_query_error)?;
            was
        } else {
            copy(&now)?
        };
        now.busy_timeout(LIVE_WAIT).map_err(map_query_error)?;
        let base = tables(&was)?;
        let until = Arc::new(Mutex::new(None::<Instant>));
        for conn in [&mut was, &mut now] {
            let until = until.clone();
            let late = move || {
                until
                    .lock()
                    .is_ok_and(|u| u.is_some_and(|u| Instant::now() > u))
            };
            conn.progress_handler(1_000, Some(late))
                .map_err(map_query_error)?;
        }
        Ok(Self {
            path: path.into(),
            opened: file_id(&expand_home(path)),
            was,
            now,
            wal,
            tables: (-1, BTreeMap::new()),
            base,
            started: Instant::now(),
            version,
            moved_at: Instant::now(),
            again: false,
            slow: HashSet::new(),
            found: BTreeMap::new(),
            encoding,
            until,
        })
    }

    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// Stops what it's reading, from another thread.
    pub fn interrupts(&self) -> [InterruptHandle; 2] {
        [
            self.was.get_interrupt_handle(),
            self.now.get_interrupt_handle(),
        ]
    }

    /// Whether something was written since the last look.
    pub fn tick(&mut self) -> Result<bool, DriverError> {
        if file_id(&expand_home(&self.path)) != self.opened {
            return Err(message("The file was deleted or replaced"));
        }
        match pragma(&self.now, "data_version") {
            Ok(version) => {
                if version != self.version {
                    self.version = version;
                    self.moved_at = Instant::now();
                    self.again = true;
                }
                Ok(self.again)
            }
            // Mid-commit; the next check sees it.
            Err(e) if is_locked(&e) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Reads the tables that are quick to read. The others wait for Stop.
    pub fn look(&mut self) -> Result<(), DriverError> {
        // One view of all tables where that blocks no one.
        let read = if self.wal {
            self.within_one_read(false)
        } else {
            self.pass(false)
        };
        match read {
            Err(e) if is_locked(&e) => Ok(()),
            read => {
                self.again = false;
                read
            }
        }
    }

    /// The last read, of every table at one moment.
    pub fn finish(&mut self) -> Result<(), DriverError> {
        self.now.busy_timeout(STOP_WAIT).map_err(map_query_error)?;
        self.tick()?;
        self.within_one_read(true)
    }

    fn within_one_read(&mut self, last: bool) -> Result<(), DriverError> {
        self.now.execute_batch("BEGIN").map_err(map_query_error)?;
        let read = self.pass(last);
        let ended = self.now.execute_batch("ROLLBACK").map_err(map_query_error);
        read.and(ended)
    }

    fn pass(&mut self, last: bool) -> Result<(), DriverError> {
        let schema = pragma(&self.now, "schema_version")?;
        if self.tables.0 != schema {
            self.tables = (schema, tables(&self.now)?);
        }
        let at_ms = self.moved_at.duration_since(self.started).as_millis() as u64;
        let now = self.tables.1.clone();
        // A renamed table is still where it was. So can a new one be, in the
        // place of one that was dropped: compared only if the columns fit.
        let moved: HashMap<&String, (&String, &Table)> = now
            .iter()
            .filter(|(name, _)| !self.base.contains_key(*name))
            .filter_map(|(name, table)| {
                let mut gone = self.base.iter().filter(|(old, _)| !now.contains_key(*old));
                let was = gone.find(|(_, t)| t.root == table.root)?;
                Some((name, was))
            })
            .collect();
        let renamed: HashMap<&String, (&String, &Table)> = moved
            .iter()
            .filter(|(name, (_, was))| now[**name].extends(was))
            .map(|(name, was)| (*name, *was))
            .collect();
        for (name, was) in &self.base {
            if !now.contains_key(name) && !renamed.values().any(|(old, _)| *old == name) {
                let before = self.found.remove(name).unwrap_or_default();
                let table = before.table.unwrap_or_else(|| was.clone());
                self.found.insert(
                    name.clone(),
                    Found {
                        origin: Some(origin(name, was, &table)),
                        table: Some(table),
                        state: Some(TableState::Dropped),
                        went: before.went,
                        more_went: before.more_went,
                        ..Found::default()
                    },
                );
            }
        }
        self.found.retain(|name, found| {
            now.contains_key(name) || found.state == Some(TableState::Dropped)
        });
        let budget = Instant::now() + LIVE_BUDGET;
        for (name, table) in &now {
            let was = renamed
                .get(name)
                .copied()
                .or_else(|| self.base.get_key_value(name));
            let from = moved.get(name).copied().or(was);
            let mut found = Found {
                table: Some(table.clone()),
                origin: from.map(|(old, was)| origin(old, was, table)),
                state: Some(match was {
                    None => TableState::Created,
                    Some(_) => TableState::Compared,
                }),
                ..Found::default()
            };
            let until = (!last).then(|| budget.min(Instant::now() + LIVE_TABLE));
            if !last && self.slow.contains(name) {
                found.state = Some(TableState::AtStop);
            } else {
                match self.compare(name, was, table, until) {
                    Ok(Compared::Rows(rows)) => found.take(rows),
                    Ok(Compared::NoMatch) => found.state = Some(TableState::Rebuilt),
                    Ok(Compared::TooSlow) => {
                        self.slow.insert(name.clone());
                        found.state = Some(TableState::AtStop);
                    }
                    Err(e @ DriverError::Cancelled) => return Err(e),
                    Err(e) if is_locked(&e) => return Err(e),
                    Err(e) => {
                        found.state = Some(TableState::Unread {
                            message: e.into_message(),
                        })
                    }
                }
            }
            found.follow(self.found.remove(name), at_ms);
            self.found.insert(name.clone(), found);
        }
        Ok(())
    }

    /// [`compare`], given up past `until`, in the middle of a sort too.
    fn compare(
        &self,
        name: &str,
        was: Option<(&String, &Table)>,
        table: &Table,
        until: Option<Instant>,
    ) -> Result<Compared, DriverError> {
        let give_up_at = |until| *self.until.lock().unwrap_or_else(|e| e.into_inner()) = until;
        give_up_at(until);
        let read = compare(self, name, was, table, until);
        give_up_at(None);
        match read {
            Err(DriverError::Cancelled) if until.is_some_and(|until| Instant::now() > until) => {
                Ok(Compared::TooSlow)
            }
            read => read,
        }
    }

    pub fn report(&self) -> RecordingReport {
        let mut tables = Vec::new();
        let mut changes = Vec::new();
        for (name, found) in &self.found {
            let (Some(table), Some(state)) = (&found.table, &found.state) else {
                continue;
            };
            let quiet = matches!(state, TableState::Compared | TableState::Created);
            let rows = found.went.iter().chain(&found.rows);
            let more = found.more + found.more_went;
            if quiet && more == 0 && rows.clone().next().is_none() {
                continue;
            }
            let place = tables.len();
            changes.extend(rows.enumerate().map(|(i, r)| Timed {
                at_ms: r.at_ms,
                order: (place as i64, i as i64),
                change: RecordedChange {
                    table: place,
                    kind: r.kind,
                    row: r.row.clone(),
                    was: r.was.clone(),
                },
            }));
            tables.push(RecordedTable {
                schema: "main".into(),
                name: name.clone(),
                columns: table.columns.clone(),
                key: table.key.clone(),
                state: state.clone(),
                more,
                more_removed: false,
                unseen: 0,
                row_security: false,
                origin: found.origin.clone(),
            });
        }
        report(tables, changes)
    }
}

/// The file as it is, in a temporary database.
fn copy(from: &Connection) -> Result<Connection, DriverError> {
    let bytes = pragma(from, "page_count")? as u64 * pragma(from, "page_size")? as u64;
    if bytes > COPY_BYTES {
        return Err(message(
            "This file is over 1 GB and isn't in WAL mode, so recording would hold up your app. Run PRAGMA journal_mode = wal on it, then record again.",
        ));
    }
    let mut to = Connection::open("").map_err(map_query_error)?;
    {
        let backup = Backup::new(from, &mut to).map_err(map_query_error)?;
        let until = Instant::now() + COPY_LIMIT;
        loop {
            match backup.step(COPY_PAGES).map_err(map_query_error)? {
                StepResult::Done => break,
                StepResult::More => {}
                _ => std::thread::sleep(Duration::from_millis(20)),
            }
            if Instant::now() > until {
                return Err(message(
                    "The file kept changing while it was copied. Try again when less is being written to it.",
                ));
            }
        }
    }
    Ok(to)
}

/// The file's own tables, without SQLite's and without virtual tables.
fn tables(conn: &Connection) -> Result<BTreeMap<String, Table>, DriverError> {
    let mut read = conn
        .prepare(
            "SELECT t.name, t.wr, m.rootpage FROM pragma_table_list t
               JOIN main.sqlite_master m ON m.name = t.name AND m.type = 'table'
              WHERE t.schema = 'main' AND t.type = 'table' AND substr(t.name, 1, 7) <> 'sqlite_'",
        )
        .map_err(map_query_error)?;
    let names = read
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, bool>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })
        .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
        .map_err(map_query_error)?;
    let mut columns = conn
        .prepare("SELECT name, type, pk, iif(hidden = 0, dflt_value, printf('\"%w\"', name)) FROM pragma_table_xinfo(?1) WHERE hidden <> 1")
        .map_err(map_query_error)?;
    let mut out = BTreeMap::new();
    for (name, without_rowid, root) in names {
        let read = columns
            .query_map([&name], |r| {
                Ok((
                    RecordedColumn {
                        name: r.get(0)?,
                        type_name: r.get(1)?,
                    },
                    r.get::<_, i64>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .map_err(map_query_error)?;
        let mut key: Vec<usize> = (0..read.len()).filter(|i| read[*i].1 > 0).collect();
        key.sort_by_key(|i| read[*i].1);
        let defaults = read.iter().map(|c| c.2.clone()).collect();
        let columns: Vec<_> = read.into_iter().map(|c| c.0).collect();
        let is_rowid = |i: &usize| columns[*i].type_name.eq_ignore_ascii_case("integer");
        let by_rowid = !without_rowid && (key.is_empty() || key.len() == 1 && is_rowid(&key[0]));
        // A column can take one of rowid's names, or all three.
        let rowid = ["rowid", "_rowid_", "oid"]
            .into_iter()
            .find(|n| !columns.iter().any(|c| c.name.eq_ignore_ascii_case(n)))
            .filter(|_| !without_rowid);
        out.insert(
            name,
            Table {
                columns,
                defaults,
                key,
                rowid,
                by_rowid,
                root,
            },
        );
    }
    Ok(out)
}

enum Compared {
    Rows(Differences),
    TooSlow,
    /// Its rows can't be matched with those it had.
    NoMatch,
}

/// What differs between two versions of a table.
#[derive(Default)]
struct Differences {
    rows: Vec<FoundRow>,
    /// How many differ, of each kind.
    counts: HashMap<ChangeKind, u64>,
}

impl Differences {
    fn push(&mut self, kind: ChangeKind, row: impl FnOnce() -> Option<FoundRow>) {
        let count = self.counts.entry(kind).or_default();
        *count += 1;
        if *count <= TABLE_ROWS as u64 {
            self.rows.extend(row());
        }
    }
}

/// A rowid whose row differs in a table without a primary key. The rowid
/// may have gone to another row since (VACUUM gives out new ones).
struct Held {
    old: Option<u64>,
    new: Option<u64>,
    /// As it was, as it is, and the two as one changed row; for the first
    /// [`HELD_ROWS`].
    rows: [Option<FoundRow>; 3],
}

/// Rows that are on both sides only moved, whichever rowid they have now.
fn settle(held: Vec<Held>) -> Differences {
    let mut was: HashMap<u64, u64> = HashMap::new();
    let mut now: HashMap<u64, u64> = HashMap::new();
    for h in &held {
        for (side, hash) in [(&mut was, h.old), (&mut now, h.new)] {
            if let Some(hash) = hash {
                *side.entry(hash).or_default() += 1;
            }
        }
    }
    let mut both: HashMap<u64, u64> = HashMap::new();
    for (hash, n) in &was {
        both.insert(*hash, *n.min(now.get(hash).unwrap_or(&0)));
    }
    let mut both_now = both.clone();
    let moved = |side: &mut HashMap<u64, u64>, hash: Option<u64>| match hash {
        None => true,
        Some(hash) => match side.get_mut(&hash) {
            Some(n) if *n > 0 => {
                *n -= 1;
                true
            }
            _ => false,
        },
    };
    let mut out = Differences::default();
    for Held { old, new, rows } in held {
        let (gone, came) = (moved(&mut both, old), moved(&mut both_now, new));
        let [was, now, changed] = rows;
        match (gone, came) {
            (true, true) => {}
            (true, false) => out.push(ChangeKind::Added, || now),
            (false, true) => out.push(ChangeKind::Removed, || was),
            (false, false) => out.push(ChangeKind::Changed, || changed),
        }
    }
    out
}

/// Reads a table on both sides in the same order, until `until`.
fn compare(
    recorder: &SqliteRecorder,
    name: &str,
    was: Option<(&String, &Table)>,
    table: &Table,
    until: Option<Instant>,
) -> Result<Compared, DriverError> {
    let quote = |name: &str| quote_ident(EngineKind::Sqlite, name);
    // Each column's name on the other side. Not there under its own, it was
    // renamed if the one in its place is gone too.
    let old_names: Vec<Option<&str>> = table
        .columns
        .iter()
        .enumerate()
        .map(|(i, column)| {
            let old = &was?.1.columns;
            let has = |columns: &[RecordedColumn], name: &str| {
                columns.iter().any(|c| c.name.eq_ignore_ascii_case(name))
            };
            if has(old, &column.name) {
                return Some(column.name.as_str());
            }
            let there = old.get(i)?;
            (old.len() == table.columns.len() && !has(&table.columns, &there.name))
                .then_some(there.name.as_str())
        })
        .collect();
    if let Some((_, old)) = was {
        let keyed = old.by_rowid == table.by_rowid && old.rowid.is_some() == table.rowid.is_some();
        if !keyed || table.key.iter().any(|i| old_names[*i].is_none()) {
            return Ok(Compared::NoMatch);
        }
    }
    // What a row is matched by, then the table's columns as they are now.
    let ids = |rowid: Option<&str>, name: &dyn Fn(usize) -> String| -> Option<Vec<String>> {
        if table.by_rowid {
            return Some(vec![rowid?.to_string()]);
        }
        // Not by the key's own collation, which can call two texts equal.
        let mut ids: Vec<String> = table
            .key
            .iter()
            .map(|i| format!("{} COLLATE BINARY", name(*i)))
            .collect();
        // Several rows can have NULL in their key.
        if let Some(rowid) = rowid {
            let null: Vec<_> = table
                .key
                .iter()
                .map(|i| format!("{} IS NULL", name(*i)))
                .collect();
            ids.push(format!("CASE WHEN {} THEN {rowid} END", null.join(" OR ")));
        }
        Some(ids)
    };
    let hidden = || message("its columns hide its row ids");
    let now_name = |i: usize| quote(&table.columns[i].name);
    let was_name = |i: usize| old_names[i].map_or("NULL".into(), &quote);
    let select = |ids: &[String], columns: Vec<String>, name: &str| {
        let order: Vec<_> = (1..=ids.len()).map(|i| i.to_string()).collect();
        format!(
            "SELECT {}, {} FROM main.{} ORDER BY {}",
            ids.join(", "),
            columns.join(", "),
            quote(name),
            order.join(", ")
        )
    };
    let all = 0..table.columns.len();
    let now_ids = ids(table.rowid, &now_name).ok_or_else(hidden)?;
    let mut now_columns: Vec<String> = all.clone().map(now_name).collect();
    // A column added since held its default in every row: whether it still
    // does, compared as the column compares, and that default.
    let added: Vec<usize> = match was {
        Some(_) => all.clone().filter(|i| old_names[*i].is_none()).collect(),
        None => Vec::new(),
    };
    for i in &added {
        let default = table.defaults[*i].as_deref().unwrap_or("NULL");
        now_columns.push(format!("{} IS NOT ({default})", now_name(*i)));
        now_columns.push(format!("({default})"));
    }
    let n = now_ids.len();
    let extras = n + table.columns.len();

    let mut now = recorder
        .now
        .prepare(&select(&now_ids, now_columns, name))
        .map_err(map_query_error)?;
    let was_sql = match was {
        Some((was, old)) => {
            let ids = ids(old.rowid, &was_name).ok_or_else(hidden)?;
            select(&ids, all.clone().map(was_name).collect(), was)
        }
        None => "SELECT 1 WHERE 0".into(),
    };
    let mut was = recorder.was.prepare(&was_sql).map_err(map_query_error)?;
    let mut now = now.query([]).map_err(map_query_error)?;
    let mut was = was.query([]).map_err(map_query_error)?;
    let whole = |row: &Row<'_>, kind| whole(row, n, table.columns.len(), kind);
    let hash = |row: &Row<'_>| {
        let mut hasher = DefaultHasher::new();
        for i in all.clone() {
            hash_value(value(row, n + i), &mut hasher);
        }
        hasher.finish()
    };

    let keyless = table.key.is_empty();
    let mut out = Differences::default();
    let mut held: Vec<Held> = Vec::new();
    let mut new = now.next().map_err(map_query_error)?;
    let mut old = was.next().map_err(map_query_error)?;
    while new.is_some() || old.is_some() {
        if until.is_some_and(|until| Instant::now() > until) {
            return Ok(Compared::TooSlow);
        }
        let order = match (new, old) {
            (Some(new), Some(old)) => order(new, old, n, recorder.encoding),
            (Some(_), None) => Ordering::Less,
            _ => Ordering::Greater,
        };
        let (here, there) = (
            new.filter(|_| order != Ordering::Greater),
            old.filter(|_| order != Ordering::Less),
        );
        let changed = || {
            let (new, old) = (here?, there?);
            let mut row = whole(new, ChangeKind::Changed);
            for i in all.clone().filter(|i| old_names[*i].is_some()) {
                let (a, b) = (value(old, n + i), value(new, n + i));
                if a != b {
                    let from = first_difference(a, b);
                    row.row[i] = shown(b, from);
                    row.was.push(OldValue {
                        column: i,
                        value: shown(a, from),
                    });
                }
            }
            for (at, i) in added.iter().enumerate() {
                if value(new, extras + 2 * at) == ValueRef::Integer(1) {
                    row.was.push(OldValue {
                        column: *i,
                        value: shown(value(new, extras + 2 * at + 1), 0),
                    });
                }
            }
            Some(row)
        };
        let differ = match (here, there) {
            (Some(new), Some(old)) => {
                all.clone()
                    .any(|i| old_names[i].is_some() && value(new, n + i) != value(old, n + i))
                    || (0..added.len())
                        .any(|at| value(new, extras + 2 * at) == ValueRef::Integer(1))
            }
            _ => true,
        };
        if differ && keyless {
            if held.len() == HELD_HASHES {
                return Ok(Compared::NoMatch);
            }
            let keep = held.len() < HELD_ROWS;
            held.push(Held {
                old: there.map(hash),
                new: here.map(hash),
                rows: [
                    there
                        .filter(|_| keep)
                        .map(|r| whole(r, ChangeKind::Removed)),
                    here.filter(|_| keep).map(|r| whole(r, ChangeKind::Added)),
                    keep.then(changed).flatten(),
                ],
            });
        } else if differ {
            match (here, there) {
                (Some(new), None) => {
                    out.push(ChangeKind::Added, || Some(whole(new, ChangeKind::Added)))
                }
                (None, Some(old)) => out.push(ChangeKind::Removed, || {
                    Some(whole(old, ChangeKind::Removed))
                }),
                _ => out.push(ChangeKind::Changed, changed),
            }
        }
        if order != Ordering::Greater {
            new = now.next().map_err(map_query_error)?;
        }
        if order != Ordering::Less {
            old = was.next().map_err(map_query_error)?;
        }
    }
    Ok(Compared::Rows(if keyless { settle(held) } else { out }))
}

fn hash_value(value: ValueRef<'_>, hasher: &mut DefaultHasher) {
    std::mem::discriminant(&value).hash(hasher);
    match value {
        ValueRef::Null => {}
        ValueRef::Integer(n) => n.hash(hasher),
        ValueRef::Real(n) => n.to_bits().hash(hasher),
        ValueRef::Text(b) | ValueRef::Blob(b) => b.hash(hasher),
    }
}

fn value<'a>(row: &'a Row<'_>, i: usize) -> ValueRef<'a> {
    row.get_ref(i).unwrap_or(ValueRef::Null)
}

/// The order SQLite sorts row ids or BINARY keys in.
fn order(a: &Row<'_>, b: &Row<'_>, ids: usize, encoding: Encoding) -> Ordering {
    (0..ids)
        .map(|i| value_order(value(a, i), value(b, i), encoding))
        .find(|order| *order != Ordering::Equal)
        .unwrap_or(Ordering::Equal)
}

fn value_order(a: ValueRef<'_>, b: ValueRef<'_>, encoding: Encoding) -> Ordering {
    use ValueRef::{Blob, Integer, Null, Real, Text};
    let rank = |v: ValueRef<'_>| match v {
        Null => 0,
        Integer(_) | Real(_) => 1,
        Text(_) => 2,
        Blob(_) => 3,
    };
    match (a, b) {
        (Integer(a), Integer(b)) => a.cmp(&b),
        (Real(a), Real(b)) => a.total_cmp(&b),
        (Integer(a), Real(b)) => integer_real(a, b),
        (Real(a), Integer(b)) => integer_real(b, a).reverse(),
        (Text(a), Text(b)) if encoding != Encoding::Utf8 => {
            let stored = |text: &[u8]| -> Vec<u8> {
                let units = String::from_utf8_lossy(text);
                let bytes = units.encode_utf16().map(|unit| match encoding {
                    Encoding::Utf16be => unit.to_be_bytes(),
                    _ => unit.to_le_bytes(),
                });
                bytes.flatten().collect()
            };
            stored(a).cmp(&stored(b))
        }
        (Text(a), Text(b)) | (Blob(a), Blob(b)) => a.cmp(b),
        _ => rank(a).cmp(&rank(b)),
    }
}

fn integer_real(a: i64, b: f64) -> Ordering {
    // Past 2^63 every real is beyond every integer.
    if b >= 9_223_372_036_854_775_808.0 {
        return Ordering::Less;
    }
    if b < -9_223_372_036_854_775_808.0 {
        return Ordering::Greater;
    }
    let whole = b.trunc();
    a.cmp(&(whole as i64))
        .then_with(|| 0.0_f64.total_cmp(&(b - whole + 0.0)))
}

/// Where two long values start to differ, less a little to read before it.
fn first_difference(a: ValueRef<'_>, b: ValueRef<'_>) -> usize {
    use ValueRef::{Blob, Text};
    match (a, b) {
        (Text(a), Text(b)) | (Blob(a), Blob(b)) if a.len().max(b.len()) > 2_000 => {
            let same = a.iter().zip(b).take_while(|(a, b)| a == b).count();
            same.saturating_sub(100)
        }
        _ => 0,
    }
}

/// A value as text, from its `from`th byte.
fn shown(value: ValueRef<'_>, from: usize) -> Option<String> {
    let part = |bytes: &[u8]| {
        let from = from.min(bytes.len());
        // Not in the middle of a character.
        let from = (from..bytes.len())
            .find(|i| bytes[*i] & 0xC0 != 0x80)
            .unwrap_or(from);
        bytes[from..bytes.len().min(from + VALUE_BYTES)].to_vec()
    };
    let before = if from > 0 { "…" } else { "" };
    let text = match value {
        ValueRef::Null => return None,
        ValueRef::Integer(n) => n.to_string(),
        ValueRef::Real(n) => n.to_string(),
        ValueRef::Text(t) => format!("{before}{}", String::from_utf8_lossy(&part(t))),
        ValueRef::Blob(b) => {
            let end = b.len().min(from + VALUE_BYTES / 4);
            let hex: String = b[from.min(end)..end]
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            format!("\\x{before}{hex}")
        }
    };
    clip(vec![Some(text)]).remove(0)
}

/// The whole row, after its `ids` leading values.
fn whole(row: &Row<'_>, ids: usize, columns: usize, kind: ChangeKind) -> FoundRow {
    FoundRow {
        id: (0..ids).map(|i| shown(value(row, i), 0)).collect(),
        at_ms: 0,
        kind,
        row: (ids..ids + columns)
            .map(|i| shown(value(row, i), 0))
            .collect(),
        was: Vec::new(),
    }
}

impl Found {
    fn take(&mut self, found: Differences) {
        self.more = found.counts.values().sum::<u64>() - found.rows.len() as u64;
        self.rows = found.rows;
    }

    /// Takes over from the last look: a row that is as it was then keeps its
    /// time, and one that was added and is gone came and went.
    fn follow(&mut self, before: Option<Found>, at_ms: u64) {
        let mut before = before.unwrap_or_default();
        self.more_went = before.more_went;
        let columns = |found: &Found| found.table.as_ref().map(|t| t.columns.clone());
        if columns(&before) != columns(self) {
            // Rows with other columns than the table's.
            self.more_went += before.went.len() as u64;
            before = Found::default();
        }
        self.went = before.went;
        if self.state == Some(TableState::AtStop) {
            // What was seen until it got too big.
            self.rows = before.rows;
            self.more = before.more;
            return;
        }
        let had: HashMap<_, _> = before.rows.iter().map(|r| ((&r.id, r.kind), r)).collect();
        for r in &mut self.rows {
            r.at_ms = match had.get(&(&r.id, r.kind)) {
                Some(old) if old.row == r.row && old.was == r.was => old.at_ms,
                _ => at_ms,
            };
        }
        // Past the limits a row that isn't listed may still be there.
        let read = matches!(self.state, Some(TableState::Compared | TableState::Created));
        if !read || self.more > 0 {
            return;
        }
        let here: HashSet<_> = self.rows.iter().map(|r| &r.id).collect();
        let gone = before
            .rows
            .into_iter()
            .filter(|r| r.kind == ChangeKind::Added && !here.contains(&r.id));
        for r in gone {
            if self.went.len() == TABLE_ROWS {
                self.more_went += 1;
                continue;
            }
            self.went.push(FoundRow {
                kind: ChangeKind::CameAndWent,
                ..r
            });
        }
    }
}
