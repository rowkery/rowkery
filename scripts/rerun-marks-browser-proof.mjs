#!/usr/bin/env node
// What moved when a query runs again (2026-12-28), proof with a stubbed Tauri
// `invoke` whose jobs table changes between runs. ⌘R and ⌘↵ on unchanged SQL
// mark the cells that changed (the old value struck through beside the new
// one where there's room, else in the tooltip; Quick Look has it either way) and
// the rows that are new, and the count beside the rows says what moved and
// steps through it. Columns keep their width. A row a LIMIT pushes out isn't
// gone. Marks survive a sort in the grid. A table tab marks on refresh, not
// on a sort or after your own commit, and a page loaded below is compared
// too. Presenting hides a sensitive column's marks. Nothing is marked when
// the result has no key, or the SQL changed. Light and dark.
//
//   cd apps/rowkery-tauri && npx vite --port 1420 &
//   node scripts/rerun-marks-browser-proof.mjs [outDir]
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
const OUT = process.argv[2] ?? "/tmp/rowkery-proof/rerun-marks";
const URL = process.env.ROWKERY_DEV_URL ?? "http://localhost:1420/";
const FRAMES_SHIM = new globalThis.URL("./lib/frames-shim.js", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

function stubTauri() {
  localStorage.clear();
  window.__CALLS__ = [];
  const connections = [
    { kind: "postgres", id: "pg", name: "shop-dev", host: "localhost", port: 5432, database: "shop", username: "app", environment: "dev", masked_columns: { shop: ["public.jobs.note"] } },
  ];
  const col = (name, type_name, nullable = false) => ({ name, type_name, nullable });
  const COLS = [col("id", "int8"), col("kind", "text"), col("status", "job_status"), col("tries", "int4"), col("note", "text", true), col("payload", "text"), ...Array.from({ length: 14 }, (_, i) => col(`extra_${i}`, "text"))];
  const jobs = { name: "jobs", kind: "table", columns: COLS, primary_key: ["id"], indexes: [], foreign_keys: [], row_estimate: { Approximate: 3000 }, partition_of: null };
  const catalog = { databases: [{ name: "shop", schemas: [{ name: "public", tables: [jobs] }] }] };
  const LONG = "resize the picture to every size the shop shows it in, then ";
  const text = (t) => (t === null ? { Null: null } : { Text: t });
  const make = (id) => ({ id, kind: ["send_receipt", "sync_stock", "resize_image"][id % 3], status: "queued", tries: 0, note: id % 2 ? null : "ok", payload: `${LONG}${id}` });
  const db = (window.__DB__ = { rows: Array.from({ length: 3000 }, (_, i) => make(i + 1)), make });
  const cells = (r) => [{ Int: r.id }, text(r.kind), text(r.status), { Int: r.tries }, text(r.note), text(r.payload), ...Array.from({ length: 14 }, () => text("x"))];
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
        case "apply_changes": {
          for (const c of args.changes) db.rows.find((r) => r.id === c.key[0].value.Int).status = "mine";
          return { status: "committed", inserted: 0, updated: args.changes.length, deleted: 0, elapsed_ms: 3 };
        }
        case "browse_table_sql":
          window.__AFTER__ = args.after?.id?.Int ?? 0;
          return `SELECT * FROM public.jobs${window.__AFTER__ ? ` WHERE id > ${window.__AFTER__}` : ""} ORDER BY id${args.sort?.[0]?.desc ? " DESC" : ""} LIMIT ${args.limit};`;
        case "run_query": {
          let rows = [...db.rows];
          const skip = /WHERE id > (\d+)/.exec(args.sql);
          if (skip) rows = rows.filter((r) => r.id > Number(skip[1]));
          if (/ORDER BY id DESC/i.test(args.sql)) rows.reverse();
          const limit = /LIMIT (\d+)/i.exec(args.sql);
          if (limit) rows = rows.slice(0, Number(limit[1]));
          const noKey = /select kind, status/i.test(args.sql);
          return {
            columns: noKey ? [COLS[1], COLS[2]] : COLS.map((c) => ({ name: c.name, type_name: c.type_name })),
            rows: rows.map((r) => (noKey ? cells(r).slice(1, 3) : cells(r))),
            row_count: rows.length,
            elapsed_ms: 3,
            error: null,
            cancelled: false,
          };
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
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
await context.grantPermissions(["clipboard-read", "clipboard-write"]);
const page = await context.newPage();
page.setDefaultTimeout(8000);
page.on("pageerror", (e) => console.error("pageerror:", e.message));
await page.addInitScript({ path: FRAMES_SHIM });
await page.addInitScript(stubTauri);
// With __DIE__ set, the next query sends five rows and then its connection drops.
await page.addInitScript(() => {
  const tauri = window.__TAURI_INTERNALS__;
  const invoke = tauri.invoke;
  tauri.invoke = async function (cmd, args, ...rest) {
    if (cmd !== "run_query" || !window.__DIE__) return invoke.call(this, cmd, args, ...rest);
    window.__DIE__ = false;
    const whole = [];
    await invoke.call(this, cmd, { ...args, onFrame: { onmessage: (f) => whole.push(f) } }, ...rest);
    await new Promise((r) => setTimeout(r, 50));
    for (const f of whole) if (f.t === "columns" || f.t === "rows") args.onFrame.onmessage(f.t === "rows" ? { ...f, last: false, rows: f.rows.slice(0, 5) } : f);
    await new Promise((r) => setTimeout(r, 150));
    throw "connection lost";
  };
});
await page.goto(URL);
const ws = '[data-testid="workspace"]:not([hidden])';
const cell = (r, c) => `${ws} [data-row="${r}"] [data-col="${c}"]`;
const presentBtn = `${ws} [data-testid="sb-presenting"]`;
const count = `${ws} [data-moved-count]`;
const cellText = (r, c) => page.textContent(cell(r, c));

/** What the jobs table does between two runs. */
const change = (fn, arg) => page.evaluate(`(${fn})(window.__DB__, ${JSON.stringify(arg ?? null)})`);
const moved = (r, c) => page.$(`${cell(r, c)}[data-moved]`);
const was = (r, c) => page.$eval(cell(r, c), (e) => e.querySelector("[data-was]")?.textContent ?? null);
const summary = async () => ((await page.$(count)) ? page.textContent(count) : null);
const widths = () => page.$$eval(`${ws} [data-header]`, (els) => els.map((e) => e.getBoundingClientRect().width).join());
const runs = () => page.evaluate(() => window.__CALLS__.filter(([c]) => c === "run_query").length);
/** Does `act`, then waits for the run it starts to land. */
const reran = async (act) => {
  const n = await runs();
  await act();
  await page.waitForFunction((k) => window.__CALLS__.filter(([c]) => c === "run_query").length > k, n);
  await page.waitForSelector(`${ws} [data-testid="results-grid-wrap"]`);
  await page.waitForTimeout(250);
};
const type = async (sql) => {
  await page.click(`${ws} textarea[data-testid="sql-editor"]`);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(sql);
  await page.keyboard.press("Escape");
};
const run = () => page.keyboard.press("Control+Enter");
const refresh = () => page.keyboard.press("Control+R");
const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` });

await page.waitForSelector(ws);
await page.keyboard.press("Control+Shift+O");
await page.waitForSelector('[data-testid="conn-popover"]');
await page.keyboard.press("Enter");
await page.waitForSelector(`${ws}[data-conn-state="connected"]`);

// 1. A query tab, newest first: ⌘R and ⌘↵ mark what moved.
await type("SELECT * FROM jobs ORDER BY id DESC LIMIT 12;");
await reran(run);
check((await summary()) === null, "a first run marks nothing");
const before = await widths();
await reran(refresh);
check((await summary()) === "No changes", `⌘R with nothing moved says so (${await summary()})`);
await change((db) => {
  const at = (id) => db.rows.find((r) => r.id === id);
  Object.assign(at(3000), { status: "done", tries: 1 });
  at(2999).payload = at(2999).payload.replace("resize", "crop");
  at(2998).note = null;
  at(2997).note = "";
  db.rows = db.rows.filter((r) => r.id !== 2995);
  db.rows.push(db.make(3001), db.make(3002));
});
await reran(refresh);
check((await summary()) === "4 changed · 2 new · 1 gone", `the count says what moved (${await summary()})`);
check((await page.$$(`${ws} [data-row][data-new]`)).length === 2 && !!(await page.$(`${ws} [data-row="0"][data-new]`)), "the two new rows are marked, not the one that slid in or out at the LIMIT");
check((await page.getAttribute(cell(2, 2), "aria-label")) === "done, was queued", "a screen reader hears both apart");
check((await was(2, 2)) === "queued" && (await cellText(2, 2)) === "donequeued", "a changed text shows the old one after it");
check((await was(2, 3)) === "0" && (await cellText(2, 3)) === "01", "a changed number shows the old one before it");
check(!!(await moved(3, 5)) && (await was(3, 5)) === null, "a long value is marked without the old one");
check(/\nWas resize the picture/.test(await page.getAttribute(cell(3, 5), "title")), "its tooltip has the old one");
check(/^NULL\nWas ok$/.test(await page.getAttribute(cell(4, 4), "title")) && (await was(5, 4)) === "NULL", "a value that became NULL, and one that was NULL");
check((await widths()) === before, "columns keep their widths");
await page.mouse.move(900, 20);
await shot("1-query-light");

// 2. The count steps through the marks; Quick Look has the old value.
await page.click(count);
const ring = () => page.$eval(`${ws} [data-active]`, (e) => `${e.closest("[data-row]").dataset.row}:${e.dataset.col}`);
const steps = [await ring()];
for (let i = 0; i < 4; i++) {
  await page.click(count);
  steps.push(await ring());
}
check(steps.join(" ") === "0:0 1:0 2:2 2:3 3:5", `the count steps through them (${steps.join(" ")})`);
await page.keyboard.press("Space");
await page.waitForSelector(`${ws} [data-quicklook] [data-was]`);
check(/^was resize the picture/.test(await page.textContent(`${ws} [data-quicklook] [data-was="payload"]`)), "Quick Look shows the long old value whole");
await shot("2-quick-look");
await page.keyboard.press("Escape");

// 3. A sort in the grid keeps the marks on their rows.
await page.click(`${ws} [data-header="id"]`);
await page.waitForFunction((s) => document.querySelector(s)?.textContent !== "3002", cell(0, 0));
check((await page.$$(`${ws} [data-row][data-new]`)).length === 2 && !!(await page.$(`${ws} [data-row="11"][data-new]`)), "sorted the other way, the new rows are the last ones");
check((await was(9, 2)) === "queued", "and the changed cell went with its row");

// 4. Marks go with the next run; other SQL marks nothing; nor does a result without the key.
await type("SELECT * FROM jobs ORDER BY id DESC LIMIT 12;");
await reran(run);
check((await summary()) === "No changes" && !(await page.$(`${ws} [data-moved]`)), "⌘↵ on the same SQL compares again: the marks are gone");
await type("SELECT * FROM jobs ORDER BY id DESC LIMIT 11;");
await reran(run);
check((await summary()) === null, "other SQL isn't compared");
await type("select kind, status from jobs limit 5;");
await reran(run);
await change((db) => (db.rows[0].status = "done"));
await reran(run);
check((await summary()) === null && !(await page.$(`${ws} [data-moved]`)), "a result without the table's key isn't marked");
await type("SELECT * FROM jobs WHERE false LIMIT 0;");
await reran(run);
await reran(refresh);
check((await summary()) === "No changes" || (await summary()) === null, `an empty result re-runs quietly (${await summary()})`);
await shot("3-empty");

// 5. A table tab: ↻ marks, and a page loaded below is compared with the one loaded before.
await reran(() => page.click(`${ws} [data-table="shop.public.jobs"] [data-testid="sb-row-main"]`));
check((await summary()) === null, "a table just opened marks nothing");
const loadMore = () => reran(() => page.click(`${ws} [data-load-more]`));
await loadMore();
await change((db) => {
  const at = (id) => db.rows.find((r) => r.id === id);
  at(2).status = "running";
  at(1500).status = "failed";
});
await reran(() => page.click(`${ws} [data-refresh-rows]`));
check((await summary()) === "1 changed", `↻ marks the first page (${await summary()})`);
await loadMore();
check((await summary()) === "2 changed", `the next page is compared as it loads (${await summary()})`);
await page.click(count);
await page.click(count);
check((await ring()) === "1499:2" && (await was(1499, 2)) === "queued", `the count scrolls to a change out of sight (${await ring()})`);
const place = await page.$eval(cell(1499, 2), (e) => e.getBoundingClientRect().bottom / innerHeight);
check(place > 0.4 && place < 0.85, `mid-sheet, clear of the key strip (${place.toFixed(2)})`);
await shot("4-table-light");
await loadMore();
check((await summary()) === "2 changed" && !!(await moved(1499, 2)), `a page past what was loaded before keeps the marks (${await summary()})`);

// 6. Wide: marks hold their columns when the grid scrolls sideways and back.
await page.$eval(`${ws} [data-testid="results-grid-wrap"]`, (e) => (e.scrollLeft = 5000));
await page.waitForTimeout(150);
check(!(await page.$(`${ws} [data-moved]`)), "scrolled right, no other column is marked");
await page.$eval(`${ws} [data-testid="results-grid-wrap"]`, (e) => (e.scrollLeft = 0));
await page.waitForTimeout(150);
check(!!(await moved(1499, 2)), "and back, the cell is marked again");

// 7. A sort on the server, and your own commit, mark nothing.
await change((db) => (db.rows[3].status = "failed"));
await reran(() => page.click(`${ws} [data-header="id"]`));
check((await summary()) === null, "a server sort marks nothing");
await reran(() => page.click(`${ws} [data-clear-sort]`));
await page.dblclick(cell(0, 2));
await page.keyboard.press("ControlOrMeta+a");
await page.keyboard.type("mine");
await page.keyboard.press("Enter");
await reran(() => page.keyboard.press("Control+S"));
check((await cellText(0, 2)) === "mine" && (await summary()) === null, "the refresh after your own commit marks nothing");

// 8. Presenting: a sensitive column's change is neither shown nor told.
await change((db) => (db.rows[1].note = "secret"));
await reran(refresh);
check((await summary()) === "1 changed" && !!(await moved(1, 4)), "off: the note's change shows");
await page.click(presentBtn);
await page.waitForSelector(`${cell(1, 4)}[data-hidden]`);
check(!(await moved(1, 4)) && (await cellText(1, 4)) === "••••••" && (await page.getAttribute(cell(1, 4), "title")) === null, "on: dots, no wash, no old value, no tooltip");
check((await summary()) === null, "on: the count says nothing of it");
await page.click(presentBtn);

// 9. A run that dies midway is nothing to compare the next one with.
await page.click(`${ws} [data-testid="query-tab"][data-title="Query 1"]`);
await type("SELECT * FROM jobs ORDER BY id LIMIT 30;");
await reran(run);
await page.evaluate(() => (window.__DIE__ = true));
await reran(refresh);
check(/lost/.test(await page.textContent(ws)), "the run died after some of its rows");
await reran(refresh);
check((await summary()) === null, `the next run marks nothing (${await summary()})`);

// 10. Dark.
await page.click(`${ws} [data-testid="query-tab"][data-title="Query 1"]`);
await type("SELECT * FROM jobs ORDER BY id DESC LIMIT 12;");
await reran(run);
await change((db) => {
  Object.assign(db.rows.at(-2), { status: "running", tries: 2 });
  db.rows.push(db.make(3003));
});
await reran(refresh);
await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
await page.mouse.move(900, 20);
await page.waitForTimeout(200);
await shot("5-query-dark");

await browser.close();
