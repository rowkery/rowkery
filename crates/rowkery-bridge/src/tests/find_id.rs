//! ⌘K's Paste any ID, on each engine. The Postgres test needs
//! `ROWKERY_PG_HOST`; MySQL's is in `mysql.rs`.

use super::*;
use crate::FoundId;

/// `table.column` of every hit.
pub(super) fn at(found: &FoundId) -> Vec<String> {
    let name = |h: &crate::IdHit| format!("{}.{}", h.table, h.column);
    found.hits.iter().map(name).collect()
}

pub(super) fn near(schema: &str, tables: &[&str]) -> Option<Vec<(String, String)>> {
    Some(
        tables
            .iter()
            .map(|t| (schema.to_string(), t.to_string()))
            .collect(),
    )
}

#[test]
fn sqlite_finds_a_pasted_id_by_its_unique_columns() {
    let (_guard, _file, path) = test_guard();
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, ref TEXT UNIQUE, note TEXT);
         CREATE TABLE people (uid UUID PRIMARY KEY, email VARCHAR(80), name TEXT) WITHOUT ROWID;
         CREATE UNIQUE INDEX people_email ON people (email COLLATE NOCASE);
         CREATE TABLE lines (a INTEGER, b INTEGER, sku TEXT, PRIMARY KEY (a, b));
         CREATE UNIQUE INDEX lines_sku ON lines (sku) WHERE a > 5;
         INSERT INTO orders VALUES (5716, 'ord_8fK2x9', 'gift'), (7, '5716', NULL);
         INSERT INTO people VALUES ('7c9e6679-7425-40de-944b-e07fc1f90ae7', 'Aisha@example.com', 'Aisha');
         INSERT INTO lines VALUES (1, 2, 'sku_1');
         -- Made by an extension this app doesn't have.
         PRAGMA writable_schema = ON;
         INSERT INTO sqlite_master VALUES
             ('table', 'vectors', 'vectors', 0, 'CREATE VIRTUAL TABLE vectors USING vec0(x)');",
    )
    .unwrap();
    let bridge = crate::CoreBridge::spawn();
    let id = "sqlite-find";
    CoreBridge::upsert_connection(
        &bridge,
        ConnectionRecord::Sqlite(SqliteConnection {
            environment: None,
            safe_mode: Default::default(),
            allow_mcp: false,
            mcp_hidden_tables: Vec::new(),
            mcp_until: None,
            mcp_samples_off: false,
            mcp_timeout_s: None,
            mcp_access: None,
            masked_columns: Default::default(),
            id: id.into(),
            name: "test".into(),
            path,
            sample: false,
        }),
        ConnectionSecrets::default(),
    )
    .expect("save");
    bridge.open_window("w", id, None).expect("open");
    let find = |text: &str, near| bridge.find_id("w", text.into(), near).expect("find");

    let found = find("7c9e6679-7425-40de-944b-e07fc1f90ae7", None);
    assert_eq!(at(&found), ["people.uid"]);
    assert_eq!(found.hits[0].found.row[2], Value::Text("Aisha".into()));
    assert_eq!((found.checked, found.unread), (2, 0));
    // The rowid key is in no index list; a text column may hold digits too.
    assert_eq!(
        at(&find("5716", near("main", &["orders"]))),
        ["orders.id", "orders.ref"]
    );
    assert_eq!(at(&find("5716", near("main", &["people"]))), [""; 0]);
    // The index's own collation answers, whatever the column's is.
    assert_eq!(at(&find("aisha@example.com", None)), ["people.email"]);
    // Half a key, or an index over some rows, isn't an ID of its own.
    assert_eq!(at(&find("sku_1", None)), [""; 0]);
    assert_eq!(at(&find("x' OR '1'='1", None)), [""; 0]);

    // A table made since is asked once the schema is read again.
    db.execute_batch(
        "CREATE TABLE late (code TEXT PRIMARY KEY); INSERT INTO late VALUES ('late_1')",
    )
    .unwrap();
    assert_eq!(at(&find("late_1", None)), [""; 0]);
    bridge.reload_window_schema("w").expect("reload");
    assert_eq!(at(&find("late_1", None)), ["late.code"]);
    assert!(bridge.find_id("nope", "x1".into(), None).is_err());
    std::env::remove_var("ROWKERY_CONFIG_DIR");
}

#[test]
fn postgres_finds_a_pasted_id_and_steps_round_what_it_cant_read() {
    let (_guard, _file, _path) = test_guard();
    let bridge = crate::CoreBridge::spawn();
    let Some(()) = save_test_pg(&bridge, "pg-find") else {
        eprintln!("skip postgres_finds_a_pasted_id (set ROWKERY_PG_HOST)");
        return;
    };
    bridge.open_window("w", "pg-find", None).expect("open");
    let run = |tab: u64, sql: &str| {
        // One statement at a time, as Postgres prepares them.
        for sql in sql.split(';') {
            let (_, error, ..) = window_query(&bridge, "w", tab, sql);
            assert_eq!(error, None, "{sql}");
        }
    };
    let uid = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    run(
        1,
        "DROP SCHEMA IF EXISTS find_id CASCADE; CREATE SCHEMA find_id;
         CREATE DOMAIN find_id.ref AS varchar(40);
         CREATE TABLE find_id.people (id uuid PRIMARY KEY, name text);
         CREATE TABLE find_id.orders (id bigint PRIMARY KEY, ref find_id.ref UNIQUE, total numeric);
         CREATE TABLE find_id.locked (id uuid PRIMARY KEY);
         CREATE TABLE find_id.old_people () INHERITS (find_id.people);
         ALTER TABLE find_id.old_people ADD PRIMARY KEY (id);
         CREATE TABLE find_id.events (id uuid PRIMARY KEY, kind text) PARTITION BY HASH (id);
         CREATE TABLE find_id.events_0 PARTITION OF find_id.events FOR VALUES WITH (MODULUS 2, REMAINDER 0);
         CREATE TABLE find_id.events_1 PARTITION OF find_id.events FOR VALUES WITH (MODULUS 2, REMAINDER 1);
         CREATE TABLE find_id.partly (code text);
         CREATE UNIQUE INDEX ON find_id.partly (code) WHERE code <> 'x';
         CREATE UNIQUE INDEX ON find_id.partly (lower(code))",
    );
    run(
        1,
        &format!(
            "INSERT INTO find_id.old_people VALUES ('{uid}', 'Aisha');
             INSERT INTO find_id.events VALUES ('{uid}', 'signup');
             INSERT INTO find_id.orders VALUES (5716, 'ord_8fK2x9', 1);
             INSERT INTO find_id.partly VALUES ('part_1')"
        ),
    );
    let find = |text: &str, near| bridge.find_id("w", text.into(), near).expect("find");
    let only = |tables: &[&str]| near("find_id", tables);
    let mine = [
        "people",
        "old_people",
        "locked",
        "events",
        "orders",
        "partly",
    ];

    // Once each: not again for the parent table, nor for the partition.
    let found = find(uid, only(&mine));
    assert_eq!(at(&found), ["old_people.id", "events.id"]);
    assert_eq!(found.hits[0].found.row[1], Value::Text("Aisha".into()));
    assert_eq!(found.hits[1].found.columns[1].name, "kind");
    assert_eq!(found.unread, 0);
    assert_eq!(at(&find(uid, None)), ["events.id", "old_people.id"]);
    assert_eq!(at(&find("5716", only(&mine))), ["orders.id"]);
    assert_eq!(at(&find("ord_8fK2x9", None)), ["orders.ref"]);
    assert_eq!(at(&find("part_1", None)), [""; 0]);
    assert_eq!(at(&find("it's \\ odd", None)), [""; 0]);

    // A migration holds one table: the others still answer, in time.
    run(2, "BEGIN");
    run(2, "LOCK TABLE find_id.locked IN ACCESS EXCLUSIVE MODE");
    let started = Instant::now();
    let found = find(uid, None);
    assert!(started.elapsed() < Duration::from_secs(4));
    assert_eq!(at(&found), ["events.id", "old_people.id"]);
    assert_eq!(found.unread, 1);
    run(2, "ROLLBACK");
    // The limits went with their transaction: the session follows keys on.
    let rows = bridge.follow_keys(
        "w",
        vec![FollowLookup {
            schema: "find_id".into(),
            table: "orders".into(),
            column: "id".into(),
            value: Value::Int(5716),
        }],
    );
    assert!(rows.expect("follow")[0].is_some());

    // A column this login can't read doesn't spoil the rest.
    run(
        1,
        "DROP ROLE IF EXISTS find_id_reader; CREATE ROLE find_id_reader LOGIN PASSWORD 'rowkery';
         GRANT USAGE ON SCHEMA find_id TO find_id_reader;
         GRANT SELECT ON find_id.events TO find_id_reader;
         GRANT SELECT (id) ON find_id.people TO find_id_reader;
         GRANT SELECT (id) ON find_id.old_people TO find_id_reader;
         CREATE TABLE find_id.slow (id text PRIMARY KEY);
         INSERT INTO find_id.slow VALUES ('slow_1');
         GRANT SELECT ON find_id.slow TO find_id_reader;
         ALTER TABLE find_id.slow ENABLE ROW LEVEL SECURITY;
         CREATE POLICY slow ON find_id.slow USING ((SELECT true FROM pg_sleep(0.5)))",
    );
    let mut config = match bridge
        .list_connections()
        .into_iter()
        .find(|c| c.id() == "pg-find")
    {
        Some(ConnectionRecord::Postgres(c)) => c,
        other => panic!("{other:?}"),
    };
    config.id = "pg-find-reader".into();
    config.username = "find_id_reader".into();
    CoreBridge::upsert_connection(
        &bridge,
        ConnectionRecord::Postgres(config),
        ConnectionSecrets {
            db_password: Some("rowkery".into()),
            ..Default::default()
        },
    )
    .expect("save");
    bridge
        .open_window("r", "pg-find-reader", None)
        .expect("open");
    let found = bridge.find_id("r", uid.into(), None).expect("find");
    assert_eq!(at(&found), ["events.id", "old_people.id"]);
    assert_eq!(found.unread, 0);
    // Its other columns can't be read, so its row can't: it's found all the same.
    assert_eq!(found.hits[0].found.columns.len(), 2);
    assert_eq!(found.hits[1].found.columns.len(), 0);

    // Quick Look's own lookups meanwhile wait their turn, and don't stop it.
    thread::scope(|s| {
        let search = s.spawn(|| bridge.find_id("r", "slow_1".into(), None));
        thread::sleep(Duration::from_millis(200));
        let rows = bridge.follow_keys(
            "r",
            vec![FollowLookup {
                schema: "find_id".into(),
                table: "events".into(),
                column: "id".into(),
                value: Value::Text(uid.into()),
            }],
        );
        assert!(rows.expect("follow")[0].is_some());
        assert_eq!(at(&search.join().unwrap().expect("find")), ["slow.id"]);
    });
    bridge.close_window("r");
    run(1, "DROP SCHEMA find_id CASCADE; DROP ROLE find_id_reader");
    std::env::remove_var("ROWKERY_CONFIG_DIR");
}
