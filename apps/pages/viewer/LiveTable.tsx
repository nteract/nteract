// The grid of a live table node (wordgard-live-tables.ts): the table's rows as
// a native <table>, edited in place. Its data is the table's own document
// (table-replicas.ts), so another person's or an agent's write shows as it
// arrives. What a key or click does to the open cell, undo and paste are
// live-table-edit.ts; this file draws them and moves focus.
//
// Sorting and search belong to this reader's view and are never stored. The
// order on screen holds still while a cell is open, so typing never moves the
// row under the caret.
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Observable } from "rxjs";
import { ArrowDown, ArrowUp, ChevronDown, MoreHorizontal, Plus, Search, X } from "lucide-react";
import type { TableOp } from "../model/table-doc.ts";
import {
  COLUMN_TYPES,
  cellFits,
  cellHref,
  cellText,
  columnIdFor,
  queryRows,
  type CellValue,
  type ColumnType,
  type LiveTable as Table,
  type TableColumn,
  type TableRow,
} from "../shared/live-tables.ts";
import {
  GRID_IDLE,
  TableHistory,
  columnWidth,
  gridStep,
  neighbor,
  newRowId,
  parseCells,
  pasteOps,
  savesWhileTyping,
  type CellRef,
  type GridEvent,
  type GridState,
} from "./live-table-edit.ts";
import type { TableProjection } from "./table-replicas.ts";

/** What the grid needs of the Page it is on. */
export type LiveTableHost = {
  table$: Observable<TableProjection>;
  /** Write ops to the table. Throws when it refuses them. */
  change: (ops: readonly TableOp[]) => unknown;
  canWrite: () => boolean;
  subscribe: (listener: () => void) => () => void;
};
export type LiveTableMountOptions = {
  tableId: string;
  host: LiveTableHost | null;
  /** Where the table's search and menu go: the node's title row. */
  controls: HTMLElement;
  setTitle: (title: string) => void;
  /** The table's own address, for its menu. */
  link?: () => string;
  /** Show the table on its own, where this grid isn't that already. */
  onOpen?: () => void;
};

/** Rows drawn at first, and added by each Show more. */
export const ROW_STEP = 100;
/** Typing pauses this long before an open cell is written. */
export const SAVE_PAUSE_MS = 400;
/** Characters of a deleted cell's unsaved text shown to the person. */
const LOST_TEXT = 1_000;
/** A table with more rows than this offers search. */
const SEARCH_ROWS = 8;

const TYPE_LABELS: Record<ColumnType, string> = {
  text: "Text",
  number: "Number",
  checkbox: "Checkbox",
  date: "Date",
  url: "Link",
  tag: "Tag",
};
const UNAVAILABLE = {
  missing: "This table isn’t on this Page.",
  failed: "This table couldn’t load. Pages will try again when it reconnects.",
  closed: "This table is closed.",
  unsupported: "This table needs a newer version of Pages.",
} as const;

export function mount(container: HTMLElement, options: LiveTableMountOptions) {
  const root = createRoot(container);
  root.render(
    options.host ? (
      <LiveTableNode {...options} host={options.host} />
    ) : (
      <p className="live-table-note">{UNAVAILABLE.missing}</p>
    ),
  );
  return {
    destroy: () => {
      // A cell still open is written first: unmounting blurs nothing.
      container.dispatchEvent(new CustomEvent("live-table-leave"));
      root.unmount();
    },
  };
}

function LiveTableNode(props: LiveTableMountOptions & { host: LiveTableHost }) {
  const { host, setTitle } = props;
  const [shown, setShown] = useState<TableProjection>({ status: "loading", notice: "" });
  useEffect(() => {
    const subscription = host.table$.subscribe(setShown);
    return () => subscription.unsubscribe();
  }, [host]);
  const title = shown.status === "ready" ? shown.table.title : "";
  useEffect(() => setTitle(title), [setTitle, title]);
  if (shown.status === "loading") return <p className="live-table-note">Loading table…</p>;
  if (shown.status === "unavailable")
    return <p className="live-table-note">{UNAVAILABLE[shown.reason]}</p>;
  return <Grid {...props} table={shown.table} notice={shown.notice} />;
}

type Menu =
  | { kind: "column"; id: string; anchor: Element }
  | { kind: "row"; id: string; anchor: Element }
  | { kind: "table"; anchor: Element };

const signature = (columns: readonly TableColumn[]) =>
  JSON.stringify(columns.map(({ id, name, type }) => [id, name, type]));
const cellOf = (target: EventTarget | null): CellRef | null => {
  const element = (target as Element | null)?.closest?.("td[data-column]") as HTMLElement | null;
  const row = element?.parentElement?.dataset.row;
  const column = element?.dataset.column;
  return row !== undefined && column !== undefined ? { row, column } : null;
};
/** The place in a drawn cell's text a click landed on. */
const clickedOffset = (event: MouseEvent): number | null => {
  const doc = event.currentTarget.ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  const at = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
  if (at) return at.offsetNode.nodeType === Node.TEXT_NODE ? at.offset : null;
  const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
  return range?.startContainer.nodeType === Node.TEXT_NODE ? range.startOffset : null;
};

function Grid({
  tableId,
  table,
  notice,
  host,
  controls,
  link,
  onOpen,
}: LiveTableMountOptions & { host: LiveTableHost; table: Table; notice: string }) {
  const canWrite = useSyncExternalStore(host.subscribe, host.canWrite);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  // The latest table, for handlers that run between renders.
  const latest = useRef(table);
  latest.current = table;
  const history = useRef(new TableHistory());
  const [problem, setProblem] = useState("");

  const columnsKey = signature(table.columns);
  // Rows re-render only when their own cells or the columns change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const columns = useMemo(() => table.columns, [columnsKey]);

  /** Write `ops`, remembering how to take them back. */
  const write = useCallback(
    (ops: readonly TableOp[], key?: string) => {
      if (!ops.length || !host.canWrite()) return false;
      const before = latest.current;
      try {
        host.change(ops);
      } catch (error) {
        setProblem(error instanceof Error ? error.message : String(error));
        return false;
      }
      setProblem("");
      // The replica publishes the change before `change` returns.
      history.current.record(before, ops, latest.current, key);
      return true;
    },
    [host],
  );
  // `latest` follows the document itself, not the render it causes.
  useEffect(() => {
    const subscription = host.table$.subscribe((shown) => {
      if (shown.status === "ready") latest.current = shown.table;
    });
    return () => subscription.unsubscribe();
  }, [host]);

  // --- The active cell ------------------------------------------------------
  const grid = useRef<GridState>(GRID_IDLE);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const visit = useRef(0);
  const caret = useRef<number | null>(null);
  const refocus = useRef(false);
  const pause = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const composing = useRef(false);
  const step = useCallback(
    (event: GridEvent) => {
      const before = grid.current;
      const result = gridStep(before, event);
      grid.current = result.state;
      for (const { cell, text } of result.effects)
        write(
          [{ op: "upsert_row", id: cell.row, cells: { [cell.column]: text }, create: false }],
          `visit-${visit.current}`,
        );
      if (event.type !== "input" && event.type !== "pause" && event.type !== "stored") {
        clearTimeout(pause.current);
        visit.current++;
        // An editor removed mid-composition may never report its end.
        composing.current = false;
      }
      if (result.state !== before) redraw();
    },
    [write],
  );
  const state = grid.current;
  const active = state.name === "idle" ? null : state.cell;
  const valueOf = (cell: CellRef) =>
    cellText(
      latest.current.rows.find(({ id }) => id === cell.row)?.cells[cell.column] as
        | CellValue
        | undefined,
    );
  const select = (cell: CellRef) => {
    refocus.current = true;
    step({ type: "select", cell });
  };
  const open = (cell: CellRef, at: number | null = null, text?: string) => {
    const column = columns.find(({ id }) => id === cell.column);
    // A checkbox is its own editor, and a reader's cells don't open.
    if (!canWrite || (column?.type === "checkbox" && cellFits("checkbox", valueOf(cell) || false)))
      return select(cell);
    caret.current = at;
    refocus.current = true;
    step({
      type: "edit",
      cell,
      value: valueOf(cell),
      ...(text !== undefined && { text }),
    });
  };

  // --- The rows on screen ---------------------------------------------------
  const [sort, setSort] = useState<string | null>(null);
  const [search, setSearch] = useState<string | null>(null);
  const [limit, setLimit] = useState(ROW_STEP);
  // Rows this person added stay in view though they match no search.
  const added = useRef(new Set<string>());
  const order = useRef<readonly string[]>([]);
  const query = `${sort ?? ""}\n${search ?? ""}`;
  const drawnQuery = useRef("");
  const editing = state.name === "editing";
  const rows = useMemo(() => {
    const byId = new Map(table.rows.map((row) => [row.id, row]));
    if (editing && drawnQuery.current === query) {
      const held = new Set(order.current);
      const kept = order.current.flatMap((id) => byId.get(id) ?? []);
      if (search) return kept;
      return [...kept, ...table.rows.filter(({ id }) => !held.has(id))];
    }
    const sorted = sort && columns.some(({ id }) => id === sort.replace(/^-/, "")) ? [sort] : [];
    const found = queryRows(table, { ...(search && { search }), sort: sorted });
    if (!search || !added.current.size) return found;
    const ids = new Set(found.map(({ id }) => id));
    return [...found, ...table.rows.filter(({ id }) => added.current.has(id) && !ids.has(id))];
  }, [table, columns, query, editing, search, sort]);
  order.current = useMemo(() => rows.map(({ id }) => id), [rows]);
  if (drawnQuery.current !== query) drawnQuery.current = query;
  const activeAt = active ? order.current.indexOf(active.row) : -1;
  // The active cell is always drawn, wherever a sort sends its row.
  const drawn = rows.slice(0, Math.max(limit, activeAt + 1));

  // The open cell follows what the document says of it.
  const stored = active && editing ? valueOf(active) : null;
  const gone =
    !!active &&
    (!table.rows.some(({ id }) => id === active.row) ||
      !columns.some(({ id }) => id === active.column));
  useLayoutEffect(() => {
    if (gone) {
      const lost = grid.current.name === "editing" && grid.current.dirty ? grid.current.text : "";
      step({ type: "gone" });
      if (lost)
        setProblem(
          `Someone deleted the cell you were typing in. You had typed: ${
            lost.length > LOST_TEXT ? `${lost.slice(0, LOST_TEXT)}…` : lost
          }`,
        );
    } else if (stored !== null) step({ type: "stored", value: stored });
  }, [gone, stored, step]);

  // Focus follows the active cell when this grid moved it.
  const place = active ? `${state.name}\n${active.row}\n${active.column}` : "";
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const cell = root.current?.querySelector<HTMLElement>("td[data-active]");
    const editor = cell?.querySelector("textarea");
    const target = editor ?? cell;
    target?.focus({ preventScroll: true });
    if (editor) {
      const at = Math.min(caret.current ?? editor.value.length, editor.value.length);
      editor.setSelectionRange(at, at);
    }
    cell?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [place]);

  // Leaving by unmount writes the open cell too.
  useEffect(() => {
    const container = root.current?.parentElement;
    const leave = () => step({ type: "leave" });
    container?.addEventListener("live-table-leave", leave);
    return () => container?.removeEventListener("live-table-leave", leave);
  }, [step]);
  useEffect(() => () => clearTimeout(pause.current), []);

  // --- Rows and columns -----------------------------------------------------
  const addRow = (after?: string | null, column = active?.column ?? columns[0]?.id) => {
    const id = newRowId();
    added.current.add(id);
    // Finish the open cell first, so undo takes the two back in turn.
    step({ type: "commit" });
    if (!write([{ op: "upsert_row", id, cells: {}, ...(after !== undefined && { after }) }]))
      return;
    if (column !== undefined) open({ row: id, column });
    // Past the rows drawn, an appended row is still shown while it is active.
  };
  const removeRow = (id: string) => {
    if (active?.row === id) step({ type: "gone" });
    write([{ op: "delete_row", id }]);
  };
  const addColumn = (after?: string | null) => {
    // Never the id of a deleted column, whose cells are still stored.
    const taken = new Set(columns.map(({ id }) => id));
    for (const row of latest.current.rows) for (const id of Object.keys(row.cells)) taken.add(id);
    const id = columnIdFor("Column", taken);
    step({ type: "commit" });
    if (!write([{ op: "set_column", id, name: "Column", ...(after !== undefined && { after }) }]))
      return;
    requestAnimationFrame(() => {
      const anchor = root.current?.querySelector(`th[data-column="${id}"] button`);
      if (anchor) setMenu({ kind: "column", id, anchor });
    });
  };
  const [menu, setMenu] = useState<Menu | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  // --- Keys, clicks and the clipboard ---------------------------------------
  const move = (by: readonly [number, number], { wrap = false, edit = editing } = {}) => {
    if (!active) return;
    const next = neighbor(order.current, columns, active, by, wrap);
    if (next) {
      if (order.current.indexOf(next.row) >= limit) setLimit((n) => n + ROW_STEP);
      return edit ? open(next) : select(next);
    }
    if (wrap && by[1] > 0 && canWrite) return addRow(undefined, columns[0]?.id);
    if (by[0] > 0 || wrap) select(active);
  };
  const undo = (side: "undo" | "redo") => {
    step({ type: "commit" });
    history.current[side](latest.current, (ops) => {
      try {
        host.change(ops);
        setProblem("");
        return latest.current;
      } catch (error) {
        setProblem(error instanceof Error ? error.message : String(error));
        return null;
      }
    });
  };
  const keys = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || !active || !cellOf(event.target)) return;
    const take = () => event.preventDefault();
    const command = event.metaKey || event.ctrlKey;
    if (editing) {
      const editor = event.target as HTMLTextAreaElement;
      const { selectionStart: from, selectionEnd: to, value } = editor;
      if (command && event.key !== "Enter") return;
      switch (event.key) {
        case "Enter":
          if (event.shiftKey || event.altKey) return;
          take();
          return move([1, 0]);
        case "Tab":
          take();
          return move([0, event.shiftKey ? -1 : 1], { wrap: true });
        case "Escape":
          take();
          refocus.current = true;
          return step({ type: "cancel" });
        case "ArrowUp":
        case "ArrowLeft":
          if (event.shiftKey || from !== 0 || to !== 0) return;
          take();
          return move(event.key === "ArrowUp" ? [-1, 0] : [0, -1]);
        case "ArrowDown":
        case "ArrowRight":
          if (event.shiftKey || from !== value.length) return;
          take();
          return move(event.key === "ArrowDown" ? [1, 0] : [0, 1]);
      }
      return;
    }
    if (command) {
      if (event.key.toLowerCase() === "z") {
        take();
        undo(event.shiftKey ? "redo" : "undo");
      } else if (event.key.toLowerCase() === "y") {
        take();
        undo("redo");
      }
      return;
    }
    if (event.altKey) return;
    const checkbox = columns.find(({ id }) => id === active.column)?.type === "checkbox";
    switch (event.key) {
      case "ArrowUp":
        return (take(), move([-1, 0]));
      case "ArrowDown":
        return (take(), move([1, 0]));
      case "ArrowLeft":
        return (take(), move([0, -1]));
      case "ArrowRight":
        return (take(), move([0, 1]));
      case "Home":
      case "End": {
        take();
        const edge = event.key === "Home" ? columns[0] : columns.at(-1);
        return edge && select({ row: active.row, column: edge.id });
      }
      case "Tab":
        // Tab leaves the grid at its last cell, so a keyboard isn't held here.
        if (!neighbor(order.current, columns, active, [0, event.shiftKey ? -1 : 1], true)) return;
        return (take(), move([0, event.shiftKey ? -1 : 1], { wrap: true }));
      case "Enter":
      case "F2":
        take();
        return checkbox ? toggle(active) : open(active);
      case "Backspace":
      case "Delete":
        take();
        return void write([
          { op: "upsert_row", id: active.row, cells: { [active.column]: null }, create: false },
        ]);
      case " ":
        take();
        return checkbox ? toggle(active) : open(active);
      case "Escape":
        // Not taken, so the editor then selects the table (leaveGridOnEscape).
        return step({ type: "leave" });
    }
    if (event.key.length === 1 && !checkbox) {
      take();
      open(active, null, event.key);
    }
  };
  const toggle = (cell: CellRef) => {
    if (!canWrite) return;
    const checked = valueOf(cell).toLowerCase() === "true";
    write([{ op: "upsert_row", id: cell.row, cells: { [cell.column]: !checked }, create: false }]);
  };
  /** A press on a cell would put the browser's selection inside this widget,
   * which the editor reads as selecting the whole table. The click opens the
   * cell instead. A reader's press still selects text to copy. */
  const press = (event: MouseEvent) => {
    if (!canWrite || event.button !== 0) return;
    if (!cellOf(event.target) || (event.target as Element).closest("a, button, textarea, input"))
      return;
    event.preventDefault();
  };
  const click = (event: MouseEvent) => {
    const target = event.target as Element;
    if (event.defaultPrevented || target.closest("a, button, textarea")) return;
    const cell = cellOf(target);
    if (!cell) return;
    if (target.closest("input[type=checkbox]")) return (toggle(cell), select(cell));
    // A reader dragging over text selects it to copy.
    if (!canWrite && !target.ownerDocument.getSelection()?.isCollapsed) return;
    open(cell, clickedOffset(event));
  };
  const paste = (event: import("react").ClipboardEvent) => {
    if (!active || !canWrite || !cellOf(event.target)) return;
    const cells = parseCells(event.clipboardData.getData("text/plain"));
    const table = cells.length > 1 || cells[0]!.length > 1;
    // Into an open cell, plain text goes where the caret is.
    if (editing && !cells.some((row) => row.length > 1)) return;
    event.preventDefault();
    if (!table && !cells[0]![0]) return;
    step({ type: "commit" });
    const ops = pasteOps(order.current, columns, active, cells);
    for (const op of ops)
      if (op.op === "upsert_row" && op.create !== false) added.current.add(op.id);
    refocus.current = true;
    write(ops);
    select(active);
  };
  const copy = (event: import("react").ClipboardEvent) => {
    if (!active || editing || !cellOf(event.target)) return;
    if (!event.currentTarget.ownerDocument.getSelection()?.isCollapsed) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", valueOf(active));
  };

  // --- Column widths --------------------------------------------------------
  // Measured from the first rows when a column first shows, then kept, so
  // typing never moves a column.
  const widths = useRef(new Map<string, number>());
  for (const column of columns) {
    const key = `${column.id}\n${column.type}`;
    if (!widths.current.has(key) && (table.rows.length || columns.length < 4))
      widths.current.set(
        key,
        columnWidth(
          column,
          table.rows.slice(0, 40).map((row) => cellText(row.cells[column.id])),
        ),
      );
  }
  const widthOf = (column: TableColumn) =>
    widths.current.get(`${column.id}\n${column.type}`) ?? columnWidth(column, []);
  const total = columns.reduce((sum, column) => sum + widthOf(column), 0);

  const sorted = sort?.replace(/^-/, "");
  const menuColumn = menu?.kind === "column" ? columns.find(({ id }) => id === menu.id) : undefined;
  const label = table.title || "Table";
  const searching = search !== null;
  return (
    <div
      ref={root}
      className="live-table"
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        // A window switch keeps the cell open; so does this table's own menu.
        if (!event.currentTarget.ownerDocument.hasFocus()) return step({ type: "pause" });
        if (!next || !event.currentTarget.contains(next))
          if (!refocus.current) step({ type: "leave" });
      }}
    >
      {createPortal(
        <>
          {searching ? (
            <span className="live-table-search">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                autoFocus
                aria-label={`Search ${label}`}
                placeholder="Search rows"
                value={search}
                onChange={(event) => {
                  added.current.clear();
                  setLimit(ROW_STEP);
                  setSearch(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  setSearch(null);
                }}
              />
              <button type="button" aria-label="Close search" onClick={() => setSearch(null)}>
                <X size={14} aria-hidden="true" />
              </button>
            </span>
          ) : (
            table.rows.length > SEARCH_ROWS && (
              <button
                type="button"
                className="icon-button"
                aria-label={`Search ${label}`}
                title="Search rows"
                onClick={() => setSearch("")}
              >
                <Search size={16} aria-hidden="true" />
              </button>
            )
          )}
          <button
            type="button"
            className="icon-button"
            aria-label={`${label} options`}
            title="Table options"
            aria-haspopup="dialog"
            onClick={(event) => setMenu({ kind: "table", anchor: event.currentTarget })}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </button>
        </>,
        controls,
      )}
      {(problem || notice) && (
        <p className="live-table-problem" role="alert">
          {problem || notice}
        </p>
      )}
      <div className="live-table-scroll" ref={scroller}>
        <table
          role="grid"
          aria-label={label}
          aria-rowcount={rows.length + 1}
          aria-colcount={columns.length}
          aria-readonly={!canWrite}
          style={{ "--live-table-width": `${total + 72}px` } as CSSProperties}
          onKeyDown={keys}
          onMouseDown={press}
          onClick={click}
          onPaste={paste}
          onCopy={copy}
          onCompositionStart={() => void (composing.current = true)}
          onCompositionEnd={(event) => {
            composing.current = false;
            // Chrome sends no input after the composition ends.
            if (grid.current.name === "editing")
              step({ type: "input", text: (event.target as HTMLTextAreaElement).value });
            clearTimeout(pause.current);
            const column = columns.find(({ id }) => id === active?.column);
            if (column && savesWhileTyping(column.type))
              pause.current = setTimeout(() => step({ type: "pause" }), SAVE_PAUSE_MS);
          }}
        >
          <colgroup>
            <col className="live-table-gutter" />
            {columns.map((column) => (
              <col key={column.id} style={{ width: widthOf(column) }} />
            ))}
            {canWrite && <col className="live-table-add" />}
          </colgroup>
          <thead>
            <tr>
              <th className="live-table-gutter" aria-hidden="true" />
              {columns.map((column) => (
                <th
                  key={column.id}
                  scope="col"
                  data-column={column.id}
                  data-type={column.type}
                  aria-sort={
                    sorted !== column.id
                      ? undefined
                      : sort!.startsWith("-")
                        ? "descending"
                        : "ascending"
                  }
                >
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    title={`${column.name} options`}
                    onClick={(event) =>
                      setMenu({ kind: "column", id: column.id, anchor: event.currentTarget })
                    }
                  >
                    <span>{column.name}</span>
                    {sorted === column.id ? (
                      sort!.startsWith("-") ? (
                        <ArrowDown size={13} aria-hidden="true" />
                      ) : (
                        <ArrowUp size={13} aria-hidden="true" />
                      )
                    ) : (
                      <ChevronDown size={13} aria-hidden="true" className="live-table-hint" />
                    )}
                  </button>
                </th>
              ))}
              {canWrite && (
                <th className="live-table-add">
                  <button
                    type="button"
                    aria-label="Add column"
                    title="Add column"
                    onClick={() => addColumn()}
                  >
                    <Plus size={15} aria-hidden="true" />
                  </button>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {drawn.map((row, index) => (
              <Row
                key={row.id}
                row={row}
                index={index}
                columns={columns}
                canWrite={canWrite}
                active={active?.row === row.id ? active.column : null}
                // The grid is one Tab stop: its active cell, or its first.
                entry={!active && index === 0}
                draft={active?.row === row.id && state.name === "editing" ? state.text : null}
                onDraft={(text) => {
                  step({ type: "input", text });
                  clearTimeout(pause.current);
                  const column = columns.find(({ id }) => id === active?.column);
                  if (column && savesWhileTyping(column.type))
                    pause.current = setTimeout(() => {
                      // Text an input method is still composing isn't written.
                      // The end of the composition starts the pause again.
                      if (!composing.current) step({ type: "pause" });
                    }, SAVE_PAUSE_MS);
                }}
                onFocusCell={(cell) => {
                  if (grid.current.name === "idle") step({ type: "select", cell });
                }}
                onMenu={(anchor) => setMenu({ kind: "row", id: row.id, anchor })}
              />
            ))}
          </tbody>
        </table>
        {!rows.length && (
          <p className="live-table-note">
            {search
              ? "No rows match this search."
              : columns.length
                ? "No rows yet."
                : "No columns yet."}
          </p>
        )}
      </div>
      <div className="live-table-foot">
        {canWrite && columns.length > 0 && (
          <button type="button" onClick={() => addRow(undefined, columns[0]?.id)}>
            <Plus size={14} aria-hidden="true" /> New row
          </button>
        )}
        {rows.length > drawn.length && (
          <button
            type="button"
            onClick={() => setLimit((n) => Math.max(n, drawn.length) + ROW_STEP)}
          >
            Show {Math.min(ROW_STEP, rows.length - drawn.length)} more
          </button>
        )}
        <span className="live-table-count">
          {search
            ? `${rows.length.toLocaleString()} of ${table.rows.length.toLocaleString()} rows`
            : `${rows.length.toLocaleString()} ${rows.length === 1 ? "row" : "rows"}`}
        </span>
      </div>
      {menu?.kind === "table" && (
        <Popover anchor={menu.anchor} label={`${label} options`} onClose={closeMenu}>
          <NameField
            label="Table name"
            value={table.title}
            disabled={!canWrite}
            placeholder="Untitled"
            onSave={(title) => write([{ op: "set_title", title }])}
            onDone={closeMenu}
          />
          {onOpen && (
            <button
              type="button"
              onClick={() => {
                closeMenu();
                onOpen();
              }}
            >
              Open table
            </button>
          )}
          {link && (
            <CopyItem text={link()} onDone={closeMenu}>
              Copy link to table
            </CopyItem>
          )}
          <CopyItem text={tableId} onDone={closeMenu}>
            Copy table ID <code>{tableId}</code>
          </CopyItem>
        </Popover>
      )}
      {menu?.kind === "row" && (
        <Popover anchor={menu.anchor} label="Row options" onClose={closeMenu}>
          {canWrite && (
            <>
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  const at = table.rows.findIndex(({ id }) => id === menu.id);
                  addRow(table.rows[at - 1]?.id ?? null);
                }}
              >
                Insert row above
              </button>
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  addRow(menu.id);
                }}
              >
                Insert row below
              </button>
            </>
          )}
          <CopyItem text={menu.id} onDone={closeMenu}>
            Copy row ID <code>{menu.id}</code>
          </CopyItem>
          {canWrite && (
            <button
              type="button"
              className="is-destructive"
              onClick={() => {
                closeMenu();
                removeRow(menu.id);
              }}
            >
              Delete row
            </button>
          )}
        </Popover>
      )}
      {menu?.kind === "column" && menuColumn && (
        <Popover anchor={menu.anchor} label={`${menuColumn.name} options`} onClose={closeMenu}>
          {canWrite && (
            <>
              <NameField
                label="Column name"
                value={menuColumn.name}
                onSave={(name) => name && write([{ op: "set_column", id: menuColumn.id, name }])}
                onDone={closeMenu}
              />
              <label className="live-table-field">
                <span>Type</span>
                <select
                  value={menuColumn.type}
                  onChange={(event) =>
                    write([
                      {
                        op: "set_column",
                        id: menuColumn.id,
                        type: event.target.value as ColumnType,
                      },
                    ])
                  }
                >
                  {COLUMN_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {TYPE_LABELS[type]}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          {(
            [
              ["Sort ascending", menuColumn.id],
              ["Sort descending", `-${menuColumn.id}`],
            ] as const
          ).map(([text, key]) => (
            <button
              key={key}
              type="button"
              aria-pressed={sort === key}
              onClick={() => {
                setSort(sort === key ? null : key);
                closeMenu();
              }}
            >
              {sort === key ? "Clear sort" : text}
            </button>
          ))}
          {canWrite && (
            <>
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  addColumn(columns[columns.indexOf(menuColumn) - 1]?.id ?? null);
                }}
              >
                Insert column left
              </button>
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  addColumn(menuColumn.id);
                }}
              >
                Insert column right
              </button>
              <button
                type="button"
                className="is-destructive"
                onClick={() => {
                  closeMenu();
                  if (active?.column === menuColumn.id) step({ type: "gone" });
                  if (sorted === menuColumn.id) setSort(null);
                  write([{ op: "delete_column", id: menuColumn.id }]);
                }}
              >
                Delete column
              </button>
            </>
          )}
        </Popover>
      )}
    </div>
  );
}

type RowProps = {
  row: TableRow;
  index: number;
  columns: readonly TableColumn[];
  canWrite: boolean;
  /** The active cell's column, when it is in this row. */
  active: string | null;
  entry: boolean;
  draft: string | null;
  onDraft: (text: string) => void;
  onFocusCell: (cell: CellRef) => void;
  onMenu: (anchor: Element) => void;
};
/** One row. The handlers read live state, so only what is drawn is compared. */
const Row = memo(
  function Row({
    row,
    index,
    columns,
    canWrite,
    active,
    entry,
    draft,
    onDraft,
    onFocusCell,
    onMenu,
  }: RowProps) {
    return (
      <tr data-row={row.id} aria-rowindex={index + 2}>
        <td className="live-table-gutter">
          <button
            type="button"
            tabIndex={-1}
            aria-label={`Row ${index + 1} options`}
            aria-haspopup="dialog"
            onClick={(event) => onMenu(event.currentTarget)}
          >
            <span aria-hidden="true">{index + 1}</span>
          </button>
        </td>
        {columns.map((column, at) => {
          const value = row.cells[column.id];
          const isActive = active === column.id;
          const open = isActive && draft !== null;
          const fits = value === undefined || cellFits(column.type, value);
          return (
            <td
              key={column.id}
              role="gridcell"
              data-column={column.id}
              data-type={column.type}
              data-active={isActive ? "" : undefined}
              data-mismatch={fits ? undefined : ""}
              title={fits ? undefined : `Not a ${TYPE_LABELS[column.type].toLowerCase()}`}
              tabIndex={isActive || (entry && at === 0) ? 0 : -1}
              aria-selected={isActive}
              onFocus={(event) => {
                if (event.target === event.currentTarget)
                  onFocusCell({ row: row.id, column: column.id });
              }}
            >
              {open ? (
                <CellEditor
                  text={draft}
                  type={column.type}
                  label={`${column.name}, row ${index + 1}`}
                  onInput={onDraft}
                />
              ) : (
                <CellValueView
                  value={value}
                  type={fits ? column.type : "text"}
                  label={`${column.name}, row ${index + 1}`}
                  canWrite={canWrite}
                />
              )}
            </td>
          );
        })}
        {canWrite && <td className="live-table-add" aria-hidden="true" />}
      </tr>
    );
  },
  (a, b) =>
    a.row === b.row &&
    a.index === b.index &&
    a.columns === b.columns &&
    a.canWrite === b.canWrite &&
    a.active === b.active &&
    a.entry === b.entry &&
    a.draft === b.draft &&
    // The open cell's handler closes over which cell is active.
    a.active === null,
);

/** A textarea that grows with its text: a copy of the text sizes the cell. */
function CellEditor({
  text,
  type,
  label,
  onInput,
}: {
  text: string;
  type: ColumnType;
  label: string;
  onInput: (text: string) => void;
}) {
  return (
    <div className="live-table-editor" data-text={`${text}\u200b`}>
      <textarea
        rows={1}
        aria-label={label}
        value={text}
        spellCheck={type === "text"}
        inputMode={type === "number" ? "decimal" : type === "url" ? "url" : undefined}
        placeholder={type === "date" ? "YYYY-MM-DD" : undefined}
        onChange={(event) => onInput(event.target.value)}
      />
    </div>
  );
}

// None is red: a tag's color says which tag it is, not that something is wrong.
const TAG_HUES = [60, 100, 150, 200, 260, 310];
/** One tag's hue, the same everywhere the tag is written. */
const tagHue = (tag: string) => {
  let hash = 0;
  for (const char of tag.toLowerCase()) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return TAG_HUES[hash % TAG_HUES.length]!;
};

function CellValueView({
  value,
  type,
  label,
  canWrite,
}: {
  value: CellValue | undefined;
  type: ColumnType;
  label: string;
  canWrite: boolean;
}) {
  if (type === "checkbox")
    return (
      <input
        type="checkbox"
        aria-label={label}
        tabIndex={-1}
        checked={cellText(value).toLowerCase() === "true"}
        disabled={!canWrite}
        // The grid's click handler writes it.
        onChange={() => {}}
      />
    );
  if (value === undefined) return <div className="live-table-value" />;
  if (type === "tag")
    return (
      <div className="live-table-value">
        {cellText(value)
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
          .map((tag, at) => (
            <Fragment key={at}>
              <span
                className="live-table-tag"
                style={{ "--tag-hue": tagHue(tag) } as CSSProperties}
              >
                {tag}
              </span>{" "}
            </Fragment>
          ))}
      </div>
    );
  const href = type === "url" ? cellHref(value) : null;
  return (
    <div className="live-table-value">
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" tabIndex={-1}>
          {cellText(value).replace(/^https?:\/\/(www\.)?/i, "")}
        </a>
      ) : type === "number" && typeof value === "number" ? (
        value.toLocaleString("en-US", { maximumFractionDigits: 20 })
      ) : (
        cellText(value)
      )}
    </div>
  );
}

/** A small panel under `anchor`, in the top layer so the scrolling table
 * doesn't clip it. The browser closes it on Escape or a press outside. */
function Popover({
  anchor,
  label,
  onClose,
  children,
}: {
  anchor: Element;
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const dom = panel.current;
    if (!dom) return;
    dom.showPopover?.();
    const box = anchor.getBoundingClientRect();
    const view = dom.ownerDocument.documentElement;
    const left = Math.min(box.left, view.clientWidth - dom.offsetWidth - 8);
    const below = box.bottom + 4;
    const fits = below + dom.offsetHeight <= view.clientHeight - 8;
    dom.style.left = `${Math.max(8, left)}px`;
    dom.style.top = `${fits ? below : Math.max(8, box.top - dom.offsetHeight - 4)}px`;
    dom.querySelector<HTMLElement>("input:not(:disabled), button")?.focus();
    const closed = (event: Event) => {
      if ((event as ToggleEvent).newState === "closed") onClose();
    };
    const scrolled = (event: Event) => {
      if (!dom.contains(event.target as Node)) onClose();
    };
    dom.addEventListener("toggle", closed);
    dom.ownerDocument.addEventListener("scroll", scrolled, { capture: true, passive: true });
    return () => {
      dom.removeEventListener("toggle", closed);
      dom.ownerDocument.removeEventListener("scroll", scrolled, { capture: true });
      if (dom.contains(dom.ownerDocument.activeElement) && anchor instanceof HTMLElement)
        anchor.focus({ preventScroll: true });
    };
  }, [anchor, onClose]);
  return (
    <div
      ref={panel}
      popover="auto"
      role="dialog"
      aria-label={label}
      className="live-table-menu"
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        if ((event.target as Element).matches("select")) return;
        event.preventDefault();
        const items = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            "input:not(:disabled), select, button",
          ),
        ];
        const at = items.indexOf(event.target as HTMLElement);
        items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }}
    >
      {children}
    </div>
  );
}

/** A name written when the person presses Enter or leaves the field. */
function NameField({
  label,
  value,
  placeholder,
  disabled = false,
  onSave,
  onDone,
}: {
  label: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onSave: (value: string) => unknown;
  onDone: () => void;
}) {
  const [text, setText] = useState(value);
  const typed = useRef(text);
  typed.current = text;
  const save = useRef(onSave);
  save.current = onSave;
  const cancelled = useRef(false);
  // The panel can close before the field blurs.
  useEffect(
    () => () => {
      const next = typed.current.trim();
      if (!cancelled.current && typed.current !== value && next !== value) save.current(next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  return (
    <label className="live-table-field">
      <span>{label}</span>
      <input
        value={text}
        placeholder={placeholder}
        disabled={disabled}
        maxLength={120}
        onFocus={(event) => event.target.select()}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") cancelled.current = true;
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          onDone();
        }}
      />
    </label>
  );
}

function CopyItem({
  text,
  onDone,
  children,
}: {
  text: string;
  onDone: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).catch(() => {});
        onDone();
      }}
    >
      {children}
    </button>
  );
}
