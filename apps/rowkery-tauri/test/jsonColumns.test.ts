// A json column opened as columns (`jsonColumns.ts`): the keys, what each cell shows, and where columns sit.
import { describe, expect, test } from "vitest";
import {
  cellAfter,
  cellId,
  isInside,
  JSON_KEYS_MAX,
  jsonMembers,
  jsonValue,
  keyText,
  openableColumns,
  OpenedRows,
  scanFor,
  viewCells,
  type JsonGroup,
} from "../src/jsonColumns";
import { ResultRows } from "../src/resultStore";
import type { Value } from "../src/types";

const COLUMNS = [
  { name: "id", type_name: "int8" },
  { name: "meta", type_name: "jsonb" },
  { name: "at", type_name: "text" },
];
const rowsOf = (docs: (string | null)[]) =>
  ResultRows.fromValues(docs.map((d, i): Value[] => [{ Int: i }, d === null ? { Null: null } : { Text: d }, { Text: "t" }]));
const scan = (rows: ResultRows, id: string, before: JsonGroup | null = null, done = true) => {
  const s = scanFor(id, rows);
  return s.group(id, before, s.read(rows, Infinity) && done);
};
const open = (rows: ResultRows, ...groups: JsonGroup[]) => {
  const view = viewCells(COLUMNS, openableColumns(COLUMNS, rows), new Map(groups.map((g) => [g.id, g])));
  return { ...view, rows: new OpenedRows(rows, view.cells) };
};
const shown = (v: ReturnType<typeof open>, r: number) =>
  v.cells.map((_, c) => (v.rows.isMissing(r, c) ? "-" : v.rows.isNull(r, c) ? "NULL" : v.rows.text(r, c)));

describe("members", () => {
  test("each member keeps its own text", () => {
    const m = jsonMembers(' { "a" : 1.10, "b":"x, \\"y\\" }", "c": [1, {"d": "]"}], "big": 12345678901234567890 ,"e":{}} ')!;
    expect([...m]).toEqual([["a", "1.10"], ["b", '"x, \\"y\\" }"'], ["c", '[1, {"d": "]"}]'], ["big", "12345678901234567890"], ["e", "{}"]]);
  });

  test("agrees with JSON.parse on awkward documents", () => {
    for (const doc of ['{}', '{"a\\"b":"\\\\"}', '{"a":"\\\\\\""," ":null}', '{"é😀":"\\u00e9","n":-1e5,"t":true}', '{"a":{"b":{"c":[[],{}]}}}', '{"a":1,"a":2}'])
      expect(Object.fromEntries([...jsonMembers(doc)!].map(([k, v]) => [k, JSON.parse(v)]))).toEqual(JSON.parse(doc));
  });

  test("what isn't an object, or isn't json, has none", () => {
    for (const text of ["[1]", "3", "null", "", "{", '{"a"', '{"a":', '{"a":1', '{"a":"x}', '{"a":}', "{a:1}", '{"a":1 "b":2}', '{"a":[1}'])
      expect(jsonMembers(text)).toBe(null);
  });

  test("numbers keep every digit", () => {
    expect(jsonValue("42")).toEqual({ Int: 42 });
    expect(jsonValue("1.5")).toEqual({ Float: 1.5 });
    expect(jsonValue("1.10")).toEqual({ Text: "1.10" });
    expect(jsonValue("12345678901234567890")).toEqual({ BigInt: "12345678901234567890" });
    expect(jsonValue("9007199254740993")).toEqual({ BigInt: "9007199254740993" });
  });
});

describe("opened", () => {
  const rows = rowsOf(['{"app":"4.1","n":2,"device":{"os":"ios"}}', '{"app":null,"note":"hi"}', null, "[1,2]"]);

  test("keys take the column's place, in the order they were first seen; the last column has what isn't an object", () => {
    const v = open(rows, scan(rows, "[1]"));
    expect(v.columns.map((c) => c.name)).toEqual(["id", "meta.app", "meta.n", "meta.device", "meta.note", "meta (other)", "at"]);
    expect(v.columns.map((c) => c.type_name)).toEqual(["int8", "text", "numeric", "jsonb", "text", "jsonb", "text"]);
    expect(shown(v, 0)).toEqual(["0", "4.1", "2", '{"os":"ios"}', "-", "-", "t"]);
    expect(shown(v, 1)).toEqual(["1", "NULL", "-", "-", "hi", "-", "t"]);
    expect(shown(v, 2)).toEqual(["2", "-", "-", "-", "-", "-", "t"]);
    expect(shown(v, 3)).toEqual(["3", "-", "-", "-", "-", "[1,2]", "t"]);
  });

  test("a key that holds objects opens in turn", () => {
    const outer = scan(rows, "[1]");
    expect(outer.keys.filter((k) => k.opens).map((k) => k.key)).toEqual(["device"]);
    const v = open(rows, outer, scan(rows, '[1,"device"]'));
    expect(v.columns.map((c) => c.name)).toContain("meta.device.os");
    expect(shown(v, 0)[3]).toBe("ios");
    expect(isInside('[1,"device"]', "[1]")).toBe(true);
    expect(isInside("[10]", "[1]")).toBe(false);
  });

  test("a key from later rows joins at the end; the ones that show stay put", () => {
    const more = rowsOf(['{"zip":1,"app":"5"}', '{"n":1}']);
    const names = (g: JsonGroup) => g.keys.map((k) => k.key);
    const before = scan(rowsOf(['{"app":"4","n":2,"old":{"a":1}}']), "[1]");
    // While rows still come in, a key they don't have yet keeps its place and its type.
    const during = scan(more, "[1]", before, false);
    expect(names(during)).toEqual(["app", "n", "old", "zip"]);
    expect(during.keys[2]).toEqual(before.keys[2]);
    expect(names(scan(more, "[1]", during))).toEqual(["app", "n", "zip"]);
  });

  test("an edit's own key counts, an empty object doesn't open", () => {
    const rows = rowsOf(['{"app":"4","none":{}}']);
    const s = scanFor("[1]", rows);
    const g = s.group("[1]", null, s.read(rows, Infinity));
    expect(g.keys.map((k) => k.opens)).toEqual([false, false]);
    s.add('{"app":"4","mine":1}');
    expect(s.group("[1]", g, true).keys.map((k) => k.key)).toEqual(["app", "none", "mine"]);
  });

  test("two columns of one name keep apart", () => {
    const twice = [COLUMNS[1]!, COLUMNS[1]!];
    const rows = ResultRows.fromValues([[{ Text: '{"n":1}' }, { Text: '{"n":2}' }]]);
    const { cells, columns } = viewCells(twice, [true, true], new Map(["[0]", "[1]"].map((id) => [id, scan(rows, id)])));
    expect(columns.map((c) => c.name)).toEqual(["meta.n", "meta.n"]);
    expect(new Set(cells.map(cellId)).size).toBe(2);
  });

  test("hundreds of keys: the most common show, the last column has the rest and says how many", () => {
    const many = rowsOf(Array.from({ length: 300 }, (_, i) => JSON.stringify({ [`k${i}`]: i, common: true, ...(i % 2 ? { half: 1 } : {}) })));
    const g = scan(many, "[1]");
    expect(g.keys).toHaveLength(JSON_KEYS_MAX);
    expect(g.keys.map((k) => k.key)).toEqual(expect.arrayContaining(["common", "half"]));
    expect(g.left).toBe(302 - JSON_KEYS_MAX);
    const v = open(many, g);
    expect(v.cells.find((c) => c.rest)!.label).toBe(`+${302 - JSON_KEYS_MAX} keys`);
    expect(shown(v, 299)[v.cells.findIndex((c) => c.rest)]).toBe('{"k299": 299}');
  });

  test("a value outside the rows reads the same way", () => {
    const { cells } = open(rows, scan(rows, "[1]"));
    expect(cells.slice(1, 6).map((c) => keyText('{"app":"9","x":1}', c))).toEqual(['"9"', undefined, undefined, undefined, '{"x": 1}']);
    expect(cells.slice(1, 6).map((c) => keyText(null, c))).toEqual(Array(5).fill(undefined));
  });

  test("the ring's column after opening and closing", () => {
    const shut = open(rows).cells;
    const { cells } = open(rows, scan(rows, "[1]"));
    expect([0, 1, 2].map((c) => cellAfter(shut, c, cells))).toEqual([0, 1, 6]);
    expect([0, 1, 4, 5, 6].map((c) => cellAfter(cells, c, shut))).toEqual([0, 1, 1, 1, 2]);
  });

  test("only a json column that holds objects opens", () => {
    expect(openableColumns(COLUMNS, rows)).toEqual([false, true, false]);
    expect(openableColumns(COLUMNS, rowsOf(["[1]", "3", null]))).toEqual([false, false, false]);
  });
});
