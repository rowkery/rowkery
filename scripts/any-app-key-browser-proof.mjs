#!/usr/bin/env node
// The shortcut from any app, in Chromium with a stubbed Tauri `invoke` (the
// shell's part, taking the keys system-wide, needs the real app):
//
// 1. Off at first: nothing is taken. Keys every app needs, or that Rowkery
//    has, are refused with the reason.
// 2. Recorded keys are taken, saved and shown; Esc, a click elsewhere or
//    leaving the page while recording puts the old ones back.
// 3. Pressed (`rowkery:any-app-key`), ⌘K opens empty with the focus in it,
//    over Settings, and over a ⌘K left open with text; an open New connection
//    sheet stays.
// 4. A launch takes the saved keys again. Refused by the system, it says so.
//
//   cd apps/rowkery-tauri && npx vite --port 1420 &
//   node scripts/any-app-key-browser-proof.mjs [outDir]   (ROWKERY_DEV_URL for another port)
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
const OUT = process.argv[2] ?? "/tmp/rowkery-proof/any-app-key";
const URL = process.env.ROWKERY_DEV_URL ?? "http://localhost:1420/";
mkdirSync(OUT, { recursive: true });

function stubTauri() {
  window.__HELD__ = [];
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => 0,
    invoke: async (cmd, args) => {
      switch (cmd) {
        case "list_connections":
          return { connections: [], active_connection_id: null };
        case "load_ui_state":
          return JSON.parse(sessionStorage.getItem("ui") ?? "null");
        case "save_ui_state":
          sessionStorage.setItem("saved", JSON.stringify(args));
          return null;
        case "set_any_app_key":
          if (args.keys && sessionStorage.getItem("refuse")) throw "Those keys are taken";
          window.__HELD__.push(args.keys);
          return null;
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
const page = await (await browser.newContext({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: 2 })).newPage();
page.on("pageerror", (e) => {
  console.error("pageerror:", e.message);
  process.exitCode = 1;
});
await page.addInitScript({ path: LINUX_PLATFORM });
await page.addInitScript(stubTauri);
await page.goto(URL);
await page.waitForSelector('[data-testid="workspace"]');

const held = () => page.evaluate(() => window.__HELD__.at(-1));
const settings = '[data-testid="settings-page"]';
const record = `${settings} [data-st-record]`;
const text = (sel) => page.textContent(sel);
const openKeyboard = async () => {
  await page.keyboard.press("Control+,");
  await page.click(`${settings} [data-st-section="keyboard"]`);
  await page.waitForSelector(record);
};
const recording = (on) => page.waitForSelector(`${settings} [data-st-record="${on ? "recording" : "idle"}"]`);
const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` });

// 1 · Off, and keys that can't be taken.
await openKeyboard();
check((await held()) === undefined, "off at first: no keys are taken");
check((await text(record)) === "Record keys", "and the button offers to record");
await page.waitForTimeout(300);
await shot("1-off");
await page.click(record);
await recording(true);
await page.keyboard.press("Control+C");
check(/^Hold Ctrl and/.test(await text("[data-st-problem]")), "Ctrl+C alone is refused");
await page.keyboard.press("Control+Shift+O");
check(/in Rowkery$/.test(await text("[data-st-problem]")), `Rowkery's own keys are refused (${await text("[data-st-problem]")})`);
await shot("2-refused");
await page.keyboard.press("Control+Alt+;");
check(/^Use a letter/.test(await text("[data-st-problem]")), "a key that can't be one says which can");

// 2 · Recorded, and put back when recording is called off.
await page.keyboard.press("Control+Alt+J");
await recording(false);
await page.waitForTimeout(50);
check((await held()) === "CmdOrCtrl+Alt+J", `the keys are taken (${await held()})`);
check((await text(record)) === "Ctrl+Alt+J", "and shown");
await shot("3-recorded");
await page.waitForFunction(() => /Alt\+Mod\+J/.test(sessionStorage.getItem("saved") ?? ""), null, { timeout: 5000 });
check(true, "and saved");
await page.click(record);
await recording(true);
await page.waitForTimeout(50);
check((await held()) === null, "while recording the old keys are let go");
await page.keyboard.press("Escape");
await recording(false);
await page.waitForTimeout(50);
check((await held()) === "CmdOrCtrl+Alt+J" && !!(await page.$(settings)), "Esc puts them back and stays on the page");
await page.click(`${settings} [data-st-option="tableplus"]`);
await page.click(record);
await recording(true);
await page.keyboard.press("Alt+Control+T"); // New window there
check(/New window in Rowkery$/.test(await text("[data-st-problem]")), "a keymap's own keys are refused, not run");
await page.click(record);
await recording(false);
await page.click(`${settings} [data-st-option="rowkery"]`);
await page.click(record);
await page.click(`${settings} [data-st-section="updates"]`);
await page.waitForTimeout(50);
check((await held()) === "CmdOrCtrl+Alt+J", "so does leaving the section");

// 3 · Pressed in another app.
const field = '.presence:not([data-closing]) [data-testid="cp-search"] input';
const press = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("rowkery:any-app-key")));
const ready = () => page.waitForFunction((sel) => document.activeElement?.matches(sel) && document.activeElement.value === "", field, { timeout: 2000 }).then(() => true, () => false);
await press();
check(await ready(), "⌘K opens over Settings, ready to paste");
await page.waitForSelector(settings, { state: "detached" });
await page.keyboard.type("left over");
await press();
check(await ready(), "a ⌘K left open with text starts afresh");
await page.waitForTimeout(300);
await shot("4-pressed");
await page.keyboard.press("Escape");
await page.keyboard.press("Control+N");
await page.waitForTimeout(300);
await press();
await page.waitForTimeout(200);
check(!(await page.$(field)), "an open New connection sheet stays, with no ⌘K over it");

// 4 · The next launch.
const relaunch = async (refuse) => {
  await page.evaluate((refuse) => {
    sessionStorage.setItem("ui", JSON.stringify({ version: 1, keys: { "rowkery.anyAppKey": "Alt+Mod+J" } }));
    if (refuse) sessionStorage.setItem("refuse", "1");
  }, refuse);
  await page.reload();
  await page.waitForSelector('[data-testid="workspace"]');
};
await relaunch(false);
check((await held()) === "CmdOrCtrl+Alt+J", "the next launch takes the saved keys");
await openKeyboard();
await page.click(`${settings} [data-st-any-app-off]`);
await page.waitForTimeout(50);
check((await held()) === null && (await text(record)) === "Record keys", "Turn off lets them go");
await relaunch(true);
await page.waitForFunction(() => document.body.innerText.includes("won't open Rowkery from other apps"), null, { timeout: 3000 });
check(true, "keys the system refuses at launch say so");
await openKeyboard();
check(/wouldn't take/.test(await text("[data-st-problem]")), "and so does Settings");
await shot("5-refused-by-the-system");
await page.evaluate(() => sessionStorage.removeItem("refuse"));

// 5 · The keymap picked later uses the saved keys.
await page.evaluate(() => sessionStorage.setItem("ui", JSON.stringify({ version: 1, keys: { "rowkery.anyAppKey": "Shift+Mod+L" } })));
await page.reload();
await page.waitForSelector('[data-testid="workspace"]');
await openKeyboard();
check(!(await page.$("[data-st-problem]")), "keys no command has are fine");
await page.click(`${settings} [data-st-option="datagrip"]`);
check(/in Rowkery$/.test(await text("[data-st-problem]")), `a keymap that uses them says so (${await text("[data-st-problem]")})`);

await browser.close();
