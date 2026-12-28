//! ⌘K's Paste any ID: finds the rows a pasted ID belongs to, on the window's
//! Quick Look session (never a tab's), READ ONLY and bounded in time. Which
//! columns to ask, and how, is `rowkery_core::find_id`.

use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use rowkery_core::connections::{MysqlConnection, PostgresConnection};
use rowkery_core::db::mysql::{
    self, session_bound_reads, session_execute, session_numbers, session_query_stream,
};
use rowkery_core::db::postgres::{session_first_row, session_id_keys, session_read_only};
use rowkery_core::db::sqlite::SqliteDriver;
use rowkery_core::db::{Driver, DriverError, EngineKind, RowBatch, Value};
use rowkery_core::find_id::{IdKey, Probe};
use serde::Serialize;

use crate::mysql::MysqlSlot;
use crate::pool::{self, Lease, SharedPool, Slot};
use crate::{first_row, FollowRow, QUICK_LOOK_LIMIT};

/// A window's columns with a unique index, read the first time an ID is
/// pasted. A schema reload or another connection gives the window a new,
/// empty one, so a search under way can't fill it with what it read before.
pub(crate) type IdKeys = Arc<OnceLock<Vec<IdKey>>>;

/// How long the server may spend on one statement (fifty index lookups).
const STATEMENT_LIMIT: Duration = Duration::from_secs(1);
/// Rows read back at most: a short ID can be in many linked tables.
const MAX_ROWS: usize = 20;
/// A newer paste stopped this one.
const REPLACED: &str = "A newer ID took this one's place";

/// Which ID to find, and where.
#[derive(Debug)]
pub(crate) struct Ask {
    pub text: String,
    /// Only these tables (schema, table), the likeliest first.
    pub near: Option<Vec<(String, String)>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FoundId {
    pub hits: Vec<IdHit>,
    /// Tables asked, and tables that couldn't be (locked, or out of time).
    pub checked: usize,
    pub unread: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct IdHit {
    pub schema: String,
    pub table: String,
    pub column: String,
    /// No columns when the row couldn't be read: the login may see only some
    /// of them, or time ran out. The ID is there all the same.
    #[serde(flatten)]
    pub found: FollowRow,
}

fn outcome(probe: &Probe, rows: Vec<Option<FollowRow>>) -> FoundId {
    let (checked, unread) = probe.tables();
    let hits = probe
        .hits()
        .into_iter()
        .zip(rows.into_iter().chain(std::iter::repeat(None)))
        .map(|((k, _), row)| IdHit {
            schema: k.schema.clone(),
            table: k.table.clone(),
            column: k.column.clone(),
            found: row.unwrap_or(FollowRow {
                columns: Vec::new(),
                row: Vec::new(),
            }),
        });
    FoundId {
        hits: hits.collect(),
        checked,
        unread,
    }
}

fn row_reads(probe: &Probe) -> Vec<String> {
    let reads = probe.hits().into_iter().map(|(_, sql)| sql);
    reads.take(MAX_ROWS).collect()
}

fn numbers(rows: Vec<Vec<Option<String>>>) -> Vec<usize> {
    let first = |r: Vec<Option<String>>| r.into_iter().next()??.parse().ok();
    rows.into_iter().filter_map(first).collect()
}

fn replaced<T>() -> Result<T, DriverError> {
    Err(DriverError::Message(REPLACED.into()))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn postgres(
    pool: SharedPool,
    window_id: String,
    generation: u64,
    connection_id: String,
    config: PostgresConnection,
    keys: IdKeys,
    ask: Ask,
    superseded: impl Fn() -> bool,
) -> Result<FoundId, DriverError> {
    let Lease {
        session, out: _out, ..
    } = pool::lease(
        &pool,
        &window_id,
        Slot::QuickLook,
        generation,
        connection_id,
        config,
    )
    .await?;
    let search = async {
        if superseded() {
            return replaced();
        }
        let started = Instant::now();
        if keys.get().is_none() {
            let read = session_id_keys(&session).await?;
            let _ = keys.set(read);
        }
        let keys = keys.get().map_or(&[][..], Vec::as_slice);
        let mut probe = Probe::new(EngineKind::Postgres, keys, &ask.text, ask.near.as_deref());
        while started.elapsed() < QUICK_LOOK_LIMIT {
            let Some(sql) = probe.next_sql() else { break };
            let found = session_read_only(&session, &sql, STATEMENT_LIMIT).await;
            if superseded() {
                return replaced();
            }
            match found {
                Err(e) if session.is_closed() => return Err(e),
                found => probe.answer(found.ok().map(numbers)),
            }
        }
        let mut rows = Vec::new();
        for sql in row_reads(&probe) {
            if started.elapsed() >= QUICK_LOOK_LIMIT {
                break;
            }
            let read = session_first_row(&session, &sql, STATEMENT_LIMIT).await;
            rows.push(read.and_then(|b| first_row(vec![b])));
        }
        Ok(outcome(&probe, rows))
    };
    // The server stops each statement itself; past that the link is dead,
    // and the session goes with it.
    let Ok(found) = tokio::time::timeout(QUICK_LOOK_LIMIT * 2, search).await else {
        return Err(DriverError::Message("The server didn't answer".into()));
    };
    if !session.is_closed() {
        pool::give_back(&pool, &window_id, Slot::QuickLook, generation, session);
    }
    found
}

pub(crate) async fn mysql(
    slot: MysqlSlot,
    connection_id: String,
    config: MysqlConnection,
    keys: IdKeys,
    ask: Ask,
    superseded: impl Fn() -> bool,
) -> Result<FoundId, DriverError> {
    let Lease {
        mut session,
        out: _out,
        ..
    } = pool::lease(
        &slot.pool,
        &slot.window_id,
        Slot::QuickLook,
        slot.generation,
        connection_id,
        config,
    )
    .await?;
    let via = session.cancel_via();
    let search = async {
        let found = async {
            if superseded() {
                return replaced();
            }
            let started = Instant::now();
            session_bound_reads(&mut session, QUICK_LOOK_LIMIT).await?;
            if keys.get().is_none() {
                let read = mysql::session_id_keys(&mut session).await?;
                let _ = keys.set(read);
            }
            session_bound_reads(&mut session, STATEMENT_LIMIT).await?;
            let keys = keys.get().map_or(&[][..], Vec::as_slice);
            let mut probe = Probe::new(EngineKind::Mysql, keys, &ask.text, ask.near.as_deref());
            while started.elapsed() < QUICK_LOOK_LIMIT {
                let Some(sql) = probe.next_sql() else { break };
                let found = session_numbers(&mut session, &sql).await;
                if superseded() {
                    return replaced();
                }
                match found {
                    Err(e) if session.is_closed() => return Err(e),
                    found => probe.answer(found.ok()),
                }
            }
            let mut rows = Vec::new();
            for sql in row_reads(&probe) {
                if started.elapsed() >= QUICK_LOOK_LIMIT {
                    break;
                }
                let mut batches: Vec<RowBatch> = Vec::new();
                let read = session_query_stream(&mut session, &sql, |b, _| {
                    batches.push(b);
                    Ok(())
                });
                let read = read.await;
                rows.push(read.ok().and_then(|_| first_row(batches)));
            }
            Ok(outcome(&probe, rows))
        }
        .await;
        // A server with autocommit off opened a transaction for the reads,
        // and left open it blocks every ALTER of the tables asked.
        if session.txn_known() != Some(false) && !session.is_closed() {
            session_execute(&mut session, "COMMIT").await?;
        }
        found
    };
    let Ok(found) = tokio::time::timeout(QUICK_LOOK_LIMIT * 2, search).await else {
        drop(session);
        tokio::spawn(async move {
            let _ = tokio::time::timeout(QUICK_LOOK_LIMIT, mysql::kill_connection(via)).await;
        });
        return Err(DriverError::Message("The server didn't answer".into()));
    };
    if !session.is_closed() {
        pool::give_back(
            &slot.pool,
            &slot.window_id,
            Slot::QuickLook,
            slot.generation,
            session,
        );
    }
    found
}

pub(crate) fn sqlite(path: String, keys: IdKeys, ask: Ask) -> Result<FoundId, DriverError> {
    let mut driver = SqliteDriver::new(path).read_only(true);
    driver.connect()?;
    let started = Instant::now();
    if keys.get().is_none() {
        let _ = keys.set(driver.id_keys()?);
    }
    let keys = keys.get().map_or(&[][..], Vec::as_slice);
    let mut read = |sql: &str| {
        let mut batches: Vec<RowBatch> = Vec::new();
        let ran = driver.query_stream(sql, |b, _| {
            batches.push(b);
            Ok(())
        });
        ran.map(|_| batches)
    };
    let mut probe = Probe::new(EngineKind::Sqlite, keys, &ask.text, ask.near.as_deref());
    while started.elapsed() < QUICK_LOOK_LIMIT {
        let Some(sql) = probe.next_sql() else { break };
        let found = read(&sql).ok().map(|batches| {
            let rows = batches.into_iter().flat_map(|b| b.rows);
            rows.filter_map(|r| match r.first() {
                Some(Value::Int(n)) => usize::try_from(*n).ok(),
                _ => None,
            })
            .collect()
        });
        probe.answer(found);
    }
    let reads = row_reads(&probe);
    let rows = reads.iter().map(|sql| first_row(read(sql).ok()?)).collect();
    Ok(outcome(&probe, rows))
}
