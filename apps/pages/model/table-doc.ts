/**
 * The `pages.table` document (format 1): one live table, owned by one Page.
 *
 * ```
 * {
 *   format:  1
 *   title:   ImmutableString
 *   seq:     mutations this document holds; 0 holds no table yet
 *   columns: { [column_id]: { name, type, position } }
 *   rows:    { [row_id]: { "$position": …, [column_id]: value } }
 * }
 * ```
 *
 * A row is one map: its cells by column id, beside its position under a key no
 * column id can take. A cell is an ImmutableString, a number or a boolean, and
 * an empty cell has no key, so sparse tables stay small. Columns and rows are
 * ordered by fractional position, never by an Automerge list.
 *
 * The host is the only writer, from browser commands and agent tool calls that
 * both pass shared/tables.ts `prepareTableMutation`. Browsers sync it
 * read-only.
 */
import * as A from "@automerge/automerge/slim";
import {
  ROW_POSITION,
  validColumnType,
  type CellValue,
  type PreparedTableMutation,
  type TableColumn,
  type TableReader,
  type TableRow,
  type TableSnapshot,
} from "../shared/tables.ts";

export const TABLE_FORMAT = 1;

type Text = A.ImmutableString | string;
export type StoredColumn = { name: Text; type: Text; position: Text };
export type StoredRow = Record<string, A.ImmutableString | string | number | boolean>;
export type TableDoc = {
  format: number;
  title: Text;
  seq: number;
  columns: Record<string, StoredColumn>;
  rows: Record<string, StoredRow>;
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPosition = (a: { id: string; position: string }, b: { id: string; position: string }) =>
  compare(a.position, b.position) || compare(a.id, b.id);

/** Deterministic genesis: a pure function of the derived UUID. */
export function tableGenesis(uuid: string): A.Doc<TableDoc> {
  const actor = String(uuid).replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(actor)) throw Error("Invalid table document id");
  return A.change(
    A.init({ actor }) as A.Doc<TableDoc>,
    { time: 0, message: "table document" },
    (doc) => {
      doc.format = TABLE_FORMAT;
      doc.title = new A.ImmutableString("");
      doc.seq = 0;
      doc.columns = {};
      doc.rows = {};
    },
  );
}

/** Whether a write has landed in the document. */
export const tableWritten = (doc: unknown): doc is TableDoc =>
  !!doc && typeof doc === "object" && Number((doc as TableDoc).seq) > 0;

const cellValue = (value: unknown): CellValue | undefined =>
  typeof value === "string" || typeof value === "boolean" || typeof value === "number"
    ? value
    : A.isImmutableString(value)
      ? String(value)
      : undefined;

/** Columns in display order. A type a later build added reads as text. */
export function tableColumns(doc: TableDoc): TableColumn[] {
  return Object.entries(doc.columns ?? {})
    .map(([id, column]) => {
      const type = String(column.type);
      return {
        id,
        name: String(column.name),
        type: validColumnType(type) ? type : ("text" as const),
        position: String(column.position),
      };
    })
    .sort(byPosition);
}

function rowOrder(doc: TableDoc) {
  return Object.keys(doc.rows ?? {})
    .map((id) => ({ id, position: String(doc.rows[id][ROW_POSITION] ?? "") }))
    .sort(byPosition);
}

/** The document as the validator reads it. Row order is worked out only when a
 * request needs it, and once. */
export function tableReader(doc: TableDoc): TableReader {
  let ids: string[] | undefined;
  const rows = doc.rows ?? {};
  const has = (id: string) => Object.hasOwn(rows, id);
  return {
    title: String(doc.title ?? ""),
    columns: new Map(tableColumns(doc).map((column) => [column.id, column])),
    rowCount: Object.keys(rows).length,
    hasRow: has,
    cell: (rowId, columnId) => (has(rowId) ? cellValue(rows[rowId][columnId]) : undefined),
    rowPosition: (id) => (has(id) ? String(rows[id][ROW_POSITION] ?? "") : undefined),
    rowIds: () => (ids ??= rowOrder(doc).map(({ id }) => id)),
  };
}

/** Rows already read, by their stored map. Automerge keeps an unchanged map's
 * identity across changes, so a reader that passes its cache back gets the same
 * row object for every row an edit didn't touch. */
export type RowCache = { columns: string; rows: WeakMap<object, TableRow> };

/** The table as plain data, or undefined before its first write. */
export function readTable(doc: unknown, cache?: RowCache): TableSnapshot | undefined {
  if (!tableWritten(doc)) return undefined;
  const columns = tableColumns(doc);
  const shape = columns.map(({ id }) => id).join();
  if (cache && cache.columns !== shape) {
    cache.columns = shape;
    cache.rows = new WeakMap();
  }
  return {
    title: String(doc.title),
    seq: doc.seq,
    columns,
    rows: rowOrder(doc).map(({ id, position }) => {
      const stored = doc.rows[id];
      const known = cache?.rows.get(stored);
      if (known) return known;
      const cells: Record<string, CellValue> = {};
      for (const { id: columnId } of columns) {
        const value = cellValue(stored[columnId]);
        if (value !== undefined) cells[columnId] = value;
      }
      const row = { id, position, cells };
      cache?.rows.set(stored, row);
      return row;
    }),
  };
}

/** Rows below which a table isn't worth spreading, and the most places one is
 * cut: every fourth row, up to this many. */
const SPREAD_ROWS = 64;
const SPREAD_CUTS = 1023;

/**
 * Ready a table for a change to many of its rows.
 *
 * Automerge loads every value of a document into one block, as it does those of
 * a large change, and an edit copies what follows it in its block. A change is applied in document order, so on a
 * freshly loaded table each of its rows would copy most of the table: a rewrite
 * of 1,683 rows over 1 MB of cells took 360 MB, and larger ones exhausted
 * memory. This cuts the block into pieces with an edit that is undone, halving
 * it each time, which leaves the content, the heads and the saved bytes as they
 * were. The same rewrite then takes under 20 MB. It takes tens of milliseconds,
 * and does nothing to a document that isn't a table.
 */
export function spreadRows(doc: A.Doc<unknown>): void {
  if (!tableWritten(doc) || doc.format !== TABLE_FORMAT || !doc.rows) return;
  const ids = Object.keys(doc.rows);
  if (ids.length < SPREAD_ROWS) return;
  const wanted = Math.min(SPREAD_CUTS, ids.length >> 2);
  const cuts: string[] = [];
  const spans: [number, number][] = [[0, ids.length]];
  for (const [from, to] of spans) {
    if (from >= to || cuts.length === wanted) continue;
    const middle = (from + to) >> 1;
    cuts.push(ids[middle]);
    spans.push([from, middle], [middle + 1, to]);
  }
  try {
    A.change(doc, (draft) => {
      // A number: a boolean has no bytes in the block, so it wouldn't cut it.
      for (const id of cuts) draft.rows[id].$cut = 1;
      throw Error("Undo the cuts");
    });
  } catch {
    // Undone. A table that can't be cut is only slower to change.
  }
}

const stored = (value: CellValue) =>
  typeof value === "string" ? new A.ImmutableString(value) : value;

/**
 * Write a prepared mutation into a draft and advance `seq`. One call is one
 * Automerge change however many rows it holds. A mutation with nothing to
 * write leaves the document alone, except that the first one still marks the
 * table as written.
 */
export function applyTableMutation(draft: TableDoc, prepared: PreparedTableMutation): void {
  if (!prepared.changed && draft.seq > 0) return;
  if (prepared.title !== undefined) draft.title = new A.ImmutableString(prepared.title);
  for (const id of prepared.deleteRows) delete draft.rows[id];
  if (prepared.deleteColumns.length) {
    for (const id of prepared.deleteColumns) delete draft.columns[id];
    for (const row of Object.values(draft.rows))
      for (const id of prepared.deleteColumns) if (row[id] !== undefined) delete row[id];
  }
  for (const [id, change] of prepared.columns) {
    const column = draft.columns[id];
    if (!column) {
      draft.columns[id] = {
        name: new A.ImmutableString(change.name ?? id),
        type: new A.ImmutableString(change.type ?? "text"),
        position: new A.ImmutableString(change.position ?? ""),
      };
      continue;
    }
    if (change.name !== undefined) column.name = new A.ImmutableString(change.name);
    if (change.type !== undefined) column.type = new A.ImmutableString(change.type);
    if (change.position !== undefined) column.position = new A.ImmutableString(change.position);
  }
  for (const [id, change] of prepared.rows) {
    const row = draft.rows[id];
    if (!row) {
      const created: StoredRow = { [ROW_POSITION]: new A.ImmutableString(change.position ?? "") };
      for (const [columnId, value] of change.cells)
        if (value !== null) created[columnId] = stored(value);
      draft.rows[id] = created;
      continue;
    }
    if (change.position !== undefined) row[ROW_POSITION] = new A.ImmutableString(change.position);
    for (const [columnId, value] of change.cells) {
      if (value !== null) row[columnId] = stored(value);
      else if (row[columnId] !== undefined) delete row[columnId];
    }
  }
  draft.seq = (draft.seq ?? 0) + 1;
}
