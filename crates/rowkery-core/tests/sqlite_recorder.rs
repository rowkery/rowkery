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
        ["- users u-b b@x.y NULL", "+ users u-c c@x.y NULL"]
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
    assert_eq!(
        lines(&report),
        ["+ notes 1 x", "~ orders 2 total 7.5>8 paid_at never>today"]
    );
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

/// What `write` leaves listed, in a file of `sql`.
fn after(sql: &str, write: &str) -> Vec<String> {
    let file = file("wal", sql);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write(write);
    lines(&stopped(&mut recorder))
}

#[test]
fn rows_written_again_as_they_were_are_not_listed() {
    let many = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)";
    let sql = format!("{SHOP} {many} INSERT INTO users SELECT 'k' || i, 'e' || i, NULL FROM n;");
    let written = after(
        &sql,
        "INSERT OR REPLACE INTO users SELECT * FROM users;
         INSERT OR REPLACE INTO users VALUES ('k7', 'new', NULL)",
    );
    assert_eq!(written, ["~ users k7 email e7>new"]);
}

#[test]
fn a_replaced_row_is_compared_by_its_whole_values() {
    let long = "a".repeat(20_000);
    let sql = format!(
        "CREATE TABLE pages (url TEXT PRIMARY KEY, body TEXT);
         INSERT INTO pages VALUES ('/', '{long}1'), ('{long}x', 'x'), ('{long}y', 'y');"
    );
    let file = file("wal", &sql);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write(&format!(
        "INSERT OR REPLACE INTO pages VALUES ('/', '{long}2'), ('{long}y', 'z')"
    ));
    let report = stopped(&mut recorder);
    let was: Vec<_> = report.moments[0]
        .changes
        .iter()
        .map(|c| (c.kind, c.was[0].value.clone().expect("text")))
        .collect();
    assert_eq!(was.len(), 2);
    assert!(was[0].1.ends_with("a1") && was[1].1 == "y", "{was:?}");
}

#[test]
fn rows_of_a_table_without_a_key_that_only_moved_are_not_listed() {
    let sql = "CREATE TABLE log (line TEXT, n INT);
               INSERT INTO log VALUES ('a', 1), ('b', 2), ('b', 2), ('c', 3), ('d', 4);
               DELETE FROM log WHERE line = 'a';";
    assert!(after(sql, "VACUUM").is_empty());
    // What is left of a write among them is still the rows that differ.
    let mut written = after(sql, "DELETE FROM log WHERE line = 'c'; VACUUM");
    assert_eq!(written, ["- log c 3"]);
    written = after(sql, "INSERT INTO log VALUES ('b', 2); VACUUM");
    assert_eq!(written, ["+ log b 2"]);
}

#[test]
fn a_big_table_never_holds_up_the_app_and_is_read_at_stop() {
    let sql = "CREATE TABLE big (id TEXT PRIMARY KEY, body);
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400000)
         INSERT INTO big SELECT hex(randomblob(16)), i FROM n;";
    let file = file("delete", sql);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write("INSERT INTO big VALUES ('new', 'x')");
    let from = std::time::Instant::now();
    recorder.look().expect("look");
    let took = from.elapsed();
    assert!(took.as_millis() < 1_000, "{took:?}");
    let state = recorder.report().tables[0].state.clone();
    assert_eq!(state, TableState::AtStop);
    assert_eq!(lines(&stopped(&mut recorder)), ["+ big new x"]);
}

#[test]
fn a_row_that_came_and_went_stays_listed() {
    let file = file("wal", SHOP);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    let mut look = |sql: &str| {
        file.write(sql);
        recorder.look().expect("look");
        lines(&recorder.report())
    };
    look("INSERT INTO orders VALUES (9, 'job', 1)");
    assert_eq!(
        look("DELETE FROM orders WHERE id = 9"),
        ["± orders 9 job 1"]
    );
    // Its id is taken again, and then more is written than is listed.
    let again = look("INSERT INTO orders VALUES (9, 'other', 2)");
    assert_eq!(again, ["± orders 9 job 1", "+ orders 9 other 2"]);
    let many = look(
        "WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i + 1 FROM n WHERE i < 2509)
         INSERT INTO orders SELECT i, 'bulk', 1 FROM n",
    );
    assert_eq!(many[0], "± orders 9 job 1");
    assert!(lines(&stopped(&mut recorder)).contains(&"± orders 9 job 1".to_string()));
}

#[test]
fn a_reused_id_keeps_the_time_of_what_was_seen_first() {
    let file = file("wal", SHOP);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write("DELETE FROM users WHERE id = 'u-b'");
    recorder.tick().expect("tick");
    recorder.look().expect("look");
    std::thread::sleep(std::time::Duration::from_millis(700));
    file.write("INSERT INTO users VALUES ('u-c', NULL, NULL)");
    let report = stopped(&mut recorder);
    assert_eq!(report.moments.len(), 2);
    assert_eq!(
        lines(&report),
        ["- users u-b b@x.y NULL", "+ users u-c NULL NULL"]
    );
}

#[test]
fn a_changed_schema_hides_no_write_and_makes_none_up() {
    let written = after(
        SHOP,
        "ALTER TABLE orders RENAME COLUMN status TO state;
         UPDATE orders SET state = 'sent' WHERE id = 1;
         ALTER TABLE users ADD COLUMN plan TEXT DEFAULT 5;
         ALTER TABLE users ADD COLUMN size INT AS (length(email));
         UPDATE users SET plan = 'pro' WHERE id = 'u-b';
         ALTER TABLE items RENAME COLUMN product TO thing;
         UPDATE items SET qty = 7 WHERE thing = 'lamp';
         ALTER TABLE log RENAME TO lines;
         INSERT INTO lines VALUES ('three');",
    );
    let want = [
        "~ items 1 lamp qty 1>7",
        "+ lines three",
        "~ orders 1 state paid>sent",
        "~ users u-b plan 5>pro",
    ];
    assert_eq!(written, want);
    // Another key: its rows can't be matched.
    let file = file("wal", SHOP);
    let mut recorder = SqliteRecorder::start(&file.path).expect("start");
    file.write("DROP TABLE users; CREATE TABLE users (n INTEGER PRIMARY KEY, id TEXT)");
    assert_eq!(stopped(&mut recorder).tables[0].state, TableState::Rebuilt);
}

#[test]
fn keys_in_utf_16_and_keys_with_null() {
    for encoding in ["UTF-16le", "UTF-16be", "UTF-8"] {
        let sql = format!(
            "PRAGMA encoding = '{encoding}';
             CREATE TABLE words (word TEXT PRIMARY KEY, n INT) WITHOUT ROWID;
             INSERT INTO words VALUES ('a', 1), ('ab', 1), ('ā', 1), ('Ȁ', 1), ('b', 1), ('｡', 1), ('😀', 1);"
        );
        let written = after(
            &sql,
            "UPDATE words SET n = 2 WHERE word IN ('ā', '😀'); INSERT INTO words VALUES ('é', 1)",
        );
        assert_eq!(written.len(), 3, "{encoding}: {written:?}");
        for line in ["~ words ā n 1>2", "~ words 😀 n 1>2", "+ words é 1"] {
            assert!(
                written.contains(&line.to_string()),
                "{encoding}: {written:?}"
            );
        }
    }
    let sql = "CREATE TABLE tags (name TEXT PRIMARY KEY, n INT);
               INSERT INTO tags VALUES (NULL, 1), (NULL, 2), (NULL, 3), ('x', 4);";
    let written = after(
        sql,
        "UPDATE tags SET n = 9 WHERE n = 2; DELETE FROM tags WHERE n = 1; INSERT INTO tags VALUES (NULL, 5)",
    );
    assert_eq!(
        written,
        ["- tags NULL 1", "~ tags NULL n 2>9", "+ tags NULL 5"]
    );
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
