import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  recording as readRecording,
  startRecording,
  stopRecording,
  type RecordingReport,
  type RecordingState,
} from "./api";
import { InspectorHead } from "./Inspector";
import { Elapsed } from "./TabStatus";
import {
  changesFrom,
  clock,
  countChanges,
  KIND_MARK,
  KIND_NAME,
  lineValues,
  listed,
  rowText,
  stateText,
  tableName,
  tableNotes,
  totalText,
  valueText,
  type Listed,
  type ListedMoment,
  type Value,
} from "./recordingText";
import "./RecordingView.css";

/**
 * The Recording tab (2026-12-28): press Record, use your app, press Stop,
 * and read every row it added, changed or removed, old values next to new.
 * The core records (recording.rs); this asks how it's going, a few times a
 * second while the tab shows. Rows are grouped into moments, one click in
 * the app usually. It lists everyone's writes, since Postgres doesn't keep
 * whose they were.
 */

const SHOWN_MS = 300;
const HIDDEN_MS = 1500;
/** Rows drawn while the list follows the newest; the button above them adds earlier ones. */
const FIRST_ROWS = 300;
const MORE_ROWS = 1000;

export interface RecordingModel {
  state: RecordingState | null;
  report: RecordingReport | null;
  /** The report's rows, each with an id. */
  moments: ListedMoment[];
  /** When Record was pressed (local time). */
  startedAt: number;
  /** Writes are being recorded. */
  running: boolean;
  /** Record or Stop was pressed and hasn't taken yet. */
  pending: "start" | "stop" | null;
  error: string | null;
  start: () => void;
  stop: () => void;
  picked: string | null;
  pick: (id: string | null) => void;
}

/** The window's recording. A new `source` (connection and database) ends it and starts over. */
export function useRecording(windowId: string, shown: boolean, source: string): RecordingModel {
  const [state, setState] = useState<RecordingState | null>(null);
  const [report, setReport] = useState<RecordingReport | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const startedAtRef = useRef(0);
  const [pending, setPending] = useState<RecordingModel["pending"]>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, pick] = useState<string | null>(null);
  /** The recording whose rows are shown, and their revision. */
  const seen = useRef<{ id: number; revision: number } | null>(null);
  const sourceRef = useRef(source);

  const read = useCallback(async () => {
    const asked = sourceRef.current;
    const had = seen.current;
    const next = await readRecording(windowId, had?.revision ?? null);
    if (sourceRef.current !== asked || seen.current !== had) return;
    // The same but for its time: nothing to draw again (the clock ticks by itself).
    // Gone from the core, it ended with the window's connection (Reconnect).
    setState((prev) =>
      !next && prev
        ? {
            ...prev,
            phase: "done",
            ended: prev.ended ?? { kind: "lost", message: "The window reconnected" },
            elapsed_ms: prev.ended ? prev.elapsed_ms : Date.now() - startedAtRef.current,
          }
        : prev && next && prev.id === next.id && prev.phase === next.phase && prev.revision === next.revision ? prev : next,
    );
    if (!next) return setPending(null);
    if (next.report) {
      if (had?.id !== next.id) {
        startedAtRef.current = Date.now() - next.elapsed_ms;
        setStartedAt(startedAtRef.current);
      }
      seen.current = { id: next.id, revision: next.revision };
      setReport(next.report);
    }
    if (next.phase !== "recording") setPending((p) => (p === "stop" ? null : p));
  }, [windowId]);

  useEffect(() => {
    if (sourceRef.current === source) return;
    sourceRef.current = source;
    seen.current = null;
    setState(null);
    setReport(null);
    setPending(null);
    setError(null);
    pick(null);
  }, [source]);

  const live = !!state && state.phase !== "done";
  useEffect(() => {
    if (!live) return;
    let alive = true;
    let timer = 0;
    const loop = async () => {
      await read().catch(() => {});
      if (alive) timer = window.setTimeout(loop, shown ? SHOWN_MS : HIDDEN_MS);
    };
    void loop();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [live, shown, read]);

  const start = () => {
    if (pending || state?.phase === "recording" || state?.phase === "reading") return;
    const asked = sourceRef.current;
    setPending("start");
    setError(null);
    startRecording(windowId)
      .then(() => {
        if (sourceRef.current !== asked) return;
        seen.current = null;
        pick(null);
        return read();
      })
      .catch((e) => sourceRef.current === asked && setError(String(e)))
      .finally(() => sourceRef.current === asked && setPending(null));
  };
  const stop = () => {
    // One still starting stops too: its tab was closed.
    if (pending === "stop" || (state?.phase !== "recording" && !pending)) return;
    setPending("stop");
    stopRecording(windowId).catch(() => setPending(null));
  };

  const listedRef = useRef<ListedMoment[]>([]);
  const moments = useMemo(() => (listedRef.current = report ? listed(report, listedRef.current) : []), [report]);
  return {
    state,
    report,
    moments,
    startedAt,
    running: state?.phase === "recording",
    pending,
    error,
    start,
    stop,
    picked,
    pick,
  };
}

/** The line under the tab row: the time, how many rows, and Record or Stop. */
export function RecordingBar({
  model,
  database,
  active,
  ready,
}: {
  model: RecordingModel;
  /** Its name, or a SQLite file's. */
  database: string;
  active: boolean;
  /** Connected to a database it can record. */
  ready: boolean;
}) {
  const { state, report, startedAt, running, pending, start, stop } = model;
  const total = report ? totalText(report) : "";
  const lost = state?.ended?.kind === "lost" ? state.ended.message : undefined;
  return (
    <div className="sessions-bar" data-recording-bar>
      <span className="sessions-title">Recording</span>
      {state && (
        <span className="rec-state" data-recording-state={state.phase} data-lost={lost ? "" : undefined} title={lost}>
          <i />
          {running ? (
            <span>
              <b>
                <Elapsed since={startedAt} active={active} format={clock} />
              </b>{" "}
              of {clock(state.limit_ms)}
            </span>
          ) : (
            <span>{stateText(state)}</span>
          )}
        </span>
      )}
      {total && (
        <span className="rec-total" data-recording-total>
          {total}, from everyone writing to {database}
        </span>
      )}
      <span className="sessions-gap" />
      {running ? (
        <button type="button" className="insp-btn ink" data-recording-stop disabled={!!pending} onClick={stop}>
          {pending === "stop" ? "Stopping…" : "Stop"}
        </button>
      ) : (
        <button type="button" className="insp-btn ink" data-recording-start disabled={!!pending || !ready || state?.phase === "reading"} onClick={start}>
          {pending === "start" ? "Starting…" : "Record"}
        </button>
      )}
    </div>
  );
}

function Changed({ v }: { v: Value }) {
  return (
    <>
      <s>{valueText(v.was ?? null)}</s> <em>{valueText(v.value)}</em>
    </>
  );
}

/** One row's line. Drawn again only when its row, its pick or what's hidden changes. */
const Line = memo(function Line({
  item,
  hidden,
  on,
  pick,
}: {
  item: Listed;
  hidden: ReadonlySet<string> | null;
  on: boolean;
  pick: (id: string | null) => void;
}) {
  const { table, change } = item;
  const row = rowText(table, change, hidden);
  const { values, more } = lineValues(change, row);
  return (
    <button
      type="button"
      className={`rec-line ${change.kind}`}
      data-recording-row={change.kind}
      data-recording-table={tableName(table)}
      data-recording-picked={on ? "" : undefined}
      aria-pressed={on}
      onClick={() => pick(on ? null : item.id)}
    >
      <i aria-label={KIND_NAME[change.kind]} title={KIND_NAME[change.kind]}>
        {KIND_MARK[change.kind]}
      </i>
      <span className="rec-table" title={tableName(table)}>
        {tableName(table)}
      </span>
      <span className="rec-values">
        {row.key.length > 0 && <b>{row.key.map((k) => valueText(k.value)).join(", ")}</b>}
        {values.map((v) => (
          <span key={v.column}>
            <u>{v.column}</u> {v.was !== undefined ? <Changed v={v} /> : valueText(v.value)}
          </span>
        ))}
        {change.kind === "changed" && !change.was.length && <u>saved again, same values</u>}
        {more > 0 && <u>{more} more</u>}
      </span>
    </button>
  );
});

function emptyText(model: RecordingModel, engine: string | undefined): string {
  const { state } = model;
  if (engine === "mysql") return "Recording works on Postgres and SQLite, not on MySQL or MariaDB.";
  if (!state) return "Press Record, then use your app. Each row it adds, changes or removes is listed here.";
  if (state.phase === "recording") return "Now use your app.";
  if (state.phase !== "done") return "";
  return state.ended?.kind === "lost" ? "The connection went before any row was seen." : "Nothing was written.";
}

/** The tab's sheet: the moments, oldest first, then what couldn't be listed. */
export function RecordingBody({
  model,
  hidden,
  engine,
}: {
  model: RecordingModel;
  /** Sensitive columns by name, while Presenting. */
  hidden: ReadonlySet<string> | null;
  /** The window's kind of connection, none while there's none. */
  engine: "postgres" | "sqlite" | "mysql" | undefined;
}) {
  const { state, report, moments: all, startedAt, running, error, picked, pick } = model;
  const scroll = useRef<HTMLDivElement>(null);
  /** Follow the newest rows, until the user scrolls up. */
  const follow = useRef(true);
  const [first, setFirst] = useState(0);
  const total = countChanges(all);
  // Scrolled up, the first row drawn stays put, so what you read does too.
  const newest = Math.max(0, total - FIRST_ROWS);
  const from = follow.current ? newest : Math.min(first, newest);
  if (from !== first) setFirst(from);
  const moments = useMemo(() => changesFrom(all, from), [all, from]);
  const lost = state?.ended?.kind === "lost";
  const notes = report?.tables.flatMap((t) => tableNotes(t, lost)) ?? [];
  if (report?.full) notes.unshift("The list is full. Rows written later are only counted.");

  const id = state?.id;
  useLayoutEffect(() => {
    follow.current = true;
  }, [id]);
  useEffect(() => {
    const el = scroll.current;
    if (el && running && follow.current) el.scrollTop = el.scrollHeight;
  }, [report, running]);

  /** The sheet's height before earlier rows went on top: your place moves down by what they add. */
  const grewFrom = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el && grewFrom.current !== null) el.scrollTop += el.scrollHeight - grewFrom.current;
    grewFrom.current = null;
  }, [from]);
  const earlier = () => {
    grewFrom.current = scroll.current?.scrollHeight ?? null;
    follow.current = false;
    setFirst(Math.max(0, from - MORE_ROWS));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && picked) {
      e.preventDefault();
      e.stopPropagation();
      return pick(null);
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const down = e.key === "ArrowDown";
    const lines = [...(scroll.current?.querySelectorAll<HTMLButtonElement>(".rec-line") ?? [])];
    // From the open row: WebKit doesn't focus a clicked button.
    const open = lines.findIndex((l) => l.hasAttribute("data-recording-picked"));
    const at = open >= 0 ? open : lines.indexOf(document.activeElement as HTMLButtonElement);
    const next = lines[at < 0 ? (down ? 0 : lines.length - 1) : at + (down ? 1 : -1)];
    if (!next) return;
    next.focus();
    // With a row open beside the list, the arrows walk what it shows.
    if (picked) next.click();
  };

  return (
    <div
      ref={scroll}
      className="rec-scroll"
      data-recording-body
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      onKeyDown={onKeyDown}
    >
      {error && (
        <p className="rec-error" data-recording-error>
          {error}
        </p>
      )}
      {!moments.length && !notes.length && !error && (
        <div className="sessions-empty" data-recording-empty>
          {emptyText(model, engine)}
        </div>
      )}
      {from > 0 && (
        <button type="button" className="insp-btn ghost rec-earlier" data-recording-earlier onClick={earlier}>
          Show {Math.min(from, MORE_ROWS).toLocaleString("en-US")} earlier rows
        </button>
      )}
      {moments.map((m) => (
        <section key={m.at_ms} data-recording-moment>
          <h3 className="rec-time">{new Date(startedAt + m.at_ms).toLocaleTimeString()}</h3>
          {m.changes.map((item) => (
            <Line key={item.id} item={item} hidden={hidden} on={picked === item.id} pick={pick} />
          ))}
        </section>
      ))}
      {notes.length > 0 && (
        <ul className="rec-notes" data-recording-notes>
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The picked change, while the report still has it. */
export function pickedChange({ moments, picked }: RecordingModel): Listed | undefined {
  if (!picked) return undefined;
  for (const m of moments) for (const c of m.changes) if (c.id === picked) return c;
  return undefined;
}

/** The inspector's view of one row: every column, the changed ones first. */
export function RecordingDetail({
  shown,
  hidden,
  onClose,
}: {
  shown: Listed;
  hidden: ReadonlySet<string> | null;
  onClose: () => void;
}) {
  const { table, change } = shown;
  const row = rowText(table, change, hidden);
  const text = (v: string | null) => (v === null ? "NULL" : v === "" ? "''" : v);
  return (
    <>
      <InspectorHead onClose={onClose}>
        <h2 className="insp-title rec-title" title={tableName(table)}>
          {tableName(table)}
        </h2>
      </InspectorHead>
      <div className="session-detail" data-recording-detail={change.kind}>
        <p className={`rec-kind ${change.kind}`}>
          {change.kind === "changed" && !change.was.length ? "Saved again with the same values" : KIND_NAME[change.kind]}
        </p>
        <dl className="rec-fields">
          {row.values.map((v) => (
            <div key={v.column} data-recording-field={v.column} data-changed={v.was !== undefined ? "" : undefined}>
              <dt>{v.column}</dt>
              <dd>
                {v.was !== undefined && <s>{text(v.was)}</s>}
                <span data-null={v.value === null ? "" : undefined}>{text(v.value)}</span>
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </>
  );
}
