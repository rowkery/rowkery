// Grid speed test: scrolls one grid the same way for a set time and counts
// what each frame took. Distances follow the clock, so a slow grid covers the
// same rows in fewer frames, as a real scroll does.

export interface Run {
  fps: number;
  /** Time between frames, ms. */
  middle: number;
  worst: number;
  missed: number;
  /** Mean main-thread time per frame: scroll handling, layout, paint recording. */
  work: number;
}

const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r));
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1] ?? 0;

export class Stopped extends Error {}

/** Esc, another app or a hidden window stops a run: a covered window draws fewer frames. */
export function interruptible() {
  let stopped = false;
  const stop = () => (stopped = true);
  const onHide = () => document.hidden && stop();
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && stop();
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("blur", stop);
  window.addEventListener("keydown", onKey);
  return {
    check: () => {
      if (stopped) throw new Stopped();
    },
    done: () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("blur", stop);
      window.removeEventListener("keydown", onKey);
    },
  };
}
type Watch = ReturnType<typeof interruptible>;

/** The web view's own frame length with nothing to do. */
export async function idleFrame(): Promise<number> {
  const gaps: number[] = [];
  let last = await nextFrame();
  const end = last + 1000;
  while (last < end) {
    const t = await nextFrame();
    gaps.push(t - last);
    last = t;
  }
  return (last - (end - 1000)) / gaps.length;
}

/** Back and forth over [0, max] at `speed` px a second. */
const sweep = (distance: number, max: number) => {
  if (max <= 0) return 0;
  const d = distance % (2 * max);
  return d < max ? d : 2 * max - d;
};

const DOWN = 6000;
const SIDEWAYS = 2500;

/** Where the scroller is `t` ms in: 40% down, 30% sideways, 30% both. */
function place(el: HTMLElement, t: number, total: number) {
  const a = total * 0.4;
  const b = total * 0.7;
  const down = Math.min(t, a) + Math.max(0, t - b);
  const across = Math.max(0, t - a);
  el.scrollTop = sweep((down / 1000) * DOWN, el.scrollHeight - el.clientHeight);
  el.scrollLeft = sweep((across / 1000) * SIDEWAYS, el.scrollWidth - el.clientWidth);
}

export async function scrollRun(el: HTMLElement, ms: number, tick: number, watch: Watch): Promise<Run> {
  // Unmeasured first: fonts, the engine's compiled code.
  for (let t0 = await nextFrame(), t = t0; t - t0 < 1000; t = await nextFrame()) {
    watch.check();
    place(el, ((t - t0) / 1000) * ms, ms);
  }
  el.scrollTop = 0;
  el.scrollLeft = 0;
  for (let i = 0; i < 20; i++) await nextFrame();

  // A frame's work runs from its scroll events, which come before animation
  // callbacks, to the first task after it is painted.
  const work: number[] = [];
  let began = 0;
  const onScroll = () => {
    if (!began) began = performance.now();
  };
  document.addEventListener("scroll", onScroll, { capture: true });
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    if (began) work.push(performance.now() - began);
    began = 0;
  };
  const gaps: number[] = [];
  try {
    const t0 = await nextFrame();
    let last = t0;
    place(el, 1, ms);
    while (last - t0 < ms) {
      const t = await nextFrame();
      if (!began) began = performance.now();
      watch.check();
      gaps.push(t - last);
      last = t;
      place(el, t - t0, ms);
      channel.port2.postMessage(0);
    }
    return {
      fps: (gaps.length * 1000) / (last - t0),
      middle: median(gaps),
      worst: Math.max(...gaps),
      missed: gaps.reduce((n, g) => n + Math.max(0, Math.round(g / tick) - 1), 0),
      work: work.reduce((a, b) => a + b, 0) / Math.max(1, work.length),
    };
  } finally {
    document.removeEventListener("scroll", onScroll, { capture: true });
    channel.port1.close();
  }
}

/** Waits until the window has kept one size for two seconds (full screen slides in). */
export async function settled() {
  let size = "";
  for (let same = 0; same < 20; ) {
    await new Promise((r) => setTimeout(r, 100));
    const now = `${innerWidth}x${innerHeight}`;
    same = now === size ? same + 1 : 0;
    size = now;
  }
}
