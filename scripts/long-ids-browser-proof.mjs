#!/usr/bin/env node
// Long IDs in the grid (2026-12-28), proof with a stubbed Tauri `invoke`. A
// column of UUIDs or hashes is as wide as they are, a column of URLs still
// stops at 360 px. The start every ID in view shares steps back. With a cell
// selected, the same value in its column is washed, and in an ID column the
// others step back where three or more characters in a row match it. Copy takes the whole ID. A sensitive
// column gets none of it while Presenting, and its width is its dots'. A
// window narrower than the column. An empty table, 24 columns
// scrolled sideways, light and dark.
//
//   cd apps/rowkery-tauri && npx vite --port 1420 &
//   node scripts/long-ids-browser-proof.mjs [outDir]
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
const OUT = process.argv[2] ?? "/tmp/rowkery-proof/long-ids";
const URL = process.env.ROWKERY_DEV_URL ?? "http://localhost:1420/";
const FRAMES_SHIM = new globalThis.URL("./lib/frames-shim.js", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

function stubTauri() {
  localStorage.clear();
  window.__CALLS__ = [];
  const connections = [
    { kind: "postgres", id: "pg", name: "shop-dev", host: "localhost", port: 5432, database: "shop", username: "app", environment: "dev", masked_columns: { shop: ["public.payments.token"] } },
  ];
  const col = (name, type_name, nullable = false) => ({ name, type_name, nullable });
  const COLS = [col("id", "uuid"), col("token", "text"), col("sha256", "text"), col("ref", "text", true), col("status", "text"), col("receipt_url", "text"), ...Array.from({ length: 18 }, (_, i) => col(`extra_${i}`, "text"))];
  const table = (name) => ({ name, kind: "table", columns: COLS, primary_key: ["id"], indexes: [], foreign_keys: [], row_estimate: { Approximate: 300 }, partition_of: null });
  const catalog = { databases: [{ name: "shop", schemas: [{ name: "public", tables: [table("payments"), table("refunds")] }] }] };
  const text = (t) => (t === null ? { Null: null } : { Text: t });
  // The same "random" digits every run.
  const hex = (seed, n) => Array.from({ length: n }, (_, i) => Math.floor(Math.abs(Math.sin(seed * 97 + i * 13)) * 16).toString(16)).join("");
  const row = (i) => [
    text(`018f3a52-7c${hex(i, 2)}-7${hex(i + 1, 3)}-9${hex(i + 2, 3)}-${hex(i + 3, 12)}`),
    text(`tok_${hex(i >> 1, 24)}`),
    text(hex((i >> 1) + 500, 64)),
    text(i % 5 === 4 ? null : `ORD-2026-${String(41 + (i % 7)).padStart(5, "0")}`),
    text(["paid", "failed", "paid", "pending"][i % 4]),
    text(`https://shop.example/receipts/2026/12/${hex(i, 40)}`),
    ...Array.from({ length: 18 }, () => text("x")),
  ];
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
        case "browse_table_sql":
          return `SELECT * FROM public.${args.table} LIMIT ${args.limit};`;
        case "run_query": {
          const rows = /refunds/.test(args.sql) ? [] : Array.from({ length: 300 }, (_, i) => row(i));
          return { columns: COLS.map((c) => ({ name: c.name, type_name: c.type_name })), rows, row_count: rows.length, elapsed_ms: 3, error: null, cancelled: false };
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
const context = await browser.newContext({ viewport: { width: 1640, height: 800 }, deviceScaleFactor: 2 });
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
const width = (name) => page.$eval(`${ws} [data-header="${name}"]`, (e) => e.getBoundingClientRect().width);
/** A cell's text, what steps back in brackets. */
const tone = (r, c) => page.$eval(cell(r, c), (e) => [...e.childNodes].map((n) => (n.className === "rg-id-same" ? `(${n.textContent})` : n.textContent)).join(""));
const lit = (c) => page.$$eval(`${ws} [data-lit][data-col="${c}"]`, (els) => els.map((e) => Number(e.closest("[data-row]").dataset.row)).sort((a, b) => a - b));
const text = (r, c) => page.textContent(cell(r, c));
const cut = (r, c) => page.$eval(cell(r, c), (e) => e.scrollWidth > e.clientWidth);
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

// 1. Widths, and the shared start.
await open("payments");
await page.waitForSelector(cell(0, 0));
check(!(await cut(0, 0)) && !(await cut(0, 2)) && (await text(0, 2)).length === 64, `a 64-character hash shows whole (${Math.round(await width("sha256"))} px)`);
check((await width("receipt_url")) === 360 && (await cut(0, 5)), "a column of URLs still stops at 360 px");
check((await tone(0, 0)).startsWith("(018f3a52-7c)"), `the start every ID shares steps back (${await tone(0, 0)})`);
check((await tone(0, 3)) === "(ORD-2026-0004)1", `also in shorter references (${await tone(0, 3)})`);
check(!/\(/.test(await tone(0, 2)), "hashes share no start: nothing steps back");
await page.mouse.move(900, 20);
await shot("1-light");

// 2. A selected ID: the same one is washed, the others show where they differ.
await page.click(cell(0, 2));
check((await lit(2)).join() === "1", `the same hash is washed (rows ${await lit(2)})`);
check((await tone(1, 2)) === (await text(1, 2)), "and reads whole");
const against = await tone(16, 2);
check(/\(/.test(against) && against.replace(/[()]/g, "") === (await text(16, 2)), `the others step back where they match (${against})`);
await shot("2-selected");
await page.keyboard.press("ArrowDown");
await page.waitForTimeout(100);
check((await lit(2)).join() === "0", "↓ moves the wash");
await page.keyboard.press("Control+C");
await page.waitForTimeout(150);
check((await page.evaluate(() => navigator.clipboard.readText())) === (await text(1, 2)), "copy takes the whole ID");
await page.click(cell(1, 4));
check((await lit(4))[0] === 5 && (await lit(2)).length === 0, `any column washes the same value (rows ${await lit(4)})`);
await page.click(cell(4, 3));
check((await lit(3)).length === 0, "NULL washes nothing");
await page.click(cell(0, 2));
await page.keyboard.press("Shift+ArrowDown");
await page.waitForTimeout(100);
check((await lit(2)).length === 0, "nor does a block of cells");

// 3. Wide: scrolled right and back.
const wrap = `${ws} [data-testid="results-grid-wrap"]`;
await page.click(cell(0, 2));
await page.$eval(wrap, (e) => (e.scrollLeft = 5000));
await page.waitForTimeout(150);
await shot("3-wide-right");
await page.$eval(wrap, (e) => (e.scrollLeft = 0));
await page.waitForTimeout(150);
check((await lit(2)).join() === "1", "scrolled right and back, the wash is still there");

// 4. Presenting: which tokens are the same isn't shown either.
await page.click(cell(0, 1));
check((await lit(1)).join() === "1" && (await tone(2, 1)).startsWith("(tok_"), "off: tokens are compared");
await page.click(presentBtn);
await page.waitForSelector(`${cell(0, 1)}[data-hidden]`);
check((await lit(1)).length === 0 && (await tone(2, 1)) === "••••••", "on: dots, and no wash");
check((await width("token")) < 130, `nor how long they are (${Math.round(await width("token"))} px)`);
await page.click(presentBtn);

// 5. A sheet narrower than the column: it shows the ID's start, and ↓ keeps it still.
await page.setViewportSize({ width: 760, height: 800 });
await page.waitForTimeout(150);
await page.click(cell(0, 0));
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowRight");
const lefts = [];
for (let i = 0; i < 4; i++) {
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(80);
  lefts.push(await page.$eval(wrap, (e) => e.scrollLeft));
}
const start = await page.evaluate(([w, c]) => document.querySelector(c).getBoundingClientRect().left - document.querySelector(`${w} .rg-row .rg-gutter`).getBoundingClientRect().right, [ws, cell(4, 2)]);
check(new Set(lefts).size === 1 && Math.abs(start) < 2, `↓ in a column wider than the sheet doesn't move it sideways (${lefts}, ${start})`);
await shot("6-narrow");
await page.setViewportSize({ width: 1640, height: 800 });
await page.$eval(wrap, (e) => (e.scrollLeft = 0));
await page.waitForTimeout(150);

// 6. Dark, and an empty table.
await page.click(cell(0, 2));
await theme("dark");
await page.waitForTimeout(200);
await shot("4-dark");
await theme("light");
await open("refunds");
check(!(await page.$(`${ws} [data-row="0"]`)) && (await width("sha256")) < 360, "an empty table keeps narrow columns");
await shot("5-empty");

await browser.close();
