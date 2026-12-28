// What moved when the same SQL ran again (`rerun.ts`): rows matched by key,
// old values, and which rows at a cut end may be called new or gone.
import { expect, test } from "vitest";
import { ResultRows } from "../src/resultStore";
import { fitsBeside } from "../src/gridLayout";
import { nextMark, rerunMarks, rerunSummary, sqlCut, type Cut, type RerunMarks, type RunRows } from "../src/rerun";
import type { Value } from "../src/types";

const COLUMNS = [
  { name: "id", type_name: "int8" },
  { name: "status", type_name: "text" },
];
const WHOLE: Cut = { head: false, tail: false };
const TAIL: Cut = { head: false, tail: true };
const cell = (v: string | number | null): Value => (v === null ? { Null: null } : typeof v === "number" ? { Int: v } : { Text: v });
const run = (rows: (string | number | null)[][], cut = WHOLE, columns = COLUMNS): RunRows => ({
  rows: ResultRows.fromValues(rows.map((r) => r.map(cell))),
  columns,
  cut,
});
const marks = (before: RunRows, after: RunRows, key = ["id"]) => rerunMarks(before, after, key, Infinity) as RerunMarks | null;
const NONE = [false, false];
const ids = (from: number, to: number) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => [from + (to > from ? i : -i), "ok"]);

test("changed cells keep the old text, NULL apart from an empty text", () => {
  const m = marks(run([[1, "queued"], [2, null], [3, ""], [4, "same"]]), run([[4, "same"], [3, null], [2, ""], [1, "done"]]))!;
  expect([...m.changed].map(([r, cells]) => [r, ...cells])).toEqual([[1, [1, ""]], [2, [1, null]], [3, [1, "queued"]]]);
  expect(rerunSummary(m, NONE)).toBe("3 changed");
});

test("whole results: every row that came or went counts, wherever it was", () => {
  const m = marks(run([[1, "a"], [2, "a"], [3, "a"]]), run([[2, "a"], [4, "a"]]))!;
  expect([...m.added]).toEqual([1]);
  expect(rerunSummary(m, NONE)).toBe("1 new · 2 gone");
  expect(rerunSummary(marks(run([]), run([[1, "a"]]))!, NONE)).toBe("1 new");
  expect(rerunSummary(marks(run([[1, "a"]]), run([[1, "a"]]))!, NONE)).toBe("No changes");
});

test("newest first with a LIMIT: new rows on top are new, the ones they push off the end aren't gone", () => {
  const m = marks(run(ids(10, 5), TAIL), run(ids(12, 7), TAIL))!;
  expect([...m.added]).toEqual([0, 1]);
  expect(m.gone).toBe(0);
  expect(rerunSummary(m, NONE)).toBe("2 new");
});

test("a deleted row pulls one in at the end: it is gone, the one pulled in isn't new", () => {
  const m = marks(run(ids(1, 5), TAIL), run([[1, "ok"], [3, "ok"], [4, "ok"], [5, "ok"], [6, "ok"]], TAIL))!;
  expect(m.added.size).toBe(0);
  expect(rerunSummary(m, NONE)).toBe("1 gone");
});

test("the last row of a page goes: nothing is claimed, not even No changes", () => {
  const m = marks(run(ids(1, 3), TAIL), run([[1, "ok"], [2, "ok"], [4, "ok"]], TAIL))!;
  expect([m.added.size, m.gone, m.unsure]).toEqual([0, 0, true]);
  expect(rerunSummary(m, NONE)).toBe("");
});

test("an OFFSET cuts the top too", () => {
  const both: Cut = { head: true, tail: true };
  const m = marks(run([[5, "ok"], [6, "ok"], [8, "ok"]], both), run([[4, "ok"], [5, "ok"], [7, "ok"], [8, "ok"]], both))!;
  expect([...m.added]).toEqual([2]);
  expect(m.gone).toBe(1);
});

test("a cut result that shares no row with the last one is all new", () => {
  const m = marks(run(ids(5, 1), TAIL), run(ids(15, 11), TAIL))!;
  expect(m.added.size).toBe(5);
  expect(m.gone).toBe(0);
});

test("nothing is marked without a key to match on", () => {
  const a = run([[1, "a"], [2, "a"]]);
  expect(marks(a, a, [])).toBe(null);
  expect(marks(a, a, ["uid"])).toBe(null);
  expect(marks(run([[1, "a"], [1, "b"]]), a)).toBe(null);
  expect(marks(a, run([[1, "a"], [1, "b"]]))).toBe(null);
  expect(marks(a, run([[1, "a"]], WHOLE, [COLUMNS[0], { name: "state", type_name: "text" }]))).toBe(null);
  expect(marks(run([[1, "a"]], WHOLE, [COLUMNS[0], COLUMNS[0]]), run([[1, "a"]], WHOLE, [COLUMNS[0], COLUMNS[0]]))).toBe(null);
});

test("a key of two columns", () => {
  const both = ["id", "status"];
  const m = marks(run([[1, "a"], [1, "b"]]), run([[1, "b"], [1, "c"]]), both)!;
  expect([...m.added]).toEqual([1]);
  expect(m.gone).toBe(1);
});

test("bytes of one length but another start have changed", () => {
  const cols = [COLUMNS[0], { name: "blob", type_name: "bytea" }];
  const blob = (b: number): RunRows => ({ rows: ResultRows.fromValues([[{ Int: 1 }, { Bytes: [b, 2] } as Value]]), columns: cols, cut: WHOLE });
  expect(marks(blob(1), blob(9))!.changed.size).toBe(1);
  expect(rerunSummary(marks(blob(1), blob(1))!, NONE)).toBe("No changes");
  // Cut to its first bytes on the way here: the rest may differ.
  const long = (b: number): RunRows => ({ ...blob(b), rows: ResultRows.fromValues([[{ Int: 1 }, { Bytes: [b, 2], byteLength: 40 } as Value]]) });
  expect(rerunSummary(marks(long(1), long(1))!, NONE)).toBe("");
});

test("a binary key is matched by its bytes, not its length", () => {
  const cols = [{ name: "id", type_name: "binary" }, COLUMNS[1]];
  const keyed = (ids: number[], byteLength = 2): RunRows => ({
    rows: ResultRows.fromValues(ids.map((b) => [{ Bytes: [b, 2], byteLength } as Value, { Text: "a" }])),
    columns: cols,
    cut: WHOLE,
  });
  expect(rerunSummary(marks(keyed([1, 2]), keyed([2, 3]))!, NONE)).toBe("1 new · 1 gone");
  expect(marks(keyed([1], 40), keyed([1], 40))).toBe(null);
});

test("rows with pages added below still start with the ones marked", () => {
  const [a, b, c] = [1, 2, 3].map((id) => run([[id, "a"]]).rows);
  const all = ResultRows.concat(ResultRows.concat(a!, b!), c!);
  expect(all.startsWith(a!)).toBe(true);
  expect(all.startsWith(b!)).toBe(false);
});

test("where a query's own LIMIT cuts it", () => {
  expect(sqlCut("SELECT * FROM jobs", 40)).toEqual(WHOLE);
  expect(sqlCut("SELECT * FROM jobs LIMIT 100;", 40)).toEqual(WHOLE);
  expect(sqlCut("SELECT * FROM jobs LIMIT 40", 40)).toEqual(TAIL);
  expect(sqlCut("SELECT * FROM jobs LIMIT $1", 40)).toEqual(TAIL);
  expect(sqlCut("SELECT * FROM jobs FETCH FIRST 5 ROWS ONLY", 5)).toEqual(TAIL);
  expect(sqlCut("SELECT * FROM jobs LIMIT 10 OFFSET 20", 10)).toEqual({ head: true, tail: true });
  expect(sqlCut("SELECT * FROM jobs LIMIT 20, 10", 10)).toEqual({ head: true, tail: true });
});

test("a hidden column's change isn't counted, nor denied", () => {
  const m = marks(run([[1, "a"]]), run([[1, "b"]]))!;
  expect(rerunSummary(m, [false, true])).toBe("");
  expect(nextMark(m, m.rows, [false, true], null)).toBe(null);
});

test("stepping goes round the marks in the order shown", () => {
  const m = marks(run([[1, "a"], [2, "a"], [3, "a"]]), run([[1, "b"], [2, "a"], [3, "b"], [4, "a"]]))!;
  const walk = (rows: ResultRows) => {
    const out: string[] = [];
    let at = nextMark(m, rows, NONE, null);
    for (let i = 0; i < 4; i++) {
      out.push(`${at!.row}:${at!.col}`);
      at = nextMark(m, rows, NONE, at);
    }
    return out;
  };
  expect(walk(m.rows)).toEqual(["0:1", "2:1", "3:0", "0:1"]);
  // Sorted here, bottom up.
  expect(walk(ResultRows.ordered(m.rows, [3, 2, 1, 0]))).toEqual(["0:0", "1:1", "3:1", "0:0"]);
});

test("a big pair is worked out in slices, to the same answer", async () => {
  const big = (s: string) => run(Array.from({ length: 30_000 }, (_, i) => [i, i % 1000 ? "ok" : s]));
  const found = rerunMarks(big("a"), big("b"), ["id"], 1);
  expect(found).toBeInstanceOf(Promise);
  expect((await found)!.changed.size).toBe(30);
});

test("the old value shows beside the new one where there's room for it, or for its start", () => {
  expect(fitsBeside("done", "queued", 110, false)).toBe(true);
  expect(fitsBeside("done", "queued", 95, false)).toBe(false);
  expect(fitsBeside("done", "queued", 95, true)).toBe(true);
  expect(fitsBeside("done", "queued", 80, true)).toBe(false);
  expect(fitsBeside("x".repeat(200), "y", 5000, true)).toBe(false);
});
