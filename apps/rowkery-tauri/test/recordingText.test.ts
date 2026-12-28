import { describe, expect, it } from "vitest";
import type { RecordedChange, RecordedTable, RecordingReport } from "../src/api";
import { HIDDEN_TEXT } from "../src/presenting";
import { changesFrom, clock, countChanges, lineValues, listed, rowText, stateText, tableNotes, totalText } from "../src/recordingText";

const table = (over: Partial<RecordedTable> = {}): RecordedTable => ({
  schema: "public",
  name: "orders",
  columns: ["id", "status", "email", "note"].map((name) => ({ name, type_name: "text" })),
  key: [0],
  state: { kind: "compared" },
  more: 0,
  more_removed: false,
  unseen: 0,
  row_security: false,
  ...over,
});
const change = (over: Partial<RecordedChange> = {}): RecordedChange => ({
  table: 0,
  kind: "added",
  row: ["1", "paid", "a@b.c", null],
  was: [],
  ...over,
});
const report = (moments: RecordedChange[][], tables = [table()]): RecordingReport => ({
  tables,
  full: false,
  moments: moments.map((changes, i) => ({ at_ms: i * 1000, changes })),
});

describe("a recorded row", () => {
  it("shows what changed first, and only that on its line", () => {
    const c = change({ kind: "changed", was: [{ column: 1, value: "pending" }] });
    const row = rowText(table(), c, null);
    expect(row.values.map((v) => v.column)).toEqual(["status", "id", "email", "note"]);
    expect(lineValues(c, row)).toEqual({ values: [{ column: "status", value: "paid", was: "pending" }], more: 0 });
  });

  it("leaves its key and its NULLs out of the line", () => {
    const row = rowText(table(), change(), null);
    expect(row.key.map((k) => k.value)).toEqual(["1"]);
    expect(lineValues(change(), row).values.map((v) => v.column)).toEqual(["status", "email"]);
  });

  it("counts the columns that don't fit", () => {
    const columns = Array.from({ length: 12 }, (_, i) => ({ name: `c${i}`, type_name: "int4" }));
    const c = change({ row: columns.map((_, i) => String(i)) });
    const line = lineValues(c, rowText(table({ columns }), c, null));
    expect([line.values.length, line.more]).toEqual([8, 3]);
  });

  it("hides sensitive columns while presenting, old values and keys too", () => {
    const c = change({ kind: "changed", was: [{ column: 2, value: "old@b.c" }] });
    const row = rowText(table(), c, new Set(["email", "id"]));
    expect(row.values[0]).toEqual({ column: "email", value: HIDDEN_TEXT, was: HIDDEN_TEXT });
    expect(row.key[0].value).toBe(HIDDEN_TEXT);
    expect(JSON.stringify(row)).not.toContain("@b.c");
    expect(row.values.find((v) => v.column === "status")?.value).toBe("paid");
  });
});

describe("the list", () => {
  it("keeps a row's id as others arrive", () => {
    const before = listed(report([[change({ row: ["2", "a", null, null] })]]));
    const after = listed(report([[change()], [change({ row: ["2", "b", null, null] })]]));
    expect(after[1].changes[0].id).toBe(before[0].changes[0].id);
  });

  it("tells apart the same row listed twice", () => {
    const [m] = listed(report([[change({ kind: "removed" }), change()]]));
    expect(m.changes[0].id).not.toBe(m.changes[1].id);
  });

  it("keeps what didn't change as it was, and only that", () => {
    const row = (id: string, status: string) => change({ row: [id, status, null, null] });
    const before = listed(report([[row("1", "a"), row("2", "a")]]));
    const after = listed(report([[row("1", "a"), row("2", "b")]], [table({ more: 5 })]), before);
    expect(after[0].changes[0]).toBe(before[0].changes[0]);
    expect(after[0].changes[1].change.row[1]).toBe("b");
  });

  it("draws from any row on", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => change({ row: [`${n}-${i}`, null, null, null] }));
    const all = listed(report([many(3), many(5), many(2)]));
    const moments = changesFrom(all, countChanges(all) - 4);
    expect(moments.map((m) => m.changes.length)).toEqual([2, 2]);
    expect(moments[0].changes[0].change.row[0]).toBe("5-3");
  });
});

describe("the words", () => {
  it("counts rows that aren't listed", () => {
    const tables = [table({ more: 1200 }), table({ name: "jobs", state: { kind: "at_stop" } })];
    expect(totalText(report([[change()]], tables))).toBe("1,201 rows in 1 table");
    expect(totalText(report([]))).toBe("");
  });

  it("says how it ended", () => {
    const base = { id: 1, phase: "done" as const, elapsed_ms: 42_000, limit_ms: 600_000, revision: 1, report: null };
    expect(stateText({ ...base, ended: { kind: "stopped" } })).toBe("Stopped after 0:42");
    expect(stateText({ ...base, ended: { kind: "time_limit" } })).toBe("Stopped at 10:00, the longest it records");
    expect(stateText({ ...base, ended: { kind: "lost", message: "x" } })).toBe("Connection lost after 0:42");
    expect(clock(599_999)).toBe("9:59");
  });

  it("says what it couldn't list", () => {
    expect(tableNotes(table(), false)).toEqual([]);
    expect(tableNotes(table({ state: { kind: "emptied" }, more: 1, unseen: 3 }), false)).toEqual([
      "orders was emptied or rebuilt. The rows it held before can't be listed.",
      "1 more row in orders isn't listed.",
      "Up to 3 rows may have been added to orders and removed again unseen.",
    ]);
    expect(tableNotes(table({ schema: "app", state: { kind: "at_stop" } }), true)[0]).toContain("app.orders is too big or was locked, and");
  });
});
