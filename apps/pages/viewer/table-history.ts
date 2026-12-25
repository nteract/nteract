/**
 * One person's undo and redo for one live table on this tab.
 *
 * The table is a host document, outside the editor's own history, so each edit
 * the host confirms is recorded here with the way back. An undo is an ordinary
 * edit. It names what the person's edit left behind, so it never takes back
 * someone else's later change: a changed cell asks (table-cell-machine.ts), and
 * a row or column that others have filled since stays.
 */
import {
  cellText,
  compareCells,
  retypedCell,
  type CellValue,
  type TableColumn,
  type TableMutation,
  type TableRow,
  type TableSnapshot,
} from "../shared/tables.ts";
import type { Cell } from "./table-cell-machine.ts";

export type TableRequest = Omit<TableMutation, "table_id">;
/** Requests to send in order, or why there is nothing to send. */
export type Plan = TableRequest[] | string;
export type TableStep =
  | { type: "cell"; rowId: string; columnId: string; before: Cell; after: Cell }
  | {
      type: "table";
      /** What was done, for the notice that offers to undo it. */
      done: string;
      back: (now: TableSnapshot) => Plan;
      forward: (now: TableSnapshot) => Plan;
    };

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
    this.#undo.push(step);
    if (this.#undo.length > LIMIT) this.#undo.shift();
    this.#redo = [];
  }
  /** Take the step to undo (or redo). `settle` puts it on the other side once
   * the host has confirmed it. */
  take(direction: "undo" | "redo"): TableStep | undefined {
    return (direction === "undo" ? this.#undo : this.#redo).pop();
  }
  settle(direction: "undo" | "redo", step: TableStep) {
    (direction === "undo" ? this.#redo : this.#undo).push(step);
  }
}

/** The nearest id before `id` in `order` that `held` still has, or null. */
function anchor(order: readonly { id: string }[], id: string, held: ReadonlySet<string>) {
  for (let at = order.findIndex((entry) => entry.id === id) - 1; at >= 0; at--)
    if (held.has(order[at].id)) return order[at].id;
  return null;
}
const ids = (list: readonly { id: string }[]) => new Set(list.map(({ id }) => id));

/** Patches that set `columnId` in each of `rows`, in requests of a safe size. */
function restore(columnId: string, rows: readonly (readonly [string, CellValue])[]) {
  const requests: TableRequest[] = [];
  let patches: NonNullable<TableRequest["patch_rows"]> = [];
  let text = 0;
  for (const [row_id, value] of rows) {
    const size = cellText(value).length + 200;
    if (patches.length && (patches.length === RESTORE_ROWS || text + size > RESTORE_TEXT)) {
      requests.push({ patch_rows: patches });
      patches = [];
      text = 0;
    }
    patches.push({ row_id, cells: { [columnId]: value } });
    text += size;
  }
  if (patches.length) requests.push({ patch_rows: patches });
  return requests;
}

export const rowDeleted = (before: TableSnapshot, row: TableRow): TableStep => ({
  type: "table",
  done: "Row deleted.",
  back: (now) =>
    ids(now.rows).has(row.id)
      ? "That row is already back."
      : [
          {
            upsert_rows: [
              {
                row_id: row.id,
                // A column deleted since then has no cell to restore.
                cells: Object.fromEntries(
                  Object.entries(row.cells).filter(([id]) => ids(now.columns).has(id)),
                ),
                after_row_id: anchor(before.rows, row.id, ids(now.rows)),
              },
            ],
          },
        ],
  forward: () => [{ delete_rows: [row.id] }],
});

export const rowAdded = (request: TableRequest, rowId: string): TableStep => ({
  type: "table",
  done: "Row added.",
  back: (now) => {
    const row = now.rows.find(({ id }) => id === rowId);
    if (!row) return "That row is already gone.";
    return Object.keys(row.cells).length
      ? "That row has been filled in since, so it stays."
      : [{ delete_rows: [rowId] }];
  },
  forward: (now) => {
    const after = request.upsert_rows?.[0]?.after_row_id;
    return typeof after === "string" && !ids(now.rows).has(after)
      ? [{ upsert_rows: [{ row_id: rowId }] }]
      : [request];
  },
});

export const columnDeleted = (before: TableSnapshot, column: TableColumn): TableStep => ({
  type: "table",
  done: `Column "${column.name}" deleted.`,
  back: (now) => {
    if (ids(now.columns).has(column.id)) return "That column is already back.";
    const held = ids(now.rows);
    return [
      {
        columns: [
          {
            column_id: column.id,
            name: column.name,
            type: column.type,
            after_column_id: anchor(before.columns, column.id, ids(now.columns)),
          },
        ],
      },
      ...restore(
        column.id,
        before.rows.flatMap(({ id, cells }) =>
          held.has(id) && cells[column.id] !== undefined ? [[id, cells[column.id]] as const] : [],
        ),
      ),
    ];
  },
  forward: () => [{ delete_columns: [column.id] }],
});

export const columnAdded = (request: TableRequest, columnId: string): TableStep => ({
  type: "table",
  done: "Column added.",
  back: (now) => {
    if (!ids(now.columns).has(columnId)) return "That column is already gone.";
    return now.rows.some(({ cells }) => cells[columnId] !== undefined)
      ? "That column has been filled in since, so it stays."
      : [{ delete_columns: [columnId] }];
  },
  forward: (now) => {
    const [column] = request.columns ?? [];
    const { after_column_id: after, ...rest } = column;
    return typeof after === "string" && !ids(now.columns).has(after)
      ? [{ columns: [rest] }]
      : [request];
  },
});

/** A column's new name, or the table's. */
export function renamed(columnId: string | null, before: string, after: string): TableStep {
  const set = (from: string, to: string) => (now: TableSnapshot) => {
    const name =
      columnId === null ? now.title : now.columns.find(({ id }) => id === columnId)?.name;
    if (name !== from) return "That name has changed since.";
    return [columnId === null ? { title: to } : { columns: [{ column_id: columnId, name: to }] }];
  };
  return { type: "table", done: "Renamed.", back: set(after, before), forward: set(before, after) };
}

/** A column's new type. Values the change converted are put back as they were,
 * where nobody has changed them since. */
export function columnRetyped(
  before: TableSnapshot,
  column: TableColumn,
  type: TableColumn["type"],
): TableStep {
  const request = (to: TableColumn["type"]) => ({ columns: [{ column_id: column.id, type: to }] });
  return {
    type: "table",
    done: "Column type changed.",
    back: (now) => {
      if (now.columns.find(({ id }) => id === column.id)?.type !== type)
        return "That column has changed since.";
      const current = new Map(now.rows.map(({ id, cells }) => [id, cells[column.id]]));
      const lost = before.rows.flatMap(({ id, cells }) => {
        const old = cells[column.id];
        if (old === undefined) return [];
        const converted = retypedCell(type, old) ?? undefined;
        const kept = current.get(id);
        if (!current.has(id) || kept !== converted) return [];
        const returned = kept === undefined ? null : retypedCell(column.type, kept);
        return returned !== null &&
          typeof returned === typeof old &&
          compareCells(returned, old) === 0
          ? []
          : [[id, old] as const];
      });
      return [request(column.type), ...restore(column.id, lost)];
    },
    forward: () => [request(type)],
  };
}
