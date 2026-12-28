//! Recording what other programs write to a window's database: one task per
//! window owns the two sessions it needs (two connections to a SQLite file),
//! from Record until its last read, and the tab asks how it's going.
//!
//! Postgres sessions are leased and never parked, so the idle sweep and a tab in
//! need of a place can't take them; they count toward the connection's cap
//! like any other. While one holds the snapshot the server can't clean up
//! old rows in that database, so a recording ends by itself after
//! [`TIME_LIMIT`].

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rowkery_core::db::postgres::{
    cancel_with_token, session_ping, CancelVia, PostgresSession, Recorder, COUNTERS_LAG,
};
use rowkery_core::db::sqlite::{SqliteInterruptHandle, SqliteRecorder};
use rowkery_core::db::DriverError;
use rowkery_core::recording::RecordingReport;
use serde::{Deserialize, Serialize};
use tokio::runtime::Handle;
use tokio::sync::{oneshot, Notify};
use tokio::task::AbortHandle;
use tokio::time::{sleep, Instant};
use tokio_postgres::CancelToken;

use crate::pool::{self, Slot};
use crate::sessions::Target;

/// The longest a recording runs.
pub const TIME_LIMIT: Duration = Duration::from_secs(10 * 60);
/// How exactly a write is timed.
const TICK: Duration = Duration::from_millis(200);
/// The least time between two looks for rows, and how many times a look's
/// own time to wait at least, so looking stays under a tenth of the load.
const LOOK_EVERY: Duration = Duration::from_secs(1);
const LOOK_SHARE: u32 = 10;
/// The session holding the snapshot is spoken to this often, so no router
/// drops it as idle.
const KEEP_ALIVE: Duration = Duration::from_secs(30);
const NO_REPLY: &str = "The server stopped answering";
/// A tick or a look with no answer for this long means the connection is
/// gone; the read at Stop may take longer.
const NO_ANSWER: Duration = Duration::from_secs(20);
const LOOK_LIMIT: Duration = Duration::from_secs(60);
const STOP_LIMIT: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingPhase {
    Recording,
    /// Stopped, and reading every table.
    Reading,
    /// All there but what the server's counters still have to say.
    Checking,
    Done,
}

/// Why a recording ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RecordingEnd {
    Stopped,
    TimeLimit,
    /// The connection went: only what was seen until then is known.
    Lost {
        message: String,
    },
}

/// How a window's recording is going.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordingState {
    /// Tells one recording of the window from the next.
    pub id: u64,
    pub phase: RecordingPhase,
    pub ended: Option<RecordingEnd>,
    /// How long it has recorded, or did.
    pub elapsed_ms: u64,
    pub limit_ms: u64,
    /// Goes up with every new report.
    pub revision: u64,
    /// `None` when the caller has this revision.
    pub report: Option<RecordingReport>,
}

struct Progress {
    /// Writes are being recorded (or were): until then there is nothing to
    /// show, and a start that fails never gets here.
    begun: bool,
    phase: RecordingPhase,
    ended: Option<RecordingEnd>,
    started: Instant,
    elapsed: Option<Duration>,
    revision: u64,
    report: RecordingReport,
    /// Stop what the two sessions run when the recording is dropped.
    cancel: Vec<Cancel>,
}

enum Cancel {
    Postgres(CancelToken, CancelVia),
    Sqlite(SqliteInterruptHandle),
}

/// What a recording records.
pub(crate) enum Source {
    Postgres(Box<Target>),
    /// The file's path.
    Sqlite(String),
}

/// A window's recording, from the first moment of starting it. Dropping it
/// ends it at once and closes its sessions.
pub(crate) struct Recording {
    id: u64,
    limit: Duration,
    progress: Arc<Mutex<Progress>>,
    stop: Arc<Notify>,
    task: AbortHandle,
    runtime: Handle,
    /// The window's last recording, shown until this one has begun, so a
    /// start that fails loses nothing.
    before: Option<Box<Recording>>,
}

impl Recording {
    /// Starts recording; `respond_to` hears once writes are being recorded,
    /// or why they can't be. `before` is the window's last one: still
    /// running, it ends here.
    pub fn start(
        id: u64,
        runtime: &Handle,
        source: Source,
        limit: Duration,
        before: Option<Recording>,
        respond_to: oneshot::Sender<Result<(), String>>,
    ) -> Self {
        let mut before = before.filter(Recording::settle).map(Box::new);
        if let Some(before) = &mut before {
            before.before = None;
        }
        let progress = Arc::new(Mutex::new(Progress {
            begun: false,
            phase: RecordingPhase::Recording,
            ended: None,
            started: Instant::now(),
            elapsed: None,
            revision: 0,
            report: RecordingReport::default(),
            cancel: Vec::new(),
        }));
        let stop = Arc::new(Notify::new());
        let task = runtime.spawn({
            let (progress, stop) = (progress.clone(), stop.clone());
            async move {
                match Engine::open(source).await {
                    Ok(engine) => {
                        update(&progress, |p| {
                            p.begun = true;
                            p.started = Instant::now();
                            p.cancel = engine.cancel();
                        });
                        let _ = respond_to.send(Ok(()));
                        run(&progress, &stop, limit, engine).await;
                        update(&progress, |p| p.cancel.clear());
                    }
                    Err(e) => {
                        let _ = respond_to.send(Err(e.into_message()));
                    }
                }
            }
        });
        Self {
            id,
            limit,
            progress,
            stop,
            task: task.abort_handle(),
            runtime: runtime.clone(),
            before,
        }
    }

    /// Ends it and reads what was written; [`Self::state`] follows along.
    pub fn stop(&self) {
        self.stop.notify_one();
    }

    /// Whether its rows can stay as they are. One that only waits for the
    /// last counters stops waiting.
    fn settle(&self) -> bool {
        let Ok(mut p) = self.progress.lock() else {
            return false;
        };
        if p.begun && p.phase == RecordingPhase::Checking {
            self.task.abort();
            p.phase = RecordingPhase::Done;
        }
        p.begun && p.phase == RecordingPhase::Done
    }

    /// How it's going, with the report unless `seen` is its revision.
    pub fn state(&self, seen: Option<u64>) -> Option<RecordingState> {
        let p = self.progress.lock().ok()?;
        if !p.begun {
            return self.before.as_ref()?.state(seen);
        }
        let elapsed = p.elapsed.unwrap_or_else(|| p.started.elapsed());
        Some(RecordingState {
            id: self.id,
            phase: p.phase,
            ended: p.ended.clone(),
            elapsed_ms: elapsed.as_millis() as u64,
            limit_ms: self.limit.as_millis() as u64,
            revision: p.revision,
            report: (seen != Some(p.revision)).then(|| p.report.clone()),
        })
    }
}

impl Drop for Recording {
    fn drop(&mut self) {
        self.task.abort();
        let Ok(mut progress) = self.progress.lock() else {
            return;
        };
        for cancel in progress.cancel.drain(..) {
            match cancel {
                Cancel::Postgres(token, via) => {
                    self.runtime.spawn(async move {
                        let _ = cancel_with_token(token, via).await;
                    });
                }
                Cancel::Sqlite(handle) => handle.interrupt(),
            }
        }
    }
}

fn update(progress: &Mutex<Progress>, change: impl FnOnce(&mut Progress)) {
    if let Ok(mut p) = progress.lock() {
        change(&mut p);
    }
}

fn found(progress: &Mutex<Progress>, engine: &Engine) {
    let report = engine.report();
    update(progress, |p| {
        if p.report != report {
            p.report = report;
            p.revision += 1;
        }
    });
}

/// The session holding the snapshot, the one that reads, and the recorder.
async fn open(target: Target) -> Result<(PostgresSession, PostgresSession, Recorder), DriverError> {
    let refused = || {
        DriverError::Message(format!(
            "All {} connections Rowkery keeps to this server are busy. Finish or close a tab, then record again.",
            pool::MAX_SESSIONS
        ))
    };
    // Checked first: making room may close an idle tab's session, which is
    // worth it only for a recording that then starts.
    let room = target.pool.lock();
    if !room.is_ok_and(|mut p| p.has_room(&target.connection_id, 2)) {
        return Err(refused());
    }
    let lease = async || {
        pool::lease(
            &target.pool,
            &target.window_id,
            Slot::Recording,
            target.generation,
            target.connection_id.clone(),
            target.config.clone(),
        )
        .await
        .map(|lease| lease.session)
    };
    let (hold, reader) = (lease().await?, lease().await?);
    // Past the cap a session is for one short use, not for minutes.
    if !hold.holds() || !reader.holds() {
        return Err(refused());
    }
    let recorder = Recorder::start(&hold, &reader).await?;
    Ok((hold, reader, recorder))
}

/// The recorder and what it reads with.
enum Engine {
    Postgres {
        hold: Box<PostgresSession>,
        reader: Box<PostgresSession>,
        recorder: Box<Recorder>,
        alive_at: Instant,
    },
    /// `None` only while a read has it.
    Sqlite(Option<Box<SqliteRecorder>>),
}

impl Engine {
    async fn open(source: Source) -> Result<Self, DriverError> {
        match source {
            Source::Postgres(target) => {
                let (hold, reader, recorder) = open(*target).await?;
                Ok(Self::Postgres {
                    hold: Box::new(hold),
                    reader: Box::new(reader),
                    recorder: Box::new(recorder),
                    alive_at: Instant::now() + KEEP_ALIVE,
                })
            }
            Source::Sqlite(path) => {
                let started = blocking(move || SqliteRecorder::start(&path)).await?;
                Ok(Self::Sqlite(Some(Box::new(started))))
            }
        }
    }

    fn cancel(&self) -> Vec<Cancel> {
        match self {
            Self::Postgres { hold, reader, .. } => [hold, reader]
                .map(|s| Cancel::Postgres(s.cancel_token.clone(), s.cancel_via.clone()))
                .into(),
            Self::Sqlite(recorder) => recorder
                .iter()
                .flat_map(|r| r.interrupts().map(Cancel::Sqlite))
                .collect(),
        }
    }

    fn report(&self) -> RecordingReport {
        match self {
            Self::Postgres { recorder, .. } => recorder.report(),
            Self::Sqlite(recorder) => recorder.as_ref().map(|r| r.report()).unwrap_or_default(),
        }
    }

    /// The shortest time between two looks. SQLite says when something was
    /// written, not what: the sooner it looks, the better a row's time.
    fn rest(&self) -> Duration {
        match self {
            Self::Postgres { .. } => LOOK_EVERY,
            Self::Sqlite(_) => Duration::ZERO,
        }
    }

    /// Whether to look.
    async fn tick(&mut self) -> Result<bool, DriverError> {
        match self {
            Self::Postgres {
                hold,
                reader,
                recorder,
                alive_at,
            } => {
                if hold.is_closed() {
                    return Err(DriverError::Message(
                        "The server closed the connection".into(),
                    ));
                }
                if Instant::now() >= *alive_at {
                    if !session_ping(hold, NO_ANSWER).await {
                        return Err(DriverError::Message(NO_REPLY.into()));
                    }
                    *alive_at = Instant::now() + KEEP_ALIVE;
                }
                let moved = within(NO_ANSWER, recorder.tick(reader)).await?;
                // The counters name a big table up to this long after it was written.
                Ok(moved || recorder.quiet_for() < COUNTERS_LAG + LOOK_EVERY)
            }
            Self::Sqlite(recorder) => sqlite(recorder, SqliteRecorder::tick).await,
        }
    }

    async fn look(&mut self) -> Result<(), DriverError> {
        match self {
            Self::Postgres {
                reader, recorder, ..
            } => within(LOOK_LIMIT, recorder.look(reader)).await,
            Self::Sqlite(recorder) => sqlite(recorder, SqliteRecorder::look).await,
        }
    }

    /// The read at Stop.
    async fn finish(&mut self) -> Result<(), DriverError> {
        match self {
            Self::Postgres {
                hold,
                reader,
                recorder,
                ..
            } => within(STOP_LIMIT, recorder.finish(hold, reader)).await,
            Self::Sqlite(recorder) => sqlite(recorder, SqliteRecorder::finish).await,
        }
    }

    /// Whether anything is left to hear after the read at Stop.
    async fn finish_late(&mut self) -> Result<(), DriverError> {
        let Self::Postgres {
            hold,
            reader,
            recorder,
            ..
        } = self
        else {
            return Ok(());
        };
        // The last write may still be on its way to the counters.
        sleep(COUNTERS_LAG.saturating_sub(recorder.quiet_for())).await;
        within(STOP_LIMIT, recorder.finish_late(hold, reader)).await
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, DriverError> + Send + 'static,
) -> Result<T, DriverError> {
    let done = tokio::task::spawn_blocking(work).await;
    done.unwrap_or_else(|e| Err(DriverError::Message(e.to_string())))
}

/// Reads with the recorder on a thread that may block, and puts it back.
async fn sqlite<T: Send + 'static>(
    slot: &mut Option<Box<SqliteRecorder>>,
    read: impl FnOnce(&mut SqliteRecorder) -> Result<T, DriverError> + Send + 'static,
) -> Result<T, DriverError> {
    let Some(mut recorder) = slot.take() else {
        return Err(DriverError::Message("The last read didn't end".into()));
    };
    let (recorder, done) = blocking(move || {
        let done = read(&mut recorder);
        Ok((recorder, done))
    })
    .await?;
    *slot = Some(recorder);
    done
}

/// `work`, or an error when there is no answer within `limit`.
async fn within<T>(
    limit: Duration,
    work: impl Future<Output = Result<T, DriverError>>,
) -> Result<T, DriverError> {
    tokio::time::timeout(limit, work)
        .await
        .unwrap_or_else(|_| Err(DriverError::Message(NO_REPLY.into())))
}

async fn run(progress: &Mutex<Progress>, stop: &Notify, limit: Duration, mut engine: Engine) {
    let end = match watch(progress, stop, limit, &mut engine).await {
        Ok(end) => end,
        Err(e) => return lost(progress, e),
    };
    update(progress, |p| {
        p.phase = RecordingPhase::Reading;
        p.ended = Some(end);
        p.elapsed = Some(p.started.elapsed());
    });
    if let Err(e) = engine.finish().await {
        found(progress, &engine);
        return lost(progress, e);
    }
    found(progress, &engine);
    update(progress, |p| p.phase = RecordingPhase::Checking);
    match engine.finish_late().await {
        Ok(()) => {
            found(progress, &engine);
            update(progress, |p| p.phase = RecordingPhase::Done);
        }
        Err(e) => lost(progress, e),
    }
}

fn lost(progress: &Mutex<Progress>, error: DriverError) {
    update(progress, |p| {
        p.phase = RecordingPhase::Done;
        p.elapsed.get_or_insert(p.started.elapsed());
        p.ended = Some(RecordingEnd::Lost {
            message: error.into_message(),
        });
    });
}

/// Records until Stop, the limit, or a lost connection.
async fn watch(
    progress: &Mutex<Progress>,
    stop: &Notify,
    limit: Duration,
    engine: &mut Engine,
) -> Result<RecordingEnd, DriverError> {
    let started = Instant::now();
    let mut look_at = Instant::now();
    let mut due = false;
    loop {
        tokio::select! {
            () = stop.notified() => return Ok(RecordingEnd::Stopped),
            () = sleep(TICK) => {}
        }
        if started.elapsed() >= limit {
            return Ok(RecordingEnd::TimeLimit);
        }
        due |= engine.tick().await?;
        if due && Instant::now() >= look_at {
            let from = Instant::now();
            if matches!(engine, Engine::Sqlite(_)) {
                // Short, and its recorder comes back only when it's done.
                engine.look().await?;
            } else {
                // Stop doesn't wait for a look: the read that follows has it all.
                tokio::select! {
                    () = stop.notified() => return Ok(RecordingEnd::Stopped),
                    looked = engine.look() => looked?,
                }
            }
            found(progress, engine);
            look_at = Instant::now() + engine.rest().max(from.elapsed() * LOOK_SHARE);
            due = false;
        }
    }
}
