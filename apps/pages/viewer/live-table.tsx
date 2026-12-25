// Draws one live table (wordgard-live-tables.ts): an editable grid, or a feed
// of cards, over the same rows.
//
// The grid is the Page's own inline table: the same markup and classes, sized
// by the same column layout (model/table-layout.ts), so wordgard-prose.css
// styles both. A cell opens in place on click and commits on Enter, Tab or
// blur. What a cell shows until the host confirms is table-edits.ts's.
//
// Filtering, sorting and the choice of layout are this reader's alone.
import "./live-table.css";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  LayoutList,
  MoreHorizontal,
  Plus,
  Search,
  Table as TableIcon,
} from "lucide-react";
import { Menu, MenuItem } from "./live-table-menu.tsx";
import { Cell as CellNode, HeaderCell, Table, TableRow as RowNode } from "wordgard/types";
import { Leaf } from "wordgard/doc";
import { parseMarkdown } from "../model/markdown-import.ts";
import { nativeReadSpans } from "../model/native-read.ts";
import { renderNode } from "../model/page-preview.ts";
import { computeTableLayout } from "../model/table-layout.ts";
import { encode } from "../model/wordgard-doc.ts";
import {
  COLUMN_TYPES,
  cellProblem,
  cellText,
  compareCells,
  parseCell,
  type ColumnType,
  type TableColumn,
  type TableRow,
  type TableSnapshot,
} from "../shared/tables.ts";
import { previewNodes } from "./PagePreview.tsx";
import { useStore, type ReadableStore, type Store } from "./store.ts";
import { cellKey } from "./table-edits.ts";
import type { TableEdits, TableSaveOutcome } from "./table-edits.ts";
import {
  columnAdded,
  columnDeleted,
  columnRetyped,
  renamed,
  rowAdded,
  rowDeleted,
  type TableRequest,
  type TableStep,
} from "./table-history.ts";
import { IDLE, shownCell, type Cell, type CellState } from "./table-cell-machine.ts";
import { browserTableMeasurer } from "./table-metrics.ts";
import type { HeldTable, TableProjection } from "./table-replicas.ts";
import { syncScrollIndicators } from "./wordgard-tables.ts";

export type LiveTableOptions = {
  held: HeldTable | null;
  pageId: string;
  tableId: string;
  editable$: ReadableStore<boolean>;
};
type Layout = "grid" | "cards";
type Target = { rowId: string; columnId: string };
type ColumnChange = "delete" | { name: string } | { type: ColumnType };
type Sort = { columnId: string; descending: boolean } | null;
/** What a cell can ask the table to do. One object for the table's life, so a
 * memoized cell doesn't redraw when another cell changes. */
type Actions = {
  open(target: Target): void;
  close(target: Target, move?: "next" | "previous" | "down" | "stay"): void;
  edits: TableEdits;
};

const TYPE_LABELS: Record<ColumnType, string> = {
  text: "Text",
  markdown: "Markdown",
  number: "Number",
  date: "Date",
  url: "Link",
  tag: "Tag",
  checkbox: "Checkbox",
};
const PHONE = "(max-width: 600px)";
/** Rows drawn or skipped together, and the height one is taken to have until
 * it has been drawn. */
const CHUNK = { grid: { rows: 40, height: 46 }, cards: { rows: 12, height: 190 } };

const newId = (prefix: string) =>
  `${prefix}_${Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;

export function mount(container: HTMLElement, options: LiveTableOptions): { destroy(): void } {
  const root = createRoot(container);
  if (!options.held) {
    root.render(<p className="live-table-status">This table isn&apos;t on this Page.</p>);
    return { destroy: () => root.unmount() };
  }
  const { edits, table$ } = options.held;
  let projection: TableProjection = { status: "pending" };
  const render = () =>
    root.render(<Projected projection={projection} {...options} edits={edits} />);
  const following = table$.subscribe((next) => {
    projection = next;
    render();
  });
  return {
    destroy() {
      following.unsubscribe();
      root.unmount();
    },
  };
}

function Projected({
  projection,
  edits,
  ...options
}: LiveTableOptions & { projection: TableProjection; edits: TableEdits }) {
  if (projection.status === "ready")
    return <LiveTable table={projection.table} edits={edits} {...options} />;
  return (
    <p className="live-table-status" role="status">
      {projection.status === "pending" ? "Loading table…" : projection.sentence}
    </p>
  );
}

function layoutPreference(pageId: string, tableId: string): [string, Layout | null] {
  const key = `nteract.pages.live-table.${pageId}.${tableId}`;
  try {
    const stored = localStorage.getItem(key);
    return [key, stored === "grid" || stored === "cards" ? stored : null];
  } catch {
    return [key, null];
  }
}

function LiveTable({
  table,
  edits,
  pageId,
  tableId,
  editable$,
}: Omit<LiveTableOptions, "held"> & { table: TableSnapshot; edits: TableEdits }) {
  const editable = useStore(editable$);
  const states = useStore(edits.cells$);
  const lost = useStore(edits.lost$);
  const [active, setActive] = useState<Target | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // What a delete took, with the way back in reach of a phone.
  const [undoable, setUndoable] = useState<string | null>(null);
  const [preferenceKey, preferred] = layoutPreference(pageId, tableId);
  // On a phone a table with notes opens as cards: they read without scrolling
  // sideways.
  const [layout, setLayout] = useState<Layout>(
    () =>
      preferred ??
      (globalThis.matchMedia?.(PHONE).matches &&
      table.columns.some(({ type }) => type === "markdown")
        ? "cards"
        : "grid"),
  );
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  // A commit doesn't move a row out from under the person: order and filter
  // follow the stored values, never the ones being saved.
  const rows = useMemo(() => {
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const found = words.length
      ? table.rows.filter(({ cells }) => {
          const text = Object.values(cells).map(cellText).join("\n").toLowerCase();
          return words.every((word) => text.includes(word));
        })
      : table.rows;
    if (!sort || !table.columns.some(({ id }) => id === sort.columnId)) return found;
    const sign = sort.descending ? -1 : 1;
    return [...found].sort((a, b) => {
      const x = a.cells[sort.columnId];
      const y = b.cells[sort.columnId];
      if (x === undefined || y === undefined)
        return Number(x === undefined) - Number(y === undefined);
      return compareCells(x, y) * sign;
    });
  }, [table, query, sort]);

  const latest = useRef({ rows, table, columns: table.columns, editable });
  latest.current = { rows, table, columns: table.columns, editable };

  const run = useCallback(
    async (request: TableRequest, record: TableStep): Promise<TableSaveOutcome> => {
      setProblem(null);
      setUndoable(null);
      const outcome = await edits.run(request, record);
      if (outcome.status === "refused" || outcome.status === "retryable")
        setProblem(outcome.message);
      return outcome;
    },
    [edits],
  );
  const replay = useCallback(
    async (direction: "undo" | "redo") => {
      if (!latest.current.editable) return;
      // The notice's own button goes with the notice.
      if (document.activeElement?.closest(".live-table-problem"))
        root.current?.focus({ preventScroll: true });
      setProblem(null);
      setUndoable(null);
      setProblem(await edits.replay(direction));
    },
    [edits],
  );
  const addRow = useCallback(
    async (after?: string | null) => {
      const columnId = latest.current.columns[0]?.id;
      const row_id = newId("row");
      setQuery("");
      const request = {
        upsert_rows: [{ row_id, ...(after !== undefined && { after_row_id: after }) }],
      };
      const outcome = await run(request, rowAdded(request, row_id));
      if (outcome.status === "ok" && columnId) setActive({ rowId: row_id, columnId });
    },
    [run],
  );
  const addColumn = (after?: string | null) => {
    const column_id = newId("col");
    const request = {
      columns: [
        {
          column_id,
          name: `Column ${table.columns.length + 1}`,
          ...(after !== undefined && { after_column_id: after }),
        },
      ],
    };
    return run(request, columnAdded(request, column_id));
  };
  const remove = async (request: TableRequest, step: TableStep) => {
    const outcome = await run(request, step);
    if (outcome.status === "ok" && step.type === "table") setUndoable(step.done);
  };
  const deleteRow = (row: TableRow) => {
    const { rows } = latest.current;
    const at = rows.findIndex(({ id }) => id === row.id);
    const beside = rows[at + 1] ?? rows[at - 1];
    // The menu's button goes with its row, so the focus moves to the next one.
    focusCell(root.current, beside?.id, table.columns[0]?.id ?? "");
    void remove({ delete_rows: [row.id] }, rowDeleted(latest.current.table, row));
  };
  const changeColumn = (column: TableColumn, change: ColumnChange) => {
    const column_id = column.id;
    if (change === "delete") {
      // The menu's button goes with its column.
      root.current?.focus({ preventScroll: true });
      void remove({ delete_columns: [column_id] }, columnDeleted(table, column));
    } else if ("name" in change)
      void run(
        { columns: [{ column_id, name: change.name }] },
        renamed(column_id, column.name, change.name),
      );
    else
      void run(
        { columns: [{ column_id, type: change.type }] },
        columnRetyped(table, column, change.type),
      );
  };

  const pending = useRef<Target | null>(null);
  useLayoutEffect(() => {
    const target = pending.current;
    pending.current = null;
    if (target) focusCell(root.current, target.rowId, target.columnId);
  }, [active]);
  const actions = useMemo<Actions>(
    () => ({
      edits,
      open(target) {
        if (latest.current.editable) setActive(target);
      },
      close(target, move) {
        const { rows, columns } = latest.current;
        const at = rows.findIndex(({ id }) => id === target.rowId);
        const column = columns.findIndex(({ id }) => id === target.columnId);
        if (move === "next" || move === "previous") {
          const index = at * columns.length + column + (move === "next" ? 1 : -1);
          const row = rows[Math.floor(index / columns.length)];
          if (index >= 0 && row) {
            const { id, type } = columns[index % columns.length];
            // A checkbox has no editor to open: the cell itself takes the focus.
            setActive(type === "checkbox" ? null : { rowId: row.id, columnId: id });
            if (type === "checkbox") focusCell(root.current, row.id, id);
            return;
          }
          // Tab in the last cell adds a row, as it does in an inline table.
          if (move === "next") void addRow();
          else pending.current = target;
        }
        setActive((current) =>
          current?.rowId === target.rowId && current.columnId === target.columnId ? null : current,
        );
        if (move === "down" && focusCell(root.current, rows[at + 1]?.id, target.columnId)) return;
        // This cell is drawn again once its editor has closed.
        if (move === "down" || move === "stay") pending.current = target;
      },
    }),
    [edits, addRow],
  );

  const choose = (next: Layout) => {
    setLayout(next);
    try {
      localStorage.setItem(preferenceKey, next);
    } catch {}
  };
  const rowMenu = (row: TableRow) =>
    editable && (
      <RowMenu
        onAbove={() => {
          const { rows: all } = latest.current.table;
          const index = all.findIndex(({ id }) => id === row.id);
          void addRow(index > 0 ? all[index - 1].id : null);
        }}
        onBelow={() => void addRow(row.id)}
        onDelete={() => deleteRow(row)}
      />
    );
  const shared = { rows, columns: table.columns, states, active, actions, editable, rowMenu };
  const large = table.rows.length > 30;
  const count =
    rows.length === table.rows.length
      ? `${table.rows.length.toLocaleString()} ${table.rows.length === 1 ? "row" : "rows"}`
      : `${rows.length.toLocaleString()} of ${table.rows.length.toLocaleString()} rows`;

  return (
    <div
      className="live-table"
      ref={root}
      // Holds the focus when what had it is gone, so the keys still reach undo.
      tabIndex={-1}
      data-layout={layout}
      onKeyDown={(event) => {
        // A field has its own undo until it is committed.
        if ((event.target as HTMLElement).matches("input, textarea")) return;
        if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
        const key = event.key.toLowerCase();
        if (key !== "z" && !(key === "y" && event.ctrlKey)) return;
        event.preventDefault();
        void replay(key === "y" || event.shiftKey ? "redo" : "undo");
      }}
    >
      <div className="live-table-bar">
        <InlineText
          className="live-table-title"
          label="Table title"
          value={table.title}
          editable={editable}
          onCommit={(title) => void run({ title }, renamed(null, table.title, title))}
        />
        <span className="live-table-count">{count}</span>
        {table.rows.length > 8 && (
          <label className="live-table-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              placeholder="Find"
              aria-label="Find rows"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
        )}
        <div className="live-table-layouts" role="group" aria-label="Layout">
          <button
            type="button"
            aria-pressed={layout === "grid"}
            aria-label="Grid"
            title="Grid"
            onClick={() => choose("grid")}
          >
            <TableIcon size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-pressed={layout === "cards"}
            aria-label="Cards"
            title="Cards"
            onClick={() => choose("cards")}
          >
            <LayoutList size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      {layout === "grid" ? (
        <Grid
          {...shared}
          scroller={scroller}
          large={large}
          sort={sort}
          onSort={setSort}
          onAddColumn={(after) => void addColumn(after)}
          onColumn={changeColumn}
        />
      ) : (
        <div className="live-table-cards" data-large={large || undefined} ref={scroller}>
          <Chunks rows={rows} kind="cards" scroller={scroller} active={active}>
            {(row) => <Card key={row.id} row={row} {...shared} />}
          </Chunks>
        </div>
      )}
      {!rows.length && (
        <p className="live-table-empty">{query ? "No rows match." : "No rows yet."}</p>
      )}
      {editable && (
        <button type="button" className="live-table-add" onClick={() => void addRow()}>
          <Plus size={15} aria-hidden="true" /> Add row
        </button>
      )}
      {undoable && editable && (
        <p className="live-table-problem" role="status">
          {undoable}{" "}
          <button type="button" onClick={() => void replay("undo")}>
            Undo
          </button>
        </p>
      )}
      {lost.length > 0 && (
        <div className="live-table-problem" role="alert">
          <p>The cell you were editing was deleted, so this wasn&apos;t saved:</p>
          {lost.map((text, index) => (
            <blockquote key={index}>{text}</blockquote>
          ))}
          <button type="button" onClick={() => edits.dismissLost()}>
            Dismiss
          </button>
        </div>
      )}
      {problem && (
        <p className="live-table-problem" role="alert">
          {problem}{" "}
          <button type="button" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      )}
    </div>
  );
}

function focusCell(root: HTMLElement | null, rowId: string | undefined, columnId: string): boolean {
  if (!root || rowId === undefined) return false;
  const cell = root.querySelector<HTMLElement>(
    `[data-cell="${CSS.escape(`${rowId} ${columnId}`)}"]`,
  );
  cell?.focus();
  return !!cell;
}

type RowsProps = {
  rows: TableRow[];
  columns: TableColumn[];
  states: ReadonlyMap<string, CellState>;
  active: Target | null;
  actions: Actions;
  editable: boolean;
  rowMenu: (row: TableRow) => ReactNode;
};

/** Column widths from the layout an inline table of the same text would get.
 * Worked out again when the columns change, not on each keystroke. */
function useColumnLayout(columns: TableColumn[], rows: TableRow[]) {
  const shape = columns.map(({ id, name, type }) => `${id}:${type}:${name}`).join("\0");
  const sampled = Math.min(rows.length, 60);
  return useMemo(() => {
    if (!columns.length) return { widths: [], minWidth: 0 };
    const text = (value: string) => (value ? [Leaf.text(value.slice(0, 200))] : []);
    // The layout measures text alone. The added letters stand for the menu
    // button beside a header, and for a tag's border and padding.
    const drawn = ({ id, type }: TableColumn, cells: TableRow["cells"]) => {
      const [line] = cellText(cells[id]).split("\n");
      return type === "tag" && line ? `${line}mm` : line;
    };
    const node = Table.create([
      RowNode.create(columns.map(({ name }) => HeaderCell.create(text(`${name}mmm`)))),
      ...rows
        .slice(0, sampled)
        .map(({ cells }) =>
          RowNode.create(columns.map((column) => CellNode.create(text(drawn(column, cells))))),
        ),
    ]);
    const layout = computeTableLayout(node, { measure: browserTableMeasurer() ?? undefined });
    return {
      widths: layout.columns.map(({ widthPct }) => widthPct),
      // The layout's floor suits a handful of prose columns. A wide table
      // scrolls before its columns get too narrow to edit in.
      minWidth: Math.max(layout.minWidthPx, columns.length > 4 ? columns.length * 132 : 0),
    };
    // `rows` is read once per shape and sample size on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, sampled === 0]);
}

function Grid({
  scroller,
  large,
  sort,
  onSort,
  onAddColumn,
  onColumn,
  rowMenu,
  ...shared
}: RowsProps & {
  scroller: import("react").RefObject<HTMLDivElement | null>;
  large: boolean;
  sort: Sort;
  onSort: (sort: Sort) => void;
  onAddColumn: (after?: string | null) => void;
  onColumn: (column: TableColumn, change: ColumnChange) => void;
}) {
  const { rows, columns, states, active, actions, editable } = shared;
  const { widths, minWidth } = useColumnLayout(columns, rows);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const sync = () => syncScrollIndicators(element);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [scroller, columns.length]);

  const move = (event: KeyboardEvent<HTMLElement>) => {
    const cell = (event.target as HTMLElement).closest<HTMLElement>("[data-cell]");
    if (!cell || cell !== event.target) return;
    const [rowId, columnId] = (cell.dataset.cell ?? "").split(" ");
    const at = rows.findIndex(({ id }) => id === rowId);
    const column = columns.findIndex(({ id }) => id === columnId);
    const [down, right] =
      { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[event.key] ??
      [];
    if (down === undefined || right === undefined) return;
    const row = rows[at + down];
    const next = columns[column + right];
    if (row && next && focusCell(scroller.current, row.id, next.id)) event.preventDefault();
  };
  return (
    <div className="pages-table-block" data-table-cols={columns.length}>
      <div
        className="pages-table-scroll live-table-scroll"
        data-large={large || undefined}
        ref={scroller}
        onKeyDown={move}
      >
        <table
          style={{ "--pages-table-min-width": `${minWidth}px` } as import("react").CSSProperties}
        >
          <colgroup>
            {columns.map(({ id }, index) => (
              <col key={id} style={{ width: `${widths[index] ?? 100 / columns.length}%` }} />
            ))}
            {editable && <col style={{ width: "40px" }} />}
          </colgroup>
          <tbody className="live-table-head">
            <tr>
              {columns.map((column, index) => (
                <ColumnHeader
                  key={column.id}
                  column={column}
                  editable={editable}
                  sort={sort?.columnId === column.id ? sort : null}
                  onSort={onSort}
                  onColumn={onColumn}
                  onInsert={(side) =>
                    onAddColumn(side === "after" ? column.id : (columns[index - 1]?.id ?? null))
                  }
                />
              ))}
              {editable && (
                <th data-table-header="true" className="live-table-tail">
                  <button
                    type="button"
                    aria-label="Add column"
                    title="Add column"
                    onClick={() => onAddColumn()}
                  >
                    <Plus size={15} aria-hidden="true" />
                  </button>
                </th>
              )}
            </tr>
          </tbody>
          <Chunks rows={rows} kind="grid" scroller={scroller} active={active}>
            {(row) => (
              <GridRow
                key={row.id}
                row={row}
                columns={columns}
                states={statesOf(states, row.id, columns)}
                active={active?.rowId === row.id ? active.columnId : null}
                actions={actions}
                editable={editable}
                menu={rowMenu}
              />
            )}
          </Chunks>
        </table>
      </div>
    </div>
  );
}

const NO_STATES: ReadonlyMap<string, CellState> = new Map();
/** A row's cell states, the same empty map while it has none. */
function statesOf(
  states: ReadonlyMap<string, CellState>,
  rowId: string,
  columns: TableColumn[],
): ReadonlyMap<string, CellState> {
  if (!states.size) return NO_STATES;
  const own = new Map<string, CellState>();
  for (const { id } of columns) {
    const state = states.get(cellKey(rowId, id));
    if (state) own.set(id, state);
  }
  return own.size ? own : NO_STATES;
}

const GridRow = memo(
  function GridRow({
    row,
    columns,
    states,
    active,
    actions,
    editable,
    menu,
  }: {
    row: TableRow;
    columns: TableColumn[];
    states: ReadonlyMap<string, CellState>;
    active: string | null;
    actions: Actions;
    editable: boolean;
    menu: (row: TableRow) => ReactNode;
  }) {
    return (
      <tr data-row-id={row.id}>
        {columns.map((column) => (
          <td key={column.id} data-auto-align={column.type === "number" ? "right" : undefined}>
            <TableCell
              rowId={row.id}
              column={column}
              value={row.cells[column.id] ?? null}
              state={states.get(column.id) ?? IDLE}
              editing={active === column.id}
              editable={editable}
              actions={actions}
            />
          </td>
        ))}
        {editable && <td className="live-table-tail">{menu(row)}</td>}
      </tr>
    );
  },
  // `menu` is new on each render, and any of them will do: it reads the table
  // when it is used.
  (a, b) =>
    a.row === b.row &&
    a.columns === b.columns &&
    a.states === b.states &&
    a.active === b.active &&
    a.editable === b.editable,
);

/** One row as a card: its first column as the heading, short fields on a line,
 * and markdown in full. */
function Card({
  row,
  columns,
  states,
  active,
  actions,
  editable,
  rowMenu,
}: RowsProps & { row: TableRow }) {
  const cell = (column: TableColumn) => (
    <TableCell
      rowId={row.id}
      column={column}
      value={row.cells[column.id] ?? null}
      state={states.get(cellKey(row.id, column.id)) ?? IDLE}
      editing={active?.rowId === row.id && active.columnId === column.id}
      editable={editable}
      actions={actions}
      full
    />
  );
  const heading = columns.find(({ type }) => type === "text") ?? columns[0];
  const rest = columns.filter((column) => column !== heading);
  // An empty field is worth its space only to someone who can fill it.
  const shown = ({ id }: TableColumn) =>
    editable || row.cells[id] !== undefined || states.has(cellKey(row.id, id));
  const fields = rest.filter((column) => column.type !== "markdown" && shown(column));
  const notes = rest.filter((column) => column.type === "markdown" && shown(column));
  return (
    <div className="live-table-card" role="article" data-row-id={row.id}>
      <header>
        {heading && <div className="live-table-card-title">{cell(heading)}</div>}
        {rowMenu(row)}
      </header>
      {fields.length > 0 && (
        <dl>
          {fields.map((column) => (
            <div key={column.id}>
              <dt>{column.name}</dt>
              <dd>{cell(column)}</dd>
            </div>
          ))}
        </dl>
      )}
      {notes.map((column) => (
        <div key={column.id} className="live-table-notes">
          {notes.length > 1 && <span className="live-table-notes-label">{column.name}</span>}
          {cell(column)}
        </div>
      ))}
    </div>
  );
}

/**
 * `rows` drawn in runs. A run far from the scroller's viewport is one empty
 * box of the height it last had, so a table of thousands of rows of any height
 * scrolls without drawing them all.
 */
function Chunks({
  rows,
  kind,
  scroller,
  active,
  children,
}: {
  rows: TableRow[];
  kind: "grid" | "cards";
  scroller: import("react").RefObject<HTMLDivElement | null>;
  active: Target | null;
  children: (row: TableRow) => ReactNode;
}) {
  const size = CHUNK[kind].rows;
  const chunks: ReactNode[] = [];
  for (let start = 0; start < rows.length; start += size) {
    const part = rows.slice(start, start + size);
    chunks.push(
      <Chunk
        key={start}
        kind={kind}
        count={part.length}
        first={start === 0}
        scroller={scroller}
        // The open editor stays drawn wherever it scrolls to.
        pinned={!!active && part.some(({ id }) => id === active.rowId)}
      >
        {() => part.map(children)}
      </Chunk>,
    );
  }
  return <>{chunks}</>;
}

function Chunk({
  kind,
  count,
  first,
  scroller,
  pinned,
  children,
}: {
  kind: "grid" | "cards";
  count: number;
  first: boolean;
  scroller: import("react").RefObject<HTMLDivElement | null>;
  pinned: boolean;
  children: () => ReactNode;
}) {
  const element = useRef<HTMLElement | null>(null);
  const height = useRef(0);
  const [near, setNear] = useState(first);
  const drawn = near || pinned;
  useEffect(() => {
    if (!element.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) height.current = entry.boundingClientRect.height;
        setNear(entry.isIntersecting);
      },
      { root: scroller.current, rootMargin: "800px 0px" },
    );
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [scroller]);
  const space = height.current || count * CHUNK[kind].height;
  const ref = (node: HTMLElement | null) => {
    element.current = node;
  };
  if (kind === "cards")
    return (
      <div ref={ref} className="live-table-run" style={drawn ? undefined : { height: space }}>
        {drawn && children()}
      </div>
    );
  return (
    <tbody ref={ref}>
      {drawn ? (
        children()
      ) : (
        <tr aria-hidden="true">
          <td className="live-table-gap" style={{ height: space }} />
        </tr>
      )}
    </tbody>
  );
}

const TableCell = memo(function TableCell({
  rowId,
  column,
  value,
  state,
  editing,
  editable,
  actions,
  full = false,
}: {
  rowId: string;
  column: TableColumn;
  value: Cell;
  state: CellState;
  editing: boolean;
  editable: boolean;
  actions: Actions;
  /** Show all of a markdown value, not its first lines. */
  full?: boolean;
}) {
  const target = { rowId, columnId: column.id };
  const shown = shownCell(state, value);
  const step = (event: Parameters<TableEdits["step"]>[2]) =>
    actions.edits.step(rowId, column.id, event);
  // Someone else's value arriving here is worth a glance.
  const previous = useRef(value);
  const cell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Restarted on the same element, which may hold the focus.
    if (previous.current !== value && state.name === "idle" && cell.current) {
      delete cell.current.dataset.fresh;
      void cell.current.offsetWidth;
      cell.current.dataset.fresh = "true";
    }
    previous.current = value;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  if (editing && editable && column.type !== "checkbox")
    return (
      <CellEditor
        column={column}
        value={shown}
        typing$={actions.edits.typing$}
        onCommit={(typed, opened, move) => {
          const next = parseCell(column.type, typed);
          const problem = next === null ? null : cellProblem(column.type, next);
          // A refused value was never the table's, so the edit builds on what is.
          const base = state.name === "refused" ? value : opened;
          if (problem)
            step({ type: "invalid", value: typed, message: `A ${column.type} cell ${problem}.` });
          else if (next !== base) step({ type: "commit", value: next, base });
          else if (state.name === "refused") step({ type: "discard" });
          actions.close(target, move);
        }}
        onCancel={() => actions.close(target, "stay")}
      />
    );
  const toggle = () => step({ type: "commit", value: shown === true ? null : true, base: shown });
  const open = () => (column.type === "checkbox" ? editable && toggle() : actions.open(target));
  return (
    <>
      <div
        ref={cell}
        className="live-cell"
        data-type={column.type}
        data-cell={`${rowId} ${column.id}`}
        data-save={state.name === "idle" ? undefined : state.name}
        data-full={full || undefined}
        tabIndex={editable ? 0 : -1}
        role={column.type === "checkbox" ? "checkbox" : editable ? "button" : undefined}
        aria-checked={column.type === "checkbox" ? shown === true : undefined}
        aria-label={
          editable || column.type === "checkbox"
            ? `${column.name}: ${cellText(shown) || "empty"}`
            : undefined
        }
        onClick={(event) => {
          // A link opens; the rest of its cell edits it.
          if ((event.target as HTMLElement).closest("a")) return;
          // Selecting text to copy isn't a click to edit.
          if (!globalThis.getSelection?.()?.isCollapsed) return;
          open();
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === "F2" || event.key === " ") {
            event.preventDefault();
            open();
          } else if (editable && (event.key === "Backspace" || event.key === "Delete")) {
            event.preventDefault();
            if (shown !== null) step({ type: "commit", value: null, base: shown });
          }
        }}
      >
        <CellValueView type={column.type} value={shown} full={full} />
      </div>
      {state.name === "retrying" && <p className="live-cell-note">Not saved yet. Retrying…</p>}
      {state.name === "refused" && (
        <p className="live-cell-note" data-tone="problem" role="alert">
          {state.message}{" "}
          <button type="button" onClick={() => step({ type: "discard" })}>
            Discard
          </button>
        </p>
      )}
      {state.name === "conflict" && (
        <p className="live-cell-note" data-tone="problem" role="alert">
          Someone changed this to “{cellText(state.theirs).slice(0, 80) || "empty"}”.{" "}
          <button type="button" onClick={() => step({ type: "keep" })}>
            Keep mine
          </button>{" "}
          <button type="button" onClick={() => step({ type: "discard" })}>
            Use theirs
          </button>
        </p>
      )}
    </>
  );
});

function CellValueView({ type, value, full }: { type: ColumnType; value: Cell; full: boolean }) {
  if (type === "checkbox")
    return <span className="live-check" data-checked={value === true} aria-hidden="true" />;
  if (value === null) return null;
  const text = cellText(value);
  if (type === "tag") return <span className="live-tag">{text}</span>;
  if (type === "url" && cellProblem("url", value) === null)
    return (
      <a href={text} target="_blank" rel="noreferrer noopener">
        {text.replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/$/, "")}
      </a>
    );
  if (type === "markdown") return full ? <Markdown source={text} /> : <>{text}</>;
  if (type === "number" && typeof value === "number")
    return <>{value.toLocaleString(undefined, { maximumFractionDigits: 6 })}</>;
  return <>{text}</>;
}

/** A cell's Markdown, drawn as the Page draws its own. */
const Markdown = memo(function Markdown({ source }: { source: string }) {
  const content = useMemo(() => {
    try {
      const { nodes, metadata } = nativeReadSpans(encode(parseMarkdown(source)));
      return nodes.flatMap((node) => renderNode(node, undefined, metadata));
    } catch {
      return null;
    }
  }, [source]);
  return content ? (
    <div className="live-markdown">{previewNodes(content, "cell")}</div>
  ) : (
    <>{source}</>
  );
});

function CellEditor({
  column,
  value,
  typing$,
  onCommit,
  onCancel,
}: {
  column: TableColumn;
  value: Cell;
  typing$: Store<boolean>;
  /** `opened` is what the cell showed when the editor opened. A change that
   * arrives while it is open is the host's to notice, from this. */
  onCommit: (typed: string, opened: Cell, move?: "next" | "previous" | "down") => void;
  onCancel: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  // Closing the editor blurs it; only the first of the two commits.
  const settled = useRef(false);
  const opened = useRef(value);
  const finish = (move?: "next" | "previous" | "down", element = field.current) => {
    if (settled.current || !element) return;
    settled.current = true;
    commit.current(element.value, opened.current, move);
  };
  const commit = useRef(onCommit);
  commit.current = onCommit;
  const fit = () => {
    const element = field.current;
    if (!element) return;
    element.style.height = "0";
    element.style.height = `${element.scrollHeight}px`;
  };
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    fit();
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    return () => {
      // The row was deleted, or the table went out of view or changed layout.
      // Closing the editor any other way has settled it already.
      if (element.value !== element.defaultValue) finish(undefined, element);
      typing$.update(() => false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const lines = column.type === "markdown" || column.type === "text";
  return (
    <textarea
      ref={field}
      className="live-cell-editor"
      data-type={column.type}
      rows={1}
      defaultValue={cellText(value)}
      aria-label={column.name}
      placeholder={column.type === "date" ? "2026-01-31" : undefined}
      inputMode={column.type === "number" ? "decimal" : column.type === "url" ? "url" : undefined}
      spellCheck={lines}
      onInput={(event) => {
        fit();
        const { value, defaultValue } = event.currentTarget;
        typing$.update(() => value !== defaultValue);
      }}
      onBlur={() => finish()}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          settled.current = true;
          onCancel();
        } else if (event.key === "Tab") {
          event.preventDefault();
          finish(event.shiftKey ? "previous" : "next");
        } else if (event.key === "Enter" && !(lines && event.shiftKey)) {
          event.preventDefault();
          finish("down");
        }
      }}
    />
  );
}

/** A line of text that becomes an input on click: a title or a column name. */
function InlineText({
  value,
  label,
  className,
  editable,
  onCommit,
}: {
  value: string;
  label: string;
  className: string;
  editable: boolean;
  onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null)
    return editable ? (
      <button
        type="button"
        className={className}
        aria-label={`${label}: ${value}. Rename`}
        onClick={() => setDraft(value)}
      >
        {value}
      </button>
    ) : (
      <span className={className}>{value}</span>
    );
  const finish = (commit: boolean) => {
    setDraft(null);
    const next = draft.trim();
    if (commit && next && next !== value) onCommit(next);
  };
  return (
    <input
      className={className}
      aria-label={label}
      value={draft}
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") finish(true);
        else if (event.key === "Escape") finish(false);
      }}
    />
  );
}

function ColumnHeader({
  column,
  editable,
  sort,
  onSort,
  onColumn,
  onInsert,
}: {
  column: TableColumn;
  editable: boolean;
  sort: Sort;
  onSort: (sort: Sort) => void;
  onColumn: (column: TableColumn, change: ColumnChange) => void;
  onInsert: (side: "before" | "after") => void;
}) {
  const order = (descending: boolean) =>
    onSort(sort?.descending === descending ? null : { columnId: column.id, descending });
  return (
    <th
      data-table-header="true"
      scope="col"
      aria-sort={sort ? (sort.descending ? "descending" : "ascending") : undefined}
    >
      <div className="live-table-column">
        <InlineText
          className="live-table-name"
          label="Column name"
          value={column.name}
          editable={editable}
          onCommit={(name) => onColumn(column, { name })}
        />
        <Menu
          label={`${column.name} column options`}
          icon={
            sort ? (
              sort.descending ? (
                <ArrowDown size={14} aria-hidden="true" />
              ) : (
                <ArrowUp size={14} aria-hidden="true" />
              )
            ) : (
              <ChevronDown size={14} aria-hidden="true" />
            )
          }
        >
          <MenuItem onSelect={() => order(false)}>
            {sort?.descending === false ? "Clear sort" : "Sort ascending"}
          </MenuItem>
          <MenuItem onSelect={() => order(true)}>
            {sort?.descending ? "Clear sort" : "Sort descending"}
          </MenuItem>
          {editable && (
            <>
              <hr />
              {COLUMN_TYPES.map((type) => (
                <MenuItem
                  key={type}
                  checked={type === column.type}
                  onSelect={() => {
                    if (type !== column.type) onColumn(column, { type });
                  }}
                >
                  {TYPE_LABELS[type]}
                </MenuItem>
              ))}
              <hr />
              <MenuItem onSelect={() => onInsert("before")}>Insert column left</MenuItem>
              <MenuItem onSelect={() => onInsert("after")}>Insert column right</MenuItem>
              <MenuItem onSelect={() => onColumn(column, "delete")}>Delete column</MenuItem>
            </>
          )}
        </Menu>
      </div>
    </th>
  );
}

function RowMenu({
  onAbove,
  onBelow,
  onDelete,
}: {
  onAbove: () => void;
  onBelow: () => void;
  onDelete: () => void;
}) {
  return (
    <Menu
      label="Row options"
      className="live-table-row-menu"
      icon={<MoreHorizontal size={15} aria-hidden="true" />}
    >
      <MenuItem onSelect={onAbove}>Insert row above</MenuItem>
      <MenuItem onSelect={onBelow}>Insert row below</MenuItem>
      <hr />
      <MenuItem onSelect={onDelete}>Delete row</MenuItem>
    </Menu>
  );
}
