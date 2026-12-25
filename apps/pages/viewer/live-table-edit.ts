// How a person edits a live table's grid, without the DOM: which cell is
// selected or open, when what they typed is written, undo, and paste. The
// grid (LiveTable.tsx) runs these and draws the result.
import type { TableOp } from "../model/table-doc.ts";
import { invertTableOps } from "../model/table-doc.ts";
import type { CellValue, ColumnType, LiveTable, TableColumn } from "../shared/live-tables.ts";

export type CellRef = Readonly<{ row: string; column: string }>;

/**
 * One cell at a time is active.
 *
 * - idle: none.
 * - selected: the arrow keys move from `cell`.
 * - editing: `text` is in `cell`'s editor. `base` is the stored text it was
 *   last read from or written as, `original` the text before this edit, and
 *   `dirty` whether the person typed since the last write.
 */
export type GridState =
  | Readonly<{ name: "idle" }>
  | Readonly<{ name: "selected"; cell: CellRef }>
  | Readonly<{
      name: "editing";
      cell: CellRef;
      text: string;
      base: string;
      original: string;
      dirty: boolean;
    }>;
export type GridEvent =
  | { type: "select"; cell: CellRef }
  /** Open `cell`, whose stored text is `value`. `text` replaces it, as
   * typing over a selected cell does. */
  | { type: "edit"; cell: CellRef; value: string; text?: string }
  | { type: "input"; text: string }
  /** Typing paused: write, and stay in the cell. */
  | { type: "pause" }
  /** Write and keep the cell selected. */
  | { type: "commit" }
  /** Put back the text from before this edit. */
  | { type: "cancel" }
  /** Focus left the table. */
  | { type: "leave" }
  /** The open cell's stored text is now `value`. */
  | { type: "stored"; value: string }
  /** The active cell's row or column is gone. */
  | { type: "gone" };
export type GridEffect = { type: "write"; cell: CellRef; text: string };
export type GridStep = { state: GridState; effects: GridEffect[] };

export const GRID_IDLE: GridState = Object.freeze({ name: "idle" });

const sameCell = (a: CellRef, b: CellRef) => a.row === b.row && a.column === b.column;

/** Write an open cell's text, if the person changed it. */
const settle = (state: GridState): GridEffect[] =>
  state.name === "editing" && state.dirty && state.text !== state.base
    ? [{ type: "write", cell: state.cell, text: state.text }]
    : [];

export function gridStep(state: GridState, event: GridEvent): GridStep {
  const stay: GridStep = { state, effects: [] };
  switch (event.type) {
    case "select":
      if (state.name === "selected" && sameCell(state.cell, event.cell)) return stay;
      return { state: { name: "selected", cell: event.cell }, effects: settle(state) };
    case "edit":
      if (state.name === "editing" && sameCell(state.cell, event.cell)) return stay;
      return {
        state: {
          name: "editing",
          cell: event.cell,
          text: event.text ?? event.value,
          base: event.value,
          original: event.value,
          dirty: event.text !== undefined,
        },
        effects: settle(state),
      };
    case "input":
      if (state.name !== "editing") return stay;
      return { state: { ...state, text: event.text, dirty: true }, effects: [] };
    case "pause": {
      const effects = settle(state);
      if (state.name !== "editing" || !effects.length) return stay;
      return { state: { ...state, base: state.text, dirty: false }, effects };
    }
    case "commit":
      if (state.name !== "editing") return stay;
      return { state: { name: "selected", cell: state.cell }, effects: settle(state) };
    case "cancel":
      if (state.name !== "editing")
        return { state: state.name === "selected" ? GRID_IDLE : state, effects: [] };
      return {
        state: { name: "selected", cell: state.cell },
        effects:
          state.base === state.original
            ? []
            : [{ type: "write", cell: state.cell, text: state.original }],
      };
    case "leave":
      if (state.name === "idle") return stay;
      return { state: GRID_IDLE, effects: settle(state) };
    case "stored":
      // Someone else's value replaces an open cell's text only while this
      // person hasn't typed. Otherwise theirs is written when they finish.
      if (state.name !== "editing" || state.base === event.value) return stay;
      // Escape then leaves their value, not the one before both edits.
      if (state.dirty)
        return { state: { ...state, base: event.value, original: event.value }, effects: [] };
      return {
        state: { ...state, text: event.value, base: event.value, original: event.value },
        effects: [],
      };
    case "gone":
      return { state: GRID_IDLE, effects: [] };
  }
}

/** Whether a pause in typing writes a cell of `type`. The others are stored
 * as something other than what was typed ("1." as 1), so they wait until the
 * person is done. */
export const savesWhileTyping = (type: ColumnType) =>
  type === "text" || type === "url" || type === "tag";

/** The cell `rows` down and `columns` across from `cell`, or null past an
 * edge. `wrap` runs on to the next or last row, as Tab does. */
export function neighbor(
  order: readonly string[],
  columns: readonly { id: string }[],
  cell: CellRef,
  [down, across]: readonly [number, number],
  wrap = false,
): CellRef | null {
  let row = order.indexOf(cell.row) + down;
  let column = columns.findIndex(({ id }) => id === cell.column) + across;
  if (wrap && column >= columns.length) [row, column] = [row + 1, 0];
  else if (wrap && column < 0) [row, column] = [row - 1, columns.length - 1];
  const [rowId, columnId] = [order[row], columns[column]?.id];
  return rowId === undefined || columnId === undefined ? null : { row: rowId, column: columnId };
}

/** An id for a row a person adds. Agents choose their own. */
export function newRowId(random: () => string = () => crypto.randomUUID()): string {
  return `row_${random().replaceAll("-", "").slice(0, 16)}`;
}

/** Where the quoted cell whose text starts at `from` ends, or -1 when its first
 * lone quote doesn't end a cell. */
function closingQuote(source: string, from: number): number {
  let at = source.indexOf('"', from);
  while (at >= 0 && source[at + 1] === '"') at = source.indexOf('"', at + 2);
  if (at < 0) return -1;
  const next = source[at + 1];
  return next === undefined || next === "\t" || next === "\n" ? at : -1;
}

/** Clipboard text as rows of cells: tab-separated, as spreadsheets copy it,
 * where a quoted cell can hold tabs, newlines and doubled quotes. */
export function parseCells(text: string): string[][] {
  const source = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  // One value that isn't a table stays whole, newlines included.
  if (!source.includes("\t") && !source.startsWith('"')) {
    const lines = source.split("\n");
    return lines.map((line) => [line]);
  }
  const rows: string[][] = [[]];
  // Sticky, so each cell is read once, from where the last one ended.
  const plain = /[^\t\n]*/y;
  let at = 0;
  while (at <= source.length) {
    let cell = "";
    const close = source[at] === '"' ? closingQuote(source, at + 1) : -1;
    if (close >= 0) {
      cell = source.slice(at + 1, close).replaceAll('""', '"');
      at = close + 1;
    } else {
      plain.lastIndex = at;
      cell = plain.exec(source)![0];
      at += cell.length;
    }
    rows.at(-1)!.push(cell);
    if (at >= source.length) break;
    if (source[at] === "\n") rows.push([]);
    at++;
  }
  return rows;
}

/** The ops that put `cells` in the grid with their first at `cell`: over the
 * rows shown from there, then as new rows after the last. Cells past the last
 * column are left out. */
export function pasteOps(
  order: readonly string[],
  columns: readonly { id: string }[],
  cell: CellRef,
  cells: readonly (readonly string[])[],
  rowId: () => string = newRowId,
): TableOp[] {
  const top = Math.max(0, order.indexOf(cell.row));
  const left = Math.max(
    0,
    columns.findIndex(({ id }) => id === cell.column),
  );
  let last = order.at(-1);
  return cells.map((values, n) => {
    const id = order[top + n];
    const written = Object.fromEntries(
      values
        .slice(0, columns.length - left)
        .map((value, across) => [columns[left + across]!.id, value]),
    );
    if (id !== undefined) return { op: "upsert_row", id, cells: written, create: false };
    const added = rowId();
    const op: TableOp = {
      op: "upsert_row",
      id: added,
      cells: written,
      ...(last !== undefined && { after: last }),
    };
    last = added;
    return op;
  });
}

/** The most text one change to a table carries, as JSON. The stored change is
 * at most about twice this, so it stays under the 900 KiB one record may hold
 * (model/limits.ts). */
export const CHANGE_JSON_BYTES = 400 * 1024;

/** `ops` in order, in runs that each fit one change: a large paste, or taking
 * one back, is several. */
export function splitOps(
  ops: readonly TableOp[],
  limit = CHANGE_JSON_BYTES,
): (readonly TableOp[])[] {
  const encoder = new TextEncoder();
  const runs: TableOp[][] = [[]];
  let held = 0;
  for (const op of ops) {
    const size = encoder.encode(JSON.stringify(op)).byteLength;
    if (held && held + size > limit) {
      runs.push([]);
      held = 0;
    }
    runs.at(-1)!.push(op);
    held += size;
  }
  return runs;
}

// --- Undo -------------------------------------------------------------------

/** One undoable edit. `seen` is the table as the edit (or its undo) left it:
 * only what still reads that way is put back, so undo never takes away what
 * someone else wrote since. */
type EditStep = { undo: TableOp[]; redo: readonly TableOp[]; seen: LiveTable; key?: string };

const MAX_STEPS = 100;

const cellIn = (table: LiveTable, id: string) => table.rows.find((row) => row.id === id)?.cells;
const sameCells = (
  a: Readonly<Record<string, CellValue>> | undefined,
  b: Readonly<Record<string, CellValue>> | undefined,
) => {
  if (!a || !b) return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};
const columnIn = (table: LiveTable, id: string): TableColumn | undefined =>
  table.columns.find((column) => column.id === id);

/** `ops` less the parts that would overwrite a change made since `seen`. */
export function unchangedSince(
  ops: readonly TableOp[],
  seen: LiveTable,
  now: LiveTable,
): TableOp[] {
  return ops.flatMap((op): TableOp[] => {
    switch (op.op) {
      case "set_title":
        return now.title === seen.title ? [op] : [];
      case "set_column":
      case "delete_column": {
        const [was, is] = [columnIn(seen, op.id), columnIn(now, op.id)];
        return was?.name === is?.name && was?.type === is?.type && !!was === !!is ? [op] : [];
      }
      case "delete_row": {
        const is = cellIn(now, op.id);
        return is && sameCells(cellIn(seen, op.id), is) ? [op] : [];
      }
      case "upsert_row": {
        const [was, is] = [cellIn(seen, op.id), cellIn(now, op.id)];
        if (!was || !is) return !was && !is ? [op] : [];
        const cells = Object.fromEntries(
          Object.entries(op.cells).filter(([column]) => was[column] === is[column]),
        );
        return Object.keys(cells).length ? [{ ...op, cells }] : [];
      }
    }
  });
}

/** This person's edits to one table, for undo and redo. */
export class TableHistory {
  #undo: EditStep[] = [];
  #redo: EditStep[] = [];

  get canUndo() {
    return this.#undo.length > 0;
  }
  get canRedo() {
    return this.#redo.length > 0;
  }

  /** `ops` took the table from `before` to `after`. Edits with one `key`
   * undo as one: the writes of one visit to a cell. */
  record(before: LiveTable, ops: readonly TableOp[], after: LiveTable, key?: string) {
    this.#redo = [];
    const last = this.#undo.at(-1);
    if (key !== undefined && last?.key === key) {
      last.redo = ops;
      last.seen = after;
      return;
    }
    this.#undo.push({
      undo: invertTableOps(before, ops),
      redo: ops,
      seen: after,
      ...(key !== undefined && { key }),
    });
    if (this.#undo.length > MAX_STEPS) this.#undo.shift();
  }

  /** Take back the last edit with something left to take back. `apply`
   * writes ops and returns the table after them, or null when the write was
   * refused. The edit then stays to be taken back later. */
  undo(now: LiveTable, apply: (ops: TableOp[]) => LiveTable | null) {
    return this.#run(this.#undo, this.#redo, "undo", now, apply);
  }
  redo(now: LiveTable, apply: (ops: TableOp[]) => LiveTable | null) {
    return this.#run(this.#redo, this.#undo, "redo", now, apply);
  }

  #run(
    from: EditStep[],
    to: EditStep[],
    side: "undo" | "redo",
    now: LiveTable,
    apply: (ops: TableOp[]) => LiveTable | null,
  ): boolean {
    for (let step = from.pop(); step; step = from.pop()) {
      const ops = unchangedSince(step[side], step.seen, now);
      if (!ops.length) continue;
      const { undo, redo } = step;
      const seen = apply(ops);
      if (seen) to.push({ undo, redo, seen });
      else from.push(step);
      return !!seen;
    }
    return false;
  }
}

/** A column's starting width in CSS px, from its type and its cells. */
export function columnWidth(column: TableColumn, texts: Iterable<string>): number {
  let longest = column.name.length + 3;
  for (const text of texts) longest = Math.max(longest, Math.min(text.length, 60));
  const [low, high] =
    column.type === "number" || column.type === "checkbox" || column.type === "date"
      ? [92, 160]
      : [120, 320];
  return Math.round(Math.min(high, Math.max(low, longest * 7.4 + 28)));
}
