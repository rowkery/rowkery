// Grid speed test (branch feat/grid-canvas-test, not for merging): the same
// rows drawn three ways, a scroll that measures each, and the numbers to
// send back.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ResultsGrid } from "../ResultsGrid";
import { summarizeRows } from "../columnProfile";
import { ResultRows } from "../resultStore";
import type { QueryResultDto, Value } from "../types";
import type { Engine } from "./bodies";
import { Stopped, idleFrame, interruptible, scrollRun, settled, type Run } from "./measure";
import "../styles/sql-editor.css";
import "./GridTest.css";

const GRIDS: { id: Engine; name: string }[] = [
  { id: "today", name: "Today" },
  { id: "light", name: "Lighter" },
  { id: "canvas", name: "Canvas" },
];
const ROWS = 5000;
const COLUMNS = 40;
/** `?s=1` in a browser shortens each run. */
const SECONDS = Number(new URLSearchParams(location.search).get("s")) || 10;

/** Made-up orders: numbers, text, IDs, times, NULLs, booleans and JSON. */
function sample(): QueryResultDto {
  const kinds = ["int8", "text", "uuid", "timestamptz", "numeric", "text", "bool", "jsonb"];
  const names = ["id", "customer", "order_id", "placed_at", "amount", "status", "paid", "details"];
  const people = ["Aisha Rahman", "Wei Jie Tan", "Priya Nair", "Daniel Lim", "Nurul Huda", "Marcus Ong"];
  const states = ["paid", "pending", "shipped", "refunded", "failed"];
  const hex = (n: number, len: number) => (Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, "0").repeat(2).slice(0, len);
  const cell = (r: number, c: number): Value => {
    const n = r * COLUMNS + c;
    if (c > 7 && (n * 7) % 11 === 0) return { Null: null };
    switch (c % 8) {
      case 0:
        return { Int: r * 13 + c };
      case 1:
        return { Text: people[n % people.length] };
      case 2:
        return { Text: `${hex(n, 8)}-${hex(n + 1, 4)}-4${hex(n + 2, 3)}-a${hex(n + 3, 3)}-${hex(n + 4, 12)}` };
      case 3:
        return { Text: `${new Date(1.79e12 - n * 61_000).toISOString().slice(0, 23).replace("T", " ")}+00` };
      case 4:
        return { Text: ((n * 7919) % 100_000 / 100).toFixed(2) };
      case 5:
        return { Text: states[(r * 7 + c) % states.length] };
      case 6:
        return { Bool: n % 3 !== 0 };
      default:
        return { Text: `{"source": "web", "items": ${n % 9}, "coupon": null}` };
    }
  };
  const rows = Array.from({ length: ROWS }, (_, r) => Array.from({ length: COLUMNS }, (_, c) => cell(r, c)));
  const columns = Array.from({ length: COLUMNS }, (_, c) => ({
    name: c < 8 ? names[c] : `${names[c % 8]}_${Math.floor(c / 8) + 1}`,
    type_name: kinds[c % 8],
    nullable: true,
  }));
  const stored = ResultRows.fromValues(rows);
  stored.setProfiles(summarizeRows(columns, stored));
  return {
    columns,
    rows: stored,
    row_count: ROWS,
    elapsed_ms: 0,
    error: null,
    cancelled: false,
  } as QueryResultDto;
}
const RESULT = sample();

interface Machine {
  os: string;
  os_version: string | null;
  arch: string;
  screen_hz: number | null;
}
interface Size {
  title: string;
  runs: Partial<Record<Engine, Run>>;
}

export function GridTest() {
  const [engine, setEngine] = useState<Engine>("today");
  const [machine, setMachine] = useState<Machine | null>(null);
  const [tick, setTick] = useState(0);
  const [sizes, setSizes] = useState<Size[]>([]);
  const [status, setStatus] = useState<"idle" | "running" | "stopped">("idle");
  const [done, setDone] = useState(0);
  const sheet = useRef<HTMLDivElement>(null);
  const tauri = "__TAURI_INTERNALS__" in window;
  const running = status === "running";

  useEffect(() => {
    if (tauri) void invoke<Machine>("grid_test_machine").then(setMachine, () => {});
  }, [tauri]);

  const scroller = () => sheet.current?.querySelector<HTMLElement>('[data-testid="results-grid-wrap"]');
  /** The other grid at the same place, to compare the text. */
  const pick = (next: Engine) => {
    const { scrollTop = 0, scrollLeft = 0 } = scroller() ?? {};
    flushSync(() => setEngine(next));
    scroller()?.scrollTo(scrollLeft, scrollTop);
  };

  const run = async () => {
    flushSync(() => {
      setStatus("running");
      setSizes([]);
      setDone(0);
    });
    const full = (on: boolean) => (tauri ? getCurrentWindow().setFullscreen(on).catch(() => {}) : Promise.resolve());
    let watch = interruptible();
    try {
      const measured: Size[] = [];
      for (const big of [false, true]) {
        // Moving to full screen can blur the window for a moment: watch again once it is there.
        watch.done();
        await full(big);
        await settled();
        watch = interruptible();
        const frame = await idleFrame();
        setTick(frame);
        const size: Size = { title: `${big ? "Full screen" : "Window"}, ${innerWidth} × ${innerHeight}`, runs: {} };
        measured.push(size);
        // The second pass goes the other way, so no grid always runs first.
        for (const g of big ? [...GRIDS].reverse() : GRIDS) {
          watch.check();
          flushSync(() => setEngine(g.id));
          const el = scroller();
          if (!el) throw new Error("No grid");
          size.runs[g.id] = await scrollRun(el, SECONDS * 1000, frame, watch);
          setDone((n) => n + 1);
        }
      }
      setSizes(measured);
      setStatus("idle");
    } catch (e) {
      if (!(e instanceof Stopped)) throw e;
      setStatus("stopped");
    } finally {
      watch.done();
      await full(false);
      setEngine("today");
    }
  };

  const ms = (x: number) => `${x.toFixed(1)} ms`;
  return (
    <div className="gt">
      <header className="gt-bar" data-tauri-drag-region>
        <div className="gt-pick" role="radiogroup" aria-label="Grid">
          {GRIDS.map((g) => (
            <button key={g.id} type="button" role="radio" aria-checked={engine === g.id} disabled={running} onClick={() => pick(g.id)}>
              {g.name}
            </button>
          ))}
        </div>
        <button type="button" className="gt-run" data-run disabled={running} onClick={() => void run()}>
          {running ? `Measuring ${Math.min(done + 1, 6)} of 6` : "Run the test"}
        </button>
        {status === "stopped" && <span data-stopped>Stopped. Keep this window in front and run it again.</span>}
        <span className="gt-machine" data-machine>
          {[
            machine && `${machine.os === "macos" ? "macOS" : machine.os} ${machine.os_version ?? ""}`.trim(),
            machine && `Screen ${machine.screen_hz ? `${machine.screen_hz} Hz` : "rate unknown"}`,
            tick > 0 && `Web view ${Math.round(1000 / tick)} Hz`,
            `${devicePixelRatio}x`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </header>
      {sizes.length > 0 && !running && (
        <div className="gt-results" data-results>
          {sizes.map((s) => (
            <table key={s.title}>
              <thead>
                <tr>
                  <th>{s.title}</th>
                  <th>Frames a second</th>
                  <th>Middle frame</th>
                  <th>Worst frame</th>
                  <th>Frames missed</th>
                  <th>Work per frame</th>
                </tr>
              </thead>
              <tbody>
                {GRIDS.map((g) => {
                  const r = s.runs[g.id];
                  return (
                    r && (
                      <tr key={g.id} data-engine={g.id}>
                        <td>{g.name}</td>
                        <td>{r.fps.toFixed(1)}</td>
                        <td>{ms(r.middle)}</td>
                        <td>{ms(r.worst)}</td>
                        <td>{r.missed}</td>
                        <td>{ms(r.work)}</td>
                      </tr>
                    )
                  );
                })}
              </tbody>
            </table>
          ))}
        </div>
      )}
      <div className="gt-sheet" ref={sheet}>
        <ResultsGrid key={engine} engine={engine} result={RESULT} />
      </div>
    </div>
  );
}
