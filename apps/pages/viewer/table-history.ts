/**
 * What a person does to a live table's rows and columns, each with its way back,
 * and their undo and redo of it on this tab. The table is a host document,
 * outside the editor's own history.
 *
 * An operation is worked out against the table one request at a time.
 * `TableEdits.perform` sends each request with the count of the table it was
 * worked out from, and the host refuses it if the table has moved on; `next` is
 * then asked again. So a delete records exactly what it took, and an undo never
 * takes back what someone else has done since. An operation cut off part-way
 * keeps its place and goes on when it is performed again.
 */
import {
  cellProblem,
  cellText,
  retypedCell,
  type CellValue,
  type ColumnType,
  type TableColumn,
  type TableMutation,
  type TableRow,
  type TableSnapshot,
} from "../shared/tables.ts";
import type { Cell } from "./table-cell-machine.ts";

export type TableRequest = Omit<TableMutation, "table_id">;
export interface TableOperation {
  /** The next request, null when the operation is done, or why it can't be. */
  next(now: TableSnapshot): TableRequest | null | string;
  /** Once it is done: what takes it back, or undefined if it did nothing. */
  inverse(): TableOperation | undefined;
  /** It takes several requests, so an answer isn't the end of it. */
  readonly parts?: true;
  /** The host refused the last request because the table had moved on, so what
   * was noted for the inverse didn't happen. */
  missed?(): void;
  /** Something the person should know about how it went. */
  note?: string;
}
export type TableStep =
  | { type: "cell"; rowId: string; columnId: string; before: Cell; after: Cell }
  | { type: "operation"; operation: TableOperation };
export type Direction = "undo" | "redo";

const LIMIT = 100;
/** Bounds on one request of restored cells: the host takes 2,000 rows and
 * 1 MiB. Text is counted in UTF-16 units, at most three bytes each. */
const RESTORE_ROWS = 1_000;
const RESTORE_TEXT = 200_000;

export class TableHistory {
  #undo: TableStep[] = [];
  #redo: TableStep[] = [];

  /** A new edit. It ends the redo of anything undone before it. */
  record(step: TableStep) {
    this.#push(this.#undo, step);
    this.#redo = [];
  }
  /** The step to undo or redo. It is off the history until `settle` or
   * `giveBack`. */
  take(direction: Direction): TableStep | undefined {
    return (direction === "undo" ? this.#undo : this.#redo).pop();
  }
  /** The host confirmed it: `step` now goes the other way. */
  settle(direction: Direction, step: TableStep) {
    this.#push(direction === "undo" ? this.#redo : this.#undo, step);
  }
  /** It didn't happen, and can be tried again. */
  giveBack(direction: Direction, step: TableStep) {
    this.#push(direction === "undo" ? this.#undo : this.#redo, step);
  }
  #push(side: TableStep[], step: TableStep) {
    side.push(step);
    if (side.length > LIMIT) side.shift();
  }
}

type Cells = Readonly<Record<string, CellValue>>;
const find = <T extends { id: string }>(list: readonly T[], id: string) =>
  list.find((entry) => entry.id === id);
/** The nearest id before `id` in `order` that `list` still has, or null. */
function anchor(order: readonly string[], id: string, list: readonly { id: string }[]) {
  const held = new Set(list.map((entry) => entry.id));
  for (let at = order.indexOf(id) - 1; at >= 0; at--) if (held.has(order[at])) return order[at];
  return null;
}
/** Whether two rows hold the same in the columns there are now. */
const sameCells = (a: Cells, b: Cells, columns: readonly TableColumn[]) =>
  columns.every(({ id }) => a[id] === b[id]);

/** Delete a row. With `holding`, only while its cells are still those. */
export function deleteRow(rowId: string, holding?: Cells): TableOperation {
  let taken: { row: TableRow; columns: TableColumn[]; order: string[] } | undefined;
  return {
    next(now) {
      const row = find(now.rows, rowId);
      if (!row) return null;
      if (holding && !sameCells(row.cells, holding, now.columns))
        return "Someone has changed that row since, so it stays.";
      taken = { row, columns: now.columns, order: now.rows.map(({ id }) => id) };
      return { delete_rows: [rowId] };
    },
    missed: () => (taken = undefined),
    inverse: () => taken && restoreRow(taken.row, taken.order),
  };
}

function restoreRow(row: TableRow, order: readonly string[]): TableOperation {
  let sent: Cells | undefined;
  const operation: TableOperation = {
    next(now) {
      if (find(now.rows, row.id)) return sent ? null : "That row is already back.";
      // A column may have gone since, or changed its type.
      const cells: Record<string, CellValue> = {};
      const dropped: string[] = [];
      for (const { id, name, type } of now.columns) {
        if (row.cells[id] === undefined) continue;
        const value = retypedCell(type, row.cells[id]);
        if (value !== null && !cellProblem(type, value)) cells[id] = value;
        else dropped.push(`${name}: ${cellText(row.cells[id])}`);
      }
      operation.note = dropped.length
        ? `The row is back, but its columns no longer take ${dropped.join("; ")}`
        : undefined;
      sent = cells;
      return {
        upsert_rows: [{ row_id: row.id, cells, after_row_id: anchor(order, row.id, now.rows) }],
      };
    },
    missed: () => (sent = undefined),
    inverse: () => sent && deleteRow(row.id, sent),
  };
  return operation;
}

/** Add an empty row: last, first (null), or after another. */
export function addRow(rowId: string, after?: string | null): TableOperation {
  return {
    next: (now) =>
      find(now.rows, rowId)
        ? null
        : {
            upsert_rows: [
              {
                row_id: rowId,
                ...((after === null || (after && find(now.rows, after))) && {
                  after_row_id: after,
                }),
              },
            ],
          },
    inverse: () => deleteRow(rowId, {}),
  };
}

const valuesOf = (table: TableSnapshot, columnId: string) =>
  new Map(
    table.rows.flatMap(({ id, cells }) =>
      cells[columnId] === undefined ? [] : [[id, cells[columnId]] as const],
    ),
  );

type HeldColumn = { name: string; type: ColumnType; values: ReadonlyMap<string, CellValue> };

/** Delete a column. With `holding`, only while it still has that name and type
 * and every cell of it is one of those (a row deleted since doesn't matter). */
export function deleteColumn(columnId: string, holding?: HeldColumn): TableOperation {
  let taken: { column: TableColumn; order: string[]; values: Map<string, CellValue> } | undefined;
  return {
    next(now) {
      const column = find(now.columns, columnId);
      if (!column) return null;
      if (
        holding &&
        (column.name !== holding.name ||
          column.type !== holding.type ||
          now.rows.some(({ id, cells }) => cells[columnId] !== holding.values.get(id)))
      )
        return "Someone has changed that column since, so it stays.";
      taken = {
        column,
        order: now.columns.map(({ id }) => id),
        values: valuesOf(now, columnId),
      };
      return { delete_columns: [columnId] };
    },
    missed: () => (taken = undefined),
    inverse: () => taken && restoreColumn(taken.column, taken.order, taken.values),
  };
}

/** Set the cells of `columnId` still holding `from(rowId)` to their value in
 * `values`, as much as one request takes. Null once none is left. */
function refill(
  now: TableSnapshot,
  columnId: string,
  values: ReadonlyMap<string, CellValue>,
  from: (rowId: string) => CellValue | undefined,
): TableRequest | null {
  const patches: NonNullable<TableRequest["patch_rows"]> = [];
  let text = 0;
  for (const { id, cells } of now.rows) {
    const value = values.get(id);
    if (value === undefined || cells[columnId] === value || cells[columnId] !== from(id)) continue;
    text += cellText(value).length + 200;
    if (patches.length && (patches.length === RESTORE_ROWS || text > RESTORE_TEXT)) break;
    patches.push({ row_id: id, cells: { [columnId]: value } });
  }
  return patches.length ? { patch_rows: patches } : null;
}

function restoreColumn(
  { id: columnId, name, type }: TableColumn,
  order: readonly string[],
  values: ReadonlyMap<string, CellValue>,
): TableOperation {
  let created = false;
  return {
    parts: true,
    next(now) {
      if (!find(now.columns, columnId)) {
        if (created) return "Someone deleted that column again.";
        return {
          columns: [
            {
              column_id: columnId,
              name,
              type,
              after_column_id: anchor(order, columnId, now.columns),
            },
          ],
        };
      }
      created = true;
      return refill(now, columnId, values, () => undefined);
    },
    inverse: () => deleteColumn(columnId, { name, type, values }),
  };
}

/** Add an empty text column: last, first (null), or after another. */
export function addColumn(columnId: string, name: string, after?: string | null): TableOperation {
  return {
    next: (now) =>
      find(now.columns, columnId)
        ? null
        : {
            columns: [
              {
                column_id: columnId,
                name,
                ...((after === null || (after && find(now.columns, after))) && {
                  after_column_id: after,
                }),
              },
            ],
          },
    inverse: () => deleteColumn(columnId, { name, type: "text", values: new Map() }),
  };
}

/** Rename a column, or the table (null). With `from`, only while that is still
 * its name. */
export function rename(columnId: string | null, to: string, from?: string): TableOperation {
  let before: string | undefined;
  return {
    next(now) {
      const name = columnId === null ? now.title : find(now.columns, columnId)?.name;
      if (name === undefined) return "That column has been deleted.";
      if (name === to) return null;
      if (from !== undefined && name !== from) return "That name has changed since.";
      before = name;
      return columnId === null ? { title: to } : { columns: [{ column_id: columnId, name: to }] };
    },
    missed: () => (before = undefined),
    inverse: () => (before === undefined ? undefined : rename(columnId, before, to)),
  };
}

/** Change a column's type. The host converts its values or refuses. */
export function retype(columnId: string, to: ColumnType, from?: ColumnType): TableOperation {
  let before: { type: ColumnType; values: Map<string, CellValue> } | undefined;
  return {
    next(now) {
      const column = find(now.columns, columnId);
      if (!column) return "That column has been deleted.";
      if (column.type === to) return null;
      if (from !== undefined && column.type !== from) return "That column has changed since.";
      before = { type: column.type, values: valuesOf(now, columnId) };
      return { columns: [{ column_id: columnId, type: to }] };
    },
    missed: () => (before = undefined),
    inverse: () => before && untype(columnId, before.type, before.values, to),
  };
}

/** Take a column back to `type`, then put back values the change had rewritten,
 * where nobody has written since. */
function untype(
  columnId: string,
  type: ColumnType,
  values: ReadonlyMap<string, CellValue>,
  from: ColumnType,
): TableOperation {
  let changed = false;
  /** What each value came to on its way there and back. */
  const returned = (rowId: string) => {
    const there = retypedCell(from, values.get(rowId)!);
    return (there === null ? null : retypedCell(type, there)) ?? undefined;
  };
  return {
    parts: true,
    next(now) {
      const column = find(now.columns, columnId);
      if (!column) return "That column has been deleted.";
      if (column.type !== type) {
        if (changed || column.type !== from) return "That column has changed since.";
        return { columns: [{ column_id: columnId, type }] };
      }
      changed = true;
      return refill(now, columnId, values, returned);
    },
    inverse: () => retype(columnId, from, type),
  };
}
