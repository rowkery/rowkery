import { describe, expect, it } from "vitest";
import type { IdHit } from "../src/api";
import { idAnswer, idIn, isShortNumber, nearTables } from "../src/findId";
import { buildSchemaTree, findTable } from "../src/schemaTree";
import type { ForeignKeyNode, TableNode, Value } from "../src/types";

const fk = (column: string, ref_table: string): ForeignKeyNode => ({
  name: `${column}_fk`,
  columns: [column],
  ref_schema: "public",
  ref_table,
  ref_columns: ["id"],
  on_delete: "NO ACTION",
});
const table = (name: string, foreign_keys: ForeignKeyNode[] = [], extra: Partial<TableNode> = {}): TableNode => ({
  name,
  columns: [],
  primary_key: ["id"],
  foreign_keys,
  ...extra,
});
const tree = buildSchemaTree({
  databases: [
    {
      name: "shop",
      schemas: [
        {
          name: "public",
          tables: [
            table("customers"),
            table("orders", [fk("customer_id", "customers")]),
            table("payments", [fk("order_id", "orders")]),
            table("profiles", [fk("id", "customers")]),
            table("products"),
            table("orders_2026", [], { partition_of: "orders" }),
          ],
        },
      ],
    },
  ],
});
const open = (name: string) => findTable(tree, `shop.public.${name}`)!;
const hit = (name: string, column: string, row: Record<string, Value>): IdHit => ({
  schema: "public",
  table: name,
  column,
  columns: Object.keys(row).map((n) => ({ name: n, type_name: n === "id" ? "int8" : "text" })),
  row: Object.values(row),
});
const answer = (hits: IdHit[], openTable?: string, marks: string[] | null = null) =>
  idAnswer("5716", { hits, checked: 200, unread: 0 }, tree, openTable ? open(openTable) : undefined, marks);

describe("idIn", () => {
  it.each([
    ["7c9e6679-7425-40de-944b-e07fc1f90ae7", "7c9e6679-7425-40de-944b-e07fc1f90ae7"],
    ["  'ord_8fK2x9',\n", "ord_8fK2x9"],
    ["#5716", "5716"],
    ["5716", "5716"],
    ["aisha@example.com", "aisha@example.com"],
    ["xKdLqPzRtA", "xKdLqPzRtA"],
    ["INV/2026/0042", "INV/2026/0042"],
    ["dGVzdDEyMw==", "dGVzdDEyMw=="],
  ])("reads %j as an ID", (raw, id) => expect(idIn(raw)).toBe(id));

  it.each(["", "orders", "failed_jobs", "new tab", "wallet tx 12", "v2", "Settings", "SELECT 1", "x'1'='1"])(
    "leaves %j alone",
    (raw) => expect(idIn(raw)).toBeNull(),
  );

  it.each([
    "redis://:s3cr3tPw@cache.internal:6379/0",
    "postgresql+asyncpg://u:pw1@h/db",
    "app:s3cr3tPw@h:27017/db",
    "password=s3cr3t",
    "~/data/file1.csv",
    "../file1.csv",
    "/tmp/file1.csv",
    "ghp_1234567890abcdefABCDEF",
    "sk_live_4eC39HqLyjWDarjtT1",
    "AKIAIOSFODNN7EXAMPLE",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
  ])("never sends %j to the database", (raw) => expect(idIn(raw)).toBeNull());
});

it("looks a short number up near the open table, a snowflake everywhere", () => {
  expect(isShortNumber("5716")).toBe(true);
  expect(isShortNumber("1234567890123456789")).toBe(false);
  expect(isShortNumber("ord_8fK2x9")).toBe(false);
});

it("near: the open table, then the tables linked to it either way", () => {
  const names = (t: string) => nearTables(tree, open(t)).map(([, name]) => name);
  expect(names("orders")).toEqual(["orders", "customers", "payments"]);
  expect(names("orders_2026")).toEqual(["orders", "customers", "payments"]);
  expect(names("products")).toEqual(["products"]);
});

describe("idAnswer", () => {
  it("leads with the row the ID is the key of, and names it", () => {
    const { items, note } = answer([
      hit("profiles", "id", { id: { Int: 5716 }, name: { Text: "Priya" } }),
      hit("customers", "id", { id: { Int: 5716 }, name: { Text: "Priya Kumar" } }),
    ]);
    expect(note).toBeNull();
    expect(items.map((i) => [i.label, i.detail])).toEqual([
      ["customers 5716", "Priya Kumar"],
      ["profiles 5716", "Priya"],
    ]);
  });

  it("shows a row that couldn't be read by the ID alone", () => {
    const { items } = answer([hit("customers", "id", {})]);
    expect(items.map((i) => [i.label, i.detail])).toEqual([["customers 5716", undefined]]);
    expect(items[0].target).toMatchObject({ column: "id", value: { Text: "5716" } });
  });

  it("puts the open table's row first", () => {
    const hits = [hit("customers", "id", { id: { Int: 5716 } }), hit("payments", "id", { id: { Int: 5716 } })];
    expect(answer(hits, "payments").items[0].label).toBe("payments 5716");
  });

  it("shows the row's own key when another column matched, and which column", () => {
    const [row] = answer([hit("orders", "ref", { id: { Int: 7 }, ref: { Text: "ord_8fK2x9" } })]).items;
    expect([row.label, row.meta]).toEqual(["orders 7", "ref"]);
    expect(row.target).toMatchObject({ kind: "row", column: "ref", value: { Text: "ord_8fK2x9" } });
  });

  it("keeps sensitive columns out while Presenting", () => {
    const row = hit("customers", "id", { id: { Int: 5716 }, full_name: { Text: "Priya Kumar" }, code: { Text: "K7" } });
    const shown = answer([row], undefined, ["public.customers.full_name", "public.customers.id"]).items[0];
    expect([shown.label, shown.detail]).toEqual(["customers", "K7"]);
  });

  it("says what was checked when there's nothing", () => {
    expect(answer([]).note).toBe("No row with this ID · 200 tables checked");
    expect(answer([], "orders").note).toBe("No row with this ID in orders or the tables linked to it · 200 tables checked");
    const none = { hits: [], checked: 1, unread: 1 };
    expect(idAnswer("ord_8fK2x9", none, tree, undefined, null).note).toBe(
      "No row with this ID · 1 table checked · 1 table couldn't be read",
    );
    expect(idAnswer("ord_8fK2x9", { ...none, checked: 0, unread: 0 }, tree, undefined, null).note).toBe(
      "No unique column here could hold this ID",
    );
  });

  it("says where a row is when its table isn't in the schema yet", () => {
    expect(answer([hit("late", "id", { id: { Int: 1 } })]).note).toContain("public.late");
  });
});
