import { Channel, invoke } from "@tauri-apps/api/core";
import { ResultRows } from "./resultStore";
import type { EngineKind } from "./engines";
import { summarizeRows } from "./columnProfile";
import type { TableCount } from "./rowCounts";
import type {
  Column,
  ConnectionListDto,
  ConnectionRecord,
  ConnectionSecrets,
  QueryResultDto,
  SafetyHold,
  SchemaCatalog,
  TableIndexes,
  Value,
} from "./types";
import type { Reach } from "./proposals";

export async function listConnections(): Promise<ConnectionListDto> {
  return invoke("list_connections");
}

/** Whether a SQLite file is at `path` (`~/` expanded as core opens it). */
export async function sqliteFileExists(path: string): Promise<boolean> {
  return invoke("sqlite_file_exists", { path });
}

export async function saveConnection(
  connection: ConnectionRecord,
  secrets: ConnectionSecrets,
): Promise<void> {
  return invoke("save_connection", { connection, secrets });
}

/**
 * Removes the connection and its keychain entries; with `keepSecrets` the
 * entries stay until `forgetConnectionSecrets` (the delete can be undone).
 */
export async function deleteConnection(id: string, keepSecrets = false): Promise<void> {
  return invoke("delete_connection", { id, keepSecrets });
}

/** The keychain entries a delete with `keepSecrets` left. */
export async function forgetConnectionSecrets(id: string): Promise<void> {
  return invoke("forget_connection_secrets", { id });
}

export interface ProbeResult {
  ok: boolean;
  /** Server version on success (e.g. "PostgreSQL 16.3"), the error otherwise. */
  message: string;
  elapsed_ms: number;
}

/** The Google account a Cloud SQL connection signs in with (`cloudsql::account`). */
export interface CloudSqlAccount {
  kind: "gcloud" | "key";
  /** Unknown when Google won't say. */
  email: string | null;
}

export interface CloudSqlInstance {
  project: string;
  name: string;
  region: string;
  /** `project:region:name`. */
  connection_name: string;
  /** "Postgres 16", "MySQL 8.0". */
  engine: string;
  postgres: boolean;
  /** "running", "stopped", or Google's state in lower case. */
  state: string;
}

export interface CloudSqlInstanceList {
  instances: CloudSqlInstance[];
  /** Projects whose instances couldn't be listed. */
  skipped: string[];
  /** The account sees more projects than were searched. */
  more_projects?: boolean;
  /** Google wouldn't list the account's projects (its reason): only the quota project and the one named were searched. */
  projects_error?: string | null;
}

/** Which login a Cloud SQL call uses: the key picked in the form (its id; the key stays in Rust), else the one saved for `connectionId`. */
export interface CloudSqlLogin {
  credentials: "gcloud" | "key";
  key?: string | null;
  connectionId?: string | null;
}

/** The account the form shows; null when there is no gcloud login (or no key yet). */
export async function cloudsqlAccount(login: CloudSqlLogin): Promise<CloudSqlAccount | null> {
  return invoke("cloudsql_account", { ...login });
}

/** Every Cloud SQL instance the account can see. */
export async function cloudsqlInstances(login: CloudSqlLogin, project?: string | null): Promise<CloudSqlInstanceList> {
  return invoke("cloudsql_instances", { ...login, project: project ?? null });
}

/**
 * Asks for a service account key file (the native dialog) and keeps it in
 * Rust until Save; `key` stands for it in the form. Refuses anything else;
 * null when the dialog was dismissed.
 */
export async function cloudsqlKeyFile(): Promise<{ key: string; account: CloudSqlAccount } | null> {
  return invoke("cloudsql_key_file");
}

/** Test a connection without saving it. */
export async function probeConnection(
  connection: ConnectionRecord,
  secrets: ConnectionSecrets,
): Promise<ProbeResult> {
  return invoke("probe_connection", { connection, secrets });
}

/**
 * ⌘K "Open the sample database" (`reset` false: written only if missing) and
 * "Reset the sample database" (`reset` true: a fresh copy). Its record,
 * put back if it was deleted.
 */
export async function openSample(reset: boolean): Promise<ConnectionRecord> {
  return invoke("open_sample", { reset });
}

/** A Postgres answering on loopback ("Found on this Mac"). */
export interface LocalServer {
  port: number;
  /** The OS user (libpq's default role and database). */
  user: string;
}

export async function probeLocalServers(): Promise<LocalServer[]> {
  return invoke("probe_local_servers");
}

/** The clipboard's text, for ⌘V outside a text field when no paste event came. */
export async function readClipboardText(): Promise<string> {
  return invoke("read_clipboard_text");
}

/** Choose file… : the native open dialog; null when dismissed. */
export async function chooseFile(kind: "sqlite" | "pem" | "key" | "sql"): Promise<string | null> {
  return invoke("choose_file", { kind });
}

export interface WindowOpened {
  /** Database the window landed on ("main" for SQLite). */
  database: string;
  catalog: SchemaCatalog;
  /** "16.4" for Postgres, the SQLite library's "3.46.0"; null if unknown. */
  server_version: string | null;
  /** Which server a MySQL connection reached, as it says; null otherwise. */
  server_flavor?: "MySQL" | "MariaDB" | null;
  elapsed_ms: number;
  /**
   * True when `catalog` came from the on-disk cache; a `catalog-update` event
   * with this `open_seq` follows once the live catalog was checked.
   */
  cached: boolean;
  open_seq: number;
}

/**
 * Points a window at a connection, on `database` or the saved one, and returns
 * its schema. Calling it again on the same window switches it.
 */
export async function openWindow(
  windowId: string,
  connectionId: string,
  database?: string | null,
): Promise<WindowOpened> {
  return invoke("open_window", { windowId, connectionId, database: database ?? null });
}

/** Why a connection failed: core's error class, a one-line cause, the sheet field to mark. */
export interface ConnectExplanation {
  class: string;
  cause: string | null;
  field: string | null;
  /** `ssh_changed`: the bastion and both fingerprints. */
  host_keys?: HostKeys;
}

/** A changed SSH host key: the saved fingerprint and the one offered now. */
export interface HostKeys {
  host: string;
  port: number;
  saved: string;
  offered: string;
}

/** Forget saved key: true when the key shown was still the one saved (and is gone now). */
export async function forgetSshHostKey(host: string, port: number, fingerprint: string): Promise<boolean> {
  return invoke("forget_ssh_host_key", { host, port, fingerprint });
}

/** Undo of Forget saved key: false when the host has a key again by now. */
export async function restoreSshHostKey(host: string, port: number, fingerprint: string): Promise<boolean> {
  return invoke("restore_ssh_host_key", { host, port, fingerprint });
}

/** The key a first connect to this bastion trusted since the last call, if any. */
export async function takeTrustedHostKey(host: string, port: number): Promise<string | null> {
  return (await invoke<string | null>("take_trusted_host_key", { host, port })) ?? null;
}

export async function explainConnectError(
  error: string,
  target: { host: string; port: number; username: string; sshHost: string | null; cloudSql?: string | null },
): Promise<ConnectExplanation> {
  return invoke("explain_connect_error", { error, ...target });
}

/** A SQLite window's row counts, asked for once its catalog is shown. */
export async function tableCounts(windowId: string): Promise<TableCount[]> {
  return invoke("table_counts", { windowId });
}

/** Forgets a window and cancels its running queries. */
export async function closeWindow(windowId: string): Promise<void> {
  return invoke("close_window", { windowId });
}

export interface DatabaseInfo {
  name: string;
  /** Null when the user may not connect to it. */
  size_bytes: number | null;
}

/** Databases on the window's server; empty for SQLite. */
export async function listDatabases(windowId: string): Promise<DatabaseInfo[]> {
  return invoke("list_databases", { windowId });
}

/** Index details for tables whose catalog entry deferred them (Postgres). */
export async function tableIndexes(
  windowId: string,
  schema: string,
  tables: string[],
): Promise<TableIndexes[]> {
  return invoke("table_indexes", { windowId, schema, tables });
}

/** One client session on the server (`pg_stat_activity`), and our tab when it is one. */
export interface ServerSessionRow {
  pid: number;
  user: string | null;
  application: string;
  client: string | null;
  state: string | null;
  /** `Lock: relation`, `IO: DataFileRead`, … */
  wait: string | null;
  xact_secs: number | null;
  query_secs: number | null;
  state_secs: number | null;
  /** Null when this login may not read it. */
  query: string | null;
  blocked_by: number[];
  can_stop: boolean;
  rowkery_tag: string | null;
  tab: { window_id: string; tab_id: number } | null;
}

export interface HeldLock {
  table: string;
  mode: string;
}

export type StopKind = "cancel" | "end";

export type StopOutcome =
  | { status: "stopped"; gone: boolean }
  | { status: "held"; sql: string }
  | { status: "refused"; message: string };

/** The server's other sessions on the window's database (Postgres only). */
export async function listSessions(windowId: string): Promise<ServerSessionRow[]> {
  return invoke("list_sessions", { windowId });
}

/** The table locks session `pid` holds. */
export async function sessionLocks(windowId: string, pid: number): Promise<HeldLock[]> {
  return invoke("session_locks", { windowId, pid });
}

/** Cancels a session's query or ends it; safe mode may hold or refuse it. */
export async function stopSession(
  windowId: string,
  pid: number,
  kind: StopKind,
  confirmed: boolean,
): Promise<StopOutcome> {
  return invoke("stop_session", { windowId, pid, kind, confirmed });
}

/** Reloads a window's schema; unlike `openWindow`, its query tabs keep their sessions. */
export async function reloadWindowSchema(windowId: string): Promise<SchemaCatalog> {
  return invoke("reload_window_schema", { windowId });
}

/**
 * One message on a run's channel: JSON `columns` and `done` (src-tauri
 * `Frame`), and binary rows frames (an ArrayBuffer, `resultStore.ts`). JSON
 * `rows` frames are accepted too (tests, proofs' stubs).
 */
/** What a run waits for before it starts (`onWaiting`). */
export type WaitingFor = "connection" | "tab";

export type Frame =
  | { t: "columns"; query_id: number; columns: Column[] }
  | { t: "waiting"; query_id: number; waiting: boolean; tab?: boolean }
  | { t: "rows"; query_id: number; seq: number; rows: (Value | null)[][] }
  | ({ t: "done" } & DoneFrame);

export interface DoneFrame {
  query_id: number;
  status: "ok" | "error" | "cancelled" | "held";
  row_count: number;
  affected_rows: number | null;
  elapsed_ms: number;
  first_row_ms: number | null;
  frames: number;
  bytes?: number;
  error: string | null;
  sqlstate: string | null;
  error_position: number | null;
  /** The server's DETAIL and HINT lines, as psql prints them. */
  error_detail?: string | null;
  hold: SafetyHold | null;
  /** The run reached the most rows a tab holds and left the rest out. */
  capped?: boolean;
  /** The server's warnings, one per line. */
  warning?: string | null;
  /** Stopped without the server's answer: it may still finish the statement. */
  forced?: boolean;
}

export interface RunOptions {
  /** The user confirmed this run on a Confirm writes connection. */
  confirmed?: boolean;
  /**
   * Called once, when the first rows arrive while the query still runs, with
   * the result they are in. Its `rows` keep growing in place; read them with
   * `useResultRows`. A run whose done frame lands in the same task as its
   * rows (a small, fast result) never calls it.
   */
  onProgress?: (partial: QueryResultDto) => void;
  /**
   * Called with what the run waits for: "connection" when every connection
   * the saved connection may hold is busy, "tab" when the tab's own still is
   * (an earlier run, or a check after a sleep); `null` once it has one.
   */
  onWaiting?: (waiting: WaitingFor | null) => void;
}

const NULL_CELL: Value = { Null: null };

/**
 * Bytes per ms rows frames reach this webview at (Rust stamps `sent_at`);
 * the next run asks for frames that take about 8 ms to arrive.
 */
let bytesPerMs: number | null = null;

function measure(bytes: number, sentAtMs: number) {
  const ms = performance.timeOrigin + performance.now() - sentAtMs;
  // Below ~1 ms the clock can't tell; small frames say nothing about the rate.
  if (!(ms > 1) || bytes < 4096) return;
  const rate = bytes / ms;
  bytesPerMs = bytesPerMs === null ? rate : bytesPerMs * 0.7 + rate * 0.3;
}

/**
 * Runs `sql` in a window's query tab. Rows stream over a channel as the
 * database sends them (no polling, no deadline) into the result's
 * `ResultRows`; the promise resolves with the result when the done frame
 * arrives, or with `hold` when safe mode stopped it. Cancel with `cancelQuery`.
 */
export function runQuery(
  windowId: string,
  tabId: number,
  sql: string,
  opts: RunOptions | boolean = {},
): Promise<QueryResultDto> {
  const { confirmed = false, onProgress, onWaiting } = typeof opts === "boolean" ? { confirmed: opts } : opts;
  return stream<number>(
    "run_query",
    // Every row the query returns (up to the cap a tab holds), never a cursor page.
    { windowId, tabId, sql, confirmed, page: null },
    onProgress,
    onWaiting,
  ).then(([result]) => result);
}

/** A table tab's browse: which table, filtered, sorted and paged how. */
export interface BrowseRequest extends BrowseOptions {
  engine: string;
  schema: string;
  table: string;
}

/**
 * Browses a table in one call: core builds the `SELECT` and runs it in the
 * tab (no `browse_table_sql` round trip first). Resolves with the result and
 * the SQL it ran.
 */
export function browseTable(
  windowId: string,
  tabId: number,
  browse: BrowseRequest,
  onProgress?: RunOptions["onProgress"],
  onWaiting?: RunOptions["onWaiting"],
): Promise<QueryResultDto & { sql: string }> {
  return stream<{ query_id: number; sql: string }>(
    "browse_table",
    {
      windowId,
      tabId,
      engine: browse.engine,
      schema: browse.schema,
      table: browse.table,
      columns: browse.columns?.length ? browse.columns : null,
      filter: browse.filter ?? null,
      order: browse.order ?? null,
      limit: browse.limit ?? null,
      offset: browse.offset ?? null,
      key: browse.key ?? null,
      after: browse.after ?? null,
    },
    onProgress,
    onWaiting,
  ).then(([result, started]) => ({ ...result, sql: started.sql }));
}

/**
 * Each tab's streaming run (or export), to give up on: Force stop ends a run
 * whose done frame never comes (`abandonRun`). Keyed by window and tab.
 */
const pendingRuns = new Map<string, (e: unknown) => void>();

function runKey(args: Record<string, unknown>): string {
  return `${String(args.windowId)}/${String(args.tabId)}`;
}

/** Tracks a run until it settles: `fail` rejects it unless it ended already. */
function track(args: Record<string, unknown>, reject: (e: unknown) => void) {
  const key = runKey(args);
  let open = true;
  const close = () => {
    open = false;
    if (pendingRuns.get(key) === fail) pendingRuns.delete(key);
  };
  const fail = (e: unknown) => {
    if (!open) return;
    close();
    reject(e);
  };
  pendingRuns.set(key, fail);
  return { fail, close, isOpen: () => open };
}

/**
 * The tab's run still waiting on its done frame, as a function that gives up
 * on it (its promise rejects with `why`); undefined when none is. Force stop
 * takes it before asking core, and calls it if core's stop never reports back.
 */
export function abandonRun(windowId: string, tabId: number): ((why: string) => void) | undefined {
  const fail = pendingRuns.get(runKey({ windowId, tabId }));
  return fail && ((why) => fail(new Error(why)));
}

/**
 * A run the webview gave up on by itself (a frame it couldn't read): core
 * still runs it and holds the tab's session, so ask core to stop it, or the
 * tab's next run would wait behind it.
 */
function stopOrphan(args: Record<string, unknown>) {
  if (typeof args.windowId !== "string" || typeof args.tabId !== "number") return;
  invoke("cancel_query", { windowId: args.windowId, tabId: args.tabId }).catch(() => {});
}

/** Runs a streaming command; resolves on its done frame with what `invoke` returned. */
function stream<Started>(
  command: string,
  args: Record<string, unknown>,
  onProgress: RunOptions["onProgress"],
  onWaiting?: RunOptions["onWaiting"],
): Promise<[QueryResultDto, Started]> {
  const result: QueryResultDto = {
    columns: [],
    rows: new ResultRows(),
    row_count: 0,
    elapsed_ms: 0,
    error: null,
    cancelled: false,
  };
  let started: Started | undefined;
  let finished: QueryResultDto | undefined;
  return new Promise((resolve, reject) => {
    const run = track(args, (e) => {
      settled = true;
      if (scheduled) cancelAnimationFrame(scheduled);
      reject(e);
    });
    // Frames can beat the invoke's reply: resolve once both are in.
    const settle = () => {
      if (finished && started !== undefined && run.isOpen()) {
        run.close();
        resolve([finished, started]);
      }
    };
    let settled = false;
    let jsonRows = false;
    let progressed = false;
    let scheduled = 0;
    const progress = () => {
      scheduled = 0;
      if (settled || progressed) return;
      progressed = true;
      onProgress?.(result);
    };
    const gotRows = () => {
      // Next frame: a done frame right behind the rows makes it one result.
      if (onProgress && !progressed && !scheduled) scheduled = requestAnimationFrame(progress);
    };
    const channel = new Channel<Frame | ArrayBuffer>();
    // A frame this can't read fails the run, rather than leave it waiting on a done it dropped.
    channel.onmessage = (frame) => {
      try {
        onFrame(frame);
      } catch (e) {
        if (!run.isOpen()) return;
        stopOrphan(args);
        run.fail(new Error(`Couldn't read the results: ${e instanceof Error ? e.message : String(e)}`));
      }
    };
    const onFrame = (frame: Frame | ArrayBuffer) => {
      if (settled) return;
      if (frame instanceof ArrayBuffer) {
        const header = result.rows.appendFrame(frame);
        measure(frame.byteLength, header.sentAtMs);
        gotRows();
        return;
      }
      switch (frame.t) {
        case "columns":
          result.columns = frame.columns;
          return;
        case "waiting":
          onWaiting?.(frame.waiting ? (frame.tab ? "tab" : "connection") : null);
          return;
        case "rows":
          jsonRows = true;
          result.rows.appendValues(
            frame.rows.map((row) => row.map((cell) => (cell === null ? NULL_CELL : cell))),
          );
          gotRows();
          return;
        case "done":
          settled = true;
          if (scheduled) cancelAnimationFrame(scheduled);
          // Rows that came as JSON (no binary frames, so no core profiles): summarized once, here.
          if (jsonRows && !result.rows.profiles) result.rows.setProfiles(summarizeRows(result.columns, result.rows));
          finished = {
            ...result,
            row_count: frame.status === "ok" ? frame.row_count : result.rows.length,
            elapsed_ms: frame.elapsed_ms,
            error: frame.error,
            cancelled: frame.status === "cancelled",
            hold: frame.hold,
            affected_rows: frame.affected_rows,
            first_row_ms: frame.first_row_ms,
            frames: frame.frames,
            sqlstate: frame.sqlstate,
            error_position: frame.error_position,
            error_detail: frame.error_detail ?? null,
            capped: frame.capped ?? false,
            warning: frame.warning ?? null,
            forced: frame.forced ?? false,
          };
          settle();
      }
    };
    invoke<Started>(command, { ...args, hintBytesPerMs: bytesPerMs, onFrame: channel }).then(
      (value) => {
        started = value;
        settle();
      },
      run.fail,
    );
  });
}

/** A query tab whose session may hold the user's open transaction. */
export interface OpenTransaction {
  window_id: string;
  tab_id: number;
}

/**
 * The query tabs, in every window, whose open transaction a re-point or a
 * new safe mode would roll back. `held`: only a tab surely in one, not one
 * running a write outside one (which closing the tab cancels).
 */
export async function openTransactions(held = false): Promise<OpenTransaction[]> {
  return invoke("open_transactions", { held });
}

/** How an export or a copy-all ended (src-tauri `ExportFrame::Done`). */
export interface ExportDone {
  rows: number;
  error: string | null;
  cancelled: boolean;
  /** The file written (exports). */
  path: string | null;
}

type ExportFrame = { t: "progress"; rows: number } | ({ t: "done" } & ExportDone);

/** Runs an export command; resolves on its done frame (null: nothing started). */
function exportStream(
  command: string,
  args: Record<string, unknown>,
  onProgress?: (rows: number) => void,
): Promise<ExportDone | null> {
  return new Promise((resolve, reject) => {
    const run = track(args, reject);
    let done: ExportDone | null = null;
    let started: boolean | null = null;
    const settle = () => {
      if (!run.isOpen()) return;
      if (started === false) resolve(null);
      else if (started && done) resolve(done);
      else return;
      run.close();
    };
    const channel = new Channel<ExportFrame>();
    channel.onmessage = (frame) => {
      if (!run.isOpen()) return;
      try {
        if (frame.t === "progress") onProgress?.(frame.rows);
        else {
          const { t: _t, ...rest } = frame;
          done = rest;
          settle();
        }
      } catch (e) {
        stopOrphan(args);
        run.fail(e);
      }
    };
    invoke<number | null>(command, { ...args, onFrame: channel }).then((id) => {
      started = id !== null;
      settle();
    }, run.fail);
  });
}

/**
 * Export…: the native save dialog asks where (CSV, TSV, JSON or SQL INSERT by
 * extension), then core runs `sql` whole in the tab and writes the file.
 * Resolves null when the dialog was dismissed. `schema` / `table` name the
 * INSERT target.
 */
export function exportResults(
  windowId: string,
  tabId: number,
  req: { sql: string; engine: string; schema: string; table: string },
  onProgress?: (rows: number) => void,
): Promise<ExportDone | null> {
  return exportStream("export_results", { windowId, tabId, ...req }, onProgress);
}

/** Copy all results: core runs `sql` whole and puts it on the clipboard. */
export function copyAllResults(
  windowId: string,
  tabId: number,
  sql: string,
  format: "csv" | "tsv",
  onProgress?: (rows: number) => void,
): Promise<ExportDone> {
  return exportStream("copy_all_results", { windowId, tabId, sql, format }, onProgress).then(
    (d) => d ?? { rows: 0, error: null, cancelled: true, path: null },
  );
}

/** One foreign key for Quick Look to follow (src-tauri `follow_keys`). */
export interface FollowLookup {
  schema: string;
  table: string;
  column: string;
  value: Value;
}

/** The row a key points at, or null where nothing matched. */
export interface FollowRow {
  columns: Column[];
  row: (Value | null)[];
}

/** Follows several keys at once on the window's Quick Look session. */
export async function followKeys(windowId: string, lookups: FollowLookup[]): Promise<(FollowRow | null)[]> {
  return invoke("follow_keys", { windowId, lookups });
}

/**
 * Hover prefetch: the first page of the browse a click on the row would run,
 * read on the window's prefetch session (the click then continues its
 * cursor). Resolves true once cached; false when cancelled or skipped.
 */
export async function prefetchTable(windowId: string, browse: BrowseRequest): Promise<boolean> {
  return invoke("prefetch_table", {
    windowId,
    engine: browse.engine,
    schema: browse.schema,
    table: browse.table,
    columns: browse.columns?.length ? browse.columns : null,
    filter: browse.filter ?? null,
    order: browse.order ?? null,
    limit: browse.limit ?? null,
    key: browse.key ?? null,
  });
}

/** The pointer left the row: cancels the prefetch in flight. */
export async function cancelPrefetch(windowId: string): Promise<void> {
  return invoke("cancel_prefetch", { windowId });
}

/**
 * Quick Look's Incoming: per lookup, how many rows of `schema.table` have
 * `column = value`, counted no further than `INCOMING_CAP + 1` (null where
 * the value can't be matched). Runs on the window's Quick Look session.
 */
export async function countIncoming(windowId: string, lookups: FollowLookup[]): Promise<(number | null)[]> {
  return invoke("count_incoming", { windowId, lookups });
}

/** The table staged edits go to: its columns' catalog types and its key. */
export interface EditTable {
  schema: string;
  table: string;
  columns: { name: string; type_name: string }[];
  /** The primary key's columns, or `["rowid"]` for a SQLite table without one. */
  key: string[];
}

export interface CellValue {
  column: string;
  value: Value | null;
}

/** One staged row change; columns an insert leaves out get their DEFAULT. */
export type RowChange =
  | { op: "insert"; values: CellValue[] }
  | { op: "update"; key: CellValue[]; set: CellValue[] }
  | { op: "delete"; key: CellValue[] };

export interface RowStatement {
  verb: "insert" | "update" | "delete";
  sql: string;
  target: string;
  /** `id = 3` for an UPDATE or DELETE. */
  predicate: string | null;
}

/** What Review SQL shows: the statements and the `BEGIN; … COMMIT;` text. */
export interface ReviewedChanges {
  statements: RowStatement[];
  sql: string;
}

export type ApplyOutcome =
  | { status: "committed"; inserted: number; updated: number; deleted: number; elapsed_ms: number }
  /** Confirm writes (`confirm`) or Read-only (`refuse`): nothing ran. */
  | { status: "held"; hold: SafetyHold; sql: string }
  /**
   * Nothing was kept; `index` and `statement` name the row at fault. With
   * `unknown`, the connection dropped during COMMIT and it may have been.
   */
  | {
      status: "rolled_back";
      index: number | null;
      statement: string | null;
      rows: number | null;
      message: string;
      unknown?: boolean;
      /**
       * Every statement ran as it should, but cascades and triggers also
       * wrote these rows, so it stopped before COMMIT. Sent back as `reach`,
       * it commits if the counts are the same.
       */
      reach?: Reach;
      elapsed_ms: number;
    };

/** The statements staged edits become (`build_row_changes` in core). */
/** The statement only reads (core's `plain_read`): ⌘R may run it again. */
export async function readsOnly(engine: string, sql: string): Promise<boolean> {
  return invoke("reads_only", { engine, sql });
}

export async function reviewChanges(engine: string, table: EditTable, changes: RowChange[]): Promise<ReviewedChanges> {
  return invoke("review_changes", { engine, table, changes });
}

/**
 * Commits staged edits as one transaction on the tab's session. Every
 * statement must change exactly one row or nothing is kept. On Confirm
 * writes the first call is held; `confirmed` is the held `sql`, so only
 * what the user saw runs.
 */
export async function applyChanges(
  windowId: string,
  /** The connection the edits were staged on: core refuses when the window has moved off it. */
  connectionId: string,
  tabId: number,
  table: EditTable,
  changes: RowChange[],
  confirmed?: string,
  /** The other tables' rows the user chose to commit too. */
  reach?: Reach,
): Promise<ApplyOutcome> {
  // One commit per tab at a time: a second would run the same INSERTs again.
  const key = `${windowId}:${tabId}`;
  if (applying.has(key)) throw new Error("A commit is already running in this tab");
  applying.add(key);
  try {
    return await invoke("apply_changes", { windowId, connectionId, tabId, table, changes, confirmed: confirmed ?? null, reach: reach ?? null });
  } finally {
    applying.delete(key);
  }
}
const applying = new Set<string>();

/** The top of a CSV file, as core read it (`rowkery_core::import::CsvPreview`). */
export interface CsvPreview {
  file_name: string;
  /** `,`, `;`, `|` or a tab. */
  delimiter: string;
  /** The first records, the header (when there is one) first. */
  rows: string[][];
  /** Every record in the file, the first row included. */
  records: number;
}

/** An import as the panel asks for it (`rowkery_core::import::ImportSpec`). */
export interface ImportSpec {
  path: string;
  schema: string;
  table: string;
  delimiter: string;
  header: boolean;
  columns: { field: number; column: string }[];
  on_conflict: "stop" | "skip" | "update";
  empty: "null" | "text";
}

export type ImportOutcome =
  | { status: "imported"; inserted: number; updated: number; skipped: number; elapsed_ms: number }
  /** Rolled back: nothing was written. */
  | { status: "cancelled" }
  | { status: "failed"; message: string }
  /** Read-only: nothing ran. */
  | { status: "refused" };

/** Import CSV…'s file: the native open dialog; null when dismissed. */
export async function chooseCsv(): Promise<string | null> {
  return invoke("choose_csv");
}

export async function previewCsv(path: string): Promise<CsvPreview> {
  return invoke("preview_csv", { path });
}

/**
 * Imports a CSV file into a table in one transaction on a connection of its
 * own (core streams the file; no row passes through here). `onProgress`
 * hears the rows sent, at most every 100 ms.
 */
export async function importCsv(
  windowId: string,
  spec: ImportSpec,
  onProgress: (rows: number) => void,
): Promise<ImportOutcome> {
  const channel = new Channel<{ rows: number }>();
  channel.onmessage = (frame) => onProgress(frame.rows);
  return invoke("import_csv", { windowId, spec, onProgress: channel });
}

/** Cancel and roll back the window's running import. */
export async function cancelImport(windowId: string): Promise<void> {
  return invoke("cancel_import", { windowId });
}

/** Incoming counts stop one past this: Quick Look prints `100+`. */
export const INCOMING_CAP = 100;

/** A `rowkery://` link from a view in the chat, read from the activity log (open_link.rs). */
export type OpenLink =
  | { kind: "sql"; connection: string; database: string | null; sql: string }
  | { kind: "proposal"; id: string }
  | { kind: "decided" }
  | { kind: "gone" }
  | { kind: "refused" };

/** The link waiting since the OS handed it over (`open-link`), if any; taking it clears it. */
export async function takeOpenLink(): Promise<OpenLink | null> {
  return invoke("take_open_link");
}

/**
 * Checks the window's idle sessions and replaces dead ones in the background
 * (returns at once). Called when the webview regains focus: the closest thing
 * to a wake-from-sleep signal.
 */
export async function pingIdle(windowId: string): Promise<void> {
  return invoke("ping_idle", { windowId });
}

/** Cancels the tab's query, if any, and closes the connection it kept open. */
export async function closeQueryTab(windowId: string, tabId: number): Promise<void> {
  return invoke("close_query_tab", { windowId, tabId });
}

/** One step of a plan (`rowkery_core::plan::PlanStep`). */
export interface PlanStep {
  depth: number;
  /** `Seq Scan`, `Hash Join`, `Scan` (SQLite). */
  kind: string;
  schema: string | null;
  table: string | null;
  alias: string | null;
  index: string | null;
  /** `by placed_at`, `left`, a CTE's name. */
  note: string | null;
  /** Per loop, as Postgres reports both. */
  expectedRows: number | null;
  actualRows: number | null;
  loops: number | null;
  /** Time in this step itself over all loops (timed plans). */
  ownMs: number | null;
  ownCost: number | null;
  /** How many times off the row guess was, when it's worth a tag. */
  miss: number | null;
  details: { label: string; value: string }[];
}

export interface PlanHint {
  text: string;
  /** To copy: an index, ANALYZE, a SET. Never run for you. */
  sql: string | null;
  step: number | null;
}

export interface QueryPlan {
  steps: PlanStep[];
  timed: boolean;
  executionMs: number | null;
  planningMs: number | null;
  rows: number | null;
  slowest: number | null;
  hint: PlanHint | null;
}

export type ExplainOutcome =
  | { kind: "plan"; plan: QueryPlan; elapsed_ms: number }
  | { kind: "held"; hold: SafetyHold }
  | { kind: "cancelled" };

/**
 * ⌘E: the plan of `sql` (one statement) on the tab's session. An estimate
 * runs nothing; `timed` runs it with ANALYZE, and a write goes through safe
 * mode (`confirmed`) and is rolled back. The tab's Cancel stops it.
 */
export async function explainStatement(
  windowId: string,
  tabId: number,
  sql: string,
  timed: boolean,
  confirmed = false,
): Promise<ExplainOutcome> {
  return invoke("explain_statement", { windowId, tabId, sql, timed, confirmed });
}

/**
 * Cancels the tab's query. Core stops it outright if the server hasn't
 * ended it 3 s later; calling again (Force stop) stops it at once.
 */
export async function cancelQuery(windowId: string, tabId: number): Promise<void> {
  return invoke("cancel_query", { windowId, tabId });
}

/**
 * The SQL line's exact count: `SELECT count(*)` with the tab's WHERE, on a
 * session of its own. Null when cancelled (`cancelCount`).
 */
export async function countRows(
  windowId: string,
  engine: EngineKind,
  schema: string,
  table: string,
  filter: string | null,
): Promise<number | null> {
  return invoke("count_rows", { windowId, engine, schema, table, filter });
}

export async function cancelCount(windowId: string): Promise<void> {
  return invoke("cancel_count", { windowId });
}

/** Stops every running query in every window without waiting for the servers. */
export async function stopAllQueries(): Promise<void> {
  return invoke("stop_all_queries");
}

/** What a table tab shows besides the table itself. */
export interface BrowseOptions {
  /** The columns to select, in order; empty or unset selects `*`. */
  columns?: string[];
  /** The body of a `WHERE`; the core wraps it in parentheses. */
  filter?: string;
  order?: { column: string; desc: boolean }[];
  limit?: number;
  /** Rows already loaded: the next page skips them when it can't use `after`. */
  offset?: number;
  /** The primary key: pages order by it last and continue after `after`. */
  key?: string[];
  /** The last loaded row's sort and key cells by column name; the next page starts after it. */
  after?: Record<string, Value>;
}

export async function browseTableSql(
  engine: string,
  schema: string,
  table: string,
  opts: BrowseOptions = {},
): Promise<string> {
  return invoke("browse_table_sql", {
    engine,
    schema,
    table,
    columns: opts.columns?.length ? opts.columns : null,
    filter: opts.filter ?? null,
    order: opts.order ?? null,
    limit: opts.limit ?? null,
    offset: opts.offset ?? null,
    key: opts.key ?? null,
    after: opts.after ?? null,
  });
}

export const TEST_PG_CONNECTION: ConnectionRecord = {
  kind: "postgres",
  id: "pg-docker-test",
  name: "Docker Postgres",
  host: "127.0.0.1",
  port: 54329,
  database: "rowkery",
  username: "rowkery",
  ssl_mode: "disable",
};

export const TEST_PG_SECRETS: ConnectionSecrets = {
  db_password: "rowkery",
};

/** One kind of statement in a SQL file (core `sql_file::KindCount`). */
export interface SqlFileKind {
  /** `CREATE TABLE`, `COPY`, `DELETE without WHERE`… */
  label: string;
  count: number;
  destructive: boolean;
}

/** What Run SQL file read in a file before running anything (core `sql_file::Scan`). */
export interface SqlFileScan {
  bytes: number;
  /** `pg_dump 16.4` or `sqlite3 .dump`, when the file says. */
  source: string | null;
  statements: number;
  kinds: SqlFileKind[];
  copy_rows: number;
  writes: boolean;
  /** Set when the file can't run in one transaction: the first statement that says so. */
  per_statement: { line: number; reason: string } | null;
  /** Set when Rowkery won't run the file at all. */
  refused: { line: number | null; message: string } | null;
}

export interface SqlFileProgress {
  done: number;
  line: number;
  current: string;
  bytes: number;
  rows: number;
  /** COMMIT is sent: a stop now may or may not save the file. */
  committing: boolean;
}

export interface SqlFileFailure {
  line: number | null;
  statement: string;
  message: string;
}

/** How a run ended (core `sql_file::RunReport`). */
export interface SqlFileReport {
  done: number;
  rows: number;
  elapsed_ms: number;
  failed: SqlFileFailure | null;
  errors: number;
  first_error: SqlFileFailure | null;
  cancelled: boolean;
  rolled_back: boolean;
  /** Per statement: of `done`, those rolled back with the file's own open transaction. */
  lost: number;
  /** Set by the panel, never by core: the run's answer never came, so what it did is unknown. */
  unknown?: boolean;
}

type SqlFileFrame = { t: "read"; bytes: number } | ({ t: "progress" } & SqlFileProgress);

/** Reads the file without running it; core keeps the scan for `runSqlFile`. */
export function scanSqlFile(
  windowId: string,
  path: string,
  engine: string,
  onRead?: (bytes: number) => void,
): Promise<SqlFileScan> {
  const channel = new Channel<SqlFileFrame>();
  channel.onmessage = (f) => {
    if (f.t === "read") onRead?.(f.bytes);
  };
  return invoke("scan_sql_file", { windowId, path, engine, onFrame: channel });
}

/** Runs the file this window last scanned; `confirmed` is the panel's Run. */
export function runSqlFile(
  windowId: string,
  options: { wholeFile: boolean; keepGoing: boolean },
  onProgress?: (p: SqlFileProgress) => void,
): Promise<SqlFileReport> {
  const channel = new Channel<SqlFileFrame>();
  channel.onmessage = (f) => {
    if (f.t === "progress") {
      const { t: _t, ...p } = f;
      onProgress?.(p);
    }
  };
  return invoke("run_sql_file", { windowId, ...options, confirmed: true, onFrame: channel });
}

/** Stops the window's scan or run (a run rolls back). */
export function cancelSqlFile(windowId: string): Promise<void> {
  return invoke("cancel_sql_file", { windowId });
}

/** The panel closed: core drops its scan. */
export function forgetSqlFile(windowId: string): Promise<void> {
  return invoke("forget_sql_file", { windowId });
}

/** Database health (`rowkery_core::health`), for the Health tab. */
export type HealthCheckKind =
  | "ids_running_out"
  | "transaction_age"
  | "replication_slots"
  | "unused_indexes"
  | "duplicate_indexes"
  | "foreign_keys_without_index"
  | "dead_rows"
  | "never_analyzed"
  | "long_transactions"
  | "free_pages";

export type HealthSeverity = "soon" | "waste" | "slow" | "upkeep" | "tidy";

export type HealthDetail =
  | { kind: "ids_running_out"; type_name: string; used: number; max: number; days_left: number | null }
  | { kind: "transaction_age"; age: number; limit: number }
  | { kind: "replication_slot"; slot_type: string; wal_bytes: number }
  | { kind: "unused_index" }
  | { kind: "duplicate_index"; covered_by: string }
  | { kind: "foreign_key_without_index"; constraint: string; columns: string[]; parent_schema: string | null; parent_table: string; rows: number | null }
  | { kind: "dead_rows"; dead: number; live: number; vacuumed_secs_ago: number | null }
  | { kind: "never_analyzed"; rows: number | null }
  | { kind: "long_transaction"; pid: number; user: string | null; idle_secs: number; xact_secs: number | null }
  | { kind: "free_pages"; free_bytes: number; file_bytes: number };

export interface HealthItem {
  schema: string | null;
  table: string | null;
  name: string | null;
  bytes: number | null;
  detail: HealthDetail;
  /** SQL that fixes it; Health never runs it. */
  fix: string | null;
}

export type HealthCheck = {
  check: HealthCheckKind;
  severity: HealthSeverity;
  /** How far to trust what it found. */
  trust: string;
} & (
  | { state: "fine" }
  | { state: "found"; items: HealthItem[] }
  | { state: "needs_role"; role: string }
  | { state: "unavailable"; message: string }
);

export interface SlowQuery {
  query: string;
  user: string | null;
  calls: number;
  total_ms: number;
  mean_ms: number;
  rows: number;
  /** Share of the database's query time, 0 to 1. */
  share: number;
}

export type SlowQueries =
  | { state: "ranked"; queries: SlowQuery[]; partial: boolean }
  | { state: "off"; loaded: boolean }
  | { state: "needs_role"; role: string }
  | { state: "unavailable"; message: string }
  | { state: "none" };

export interface HealthReport {
  database: string;
  server: string;
  size: { total_bytes: number; table_bytes: number | null; index_bytes: number | null } | null;
  cache_hit: number | null;
  connections: { used: number; max: number; active: number } | null;
  /** Unix seconds. */
  stats_since: number | null;
  transaction_age: number | null;
  checks: HealthCheck[];
  slow_queries: SlowQueries;
}

/** One read of the window's database health (catalog and statistics only). */
export async function databaseHealth(windowId: string): Promise<HealthReport> {
  return invoke("database_health", { windowId });
}

/** A recording's tables, rows and state, as rowkery-core `recording.rs` and rowkery-bridge `recording.rs` send them. */
export interface RecordedTable {
  schema: string;
  name: string;
  columns: { name: string; type_name: string }[];
  /** Which of `columns` tell one row from another; empty without a key. */
  key: number[];
  state:
    | { kind: "compared" | "created" | "dropped" | "emptied" | "rebuilt" | "at_stop" }
    | { kind: "unread"; message: string };
  /** Rows written that aren't listed. */
  more: number;
  more_removed: boolean;
  /** The most rows that may have come and gone without being seen. */
  unseen: number;
  row_security: boolean;
}

export interface RecordedChange {
  /** Its place in the report's `tables`. */
  table: number;
  kind: "added" | "changed" | "removed" | "came_and_went";
  row: (string | null)[];
  was: { column: number; value: string | null }[];
}

export interface RecordingReport {
  tables: RecordedTable[];
  moments: { at_ms: number; changes: RecordedChange[] }[];
  /** The list reached its limits: what was written later is only counted. */
  full: boolean;
}

export interface RecordingState {
  id: number;
  phase: "recording" | "reading" | "checking" | "done";
  ended: { kind: "stopped" | "time_limit" } | { kind: "lost"; message: string } | null;
  elapsed_ms: number;
  limit_ms: number;
  revision: number;
  /** null when the caller has this revision. */
  report: RecordingReport | null;
}

/** Records what other programs write to the window's database; resolves once it is recording. */
export async function startRecording(windowId: string): Promise<void> {
  return invoke("start_recording", { windowId });
}

export async function stopRecording(windowId: string): Promise<void> {
  return invoke("stop_recording", { windowId });
}

/** How the window's recording is going; its rows come along unless `seen` is their revision. */
export async function recording(windowId: string, seen: number | null): Promise<RecordingState | null> {
  return invoke("recording", { windowId, seen });
}
