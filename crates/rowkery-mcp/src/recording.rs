//! `start_recording` and `stop_recording`: every row any program wrote to a
//! shared database in between, as the agent may see it. One recording at a
//! time, held in memory only, its rows from its end until the next one
//! starts.
//!
//! A recording holds rows as they were, so what may be shown is judged
//! twice: by the sharing and schema at its start, and by those at the
//! answer. A table or column kept back at either is kept back.

use std::sync::Arc;
use std::time::Duration;

use rowkery_core::connections::ConnectionRecord;
use rowkery_core::db::postgres::open_session;
use rowkery_core::db::{DriverError, SchemaCatalog};
use rowkery_core::recording::{
    ChangeKind, Engine, RecordedChange, RecordedTable, Recording, RecordingEnd, RecordingPhase,
    RecordingState, TableState, TIME_LIMIT,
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

pub const NONE: &str = "No recording on this database. start_recording starts one.";

/// The server's recording, if any.
pub type Slot = Mutex<Option<Held>>;

pub struct Held {
    key: (String, String),
    recording: Arc<Recording>,
    /// How its database was shared when it started.
    shared: Arc<Shared>,
}

impl Held {
    pub fn connection(&self) -> &str {
        &self.key.0
    }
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
        let restricts = crate::rule(target).restricts();
        let guarded = restricts || !target.record.masked_columns(&target.database).is_empty();
        let catalog = store.catalog(target, guarded).await?.catalog.clone();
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

    /// Whether the table is shared; `None` when it isn't in the schema.
    fn allows(&self, t: &RecordedTable) -> Option<bool> {
        let node = self.catalog.table(&t.schema, &t.name)?;
        Some(self.rule().allows_node(&self.catalog, &t.schema, node))
    }

    /// The places of its sensitive columns; `None` when one isn't there.
    fn masked(&self, t: &RecordedTable) -> Option<Vec<usize>> {
        let own = [(t.schema.as_str(), t.name.as_str())];
        let above = match self.catalog.table(&t.schema, &t.name) {
            Some(node) => access::above(&self.catalog, &t.schema, node),
            None => own.into(),
        };
        self.marks
            .iter()
            .filter(|m| above.contains(&(m.schema.as_str(), m.table.as_str())))
            .map(|m| {
                let named = |c: &str| c.eq_ignore_ascii_case(&m.column);
                t.columns.iter().position(|c| named(&c.name))
            })
            .collect()
    }
}

/// Whether a table's writes may be shown, by both.
fn shown(start: &Shared, now: &Shared, t: &RecordedTable) -> bool {
    if !start.guarded() && !now.guarded() {
        return true;
    }
    match (start.allows(t), now.allows(t)) {
        (Some(then), Some(now)) => then && now,
        // New under this name: made since, or another table renamed to it.
        (None, Some(now)) => now && t.state == TableState::Created,
        (Some(then), None) => {
            then && t.state == TableState::Dropped && now.rule().allows(&t.schema, &t.name)
        }
        (None, None) => false,
    }
}

pub async fn start(slot: &Slot, store: &mut Store, target: &Target) -> Outcome {
    let mut slot = slot.lock().await;
    let running = slot.as_ref().filter(|held| {
        let state = held.recording.state(None);
        state
            .is_some_and(|s| matches!(s.phase, RecordingPhase::Recording | RecordingPhase::Reading))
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
    *slot = Some(Held {
        key: target.key(),
        recording: Arc::new(recording),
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
        let state = recording.state(Some(0)).ok_or(NONE)?;
        if state.phase == RecordingPhase::Done || tokio::time::Instant::now() >= until {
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
    let mut masked = Vec::new();
    for t in &report.tables {
        masked.push(match (shared.masked(t), now.masked(t)) {
            _ if !shown(&shared, &now, t) => Shows::No,
            (Some(then), Some(now)) => Shows::Masked([then, now].concat()),
            _ => Shows::ColumnGone,
        });
    }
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
            if size > PAYLOAD_BYTES && sent > 0 {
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

    let mut tables = Vec::new();
    for (i, t) in report.tables.iter().enumerate() {
        let name = format!("{}.{}", t.schema, t.name);
        if !wanted(t) {
            continue;
        }
        match &masked[i] {
            Shows::No => continue,
            Shows::ColumnGone => tables.push(json!({
                "table": name,
                "notes": ["left out: a sensitive column of it was renamed or removed"],
            })),
            Shows::Masked(_) => {
                let mut out = json!({ "table": name });
                let kinds = ["added", "changed", "removed", "added_then_removed"];
                for (kind, n) in kinds.iter().zip(counts[i]).filter(|(_, n)| *n > 0) {
                    out[*kind] = json!(n);
                }
                let notes = notes(t);
                if !notes.is_empty() {
                    out["notes"] = json!(notes);
                }
                tables.push(out);
            }
        }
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
        "tables": tables,
        "moments": moments,
    });
    if more {
        out["next_skip"] = json!(skip + sent);
    }
    // Not when asked for one table: it may be the one kept back.
    let hidden = masked.iter().filter(|m| matches!(m, Shows::No)).count();
    if hidden > 0 && table.is_none() {
        out["not_shared"] = json!(format!(
            "{hidden} more table(s) not shared with you were written to or changed."
        ));
    }
    if shaper.cut {
        out["notes"] = json!([format!("text over {CELL_CHARS} chars was cut")]);
    }
    Ok((out, sent))
}

/// What an agent sees of a recorded table.
enum Shows {
    /// It isn't shared.
    No,
    /// A sensitive column can't be told from the others any more.
    ColumnGone,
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
            let named = columns.map(|(i, v)| {
                let name = t.columns.get(i).map(|c| c.name.clone());
                (name.unwrap_or_default(), self.value(v, masked.contains(&i)))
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
fn notes(t: &RecordedTable) -> Vec<String> {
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
