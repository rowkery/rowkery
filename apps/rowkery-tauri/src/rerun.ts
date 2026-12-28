import type { ResultRows } from "./resultStore";
import type { Column } from "./types";

/**
 * What moved when the same SQL ran again (2026-12-28): the last result's
 * rows are matched to the new ones by the table's primary key, and the grid
 * marks the cells that changed and the rows that weren't there. Nothing here
 * asks the database anything.
 */
export interface RerunMarks {
  /** The rows these marks index into. Pages appended to them keep their indices. */
  rows: ResultRows;
  /** Rows that weren't in the last result. */
  added: ReadonlySet<number>;
  /** Changed cells by row, then column: the old text, null for NULL. */
  changed: ReadonlyMap<number, ReadonlyMap<number, string | null>>;
  /** Rows of the last result that aren't in this one. */
  gone: number;
  /** Rows at a cut end came or went, and nobody can say why: "No changes" would be a guess. */
  unsure: boolean;
}

/** Which ends of a result the table goes on past (its page, a LIMIT, an OFFSET). */
export interface Cut {
  head: boolean;
  tail: boolean;
}

/** A finished result a later one is compared with. */
export interface RunRows {
  rows: ResultRows;
  columns: readonly Column[];
  cut: Cut;
}

/** Two results holding more cells than this between them aren't compared: the last one's memory goes at once, as before. */
export const RERUN_MAX_CELLS = 1_000_000;
/** Up to this many are compared before the new rows paint, more in slices after. */
const SYNC_CELLS = 100_000;
/** One slice: well inside a frame (as Find's). */
const SLICE_MS = 8;
const SLICE_ROWS = 64;

/** The ends a query's own LIMIT / OFFSET / FETCH cuts its result at. */
export function sqlCut(sql: string, rowCount: number): Cut {
  if (/\boffset\b|\blimit\s+\d+\s*,/i.test(sql)) return { head: true, tail: true };
  const last = /\blimit\s+(\d+)\s*;?\s*$/i.exec(sql);
  return { head: false, tail: last ? rowCount >= Number(last[1]) : /\b(limit|fetch)\b/i.test(sql) };
}

function* compare(before: RunRows, after: RunRows, key: readonly string[]): Generator<void, RerunMarks | null> {
  const names = after.columns.map((c) => c.name);
  const same =
    before.columns.length === names.length &&
    after.columns.every((c, i) => c.name === before.columns[i]!.name && c.type_name === before.columns[i]!.type_name);
  // Two columns of one name: which is the key can't be told.
  const keyCols = key.map((k) => (names.indexOf(k) === names.lastIndexOf(k) ? names.indexOf(k) : -1));
  if (!same || !key.length || keyCols.includes(-1)) return null;
  const old = before.rows;
  const now = after.rows;
  const keyOf = (rows: ResultRows, r: number) =>
    keyCols.length === 1 ? rows.text(r, keyCols[0]!) : JSON.stringify(keyCols.map((c) => rows.text(r, c)));

  const at = new Map<string, number>();
  for (let r = 0; r < old.length; r++) {
    if (r % SLICE_ROWS === 0) yield;
    at.set(keyOf(old, r), r);
  }
  // The key isn't one here (a UNION, an alias over it): nothing to match on.
  if (at.size !== old.length) return null;

  // Bytes cells print only their length: their first bytes are compared too.
  const bytes = after.columns.map((c) => /^(bytea|(tiny|medium|long)?blob|(var)?binary)/i.test(c.type_name));
  const changed = new Map<number, Map<number, string | null>>();
  const absent: number[] = [];
  const seen = new Set<string>();
  const kept = new Uint8Array(old.length);
  // The first and last rows that both results hold, in each one's order.
  let first = -1;
  let last = -1;
  let oldFirst = old.length;
  let oldLast = -1;
  for (let r = 0; r < now.length; r++) {
    if (r % SLICE_ROWS === 0) yield;
    const k = keyOf(now, r);
    if (seen.has(k)) return null;
    seen.add(k);
    const o = at.get(k);
    if (o === undefined) {
      absent.push(r);
      continue;
    }
    kept[o] = 1;
    if (first < 0) first = r;
    last = r;
    oldFirst = Math.min(oldFirst, o);
    oldLast = Math.max(oldLast, o);
    let cells: Map<number, string | null> | undefined;
    for (let c = 0; c < names.length; c++) {
      const wasNull = old.isNull(o, c);
      if (wasNull && now.isNull(r, c)) continue;
      const was = wasNull ? null : old.text(o, c);
      if (
        wasNull === now.isNull(r, c) &&
        was === now.text(r, c) &&
        (!bytes[c] || JSON.stringify(old.get(o, c)) === JSON.stringify(now.get(r, c)))
      )
        continue;
      if (!cells) changed.set(r, (cells = new Map()));
      cells.set(c, was);
    }
  }

  // At a cut end a row comes into the result, or drops out of it, because
  // others moved. It counts only with a row both results hold between it and
  // the cut. When they share no row at all, every row here is a new one.
  const none = first < 0;
  const inside = (r: number, cut: Cut, from: number, to: number) => (!cut.head || r > from) && (!cut.tail || r < to);
  const added = new Set(none ? absent : absent.filter((r) => inside(r, before.cut, first, last)));
  let gone = 0;
  let left = 0;
  for (let o = 0; o < old.length; o++) {
    if (kept[o]) continue;
    left++;
    if (none ? !after.cut.head && !after.cut.tail : inside(o, after.cut, oldFirst, oldLast)) gone++;
  }
  return { rows: now, added, changed, gone, unsure: added.size < absent.length || gone < left };
}

/** Whether `before` and `after` are small enough to compare. */
export const comparable = (before: RunRows, after: RunRows) =>
  (before.rows.length + after.rows.length) * after.columns.length <= RERUN_MAX_CELLS;

/**
 * What moved from `before` to `after`, or null when their rows can't be
 * matched. A small pair answers at once, so marks paint with the rows; a
 * bigger one as a promise, worked out in slices between frames.
 */
export function rerunMarks(before: RunRows, after: RunRows, key: readonly string[]): RerunMarks | null | Promise<RerunMarks | null> {
  const work = compare(before, after, key);
  if ((before.rows.length + after.rows.length) * after.columns.length <= SYNC_CELLS) {
    for (;;) {
      const step = work.next();
      if (step.done) return step.value;
    }
  }
  return new Promise((resolve) => {
    const slice = () => {
      const end = performance.now() + SLICE_MS;
      do {
        const step = work.next();
        if (step.done) return resolve(step.value);
      } while (performance.now() < end);
      setTimeout(slice, 0);
    };
    slice();
  });
}

/** An old value as marks print it. */
export function oldText(was: string | null): string {
  return was === null ? "NULL" : was === "" ? "empty" : was;
}

/** The changed cells of a row that may show: Presenting hides some columns' marks with their values. */
export function shownChanges(
  marks: RerunMarks,
  row: number,
  hidden: readonly boolean[],
): ReadonlyMap<number, string | null> | undefined {
  const cells = marks.changed.get(row);
  if (!cells || !hidden.includes(true)) return cells;
  const shown = new Map([...cells].filter(([c]) => !hidden[c]));
  return shown.size ? shown : undefined;
}

/** "3 changed · 1 new · 2 gone", in rows; "" when it can't say. */
export function rerunSummary(marks: RerunMarks, hidden: readonly boolean[]): string {
  let changed = 0;
  for (const r of marks.changed.keys()) if (shownChanges(marks, r, hidden)) changed++;
  const n = (count: number, word: string) => (count ? [`${count.toLocaleString()} ${word}`] : []);
  const parts = [...n(changed, "changed"), ...n(marks.added.size, "new"), ...n(marks.gone, "gone")];
  if (parts.length) return parts.join(" · ");
  // A hidden column changed: saying "No changes" would be wrong, saying what did would tell.
  return marks.unsure || marks.changed.size ? "" : "No changes";
}

/** The next mark after `from` in the rows as shown, wrapping round: a changed cell, or a new row's first. */
export function nextMark(
  marks: RerunMarks,
  shown: ResultRows,
  hidden: readonly boolean[],
  from: { row: number; col: number } | null,
): { row: number; col: number } | null {
  const n = shown.length;
  const start = from?.row ?? 0;
  for (let i = 0; i <= n; i++) {
    const row = (start + i) % n;
    const src = shown.sourceRow(row);
    // On the row it starts from, only what's right of the ring; at the end of the round, the rest.
    const after = from && i === 0 ? from.col : -1;
    if (marks.added.has(src)) {
      if (after < 0) return { row, col: 0 };
      continue;
    }
    const cols = [...(shownChanges(marks, src, hidden)?.keys() ?? [])];
    const col = cols.find((c) => c > after);
    if (col !== undefined) return { row, col };
  }
  return null;
}
