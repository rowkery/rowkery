import { ResultRows } from "./resultStore";
import type { Column, Value } from "./types";

/**
 * A json column opened as columns (2026-12-28): one per key of its documents,
 * a level at a time. Everything here reads the rows already loaded; the
 * database isn't asked. Numbers keep the digits they are stored with, so a
 * document is cut into its members' own text, never parsed whole.
 */

/** At most this many keys of one object show; the rest share a last column. */
export const JSON_KEYS_MAX = 24;
const JSON_TYPE = /^jsonb?$/i;
/** Members kept per opened column: well over what a window draws. */
const CACHE_ROWS = 4000;
/** Rows read to tell whether a json column holds objects. */
const PROBE_ROWS = 50;
/** An object with a key in it: what can open. */
const OBJECT = /^\s*\{\s*"/;

/** Where one opened object's keys are, and which show. */
export interface JsonGroup {
  id: string;
  /** `chars`: the longest of its first values, to size its column by (it may be in none of the first rows). */
  keys: { key: string; type: string; opens: boolean; chars: number }[];
  /** Keys found but not shown. */
  left: number;
  /** Some values aren't objects (an array, a number): the last column has them. */
  others: boolean;
}

/** What a shown column is: a result column as it came, or a key of one. */
export interface ViewCell {
  /** The result's column. */
  src: number;
  /** The keys down to it; empty for the column itself. */
  path: string[];
  /** The last column of an opened object: what the keys beside it (`shown`) leave out. */
  rest?: { shown: ReadonlySet<string>; left: number };
  /** Opens this column's own keys. */
  opens?: string;
  /** The opened objects whose first column this is, outermost first. */
  heads: { id: string; label: string }[];
  /** The opened object it belongs to. */
  within?: string;
  /** Its name in the header. */
  label: string;
  chars?: number;
}

export const isKeyCell = (c: ViewCell | undefined): boolean => !!c && (c.path.length > 0 || !!c.rest);

const groupId = (src: number, path: readonly string[]) => JSON.stringify([src, ...path]);
/** Names a shown column for good: two may share a name, and its place moves as keys join. */
export const cellId = (c: ViewCell) => groupId(c.src, c.path) + (c.rest ? " rest" : "");
/** Whether `id` is `of`, or an object inside it. */
export const isInside = (id: string, of: string) => id === of || id.startsWith(`${of.slice(0, -1)},`);

const QUOTE = 34;
const BACKSLASH = 92;
const isSpace = (c: number) => c === 32 || c === 10 || c === 13 || c === 9;

/** Past the string that opens at `i`, or -1. */
function stringEnd(text: string, i: number): number {
  for (let end = text.indexOf('"', i + 1); end >= 0; end = text.indexOf('"', end + 1)) {
    let slashes = 0;
    while (text.charCodeAt(end - 1 - slashes) === BACKSLASH) slashes++;
    if (slashes % 2 === 0) return end + 1;
  }
  return -1;
}

/** Past the value that starts at `i`, or -1. */
function valueEnd(text: string, i: number): number {
  const c = text.charCodeAt(i);
  if (c === QUOTE) return stringEnd(text, i);
  let depth = 0;
  for (; i < text.length; i++) {
    const at = text[i];
    if (at === '"') {
      i = stringEnd(text, i) - 1;
      if (i < 0) return -1;
    } else if (at === "{" || at === "[") depth++;
    else if (at === "}" || at === "]") {
      if (depth === 0) return i;
      if (--depth === 0) return i + 1;
    } else if (depth === 0 && (at === "," || isSpace(text.charCodeAt(i)))) return i;
  }
  return depth ? -1 : i;
}

/** An object's members as their own text, in order; null when `text` isn't an object. */
export function jsonMembers(text: string): Map<string, string> | null {
  let i = 0;
  const space = () => {
    while (isSpace(text.charCodeAt(i))) i++;
  };
  space();
  if (text[i] !== "{") return null;
  i++;
  const out = new Map<string, string>();
  for (space(); text[i] !== "}"; ) {
    const keyEnd = text.charCodeAt(i) === QUOTE ? stringEnd(text, i) : -1;
    if (keyEnd < 0) return null;
    const key = unquote(text.slice(i, keyEnd));
    i = keyEnd;
    space();
    if (text[i] !== ":") return null;
    i++;
    space();
    const end = valueEnd(text, i);
    if (end <= i) return null;
    out.set(key, text.slice(i, end));
    i = end;
    space();
    if (text[i] === ",") {
      i++;
      space();
    } else if (text[i] !== "}") return null;
  }
  return out;
}

function unquote(raw: string): string {
  if (!raw.includes("\\")) return raw.slice(1, -1);
  try {
    return JSON.parse(raw) as string;
  } catch {
    return raw;
  }
}

/** A member's text as a grid value, every digit kept. */
export function jsonValue(raw: string): Value {
  if (raw[0] === '"') return { Text: unquote(raw) };
  if (raw === "true" || raw === "false") return { Bool: raw === "true" };
  if (raw === "null") return { Null: null };
  if (raw[0] === "{" || raw[0] === "[") return { Text: raw };
  const n = Number(raw);
  if (String(n) === raw) return Number.isInteger(n) ? { Int: n } : { Float: n };
  return /^-?[1-9]\d*$/.test(raw) ? { BigInt: raw } : { Text: raw };
}

const kindOf = (raw: string) =>
  raw[0] === '"' ? "text" : raw[0] === "{" || raw[0] === "[" ? "jsonb" : raw === "true" || raw === "false" ? "bool" : raw === "null" ? null : "numeric";

/** The document at `path` in a json value, as text; undefined where there is none. */
function docAt(text: string | undefined, path: readonly string[]): string | undefined {
  for (const key of path) {
    if (text === undefined) return undefined;
    text = jsonMembers(text)?.get(key);
  }
  return text;
}

/** What `cell` shows of the json value `doc`, undefined when it isn't set there. */
function readCell(members: Map<string, string> | null, doc: string | undefined, cell: ViewCell): string | undefined {
  if (!cell.rest) return members?.get(cell.path[cell.path.length - 1]!);
  if (!members) return doc === "null" ? undefined : doc;
  const left = [...members].filter(([k]) => !cell.rest!.shown.has(k));
  return left.length ? `{${left.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(", ")}}` : undefined;
}

const parentPath = (cell: ViewCell) => (cell.rest ? cell.path : cell.path.slice(0, -1));

/** What `cell` shows of a whole json value that isn't in the rows (a staged edit, a new row, an old value). */
export function keyText(whole: string | null, cell: ViewCell): string | undefined {
  return keyReader(whole)(cell);
}

/** `keyText` for many cells of one value: each object in it is cut up once. */
export function keyReader(whole: string | null): (cell: ViewCell) => string | undefined {
  const docs = new Map<string | undefined, { doc: string | undefined; members: Map<string, string> | null }>();
  return (cell) => {
    let at = docs.get(cell.within);
    if (!at) {
      const doc = whole === null ? undefined : docAt(whole, parentPath(cell));
      docs.set(cell.within, (at = { doc, members: doc === undefined ? null : jsonMembers(doc) }));
    }
    return readCell(at.members, at.doc, cell);
  };
}

/** Counts the keys of one json column's objects, a slice of rows at a time. */
export class KeyScan {
  /** Rows read so far. */
  upto = 0;
  private seen = new Map<string, { n: number; kinds: Set<string>; objects: boolean; chars: number }>();
  private others = false;

  constructor(
    readonly rows: ResultRows,
    private src: number,
    private path: readonly string[],
  ) {}

  /** Reads on in `rows` (the ones it was made for, or those with more below) until `deadline`. True when none are left. */
  read(rows: ResultRows, deadline: number): boolean {
    while (this.upto < rows.length) {
      const r = this.upto++;
      if (!rows.isNull(r, this.src)) this.add(rows.text(r, this.src));
      if (performance.now() >= deadline) break;
    }
    return this.upto >= rows.length;
  }

  /** Counts one value of the column: a row's, or one an edit staged. */
  add(whole: string) {
    const doc = docAt(whole, this.path);
    if (doc === undefined || doc === "null") return;
    const members = jsonMembers(doc);
    if (!members) this.others = true;
    else
      for (const [key, raw] of members) {
        let at = this.seen.get(key);
        if (!at) this.seen.set(key, (at = { n: 0, kinds: new Set(), objects: false, chars: 0 }));
        if (at.n++ < PROBE_ROWS) at.chars = Math.max(at.chars, raw[0] === '"' ? raw.length - 2 : raw.length);
        const kind = kindOf(raw);
        if (kind) at.kinds.add(kind);
        if (OBJECT.test(raw)) at.objects = true;
      }
  }

  /**
   * The keys to show: the ones that show already (`before`) stay where they
   * are, new ones join at the end while there's room. One the rows don't have
   * goes only once all of them are in (`done`): a run again may bring it later.
   */
  group(id: string, before: JsonGroup | null, done: boolean): JsonGroup {
    const old = new Map(before?.keys.map((k) => [k.key, k]));
    const keys = [...old.keys()].filter((k) => !done || this.seen.has(k));
    const fresh = [...this.seen.keys()].filter((k) => !keys.includes(k));
    if (!keys.length && fresh.length > JSON_KEYS_MAX) {
      const common = new Set([...fresh].sort((a, b) => this.seen.get(b)!.n - this.seen.get(a)!.n).slice(0, JSON_KEYS_MAX));
      keys.push(...fresh.filter((k) => common.has(k)));
    } else keys.push(...fresh.slice(0, Math.max(0, JSON_KEYS_MAX - keys.length)));
    const shown = new Set(keys);
    let left = 0;
    for (const k of this.seen.keys()) if (!shown.has(k)) left++;
    return {
      id,
      keys: keys.map((key) => {
        const at = this.seen.get(key);
        if (!at) return old.get(key)!;
        return { key, type: at.kinds.size === 1 ? [...at.kinds][0]! : "text", opens: at.objects, chars: at.chars };
      }),
      left: done ? left : Math.max(left, before?.left ?? 0),
      others: this.others || (!done && !!before?.others),
    };
  }
}

/** The json columns whose loaded rows hold objects: the ones that can open. */
export function openableColumns(columns: readonly Column[], rows: ResultRows): boolean[] {
  const n = Math.min(rows.length, PROBE_ROWS);
  return columns.map((c, ci) => {
    if (!JSON_TYPE.test(c.type_name)) return false;
    for (let r = 0; r < n; r++) if (!rows.isNull(r, ci) && OBJECT.test(rows.text(r, ci))) return true;
    return false;
  });
}

/** A scan for the object `id` names. */
export function scanFor(id: string, rows: ResultRows): KeyScan {
  const [src, ...path] = JSON.parse(id) as [number, ...string[]];
  return new KeyScan(rows, src, path);
}

/** The columns to show: each result column, or in its place the keys it is opened into. */
export function viewCells(
  columns: readonly Column[],
  openable: readonly boolean[],
  groups: ReadonlyMap<string, JsonGroup>,
): { cells: ViewCell[]; columns: Column[] } {
  const cells: ViewCell[] = [];
  const shown: Column[] = [];
  const add = (cell: ViewCell, column: Column) => {
    cells.push(cell);
    shown.push(column);
  };
  const expand = (src: number, path: string[], opens: boolean, heads: ViewCell["heads"], within: string | undefined, column: Column, chars?: number) => {
    const id = groupId(src, path);
    const label = path.length ? path[path.length - 1]! : columns[src]!.name;
    const group = opens ? groups.get(id) : undefined;
    if (!group || !(group.keys.length || group.left || group.others)) return add({ src, path, opens: opens ? id : undefined, heads, within, label, chars }, column);
    const all = [...heads, { id, label }];
    group.keys.forEach((k, i) =>
      expand(src, [...path, k.key], k.opens, i ? [] : all, id, { name: `${column.name}.${k.key}`, type_name: k.type }, k.chars),
    );
    if (group.left || group.others)
      add(
        {
          src,
          path,
          rest: { shown: new Set(group.keys.map((k) => k.key)), left: group.left },
          heads: group.keys.length ? [] : all,
          within: id,
          label: group.left ? `+${group.left.toLocaleString()} ${group.left === 1 ? "key" : "keys"}` : "other",
        },
        { name: `${column.name} (${group.left ? "other keys" : "other"})`, type_name: "jsonb" },
      );
  };
  columns.forEach((c, src) => expand(src, [], !!openable[src], [], undefined, c));
  return { cells, columns: shown };
}

/** Where column `c` of `before` is in `now`, after an object opened or closed: itself, its first key, or the object it was in. */
export function cellAfter(before: readonly ViewCell[], c: number, now: readonly ViewCell[]): number {
  const was = before[c];
  if (!was) return -1;
  const starts = (path: string[], of: string[]) => of.every((k, i) => path[i] === k);
  const near = now.map((n, i) => ({ n, i })).filter(({ n }) => n.src === was.src);
  const same = near.find(({ n }) => n.path.length === was.path.length && starts(n.path, was.path) && !n.rest === !was.rest);
  return (same ?? near.find(({ n }) => starts(n.path, was.path)) ?? near.find(({ n }) => starts(was.path, n.path)))?.i ?? -1;
}

/** `over`'s rows with their json opened into `cells`. Reads through, so it grows as `over` does. */
export class OpenedRows extends ResultRows {
  private docs = new Map<string, Map<number, { members: Map<string, string> | null; doc: string | undefined }>>();
  private mapped: { from: ResultRows["profiles"]; to: ResultRows["profiles"] } | null = null;

  constructor(
    readonly over: ResultRows,
    readonly cells: readonly ViewCell[],
  ) {
    super();
    this.subscribe = over.subscribe;
    this.getVersion = over.getVersion;
  }

  override get length() {
    return this.over.length;
  }

  override get source() {
    return this.over.source;
  }

  override sourceRow(r: number) {
    return this.over.sourceRow(r);
  }

  override get profiles() {
    const from = this.over.profiles;
    if (!from) return null;
    // The same array until they change. A key has none: core profiles whole columns.
    if (this.mapped?.from !== from) this.mapped = { from, to: this.cells.map((c) => (isKeyCell(c) ? undefined : from[c.src])!) };
    return this.mapped.to;
  }

  private raw(row: number, cell: ViewCell): string | undefined {
    const id = cell.within!;
    let docs = this.docs.get(id);
    if (!docs) this.docs.set(id, (docs = new Map()));
    let at = docs.get(row);
    if (!at) {
      const doc = this.over.isNull(row, cell.src) ? undefined : docAt(this.over.text(row, cell.src), parentPath(cell));
      at = { doc, members: doc === undefined ? null : jsonMembers(doc) };
      if (docs.size >= CACHE_ROWS) docs.clear();
      docs.set(row, at);
    }
    return readCell(at.members, at.doc, cell);
  }

  override isMissing(row: number, col: number) {
    const cell = this.cells[col];
    return !!cell && isKeyCell(cell) && this.raw(row, cell) === undefined;
  }

  override isNull(row: number, col: number) {
    const cell = this.cells[col];
    if (!cell) return true;
    if (!isKeyCell(cell)) return this.over.isNull(row, cell.src);
    const raw = this.raw(row, cell);
    return raw === undefined || raw === "null";
  }

  override get(row: number, col: number): Value {
    const cell = this.cells[col];
    if (!cell) return { Null: null };
    if (!isKeyCell(cell)) return this.over.get(row, cell.src);
    const raw = this.raw(row, cell);
    return raw === undefined ? { Null: null } : jsonValue(raw);
  }

  override text(row: number, col: number): string {
    const cell = this.cells[col];
    if (!cell) return "";
    if (!isKeyCell(cell)) return this.over.text(row, cell.src);
    const raw = this.raw(row, cell);
    return raw === undefined || raw === "null" ? "" : raw[0] === '"' ? unquote(raw) : raw;
  }

  override sameCell(row: number, col: number, other: ResultRows, otherRow: number): boolean | undefined {
    const cell = this.cells[col];
    if (other === this && cell && !isKeyCell(cell)) return this.over.sameCell(row, cell.src, this.over, otherRow);
    return this.isNull(row, col) === other.isNull(otherRow, col) && this.text(row, col) === other.text(otherRow, col);
  }
}
