// Grid speed test (branch feat/grid-canvas-test, not for merging): the two
// other ways to draw the rows, inside the app's own scroller and header.
import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ColumnLooks } from "../GridRow";
import type { ResultRows } from "../resultStore";
import { CELL_SHOWN_CHARS, CELL_TITLE_CHARS, ROW_HEIGHT, clipText, columnWindow } from "../gridLayout";

export type Engine = "today" | "light" | "canvas";

interface BodyProps {
  scroller: RefObject<HTMLDivElement | null>;
  rows: ResultRows;
  widths: number[];
  offsets: number[];
  gutter: number;
  looks: ColumnLooks;
  header: number;
}

const TIMESTAMP_PARTS = /^(\d{4}-\d{2}-\d{2})([ T])(\d{2}:\d{2}:\d{2})(.*)$/;
const OVERSCAN = 6;

/** Runs `draw` on mount, on every scroll and on a resize. */
function drawOnScroll(el: HTMLElement, draw: () => void): () => void {
  draw();
  el.addEventListener("scroll", draw, { passive: true });
  const ro = new ResizeObserver(draw);
  ro.observe(el);
  return () => {
    el.removeEventListener("scroll", draw);
    ro.disconnect();
  };
}

/**
 * Today's rows without React on a scroll: the same elements, classes and
 * overscan, but a scroll writes the new text straight into the elements that
 * scrolled out.
 */
export function LightRows({ scroller, rows, widths, offsets, gutter, looks, header }: BodyProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    const body = ref.current;
    if (!el || !body) return;
    interface Slot {
      el: HTMLDivElement;
      gutter: HTMLDivElement;
      cells: { el: HTMLDivElement; col: number }[];
      row: number;
    }
    const slots: Slot[] = [];
    let colSlots = 0;

    const cellClass = (r: number, c: number) => {
      let cls = "rg-cell";
      if (looks.numeric[c] || rows.isNumber(r, c)) cls += " rg-num";
      if (rows.isBool(r, c)) cls += rows.text(r, c) === "true" ? " rg-true" : " rg-false";
      else if (looks.json[c]) cls += " rg-json";
      return cls;
    };
    const span = (cls: string, text: string) => {
      const s = document.createElement("span");
      s.className = cls;
      s.textContent = text;
      return s;
    };
    const fill = (cell: HTMLDivElement, r: number, c: number) => {
      const cls = cellClass(r, c);
      if (cell.className !== cls) cell.className = cls;
      if (rows.isNull(r, c)) {
        cell.title = "NULL";
        cell.replaceChildren(span("rg-null", "NULL"));
        return;
      }
      const text = rows.text(r, c);
      cell.title = clipText(text, CELL_TITLE_CHARS);
      const m = looks.timestamp[c] ? TIMESTAMP_PARTS.exec(text) : null;
      if (m) {
        cell.replaceChildren(span("rg-ts-date", m[1]), m[2] + m[3]);
        if (m[4]) cell.append(span("rg-ts-rest", m[4]));
        return;
      }
      const shown = clipText(text, CELL_SHOWN_CHARS);
      const only = cell.firstChild;
      if (only && only.nodeType === Node.TEXT_NODE && !only.nextSibling) (only as Text).data = shown;
      else cell.textContent = shown;
    };
    const addSlot = () => {
      const row = document.createElement("div");
      row.className = "rg-row";
      const g = document.createElement("div");
      g.className = "rg-gutter";
      g.style.width = `${gutter}px`;
      row.append(g);
      body.append(row);
      slots.push({ el: row, gutter: g, cells: [], row: -1 });
    };
    const draw = () => {
      const top = el.scrollTop;
      const r0 = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
      const r1 = Math.min(rows.length - 1, Math.floor((top + el.clientHeight - header) / ROW_HEIGHT) + OVERSCAN);
      const [c0, c1] = columnWindow(offsets, widths, gutter, el.scrollLeft, el.clientWidth);
      // Slot counts only grow, so an element keeps its place while it scrolls.
      if (r1 - r0 + 1 > slots.length || c1 - c0 + 1 > colSlots) {
        colSlots = Math.max(colSlots, c1 - c0 + 1);
        while (slots.length < r1 - r0 + 1) addSlot();
        for (const s of slots) {
          s.row = -1;
          while (s.cells.length < colSlots) {
            const cell = document.createElement("div");
            cell.style.position = "absolute";
            s.el.append(cell);
            s.cells.push({ el: cell, col: -1 });
          }
          for (const c of s.cells) c.col = -1;
        }
      }
      for (let r = r0; r <= r1; r++) {
        const s = slots[r % slots.length];
        const moved = s.row !== r;
        if (moved) {
          s.row = r;
          s.el.style.transform = `translateY(${r * ROW_HEIGHT}px)`;
          s.gutter.textContent = String(r + 1);
        }
        for (let c = c0; c <= c1; c++) {
          const cell = s.cells[c % colSlots];
          if (cell.col !== c) {
            cell.col = c;
            cell.el.style.left = `${offsets[c]}px`;
            cell.el.style.width = `${widths[c]}px`;
          } else if (!moved) continue;
          fill(cell.el, r, c);
        }
      }
    };
    const stop = drawOnScroll(el, draw);
    return () => {
      stop();
      body.replaceChildren();
    };
  }, [scroller, rows, widths, offsets, gutter, looks, header]);
  const last = widths.length - 1;
  return (
    <div ref={ref} className="rg-body" style={{ height: rows.length * ROW_HEIGHT, width: (offsets[last] ?? 0) + (widths[last] ?? 0), minWidth: "100%" }} />
  );
}

/** Every visible row drawn on one canvas, no elements and no React work on a scroll. */
export function CanvasRows({ scroller, rows, widths, offsets, gutter, looks, header }: BodyProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    const cv = ref.current;
    const ctx = cv?.getContext("2d", { alpha: false });
    if (!el || !cv || !ctx) return;
    const vars = getComputedStyle(el);
    const mono = `12.5px ${vars.getPropertyValue("--mono")}`;
    const sans = `11px ${vars.getPropertyValue("--sans")}`;
    const chip = `600 9.5px ${vars.getPropertyValue("--sans")}`;
    const probe = document.createElement("span");
    el.append(probe);
    const color = (name: string) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const bg = color("--bg");
    const ink = color("--text");
    const dim = color("--dim");
    const mute = color("--mute");
    const faint = color("--faint");
    const ok = color("--ok");
    const wash = color("--hover");
    const line = color("--rowline");
    probe.remove();
    let ch = 0;
    let W = 0;
    let H = 0;
    let ratio = 0;

    const draw = () => {
      const w = el.clientWidth;
      const h = el.clientHeight - header;
      const dpr = window.devicePixelRatio || 1;
      if (w !== W || h !== H || dpr !== ratio) {
        W = w;
        H = h;
        ratio = dpr;
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
        cv.style.width = `${w}px`;
        cv.style.height = `${h}px`;
      }
      const top = el.scrollTop;
      const left = el.scrollLeft;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);
      ctx.font = mono;
      if (!ch) ch = ctx.measureText("0".repeat(20)).width / 20;
      const r0 = Math.floor(top / ROW_HEIGHT);
      const r1 = Math.min(rows.length - 1, Math.floor((top + H) / ROW_HEIGHT));
      let a = 0;
      while (a < offsets.length - 1 && offsets[a] + widths[a] <= left + gutter) a++;
      let b = a;
      while (b < offsets.length - 1 && offsets[b + 1] < left + W) b++;
      for (let c = a; c <= b; c++) {
        const x = offsets[c] - left;
        const room = Math.floor((widths[c] - 20) / ch + 0.01);
        for (let r = r0; r <= r1; r++) {
          const y = r * ROW_HEIGHT - top + 19;
          const right = looks.numeric[c] || rows.isNumber(r, c);
          const tx = right ? x + widths[c] - 10 : x + 10;
          ctx.textAlign = right ? "right" : "left";
          if (rows.isNull(r, c)) {
            const cx = right ? tx - 37 : tx;
            ctx.fillStyle = wash;
            ctx.beginPath();
            ctx.roundRect(cx, y - 12, 37, 15, 3);
            ctx.fill();
            ctx.fillStyle = mute;
            ctx.font = chip;
            ctx.textAlign = "left";
            ctx.fillText("NULL", cx + 6, y - 1);
            ctx.font = mono;
            continue;
          }
          let t = rows.text(r, c);
          if (t.length > room) t = `${t.slice(0, Math.max(0, room - 1))}…`;
          if (looks.timestamp[c]) {
            ctx.fillStyle = dim;
            ctx.fillText(t.slice(0, 10), tx, y);
            ctx.fillText(t.slice(19), tx + 19 * ch, y);
            ctx.fillStyle = ink;
            ctx.fillText(t.slice(10, 19), tx + 10 * ch, y);
            continue;
          }
          ctx.fillStyle = rows.isBool(r, c) ? (t === "true" ? ok : dim) : looks.json[c] ? ok : ink;
          ctx.fillText(t, tx, y);
        }
      }
      // The pinned gutter and the row rules.
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, gutter, H);
      ctx.fillStyle = faint;
      ctx.font = sans;
      ctx.textAlign = "right";
      for (let r = r0; r <= r1; r++) ctx.fillText(String(r + 1), gutter - 10, r * ROW_HEIGHT - top + 19);
      ctx.fillStyle = line;
      for (let r = r0; r <= r1; r++) ctx.fillRect(0, (r + 1) * ROW_HEIGHT - top - 1, W, 1);
      ctx.fillRect(gutter - 1, 0, 1, H);
    };
    let live = true;
    void document.fonts.ready.then(() => {
      if (!live) return;
      ch = 0;
      draw();
    });
    const stop = drawOnScroll(el, draw);
    return () => {
      live = false;
      stop();
    };
  }, [scroller, rows, widths, offsets, gutter, looks, header]);
  const last = widths.length - 1;
  return (
    <div className="rg-body" style={{ height: rows.length * ROW_HEIGHT, width: (offsets[last] ?? 0) + (widths[last] ?? 0), minWidth: "100%" }}>
      <canvas ref={ref} style={{ position: "sticky", left: 0, top: header, display: "block" }} />
    </div>
  );
}
