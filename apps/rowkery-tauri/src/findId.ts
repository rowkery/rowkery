/**
 * ⌘K's Paste any ID: what reads as an ID, which tables a short number is
 * looked up in, and how the rows core found (`find_id`) read as ⌘K rows.
 */
import type { FoundId, IdHit } from "./api";
import { item, type PaletteItem } from "./paletteIndex";
import { markedNames } from "./presenting";
import { followLabel } from "./QuickLook";
import { allTables, type SidebarSchema, type SidebarTable } from "./schemaTree";
import { safeFormatCell, type Value } from "./types";

/** What a lookup shows: the rows to open, and a line when there are none. */
export interface IdAnswer {
  items: PaletteItem[];
  note: string | null;
}

/** Rows listed at most. */
const MAX_ROWS = 5;
/** Past this an ID isn't repeated in its row: it's in the field just above. */
const LONG_ID = 40;
/** `redis://…`, `/tmp/a1`, `~/data/a1.csv`, or a URL's `user:password@host`. */
const URL_OR_PATH = /:\/\/|^[~.]{0,2}\/|:.*@/;
/** How well-known keys and tokens start (GitHub, GitLab, OpenAI, Stripe, Slack, AWS, a JWT). */
const SECRET = /^(gh[a-z]_|github_pat_|glpat-|sk-|[sr]k_(live|test)_|whsec_|xox[a-z]-|A[KS]IA[A-Z0-9]{16}|eyJ)/;

/**
 * The ID in what was typed or pasted into ⌘K, or null when it doesn't read
 * as one: a number, an email, or one word of six characters or more with a
 * digit in it (a uuid, `ord_8fK2x9`) or capitals inside it (`xKdLqPzRtA`).
 * A `#`, quotes and a trailing comma copied along with it are dropped.
 * Never a URL, a path or a secret: an ID is sent to the database, which may
 * log it, and ⌘K is also where a connection string is pasted.
 */
export function idIn(raw: string): string | null {
  const text = raw.trim().replace(/[,;]$/, "").replace(/^(["'`])(.*)\1$/, "$2").replace(/^#/, "");
  if (/^\d{1,19}$/.test(text)) return text;
  if (text.length < 6 || text.length > 200 || !/^[\w.@+:/~-]+={0,2}$/.test(text)) return null;
  if (URL_OR_PATH.test(text) || SECRET.test(text)) return null;
  const email = /^[^@]+@[^@]+\.[^@]+$/.test(text);
  const capitalsInside = text.length >= 8 && /[a-z][A-Z]/.test(text);
  return /\d/.test(text) || email || capitalsInside ? text : null;
}

/**
 * A number short enough to be a row in half the tables: it's looked up only
 * in the open table and those linked to it. Longer ones (a snowflake) are
 * looked up everywhere.
 */
export function isShortNumber(id: string): boolean {
  return /^\d{1,14}$/.test(id);
}

/** `open` (its parent, for a partition), then the tables its foreign keys point at and those pointing at it. */
export function nearTables(tree: SidebarSchema[], open: SidebarTable): [string, string][] {
  const name = open.table.partition_of ?? open.name;
  const near = new Map<string, [string, string]>();
  const add = (schema: string, table: string) => near.set(`${schema}\0${table}`, [schema, table]);
  add(open.schema, name);
  const tables = allTables(tree);
  const self = tables.find((t) => t.schema === open.schema && t.name === name) ?? open;
  for (const f of self.table.foreign_keys ?? []) add(f.ref_schema, f.ref_table);
  for (const t of tables) {
    if (t.table.foreign_keys?.some((f) => f.ref_schema === open.schema && f.ref_table === name)) add(t.schema, t.name);
  }
  return [...near.values()];
}

const count = (n: number, noun: string) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

/**
 * The rows found, the ID's own row first: the open table's, then one whose
 * primary key it is, then another unique column's, and last one that only
 * points at another row with it. `marks`: the database's sensitive columns
 * while Presenting, kept out of what a row shows.
 */
export function idAnswer(
  id: string,
  found: FoundId,
  tree: SidebarSchema[],
  open: SidebarTable | undefined,
  marks: readonly string[] | null,
): IdAnswer {
  const tables = allTables(tree);
  const manySchemas = tree.filter((s) => s.tables.length > 0).length > 1;
  const rows: { rank: number; item: PaletteItem }[] = [];
  let unknown: IdHit | undefined;
  for (const hit of found.hits) {
    const t = tables.find((x) => x.schema === hit.schema && x.name === hit.table);
    if (!t) {
      unknown ??= hit;
      continue;
    }
    const key = t.table.primary_key ?? [];
    const isKey = key.length === 1 && key[0] === hit.column;
    const pointsAway = t.table.foreign_keys?.some((f) => f.columns.length === 1 && f.columns[0] === hit.column);
    const hidden = marks?.length ? markedNames(marks, t) : null;
    const shown = hit.columns.flatMap((column, i) => (hidden?.has(column.name) ? [] : [{ column, value: hit.row[i] }]));
    const name = followLabel(
      { columns: shown.map((s) => s.column), row: shown.map((s) => s.value) },
      hit.column,
    );
    // The row's own key where it has one, else the ID as it was pasted.
    const keyColumn = key.length === 1 ? key[0] : hit.column;
    const keyValue = shown.find((s) => s.column.name === keyColumn)?.value;
    const unreadRow = !hit.columns.length && !hidden?.has(hit.column);
    const keyText = keyValue ? safeFormatCell(keyValue) : unreadRow ? id : "";
    const label = [manySchemas ? `${t.schema}.${t.name}` : t.name, keyText.length > LONG_ID ? "" : keyText]
      .filter(Boolean)
      .join(" ");
    const value = hit.row[hit.columns.findIndex((c) => c.name === hit.column)] as Value | null | undefined;
    rows.push({
      rank: t.key === open?.key ? 0 : pointsAway ? 3 : isKey ? 1 : 2,
      item: item(
        "tables",
        `row:${t.key}:${hit.column}`,
        label,
        { kind: "row", table: t, column: hit.column, value: value ?? { Text: id } },
        { detail: name ?? undefined, meta: isKey ? undefined : hit.column },
      ),
    });
  }
  // Stable, so equals keep core's order.
  rows.sort((a, b) => a.rank - b.rank);
  const items = rows.slice(0, MAX_ROWS).map((r) => r.item);
  if (items.length) return { items, note: null };
  if (unknown) {
    return { items, note: `It's in ${unknown.schema}.${unknown.table}, which is newer than the schema shown. Refresh to open it.` };
  }
  const unread = found.unread ? ` · ${count(found.unread, "table")} couldn't be read` : "";
  if (!found.checked && !unread) return { items, note: "No unique column here could hold this ID" };
  const where = open && isShortNumber(id) ? ` in ${open.name} or the tables linked to it` : "";
  return { items, note: `No row with this ID${where} · ${count(found.checked, "table")} checked${unread}` };
}
