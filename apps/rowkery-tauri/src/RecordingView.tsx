import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  recording as readRecording,
  startRecording,
  stopRecording,
  type RecordedChange,
  type RecordedTable,
  type RecordingReport,
  type RecordingState,
} from "./api";
import { InspectorHead } from "./Inspector";
import { Elapsed } from "./TabStatus";
import {
  clock,
  KIND_MARK,
  KIND_NAME,
  lastChanges,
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
  type RowText,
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
/** Rows drawn at first, the newest; the button above them adds as many again as it says. */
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
    setState((prev) =>
      prev && next && prev.id === next.id && prev.phase === next.phase && prev.revision === next.revision ? prev : next,
    );
    if (!next) return;
    if (next.report) {
      if (had?.id !== next.id) setStartedAt(Date.now() - next.elapsed_ms);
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
    if (pending || state?.phase === "recording") return;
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

  const moments = useMemo(() => (report ? listed(report) : []), [report]);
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
  database: string;
  active: boolean;
  /** Connected to a database it can record. */
  ready: boolean;
}) {
  const { state, report, startedAt, running, pending, error, start, stop } = model;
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
      {error && (
        <span className="rec-error" data-recording-error title={error}>
          {error}
        </span>
      )}
      {running ? (
        <button type="button" className="insp-btn ink" data-recording-stop disabled={!!pending} onClick={stop}>
          {pending === "stop" ? "Stopping…" : "Stop"}
        </button>
      ) : (
        <button type="button" className="insp-btn rec-go" data-recording-start disabled={!!pending || !ready} onClick={start}>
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

function Line({
  table,
  item,
  marks,
  on,
  onPick,
}: {
  table: RecordedTable;
  item: Listed;
  marks: readonly string[] | null;
  on: boolean;
  onPick: () => void;
}) {
  const { change } = item;
  const row = rowText(table, change, marks);
  const { values, more } = lineValues(change, row);
  return (
    <button
      type="button"
      className={`rec-line ${change.kind}`}
      data-recording-row={change.kind}
      data-recording-table={tableName(table)}
      data-recording-picked={on ? "" : undefined}
      aria-pressed={on}
      onClick={onPick}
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
}

/** The tab's sheet: the moments, oldest first, then what couldn't be listed. */
export function RecordingBody({
  model,
  marks,
  engine,
}: {
  model: RecordingModel;
  marks: readonly string[] | null;
  /** The window's kind of connection, none while there's none. */
  engine: "postgres" | "sqlite" | "mysql" | undefined;
}) {
  const { state, report, moments: all, startedAt, running, picked, pick } = model;
  const [rows, setRows] = useState(FIRST_ROWS);
  const scroll = useRef<HTMLDivElement>(null);
  /** Follow the newest rows, until the user scrolls up. */
  const follow = useRef(true);
  const { moments, before } = useMemo(() => lastChanges(all, rows), [all, rows]);
  const lost = state?.ended?.kind === "lost";
  const notes = report?.tables.flatMap((t) => tableNotes(t, lost)) ?? [];

  const id = state?.id;
  useEffect(() => {
    follow.current = true;
    setRows(FIRST_ROWS);
  }, [id]);
  useEffect(() => {
    const el = scroll.current;
    if (el && running && follow.current) el.scrollTop = el.scrollHeight;
  }, [report, running]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && picked) {
      e.preventDefault();
      e.stopPropagation();
      return pick(null);
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const lines = [...(scroll.current?.querySelectorAll<HTMLButtonElement>(".rec-line") ?? [])];
    const at = lines.indexOf(document.activeElement as HTMLButtonElement);
    const next = lines[at < 0 ? (e.key === "ArrowDown" ? 0 : lines.length - 1) : at + (e.key === "ArrowDown" ? 1 : -1)];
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
      {!moments.length && !notes.length && (
        <div className="sessions-empty" data-recording-empty>
          {engine && engine !== "postgres"
            ? "Recording works on Postgres only, so far."
            : !state
            ? "Press Record, then use your app. Each row it adds, changes or removes is listed here."
            : running
              ? "Now use your app."
              : state.phase === "done"
                ? "Nothing was written."
                : ""}
        </div>
      )}
      {before > 0 && (
        <button
          type="button"
          className="insp-btn ghost rec-earlier"
          data-recording-earlier
          onClick={() => setRows((n) => n + MORE_ROWS)}
        >
          Show {Math.min(before, MORE_ROWS).toLocaleString("en-US")} earlier rows
        </button>
      )}
      {moments.map((m) => (
        <Moment
          key={m.at_ms}
          moment={m}
          tables={report?.tables ?? []}
          at={startedAt + m.at_ms}
          marks={marks}
          picked={picked}
          pick={pick}
        />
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

function Moment({
  moment,
  tables,
  at,
  marks,
  picked,
  pick,
}: {
  moment: ListedMoment;
  tables: RecordedTable[];
  at: number;
  marks: readonly string[] | null;
  picked: string | null;
  pick: (id: string | null) => void;
}) {
  return (
    <section data-recording-moment>
      <h3 className="rec-time">{new Date(at).toLocaleTimeString()}</h3>
      {moment.changes.map((item) => (
        <Line
          key={item.id}
          table={tables[item.change.table]}
          item={item}
          marks={marks}
          on={picked === item.id}
          onPick={() => pick(picked === item.id ? null : item.id)}
        />
      ))}
    </section>
  );
}

/** The picked change, while the report still has it. */
export function pickedChange(model: RecordingModel): { table: RecordedTable; change: RecordedChange } | null {
  const { report, moments, picked } = model;
  if (!report || !picked) return null;
  for (const m of moments)
    for (const c of m.changes) if (c.id === picked) return { table: report.tables[c.change.table], change: c.change };
  return null;
}

/** The inspector's view of one row: every column, the changed ones first. */
export function RecordingDetail({
  shown,
  marks,
  onClose,
}: {
  shown: { table: RecordedTable; change: RecordedChange };
  marks: readonly string[] | null;
  onClose: () => void;
}) {
  const { table, change } = shown;
  const row: RowText = rowText(table, change, marks);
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
