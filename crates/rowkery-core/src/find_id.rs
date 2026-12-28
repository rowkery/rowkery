//! ⌘K's "paste any ID": which row of the database a pasted ID belongs to.
//!
//! Only columns with a unique index of their own are asked (the primary key
//! counts), so each table costs one index lookup however many rows it has.
//! [`Probe`] asks [`BATCH`] columns per statement: a table and its indexes
//! are locked while a statement reads them, and one statement over a couple
//! of thousand tables takes more locks than a default Postgres has room for.

use std::collections::{HashSet, VecDeque};

use crate::db::{qualified_table_sql, quote_ident, EngineKind, Value};
use crate::query_util::sql_literal;

/// Columns asked per statement.
pub const BATCH: usize = 50;

/// What a column compares with. A value is written as the column's own kind:
/// a MySQL text column compared with a number reads the whole table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyKind {
    Uuid,
    Text,
    Int,
    Decimal,
    /// A SQLite column declared neither integer nor text: holds either.
    Any,
}

/// A column with a unique index of its own.
#[derive(Clone, Debug, PartialEq)]
pub struct IdKey {
    pub schema: String,
    pub table: String,
    pub column: String,
    pub kind: KeyKind,
    /// SQLite: the index's collation. A comparison under another one can't
    /// use the index.
    pub collation: Option<String>,
    /// Postgres: `ONLY` this table. Tables made with `INHERITS` are asked
    /// themselves, so their parent leaves their rows out. Not on a
    /// partitioned table, whose rows are all in its partitions.
    pub only: bool,
}

/// `text` when it is a number written as a column would hold it: digits and
/// nothing else, without leading zeros, no more than a decimal's usual 38.
fn as_number(text: &str) -> Option<&str> {
    let digits = !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let plain = text == "0" || !text.starts_with('0');
    (digits && plain && text.len() <= 38).then_some(text)
}

/// A number in an integer column's range. Past it, Postgres would compare as
/// numeric and read the whole table. Only MySQL has unsigned columns.
fn as_int(engine: EngineKind, text: &str) -> Option<&str> {
    as_number(text).filter(|t| match engine {
        EngineKind::Mysql => t.parse::<u64>().is_ok(),
        _ => t.parse::<i64>().is_ok(),
    })
}

/// 32 hex digits, with the usual four dashes or none.
fn is_uuid(text: &str) -> bool {
    let dashed = text.len() == 36
        && text
            .bytes()
            .enumerate()
            .all(|(i, b)| (b == b'-') == matches!(i, 8 | 13 | 18 | 23));
    (dashed || text.len() == 32) && text.bytes().all(|b| b == b'-' || b.is_ascii_hexdigit())
}

impl IdKey {
    /// `column = literal`, or `None` when the column can't hold `text`.
    fn predicate(&self, engine: EngineKind, text: &str) -> Option<String> {
        let number = match self.kind {
            KeyKind::Uuid if !is_uuid(text) => return None,
            KeyKind::Uuid | KeyKind::Text => None,
            KeyKind::Int => Some(as_int(engine, text)?),
            KeyKind::Decimal => Some(as_number(text)?),
            KeyKind::Any => as_int(engine, text),
        };
        let literal = match (number, &self.collation) {
            (Some(n), _) => n.to_string(),
            (None, collation) => {
                let quoted = sql_literal(engine, &Value::Text(text.into()))?;
                match collation {
                    Some(c) => format!("{quoted} COLLATE {}", quote_ident(engine, c)),
                    None => quoted,
                }
            }
        };
        Some(format!("{} = {literal}", quote_ident(engine, &self.column)))
    }

    fn select(&self, engine: EngineKind, what: &str, predicate: &str) -> String {
        format!(
            "SELECT {what} FROM {}{} WHERE {predicate}",
            if self.only { "ONLY " } else { "" },
            qualified_table_sql(engine, &self.schema, &self.table)
        )
    }
}

/// One search, whatever runs its statements: take [`Self::next_sql`], run
/// it, hand the answer to [`Self::answer`], until there is no next.
pub struct Probe<'a> {
    engine: EngineKind,
    /// The columns that can hold the ID, each with its predicate.
    asked: Vec<(&'a IdKey, String)>,
    queue: VecDeque<Vec<usize>>,
    running: Vec<usize>,
    hits: Vec<usize>,
    unread: Vec<usize>,
}

impl<'a> Probe<'a> {
    /// `near`: ask only these tables (schema, table), in this order.
    pub fn new(
        engine: EngineKind,
        keys: &'a [IdKey],
        text: &str,
        near: Option<&[(String, String)]>,
    ) -> Self {
        let mut asked: Vec<(usize, &IdKey, String)> = keys
            .iter()
            .filter_map(|k| {
                let place = match near {
                    None => 0,
                    Some(near) => near
                        .iter()
                        .position(|(s, t)| *s == k.schema && *t == k.table)?,
                };
                Some((place, k, k.predicate(engine, text)?))
            })
            .collect();
        asked.sort_by_key(|(place, ..)| *place);
        let asked: Vec<_> = asked.into_iter().map(|(_, k, p)| (k, p)).collect();
        let all: Vec<usize> = (0..asked.len()).collect();
        Self {
            engine,
            asked,
            queue: all.chunks(BATCH).map(<[usize]>::to_vec).collect(),
            running: Vec::new(),
            hits: Vec::new(),
            unread: Vec::new(),
        }
    }

    /// The next statement: one row per column that holds the ID, its number.
    pub fn next_sql(&mut self) -> Option<String> {
        self.running = self.queue.pop_front()?;
        let selects: Vec<String> = self
            .running
            .iter()
            .map(|&i| {
                let (key, predicate) = &self.asked[i];
                key.select(self.engine, &format!("{i} AS n"), predicate)
            })
            .collect();
        Some(selects.join(" UNION ALL "))
    }

    /// What the last statement found, or `None` when it failed. One table
    /// that can't be read (locked by a migration, dropped since, a policy
    /// that errors) fails its whole statement, so a failed one is asked
    /// again in halves, after everything else, until that table is alone.
    pub fn answer(&mut self, found: Option<Vec<usize>>) {
        let ran = std::mem::take(&mut self.running);
        match found {
            Some(found) => self.hits.extend(found),
            None if ran.len() > 1 => {
                let (a, b) = ran.split_at(ran.len() / 2);
                self.queue.extend([a.to_vec(), b.to_vec()]);
            }
            None => self.unread.extend(ran),
        }
    }

    /// The columns that hold the ID, in the order they were asked, each with
    /// the statement that reads its row.
    pub fn hits(&self) -> Vec<(&'a IdKey, String)> {
        let mut hits = self.hits.clone();
        hits.sort_unstable();
        hits.dedup();
        hits.iter()
            .filter_map(|&i| self.asked.get(i))
            .map(|(key, predicate)| {
                let sql = key.select(self.engine, "*", predicate);
                (*key, format!("{sql} LIMIT 1"))
            })
            .collect()
    }

    /// Tables whose every column was asked, and tables that couldn't be read
    /// (what is still waiting counts: the search ran out of time).
    pub fn tables(&self) -> (usize, usize) {
        let name = |&i: &usize| (&self.asked[i].0.schema, &self.asked[i].0.table);
        let unread: HashSet<_> = self
            .unread
            .iter()
            .chain(&self.running)
            .chain(self.queue.iter().flatten())
            .map(name)
            .collect();
        let all: HashSet<_> = (0..self.asked.len()).map(|i| name(&i)).collect();
        (all.len() - unread.len(), unread.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(table: &str, column: &str, kind: KeyKind) -> IdKey {
        IdKey {
            schema: "public".into(),
            table: table.into(),
            column: column.into(),
            kind,
            collation: None,
            only: false,
        }
    }

    fn sql(engine: EngineKind, kind: KeyKind, text: &str) -> Option<String> {
        key("t", "c", kind).predicate(engine, text)
    }

    #[test]
    fn a_value_is_written_as_the_columns_own_kind() {
        use EngineKind::*;
        let uuid = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
        let is = |v: &str| Some(format!("c = {v}"));
        assert_eq!(sql(Postgres, KeyKind::Uuid, uuid), is(&format!("'{uuid}'")));
        assert_eq!(sql(Postgres, KeyKind::Text, uuid), is(&format!("'{uuid}'")));
        assert_eq!(sql(Postgres, KeyKind::Int, uuid), None);
        assert_eq!(sql(Postgres, KeyKind::Uuid, "ord_8fK2"), None);
        assert_eq!(
            sql(
                Postgres,
                KeyKind::Uuid,
                "7c9e66797425-40de-944b-e07fc1f90ae7-"
            ),
            None
        );
        assert_eq!(sql(Postgres, KeyKind::Int, "5716"), is("5716"));
        assert_eq!(sql(Mysql, KeyKind::Text, "5716"), is("'5716'"));
        // Past a bigint, Postgres would compare as numeric and read the table.
        assert_eq!(sql(Postgres, KeyKind::Int, "9999999999999999999"), None);
        let unsigned = sql(Mysql, KeyKind::Int, "9999999999999999999");
        assert_eq!(unsigned, is("9999999999999999999"));
        assert_eq!(sql(Mysql, KeyKind::Int, "99999999999999999999"), None);
        let decimal = sql(Postgres, KeyKind::Decimal, "99999999999999999999");
        assert_eq!(decimal, is("99999999999999999999"));
        // A leading zero is part of a text ID, not of a number.
        assert_eq!(sql(Postgres, KeyKind::Int, "0042"), None);
        assert_eq!(sql(Sqlite, KeyKind::Any, "0042"), is("'0042'"));
        assert_eq!(sql(Sqlite, KeyKind::Any, "42"), is("42"));
        assert_eq!(sql(Postgres, KeyKind::Text, "it's"), is("'it''s'"));
    }

    #[test]
    fn a_sqlite_index_is_asked_under_its_own_collation() {
        let mut k = key("t", "email", KeyKind::Text);
        k.collation = Some("NOCASE".into());
        assert!(k
            .predicate(EngineKind::Sqlite, "a@b.co")
            .unwrap()
            .starts_with("email = 'a@b.co' COLLATE "));
    }

    /// Runs a probe where tables named in `broken` fail their statement.
    fn run(probe: &mut Probe, holds: &[usize], broken: &[usize]) -> usize {
        let mut statements = 0;
        while probe.next_sql().is_some() {
            statements += 1;
            let ran = probe.running.clone();
            let fails = ran.iter().any(|i| broken.contains(i));
            let found = ran.into_iter().filter(|i| holds.contains(i)).collect();
            probe.answer((!fails).then_some(found));
        }
        statements
    }

    #[test]
    fn asks_fifty_tables_a_statement() {
        let keys: Vec<_> = (0..120)
            .map(|i| key(&format!("t{i:03}"), "id", KeyKind::Int))
            .collect();
        let mut probe = Probe::new(EngineKind::Postgres, &keys, "7", None);
        assert_eq!(run(&mut probe, &[3, 119], &[]), 3);
        let hits: Vec<_> = probe.hits().iter().map(|(k, _)| k.table.clone()).collect();
        assert_eq!(hits, ["t003", "t119"]);
        assert_eq!(probe.tables(), (120, 0));
    }

    #[test]
    fn one_table_that_cant_be_read_costs_only_itself() {
        let keys: Vec<_> = (0..100)
            .map(|i| key(&format!("t{i:03}"), "id", KeyKind::Int))
            .collect();
        let mut probe = Probe::new(EngineKind::Postgres, &keys, "7", None);
        run(&mut probe, &[12, 80], &[13]);
        assert_eq!(probe.hits().len(), 2);
        assert_eq!(probe.tables(), (99, 1));
    }

    #[test]
    fn stopped_early_the_rest_counts_as_unread() {
        let keys: Vec<_> = (0..60)
            .map(|i| key(&format!("t{i:03}"), "id", KeyKind::Int))
            .collect();
        let mut probe = Probe::new(EngineKind::Postgres, &keys, "7", None);
        probe.next_sql();
        probe.answer(Some(vec![]));
        assert_eq!(probe.tables(), (50, 10));
    }

    #[test]
    fn near_asks_only_those_tables_in_their_order() {
        let keys = [
            key("customers", "id", KeyKind::Int),
            key("orders", "id", KeyKind::Int),
            key("orders", "ref", KeyKind::Text),
            key("products", "id", KeyKind::Int),
        ];
        let near = ["orders", "customers"].map(|t| ("public".to_string(), t.to_string()));
        let mut probe = Probe::new(EngineKind::Postgres, &keys, "7", Some(&near));
        run(&mut probe, &[0, 1, 2], &[]);
        let hits: Vec<_> = probe
            .hits()
            .iter()
            .map(|(k, _)| format!("{}.{}", k.table, k.column))
            .collect();
        assert_eq!(hits, ["orders.id", "orders.ref", "customers.id"]);
        assert_eq!(probe.tables(), (2, 0));
    }
}
