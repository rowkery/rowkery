#!/usr/bin/env node
// A json column opened as columns (2026-12-28), proof with a stubbed Tauri
// `invoke`. › on its header puts its keys in its place, ⌄ closes them; a key
// that holds objects opens in turn. Keys from later pages join at the end
// and nothing already shown moves. Sorting by a key sorts the loaded rows
// (hollow arrow) and edits still reach the right row. ↵ on a key edits the
// whole document; Set NULL and paste leave it alone. Copy takes what the
// cell shows, Quick Look the row as it is. Documents with hundreds of keys
// show the most common and say how many are left. A sensitive column shuts
// while Presenting. A query tab, an empty table, light and dark.
//
//   cd apps/rowkery-tauri && npx vite --port 1420 &
//   node scripts/json-columns-browser-proof.mjs [outDir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { execSync } from "node:child_process";

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require("playwright");
} catch {
  playwright = require(`${execSync("npm root -g").toString().trim()}/playwright`);
}
const OUT = process.argv[2] ?? "/tmp/rowkery-proof/json-columns";
const URL = process.env.ROWKERY_DEV_URL ?? "http://localhost:1420/";
const FRAMES_SHIM = new globalThis.URL("./lib/frames-shim.js", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

function stubTauri() {
  localStorage.clear();
  window.__CALLS__ = [];
  const connections = [
    { kind: "postgres", id: "pg", name: "shop-dev", host: "localhost", port: 5432, database: "shop", username: "app", environment: "dev", masked_columns: { shop: ["public.orders.secret"] } },
  ];
  const col = (name, type_name, nullable = false) => ({ name, type_name, nullable });
  const COLS = [col("id", "int8"), col("status", "text"), col("meta", "jsonb", true), col("secret", "jsonb"), col("placed_at", "timestamptz")];
  const WIDE = [col("id", "int8"), col("props", "jsonb")];
  const table = (name, columns) => ({ name, kind: "table", columns, primary_key: ["id"], indexes: [], foreign_keys: [], row_estimate: { Approximate: 2500 }, partition_of: null });
  const catalog = { databases: [{ name: "shop", schemas: [{ name: "public", tables: [table("orders", COLS), table("events", WIDE), table("refunds", COLS)] }] }] };
  const text = (t) => (t === null ? { Null: null } : { Text: t });
  const meta = (i) => {
    if (i % 9 === 8) return null;
    if (i === 7) return '["legacy", 1]';
    const os = ["ios", "android", "web"][i % 3];
    return `{"app": "4.1.${i % 4}", "channel": "${os}", "total": ${(i * 37) % 500}.50${i % 2 ? "" : `, "note": "Leave at the door"`}, "device": {"os": "${os}", "build": ${9007199254740993n + BigInt(i)}}${i > 1200 ? ', "coupon": "WELCOME10"' : ""}}`;
  };
  const db = (window.__DB__ = { orders: Array.from({ length: 2500 }, (_, i) => ({ id: i + 1, meta: meta(i) })) });
  const orders = () => db.orders.map((r) => [{ Int: r.id }, text(["paid", "failed", "shipped"][r.id % 3]), text(r.meta), text('{"card": "4242"}'), text("2026-12-28 09:41:00+00")]);
  const events = () => Array.from({ length: 200 }, (_, i) => [{ Int: i + 1 }, text(JSON.stringify({ type: "click", ...(i % 2 ? { page: `/p/${i}` } : {}), [`prop_${i}`]: i, [`prop_${i}_b`]: true }))]);
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => 0,
    invoke: async (cmd, args) => {
      window.__CALLS__.push([cmd, args]);
      switch (cmd) {
        case "list_connections":
          return { connections: structuredClone(connections), active_connection_id: null };
        case "reload_window_schema":
          return structuredClone(catalog);
        case "open_window":
          return { database: "shop", catalog, elapsed_ms: 2, cached: false, open_seq: 1 };
        case "reads_only":
          return true;
        case "apply_changes":
          return { status: "committed", inserted: 0, updated: args.changes.length, deleted: 0, elapsed_ms: 3 };
        case "browse_table_sql":
          return `SELECT * FROM public.${args.table}${args.after?.id ? ` WHERE id > ${args.after.id.Int}` : ""} ORDER BY id LIMIT ${args.limit};`;
        case "run_query": {
          await window.__HOLD__;
          const wide = /events/.test(args.sql);
          // A join of two tables that both have a `meta`.
          if (/JOIN/.test(args.sql))
            return { columns: [COLS[0], COLS[2], COLS[2]].map((c) => ({ name: c.name, type_name: c.type_name })), rows: [[1, 10], [2, 30], [3, 20]].map(([a, b]) => [{ Int: a }, text(`{"n": ${a}}`), text(`{"n": ${b}, "none": {}}`)]), row_count: 3, elapsed_ms: 3, error: null, cancelled: false };
          const after = Number(/id > (\d+)/.exec(args.sql)?.[1] ?? 0);
          const all = wide ? events() : /refunds/.test(args.sql) ? [] : orders();
          const rows = all.filter((r) => r[0].Int > after).slice(0, Number(/LIMIT (\d+)/i.exec(args.sql)?.[1] ?? 1e9));
          return { columns: (wide ? WIDE : COLS).map((c) => ({ name: c.name, type_name: c.type_name })), rows, row_count: rows.length, elapsed_ms: 3, error: null, cancelled: false };
        }
        default:
          return null;
      }
    },
  };
}

const check = (cond, msg) => {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exitCode = 1;
  } else console.log(`ok: ${msg}`);
};
const browser = await playwright.chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium" });
const context = await browser.newContext({ viewport: { width: 1440, height: 800 }, deviceScaleFactor: 2 });
await context.grantPermissions(["clipboard-read", "clipboard-write"]);
const page = await context.newPage();
page.setDefaultTimeout(8000);
page.on("pageerror", (e) => console.error("pageerror:", e.message));
await page.addInitScript({ path: FRAMES_SHIM });
await page.addInitScript(stubTauri);
await page.goto(URL);
const ws = '[data-testid="workspace"]:not([hidden])';
const cell = (r, c) => `${ws} [data-row="${r}"] [data-col="${c}"]`;
const presentBtn = `${ws} [data-testid="sb-presenting"]`;
const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` });
const text = (r, c) => page.textContent(cell(r, c));
const headers = () => page.$$eval(`${ws} [data-header]`, (els) => els.map((e) => e.dataset.header));
const at = async (name) => (await headers()).indexOf(name);
const row = async (r) => Promise.all((await headers()).map((_, c) => text(r, c)));
const toggle = (label) => page.click(`${ws} [data-json-toggle="${label}"]`);
const settle = () => page.waitForTimeout(150);
const clip = () => page.evaluate(() => navigator.clipboard.readText());
const lefts = () => page.$$eval(`${ws} [data-header]`, (els) => Object.fromEntries(els.map((e) => [e.dataset.header, Math.round(e.getBoundingClientRect().left)])));
const open = async (name) => {
  await page.click(`${ws} [data-table="shop.public.${name}"] [data-testid="sb-row-main"]`);
  await page.waitForTimeout(400);
};
const theme = (t) => page.evaluate((v) => document.documentElement.setAttribute("data-theme", v), t);

await page.waitForSelector(ws);
await page.keyboard.press("Control+Shift+O");
await page.waitForSelector('[data-testid="conn-popover"]');
await page.keyboard.press("Enter");
await page.waitForSelector(`${ws}[data-conn-state="connected"]`);

// 1. Opened: keys in the column's place, digits as stored, NULL and "not set" apart.
await open("orders");
await page.waitForSelector(cell(0, 0));
check((await headers()).join() === "id,status,meta,secret,placed_at", "a json column starts shut");
await shot("0-shut");
await page.click(cell(0, 2));
await toggle("meta");
await settle();
check((await headers()).join() === "id,status,meta.app,meta.channel,meta.total,meta.note,meta.device,meta (other),secret,placed_at", `its keys take its place (${await headers()})`);
check((await row(0)).slice(2, 8).join("|") === '4.1.0|ios|0.50|Leave at the door|{"os": "ios", "build": 9007199254740993}|', `a row's keys (${(await row(0)).slice(2, 8).join("|")})`);
check((await text(1, 5)) === "" && (await page.getAttribute(cell(1, 5), "title")) === "Not set", "a key the document doesn't have shows nothing");
check((await row(8)).slice(2, 8).join("") === "" && (await text(7, 7)) === '["legacy", 1]', "nor does a NULL document; a document that isn't an object is in the last column");
check(!!(await page.$(`${cell(0, 2)}[data-active]`)), "the ring moved to its first key");
await toggle("device");
await settle();
check((await headers()).includes("meta.device.build") && (await text(0, await at("meta.device.build"))) === "9007199254740993", "a key opens in turn, every digit kept");
await page.mouse.move(700, 20);
await page.waitForTimeout(250);
await shot("1-open-light");

// 2. Later pages: a new key joins at the end, nothing else moves.
const before = await lefts();
const loaded = async (n) => {
  await page.waitForFunction(([w, n]) => document.querySelector(w).dataset.rowCount === n, [`${ws} [data-testid="results-grid-wrap"]`, String(n)]);
  await page.waitForTimeout(400);
};
await page.evaluate(() => void (window.__HOLD__ = new Promise((r) => (window.__GO__ = r))));
await page.click(`${ws} [data-load-more]`);
await page.dblclick(cell(3, await at("placed_at")));
const typing = `${ws} [data-cell-editor] input, ${ws} input[data-cell-editor]`;
await page.fill(typing, "TYPED");
await page.evaluate(() => window.__GO__());
await loaded(2000);
check((await page.inputValue(typing)) === "TYPED", "a value being typed stays when a page brings a new key");
await page.keyboard.press("Escape");
await page.click(cell(3, 0));
const after = await lefts();
const keys = (await headers()).filter((h) => h.startsWith("meta"));
check(keys.join() === "meta.app,meta.channel,meta.total,meta.note,meta.device.os,meta.device.build,meta.coupon,meta (other)", `the next page's new key joins at the end (${keys})`);
check(["id", "status", "meta.app", "meta.total", "meta.device.build"].every((h) => before[h] === after[h]), "the keys that showed stay where they were");
await page.click(cell(5, 3), { modifiers: ["Shift"] });
const block = () => page.$$eval(`${ws} [data-row] [data-col][data-selected]`, (e) => e.length);
const picked = await block();
const scrollTo = (y) => page.$eval(`${ws} [data-testid="results-grid-wrap"]`, (e, y) => (e.scrollTop = y), y);
await scrollTo(1e6);
await loaded(2500);
await scrollTo(0);
await settle();
check(picked === 12 && (await block()) === 12, `a selected block stays when a page loads (${picked}, ${await block()})`);

// 3. Copy, and Quick Look.
await page.click(cell(0, 4));
await page.keyboard.press("Control+C");
await settle();
check((await clip()) === "0.50", `copy takes what the cell shows (${await clip()})`);
await page.click(cell(1, 5));
await page.keyboard.press("Control+C");
await settle();
check((await clip()) === "", "and nothing where the key isn't set");
await page.keyboard.press("Space");
await page.waitForSelector(`${ws} [data-quicklook]`);
const ql = await page.textContent(`${ws} [data-quicklook]`);
check(/meta/.test(ql) && !/meta\.app/.test(ql) && /"device"/.test(ql), "Quick Look has the document whole");
await page.keyboard.press("Escape");
await settle();

// 4. Sorted by a key: the loaded rows only, and an edit reaches the row it shows.
const calls = () => page.evaluate(() => window.__CALLS__.filter(([c]) => c === "run_query").length);
const asked = await calls();
await page.click(`${ws} [data-header="meta.total"]`);
await page.click(`${ws} [data-header="meta.total"]`);
await settle();
const top = await Promise.all([0, 1, 2].map((r) => text(r, 4)));
check(top.join() === "499.50,499.50,499.50" && (await page.getAttribute(`${ws} [data-header="meta.total"]`, "data-sort-mode")) === "client", `sorted by total, as numbers (${top})`);
check((await calls()) === asked, "the database wasn't asked");
await shot("2-sorted");
const id = await text(1, 0);
await page.click(cell(1, 3));
await page.keyboard.press("Enter");
await page.waitForSelector(`${ws} [data-cell-editor="json"] textarea`);
const whole = await page.inputValue(`${ws} [data-cell-editor="json"] textarea`);
check(/"app"/.test(whole) && /"device"/.test(whole), "↵ on a key edits the whole document");
await shot("3-editor");
await page.fill(`${ws} [data-cell-editor="json"] textarea`, whole.replace(/"channel": "\w+"/, '"channel": "kiosk"'));
await page.keyboard.press("Control+Enter");
await settle();
if (await page.$(`${ws} [data-cell-editor]`)) await page.keyboard.press("Enter");
await settle();
check((await text(1, 3)) === "kiosk" && !!(await page.$(`${cell(1, 3)}[data-edited]`)) && !(await page.$(`${cell(1, 2)}[data-edited]`)), "only the key that changed is marked");
await page.click(cell(1, 3));
await page.keyboard.press("Alt+Shift+KeyN");
await page.keyboard.press("Control+Alt+KeyN");
await settle();
check((await text(1, 2)) !== "", "Set NULL does nothing on a key");
await page.click(cell(1, 1));
await page.evaluate(() => navigator.clipboard.writeText("a\tb"));
await page.keyboard.press("Control+V");
await settle();
check((await text(1, 1)) !== "a", "a block pasted across keys is refused");
await page.keyboard.press("Control+S");
await page.waitForTimeout(400);
const sent = await page.evaluate(() => window.__CALLS__.filter(([c]) => c === "apply_changes").at(-1)?.[1].changes);
check(sent?.length === 1 && String(sent[0].key[0].value.Int) === id && /kiosk/.test(JSON.stringify(sent[0])), `the commit names the row that was edited (${id}, ${JSON.stringify(sent)?.slice(0, 160)})`);

// An edit's own new key gets a column, and the cell menu has what the keyboard does.
await page.click(cell(2, 3));
await page.keyboard.press("Enter");
await page.waitForSelector(`${ws} [data-cell-editor="json"] textarea`);
await page.fill(`${ws} [data-cell-editor="json"] textarea`, '{"app": "9", "brandnew": 1}');
await page.keyboard.press("Control+Enter");
await settle();
check((await headers()).includes("meta.brandnew") && !!(await page.$(`${cell(2, await at("meta.brandnew"))}[data-edited]`)), `a key only the edit has shows, marked (${await headers()})`);
await page.click(cell(1, 3), { button: "right" });
await settle();
const menu = await page.$$eval('[role="menuitem"]', (els) => els.map((e) => [e.textContent, e.getAttribute("aria-disabled") ?? String(e.disabled ?? false)].join(":")));
check(menu.some((m) => /^Edit cell.*:false/.test(m)) && menu.some((m) => /^Duplicate row.*:false/.test(m)) && !menu.some((m) => /^Set NULL.*:false/.test(m)), `the cell menu edits and duplicates, but no Set NULL (${menu.join(", ")})`);
await page.keyboard.press("Escape");

// 5. Shut again, from ⌄ and from ⌘K.
if (await page.$(`${ws} [data-json-toggle="meta"]`)) await toggle("meta");
await settle();
check((await headers()).includes("meta"), "⌄ shuts it");
await page.click(cell(0, 2));
await page.keyboard.press("Control+K");
await page.keyboard.type("json as columns");
await settle();
await page.keyboard.press("Enter");
await settle();
check((await headers()).includes("meta.app"), "⌘K opens the one under the ring");

// 6. Presenting: a sensitive document can't be opened, and shuts if it was.
await toggle("secret");
await settle();
check((await headers()).includes("secret.card"), "off: secret opens");
await page.click(presentBtn);
await settle();
check(!(await headers()).includes("secret.card") && !(await page.$(`${ws} [data-json-toggle="secret"]`)) && (await text(0, await at("secret"))) === "••••••", "on: it shuts to dots");
await page.click(presentBtn);
await settle();
await theme("dark");
await page.waitForTimeout(200);
await shot("4-open-dark");
await theme("light");

// 7. Hundreds of keys, an empty table, a query tab.
await open("events");
await toggle("props");
await settle();
const wideCount = Number(await page.getAttribute(`${ws} [data-testid="results-grid-wrap"]`, "data-col-count"));
check(wideCount === 1 + 24 + 1, `24 keys and one column for the rest (${wideCount})`);
const wrap = `${ws} [data-testid="results-grid-wrap"]`;
await shot("5-wide-left");
await page.$eval(wrap, (e) => (e.scrollLeft = 9000));
await settle();
const rest = await page.$eval(`${ws} [data-header="props (other keys)"]`, (e) => e.textContent);
check(rest.includes("+378 keys"), `it says how many are left out (${rest})`);
await shot("6-wide-right");
await page.$eval(wrap, (e) => (e.scrollLeft = 0));
await open("refunds");
check(!(await page.$(`${ws} [data-json-toggle]`)), "an empty table has nothing to open");
await shot("7-empty");
await page.click(`${ws} [data-testid="query-tab"][data-title="Query 1"]`);
await page.click(`${ws} textarea[data-testid="sql-editor"]`);
await page.keyboard.type("SELECT * FROM orders LIMIT 50;");
await page.keyboard.press("Escape");
await page.keyboard.press("Control+Enter");
await page.waitForSelector(cell(0, 0));
await toggle("meta");
await settle();
check((await headers()).includes("meta.app"), "a query's result opens too");
await page.evaluate(() => (window.__DB__.orders[0].meta = window.__DB__.orders[0].meta.replace("4.1.0", "5.0.0")));
await page.keyboard.press("Control+R");
await page.waitForTimeout(500);
check((await page.$$(`${ws} [data-moved]`)).length === 1 && !!(await page.$(`${cell(0, 2)}[data-moved]`)), "run again: only the key that changed is marked, still open");
await shot("8-query-rerun");

await page.click(`${ws} textarea[data-testid="sql-editor"]`);
await page.keyboard.press("Control+A");
await page.keyboard.type("SELECT * FROM orders JOIN refunds USING (id);");
await page.keyboard.press("Escape");
await page.keyboard.press("Control+Enter");
await page.waitForFunction((w) => document.querySelector(w).dataset.rowCount === "3", wrap);
for (const _ of [0, 1]) await page.click(`${ws} [data-json-toggle="meta"][aria-expanded="false"]`);
await settle();
check((await headers()).join() === "id,meta.n,meta.n,meta.none" && !(await page.$(`${ws} [data-json-toggle="none"]`)), `two columns of one name open apart, an empty object doesn't (${await headers()})`);
await page.click(`${ws} [data-header="meta.n"] >> nth=1`);
await settle();
const sorts = await page.$$eval(`${ws} [data-header="meta.n"]`, (els) => els.map((e) => e.dataset.sort ?? "-"));
check((await Promise.all([0, 1, 2].map((r) => text(r, 2)))).join() === "10,20,30" && sorts.join() === "-,asc", `and sort apart (${sorts})`);
await shot("9-same-name");

await browser.close();
