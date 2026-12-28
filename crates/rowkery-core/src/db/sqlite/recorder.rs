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
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

use rusqlite::backup::{Backup, StepResult};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, InterruptHandle, OpenFlags, Row};

use super::{expand_home, file_id, map_query_error, FileId, SQLITE_LOCKED};
use crate::db::introspect::quote_ident;
use crate::db::{DriverError, EngineKind};
use crate::recording::{
    clip, report, ChangeKind, OldValue, RecordedChange, RecordedColumn, RecordedTable,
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
/// Rows of one table held to pair up by primary key ([`Found::pair`]).
const PAIR_ROWS: usize = 10_000;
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
}

#[derive(Clone, Debug, PartialEq)]
struct Table {
    columns: Vec<RecordedColumn>,
    key: Vec<usize>,
    /// The name that reads its rowid; none for WITHOUT ROWID.
    rowid: Option<&'static str>,
    /// Its key is something else than its rowid, which can then go to
    /// another row.
    key_apart: bool,
}

#[derive(Default)]
struct Found {
    table: Option<Table>,
    state: Option<TableState>,
    rows: Vec<FoundRow>,
    more: u64,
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

fn pragma(conn: &Connection, name: &str) -> Result<i64, DriverError> {
    conn.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))
        .map_err(map_query_error)
}

impl SqliteRecorder {
    /// Starts recording. Rows committed from here on are listed.
    pub fn start(path: &str) -> Result<Self, DriverError> {
        let now = open(path)?;
        let mode: String = now
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .map_err(map_query_error)?;
        let wal = mode.eq_ignore_ascii_case("wal");
        // Before the snapshot: a write in between is looked at for nothing.
        let version = pragma(&now, "data_version")?;
        let was = if wal {
            let was = open(path)?;
            was.execute_batch("BEGIN; SELECT count(*) FROM sqlite_master;")
                .map_err(map_query_error)?;
            was
        } else {
            copy(&now)?
        };
        now.busy_timeout(LIVE_WAIT).map_err(map_query_error)?;
        let base = tables(&was)?;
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
        for (name, was) in &self.base {
            if !now.contains_key(name) {
                self.found.insert(
                    name.clone(),
                    Found {
                        table: Some(was.clone()),
                        state: Some(TableState::Dropped),
                        ..Found::default()
                    },
                );
            }
        }
        self.found
            .retain(|name, _| now.contains_key(name) || self.base.contains_key(name));
        let budget = Instant::now() + LIVE_BUDGET;
        for (name, table) in &now {
            let was = self.base.get(name);
            let state = match was {
                None => TableState::Created,
                Some(was) if was.rowid.is_some() != table.rowid.is_some() => TableState::Rebuilt,
                Some(_) => TableState::Compared,
            };
            let mut found = Found {
                table: Some(table.clone()),
                state: Some(state.clone()),
                ..Found::default()
            };
            let limit = (!last).then(|| budget.min(Instant::now() + LIVE_TABLE));
            if !last && self.slow.contains(name) {
                found.state = Some(TableState::AtStop);
            } else if state != TableState::Rebuilt {
                match compare(&self.was, &self.now, name, was, table, limit) {
                    Ok(Some(rows)) => found.take(rows, table),
                    Ok(None) => {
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

    pub fn report(&self) -> RecordingReport {
        let mut tables = Vec::new();
        let mut changes = Vec::new();
        for (name, found) in &self.found {
            let (Some(table), Some(state)) = (&found.table, &found.state) else {
                continue;
            };
            let quiet = matches!(state, TableState::Compared | TableState::Created);
            if quiet && found.rows.is_empty() && found.more == 0 {
                continue;
            }
            let place = tables.len();
            changes.extend(found.rows.iter().enumerate().map(|(i, r)| Timed {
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
                more: found.more,
                more_removed: false,
                unseen: 0,
                row_security: false,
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
            "SELECT t.name, t.wr FROM pragma_table_list t
              WHERE t.schema = 'main' AND t.type = 'table' AND substr(t.name, 1, 7) <> 'sqlite_'",
        )
        .map_err(map_query_error)?;
    let names = read
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))
        .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
        .map_err(map_query_error)?;
    let mut columns = conn
        .prepare("SELECT name, type, pk FROM pragma_table_xinfo(?1) WHERE hidden <> 1")
        .map_err(map_query_error)?;
    let mut out = BTreeMap::new();
    for (name, without_rowid) in names {
        let read = columns
            .query_map([&name], |r| {
                Ok((
                    RecordedColumn {
                        name: r.get(0)?,
                        type_name: r.get(1)?,
                    },
                    r.get::<_, i64>(2)?,
                ))
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .map_err(map_query_error)?;
        let mut key: Vec<usize> = (0..read.len()).filter(|i| read[*i].1 > 0).collect();
        key.sort_by_key(|i| read[*i].1);
        let columns: Vec<_> = read.into_iter().map(|(c, _)| c).collect();
        let is_rowid = |i: &usize| columns[*i].type_name.eq_ignore_ascii_case("integer");
        let key_apart = !without_rowid && !key.is_empty() && !(key.len() == 1 && is_rowid(&key[0]));
        // A column can take one of rowid's names, or all three.
        let rowid = ["rowid", "_rowid_", "oid"]
            .into_iter()
            .find(|n| !columns.iter().any(|c| c.name.eq_ignore_ascii_case(n)))
            .filter(|_| !without_rowid);
        out.insert(
            name,
            Table {
                columns,
                key,
                rowid,
                key_apart,
            },
        );
    }
    Ok(out)
}

/// What differs between two versions of a table.
#[derive(Default)]
struct Differences {
    rows: Vec<FoundRow>,
    /// Of each kind, how many differ in all.
    counts: HashMap<ChangeKind, u64>,
    /// A row holds another primary key than before: its rowid was used
    /// again, or VACUUM gave the rows new ones.
    moved: bool,
}

impl Differences {
    fn push(&mut self, kind: ChangeKind, keep: usize, row: impl FnOnce() -> FoundRow) {
        let count = self.counts.entry(kind).or_default();
        *count += 1;
        if *count <= keep as u64 {
            self.rows.push(row());
        }
    }
}

/// Reads `name` on both sides in the same order. `None` when that takes
/// past `until`.
fn compare(
    was: &Connection,
    now: &Connection,
    name: &str,
    old: Option<&Table>,
    table: &Table,
    until: Option<Instant>,
) -> Result<Option<Differences>, DriverError> {
    let quote = |name: &str| quote_ident(EngineKind::Sqlite, name);
    let ids = if table.rowid.is_some() {
        1
    } else {
        table.key.len()
    };
    if ids == 0 {
        return Err(message("its columns hide its row ids"));
    }
    let has = |column: &RecordedColumn| {
        old.is_some_and(|t| t.columns.iter().any(|c| c.name == column.name))
    };
    // Each side's row ids, then the table's columns as they are now.
    let select = |rowid: Option<&str>, old: bool| {
        let id = match rowid {
            Some(rowid) => rowid.to_string(),
            // Not by the key's own collation, which can call two texts equal.
            None => {
                let key = table.key.iter().map(|i| {
                    let column = quote(&table.columns[*i].name);
                    format!("{column} COLLATE BINARY")
                });
                key.collect::<Vec<_>>().join(", ")
            }
        };
        let columns = table.columns.iter().map(|c| match old && !has(c) {
            true => "NULL".into(),
            false => quote(&c.name),
        });
        let columns = columns.collect::<Vec<_>>().join(", ");
        let order = (1..=ids).map(|i| i.to_string()).collect::<Vec<_>>();
        format!(
            "SELECT {id}, {columns} FROM main.{} ORDER BY {}",
            quote(name),
            order.join(", ")
        )
    };
    let mut now = now
        .prepare(&select(table.rowid, false))
        .map_err(map_query_error)?;
    let mut was = match old {
        Some(old) => was.prepare(&select(old.rowid, true)),
        None => was.prepare("SELECT 1 WHERE 0"),
    }
    .map_err(map_query_error)?;
    let mut now = now.query([]).map_err(map_query_error)?;
    let mut was = was.query([]).map_err(map_query_error)?;
    // Only a column both sides have can differ.
    let same: Vec<bool> = table.columns.iter().map(has).collect();
    let keep = if table.key_apart {
        PAIR_ROWS
    } else {
        TABLE_ROWS
    };

    let mut out = Differences::default();
    let mut steps = 0u32;
    let mut new = now.next().map_err(map_query_error)?;
    let mut old = was.next().map_err(map_query_error)?;
    while new.is_some() || old.is_some() {
        steps = steps.wrapping_add(1);
        if steps.is_multiple_of(512) && until.is_some_and(|until| Instant::now() > until) {
            return Ok(None);
        }
        let order = match (new, old) {
            (Some(new), Some(old)) => order(new, old, ids)?,
            (Some(_), None) => Ordering::Less,
            _ => Ordering::Greater,
        };
        match (new, old) {
            (Some(new), _) if order == Ordering::Less => {
                out.push(ChangeKind::Added, keep, || {
                    whole(new, ids, ChangeKind::Added)
                });
            }
            (_, Some(old)) if order == Ordering::Greater => {
                out.push(ChangeKind::Removed, keep, || {
                    whole(old, ids, ChangeKind::Removed)
                });
            }
            (Some(new), Some(old)) => {
                let mut differ = Vec::new();
                for (i, same) in same.iter().enumerate() {
                    if *same && value(new, ids + i) != value(old, ids + i) {
                        differ.push(i);
                    }
                }
                if differ.iter().any(|i| table.key.contains(i)) {
                    out.moved = true;
                    out.push(ChangeKind::Added, keep, || {
                        whole(new, ids, ChangeKind::Added)
                    });
                    out.push(ChangeKind::Removed, keep, || {
                        whole(old, ids, ChangeKind::Removed)
                    });
                } else if !differ.is_empty() {
                    out.push(ChangeKind::Changed, keep, || {
                        let mut row = whole(new, ids, ChangeKind::Changed);
                        for i in differ {
                            let (a, b) = (value(old, ids + i), value(new, ids + i));
                            let from = first_difference(a, b);
                            row.row[i] = shown(b, from);
                            row.was.push(OldValue {
                                column: i,
                                value: shown(a, from),
                            });
                        }
                        row
                    });
                }
            }
            _ => {}
        }
        if order != Ordering::Greater {
            new = now.next().map_err(map_query_error)?;
        }
        if order != Ordering::Less {
            old = was.next().map_err(map_query_error)?;
        }
    }
    Ok(Some(out))
}

fn value<'a>(row: &'a Row<'_>, i: usize) -> ValueRef<'a> {
    row.get_ref(i).unwrap_or(ValueRef::Null)
}

/// The order SQLite sorts row ids or BINARY keys in.
fn order(a: &Row<'_>, b: &Row<'_>, ids: usize) -> Result<Ordering, DriverError> {
    for i in 0..ids {
        let order = value_order(value(a, i), value(b, i));
        if order != Ordering::Equal {
            return Ok(order);
        }
    }
    Ok(Ordering::Equal)
}

fn value_order(a: ValueRef<'_>, b: ValueRef<'_>) -> Ordering {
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
fn whole(row: &Row<'_>, ids: usize, kind: ChangeKind) -> FoundRow {
    let columns = row.as_ref().column_count();
    FoundRow {
        id: (0..ids).map(|i| shown(value(row, i), 0)).collect(),
        at_ms: 0,
        kind,
        row: (ids..columns).map(|i| shown(value(row, i), 0)).collect(),
        was: Vec::new(),
    }
}

impl Found {
    fn take(&mut self, mut found: Differences, table: &Table) {
        if table.key_apart && !self.pair(&mut found, table) {
            return;
        }
        let mut listed: HashMap<ChangeKind, usize> = HashMap::new();
        found.rows.retain(|r| {
            let n = listed.entry(r.kind).or_default();
            *n += 1;
            *n <= TABLE_ROWS
        });
        self.more = found.counts.values().sum::<u64>() - found.rows.len() as u64;
        self.rows = found.rows;
    }

    /// Rows that only moved to another rowid are matched again by primary
    /// key. False, and the table marked rebuilt, when they are too many.
    fn pair(&mut self, found: &mut Differences, table: &Table) -> bool {
        let count = |kind| found.counts.get(&kind).copied().unwrap_or(0);
        let (added, removed) = (count(ChangeKind::Added), count(ChangeKind::Removed));
        if added == 0 || removed == 0 {
            return true;
        }
        if added.max(removed) > PAIR_ROWS as u64 {
            // Without a rowid that went to another row, the rows are as they seem.
            if found.moved {
                self.state = Some(TableState::Rebuilt);
            }
            return !found.moved;
        }
        let key = |r: &FoundRow| -> Vec<Option<String>> {
            table.key.iter().map(|i| r.row[*i].clone()).collect()
        };
        let mut gone: HashMap<_, _> = HashMap::new();
        for r in &found.rows {
            if r.kind == ChangeKind::Removed {
                gone.insert(key(r), r.row.clone());
            }
        }
        let mut back = HashSet::new();
        for r in &mut found.rows {
            if r.kind != ChangeKind::Added {
                continue;
            }
            let Some(old) = gone.get(&key(r)) else {
                continue;
            };
            back.insert(key(r));
            r.kind = ChangeKind::Changed;
            for (column, value) in old.iter().enumerate() {
                if *value != r.row[column] {
                    r.was.push(OldValue {
                        column,
                        value: value.clone(),
                    });
                }
            }
        }
        let mut same = 0;
        found.rows.retain(|r| match r.kind {
            ChangeKind::Removed => !back.contains(&key(r)),
            ChangeKind::Changed => {
                same += u64::from(r.was.is_empty());
                !r.was.is_empty()
            }
            _ => true,
        });
        // Changed rows may be more than are held: those paired add to them.
        let paired = back.len() as u64;
        for kind in [ChangeKind::Added, ChangeKind::Removed] {
            found.counts.entry(kind).and_modify(|n| *n -= paired);
        }
        *found.counts.entry(ChangeKind::Changed).or_default() += paired - same;
        true
    }

    /// Takes over from the last look: a row that is as it was then keeps its
    /// time, and one that was added and is gone came and went.
    fn follow(&mut self, before: Option<Found>, at_ms: u64) {
        let Some(before) = before else {
            for r in &mut self.rows {
                r.at_ms = at_ms;
            }
            return;
        };
        let had: HashMap<_, _> = before.rows.iter().map(|r| (&r.id, r)).collect();
        for r in &mut self.rows {
            r.at_ms = match had.get(&r.id) {
                Some(old) if old.kind == r.kind && old.row == r.row && old.was == r.was => {
                    old.at_ms
                }
                _ => at_ms,
            };
        }
        // Past the limits a row that isn't listed may still be there.
        if self.state != before.state || self.more > 0 {
            return;
        }
        let here: HashSet<_> = self.rows.iter().map(|r| r.id.clone()).collect();
        let gone = before.rows.into_iter().filter(|r| {
            matches!(r.kind, ChangeKind::Added | ChangeKind::CameAndWent) && !here.contains(&r.id)
        });
        self.rows.extend(gone.take(TABLE_ROWS).map(|r| FoundRow {
            kind: ChangeKind::CameAndWent,
            ..r
        }));
    }
}
