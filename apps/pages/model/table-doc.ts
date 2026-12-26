/**
 * The `pages.table` document (format 1): one live table.
 *
 *   { format: 1, title, columns: { [column_id]: { name, type, position } },
 *     rows: { [row_id]: { "@position": key, [column_id]: value } } }
 *
 * Browsers and the host both write it. A row is a map keyed by its stable id
 * and a cell is one key of that map, so edits to different cells of a row
 * merge, and two edits to one cell keep the one Automerge orders last. Text is
 * an ImmutableString: a cell is replaced whole. Order is a fractional index on
 * each column and row, with the id breaking ties. There are no Automerge lists.
 *
 * Deleting a row removes its map, so a cell edit made at the same time goes
 * with it. Deleting a column removes its declaration and leaves the cells
 * stored: no reader returns them, and declaring the id again shows them. A
 * write to a row holding more than twice the columns a table may have clears
 * that row's cells of deleted columns.
 *
 * `applyTableOps` is the one writer. The host runs it for agents and the
 * viewer runs it for people. `tableChangeRefusal` is what the host checks on a
 * browser's changes, which arrive as Automerge changes and not as operations.
 */
import * as A from "@automerge/automerge/slim";
import { generateKeyBetween } from "fractional-indexing";
import {
  COLUMN_TYPES,
  MAX_CELL_LENGTH,
  MAX_COLUMN_NAME,
  MAX_ROW_ID,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TABLE_TITLE,
  coerceCell,
  validColumnId,
  validColumnType,
  validRowId,
  type CellValue,
  type ColumnType,
  type LiveTable,
  type TableColumn,
  type TableRow,
} from "../shared/live-tables.ts";

export const TABLE_FORMAT = 1;
/** A row's order key. A column id can't start with `@`. */
export const ROW_POSITION = "@position";
/** The refusal code for a browser change that leaves a table out of shape. */
export const INVALID_TABLE = "invalid_table";
const MAX_POSITION = 512;
const ORDER_KEY = /^[A-Za-z][0-9A-Za-z]*$/;

type Scalar = A.ImmutableString | string | number | boolean;
type StoredColumn = Record<string, Scalar>;
type StoredRow = Record<string, Scalar>;
export type TableDoc = {
  format: number;
  title: Scalar;
  columns: Record<string, StoredColumn>;
  rows: Record<string, StoredRow>;
};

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
      doc.columns = {};
      doc.rows = {};
    },
  );
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && !A.isImmutableString(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : A.isImmutableString(value) ? String(value) : undefined;

export function validOrderKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length > MAX_POSITION || !ORDER_KEY.test(key)) return false;
  try {
    generateKeyBetween(key, null);
    return true;
  } catch {
    return false;
  }
}

const cellOf = (value: unknown): CellValue | undefined =>
  typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
    ? value
    : text(value);

const byPosition = <T extends { id: string; position: string }>(a: T, b: T) =>
  a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1;

// Automerge keeps an untouched row's object across changes, so a read decodes
// only the rows a change touched.
const decoded = new WeakMap<object, TableRow>();

function readRow(id: string, stored: unknown): TableRow | null {
  if (!isMap(stored)) return null;
  const known = decoded.get(stored);
  if (known?.id === id) return known;
  const cells: Record<string, CellValue> = {};
  for (const key of Object.keys(stored)) {
    if (!validColumnId(key)) continue;
    const value = cellOf(stored[key]);
    if (value !== undefined && value !== "") cells[key] = value;
  }
  const position = text(stored[ROW_POSITION]);
  const row = Object.freeze({
    id,
    position: validOrderKey(position) ? position : "",
    cells: Object.freeze(cells),
  });
  decoded.set(stored, row);
  return row;
}

function readColumns(doc: { columns?: unknown }): TableColumn[] {
  if (!isMap(doc.columns)) return [];
  const columns: TableColumn[] = [];
  for (const [id, stored] of Object.entries(doc.columns)) {
    if (!validColumnId(id) || !isMap(stored)) continue;
    const type = text(stored.type);
    const position = text(stored.position);
    columns.push(
      Object.freeze({
        id,
        name: text(stored.name) || id,
        type: validColumnType(type) ? type : "text",
        position: validOrderKey(position) ? position : "",
      }),
    );
  }
  return columns.sort(byPosition);
}

/** The table a document holds, or undefined when it holds none. Lenient: a
 * value no writer stores is left out, and never throws. */
export function readTable(doc: unknown): LiveTable | undefined {
  if (!isMap(doc) || doc.format !== TABLE_FORMAT) return undefined;
  const rows: TableRow[] = [];
  if (isMap(doc.rows))
    for (const id of Object.keys(doc.rows)) {
      const row = validRowId(id) ? readRow(id, doc.rows[id]) : null;
      if (row) rows.push(row);
    }
  return Object.freeze({
    title: text(doc.title) ?? "",
    columns: Object.freeze(readColumns(doc)),
    rows: Object.freeze(rows.sort(byPosition)),
  });
}

// --- Writing ----------------------------------------------------------------

export type TableOp =
  | { op: "set_title"; title: string }
  /** Declare a column, or change the parts given of one that exists. A new
   * one goes after column `after`, or last. */
  | { op: "set_column"; id: string; name?: string; type?: ColumnType; after?: string | null }
  | { op: "delete_column"; id: string }
  /** Set the cells given on row `id`; null clears one. Without
   * `create: false` a missing row is added after row `after`, or last. */
  | {
      op: "upsert_row";
      id: string;
      cells: Record<string, unknown>;
      after?: string | null;
      create?: boolean;
    }
  | { op: "delete_row"; id: string };
export type TableOpCounts = {
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  /** Row ids an op named that the table doesn't hold. */
  missing: string[];
};

/** A refused table write, as the host answers it. */
export function tableRefusal(
  code: string,
  message: string,
  details?: Record<string, unknown>,
  status = 400,
) {
  return Object.assign(Error(message), { status, code, ...(details && { details }) });
}

const label = (value: string) => `"${value.slice(0, 80)}"`;
const store = (value: CellValue): Scalar =>
  typeof value === "string" ? new A.ImmutableString(value) : value;

/** The order keys in use, sorted, for placing a new row or column. */
function placer(entries: () => { id: string; position: string }[]) {
  let sorted: { id: string; position: string }[] | undefined;
  return (id: string, after: string | null | undefined): string => {
    sorted ??= entries().sort(byPosition);
    const list = sorted;
    let at = after === undefined ? list.length : 0;
    if (typeof after === "string") {
      const found = list.findIndex((entry) => entry.id === after);
      at = found < 0 ? list.length : found + 1;
    }
    // Concurrent writers can store equal keys. A key between two equal ones
    // doesn't exist, so a new entry goes after the whole tie.
    const low = at > 0 ? list[at - 1]!.position : "";
    while (at < list.length && list[at]!.position <= low) at++;
    const position = generateKeyBetween(low || null, list[at]?.position || null);
    list.splice(at, 0, { id, position });
    return position;
  };
}

/**
 * Apply `ops` in order inside the caller's change. Every op is checked before
 * the first write, against the table as the ops before it leave it, so a
 * refused batch writes nothing. `strict` refuses a value its column's type
 * can't hold and a column that isn't declared, as agents need; without it the
 * value is stored as given, so what a person typed is never dropped.
 */
export function applyTableOps(
  draft: TableDoc,
  ops: readonly TableOp[],
  { strict = false }: { strict?: boolean } = {},
): TableOpCounts {
  const counts: TableOpCounts = { created: 0, updated: 0, unchanged: 0, deleted: 0, missing: [] };
  const columns = new Map(readColumns(draft).map(({ id, type }) => [id, type]));
  const rows = new Set(Object.keys(draft.rows));
  type Write = () => void;
  const writes: Write[] = [];
  const placeColumn = placer(() =>
    readColumns(draft).map(({ id, position }) => ({ id, position })),
  );
  const placeRow = placer(() =>
    Object.keys(draft.rows).map((id) => {
      const position = text(draft.rows[id]?.[ROW_POSITION]);
      return { id, position: validOrderKey(position) ? position : "" };
    }),
  );
  for (const op of ops) {
    switch (op.op) {
      case "set_title": {
        const title = op.title.trim();
        if (title.length > MAX_TABLE_TITLE || !title.isWellFormed())
          throw tableRefusal(
            "invalid_table_title",
            `A table title has at most ${MAX_TABLE_TITLE} characters`,
          );
        writes.push(() => {
          if (text(draft.title) !== title) draft.title = new A.ImmutableString(title);
        });
        break;
      }
      case "set_column": {
        const { id } = op;
        if (!validColumnId(id))
          throw tableRefusal(
            "invalid_column",
            `Column id ${label(String(id))} must be lower-case letters, digits and _, starting with a letter, and not "id"`,
          );
        const name = op.name?.trim();
        if (name !== undefined && (!name || name.length > MAX_COLUMN_NAME || !name.isWellFormed()))
          throw tableRefusal(
            "invalid_column",
            `Column ${label(id)} needs a name of 1 to ${MAX_COLUMN_NAME} characters`,
          );
        if (op.type !== undefined && !validColumnType(op.type))
          throw tableRefusal(
            "invalid_column",
            `Column ${label(id)} type must be ${COLUMN_TYPES.join(", ")}`,
          );
        const exists = columns.has(id);
        if (!exists && columns.size >= MAX_TABLE_COLUMNS)
          throw tableRefusal("table_limit", `A table holds up to ${MAX_TABLE_COLUMNS} columns`);
        columns.set(id, op.type ?? columns.get(id) ?? "text");
        writes.push(() => {
          const stored = draft.columns[id];
          if (!isMap(stored)) {
            draft.columns[id] = {
              name: new A.ImmutableString(name ?? id),
              type: new A.ImmutableString(op.type ?? "text"),
              position: new A.ImmutableString(placeColumn(id, op.after)),
            };
            return;
          }
          if (name !== undefined && text(stored.name) !== name)
            stored.name = new A.ImmutableString(name);
          if (op.type !== undefined && text(stored.type) !== op.type)
            stored.type = new A.ImmutableString(op.type);
        });
        break;
      }
      case "delete_column":
        if (!columns.delete(op.id))
          throw tableRefusal("unknown_column", `The table has no column ${label(op.id)}`, {
            columns: [...columns.keys()],
          });
        writes.push(() => {
          delete draft.columns[op.id];
        });
        break;
      case "delete_row":
        if (!rows.delete(op.id)) {
          counts.missing.push(op.id);
          break;
        }
        counts.deleted++;
        writes.push(() => {
          delete draft.rows[op.id];
        });
        break;
      case "upsert_row": {
        const { id } = op;
        const exists = rows.has(id);
        if (!exists && op.create === false) {
          counts.missing.push(id);
          break;
        }
        if (!exists && !validRowId(id))
          throw tableRefusal(
            "invalid_row_id",
            `Row id ${label(String(id))} must be 1 to ${MAX_ROW_ID} characters with no control characters or outer spaces`,
          );
        const cells: [string, CellValue | null][] = [];
        for (const [column, value] of Object.entries(op.cells)) {
          const type = columns.get(column);
          // A person can commit a cell as someone else deletes its column. It
          // is stored as the column's other cells are: hidden, not lost.
          if (!type && !strict && validColumnId(column)) {
            const kept = typeof value === "string" ? coerceCell("text", value) : cellOf(value);
            cells.push([column, kept === undefined || kept === "" ? null : kept]);
            continue;
          }
          if (!type)
            throw tableRefusal(
              "unknown_column",
              `Row ${label(id)}: the table has no column ${label(column)}. Declare a new column in columns.`,
              { columns: [...columns.keys()] },
            );
          if (value === null || value === "" || value === undefined) {
            cells.push([column, null]);
            continue;
          }
          const read = coerceCell(type, value);
          if (read === undefined) {
            const kept = strict ? undefined : coerceCell("text", value);
            if (kept === undefined)
              throw tableRefusal(
                "invalid_cell",
                `Row ${label(id)}, column ${label(column)}: ${
                  typeof value === "string" && value.length > MAX_CELL_LENGTH
                    ? `a cell holds at most ${MAX_CELL_LENGTH} characters`
                    : `${label(typeof value === "object" ? JSON.stringify(value) : String(value))} is not a ${type}${type === "date" ? " (YYYY-MM-DD)" : ""}`
                }`,
                { row_id: id, column, type },
              );
            cells.push([column, kept]);
          } else cells.push([column, read]);
        }
        if (!exists) {
          if (rows.size >= MAX_TABLE_ROWS)
            throw tableRefusal("table_limit", `A table holds up to ${MAX_TABLE_ROWS} rows`);
          rows.add(id);
          counts.created++;
          writes.push(() => {
            const row: StoredRow = {
              [ROW_POSITION]: new A.ImmutableString(placeRow(id, op.after)),
            };
            for (const [column, value] of cells) if (value !== null) row[column] = store(value);
            draft.rows[id] = row;
          });
          break;
        }
        writes.push(() => {
          const row = draft.rows[id]!;
          let changed = false;
          for (const [column, value] of cells) {
            const before = Object.hasOwn(row, column) ? cellOf(row[column]) : undefined;
            if (value === null) {
              if (!Object.hasOwn(row, column)) continue;
              delete row[column];
            } else if (before === value) continue;
            else row[column] = store(value);
            changed = true;
          }
          if (changed) counts.updated++;
          else counts.unchanged++;
          // Cells of deleted columns are kept until they crowd the row, well
          // before the size `rowRefusal` turns away.
          const stored = Object.keys(row);
          if (changed && stored.length > 2 * MAX_TABLE_COLUMNS) {
            const written = new Set(cells.map(([column]) => column));
            for (const key of stored)
              if (key !== ROW_POSITION && !columns.has(key) && !written.has(key)) delete row[key];
          }
        });
        break;
      }
    }
  }
  for (const write of writes) write();
  return counts;
}

/** The ops that put back what `ops` change in `doc`, in the order to run
 * them: a person's Undo. A row or column a delete removes comes back in its
 * place, and only the cells an op names are restored. */
export function invertTableOps(table: LiveTable, ops: readonly TableOp[]): TableOp[] {
  const rowIndex = new Map(table.rows.map((row, index) => [row.id, index]));
  const undo: TableOp[] = [];
  const deleted = new Set<string>();
  for (const op of ops) {
    switch (op.op) {
      case "set_title":
        undo.unshift({ op: "set_title", title: table.title });
        break;
      case "set_column": {
        const column = table.columns.find(({ id }) => id === op.id);
        undo.unshift(
          column
            ? { op: "set_column", id: op.id, name: column.name, type: column.type }
            : { op: "delete_column", id: op.id },
        );
        break;
      }
      case "delete_column": {
        const at = table.columns.findIndex(({ id }) => id === op.id);
        const column = table.columns[at];
        if (column)
          undo.unshift({
            op: "set_column",
            id: op.id,
            name: column.name,
            type: column.type,
            after: table.columns[at - 1]?.id ?? null,
          });
        break;
      }
      case "delete_row":
        if (rowIndex.has(op.id)) deleted.add(op.id);
        break;
      case "upsert_row": {
        const at = rowIndex.get(op.id);
        const row = at === undefined ? undefined : table.rows[at];
        undo.unshift(
          row
            ? {
                op: "upsert_row",
                id: op.id,
                create: false,
                cells: Object.fromEntries(
                  Object.keys(op.cells).map((column) => [column, row.cells[column] ?? null]),
                ),
              }
            : { op: "delete_row", id: op.id },
        );
        break;
      }
    }
  }
  // Each row goes back after the nearest one still there, the last first, so
  // a run of rows returns in its order.
  let after: string | null = null;
  for (const { id, cells } of table.rows)
    if (deleted.has(id)) undo.unshift({ op: "upsert_row", id, cells: { ...cells }, after });
    else after = id;
  return undo;
}

// --- Memory -----------------------------------------------------------------

/** Rows below which a table isn't worth spreading, and the most places one is
 * cut: every fourth row, up to this many. */
const SPREAD_ROWS = 64;
const SPREAD_CUTS = 1023;

/**
 * Ready a table for a change to many of its rows, leaving its content, heads
 * and saved bytes as they are. Does nothing to any other document.
 *
 * Automerge holds the values a load or a large change brings in one block, and
 * an edit copies what follows it in its block. A change runs in document order,
 * so on a table just loaded each row it touches would copy most of the table:
 * rewriting 1,683 rows over 1.2 MB of cells took 345 MB, against 23 MB after
 * this. It cuts the block into pieces, halving it each time, with an edit that
 * is undone.
 */
export function spreadRows(doc: A.Doc<unknown>): void {
  const table = doc as Partial<TableDoc>;
  if (table.format !== TABLE_FORMAT || !table.columns || !table.rows) return;
  const ids = Object.keys(table.rows);
  if (ids.length < SPREAD_ROWS) return;
  const wanted = Math.min(SPREAD_CUTS, ids.length >> 2);
  const cuts: string[] = [];
  const spans: [number, number][] = [[0, ids.length]];
  for (const [from, to] of spans) {
    if (from >= to || cuts.length === wanted) continue;
    const middle = (from + to) >> 1;
    cuts.push(ids[middle]!);
    spans.push([from, middle], [middle + 1, to]);
  }
  try {
    A.change(doc as A.Doc<TableDoc>, (draft) => {
      // A number: a boolean has no bytes in the block, so it wouldn't cut it.
      for (const id of cuts) (draft.rows[id] as Record<string, unknown>).cut = 1;
      throw Error("Undo the cuts");
    });
  } catch {
    // Undone. A table that can't be cut only takes more memory to change.
  }
}

// --- Admission of browser changes -------------------------------------------

export type TableShapeRefusal = { code: typeof INVALID_TABLE; message: string };

const refusal = (message: string): TableShapeRefusal => ({ code: INVALID_TABLE, message });

type Backend = ReturnType<typeof A.getBackend>;

/** Whether every value stored at `key`, conflicts included, passes `ok`. A
 * value that loses a conflict now can show later, so each one is judged. */
const every = (
  backend: Backend,
  obj: A.ObjID,
  key: string,
  ok: (type: string, value: unknown) => boolean,
): boolean => backend.getAll(obj, key).every(([type, value]) => ok(type, value));

const isText =
  (max: number, min = 0) =>
  (type: string, value: unknown) =>
    type === "str" &&
    typeof value === "string" &&
    value.length >= min &&
    value.length <= max &&
    value.isWellFormed();
const isKey = (type: string, value: unknown) => type === "str" && validOrderKey(value);
const isCell = (type: string, value: unknown) =>
  type === "boolean" ||
  type === "int" ||
  type === "uint" ||
  (type === "f64" && Number.isFinite(value)) ||
  isText(MAX_CELL_LENGTH)(type, value);

function columnRefusal(backend: Backend, id: string, obj: A.ObjID): string | null {
  const keys = backend.keys(obj);
  if (keys.some((key) => !["name", "type", "position"].includes(key)) || keys.length !== 3)
    return `Column ${label(id)} holds name, type and position`;
  if (!every(backend, obj, "name", isText(MAX_COLUMN_NAME, 1))) return "Invalid column name";
  // A type a later build adds is one this build reads as text.
  if (!every(backend, obj, "type", isText(32, 1))) return "Invalid column type";
  return every(backend, obj, "position", isKey) ? null : "Invalid column position";
}

function rowRefusal(backend: Backend, id: string, obj: A.ObjID): string | null {
  const keys = backend.keys(obj);
  if (!keys.includes(ROW_POSITION) || !every(backend, obj, ROW_POSITION, isKey))
    return `Row ${label(id)} needs a position`;
  // Cells of deleted columns stay stored, so a row can hold more keys than
  // the table has columns. This bounds what one row can grow to.
  if (keys.length > 4 * MAX_TABLE_COLUMNS) return `Row ${label(id)} holds too many cells`;
  for (const key of keys) {
    if (key === ROW_POSITION) continue;
    if (!validColumnId(key)) return `Row ${label(id)} has an invalid column id`;
    if (!every(backend, obj, key, isCell)) return `Row ${label(id)} has an invalid cell`;
  }
  return null;
}

/**
 * Why a browser's `fresh` changes leave the table out of shape, or null.
 * `after` is `before` with them applied. Only what they touch is judged.
 */
export function tableChangeRefusal(
  before: A.Doc<unknown>,
  after: A.Doc<unknown>,
  fresh: readonly Uint8Array[],
): TableShapeRefusal | null {
  const backend = A.getBackend(after);
  const previous = A.getBackend(before);
  const paths = new Map<string, A.Prop[] | null>();
  const touched = { columns: new Set<string>(), rows: new Set<string>() };
  let title = false;
  for (const bytes of fresh) {
    const { hash, ops } = A.decodeChange(bytes);
    for (const { obj, key } of ops) {
      if (obj === "_root") {
        // The maps and the format come from genesis. Replacing one would hide
        // every row another peer wrote.
        if (key !== "title") return refusal("Only a table's title, columns and rows change");
        title = true;
        continue;
      }
      let path = paths.get(obj);
      if (path === undefined) {
        path = backend.objInfo(obj).path ?? backend.objInfo(obj, [hash]).path ?? null;
        paths.set(obj, path);
      }
      const root = path?.[0];
      if (root !== "columns" && root !== "rows")
        return refusal("Only a table's title, columns and rows change");
      const id = path!.length === 1 ? key : path![1];
      if (typeof id !== "string") return refusal("Rows and columns are keyed by id");
      touched[root].add(id);
    }
  }
  if (title && !every(backend, "_root", "title", isText(MAX_TABLE_TITLE)))
    return refusal("Invalid table title");
  for (const [root, limit, valid, shape] of [
    ["columns", MAX_TABLE_COLUMNS, validColumnId, columnRefusal],
    ["rows", MAX_TABLE_ROWS, validRowId, rowRefusal],
  ] as const) {
    if (!touched[root].size) continue;
    const [entry] = backend.getAll("_root", root);
    if (!entry || entry[0] !== "map") return refusal(`A table's ${root} are a map`);
    const map = entry[1] as A.ObjID;
    for (const id of touched[root]) {
      for (const [type, obj] of backend.getAll(map, id)) {
        if (type !== "map" || !valid(id)) return refusal(`Invalid ${root} entry ${label(id)}`);
        const problem = shape(backend, id, obj as A.ObjID);
        if (problem) return refusal(problem);
      }
    }
    // A merge with a host write can pass the limit. Only a change that adds
    // entries is refused then, so the rows already there stay editable.
    const [held] = previous.getAll("_root", root);
    const count = backend.keys(map).length;
    if (count > limit && count > (held ? previous.keys(held[1] as A.ObjID).length : 0))
      return refusal(`A table holds up to ${limit} ${root}`);
  }
  return null;
}
