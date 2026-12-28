use super::*;
use rowkery_core::recording::ChangeKind;

/// A window (`w`) on a database of its own, and one (`admin`) to look on from.
struct Shop {
    bridge: CoreBridge,
    database: String,
    file: NamedTempFile,
    _guard: MutexGuard<'static, ()>,
}

/// The test server has only so many connections, and a bridge keeps its own
/// for as long as its windows are open.
impl Drop for Shop {
    fn drop(&mut self) {
        self.bridge.close_window("w");
        self.bridge.close_window("admin");
        std::env::remove_var("ROWKERY_CONFIG_DIR");
    }
}

fn env(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.into())
}

fn test_postgres(id: &str, database: &str) -> PostgresConnection {
    PostgresConnection {
        allow_mcp: false,
        mcp_hidden_tables: Vec::new(),
        mcp_until: None,
        mcp_samples_off: false,
        mcp_timeout_s: None,
        mcp_access: None,
        masked_columns: Default::default(),
        environment: None,
        safe_mode: Default::default(),
        id: id.into(),
        name: id.into(),
        host: env("ROWKERY_PG_HOST", "127.0.0.1"),
        port: env("ROWKERY_PG_PORT", "54329").parse().expect("port"),
        database: database.into(),
        username: env("ROWKERY_PG_USER", "rowkery"),
        ssl_mode: PostgresSslMode::Disable,
        ssl_root_cert: None,
        ssh: None,
        cloud_sql: None,
    }
}

fn shop(test: &str) -> Option<Shop> {
    if std::env::var("ROWKERY_PG_HOST").is_err() {
        eprintln!("skip {test} (set ROWKERY_PG_HOST)");
        return None;
    }
    let (_guard, file, _path) = test_guard();
    let bridge = CoreBridge::spawn();
    let database = format!("it_{test}");
    for (id, database) in [
        ("pg-admin", env("ROWKERY_PG_DB", "rowkery")),
        ("pg-rec", database.clone()),
    ] {
        bridge
            .upsert_connection(
                ConnectionRecord::Postgres(test_postgres(id, &database)),
                ConnectionSecrets {
                    db_password: Some(env("ROWKERY_PG_PASSWORD", "rowkery")),
                    ..Default::default()
                },
            )
            .expect("save");
    }
    bridge
        .open_window("admin", "pg-admin", None)
        .expect("admin");
    let run = |sql: String| {
        let (_, error, ..) = window_query(&bridge, "admin", 1, &sql);
        assert_eq!(error, None, "{sql}");
    };
    run(format!("DROP DATABASE IF EXISTS {database} WITH (FORCE)"));
    run(format!("CREATE DATABASE {database}"));
    bridge.open_window("w", "pg-rec", None).expect("open");
    write(&bridge, "CREATE TABLE t (id int PRIMARY KEY, v text)");
    write(&bridge, "INSERT INTO t VALUES (1, 'one'), (2, 'two')");
    Some(Shop {
        bridge,
        database,
        file,
        _guard,
    })
}

fn write(bridge: &CoreBridge, sql: &str) {
    let (_, error, ..) = window_query(bridge, "w", 1, sql);
    assert_eq!(error, None, "{sql}");
}

/// The recording once `ready` holds.
fn wait_for(bridge: &CoreBridge, ready: impl Fn(&RecordingState) -> bool) -> RecordingState {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let state = bridge.recording("w", None).expect("a recording");
        if ready(&state) {
            return state;
        }
        assert!(Instant::now() < deadline, "{state:?}");
        thread::sleep(Duration::from_millis(50));
    }
}

fn rows(state: &RecordingState) -> usize {
    let report = state.report.as_ref().expect("report");
    report.moments.iter().map(|m| m.changes.len()).sum()
}

/// Sessions of ours on the test's database holding a transaction open.
fn holding(bridge: &CoreBridge, database: &str) -> i64 {
    let sql = format!(
        "SELECT count(*) FROM pg_stat_activity WHERE datname = '{database}'
            AND application_name LIKE 'Rowkery %' AND state = 'idle in transaction'"
    );
    match window_query(bridge, "admin", 1, &sql).0 {
        Some(Value::Int(n)) => n,
        other => panic!("{other:?}"),
    }
}

fn let_go(bridge: &CoreBridge, database: &str) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while holding(bridge, database) > 0 {
        assert!(Instant::now() < deadline, "the snapshot is still held");
        thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn a_recording_shows_rows_as_they_are_written_and_ends_with_all_of_them() {
    let Some(shop) = shop("rec_live") else {
        return;
    };
    let (bridge, database) = (&shop.bridge, shop.database.as_str());
    assert_eq!(bridge.recording("w", None), None);
    bridge.start_recording("w").expect("start");
    assert_eq!(holding(bridge, database), 1);
    write(bridge, "UPDATE t SET v = 'uno' WHERE id = 1");
    let live = wait_for(bridge, |s| rows(s) == 1);
    assert_eq!(live.phase, RecordingPhase::Recording);
    assert_eq!(live.limit_ms, 600_000);
    let same = bridge.recording("w", Some(live.revision)).expect("state");
    assert_eq!(same.report, None);

    write(bridge, "DELETE FROM t WHERE id = 2");
    bridge.stop_recording("w");
    let read = wait_for(bridge, |s| rows(s) == 2);
    assert_eq!(read.ended, Some(RecordingEnd::Stopped));
    let done = wait_for(bridge, |s| s.phase == RecordingPhase::Done);
    assert_eq!(rows(&done), 2);
    let report = done.report.expect("report");
    let changes: Vec<_> = report.moments.iter().flat_map(|m| &m.changes).collect();
    assert_eq!(changes[0].kind, ChangeKind::Changed);
    assert_eq!(changes[0].was[0].value.as_deref(), Some("one"));
    assert_eq!(changes[1].kind, ChangeKind::Removed);
    let_go(bridge, database);

    // Written after it ended: not in it.
    write(bridge, "INSERT INTO t VALUES (3, 'three')");
    assert_eq!(rows(&bridge.recording("w", None).expect("state")), 2);
    bridge.drop_recording("w");
    assert_eq!(bridge.recording("w", None), None);
}

#[test]
fn a_recording_ends_with_its_time_its_window_or_the_next_one() {
    let Some(shop) = shop("rec_ends") else {
        return;
    };
    let (bridge, database) = (&shop.bridge, shop.database.as_str());
    bridge
        .start_recording_for("w", Duration::from_secs(1))
        .expect("start");
    write(bridge, "INSERT INTO t VALUES (3, 'three')");
    let timed = wait_for(bridge, |s| s.ended.is_some() && rows(s) == 1);
    assert_eq!(timed.ended, Some(RecordingEnd::TimeLimit));

    // A second one replaces the first and starts empty.
    bridge.start_recording("w").expect("start again");
    let again = bridge.recording("w", None).expect("state");
    assert!(again.id > timed.id);
    assert_eq!((again.phase, rows(&again)), (RecordingPhase::Recording, 0));

    // One that can't start (its database is gone) leaves the last one's rows.
    write(bridge, "INSERT INTO t VALUES (4, 'four')");
    bridge.stop_recording("w");
    wait_for(bridge, |s| s.phase == RecordingPhase::Done && rows(s) == 1);
    let rename = |from: &str, to: &str| {
        let ended = format!(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '{from}'"
        );
        window_query(bridge, "admin", 1, &ended);
        let sql = format!("ALTER DATABASE {from} RENAME TO {to}");
        assert_eq!(window_query(bridge, "admin", 1, &sql).1, None);
    };
    let away = format!("{database}_away");
    rename(database, &away);
    bridge.start_recording("w").expect_err("no database");
    let kept = bridge.recording("w", None).expect("the last one");
    assert_eq!((kept.id, rows(&kept)), (again.id, 1));
    rename(&away, database);

    bridge.start_recording("w").expect("start");
    bridge.open_window("w", "pg-rec", None).expect("re-point");
    assert_eq!(bridge.recording("w", None), None);
    let_go(bridge, database);

    bridge.start_recording("w").expect("start");
    bridge.close_window("w");
    let_go(bridge, database);
}

#[test]
fn a_recording_whose_connection_goes_keeps_what_it_saw() {
    let Some(shop) = shop("rec_lost") else {
        return;
    };
    let (bridge, database) = (&shop.bridge, shop.database.as_str());
    bridge.start_recording("w").expect("start");
    write(bridge, "INSERT INTO t VALUES (3, 'three')");
    wait_for(bridge, |s| rows(s) == 1);
    let end = format!(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = '{database}' AND state = 'idle in transaction'"
    );
    window_query(bridge, "admin", 1, &end);
    let lost = wait_for(bridge, |s| s.phase == RecordingPhase::Done);
    assert!(matches!(lost.ended, Some(RecordingEnd::Lost { .. })));
    assert_eq!(rows(&lost), 1);
}

#[test]
fn a_recording_needs_two_places_and_a_postgres_window() {
    let Some(shop) = shop("rec_cap") else {
        return;
    };
    let bridge = &shop.bridge;
    // All but one place taken, as by tabs in the middle of something.
    let runtime = Runtime::new().expect("runtime");
    let pool = SharedPool::default();
    let cap = pool.lock().expect("pool").cap("pg-rec");
    let taken = cap.try_acquire_many(pool::MAX_SESSIONS as u32 - 1);
    let start = || {
        let target = sessions::Target {
            pool: pool.clone(),
            window_id: "w".into(),
            generation: 0,
            connection_id: "pg-rec".into(),
            config: test_postgres("pg-rec", &shop.database),
        };
        let (respond_to, started) = oneshot::channel();
        let limit = Duration::from_secs(60);
        let recording = crate::recording::Recording::start(
            1,
            runtime.handle(),
            target,
            limit,
            None,
            respond_to,
        );
        (recording, started.blocking_recv().expect("an answer"))
    };
    let (recording, refused) = start();
    let refused = refused.expect_err("no place");
    assert_eq!(recording.state(None), None);
    assert!(refused.contains("connections"), "{refused}");
    drop(taken);
    assert_eq!(start().1, Ok(()));

    let sqlite = ConnectionRecord::Sqlite(SqliteConnection {
        id: "lite".into(),
        name: "lite".into(),
        sample: false,
        path: shop.file.path().to_string_lossy().into(),
        environment: None,
        safe_mode: Default::default(),
        allow_mcp: false,
        mcp_hidden_tables: Vec::new(),
        mcp_until: None,
        mcp_samples_off: false,
        mcp_timeout_s: None,
        mcp_access: None,
        masked_columns: Default::default(),
    });
    bridge
        .upsert_connection(sqlite, ConnectionSecrets::default())
        .expect("save");
    bridge.open_window("s", "lite", None).expect("open");
    let refused = bridge.start_recording("s").expect_err("SQLite");
    assert!(refused.contains("SQLite"), "{refused}");
}
