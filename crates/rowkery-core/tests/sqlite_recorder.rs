//! Recording a SQLite file: another connection writes, the recorder says
//! what it wrote, in WAL mode and in the mode SQLite starts with.

use rowkery_core::db::sqlite::SqliteRecorder;
use rowkery_core::recording::{ChangeKind, RecordingReport, TableState};
use rusqlite::Connection;
use tempfile::TempDir;

const SHOP: &str = "
    CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, total REAL);
    CREATE TABLE items (order_id INT, product TEXT, qty INT, PRIMARY KEY (order_id, product)) WITHOUT ROWID;
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, photo BLOB);
    CREATE TABLE log (line TEXT);
    INSERT INTO orders VALUES (1, 'paid', 10), (2, 'paid', 7.5), (3, 'new', 1);
    INSERT INTO items VALUES (1, 'lamp', 1), (1, 'mug', 2), (2, 'mug', 1);
    INSERT INTO users VALUES ('u-a', 'a@x.y', x'00ff'), ('u-b', 'b@x.y', NULL);
    INSERT INTO log VALUES ('one'), ('two');";

struct File {
    _dir: TempDir,
    path: String,
    app: Connection,
}

fn file(mode: &str, sql: &str) -> File {
    let dir = tempfile::tempdir().expect("dir");
    let path = dir.path().join("shop.sqlite").to_string_lossy().to_string();
    let app = Connection::open(&path).expect("open");
    app.pragma_update(None, "journal_mode", mode).expect("mode");
    app.execute_batch(sql).expect("schema");
    File {
        _dir: dir,
        path,
        app,
    }
}

impl File {
    fn write(&self, sql: &str) {
        // An app that waits for no lock: the recorder must not hold one.
        self.app
            .busy_timeout(std::time::Duration::ZERO)
            .expect("timeout");
        self.app.execute_batch(sql).expect("write");
    }
}

/// `+ orders 4 new 5`, `~ orders 1 status paid>refunded`, one per line.
fn lines(report: &RecordingReport) -> Vec<String> {
    let text = |v: &Option<String>| v.clone().unwrap_or("NULL".into());
    let mut out = Vec::new();
    for change in report.moments.iter().flat_map(|m| &m.changes) {
        let table = &report.tables[change.table];
        let mark = match change.kind {
            ChangeKind::Added => "+",
            ChangeKind::Changed => "~",
            ChangeKind::Removed => "-",
            ChangeKind::CameAndWent => "±",
        };
        let values: Vec<String> = if change.kind == ChangeKind::Changed {
            let key = table.key.iter().map(|i| text(&change.row[*i]));
            let was = change.was.iter().map(|w| {
                let name = &table.columns[w.column].name;
                format!("{name} {}>{}", text(&w.value), text(&change.row[w.column]))
            });
            key.chain(was).collect()
        } else {
            change.row.iter().map(text).collect()
        };
        out.push(format!("{mark} {} {}", table.name, values.join(" ")));
    }
    out
}

fn stopped(recorder: &mut SqliteRecorder) -> RecordingReport {
    recorder.finish().expect("finish");
    recorder.report()
}

#[test]
fn every_row_the_app_writes_is_listed_and_the_app_is_never_held_up() {
    for mode in ["wal", "delete", "truncate"] {
        let file = file(mode, SHOP);
        let mut recorder = SqliteRecorder::start(&file.path).expect("start");
        assert!(!recorder.tick().expect("tick"));
        file.write(
            "BEGIN;
             INSERT INTO orders VALUES (4, 'new', 5);
             UPDATE orders SET status = 'refunded' WHERE id = 1;
             DELETE FROM orders WHERE id = 3;
             COMMIT;
             UPDATE items SET qty = 3 WHERE order_id = 1 AND product = 'mug';
             INSERT INTO items VALUES (1, 'Mug', 9);
             DELETE FROM items WHERE product = 'lamp';
             UPDATE users SET photo = x'01', email = NULL WHERE id = 'u-a';
             UPDATE log SET line = 'TWO' WHERE line = 'two';",
        );
        assert!(recorder.tick().expect("tick"));
        recorder.look().expect("look");
        assert!(!recorder.tick().expect("tick"));
        let want = vec![
            "+ items 1 Mug 9",
            "- items 1 lamp 1",
            "~ items 1 mug qty 2>3",
            "~ log line two>TWO",
            "~ orders 1 status paid>refunded",
            "- orders 3 new 1",
            "+ orders 4 new 5",
            "~ users u-a email a@x.y>NULL photo \\x00ff>\\x01",
        ];
        assert_eq!(lines(&recorder.report()), want, "{mode}");
        assert_eq!(lines(&stopped(&mut recorder)), want, "{mode}");
        // Nothing is held once it stopped, or when it goes.
        file.write("INSERT INTO log VALUES ('after')");
        assert_eq!(lines(&recorder.report()), want, "{mode}");
        drop(recorder);
        file.write("PRAGMA wal_checkpoint(TRUNCATE); VACUUM");
    }
}

#[test]
fn writes_apart_are_moments_and_a_row_can_come_and_go() {
    let file = file("wal", SHOP);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    let mut look = |sql: &str| {
        file.write(sql);
        assert!(recorder.tick().expect("tick"));
        recorder.look().expect("look");
        std::thread::sleep(std::time::Duration::from_millis(700));
    };
    look("INSERT INTO log VALUES ('job')");
    look("INSERT INTO orders VALUES (4, 'new', 5)");
    look("DELETE FROM log WHERE line = 'job'; UPDATE orders SET status = 'paid' WHERE id = 4");
    let report = stopped(&mut recorder);
    assert_eq!(lines(&report), ["± log job", "+ orders 4 paid 5"]);
    assert_eq!(report.moments.len(), 2);
    assert!(report.moments[1].at_ms > report.moments[0].at_ms + 1000);
}

#[test]
fn a_rowid_used_again_or_renumbered_is_not_a_change() {
    let file = file("delete", SHOP);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write(
        "DELETE FROM users WHERE id = 'u-b'; INSERT INTO users VALUES ('u-c', 'c@x.y', NULL)",
    );
    assert_eq!(
        lines(&stopped(&mut recorder)),
        ["+ users u-c c@x.y NULL", "- users u-b b@x.y NULL"]
    );

    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write(
        "UPDATE users SET rowid = rowid + 100; UPDATE users SET email = 'new' WHERE id = 'u-a'",
    );
    assert_eq!(
        lines(&stopped(&mut recorder)),
        ["~ users u-a email a@x.y>new"]
    );
}

#[test]
fn tables_made_dropped_and_altered() {
    let file = file("wal", SHOP);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write(
        "CREATE TABLE notes (id INTEGER PRIMARY KEY, \"a \"\"b\"\"\" TEXT);
         INSERT INTO notes VALUES (1, 'x');
         DROP TABLE log;
         ALTER TABLE orders ADD COLUMN paid_at TEXT DEFAULT 'never';
         UPDATE orders SET paid_at = 'today', total = 8 WHERE id = 2;
         CREATE VIRTUAL TABLE search USING fts5(body);
         INSERT INTO search VALUES ('not listed');",
    );
    let report = stopped(&mut recorder);
    assert_eq!(lines(&report), ["+ notes 1 x", "~ orders 2 total 7.5>8"]);
    let state = |name: &str| {
        let table = report.tables.iter().find(|t| t.name == name);
        table.map(|t| t.state.clone())
    };
    assert_eq!(state("notes"), Some(TableState::Created));
    assert_eq!(state("log"), Some(TableState::Dropped));
    assert_eq!(state("orders"), Some(TableState::Compared));
    assert_eq!(report.tables.len(), 3);
}

#[test]
fn many_rows_are_counted_and_long_values_cut_where_they_differ() {
    let file = file("wal", SHOP);
    let long = "é".repeat(20_000);
    file.write(&format!("INSERT INTO log VALUES ('{long}a')"));
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write(&format!(
        "WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i + 1 FROM n WHERE i < 2509)
         INSERT INTO orders SELECT i, 'bulk', 1 FROM n;
         UPDATE log SET line = '{long}b' WHERE length(line) > 10"
    ));
    let report = stopped(&mut recorder);
    let orders = report.tables.iter().find(|t| t.name == "orders");
    assert_eq!(orders.map(|t| t.more), Some(1500));
    let changes = report.moments.iter().flat_map(|m| &m.changes);
    let cut = changes
        .clone()
        .find(|c| c.kind == ChangeKind::Changed)
        .expect("the long line");
    let now = cut.row[0].as_deref().expect("text");
    assert!(now.starts_with("…é") && now.ends_with("éb"), "{now}");
    assert_eq!(changes.count(), 1001);
}

#[test]
fn a_locked_or_replaced_file() {
    let file = file("delete", SHOP);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    // Another program in the middle of a commit: looked at again later.
    file.write("INSERT INTO log VALUES ('a'); BEGIN EXCLUSIVE; INSERT INTO log VALUES ('b')");
    assert!(!recorder.tick().expect("tick"));
    file.write("COMMIT");
    assert!(recorder.tick().expect("tick"));
    file.write("BEGIN EXCLUSIVE");
    recorder.look().expect("a look that can't read");
    file.write("COMMIT");
    assert!(recorder.tick().expect("tick"), "it is looked at again");
    recorder.look().expect("look");
    assert_eq!(lines(&recorder.report()), ["+ log a", "+ log b"]);

    std::fs::remove_file(&file.path).expect("remove");
    let error = recorder.tick().expect_err("no file").into_message();
    assert!(error.contains("replaced"), "{error}");
}

/// Times on a file of any size: `ROWKERY_RECORD_FILE=… cargo test --release
/// --test sqlite_recorder -- --ignored --nocapture`. It adds a row to `t`.
#[test]
#[ignore]
fn speed() {
    let path = std::env::var("ROWKERY_RECORD_FILE").expect("a file");
    let app = Connection::open(&path).expect("open");
    let time = std::time::Instant::now;
    let from = time();
    let mut recorder = SqliteRecorder::start(&path).expect("start");
    println!("start {:?}", from.elapsed());
    app.execute_batch("INSERT INTO t VALUES (NULL, 'x', 1)")
        .expect("write");
    let from = time();
    recorder.tick().expect("tick");
    println!("tick {:?}", from.elapsed());
    let from = time();
    recorder.look().expect("look");
    println!("look {:?}", from.elapsed());
    let from = time();
    recorder.finish().expect("finish");
    println!("stop {:?} {:?}", from.elapsed(), lines(&recorder.report()));
}
