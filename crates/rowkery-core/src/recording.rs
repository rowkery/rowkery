//! What a recording found: every row other programs added, changed or
//! removed between Record and Stop, in the order they were written, grouped
//! into moments (one click in the app under test, usually). Reading them is
//! the engine's part (`db::postgres::Recorder`).

mod run;

pub use run::{Engine, Recording, RecordingEnd, RecordingPhase, RecordingState, TIME_LIMIT};

use serde::{Deserialize, Serialize};

/// Rows listed per table; the rest are only counted.
pub const TABLE_ROWS: usize = 1_000;
/// Rows listed in the whole report.
pub const TOTAL_ROWS: usize = 5_000;
/// The most text a report lists, whatever its number of rows: the window
/// takes a new one every second or so.
const TOTAL_TEXT: usize = 8 * 1024 * 1024;
/// The longest text of one value in the report.
const VALUE_CHARS: usize = 2_000;
/// Writes closer together than this belong to one moment. By time, since a
/// savepoint gives one transaction several numbers, and one click is often
/// several transactions.
const MOMENT_GAP_MS: u64 = 600;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RecordingReport {
    /// Tables with rows below, or with something to say.
    pub tables: Vec<RecordedTable>,
    pub moments: Vec<Moment>,
    /// The list reached its limits: what was written later is only counted.
    pub full: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordedTable {
    pub schema: String,
    pub name: String,
    pub columns: Vec<RecordedColumn>,
    /// Which of `columns` tell one row from another; empty without a key,
    /// and then a change is a removed row and an added one.
    pub key: Vec<usize>,
    pub state: TableState,
    /// Rows written that aren't listed.
    pub more: u64,
    /// More rows were removed than could be checked, on top of `more`.
    pub more_removed: bool,
    /// The most rows that may have been added and removed again without
    /// being seen, from the server's counters (which also count writes that
    /// were rolled back, and those of the last seconds before and after).
    pub unseen: u64,
    /// Row security hides some rows from this login.
    pub row_security: bool,
    /// What it was at Record; `None` for a table made since. For what an
    /// agent may see, so the window isn't sent it.
    #[serde(skip)]
    pub origin: Option<Origin>,
}

/// A table's names when recording started.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Origin {
    pub schema: String,
    pub name: String,
    /// The name each of the table's columns had, `None` for one added since;
    /// or `None` when that can't be told.
    pub columns: Option<Vec<Option<String>>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordedColumn {
    pub name: String,
    pub type_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TableState {
    /// Read and compared with how it was.
    Compared,
    /// Made while recording: all its rows are new.
    Created,
    /// Dropped while recording; what it held isn't known.
    Dropped,
    /// TRUNCATE ran, or a rewrite that kept the columns' types: the rows it
    /// held before can't be listed.
    Emptied,
    /// Rewritten (a column's type changed, say): old and new rows can't be
    /// told apart.
    Rebuilt,
    /// Written to, but too big (or locked) to read while recording: read at
    /// Stop.
    AtStop,
    Unread {
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Moment {
    /// Since Record was pressed.
    pub at_ms: u64,
    pub changes: Vec<RecordedChange>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Changed,
    Removed,
    /// Added, seen, and removed again before Stop.
    CameAndWent,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordedChange {
    /// Its place in the report's `tables`.
    pub table: usize,
    pub kind: ChangeKind,
    /// One text per column, `None` for NULL: the row as it is now, or as it
    /// last was when it's gone.
    pub row: Vec<Option<String>>,
    /// For a changed row, the columns that differ and what they held. Empty
    /// when it was saved again with the same values.
    pub was: Vec<OldValue>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OldValue {
    pub column: usize,
    pub value: Option<String>,
}

/// One change and when it was written.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Timed {
    pub at_ms: u64,
    /// Orders writes within the same time: the transaction, then the
    /// statement in it.
    pub order: (i64, i64),
    pub change: RecordedChange,
}

/// The columns that differ between two versions of a row, each value cut to
/// a readable length around the first difference.
pub(crate) fn compare(
    was: Vec<Option<String>>,
    mut now: Vec<Option<String>>,
) -> (Vec<Option<String>>, Vec<OldValue>) {
    let mut old = Vec::new();
    for (column, value) in was.into_iter().enumerate() {
        let Some(new) = now.get_mut(column) else {
            break;
        };
        if value == *new {
            continue;
        }
        let from = match (&value, &*new) {
            (Some(a), Some(b)) => a
                .chars()
                .zip(b.chars())
                .take_while(|(a, b)| a == b)
                .count()
                .saturating_sub(100),
            _ => 0,
        };
        let long = |v: &Option<String>| v.as_ref().is_some_and(|v| v.len() > VALUE_CHARS);
        let from = if long(&value) || long(new) { from } else { 0 };
        *new = new.take().map(|v| cut(&v, from));
        old.push(OldValue {
            column,
            value: value.map(|v| cut(&v, from)),
        });
    }
    (clip(now), old)
}

/// The row with every long value cut.
pub(crate) fn clip(row: Vec<Option<String>>) -> Vec<Option<String>> {
    row.into_iter()
        .map(|v| v.map(|v| if v.len() > VALUE_CHARS { cut(&v, 0) } else { v }))
        .collect()
}

/// Follows a value the engine already cut, before a hash of the whole.
pub(crate) const CUT_MARK: char = '\u{1}';

/// `text` from its `from`th character, with an ellipsis where it was cut.
fn cut(text: &str, from: usize) -> String {
    let mut chars = text.chars().skip(from);
    let mut out = String::from(if from > 0 { "…" } else { "" });
    let whole = |c: &char| *c != CUT_MARK;
    out.extend(chars.by_ref().take(VALUE_CHARS - 2).take_while(whole));
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

fn text_len(change: &RecordedChange) -> usize {
    let was = change.was.iter().map(|w| &w.value);
    change
        .row
        .iter()
        .chain(was)
        .flatten()
        .map(String::len)
        .sum()
}

/// The changes in the order they were written, in moments. Past
/// [`TOTAL_ROWS`] or [`TOTAL_TEXT`] they are only counted, in their table's
/// `more`.
pub(crate) fn report(mut tables: Vec<RecordedTable>, mut changes: Vec<Timed>) -> RecordingReport {
    changes.sort_by_key(|c| (c.at_ms, c.order, c.change.table));
    let mut text = 0;
    let listed = changes
        .iter()
        .take(TOTAL_ROWS)
        .take_while(|c| {
            text += text_len(&c.change);
            text <= TOTAL_TEXT
        })
        .count();
    let full = listed < changes.len();
    for over in changes.drain(listed..) {
        tables[over.change.table].more += 1;
    }
    let mut moments: Vec<Moment> = Vec::new();
    let mut last = 0;
    for Timed { at_ms, change, .. } in changes {
        match moments.last_mut() {
            Some(m) if at_ms - last < MOMENT_GAP_MS => m.changes.push(change),
            _ => moments.push(Moment {
                at_ms,
                changes: vec![change],
            }),
        }
        last = at_ms;
    }
    RecordingReport {
        tables,
        moments,
        full,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn some(v: &[&str]) -> Vec<Option<String>> {
        v.iter().map(|v| Some(v.to_string())).collect()
    }

    fn table() -> RecordedTable {
        RecordedTable {
            schema: "public".into(),
            name: "t".into(),
            columns: Vec::new(),
            key: Vec::new(),
            state: TableState::Compared,
            more: 0,
            more_removed: false,
            unseen: 0,
            row_security: false,
            origin: None,
        }
    }

    fn timed(at_ms: u64, order: (i64, i64), id: &str) -> Timed {
        Timed {
            at_ms,
            order,
            change: RecordedChange {
                table: 0,
                kind: ChangeKind::Added,
                row: some(&[id]),
                was: Vec::new(),
            },
        }
    }

    #[test]
    fn only_the_columns_that_differ_are_kept() {
        let (row, was) = compare(
            vec![Some("7".into()), None, Some("paid".into())],
            some(&["7", "x", "refunded"]),
        );
        assert_eq!(row, some(&["7", "x", "refunded"]));
        assert_eq!(
            was,
            vec![
                OldValue {
                    column: 1,
                    value: None
                },
                OldValue {
                    column: 2,
                    value: Some("paid".into())
                }
            ]
        );
        assert!(compare(some(&["7"]), some(&["7"])).1.is_empty());
    }

    #[test]
    fn a_long_value_is_cut_around_what_changed() {
        let long = |mark: &str| format!("{}{mark}{}", "é".repeat(5_000), "z".repeat(5_000));
        let (row, was) = compare(vec![Some(long("old"))], vec![Some(long("new"))]);
        let (new, old) = (row[0].as_ref().unwrap(), was[0].value.as_ref().unwrap());
        assert!(new.contains("énew") && old.contains("éold"), "{new}");
        assert!(new.starts_with('…') && new.ends_with('…'));
        assert!(new.chars().count() <= VALUE_CHARS);
        let whole = clip(vec![Some("a".repeat(VALUE_CHARS)), None]);
        assert_eq!(whole, vec![Some("a".repeat(VALUE_CHARS)), None]);
    }

    #[test]
    fn writes_close_together_are_one_moment_in_the_order_they_ran() {
        let found = report(
            vec![table()],
            vec![
                timed(4_000, (9, 0), "d"),
                timed(1_400, (3, 0), "c"),
                timed(1_000, (2, 1), "b"),
                timed(1_000, (2, 0), "a"),
            ],
        );
        let ids: Vec<Vec<&str>> = found
            .moments
            .iter()
            .map(|m| {
                m.changes
                    .iter()
                    .map(|c| c.row[0].as_deref().unwrap())
                    .collect()
            })
            .collect();
        assert_eq!(ids, vec![vec!["a", "b", "c"], vec!["d"]]);
        assert_eq!(found.moments[0].at_ms, 1_000);
    }

    #[test]
    fn rows_past_the_cap_are_counted() {
        let many = (0..TOTAL_ROWS as i64 + 3).map(|i| timed(0, (i, 0), "x"));
        let found = report(vec![table()], many.collect());
        assert_eq!(found.moments[0].changes.len(), TOTAL_ROWS);
        assert_eq!(found.tables[0].more, 3);
    }

    #[test]
    fn text_past_the_cap_is_counted() {
        let long = "x".repeat(VALUE_CHARS);
        let changes = (0..TOTAL_ROWS as u64)
            .map(|i| {
                let mut change = timed(i, (0, 0), "1");
                change.change.row = some(&[long.as_str(); 4]);
                change
            })
            .collect();
        let report = report(vec![table()], changes);
        let listed: usize = report.moments.iter().map(|m| m.changes.len()).sum();
        assert_eq!(listed, TOTAL_TEXT / (4 * VALUE_CHARS));
        assert_eq!(report.tables[0].more, (TOTAL_ROWS - listed) as u64);
        assert!(report.full);
    }
}
