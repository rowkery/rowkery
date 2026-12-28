//! What a window's recording reads with. Postgres sessions are leased and
//! never parked, so the idle sweep and a tab in need of a place can't take
//! them; they count toward the connection's cap like any other.

use rowkery_core::db::DriverError;
use rowkery_core::recording::Engine;

use crate::pool::{self, Slot};
use crate::sessions::Target;

/// What a window records.
pub(crate) enum Source {
    Postgres(Box<Target>),
    /// The file's path.
    Sqlite(String),
}

pub(crate) async fn open(source: Source) -> Result<Engine, DriverError> {
    let target = match source {
        Source::Postgres(target) => target,
        Source::Sqlite(path) => return Engine::sqlite(path).await,
    };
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
    Engine::postgres(hold, reader).await
}
