#!/usr/bin/env node
// ⌘K's Paste any ID in Chromium, with a stubbed Tauri `invoke`:
//
// 1. Searching for a table or a command, by its name or part of it (one with
//    digits too), sends nothing to the database.
// 2. A pasted uuid's row leads the list with its name; ↵ opens it in the
//    Preview tab, filtered to that row, with Quick Look open. Pasting it again
//    does the same from the tab that already shows it.
// 3. ↵ pressed before the answer is back opens the row once it is.
// 4. A short number is asked only of the open table and the ones linked to
//    it, and the open table's row leads. With no table open it says why not.
// 5. Typing an ID asks once, when the typing stops, and a cursor already
//    moved down the list stays on its row.
// 6. An ID that is nowhere says how many tables were checked; a failed
//    lookup says why.
// 7. While Presenting, a sensitive name stays out of the row.
//
//   cd apps/rowkery-tauri && npx vite --port 1420 &
//   node scripts/paste-id-browser-proof.mjs [outDir]   (ROWKERY_DEV_URL for another port)
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { execSync } from "node:child_process";

const LINUX_PLATFORM = new globalThis.URL("./lib/linux-platform.js", import.meta.url).pathname;

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require("playwright");
} catch {
  playwright = require(`${execSync("npm root -g").toString().trim()}/playwright`);
}
const OUT = process.argv[2] ?? "/tmp/rowkery-proof/paste-id";
const URL = process.env.ROWKERY_DEV_URL ?? "http://localhost:1420/";
mkdirSync(OUT, { recursive: true });

const PERSON = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const NOWHERE = "00000000-0000-4000-8000-000000000000";

function stubTauri({ PERSON }) {
  if (!sessionStorage.getItem("seeded")) {
    localStorage.clear();
    localStorage.setItem("rowkery.windows", JSON.stringify({ windows: [{ connectionId: "pg", database: "shop" }], active: 0 }));
    sessionStorage.setItem("seeded", "1");
  }
  const col = (name, type_name = "int8") => ({ name, type_name, nullable: true });
  const fk = (c, ref_table) => ({ name: `${c}_fk`, columns: [c], ref_schema: "public", ref_table, ref_columns: ["id"], on_delete: "NO ACTION" });
  const table = (name, columns, foreign_keys = []) => ({ name, kind: "table", columns, primary_key: ["id"], indexes: [], foreign_keys, row_estimate: { Approximate: 100 }, partition_of: null });
  const tables = [
    table("customers", [col("id", "uuid"), col("full_name", "text"), col("email", "text")]),
    table("orders", [col("id"), col("ref", "text"), col("customer_id", "uuid"), col("status", "text")], [fk("customer_id", "customers")]),
    table("payments", [col("id"), col("order_id"), col("method", "text")], [fk("order_id", "orders")]),
    table("events_2026", [col("id"), col("kind", "text")]),
    table("events_2026_old", [col("id"), col("kind", "text")]),
    table("products", [col("id"), col("name", "text")]),
  ];
  const rowsOf = {
    customers: [[{ Text: PERSON }, { Text: "Aisha Rahman" }, { Text: "aisha@example.com" }]],
    orders: [
      [{ Int: 5715 }, { Text: "ord_1aB3" }, { Text: PERSON }, { Text: "paid" }],
      [{ Int: 5716 }, { Text: "ord_8fK2x9" }, { Text: PERSON }, { Text: "failed" }],
      [{ Int: 5717 }, { Text: "events2026" }, { Text: PERSON }, { Text: "paid" }],
    ],
    payments: [[{ Int: 5716 }, { Int: 5715 }, { Text: "grabpay" }]],
    events_2026: [[{ Int: 5716 }, { Text: "signup" }]],
    events_2026_old: [],
    products: [[{ Int: 5716 }, { Text: "Mug" }]],
  };
  const UNIQUE = { customers: ["id", "email"], orders: ["id", "ref"], payments: ["id"], events_2026: ["id"], events_2026_old: ["id"], products: ["id"] };
  const text = (v) => String(v.Int ?? v.Text);
  window.__CALLS__ = [];
  window.__FIND_MS__ = 5;
  let nextId = 0;
  const conn = { kind: "postgres", id: "pg", name: "shop-dev", host: "db.internal", port: 5432, database: "shop", username: "app", masked_columns: { shop: ["public.customers.full_name", "public.customers.email"] } };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => 0,
    invoke: async (cmd, args) => {
      window.__CALLS__.push({ cmd, args: cmd === "find_id" ? { text: args.text, near: args.near } : cmd === "browse_table" ? { table: args.table, filter: args.filter } : null });
      switch (cmd) {
        case "list_connections":
          return { connections: [conn], active_connection_id: null };
        case "open_window":
          return { database: "shop", catalog: { databases: [{ name: "shop", schemas: [{ name: "public", tables }] }] }, elapsed_ms: 2, cached: false, open_seq: 1 };
        case "list_databases":
          return [];
        case "find_id": {
          await new Promise((r) => setTimeout(r, window.__FIND_MS__));
          if (window.__FIND_FAILS__) throw window.__FIND_FAILS__;
          const names = args.near ? args.near.map(([, t]) => t) : tables.map((t) => t.name);
          const hits = names.flatMap((name) => {
            const t = tables.find((x) => x.name === name);
            const columns = t.columns.map(({ name, type_name }) => ({ name, type_name }));
            return UNIQUE[name].flatMap((column) => {
              const row = rowsOf[name].find((r) => text(r[t.columns.findIndex((c) => c.name === column)]) === args.text);
              return row ? [{ schema: "public", table: name, column, columns, row }] : [];
            });
          });
          return { hits, checked: args.near ? names.length : 200, unread: 0 };
        }
        case "browse_table": {
          const queryId = ++nextId;
          const t = tables.find((x) => x.name === args.table);
          const m = /^"?(\w+)"? = '?([^']+?)'?$/.exec(args.filter ?? "");
          const ci = m ? t.columns.findIndex((c) => c.name === m[1]) : -1;
          const rows = rowsOf[args.table].filter((r) => ci < 0 || text(r[ci]) === m[2]);
          setTimeout(() => {
            const send = (f) => args.onFrame.onmessage({ query_id: queryId, ...f });
            send({ t: "columns", columns: t.columns.map(({ name, type_name }) => ({ name, type_name })) });
            send({ t: "rows", seq: 0, rows });
            send({ t: "done", status: "ok", row_count: rows.length, affected_rows: null, elapsed_ms: 2, first_row_ms: 1, frames: 1, error: null, sqlstate: null, error_position: null, hold: null });
          }, 5);
          const where = args.filter ? `\nWHERE (${args.filter})` : "";
          return { query_id: queryId, sql: `SELECT * FROM public.${args.table}${where}\nORDER BY id\nLIMIT ${args.limit}` };
        }
        case "follow_keys":
          return args.lookups.map(() => null);
        case "count_incoming":
          return args.lookups.map(() => 0);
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
const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
page.on("pageerror", (e) => {
  console.error("pageerror:", e.message);
  process.exitCode = 1;
});
await page.addInitScript({ path: LINUX_PLATFORM });
await page.addInitScript(stubTauri, { PERSON });
await page.goto(URL);
const ws = '[data-testid="workspace"]:not([hidden])';
await page.waitForSelector(`${ws}[data-conn-state="connected"]`);
await page.waitForTimeout(300);

const finds = () => page.evaluate(() => window.__CALLS__.filter((c) => c.cmd === "find_id").map((c) => c.args));
const field = '[data-testid="cp-search"] input';
const openK = async () => {
  await page.keyboard.press("Control+K");
  await page.waitForSelector(field);
};
const closeK = async () => {
  await page.keyboard.press("Escape");
  if (await page.$(`${field}`)) await page.keyboard.press("Escape");
  await page.waitForSelector('[data-testid="cp-panel"]', { state: "detached" });
};
const paste = async (text) => {
  await page.evaluate((t) => navigator.clipboard.writeText(t), text);
  await page.fill(field, "");
  await page.keyboard.press("ControlOrMeta+V");
};
const lead = '[data-testid="cp-row"][data-pasted="row"]';
const leads = () => page.$$eval(`${lead} [data-testid="cp-label"]`, (els) => els.map((e) => e.textContent));
const note = () => page.waitForSelector('[data-testid="cp-id-note"]').then((e) => e.textContent());
const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` });
const quickLook = `${ws} [data-quicklook]:not([data-closing] *)`;
const shownTab = () => page.$eval(`${ws} [data-testid="query-tab"][aria-selected="true"]`, (e) => ({ title: e.textContent.trim(), preview: "preview" in e.dataset }));
const lastBrowse = () => page.evaluate(() => window.__CALLS__.filter((c) => c.cmd === "browse_table").at(-1)?.args);

// 1 · Searching sends nothing.
await openK();
for (const word of ["orders", "events_2026", "events_20", "2026", "public.events_2026", "new tab", ">tab", "t:ord_8fK2x9"]) {
  await page.fill(field, word);
  await page.waitForTimeout(220);
}
check((await finds()).length === 0, "searching for tables and commands asks the database nothing");

// 4 · A short number with no table open.
await paste("5716");
check(/Open a table/.test(await note()), "a number with no table open says to open one");
check((await finds()).length === 0, "and asks nothing");
await shot("1-number-no-table");

// 2 · A pasted uuid.
await paste(PERSON);
await page.waitForSelector(lead);
check((await leads())[0] === `customers ${PERSON}Aisha Rahman · aisha@example.com`, `the row leads, named (${(await leads())[0]})`);
check((await page.getAttribute(lead, "aria-selected")) === "true", "and is selected");
check((await finds()).at(-1).near === null, "a uuid is asked of every table");
await shot("2-uuid");
await page.keyboard.press("Enter");
await page.waitForSelector(quickLook);
check((await lastBrowse()).filter === `id = '${PERSON}'`, `↵ opens that row (${JSON.stringify(await lastBrowse())})`);
const tab = await shownTab();
check(tab.preview && tab.title.startsWith("customers"), `in the Preview tab, with Quick Look open (${JSON.stringify(tab)})`);
await page.waitForTimeout(300);
await shot("3-opened");
// Again, with Quick Look closed, from the tab that shows it.
await page.keyboard.press("Escape");
await page.waitForSelector(quickLook, { state: "detached" });
await openK();
await paste(PERSON);
await page.waitForSelector(lead);
await page.keyboard.press("Enter");
check(!!(await page.waitForSelector(quickLook, { timeout: 2000 }).catch(() => null)), "pasting it again opens Quick Look on it again");
await page.keyboard.press("Escape");

// 3 · ↵ before the answer.
await page.evaluate(() => (window.__FIND_MS__ = 400));
await openK();
await paste("ord_8fK2x9");
await page.keyboard.press("Enter");
await page.waitForTimeout(250);
check(!!(await page.$('[data-testid="cp-panel"]')), "↵ while it looks waits");
await shot("4-looking");
await page.waitForSelector('[data-testid="cp-panel"]', { state: "detached" });
await page.waitForSelector(quickLook);
check((await lastBrowse()).filter === "ref = 'ord_8fK2x9'", "then opens the row it found");
await page.evaluate(() => (window.__FIND_MS__ = 5));
await page.keyboard.press("Escape");

// 4 · A short number, with orders open.
await openK();
await paste("5716");
await page.waitForSelector(lead);
check(JSON.stringify((await finds()).at(-1).near.map(([, t]) => t)) === '["orders","customers","payments"]', "a number is asked of the open table and its neighbours");
check((await leads()).map((l) => l.slice(0, 8)).join() === "orders 5,payments", `the open table's row leads (${(await leads()).join(" | ")})`);
await shot("5-number");
await paste("99");
check(/No row with this ID in orders or the tables linked to it · 3 tables checked/.test(await note()), "nothing there: it says where it looked");
await shot("6-number-nowhere");

// 5 · Typed by hand, with "ord" matching the orders table too.
const before = (await finds()).length;
await page.fill(field, "");
await page.keyboard.type("ord_8fK2x9", { delay: 20 });
await page.waitForSelector(lead);
check((await finds()).length === before + 1, "typing an ID asks once");
await page.evaluate(() => (window.__FIND_MS__ = 300));
await page.fill(field, "events2026"); // letters of the events_2026 table, in order
await page.waitForSelector('[data-item="t:shop.public.events_2026"]');
const selected = () => page.getAttribute('[data-testid="cp-row"][aria-selected="true"]', "data-item");
await page.keyboard.press("ArrowDown");
const moved = await selected();
await page.waitForSelector(lead);
check((await selected()) === moved && !moved.startsWith("row:"), `a cursor already moved stays on its row (${moved})`);
await closeK();

// 5b · ↵ on a pasted name, and ↵ that something else then overtakes.
const pastedAsks = (await finds()).length;
await openK();
await paste("events_2026");
await page.keyboard.press("Enter");
await page.waitForSelector('[data-testid="cp-panel"]', { state: "detached" });
await page.waitForTimeout(200);
check((await lastBrowse()).table === "events_2026" && !(await lastBrowse()).filter, "a pasted table name opens the table");
check((await finds()).length === pastedAsks, "and asks nothing");
await openK();
await paste("events_202");
await page.keyboard.press("Enter");
await page.waitForSelector('[data-testid="cp-panel"]', { state: "detached" });
check((await finds()).length === pastedAsks + 1, "a pasted part of a name is looked up, and ↵ then opens the table it names");
await openK();
await paste("events2026");
await page.keyboard.press("Enter");
await page.keyboard.press("ArrowDown");
const kept = await selected();
await page.waitForSelector(lead);
check((await selected()) === kept, `moving the cursor calls a waiting ↵ off (${kept})`);
await closeK();
await openK();
const browses = () => page.evaluate(() => window.__CALLS__.filter((c) => c.cmd === "browse_table").length);
await paste("ord_8fK2x9");
await page.keyboard.press("Enter");
const browsed = await browses();
await page.waitForTimeout(250);
await page.mouse.click(5, 5);
await page.waitForTimeout(400);
check((await browses()) === browsed, "so does closing ⌘K");
await openK();
await paste("redis://:s3cr3tPw@cache.internal:6379/0");
await page.waitForTimeout(220);
check(!(await finds()).some((f) => f.text.includes("s3cr3t")), "a pasted URL with a password is never looked up");
await closeK();

// 6 · Nowhere, and a failure.
await page.evaluate(() => (window.__FIND_MS__ = 5));
await openK();
await paste(NOWHERE);
check((await note()) === "No row with this ID · 200 tables checked", "nowhere: how many tables were checked");
await shot("7-nowhere");
await page.evaluate(() => (window.__FIND_FAILS__ = "connection closed"));
await paste("ord_zzz999");
await page.waitForFunction(() => /connection closed/.test(document.querySelector('[data-testid="cp-id-note"]')?.textContent ?? ""));
check(true, "a failed lookup says why");
await page.evaluate(() => (window.__FIND_FAILS__ = null));

// 7 · Presenting, in the dark theme.
await page.fill(field, "start presenting");
await page.keyboard.press("Enter");
await page.emulateMedia({ colorScheme: "dark" });
await page.waitForTimeout(200);
await openK();
await paste(PERSON);
await page.waitForSelector(lead);
check((await leads())[0] === `customers ${PERSON}`, `Presenting: no name (${(await leads())[0]})`);
await shot("8-presenting-dark");

await browser.close();
