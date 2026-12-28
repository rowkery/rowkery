import type { RecordedChange, RecordedTable, RecordingReport, RecordingState } from "./api";
import { HIDDEN_TEXT } from "./presenting";
import { oneLine } from "./sessionRows";

/**
 * The Recording tab's words and how its rows are laid out. Kept apart from
 * the view so they are tested without a DOM.
 */

export const KIND_MARK: Record<RecordedChange["kind"], string> = {
  added: "+",
  changed: "~",
  removed: "−",
  came_and_went: "±",
};

export const KIND_NAME: Record<RecordedChange["kind"], string> = {
  added: "Added",
  changed: "Changed",
  removed: "Removed",
  came_and_went: "Added, then removed",
};

const plural = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

/** "0:07", "9:59", "10:00". */
export function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function tableName(t: Pick<RecordedTable, "schema" | "name">): string {
  return t.schema === "public" || t.schema === "main" ? t.name : `${t.schema}.${t.name}`;
}

/** What the recording is doing, once it isn't recording any more. */
export function stateText(s: RecordingState): string {
  if (s.phase === "reading") return "Reading the tables…";
  if (s.phase === "checking") return "Checking for rows it missed…";
  if (s.ended?.kind === "lost") return `Connection lost after ${clock(s.elapsed_ms)}`;
  if (s.ended?.kind === "time_limit") return `Stopped at ${clock(s.limit_ms)}, the longest it records`;
  return `Stopped after ${clock(s.elapsed_ms)}`;
}

/** "15 rows in 6 tables", every written row counted, listed or not. */
export function totalText(report: RecordingReport): string {
  const rows = new Array<number>(report.tables.length).fill(0);
  for (const m of report.moments) for (const c of m.changes) rows[c.table]++;
  report.tables.forEach((t, i) => (rows[i] += t.more));
  const total = rows.reduce((a, b) => a + b, 0);
  const more = report.tables.some((t) => t.more_removed) ? "Over " : "";
  return total ? `${more}${plural(total, "row")} in ${plural(rows.filter(Boolean).length, "table")}` : "";
}

/** What the list can't show, a line each. `lost`: the read at Stop never came. */
export function tableNotes(t: RecordedTable, lost: boolean): string[] {
  const name = tableName(t);
  const out: string[] = [];
  switch (t.state.kind) {
    case "created":
      out.push(`${name} was created while recording.`);
      break;
    case "dropped":
      out.push(`${name} was dropped. The rows it held aren't listed.`);
      break;
    case "emptied":
      out.push(`${name} was emptied or rebuilt. The rows it held before can't be listed.`);
      break;
    case "rebuilt":
      out.push(`${name} was rebuilt, so its old and new rows can't be compared.`);
      break;
    case "at_stop":
      out.push(
        lost
          ? `${name} is too big or was locked, and the connection went before it was read.`
          : `${name} is too big or locked to read while recording. What was written to it comes when you stop.`,
      );
      break;
    case "unread":
      out.push(`${name} couldn't be read: ${t.state.message}`);
      break;
  }
  if (t.more) out.push(`${plural(t.more, "more row")} in ${name} ${t.more === 1 ? "isn't" : "aren't"} listed.`);
  if (t.more_removed) out.push(`More rows were removed from ${name} than could be checked.`);
  if (t.unseen) out.push(`Up to ${plural(t.unseen, "row")} may have been added to ${name} and removed again unseen.`);
  if (t.row_security) out.push(`Your login can't see every row in ${name}, because of row security.`);
  return out;
}

export interface Value {
  column: string;
  /** `null` is NULL. */
  value: string | null;
  /** What a changed column held; absent when it didn't change. */
  was?: string | null;
}

export interface RowText {
  /** Its key's values, or none for a table without one. */
  key: Value[];
  /** Every column, the changed ones first. */
  values: Value[];
}

/**
 * A change's columns by name, those in `hidden` as dots (while Presenting).
 * Hidden by name in every table, as in a query tab: a partition is listed as
 * a table of its own, and its marks are on the parent.
 */
export function rowText(t: RecordedTable, c: RecordedChange, hidden: ReadonlySet<string> | null): RowText {
  const shown = (column: string, v: string | null) => (hidden?.has(column) ? HIDDEN_TEXT : v);
  const was = new Map(c.was.map((w) => [w.column, w.value]));
  const values = t.columns.map(({ name }, i): Value => {
    const value = shown(name, c.row[i] ?? null);
    return was.has(i) ? { column: name, value, was: shown(name, was.get(i) ?? null) } : { column: name, value };
  });
  const changed = values.filter((v) => v.was !== undefined);
  return {
    key: t.key.map((i) => values[i]),
    values: [...changed, ...values.filter((v) => v.was === undefined)],
  };
}

/** Values one line of the list holds; the inspector has them all. */
const LINE_VALUES = 8;

/** The list's line for a change: what changed, or the row's values that aren't NULL. */
export function lineValues(c: RecordedChange, row: RowText): { values: Value[]; more: number } {
  const all =
    c.kind === "changed"
      ? row.values.filter((v) => v.was !== undefined)
      : row.values.filter((v) => v.value !== null && !row.key.includes(v));
  return { values: all.slice(0, LINE_VALUES), more: Math.max(0, all.length - LINE_VALUES) };
}

export const valueText = (v: string | null) => (v === null ? "NULL" : v === "" ? "''" : oneLine(v));

/** One listed change, with a name that stays its own as the report grows. */
export interface Listed {
  id: string;
  table: RecordedTable;
  change: RecordedChange;
}

export interface ListedMoment {
  at_ms: number;
  changes: Listed[];
}

const sameRow = (a: RecordedChange, b: RecordedChange) =>
  a.kind === b.kind &&
  a.row.length === b.row.length &&
  a.row.every((v, i) => v === b.row[i]) &&
  a.was.length === b.was.length &&
  a.was.every((w, i) => w.column === b.was[i].column && w.value === b.was[i].value);

/**
 * The report's moments with an id per change: its table and key, so a pick
 * stays on its row while others arrive. A row without a key goes by all its
 * values. The same row twice (removed, then added again) counts up. What is
 * as it was in `before` stays the same object, so its line isn't drawn again.
 */
export function listed(report: RecordingReport, before: ListedMoment[] = []): ListedMoment[] {
  const had = new Map(before.flatMap((m) => m.changes.map((c) => [c.id, c])));
  const tables = new Map([...had.values()].map((c) => [JSON.stringify(columnsOf(c.table)), c.table]));
  const kept = report.tables.map((t) => tables.get(JSON.stringify(columnsOf(t))) ?? t);
  const seen = new Map<string, number>();
  return report.moments.map((m) => ({
    at_ms: m.at_ms,
    changes: m.changes.map((change) => {
      const table = kept[change.table];
      const by = table.key.length ? table.key.map((i) => change.row[i]) : change.row;
      const name = JSON.stringify([table.schema, table.name, by]);
      const n = seen.get(name) ?? 0;
      seen.set(name, n + 1);
      const id = `${name}${n}`;
      const old = had.get(id);
      return old && old.table === table && sameRow(old.change, change) ? old : { id, table, change };
    }),
  }));
}

/** What a line needs of its table; its counts change without the line's. */
const columnsOf = (t: RecordedTable) => [t.schema, t.name, t.key, t.columns];

export const countChanges = (moments: ListedMoment[]) => moments.reduce((sum, m) => sum + m.changes.length, 0);

/** The changes from the `first`th on. */
export function changesFrom(moments: ListedMoment[], first: number): ListedMoment[] {
  let skip = first;
  const out: ListedMoment[] = [];
  for (const m of moments) {
    if (skip >= m.changes.length) skip -= m.changes.length;
    else {
      out.push(skip ? { ...m, changes: m.changes.slice(skip) } : m);
      skip = 0;
    }
  }
  return out;
}
