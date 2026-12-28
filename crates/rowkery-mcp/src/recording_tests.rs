//! The recording tools through `dispatch`: on a SQLite file always, on the
//! test Postgres with `postgres-integration`.

use rowkery_core::config::AppConfig;
use rowkery_core::connections::{ConnectionRecord, McpDbAccess, McpTableMode, SqliteConnection};
use serde_json::{json, Map, Value as Json};

use crate::RowkeryMcp;

pub(crate) async fn call(mcp: &RowkeryMcp, tool: &str, args: Json) -> Result<Json, String> {
    let args: Map<String, Json> = args.as_object().cloned().unwrap_or_default();
    mcp.dispatch(tool, &args).await.0
}

/// A file shared with agents: `log` unticked, `users.email` sensitive.
struct Shared {
    _dir: tempfile::TempDir,
    record: SqliteConnection,
    app: rusqlite::Connection,
    mcp: RowkeryMcp,
}

fn save(record: &SqliteConnection) {
    let mut config = AppConfig::default();
    config.upsert_connection(ConnectionRecord::Sqlite(record.clone()));
    config.save().expect("save config");
}

fn shared() -> Shared {
    let dir = tempfile::tempdir().expect("dir");
    std::env::set_var("ROWKERY_CONFIG_DIR", dir.path());
    let path = dir.path().join("shop.sqlite").to_string_lossy().to_string();
    let app = rusqlite::Connection::open(&path).expect("open");
    app.execute_batch(
        "PRAGMA journal_mode = wal;
         CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, note TEXT);
         CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT);
         CREATE TABLE log (id INTEGER PRIMARY KEY, line TEXT);
         INSERT INTO orders VALUES (1, 'paid', NULL), (2, 'paid', NULL);
         INSERT INTO users VALUES (1, 'Ann', 'ann@x.y');",
    )
    .expect("schema");
    let record = SqliteConnection {
        id: "lite".into(),
        name: "lite".into(),
        path,
        environment: None,
        safe_mode: Default::default(),
        sample: false,
        allow_mcp: true,
        mcp_hidden_tables: Vec::new(),
        mcp_until: None,
        mcp_samples_off: false,
        mcp_timeout_s: None,
        mcp_access: Some(
            [(
                "main".to_string(),
                McpDbAccess {
                    mode: McpTableMode::All,
                    tables: vec!["main.log".into()],
                },
            )]
            .into(),
        ),
        masked_columns: [("main".to_string(), vec!["main.users.email".to_string()])].into(),
    };
    save(&record);
    Shared {
        _dir: dir,
        record,
        app,
        mcp: RowkeryMcp::default(),
    }
}

impl Shared {
    async fn start(&self) -> Result<Json, String> {
        call(
            &self.mcp,
            "start_recording",
            json!({ "connection": "lite" }),
        )
        .await
    }

    async fn stop(&self, more: Json) -> Result<Json, String> {
        let mut args = json!({ "connection": "lite" });
        for (k, v) in more.as_object().expect("args") {
            args[k] = v.clone();
        }
        call(&self.mcp, "stop_recording", args).await
    }

    fn write(&self, sql: &str) {
        self.app.execute_batch(sql).expect("write");
    }

    /// What is recorded of `sql`.
    async fn record(&self, sql: &str) -> Json {
        self.start().await.expect("start");
        self.write(sql);
        self.stop(json!({})).await.expect("stop")
    }
}

fn changes(answer: &Json) -> Vec<&Json> {
    let moments = answer["moments"].as_array().expect("moments");
    let changes = moments
        .iter()
        .map(|m| m["changes"].as_array().expect("list"));
    changes.flatten().collect()
}

#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn an_agent_sees_the_rows_of_shared_tables_with_sensitive_columns_masked() {
    let _env = crate::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = shared();
    assert_eq!(
        file.stop(json!({})).await,
        Err(crate::recording::NONE.into())
    );
    file.start().await.expect("start");
    let twice = file.start().await.expect_err("one at a time");
    assert!(twice.contains("already running"), "{twice}");
    // Other tools go on meanwhile.
    let read = json!({ "connection": "lite", "sql": "SELECT email FROM users" });
    let before = call(&file.mcp, "query", read).await.expect("query")["rows"][0][0].clone();
    file.write(
        "BEGIN;
         INSERT INTO orders VALUES (3, 'new', NULL);
         UPDATE orders SET status = 'refunded' WHERE id = 1;
         DELETE FROM orders WHERE id = 2;
         UPDATE users SET email = 'secret@x.y' WHERE id = 1;
         INSERT INTO log VALUES (1, 'hidden line');
         COMMIT;",
    );
    let out = file.stop(json!({})).await.expect("stop");
    let text = out.to_string();
    for kept_back in ["x.y", "hidden", "log"] {
        assert!(!text.contains(kept_back), "{text}");
    }
    let got = changes(&out);
    assert_eq!(
        got[..3],
        [
            &json!({ "table": "main.orders", "change": "changed", "key": { "id": "1" },
                     "was": { "status": "paid" }, "now": { "status": "refunded" } }),
            &json!({ "table": "main.orders", "change": "removed", "row": { "id": "2", "status": "paid" } }),
            &json!({ "table": "main.orders", "change": "added", "row": { "id": "3", "status": "new" } }),
        ]
    );
    // The stand-in is the one a query gives.
    assert_eq!(got[3]["was"]["email"], before);
    assert_ne!(got[3]["now"]["email"], before);
    assert_eq!(out["state"], "done");
    assert_eq!(out["tables"][0]["changed"], 1);
    assert!(out["not_shared"]
        .as_str()
        .expect("note")
        .starts_with("1 more table"));

    // The rows stay until the next recording, and one table can be asked for.
    let users = file.stop(json!({ "table": "users" })).await.expect("again");
    assert_eq!(changes(&users).len(), 1);
    let log = file.stop(json!({ "table": "log" })).await.expect("again");
    assert_eq!((changes(&log).len(), &log["not_shared"]), (0, &Json::Null));
    assert_eq!(log["tables"], json!([]));

    // Not once it isn't shared, even when it's shared again.
    let mut off = file.record.clone();
    off.allow_mcp = false;
    save(&off);
    file.stop(json!({})).await.expect_err("not shared");
    save(&file.record);
    assert_eq!(
        file.stop(json!({})).await,
        Err(crate::recording::NONE.into())
    );
}

#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn what_was_kept_back_at_the_start_or_is_at_the_end_stays_back() {
    let _env = crate::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = shared();
    // A hidden table renamed to one that isn't, and a sensitive column renamed.
    let out = file
        .record(
            "INSERT INTO log VALUES (1, 'hidden line'); ALTER TABLE log RENAME TO lines;
             UPDATE users SET email = 'secret@x.y'; ALTER TABLE users RENAME COLUMN email TO mail;
             CREATE TABLE made (id INTEGER PRIMARY KEY); INSERT INTO made VALUES (7);",
        )
        .await;
    let text = out.to_string();
    for kept_back in ["x.y", "hidden", "lines"] {
        assert!(!text.contains(kept_back), "{text}");
    }
    assert_eq!(
        changes(&out),
        [&json!({ "table": "main.made", "change": "added", "row": { "id": "7" } })]
    );
    assert!(text.contains("left out: a sensitive column"), "{text}");

    // Ticked, or its mark taken off, while it recorded.
    file.write("ALTER TABLE lines RENAME TO log; ALTER TABLE users RENAME COLUMN mail TO email");
    file.start().await.expect("start");
    file.write(
        "INSERT INTO log VALUES (2, 'hidden'); INSERT INTO users VALUES (2, 'Bo', 'bo@x.y')",
    );
    let mut open = file.record.clone();
    open.mcp_access = None;
    open.masked_columns = Default::default();
    save(&open);
    let out = file.stop(json!({})).await.expect("stop");
    assert_eq!(changes(&out).len(), 1, "{out}");
    assert!(!out.to_string().contains("x.y"), "{out}");

    // Unticked, or marked.
    file.start().await.expect("start");
    file.write(
        "INSERT INTO log VALUES (3, 'hidden'); INSERT INTO users VALUES (3, 'Cy', 'cy@x.y')",
    );
    save(&file.record);
    let out = file.stop(json!({})).await.expect("stop");
    assert_eq!(changes(&out).len(), 1, "{out}");
    assert!(!out.to_string().contains("x.y"), "{out}");
}

#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn a_long_answer_goes_on_in_the_next_call() {
    let _env = crate::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = shared();
    let mut out = file
        .record(
            "WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i + 1 FROM n WHERE i < 709)
             INSERT INTO orders SELECT i, 'new', printf('%.*c', 500, 'x') FROM n",
        )
        .await;
    assert_eq!(out["tables"][0]["added"], 700);
    assert_eq!(out["notes"], json!(["text over 200 chars was cut"]));
    let mut ids = Vec::new();
    loop {
        assert!(out.to_string().len() < crate::guard::PAYLOAD_BYTES + 2_000);
        ids.extend(changes(&out).iter().map(|c| c["row"]["id"].to_string()));
        let Some(skip) = out["next_skip"].as_u64() else {
            break;
        };
        out = file.stop(json!({ "skip": skip })).await.expect("more");
    }
    assert_eq!(ids.len(), 700);
    ids.dedup();
    assert_eq!(ids.len(), 700);
}
