import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EditTarget, GridEditing, RowEditState } from "./gridTypes";
import {
  cellId,
  isInside,
  isKeyCell,
  jsonValue,
  keyReader,
  openableColumns,
  OpenedRows,
  scanFor,
  viewCells,
  type JsonGroup,
  type KeyScan,
  type ViewCell,
} from "./jsonColumns";
import type { GridMarks, RerunMarks } from "./rerun";
import { showToast } from "./notify";
import { ResultRows, useResultRows, valueText } from "./resultStore";
import { cycleSort, isNumericType, setSortDirection, sortedOrder, type SortKey } from "./tableSort";
import type { Column, QueryResultDto, Value } from "./types";

/** One slice of reading keys: well inside a frame (as Find's). */
const SLICE_MS = 8;
/** No rows for this long: the result is all in, as far as dropping a key it doesn't have goes. */
const QUIET_MS = 300;
/** While rows stream in, sorting by a key takes at most about a tenth of the time. */
const SORT_REST = 10;
const EMPTY = new ResultRows();
const NO_COLUMNS: Column[] = [];
const NO_GROUPS: JsonGroup[] = [];

/** What the grid needs to know of the columns it is given, by index. */
export interface JsonView {
  cells: readonly ViewCell[];
  /** Sorted by keys, named by `cellId`. */
  sort: SortKey[];
  onSort: (id: string, secondary: boolean) => void;
  onSortColumn: (id: string, desc: boolean | null) => void;
  /** Opens or closes an object's keys. */
  toggle: (id: string) => void;
  /** Row `r` as the result has it, staged edits in: Quick Look, and copying a row. */
  whole: (r: number) => { columns: Column[]; row: Value[]; edit?: RowEditState; was?: ReadonlyMap<number, string | null> };
  /** The result's own value under a cell: what its editor starts with. */
  cell: (target: EditTarget, col: number) => Value | null;
}

interface Input {
  /** Whose opened columns these are; each tab keeps its own while the app runs. */
  tab: string;
  result: QueryResultDto | null;
  editing: GridEditing | null | undefined;
  importRows: (Value | null | undefined)[][] | null | undefined;
  moved: RerunMarks | null | undefined;
  hidden: ReadonlySet<string> | null | undefined;
  hiddenGrips: { before: number; names: string[] }[] | undefined;
}

/** What each key shows of a value that isn't in the rows. Undefined (DEFAULT) stays it. */
function keysOfValue(v: Value | null | undefined): (cell: ViewCell) => Value | null | undefined {
  if (v === undefined) return () => undefined;
  const read = keyReader(!v || "Null" in v ? null : valueText(v));
  return (cell) => {
    const raw = read(cell);
    return raw === undefined ? { Text: "" } : raw === "null" ? null : jsonValue(raw);
  };
}

/** A row of whole values as the shown columns, each value read once. */
function openRow(row: readonly (Value | null | undefined)[], cells: readonly ViewCell[]) {
  const read = new Map<number, ReturnType<typeof keysOfValue>>();
  return cells.map((c) => {
    if (!isKeyCell(c)) return row[c.src];
    if (!read.has(c.src)) read.set(c.src, keysOfValue(row[c.src]));
    return read.get(c.src)!(c);
  });
}

/**
 * The grid's result with its opened json columns in place (jsonColumns.ts):
 * rows, edits, marks and the import's preview all follow, and what goes back
 * out names the result's own rows and columns. `json` is null, and all else
 * passes through as it came, while nothing can open.
 */
export function useJsonColumns(o: Input) {
  const raw = o.result?.rows ?? EMPTY;
  const columns = o.result?.columns ?? NO_COLUMNS;
  const rowCount = useResultRows(raw);

  const probed = Math.min(rowCount, 50);
  const can = useMemo(
    // A hidden column stays shut: its keys would tell what is in it.
    () => openableColumns(columns, raw).map((ok, c) => (ok && !o.hidden?.has(columns[c]!.name) ? "1" : "0")).join(""),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, raw, probed, o.hidden],
  );
  // The same array until it differs: a page added below leaves the columns, and the selection, as they are.
  const openable = useMemo(() => [...can].map((x) => x === "1"), [can]);
  const canOpen = openable.includes(true);

  const shape = useMemo(() => `${o.tab}\0${columns.map((c) => `${c.name} ${c.type_name}`).join("\0")}`, [o.tab, columns]);
  const [opened, setOpened] = useState<Record<string, JsonGroup[]>>({});
  const groups = opened[shape] ?? NO_GROUPS;
  const [sorts, setSorts] = useState<Record<string, SortKey[]>>({});

  // Reading the keys: the shown result's scans only, so no other rows are held.
  const scans = useRef<{ shape: string; byId: Map<string, KeyScan> }>({ shape: "", byId: new Map() });
  const source = raw.source;
  const readKeys = useCallback(
    (id: string): { scan: KeyScan; done: boolean } => {
      if (scans.current.shape !== shape) scans.current = { shape, byId: new Map() };
      const { byId } = scans.current;
      let scan = byId.get(id);
      if (!scan || !source.startsWith(scan.rows)) byId.set(id, (scan = scanFor(id, source)));
      return { scan, done: scan.read(source, performance.now() + SLICE_MS) };
    },
    [shape, source],
  );
  useEffect(() => {
    if (!groups.length) {
      scans.current.byId.clear();
      return;
    }
    let timer = 0;
    const slice = (settled: boolean) => {
      let more = false;
      const next = groups.map((g) => {
        const { scan, done } = readKeys(g.id);
        if (!done) more = true;
        const now = scan.group(g.id, g, done && settled);
        return JSON.stringify(now) === JSON.stringify(g) ? g : now;
      });
      if (next.some((g, i) => g !== groups[i])) setOpened((all) => ({ ...all, [shape]: next }));
      else if (more) timer = window.setTimeout(slice, 0, false);
      else if (!settled) timer = window.setTimeout(slice, QUIET_MS, true);
    };
    slice(false);
    return () => window.clearTimeout(timer);
  }, [groups, readKeys, rowCount, shape]);

  const toggle = useCallback(
    (id: string) => {
      // Read before the state changes: the columns open with their keys in.
      const { scan, done } = readKeys(id);
      setOpened((all) => {
        const now = all[shape] ?? NO_GROUPS;
        const open = now.some((g) => g.id === id);
        return { ...all, [shape]: open ? now.filter((g) => !isInside(g.id, id)) : [...now, scan.group(id, null, done)] };
      });
    },
    [readKeys, shape],
  );

  const noteKeys = useCallback(
    (src: number, whole: string) => {
      const next = groups.map((g) => {
        if (!isInside(g.id, JSON.stringify([src]))) return g;
        const { scan } = readKeys(g.id);
        scan.add(whole);
        return scan.group(g.id, g, false);
      });
      setOpened((all) => ({ ...all, [shape]: next }));
    },
    [groups, readKeys, shape],
  );

  const view = useMemo(() => viewCells(columns, openable, new Map(groups.map((g) => [g.id, g]))), [columns, openable, groups]);
  const { cells } = view;
  const open = cells.some(isKeyCell);

  // Sorted by a key: the loaded rows only, here.
  const sort = useMemo(
    () => (open ? (sorts[shape] ?? []).filter((k) => cells.some((c) => cellId(c) === k.column)) : []),
    [open, sorts, shape, cells],
  );
  const [resort, setResort] = useState(0);
  const lastSort = useRef({ end: 0, ms: 0 });
  const sorted = useMemo(() => {
    if (!sort.length) return raw;
    const began = performance.now();
    const rows = new OpenedRows(raw, cells);
    const keys = sort.map((k) => {
      const col = cells.findIndex((c) => cellId(c) === k.column);
      return { col, desc: k.desc, numeric: isNumericType(view.columns[col]!.type_name) };
    });
    const out = ResultRows.ordered(raw, sortedOrder((r, c) => rows.get(r, c), raw.length, keys));
    const end = performance.now();
    lastSort.current = { end, ms: end - began };
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw, resort, sort, cells, view]);
  // Rows that streamed in since wait for the next sort: one for every frame would hold the page.
  useEffect(() => {
    if (!sort.length || sorted.length >= rowCount) return;
    const { end, ms } = lastSort.current;
    const t = window.setTimeout(() => setResort((n) => n + 1), Math.max(0, end + ms * SORT_REST - performance.now()));
    return () => window.clearTimeout(t);
  }, [sort, sorted, rowCount]);
  /** Where a shown row is in the result. */
  const rowOf = useMemo(() => {
    if (sorted === raw) return (r: number) => r;
    // Both number the source's rows; the result's own order may be a sort too.
    const at = new Map<number, number>();
    for (let r = 0; r < sorted.length; r++) at.set(raw.sourceRow(r), r);
    return (r: number) => at.get(sorted.sourceRow(r)) ?? r;
  }, [sorted, raw]);

  const last = useRef<OpenedRows | null>(null);
  const result = useMemo(() => {
    if (!open || !o.result) {
      last.current = null;
      return o.result;
    }
    const rows = new OpenedRows(sorted, cells);
    // A page added below: the grid keeps its selection, as it does for the result's own rows.
    if (last.current?.cells === cells && sorted.prefixOf === last.current.over) rows.prefixOf = last.current;
    last.current = rows;
    return { ...o.result, columns: view.columns, rows };
  }, [open, o.result, sorted, cells, view]);

  const from = o.editing;
  const editing = useMemo((): GridEditing | null | undefined => {
    if (!open || !from) return from;
    const states = new Map<number, RowEditState | undefined>();
    const target = (t: EditTarget): EditTarget => ("row" in t ? { row: rowOf(t.row) } : t);
    const src = (c: number) => cells[c]?.src ?? -1;
    return {
      ...from,
      editors: cells.map((c) => from.editors[c.src] ?? null),
      inserts: from.inserts.map((i) => ({ ...i, cells: openRow(i.cells, cells) })),
      rowState: (r) => {
        if (states.has(r)) return states.get(r);
        const state = from.rowState(rowOf(r));
        const mine: RowEditState | undefined = state && { mark: state.mark, cells: new Map() };
        if (state) {
          const read = new Map<number, { value: ReturnType<typeof keysOfValue>; was: ReturnType<typeof keysOfValue> }>();
          cells.forEach((c, i) => {
            const cell = state.cells.get(c.src);
            if (!cell) return;
            if (!isKeyCell(c)) return void mine!.cells.set(i, cell);
            if (!read.has(c.src)) read.set(c.src, { value: keysOfValue(cell.value), was: keysOfValue(cell.was) });
            const value = read.get(c.src)!.value(c) ?? null;
            const was = read.get(c.src)!.was(c) ?? null;
            // Only the keys the edit changed.
            if (JSON.stringify(value) !== JSON.stringify(was)) mine!.cells.set(i, { value, was });
          });
        }
        states.set(r, mine);
        return mine;
      },
      refuseRow: (r) => from.refuseRow(rowOf(r)),
      stage: (t, c, v) => {
        from.stage(target(t), src(c), v);
        // A key only this edit has gets its column too, or nothing would show the change.
        if (v && !("Null" in v) && isKeyCell(cells[c])) noteKeys(src(c), valueText(v));
      },
      revert: (t, c) => from.revert(target(t), src(c)),
      duplicate: (rows) => from.duplicate(rows.map(rowOf)),
      toggleDelete: (rows) => from.toggleDelete(rows.map(rowOf)),
      paste: (row, c, block) => {
        const width = block.reduce((n, line) => Math.max(n, line.length), 0);
        if (cells.slice(c, c + width).some(isKeyCell)) showToast("Close the JSON columns to paste over them");
        else from.paste(row, src(c), block, rowOf);
      },
      searchKey: from.searchKey && ((c, q) => from.searchKey!(src(c), q)),
      onSelection: from.onSelection && ((rows, c) => from.onSelection!(rows.map(rowOf), c < 0 ? -1 : src(c), isKeyCell(cells[c]))),
    };
  }, [open, from, cells, rowOf, noteKeys]);

  const importRows = useMemo(
    () => (open && o.importRows ? o.importRows.map((row) => openRow(row, cells)) : o.importRows),
    [open, o.importRows, cells],
  );

  const moved = useMemo((): GridMarks | null | undefined => {
    if (!open || !o.moved) return o.moved;
    const all = o.moved.changed;
    const now = new OpenedRows(raw.source, cells);
    const seen = new Map<number, ReadonlyMap<number, string | null> | undefined>();
    const marksOf = (r: number, was: ReadonlyMap<number, string | null>) => {
      const mine = new Map<number, string | null>();
      const read = new Map<number, ReturnType<typeof keyReader>>();
      cells.forEach((c, i) => {
        if (!was.has(c.src)) return;
        const old = was.get(c.src)!;
        if (!isKeyCell(c)) return void mine.set(i, old);
        if (!read.has(c.src)) read.set(c.src, keyReader(old));
        const before = read.get(c.src)!(c);
        const text = before === undefined ? "not set" : before === "null" ? null : valueText(jsonValue(before));
        const after = now.isMissing(r, i) ? "not set" : now.isNull(r, i) ? null : now.text(r, i);
        if (text !== after) mine.set(i, text);
      });
      return mine.size ? mine : undefined;
    };
    const get = (r: number) => {
      const was = all.get(r);
      if (was && !seen.has(r)) seen.set(r, marksOf(r, was));
      return seen.get(r);
    };
    return { ...o.moved, changed: { get } };
  }, [open, o.moved, raw, cells]);

  const hiddenGrips = useMemo(
    () =>
      open && o.hiddenGrips
        ? o.hiddenGrips.map((g) => {
            const at = cells.findIndex((c) => c.src >= g.before);
            return { ...g, before: at < 0 ? cells.length : at };
          })
        : o.hiddenGrips,
    [open, o.hiddenGrips, cells],
  );

  const json = useMemo((): JsonView | null => {
    if (!canOpen) return null;
    const setSort = (next: (keys: SortKey[]) => SortKey[]) => setSorts((all) => ({ ...all, [shape]: next(sort) }));
    return {
      cells,
      toggle,
      whole: (r) => {
        const at = rowOf(r);
        const edit = from?.rowState(at);
        return {
          columns,
          row: columns.map((_, c) => {
            const staged = edit?.cells.get(c);
            return staged ? (staged.value ?? { Null: null }) : raw.get(at, c);
          }),
          edit,
          was: o.moved?.changed.get(raw.sourceRow(at)),
        };
      },
      cell: (t, c) => {
        const src = cells[c]!.src;
        if ("insert" in t) return from?.inserts.find((i) => i.id === t.insert)?.cells[src] ?? null;
        const at = rowOf(t.row);
        const staged = from?.rowState(at)?.cells.get(src);
        return staged ? staged.value : raw.isNull(at, src) ? null : raw.get(at, src);
      },
      sort,
      onSort: (column, secondary) => setSort((keys) => cycleSort(keys, column, secondary)),
      onSortColumn: (column, desc) => setSort((keys) => setSortDirection(keys, column, desc)),
    };
  }, [canOpen, cells, toggle, rowOf, from, columns, raw, o.moved, sort, shape]);

  return { result, editing, importRows, moved, hiddenGrips, json, dropSort: () => sort.length && setSorts((all) => ({ ...all, [shape]: [] })) };
}
