#!/usr/bin/env node
// Recording tab (2026-12-28) proof with a stubbed Tauri `invoke`. ⌘K Record
// writes opens the window's one Recording tab and records at once; the rows
// an app writes come in while it runs, old values next to new, grouped by
// moment. A row opens in the inspector with every column. Stop reads the
// tables; the same command stops it too. A start that fails keeps the last
// recording's rows and says why. Closing the tab stops it, and Undo brings
// its rows back. Presenting hides sensitive columns. Wide and long rows,
// 1,200 rows at once, a lost connection, a SQLite file, and no recording on MySQL. Light
// and dark. That the rows are right is proved by `cargo test -p rowkery-core
// --test postgres_recorder --test sqlite_recorder`.
//
//   cd apps/rowkery-tauri && npx vite --port 1420 &
//   node scripts/recording-browser-proof.mjs [outDir]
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
const OUT = process.argv[2] ?? "/tmp/rowkery-proof/recording";
const URL = process.env.ROWKERY_DEV_URL ?? "http://localhost:1420/";
const FRAMES_SHIM = new globalThis.URL("./lib/frames-shim.js", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

function stubTauri() {
  localStorage.clear();
  window.__CALLS__ = [];
  const connections = [
    {
      kind: "postgres",
      id: "pg",
      name: "shop",
      host: "localhost",
      port: 5432,
      database: "shop_dev",
      username: "alice",
      environment: "dev",
      masked_columns: { shop_dev: ["public.customers.email"] },
    },
    { kind: "sqlite", id: "lite", name: "notes", path: "/tmp/notes.sqlite" },
    { kind: "mysql", id: "my", name: "legacy", host: "localhost", port: 3306, database: "legacy", username: "root" },
  ];
  const T = {
    orders: ["id", "ref", "customer_id", "status", "total", "note", "created_at"],
    order_items: ["order_id", "product_id", "qty"],
    products: ["id", "name", "stock"],
    payments: ["id", "order_id", "status", "amount", "method"],
    customers: ["id", "email", "orders_count", "spent"],
    jobs: ["id", "kind", "tries"],
    customers_p1: ["id", "email"],
    events: ["id", ...Array.from({ length: 40 }, (_, i) => `a_rather_long_property_name_${i}`)],
  };
  const names = Object.keys(T);
  const tables = names.map((name) => ({
    schema: "public",
    name,
    columns: T[name].map((c) => ({ name: c, type_name: "text" })),
    key: name === "order_items" ? [0, 1] : [0],
    state: { kind: "compared" },
    more: 0,
    more_removed: false,
    unseen: 0,
    row_security: false,
  }));
  const row = (name, values) => T[name].map((c) => values[c] ?? null);
  const add = (name, values) => ({ table: names.indexOf(name), kind: "added", row: row(name, values), was: [] });
  const gone = (name, values, kind = "removed") => ({ ...add(name, values), kind });
  const change = (name, values, was) => ({
    ...add(name, values),
    kind: "changed",
    was: Object.entries(was).map(([c, value]) => ({ column: T[name].indexOf(c), value })),
  });
  const payment = "0192f3c8-4b1e-7d02-9a6c-5f2b8c1d7e44";
  const placed = [
    add("orders", { id: "1042", ref: "ord_7be1", customer_id: "207", status: "paid", total: "71.70", created_at: "2026-12-28 08:12:03+00" }),
    add("order_items", { order_id: "1042", product_id: "3", qty: "1" }),
    add("order_items", { order_id: "1042", product_id: "4", qty: "2" }),
    change("products", { id: "3", name: "Desk lamp", stock: "11" }, { stock: "12" }),
    change("products", { id: "4", name: "Mug", stock: "38" }, { stock: "40" }),
    add("payments", { id: payment, order_id: "1042", status: "captured", amount: "71.70", method: "card" }),
    change("customers", { id: "207", email: "mira@example.com", orders_count: "9", spent: "412.20" }, { orders_count: "8", spent: "340.50" }),
    gone("jobs", { id: "88121", kind: "send_receipt", tries: "0" }, "came_and_went"),
  ];
  const cancelled = [
    change("orders", { id: "1039", ref: "ord_19aa", customer_id: "207", status: "cancelled", total: "18.00", note: "" }, { status: "paid", note: null }),
    change("customers", { id: "207", email: "mira@example.org", orders_count: "9", spent: "394.20" }, { email: "mira@example.com", spent: "412.20" }),
    gone("payments", { id: "0192f3c8-4b1e-7d02-9a6c-000000000001", order_id: "1039", status: "pending", amount: "18.00" }),
    change("jobs", { id: "88100", kind: "sync", tries: "1" }, {}),
  ];
  const long = `{"utm":"${"spring ".repeat(60)}"}\n  second line`;
  const wide = [add("events", { id: "9000001", ...Object.fromEntries(T.events.slice(1).map((c, i) => [c, i === 0 ? long : `value ${i}`])) })];
  const partition = [add("customers_p1", { id: "5", email: "noor@example.com" })];
  const bulk = Array.from({ length: 1200 }, (_, i) => add("jobs", { id: String(90000 + i), kind: "resize_image", tries: "0" }));
  const rec = { id: 0, phase: "none", revision: 0, moments: [], tables, ended: null, started: 0, elapsed: 0 };
  window.__REC__ = {
    refuse: null,
    scenes: { placed, cancelled, partition, wide, bulk },
    push(name) {
      rec.moments = [...rec.moments, { at_ms: Date.now() - rec.started, changes: this.scenes[name] }];
      rec.revision++;
    },
    notes() {
      rec.tables = tables.map((t) =>
        t.name === "jobs" ? { ...t, unseen: 14 } : t.name === "events" ? { ...t, state: { kind: "emptied" }, more: 12400 } : t,
      );
      rec.revision++;
    },
    end(ended, phase = "done") {
      rec.elapsed = Date.now() - rec.started;
      rec.phase = phase;
      rec.ended = ended;
    },
    phase: () => rec.phase,
  };
  const catalog = {
    databases: [
      {
        name: "shop_dev",
        schemas: [
          {
            name: "public",
            tables: names.map((name) => ({
              name,
              kind: "table",
              columns: T[name].map((c) => ({ name: c, type_name: "text", nullable: true })),
              primary_key: ["id"],
              indexes: [],
              foreign_keys: [],
              row_estimate: { Approximate: 12 },
              partition_of: null,
            })),
          },
        ],
      },
    ],
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => 0,
    invoke: async (cmd, args) => {
      window.__CALLS__.push([cmd, args]);
      switch (cmd) {
        case "list_connections":
          return { connections: structuredClone(connections), active_connection_id: null };
        case "open_window":
          rec.phase = "none";
          return { database: args.connectionId === "pg" ? "shop_dev" : null, catalog, elapsed_ms: 2, cached: false, open_seq: 1 };
        case "start_recording":
          if (window.__REC__.refuse) throw window.__REC__.refuse;
          Object.assign(rec, { id: rec.id + 1, phase: "recording", revision: 0, moments: [], tables, ended: null, started: Date.now() });
          return null;
        case "stop_recording":
          if (rec.phase === "recording") {
            window.__REC__.end({ kind: "stopped" }, "reading");
            setTimeout(() => (rec.phase = "done"), 500);
          }
          return null;
        case "recording":
          if (rec.phase === "none") return null;
          return {
            id: rec.id,
            phase: rec.phase,
            ended: rec.ended,
            elapsed_ms: rec.phase === "recording" ? Date.now() - rec.started : rec.elapsed,
            limit_ms: 600_000,
            revision: rec.revision,
            report: args.seen === rec.revision ? null : structuredClone({ tables: rec.tables, moments: rec.moments, full: rec.moments.length > 3 }),
          };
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
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(8000);
page.on("pageerror", (e) => check(false, `page error: ${e.message}`));
await page.addInitScript({ path: FRAMES_SHIM });
await page.addInitScript(stubTauri);
await page.goto(URL);

const ws = '[data-testid="workspace"]:not([hidden])';
const $ = (sel) => page.locator(`${ws} ${sel}`);
const text = async (sel) => (await $(sel).textContent())?.replace(/\s+/g, " ").trim() ?? "";
const state = (phase) => $(`[data-recording-state="${phase}"]`).waitFor();
const push = (scene) => page.evaluate((s) => window.__REC__.push(s), scene);
const calls = (cmd) => page.evaluate((c) => window.__CALLS__.filter(([x]) => x === c).length, cmd);
const rows = () => $("[data-recording-row]").count();
const shot = async (name) => {
  await page.mouse.move(700, 30);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/${name}.png` });
};
const command = async (words) => {
  await page.keyboard.press("Control+k");
  await page.keyboard.type(words);
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
};
const connect = async (name) => {
  await page.keyboard.press("Control+Shift+O");
  await page.waitForSelector('[data-testid="conn-popover"]');
  await page.keyboard.type(name);
  await page.keyboard.press("Enter");
  await page.waitForSelector(`${ws}[data-conn-state="connected"]`);
};

await page.waitForSelector(ws);
await connect("shop");
await command("record writes");
await state("recording");
check((await calls("start_recording")) === 1, "⌘K Record writes opens the tab and records at once");
check((await text("[data-recording-empty]")) === "Now use your app.", "before the first row it says what to do");
await shot("1-started");

await push("placed");
await $('[data-recording-row="added"]').first().waitFor();
check((await rows()) === 8, "a click in the app lists its 8 rows");
check((await text('[data-recording-table="products"]:nth-of-type(4)')).includes("stock 12 11"), "a changed row shows the old value next to the new");
check((await text('[data-recording-table="payments"]')).includes("0192f3c8-4b1e-7d02-9a6c-5f2b8c1d7e44"), "an ID shows in full");
await page.waitForTimeout(900);
await push("cancelled");
await $('[data-recording-row="removed"]').waitFor();
check((await $("[data-recording-moment]").count()) === 2, "the next click is a moment of its own");
check((await text("[data-recording-total]")) === "12 rows in 6 tables, from everyone writing to shop_dev", "the bar counts rows and says whose they are");
check((await text('[data-recording-table="jobs"][data-recording-row="changed"]')).includes("same values"), "a row saved again with the same values says so");
await shot("2-recording");

await $('[data-recording-table="orders"][data-recording-row="changed"]').click();
check((await $("[data-recording-field]").first().getAttribute("data-recording-field")) === "status", "a row opens in the inspector, what changed first");
check((await $("[data-recording-field]").count()) === 7, "…with every column");
await shot("3-row");
// WebKit leaves the focus on the sheet when a row is clicked.
await $("[data-recording-body]").evaluate((el) => el.focus());
await page.keyboard.press("ArrowDown");
await $('[data-recording-table="customers"][data-recording-picked]').waitFor();
check(true, "↓ walks to the next row");
await page.keyboard.press("Escape");
await page.waitForTimeout(250);
check((await $("[data-recording-detail]").count()) === 0, "Esc closes it");

await command("stop recording");
await state("done");
check((await text("[data-recording-state]")).startsWith("Stopped after 0:0"), "the same command stops it");
check((await rows()) === 12, "its rows stay");
await page.waitForTimeout(700);
const polls = await calls("recording");
await page.waitForTimeout(1200);
check((await calls("recording")) === polls, "once done it asks nothing more");

await page.evaluate(() => (window.__REC__.refuse = "All 10 connections Rowkery keeps to this server are busy. Finish or close a tab, then record again."));
await $("[data-recording-start]").click();
await $("[data-recording-error]").waitFor();
check((await rows()) === 12, "a start that fails keeps the last rows and says why");
await shot("4-refused");
await page.evaluate(() => (window.__REC__.refuse = null));

await $("[data-recording-start]").click();
await state("recording");
await push("cancelled");
await push("partition");
await $('[data-recording-table="customers_p1"]').waitFor();
await command("start presenting");
await page.waitForTimeout(200);
const body = await text("[data-recording-body]");
check(!/mira@|noor@/.test(body) && body.includes("••••••"), "Presenting shows sensitive columns as dots, old value and new, a partition's too");
await shot("5-presenting");
await command("stop presenting");
await command("reconnect");
await $("[data-lost]").waitFor();
check((await rows()) === 5, "a reconnect ends it, says so and keeps the rows");

await $("[data-recording-start]").click();
await state("recording");
check((await rows()) === 0, "Record again starts an empty list");
await push("wide");
await $('[data-recording-table="events"]').waitFor();
check((await text('[data-recording-table="events"]')).endsWith("32 more"), "a wide row's line counts the columns it leaves out");
const fits = () => page.evaluate((s) => { const el = document.querySelector(`${s} [data-recording-body]`); return el.scrollWidth <= el.clientWidth; }, ws);
check(await fits(), "…and doesn't run off the side");
await $('[data-recording-table="events"]').click();
await shot("6-wide");
await page.keyboard.press("Escape");
await push("bulk");
await $("[data-recording-earlier]").waitFor();
check((await rows()) === 300, "1,200 rows at once draw the newest 300");
const bottom = () => page.evaluate((s) => { const el = document.querySelector(`${s} [data-recording-body]`); return el.scrollHeight - el.scrollTop - el.clientHeight; }, ws);
check((await bottom()) < 24, "the list follows the newest rows");
await page.evaluate(() => window.__REC__.notes());
await $("[data-recording-notes]").waitFor();
check((await text("[data-recording-notes]")).includes("events was emptied or rebuilt"), "it says what it couldn't list");
await shot("7-many");
await page.evaluate((s) => (document.querySelector(`${s} [data-recording-body]`).scrollTop = 600), ws);
await page.waitForTimeout(100);
/** The first row in sight and where it sits. */
const top = () =>
  page.evaluate((s) => {
    const edge = document.querySelector(`${s} [data-recording-body]`).getBoundingClientRect().top;
    const row = [...document.querySelectorAll(`${s} [data-recording-row]`)].find((r) => r.getBoundingClientRect().top >= edge);
    return `${row.textContent} ${Math.round(row.getBoundingClientRect().top - edge)}`;
  }, ws);
const reading = await top();
await push("placed");
await page.waitForTimeout(600);
check((await top()) === reading, "scrolled up, the rows you read stay where they are as others come");
check((await bottom()) > 1000, "scrolled up, new rows don't pull you down");
await page.evaluate((s) => (document.querySelector(`${s} [data-recording-body]`).scrollTop = 0), ws);
await page.waitForTimeout(100);
const oldest = await $("[data-recording-row]").first().elementHandle();
const at = async () => Math.round((await oldest.boundingBox()).y);
const was = await at();
await $("[data-recording-earlier]").evaluate((b) => b.click());
await page.waitForTimeout(100);
check((await at()) === was, "earlier rows go above, and the one you were at stays put");
check((await rows()) === 1209, "the button brings the earlier rows");

await $('[data-title="Recording"] [data-testid="query-tab-close"]').click();
await page.waitForTimeout(700);
check((await page.evaluate(() => window.__REC__.phase())) !== "recording", "closing the tab stops the recording");
await page.keyboard.press("Control+Shift+t");
await $("[data-recording-row]").first().waitFor();
check((await $('[data-title="Recording"]').count()) === 1, "reopened, the tab has its rows");

await $("[data-recording-start]").click();
await state("recording");
await page.evaluate(() => window.__REC__.end({ kind: "lost", message: "timed out" }));
await $("[data-lost]").waitFor();
check((await text("[data-recording-empty]")).startsWith("The connection went"), "lost before any row, it doesn't say nothing was written");
await $("[data-recording-start]").click();
await state("recording");
await push("placed");
await $("[data-recording-row]").first().waitFor();
await page.evaluate(() => window.__REC__.end({ kind: "lost", message: "server closed the connection unexpectedly" }));
await $("[data-lost]").waitFor();
check((await rows()) === 8, "a lost connection keeps what was seen");
await shot("8-lost");

await page.emulateMedia({ colorScheme: "dark" });
await $('[data-recording-table="customers"]').click();
await shot("9-dark");
await page.setViewportSize({ width: 900, height: 600 });
check(await fits(), "a small window fits it");
const inBar = async () => {
  const [bar, button] = [await $("[data-recording-bar]").boundingBox(), await $("[data-recording-start]").boundingBox()];
  return button.x + button.width <= bar.x + bar.width;
};
check(await inBar(), "…its button too");
await shot("10-small");

await connect("notes");
await page.waitForTimeout(200);
check((await text("[data-recording-empty]")).startsWith("Press Record"), "on another connection the list starts over");
await $("[data-recording-start]").click();
await state("recording");
await push("placed");
await $("[data-recording-row]").first().waitFor();
check((await text("[data-recording-total]")).endsWith("writing to notes.sqlite"), "SQLite records too, by its file's name");
await connect("legacy");
await page.waitForTimeout(200);
check((await text("[data-recording-empty]")).includes("not on MySQL"), "MySQL: the tab says it can't");
check(await $("[data-recording-start]").isDisabled(), "…and Record is off");

await browser.close();
