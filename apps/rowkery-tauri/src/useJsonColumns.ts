import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EditTarget, GridEditing, RowEditState } from "./gridTypes";
import {
  isInside,
  isKeyCell,
  jsonValue,
  keyText,
  openableColumns,
  OpenedRows,
  scanFor,
  viewCells,
  type JsonGroup,
  type KeyScan,
  type ViewCell,
} from "./jsonColumns";
import type { RerunMarks } from "./rerun";
import { showToast } from "./notify";
import { ResultRows, useResultRows, valueText } from "./resultStore";
import { cycleSort, isNumericType, setSortDirection, sortedOrder, type SortKey } from "./tableSort";
import type { Column, QueryResultDto, Value } from "./types";

/** One slice of reading keys: well inside a frame (as Find's). */
const SLICE_MS = 8;
const EMPTY = new ResultRows();
const NO_COLUMNS: Column[] = [];
const NO_GROUPS: JsonGroup[] = [];

/** What the grid needs to know of the columns it is given, by index. */
export interface JsonView {
  cells: readonly ViewCell[];
  /** Opens or closes an object's keys. */
  toggle: (id: string) => void;
  /** Row `r` as the result has it, staged edits in: Quick Look, and copying a row. */
  whole: (r: number) => { columns: Column[]; row: Value[]; edit?: RowEditState; was?: ReadonlyMap<number, string | null> };
  /** The result's own value under a cell: what its editor starts with. */
  cell: (target: EditTarget, col: number) => Value | null;
  sort: SortKey[];
  onSort: (column: string, secondary: boolean) => void;
  onSortColumn: (column: string, desc: boolean | null) => void;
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

/** What a key shows of a value that isn't in the rows. Undefined (DEFAULT) stays it. */
function keyOfValue(v: Value | null | undefined, cell: ViewCell): Value | null | undefined {
  if (v === undefined) return undefined;
  const raw = keyText(!v || "Null" in v ? null : valueText(v), cell);
  return raw === undefined ? { Text: "" } : raw === "null" ? null : jsonValue(raw);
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
  const openable = useMemo(
    // A hidden column stays shut: its keys would tell what is in it.
    () => openableColumns(columns, raw).map((ok, c) => ok && !o.hidden?.has(columns[c]!.name)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, raw, probed, o.hidden],
  );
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
    if (!groups.length) return;
    let timer = 0;
    const slice = () => {
      let more = false;
      const next = groups.map((g) => {
        const { scan, done } = readKeys(g.id);
        if (!done) more = true;
        const now = scan.group(g.id, g.keys.map((k) => k.key), done);
        return JSON.stringify(now) === JSON.stringify(g) ? g : now;
      });
      if (next.some((g, i) => g !== groups[i])) setOpened((all) => ({ ...all, [shape]: next }));
      else if (more) timer = window.setTimeout(slice, 0);
    };
    slice();
    return () => window.clearTimeout(timer);
  }, [groups, readKeys, rowCount, shape]);

  const toggle = useCallback(
    (id: string) => {
      // Read before the state changes: the columns open with their keys in.
      const { scan, done } = readKeys(id);
      setOpened((all) => {
        const now = all[shape] ?? NO_GROUPS;
        const open = now.some((g) => g.id === id);
        return { ...all, [shape]: open ? now.filter((g) => !isInside(g.id, id)) : [...now, scan.group(id, [], done)] };
      });
    },
    [readKeys, shape],
  );

  const view = useMemo(() => viewCells(columns, openable, new Map(groups.map((g) => [g.id, g]))), [columns, openable, groups]);
  const { cells } = view;
  const open = cells.some(isKeyCell);

  // Sorted by a key: the loaded rows only, here.
  const sort = useMemo(
    () => (open ? (sorts[shape] ?? []).filter((k) => view.columns.some((c) => c.name === k.column)) : []),
    [open, sorts, shape, view],
  );
  const sorted = useMemo(() => {
    if (!sort.length) return raw;
    const rows = new OpenedRows(raw, cells);
    const keys = sort.map((k) => {
      const col = view.columns.findIndex((c) => c.name === k.column);
      return { col, desc: k.desc, numeric: isNumericType(view.columns[col]!.type_name) };
    });
    return ResultRows.ordered(raw, sortedOrder((r, c) => rows.get(r, c), raw.length, keys));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw, rowCount, sort, cells, view]);
  /** Where a shown row is in the result. */
  const rowOf = useMemo(() => {
    if (sorted === raw) return (r: number) => r;
    // Both number the source's rows; the result's own order may be a sort too.
    const at = new Map<number, number>();
    for (let r = 0; r < raw.length; r++) at.set(raw.sourceRow(r), r);
    return (r: number) => at.get(sorted.sourceRow(r)) ?? r;
  }, [sorted, raw]);

  const last = useRef<OpenedRows | null>(null);
  const result = useMemo(() => {
    if (!open || !o.result) return o.result;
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
      inserts: from.inserts.map((i) => ({ ...i, cells: cells.map((c) => (isKeyCell(c) ? keyOfValue(i.cells[c.src], c) : i.cells[c.src])) })),
      rowState: (r) => {
        if (states.has(r)) return states.get(r);
        const state = from.rowState(rowOf(r));
        const mine: RowEditState | undefined = state && { mark: state.mark, cells: new Map() };
        if (state)
          cells.forEach((c, i) => {
            const cell = state.cells.get(c.src);
            if (!cell) return;
            if (!isKeyCell(c)) return void mine!.cells.set(i, cell);
            const value = keyOfValue(cell.value, c) ?? null;
            const was = keyOfValue(cell.was, c) ?? null;
            // Only the keys the edit changed.
            if (JSON.stringify(value) !== JSON.stringify(was)) mine!.cells.set(i, { value, was });
          });
        states.set(r, mine);
        return mine;
      },
      stage: (t, c, v) => from.stage(target(t), src(c), v),
      revert: (t, c) => from.revert(target(t), src(c)),
      duplicate: (rows) => from.duplicate(rows.map(rowOf)),
      toggleDelete: (rows) => from.toggleDelete(rows.map(rowOf)),
      paste: (row, c, block) => {
        const width = Math.max(...block.map((line) => line.length));
        if (cells.slice(c, c + width).some(isKeyCell)) showToast("Close the JSON columns to paste over them");
        else from.paste(row, src(c), block, rowOf);
      },
      searchKey: from.searchKey && ((c, q) => from.searchKey!(src(c), q)),
      // Set NULL would empty the whole document: a key's cell offers no column for it.
      onSelection: from.onSelection && ((rows, c) => from.onSelection!(rows.map(rowOf), c < 0 || isKeyCell(cells[c]) ? -1 : src(c))),
    };
  }, [open, from, cells, rowOf]);

  const importRows = useMemo(
    () => (open && o.importRows ? o.importRows.map((row) => cells.map((c) => (isKeyCell(c) ? keyOfValue(row[c.src], c) : row[c.src]))) : o.importRows),
    [open, o.importRows, cells],
  );

  const moved = useMemo(() => {
    if (!open || !o.moved) return o.moved;
    const now = new OpenedRows(raw.source, cells);
    const changed = new Map<number, Map<number, string | null>>();
    for (const [r, was] of o.moved.changed) {
      const mine = new Map<number, string | null>();
      cells.forEach((c, i) => {
        if (!was.has(c.src)) return;
        const old = was.get(c.src)!;
        if (!isKeyCell(c)) return void mine.set(i, old);
        const before = keyText(old, c);
        const text = before === undefined ? "not set" : before === "null" ? null : valueText(jsonValue(before));
        const after = now.isMissing(r, i) ? "not set" : now.isNull(r, i) ? null : now.text(r, i);
        if (text !== after) mine.set(i, text);
      });
      if (mine.size) changed.set(r, mine);
    }
    return { ...o.moved, changed };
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
