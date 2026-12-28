#![cfg(feature = "postgres-integration")]
//! What a recording finds, and what it says it can't: each test writes to a
//! database of its own as another program would, and records it with a login
//! that can only read.

use std::time::Duration;

use rowkery_core::connections::{PostgresConnection, PostgresSslMode};
use rowkery_core::db::postgres::{open_session_with_secrets, PostgresSession, Recorder};
use rowkery_core::recording::{ChangeKind, RecordingReport, TableState};
use rowkery_core::secrets::ConnectionSecrets;
use tokio_postgres::{Client, NoTls};

fn env(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.into())
}

async fn connect(database: &str) -> Client {
    let (client, connection) = tokio_postgres::Config::new()
        .host(env("ROWKERY_PG_HOST", "127.0.0.1"))
        .port(env("ROWKERY_PG_PORT", "5432").parse().expect("port"))
        .user(env("ROWKERY_PG_USER", "rowkery"))
        .password(env("ROWKERY_PG_PASSWORD", "rowkery"))
        .dbname(database)
        .connect(NoTls)
        .await
        .expect("connect");
    tokio::spawn(connection);
    client
}

/// A database for one test, and the program writing to it.
struct Shop {
    name: String,
    login: String,
    app: Client,
}

impl Shop {
    async fn new(test: &str, schema: &str) -> Self {
        let name = format!("it_rec_{test}");
        let login = format!("{name}_reader");
        let admin = connect(&env("ROWKERY_PG_DB", "rowkery")).await;
        for sql in [
            format!("DROP DATABASE IF EXISTS {name} WITH (FORCE)"),
            format!("DROP ROLE IF EXISTS {login}"),
            format!("CREATE DATABASE {name}"),
            format!("CREATE ROLE {login} LOGIN PASSWORD 'reader'"),
        ] {
            admin.batch_execute(&sql).await.expect(&sql);
        }
        let app = connect(&name).await;
        app.batch_execute(schema).await.expect("schema");
        app.batch_execute(&format!(
            "GRANT SELECT ON ALL TABLES IN SCHEMA public TO {login};
             ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO {login}"
        ))
        .await
        .expect("grant");
        Self { name, login, app }
    }

    async fn run(&self, sql: &str) {
        self.app.batch_execute(sql).await.expect(sql);
    }

    async fn session(&self) -> PostgresSession {
        let config = PostgresConnection {
            id: self.name.clone(),
            name: self.name.clone(),
            host: env("ROWKERY_PG_HOST", "127.0.0.1"),
            port: env("ROWKERY_PG_PORT", "5432").parse().expect("port"),
            database: self.name.clone(),
            username: self.login.clone(),
            ssl_mode: PostgresSslMode::Disable,
            ssl_root_cert: None,
            ssh: None,
            cloud_sql: None,
            environment: None,
            safe_mode: Default::default(),
            allow_mcp: false,
            mcp_hidden_tables: Vec::new(),
            mcp_until: None,
            mcp_samples_off: false,
            mcp_timeout_s: None,
            mcp_access: None,
            masked_columns: Default::default(),
        };
        let secrets = ConnectionSecrets {
            db_password: Some("reader".into()),
            ..Default::default()
        };
        open_session_with_secrets(self.name.clone(), config, Some(&secrets))
            .await
            .expect("open session")
    }

    async fn record(&self) -> Recording {
        let (hold, reader) = (self.session().await, self.session().await);
        let recorder = Recorder::start(&hold, &reader).await.expect("start");
        Recording {
            hold,
            reader,
            recorder,
        }
    }
}

struct Recording {
    hold: PostgresSession,
    reader: PostgresSession,
    recorder: Recorder,
}

impl Recording {
    async fn tick(&mut self) {
        self.recorder.tick(&self.reader).await.expect("tick");
    }

    async fn look(&mut self) -> RecordingReport {
        self.tick().await;
        self.recorder.look(&self.reader).await.expect("look");
        self.recorder.report()
    }

    async fn stop(&mut self) -> RecordingReport {
        let read = self.recorder.finish(&self.hold, &self.reader).await;
        read.expect("finish");
        self.recorder.report()
    }

    async fn late(&mut self) -> RecordingReport {
        let read = self.recorder.finish_late(&self.hold, &self.reader).await;
        read.expect("finish late");
        self.recorder.report()
    }
}

/// Every change as one line: `+ orders 7, paid`, `~ orders 7, paid (was
/// status=new)`, `- …`, `± …` for one that came and went.
fn lines(report: &RecordingReport) -> Vec<String> {
    let changes = report.moments.iter().flat_map(|m| &m.changes);
    changes
        .map(|c| {
            let table = &report.tables[c.table];
            let text = |v: &Option<String>| v.clone().unwrap_or_else(|| "NULL".into());
            let mark = match c.kind {
                ChangeKind::Added => '+',
                ChangeKind::Changed => '~',
                ChangeKind::Removed => '-',
                ChangeKind::CameAndWent => '±',
            };
            let row: Vec<String> = c.row.iter().map(text).collect();
            let was: Vec<String> = c
                .was
                .iter()
                .map(|o| format!("{}={}", table.columns[o.column].name, text(&o.value)))
                .collect();
            let was = if c.kind == ChangeKind::Changed {
                format!(" (was {})", was.join(", "))
            } else {
                String::new()
            };
            format!("{mark} {} {}{was}", table.name, row.join(", "))
        })
        .collect()
}

fn sorted(report: &RecordingReport) -> Vec<String> {
    let mut all = lines(report);
    all.sort();
    all
}

fn state<'a>(report: &'a RecordingReport, table: &str) -> Option<&'a TableState> {
    let found = report.tables.iter().find(|t| t.name == table);
    found.map(|t| &t.state)
}

const SHOP: &str = "
    CREATE TABLE customers (id int PRIMARY KEY, name text, spent numeric(10,2) DEFAULT 0);
    INSERT INTO customers SELECT g, 'c' || g FROM generate_series(1, 50) g;
    CREATE TABLE carts (id int PRIMARY KEY, customer_id int REFERENCES customers);
    INSERT INTO carts VALUES (1, 7);
    CREATE TABLE cart_items (id int PRIMARY KEY, cart_id int REFERENCES carts ON DELETE CASCADE);
    INSERT INTO cart_items VALUES (1, 1), (2, 1);
    CREATE TABLE orders (id int PRIMARY KEY, customer_id int REFERENCES customers, status text);
    CREATE TABLE events (id serial PRIMARY KEY, what text);
    CREATE FUNCTION log_order() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN INSERT INTO events (what) VALUES (NEW.status); RETURN NEW; END $$;
    CREATE TRIGGER t AFTER INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION log_order();";

#[tokio::test]
async fn finds_what_the_app_a_cascade_and_a_trigger_wrote_click_by_click() {
    let shop = Shop::new("clicks", SHOP).await;
    let mut rec = shop.record().await;
    // One click: two transactions, the first with savepoints.
    shop.run(
        "BEGIN; INSERT INTO orders VALUES (1, 7, 'new');
         SAVEPOINT a; UPDATE customers SET spent = 12.50 WHERE id = 7; RELEASE a;
         SAVEPOINT b; DELETE FROM carts WHERE id = 1; RELEASE b; COMMIT",
    )
    .await;
    shop.run("UPDATE orders SET status = 'paid' WHERE id = 1")
        .await;
    rec.tick().await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    rec.tick().await;
    shop.run("UPDATE customers SET name = 'Mira' WHERE id = 9")
        .await;
    let report = rec.stop().await;
    let clicks: Vec<usize> = report.moments.iter().map(|m| m.changes.len()).collect();
    assert_eq!(clicks, [7, 1], "{:#?}", lines(&report));
    // In the order they ran: the order's last write was the second transaction.
    assert_eq!(
        lines(&report),
        [
            "+ events 1, new",
            "~ customers 7, c7, 12.50 (was spent=0.00)",
            "- carts 1, 7",
            "- cart_items 1, 1",
            "- cart_items 2, 1",
            "+ orders 1, 7, paid",
            "+ events 2, paid",
            "~ customers 9, Mira, 0.00 (was name=c9)",
        ]
    );
}

#[tokio::test]
async fn rolled_back_and_locked_rows_do_not_show() {
    let shop = Shop::new("locks", SHOP).await;
    let other = connect(&shop.name).await;
    // Open before the recording, with a savepoint of its own already.
    let early = connect(&shop.name).await;
    early
        .batch_execute(
            "BEGIN; UPDATE customers SET name = 'top' WHERE id = 1;
             SAVEPOINT a; UPDATE customers SET name = 'nested' WHERE id = 2",
        )
        .await
        .expect("early");
    shop.run("UPDATE customers SET name = 'before' WHERE id = 3")
        .await;
    let mut rec = shop.record().await;
    early.batch_execute("COMMIT").await.expect("early");
    // A foreign key check locks customer 4, and nothing writes it.
    shop.run("INSERT INTO orders VALUES (1, 4, 'new')").await;
    shop.run("BEGIN; DELETE FROM customers WHERE id = 20; ROLLBACK")
        .await;
    // Twice in a row, and saved with the same values.
    shop.run("UPDATE customers SET spent = 1 WHERE id = 5")
        .await;
    shop.run("UPDATE customers SET spent = 2 WHERE id = 5")
        .await;
    shop.run("UPDATE customers SET name = name WHERE id = 6")
        .await;
    // Locked by two transactions at once, then removed by one of them, so
    // the row names a group of transactions.
    other
        .batch_execute("BEGIN; SELECT FROM customers WHERE id = 30 FOR KEY SHARE")
        .await
        .expect("other");
    shop.run("BEGIN; SELECT FROM customers WHERE id = 30 FOR KEY SHARE")
        .await;
    other.batch_execute("COMMIT").await.expect("other");
    shop.run("DELETE FROM customers WHERE id = 30; COMMIT")
        .await;
    // Locked, then removed inside a savepoint.
    shop.run(
        "BEGIN; SELECT FROM customers WHERE id = 31 FOR UPDATE;
         SAVEPOINT a; DELETE FROM customers WHERE id = 31; COMMIT",
    )
    .await;
    let report = rec.stop().await;
    assert_eq!(
        sorted(&report),
        [
            "+ events 1, new",
            "+ orders 1, 4, new",
            "- customers 30, c30, 0.00",
            "- customers 31, c31, 0.00",
            "~ customers 1, top, 0.00 (was name=c1)",
            "~ customers 2, nested, 0.00 (was name=c2)",
            "~ customers 5, c5, 2.00 (was spent=0.00)",
            "~ customers 6, c6, 0.00 (was )",
        ]
    );
    assert!(report.tables.iter().all(|t| t.unseen == 0), "{report:?}");
}

#[tokio::test]
async fn rows_that_come_and_go_are_kept_when_seen_and_counted_when_not() {
    let shop = Shop::new(
        "queue",
        "CREATE TABLE jobs (id serial PRIMARY KEY, what text)",
    )
    .await;
    let mut rec = shop.record().await;
    shop.run("INSERT INTO jobs (what) VALUES ('mail'), ('sms')")
        .await;
    assert_eq!(
        sorted(&rec.look().await),
        ["+ jobs 1, mail", "+ jobs 2, sms"]
    );
    shop.run("DELETE FROM jobs WHERE id = 1").await;
    shop.run("INSERT INTO jobs (what) VALUES ('a'), ('b'), ('c')")
        .await;
    shop.run("DELETE FROM jobs WHERE id > 2").await;
    assert_eq!(
        sorted(&rec.look().await),
        ["+ jobs 2, sms", "± jobs 1, mail"]
    );
    shop.run("SELECT pg_stat_force_next_flush(); SELECT 1")
        .await;
    let report = rec.stop().await;
    assert_eq!(sorted(&report), ["+ jobs 2, sms", "± jobs 1, mail"]);
    assert_eq!(report.tables[0].unseen, 3);
}

#[tokio::test]
async fn emptied_rebuilt_and_new_tables_say_so() {
    let shop = Shop::new(
        "files",
        "CREATE TABLE cut (id int PRIMARY KEY, v text);
         INSERT INTO cut SELECT g, 'c' || g FROM generate_series(1, 500) g;
         CREATE TABLE rebuilt (id int PRIMARY KEY, n int);
         INSERT INTO rebuilt SELECT g, g FROM generate_series(1, 500) g;
         CREATE TABLE packed (id int PRIMARY KEY, n int);
         INSERT INTO packed SELECT g, g FROM generate_series(1, 500) g;
         CREATE TABLE wider (id int PRIMARY KEY);
         INSERT INTO wider SELECT g FROM generate_series(1, 500) g;
         CREATE TABLE dropped (id int PRIMARY KEY); INSERT INTO dropped VALUES (1)",
    )
    .await;
    let mut rec = shop.record().await;
    // Nothing waits on the recording.
    shop.run("SET lock_timeout = '1s'").await;
    shop.run("UPDATE rebuilt SET n = 0 WHERE id = 3").await;
    assert_eq!(rec.look().await.moments.len(), 1);
    shop.run("TRUNCATE cut").await;
    shop.run("INSERT INTO cut VALUES (1, 'new')").await;
    shop.run("ALTER TABLE rebuilt ALTER n TYPE bigint").await;
    shop.run("UPDATE packed SET n = 0 WHERE id = 4; DELETE FROM packed WHERE id = 5")
        .await;
    shop.run("VACUUM (FULL) packed").await;
    shop.run("ALTER TABLE wider ADD COLUMN extra int DEFAULT 7")
        .await;
    shop.run("UPDATE wider SET extra = 8 WHERE id = 2").await;
    shop.run("CREATE TABLE made (id int PRIMARY KEY); INSERT INTO made VALUES (1)")
        .await;
    shop.run("CREATE TABLE brief (id int); DROP TABLE brief")
        .await;
    shop.run("DROP TABLE dropped").await;
    let report = rec.stop().await;
    assert_eq!(
        sorted(&report),
        [
            "+ cut 1, new",
            "+ made 1",
            "- packed 5, 5",
            "~ packed 4, 0 (was n=4)",
            // Seen before the rebuild.
            "~ rebuilt 3, 0 (was n=3)",
            "~ wider 2, 8 (was extra=7)",
        ]
    );
    assert_eq!(state(&report, "cut"), Some(&TableState::Emptied));
    assert_eq!(state(&report, "rebuilt"), Some(&TableState::Rebuilt));
    assert_eq!(state(&report, "packed"), Some(&TableState::Compared));
    assert_eq!(state(&report, "made"), Some(&TableState::Created));
    assert_eq!(state(&report, "dropped"), Some(&TableState::Dropped));
    assert_eq!(state(&report, "brief"), None);
}

#[tokio::test]
async fn every_kind_of_key_name_and_type_is_read() {
    let shop = Shop::new(
        "keys",
        r#"CREATE TABLE pair (a int, b char(4), v text, PRIMARY KEY (b, a));
           INSERT INTO pair VALUES (1, 'x', 'one'), (2, 'x', 'two'), (3, 'y', 'three');
           CREATE TABLE uniq (code varchar(8) NOT NULL UNIQUE, n int);
           INSERT INTO uniq VALUES ('a', 1), ('b', 2);
           CREATE TABLE nokey (v text, n int); INSERT INTO nokey VALUES ('r', 1), ('s', 2);
           CREATE TYPE mood AS ENUM ('ok', 'sad');
           CREATE TABLE "Odd ""Name""" ("Id Key" uuid PRIMARY KEY, "select" mood, tags text[],
               doc jsonb, at timestamptz, raw bytea);
           INSERT INTO "Odd ""Name""" VALUES ('00000000-0000-0000-0000-000000000001', 'ok',
               '{a,b}', '{"k": 1}', '2026-01-02 03:04:05.678+00', '\x01');
           CREATE TABLE long (id int PRIMARY KEY, doc text);
           INSERT INTO long VALUES (1, repeat('a', 100000) || 'old'), (2, 'short');
           CREATE TABLE parts (id int PRIMARY KEY, v int) PARTITION BY RANGE (id);
           CREATE TABLE parts_1 PARTITION OF parts FOR VALUES FROM (0) TO (100);
           INSERT INTO parts VALUES (1, 1)"#,
    )
    .await;
    let mut rec = shop.record().await;
    shop.run("UPDATE pair SET v = '2' WHERE a = 2; DELETE FROM pair WHERE a = 3")
        .await;
    shop.run("UPDATE uniq SET n = 9 WHERE code = 'b'").await;
    shop.run("UPDATE nokey SET n = 5 WHERE v = 'r'").await;
    shop.run(r#"UPDATE "Odd ""Name""" SET "select" = 'sad', tags = NULL, raw = '\x02'"#)
        .await;
    shop.run("UPDATE long SET doc = repeat('a', 100000) || 'new' WHERE id = 1")
        .await;
    shop.run("UPDATE parts SET v = 2").await;
    let report = rec.stop().await;
    let mut all = sorted(&report);
    all.retain(|l| !l.contains(" long "));
    let at: String = shop
        .app
        .query_one(r#"SELECT at::text FROM "Odd ""Name""""#, &[])
        .await
        .expect("at")
        .get(0);
    assert_eq!(
        all,
        [
            "+ nokey r, 5".to_string(),
            "- nokey r, 1".into(),
            "- pair 3, y, three".into(),
            format!(
                "~ Odd \"Name\" 00000000-0000-0000-0000-000000000001, sad, NULL, {{\"k\": 1}}, {at}, \
                 \\x02 (was select=ok, tags={{a,b}}, raw=\\x01)"
            ),
            "~ pair 2, x, 2 (was v=two)".into(),
            "~ parts_1 1, 2 (was v=1)".into(),
            "~ uniq b, 9 (was n=2)".into(),
        ]
    );
    // A long value is cut, and still told apart from the other.
    let long = report.tables.iter().position(|t| t.name == "long");
    let changes = report.moments.iter().flat_map(|m| &m.changes);
    let long: Vec<_> = changes.filter(|c| Some(c.table) == long).collect();
    assert_eq!(long.len(), 1);
    assert_eq!(long[0].was.len(), 1);
    assert!(long[0].row[1].as_ref().is_some_and(|v| v.len() < 2_100));
}

#[tokio::test]
async fn big_batches_are_listed_in_part_and_counted_in_full() {
    let shop = Shop::new(
        "many",
        "CREATE TABLE big (id int PRIMARY KEY, n int);
         INSERT INTO big SELECT g, 0 FROM generate_series(1, 20000) g;
         CREATE TABLE child (id int PRIMARY KEY, big_id int REFERENCES big)",
    )
    .await;
    let mut rec = shop.record().await;
    // Ten thousand rows locked by the foreign key hide none removed.
    shop.run("INSERT INTO child SELECT g, g FROM generate_series(1, 10000) g")
        .await;
    shop.run("DELETE FROM big WHERE id = 20000").await;
    let report = rec.stop().await;
    let big: Vec<String> = sorted(&report)
        .into_iter()
        .filter(|l| l.contains(" big "))
        .collect();
    assert_eq!(big, ["- big 20000, 0"]);
    let of = |report: &RecordingReport, name: &str| {
        let at = report.tables.iter().position(|t| t.name == name);
        let changes = report.moments.iter().flat_map(|m| &m.changes);
        let listed = changes.filter(|c| Some(c.table) == at).count() as u64;
        (listed, report.tables[at.expect("table")].more)
    };
    assert_eq!(of(&report, "child"), (1_000, 9_000));

    let mut rec = shop.record().await;
    shop.run("DELETE FROM child; UPDATE big SET n = 1 WHERE id <= 5000")
        .await;
    let report = rec.stop().await;
    assert_eq!(of(&report, "child"), (1_000, 9_000));
    assert_eq!(of(&report, "big"), (1_000, 4_000));
}

/// A transaction open at the start makes no old row look new, however many
/// there are, and its own writes are found once it commits.
#[tokio::test]
async fn rows_written_before_do_not_hide_new_ones() {
    let shop = Shop::new("before", "CREATE TABLE t (id int PRIMARY KEY, v int)").await;
    let early = connect(&shop.name).await;
    let ahead = "BEGIN; INSERT INTO t VALUES (-1, 0); SAVEPOINT a; INSERT INTO t VALUES (-2, 0)";
    early.batch_execute(ahead).await.expect("early");
    shop.run("INSERT INTO t SELECT g, 0 FROM generate_series(1, 5000) g")
        .await;
    // A row its open transaction locked, then removed in a savepoint.
    let removing = connect(&shop.name).await;
    let ahead =
        "BEGIN; SELECT FROM t WHERE id = 7 FOR UPDATE; SAVEPOINT a; DELETE FROM t WHERE id = 7";
    removing.batch_execute(ahead).await.expect("removing");
    let mut rec = shop.record().await;
    shop.run("UPDATE t SET v = 1 WHERE id = 3").await;
    assert_eq!(sorted(&rec.look().await), ["~ t 3, 1 (was v=0)"]);
    // A commit alone is something new to look at.
    early.batch_execute("COMMIT").await.expect("early");
    assert!(rec.recorder.tick(&rec.reader).await.expect("tick"));
    removing.batch_execute("COMMIT").await.expect("removing");
    let report = rec.stop().await;
    assert_eq!(
        sorted(&report),
        ["+ t -1, 0", "+ t -2, 0", "- t 7, 0", "~ t 3, 1 (was v=0)"]
    );
    assert_eq!(report.tables[0].more, 0);
}

#[tokio::test]
async fn nothing_written_after_stop_is_reported_and_nothing_waits_on_it() {
    let shop = Shop::new(
        "after",
        "CREATE TABLE t (id int PRIMARY KEY); CREATE TABLE dropped (id int PRIMARY KEY)",
    )
    .await;
    let mut rec = shop.record().await;
    shop.run("INSERT INTO t VALUES (1)").await;
    let at_stop = rec.stop().await;
    assert_eq!(sorted(&at_stop), ["+ t 1"]);
    shop.run("SET lock_timeout = '1s'").await;
    shop.run("INSERT INTO t VALUES (2); ALTER TABLE t ADD COLUMN extra int")
        .await;
    shop.run("DROP TABLE dropped; CREATE TABLE made (id int); INSERT INTO made VALUES (1)")
        .await;
    assert_eq!(rec.late().await, at_stop);
}

/// A migration holding many tables costs the read at Stop a short wait for
/// each, and a look none.
#[tokio::test]
async fn many_locked_tables_do_not_hold_up_the_rest() {
    let shop = Shop::new("held", "CREATE TABLE t (id int PRIMARY KEY)").await;
    let tables: Vec<String> = (0..20).map(|i| format!("held_{i}")).collect();
    for table in &tables {
        shop.run(&format!("CREATE TABLE {table} (id int PRIMARY KEY)"))
            .await;
    }
    let mut rec = shop.record().await;
    let migration = connect(&shop.name).await;
    let lock = format!("BEGIN; LOCK TABLE {}", tables.join(", "));
    migration.batch_execute(&lock).await.expect("lock");
    shop.run("INSERT INTO t VALUES (1)").await;
    let from = std::time::Instant::now();
    assert_eq!(sorted(&rec.look().await), ["+ t 1"]);
    assert!(
        from.elapsed() < Duration::from_secs(1),
        "{:?}",
        from.elapsed()
    );
    let report = rec.stop().await;
    assert_eq!(sorted(&report), ["+ t 1"]);
    assert_eq!(report.tables.len(), 21);
}

#[tokio::test]
async fn a_table_it_cannot_read_is_named_and_the_rest_are_read() {
    let shop = Shop::new(
        "denied",
        "CREATE TABLE open (id int PRIMARY KEY); CREATE TABLE secret (id int PRIMARY KEY);
         CREATE TABLE busy (id int PRIMARY KEY)",
    )
    .await;
    shop.run(&format!("REVOKE SELECT ON secret FROM {}", shop.login))
        .await;
    let mut rec = shop.record().await;
    shop.run("INSERT INTO open VALUES (1); INSERT INTO secret VALUES (1)")
        .await;
    shop.run("SELECT pg_stat_force_next_flush(); SELECT 1")
        .await;
    let locker = connect(&shop.name).await;
    locker
        .batch_execute("BEGIN; LOCK TABLE busy")
        .await
        .expect("lock");
    let report = rec.stop().await;
    assert_eq!(sorted(&report), ["+ open 1"]);
    let message = |name| match state(&report, name) {
        Some(TableState::Unread { message }) => message.clone(),
        other => panic!("{name}: {other:?}"),
    };
    assert_eq!(message("secret"), "Your login can't read this table");
    assert_eq!(message("busy"), "Another session holds it locked");
}

#[tokio::test]
async fn a_lost_connection_keeps_what_was_seen() {
    let shop = Shop::new("lost", "CREATE TABLE t (id int PRIMARY KEY)").await;
    let mut rec = shop.record().await;
    shop.run("INSERT INTO t VALUES (1)").await;
    rec.look().await;
    shop.run(&format!(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '{}'",
        shop.login
    ))
    .await;
    assert!(rec.recorder.look(&rec.reader).await.is_err());
    assert_eq!(sorted(&rec.recorder.report()), ["+ t 1"]);
}
