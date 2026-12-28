// Long IDs in the grid (`cellTone.ts`): which cells count as one, and which of their characters step back.
import { expect, test } from "vitest";
import { idParts, isIdText, sharedStart } from "../src/cellTone";
import { initialWidths } from "../src/gridLayout";
import { ResultRows } from "../src/resultStore";

const HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const width = (values: (string | null)[]) =>
  initialWidths([{ name: "v", type_name: "text" }], ResultRows.fromValues(values.map((v) => [v === null ? { Null: null } : { Text: v }])))[0]!;

test("an ID is one long word with a digit", () => {
  for (const id of ["018f3a52-7c1e-7b0a-9d53-0242ac120002", HASH, "pi_3QxT9LkZ2eZvKYlo", "ORD-2026-00041"]) expect(isIdText(id)).toBe(true);
  for (const other of ["", "queued", "resize_every_image", "two words 123456", "https://a.example/1234567", "someone12345@example.com", "a1".repeat(65)])
    expect(isIdText(other)).toBe(false);
});

test("a column of hashes is as wide as a hash; other long text stops at 360", () => {
  expect(width([HASH, null, HASH])).toBeGreaterThan(HASH.length * 7.6);
  expect(width([HASH, "a note that has nothing to do with hashes, and goes on for a while"])).toBe(360);
  expect(width([`https://a.example/${HASH}`])).toBe(360);
  expect(width(["a1".repeat(65)])).toBe(360);
});

test("the start all of them share", () => {
  expect(sharedStart(["ORD-2026-00041", "ORD-2026-00042"])).toBe(13);
  expect(sharedStart(["018f3a52", "018f9b11"])).toBe(4);
  expect(sharedStart(["018a", "019b"])).toBe(0);
  expect(sharedStart(["ORD-1", "ORD-1"])).toBe(0);
  expect(sharedStart(["ORD-1"])).toBe(0);
  expect(sharedStart([])).toBe(0);
});

test("what steps back: the shared start, or what a selected one has too", () => {
  const print = (parts: { text: string; dim: boolean }[]) => parts.map((p) => (p.dim ? `(${p.text})` : p.text)).join("");
  expect(print(idParts("ORD-41", 4))).toBe("(ORD-)41");
  expect(print(idParts("ORD-41", 0))).toBe("ORD-41");
  expect(print(idParts("ORD-4150", 4, "ORD-4250"))).toBe("(ORD-4)1(50)");
  expect(print(idParts("ORD-41", 0, "ORD"))).toBe("(ORD)-41");
});
