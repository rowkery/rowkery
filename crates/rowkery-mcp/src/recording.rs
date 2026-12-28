//! `start_recording` and `stop_recording`: every row any program wrote to a
//! shared database in between, as the agent may see it. One recording at a
//! time, held in memory only, its rows from its end until the next one
//! starts.
//!
//! A recording holds rows as they were, so what may be shown is judged
//! twice: by the sharing and schema at its start, and by those at the
//! answer, each by the names of its time. What is kept back at either is
//! kept back.

use std::sync::{Arc, Weak};
use std::time::Duration;

use rowkery_core::config::AppConfig;
use rowkery_core::connections::ConnectionRecord;
use rowkery_core::db::postgres::open_session;
use rowkery_core::db::{DriverError, SchemaCatalog};
use rowkery_core::recording::{
    ChangeKind, Engine, RecordedChange, RecordedColumn, RecordedTable, Recording, RecordingEnd,
    RecordingPhase, RecordingState, TableState, TIME_LIMIT,
};
use rowkery_core::Value;
use serde_json::{json, Map, Value as Json};
use tokio::sync::{oneshot, Mutex};

use crate::guard::{cell, CELL_CHARS, PAYLOAD_BYTES};
use crate::target::{read_only, Store, Target, CONNECT_TIMEOUT};
use crate::{access, mask, masked_marks, Outcome, MYSQL_NOT_SHARED};

/// The longest `stop_recording` waits for the last read, under what clients
/// give a call. The read goes on, and the next call has it.
const STOP_WAIT: Duration = Duration::from_secs(30);

/// The longest a recording is held, from its start: its 10 minutes, and time
/// to read the rows.
const KEEP: Duration = Duration::from_secs(40 * 60);
/// The most of an answer that goes to its list of tables.
const TABLES_BYTES: usize = PAYLOAD_BYTES / 4;

pub const NONE: &str = "No recording on this database. start_recording starts one.";

/// The server's recording, if any.
pub type Slot = Mutex<Option<Held>>;

pub struct Held {
    key: (String, String),
    recording: Arc<Recording>,
    /// How its database was shared when it started.
    shared: Arc<Shared>,
}

/// How a database is shared at one moment, and its schema then.
pub struct Shared {
    record: ConnectionRecord,
    database: String,
    catalog: SchemaCatalog,
    marks: Vec<mask::Marked>,
}

impl Shared {
    async fn now(store: &mut Store, target: &Target) -> Result<Self, String> {
        // Read again: one from before a rename would judge by old names.
        let catalog = store.catalog(target, true).await?.catalog.clone();
        Ok(Self {
            record: target.record.clone(),
            database: target.database.clone(),
            catalog,
            marks: masked_marks(store, target).await?,
        })
    }

    fn rule(&self) -> access::Tables<'_> {
        access::tables(&self.record, &self.database).unwrap_or(access::Tables::Only(&[]))
    }

    fn guarded(&self) -> bool {
        self.rule().restricts() || !self.marks.is_empty()
    }

    /// Whether a table is shared; `None` when it isn't in the schema.
    fn allows(&self, schema: &str, name: &str) -> Option<bool> {
        let node = self.catalog.table(schema, name)?;
        Some(self.rule().allows_node(&self.catalog, schema, node))
    }

    /// Whether two names are one: SQLite's ignore case, Postgres's don't.
    fn same(&self, a: &str, b: &str) -> bool {
        match self.record {
            ConnectionRecord::Sqlite(_) => a.eq_ignore_ascii_case(b),
            _ => a == b,
        }
    }

    /// The names of a table's sensitive columns.
    fn marked(&self, schema: &str, name: &str) -> Vec<&str> {
        let above = match self.catalog.table(schema, name) {
            Some(node) => access::above(&self.catalog, schema, node),
            None => vec![(schema, name)],
        };
        let marks = self.marks.iter().filter(|m| {
            let named = |(s, t): &(&str, &str)| self.same(s, &m.schema) && self.same(t, &m.table);
            above.iter().any(named)
        });
        marks.map(|m| m.column.as_str()).collect()
    }

    /// Whether a table with something to keep back is gone from `now`. On
    /// SQLite nothing tells a new table from that one renamed.
    fn lost_one(&self, now: &Shared) -> bool {
        matches!(self.record, ConnectionRecord::Sqlite(_))
            && crate::all_tables(&self.catalog).any(|(schema, t)| {
                now.catalog.table(schema, &t.name).is_none()
                    && (self.allows(schema, &t.name) != Some(true)
                        || !self.marked(schema, &t.name).is_empty())
            })
    }
}

/// What of a table may be shown, by both.
fn shows(start: &Shared, now: &Shared, t: &RecordedTable) -> Shows {
    if !start.guarded() && !now.guarded() {
        return Shows::Masked(Vec::new());
    }
    let then = match &t.origin {
        Some(o) => start.allows(&o.schema, &o.name) == Some(true),
        None => t.state == TableState::Created && !start.lost_one(now),
    };
    let still = now
        .allows(&t.schema, &t.name)
        .unwrap_or_else(|| t.state == TableState::Dropped && now.rule().allows(&t.schema, &t.name));
    if !then || !still {
        return Shows::No;
    }
    let mut marked = now.marked(&t.schema, &t.name);
    let mut were = vec![None; t.columns.len()];
    if let Some(origin) = &t.origin {
        marked.extend(start.marked(&origin.schema, &origin.name));
        match &origin.columns {
            Some(columns) => were.clone_from(columns),
            None if !marked.is_empty() => return Shows::ColumnsChanged,
            None => {}
        }
    }
    let mut masked = Vec::new();
    for mark in marked {
        let named = |(c, was): (&RecordedColumn, &Option<String>)| {
            now.same(&c.name, mark) || was.as_deref().is_some_and(|was| now.same(was, mark))
        };
        let columns = t.columns.iter().zip(&were).map(named);
        let at: Vec<usize> = columns.enumerate().filter(|c| c.1).map(|c| c.0).collect();
        if at.is_empty() {
            return Shows::ColumnsChanged;
        }
        masked.extend(at);
    }
    Shows::Masked(masked)
}

/// Whether the config still shares the database with agents.
fn shared(config: &AppConfig, (connection, database): &(String, String)) -> bool {
    let mut records = config.connections.iter();
    records.any(|c| c.allow_mcp() && c.id() == connection && access::tables(c, database).is_some())
}

/// Drops a recording whose database is no longer shared.
pub fn forget_unshared(slot: &Slot, config: &AppConfig) {
    // One that is starting now was shared a moment ago, and `watch` looks.
    if let Ok(mut slot) = slot.try_lock() {
        slot.take_if(|held| !shared(config, &held.key));
    }
}

/// Ends a recording and drops its rows soon after sharing is turned off, or
/// at the latest after [`KEEP`]. No call may come to do it.
async fn watch(slot: Weak<Slot>, recording: Weak<Recording>, key: (String, String)) {
    let until = tokio::time::Instant::now() + KEEP;
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let Some(slot) = slot.upgrade() else { return };
        if recording.strong_count() == 0 {
            return;
        }
        let kept = AppConfig::load().map_or(true, |config| shared(&config, &key));
        if !kept || tokio::time::Instant::now() >= until {
            let own = |held: &mut Held| recording.ptr_eq(&Arc::downgrade(&held.recording));
            slot.lock().await.take_if(own);
            return;
        }
    }
}

pub async fn start(shared_slot: &Arc<Slot>, store: &mut Store, target: &Target) -> Outcome {
    let mut slot = shared_slot.lock().await;
    let running = slot.as_ref().filter(|held| {
        let phase = held.recording.phase();
        phase.is_some_and(|p| matches!(p, RecordingPhase::Recording | RecordingPhase::Reading))
    });
    if let Some(held) = running {
        let (connection, database) = &held.key;
        return Err(format!(
            "A recording is already running, on connection {connection}, database {database}. stop_recording ends it and returns its rows."
        ));
    }
    let shared = Shared::now(store, target).await?;
    let open = open(target)?;
    let (respond_to, started) = oneshot::channel();
    let runtime = tokio::runtime::Handle::current();
    let recording = Recording::start(0, &runtime, open, TIME_LIMIT, None, respond_to);
    started
        .await
        .unwrap_or_else(|_| Err("The recording didn't start.".into()))?;
    let recording = Arc::new(recording);
    tokio::spawn(watch(
        Arc::downgrade(shared_slot),
        Arc::downgrade(&recording),
        target.key(),
    ));
    *slot = Some(Held {
        key: target.key(),
        recording,
        shared: Arc::new(shared),
    });
    Ok(json!({
        "recording": true,
        "limit_s": TIME_LIMIT.as_secs(),
        "note": "Every program's writes are being recorded. Do what you want to check, then call stop_recording.",
    }))
}

/// Two read-only sessions of its own, or the file.
fn open(
    target: &Target,
) -> Result<impl std::future::Future<Output = Result<Engine, DriverError>> + Send + 'static, String>
{
    let source = match &target.record {
        ConnectionRecord::Postgres(pg) => Ok(read_only(pg, &target.database)),
        ConnectionRecord::Sqlite(sqlite) => Err(sqlite.path.clone()),
        ConnectionRecord::Mysql(_) => return Err(MYSQL_NOT_SHARED.into()),
    };
    Ok(async move {
        let config = match source {
            Ok(config) => config,
            Err(path) => return Engine::sqlite(path).await,
        };
        let session = || async {
            let opened = open_session(config.id.clone(), config.clone());
            tokio::time::timeout(CONNECT_TIMEOUT, opened)
                .await
                .unwrap_or_else(|_| Err(DriverError::Message("Timed out connecting.".into())))
        };
        let (hold, reader) = (session().await?, session().await?);
        Engine::postgres(hold, reader).await
    })
}

/// A recording that ended, and how its database was shared at its start.
pub struct Ended {
    state: RecordingState,
    shared: Arc<Shared>,
}

/// Ends the target's recording and waits for its last read.
pub async fn end(slot: &Slot, target: &Target) -> Result<Ended, String> {
    let (recording, shared) = {
        let slot = slot.lock().await;
        let held = slot.as_ref().filter(|held| held.key == target.key());
        let held = held.ok_or(NONE)?;
        (held.recording.clone(), held.shared.clone())
    };
    recording.stop();
    let until = tokio::time::Instant::now() + STOP_WAIT;
    loop {
        let done = recording.phase() == Some(RecordingPhase::Done);
        if done || tokio::time::Instant::now() >= until {
            let state = recording.state(None).ok_or(NONE)?;
            return Ok(Ended { state, shared });
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// `stop_recording`'s answer: what `ended` holds, from the `skip`th change
/// on, of one table or all; and how many changes that is.
pub async fn answer(
    ended: Ended,
    store: &mut Store,
    target: &Target,
    table: Option<&str>,
    skip: usize,
) -> Result<(Json, usize), String> {
    let Ended { state, shared } = ended;
    if state.phase != RecordingPhase::Done {
        let note = "It has stopped, and Rowkery is still reading the tables. Call stop_recording again for the rows.";
        return Ok((json!({ "state": "reading", "note": note }), 0));
    }
    let now = Shared::now(store, target).await?;
    let report = state.report.unwrap_or_default();
    let tables = report.tables.iter();
    let masked: Vec<Shows> = tables.map(|t| shows(&shared, &now, t)).collect();
    let key = if masked
        .iter()
        .any(|m| matches!(m, Shows::Masked(at) if !at.is_empty()))
    {
        Some(crate::mask_key(target).await?)
    } else {
        None
    };
    let mut shaper = Shaper {
        key,
        ..Shaper::default()
    };

    let wanted = |t: &RecordedTable| {
        table.is_none_or(|name| {
            let name = name.trim().replace('"', "");
            name.eq_ignore_ascii_case(&t.name)
                || name.eq_ignore_ascii_case(&format!("{}.{}", t.schema, t.name))
        })
    };
    let mut counts = vec![[0u64; 4]; report.tables.len()];
    let mut moments: Vec<Json> = Vec::new();
    let (mut size, mut seen, mut sent, mut more) = (0, 0, 0, false);
    for moment in &report.moments {
        let mut changes = Vec::new();
        for change in &moment.changes {
            let t = &report.tables[change.table];
            let Shows::Masked(at) = &masked[change.table] else {
                continue;
            };
            if !wanted(t) {
                continue;
            }
            counts[change.table][change.kind as usize] += 1;
            seen += 1;
            if seen <= skip || more {
                continue;
            }
            let shaped = shaper.change(t, change, at);
            size += shaped.to_string().len() + 1;
            // The first always goes, or the next call would be no further.
            if size > PAYLOAD_BYTES - TABLES_BYTES && sent > 0 {
                more = true;
                continue;
            }
            sent += 1;
            changes.push(shaped);
        }
        if !changes.is_empty() {
            let at_s = (moment.at_ms / 100) as f64 / 10.0;
            moments.push(json!({ "at_s": at_s, "changes": changes }));
        }
    }

    let hidden = masked.iter().filter(|m| matches!(m, Shows::No)).count();
    let mut notes = Vec::new();
    let mut tables = Vec::new();
    let (mut size, mut unlisted) = (0, 0);
    for (i, t) in report.tables.iter().enumerate() {
        // The first answer has them all.
        if skip > 0 || !wanted(t) {
            continue;
        }
        let mut out = json!({ "table": format!("{}.{}", t.schema, t.name) });
        match &masked[i] {
            Shows::No => continue,
            Shows::ColumnsChanged => {
                out["notes"] =
                    json!(["left out: its columns changed, and one of them is sensitive"])
            }
            Shows::Masked(_) => {
                let kinds = ["added", "changed", "removed", "added_then_removed"];
                for (kind, n) in kinds.iter().zip(counts[i]).filter(|(_, n)| *n > 0) {
                    out[*kind] = json!(n);
                }
                let left_out = left_out(t);
                if !left_out.is_empty() {
                    out["notes"] = json!(left_out);
                }
            }
        }
        size += out.to_string().len() + 1;
        if size > TABLES_BYTES {
            unlisted += 1;
        } else {
            tables.push(out);
        }
    }
    if unlisted > 0 {
        notes.push(format!("{unlisted} more tables were written to or changed"));
    }
    // The same for one that isn't shared as for one that isn't there.
    if skip == 0 && tables.is_empty() && table.is_some() {
        notes.push("no writes to a table of that name that is shared with you".into());
    }
    if shaper.cut {
        notes.push(format!("text over {CELL_CHARS} chars was cut"));
    }
    let mut out = json!({
        "state": "done",
        "recorded_s": state.elapsed_ms / 1000,
        "ended": match &state.ended {
            Some(RecordingEnd::TimeLimit) => "time limit".to_string(),
            Some(RecordingEnd::Lost { message }) => {
                format!("connection lost, so only what was seen until then is here: {message}")
            }
            _ => "stopped".to_string(),
        },
        "moments": moments,
    });
    if skip == 0 {
        out["tables"] = json!(tables);
    }
    if more {
        out["next_skip"] = json!(skip + sent);
    }
    // Not when asked for one table: it may be the one kept back.
    if hidden > 0 && table.is_none() && skip == 0 {
        out["not_shared"] = json!(format!(
            "{hidden} more table(s) not shared with you were written to or changed."
        ));
    }
    if !notes.is_empty() {
        out["notes"] = json!(notes);
    }
    Ok((out, sent))
}

/// What an agent sees of a recorded table.
enum Shows {
    /// It isn't shared.
    No,
    /// Its sensitive columns can't be told from the others any more.
    ColumnsChanged,
    /// Its rows, with these columns as stand-ins.
    Masked(Vec<usize>),
}

#[derive(Default)]
struct Shaper {
    key: Option<String>,
    cut: bool,
}

impl Shaper {
    fn value(&mut self, value: &Option<String>, masked: bool) -> Json {
        let value = value.clone().map_or(Value::Null, Value::Text);
        match (&self.key, masked) {
            (Some(key), true) => mask::stand_in(key.as_bytes(), &value),
            (None, true) => Json::Null,
            _ => cell(&value, &mut self.cut),
        }
    }

    fn change(&mut self, t: &RecordedTable, change: &RecordedChange, masked: &[usize]) -> Json {
        let mut row = |columns: &mut dyn Iterator<Item = (usize, &Option<String>)>| {
            let named = columns.filter_map(|(i, v)| {
                let name = t.columns.get(i)?.name.clone();
                Some((name, self.value(v, masked.contains(&i))))
            });
            Json::Object(named.collect::<Map<_, _>>())
        };
        let mut out = json!({ "table": format!("{}.{}", t.schema, t.name) });
        let kept = |(_, v): &(usize, &Option<String>)| v.is_some();
        out["change"] = json!(match change.kind {
            ChangeKind::Added => "added",
            ChangeKind::Changed if change.was.is_empty() => "saved again, same values",
            ChangeKind::Changed => "changed",
            ChangeKind::Removed => "removed",
            ChangeKind::CameAndWent => "added, then removed",
        });
        if change.kind != ChangeKind::Changed || t.key.is_empty() {
            out["row"] = row(&mut change.row.iter().enumerate().filter(kept));
        } else {
            out["key"] = row(&mut t.key.iter().map(|i| (*i, &change.row[*i])));
        }
        if !change.was.is_empty() {
            out["was"] = row(&mut change.was.iter().map(|w| (w.column, &w.value)));
            out["now"] = row(&mut change.was.iter().map(|w| (w.column, &change.row[w.column])));
        }
        out
    }
}

/// What the rows listed for a table leave out.
fn left_out(t: &RecordedTable) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    match &t.state {
        TableState::Compared => {}
        TableState::Created => out.push("made while recording".into()),
        TableState::Dropped => {
            out.push("dropped while recording: the rows it held can't be listed".into())
        }
        TableState::Emptied => {
            out.push("emptied or rebuilt: the rows it held before can't be listed".into())
        }
        TableState::Rebuilt => {
            out.push("rebuilt: its old and new rows can't be compared, so none are listed".into())
        }
        TableState::AtStop => out.push("written to, but not read".into()),
        TableState::Unread { message } => out.push(format!("couldn't be read: {message}")),
    }
    if t.more > 0 {
        out.push(format!("{} more rows were written than are listed", t.more));
    }
    if t.more_removed {
        out.push("more rows were removed than are listed or counted".into());
    }
    if t.unseen > 0 {
        out.push(format!(
            "up to {} rows may have been added and removed again without being seen, or rolled back",
            t.unseen
        ));
    }
    if t.row_security {
        out.push("row security may hide some rows from this login".into());
    }
    out
}
