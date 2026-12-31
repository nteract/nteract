/**
 * Live tables: the contract the table object, the model, the MCP schemas and
 * the viewer share. A table is its own Durable Object (worker/table-host.ts),
 * and a `live-table` node places it in a Page. The object is its only writer.
 *
 * `prepareTableMutation` is the one validator. A person's cell edit and an
 * agent's thousand-row upsert are the same request and pass through it. It
 * reads a table and returns the writes that remain once unchanged cells are
 * dropped; it writes nothing. The viewer uses it to check a value before
 * sending it.
 */
import { generateNKeysBetween } from "fractional-indexing";

export const TABLE_BLOCK = "live-table";
/** A DOM figure holding a table node carries this attribute, and its table id
 * in TABLE_ID_ATTR. */
export const TABLE_ATTR = "data-pages-live-table";
export const TABLE_ID_ATTR = "data-table-id";

export const TABLE_LIMITS = Object.freeze({
  /** Pages one table can be placed on. */
  places: 20,
  columns: 64,
  rows: 10_000,
  /** Rows one request may name. */
  requestRows: 2_000,
  title: 200,
  columnName: 120,
  tag: 100,
  /** Bytes of cells in one row, which is one SQLite value. The runtime stops at
   * 2 MB. */
  rowBytes: 1_000_000,
  /** Bytes of cells in the whole table. Every open tab holds all of them. */
  bytes: 16 * 1024 * 1024,
  /** Bytes of cells in a table that can be read whole as Parquet or Arrow. The
   * Worker holds the rows and their encoding at once, in 128 MB. */
  wholeBytes: 8 * 1024 * 1024,
  /** UTF-16 code units in a text, URL or date cell, and in a markdown cell. */
  text: 4_096,
  markdown: 32_768,
});

export const COLUMN_TYPES = Object.freeze([
  "text",
  "markdown",
  "number",
  "date",
  "url",
  "tag",
  "checkbox",
] as const);
export type ColumnType = (typeof COLUMN_TYPES)[number];
export type CellValue = string | number | boolean;

/** A table's id is the same everywhere: it names one object, not a slot on a
 * Page. The host makes it (worker/table-tools.ts newTableId). */
export const TABLE_ID_PATTERN = "^tbl_[0-9a-f]{32}$";
export const COLUMN_ID_PATTERN = "^[a-z][a-z0-9_-]{0,63}$";
export const ROW_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$";

const TABLE_ID = new RegExp(TABLE_ID_PATTERN);
const COLUMN_ID = new RegExp(COLUMN_ID_PATTERN);
const ROW_ID = new RegExp(ROW_ID_PATTERN);
const RESERVED = new Set(["constructor", "prototype", "__proto__"]);

export const validTableId = (id: unknown): id is string =>
  typeof id === "string" && TABLE_ID.test(id);
export const validColumnId = (id: unknown): id is string =>
  typeof id === "string" && COLUMN_ID.test(id) && !RESERVED.has(id);
export const validRowId = (id: unknown): id is string =>
  typeof id === "string" && ROW_ID.test(id) && !RESERVED.has(id);
export const validColumnType = (type: unknown): type is ColumnType =>
  typeof type === "string" && (COLUMN_TYPES as readonly string[]).includes(type);

/** How one Page shows a table: the order, the words its rows must hold, and the
 * layout. It is stored in that Page's node, so each place has its own and the
 * table has none. `sort` is a column id, with `-` before it for descending. */
export type TableView = { sort?: string; find?: string; layout?: "grid" | "cards" };
export const TABLE_VIEW_FIELDS = Object.freeze(["sort", "find", "layout"] as const);
const VIEW_FIND_MAX = 200;

/** Why `view` can't be stored in a node, or null. */
export function tableViewProblem(view: Record<string, unknown>): string | null {
  const { sort, find, layout } = view;
  if (sort !== undefined && !(typeof sort === "string" && validColumnId(sort.replace(/^-/, ""))))
    return "attrs.sort is a column_id, or -column_id for descending";
  if (
    find !== undefined &&
    !(typeof find === "string" && find.trim() && find.length <= VIEW_FIND_MAX)
  )
    return `attrs.find is up to ${VIEW_FIND_MAX} characters of text`;
  if (layout !== undefined && layout !== "grid" && layout !== "cards")
    return "attrs.layout is grid or cards";
  return null;
}

/** A stored table node's attrs, or null when they name no table. A view field
 * this build can't read is left out. */
export function readTableNode(value: unknown): ({ table_id: string } & TableView) | null {
  if (!isRecord(value) || !validTableId(value.table_id)) return null;
  const view = Object.fromEntries(
    TABLE_VIEW_FIELDS.flatMap((name) =>
      value[name] !== undefined && !tableViewProblem({ [name]: value[name] })
        ? [[name, value[name]]]
        : [],
    ),
  ) as TableView;
  return { table_id: value.table_id, ...view };
}
/** A table node's Markdown line. */
export const tableLine = (tableId: string) => `[Live table: ${tableId}]`;

export type TableColumn = { id: string; name: string; type: ColumnType; position: string };
export type TableRow = { id: string; position: string; cells: Record<string, CellValue> };
/** A table as plain data, columns and rows in display order. */
export type TableSnapshot = {
  title: string;
  /** Mutations the document holds. An HTTP answer carries the count its write
   * made, so a browser knows when its synced copy has caught up. */
  seq: number;
  columns: TableColumn[];
  rows: TableRow[];
};
/** What the validator reads of a table. Lookups, not a snapshot, so one cell
 * edit doesn't copy ten thousand rows. */
export type TableReader = {
  title: string;
  columns: ReadonlyMap<string, TableColumn>;
  rowCount: number;
  hasRow(rowId: string): boolean;
  cell(rowId: string, columnId: string): CellValue | undefined;
  rowPosition(rowId: string): string | undefined;
  /** Row ids in display order. */
  rowIds(): string[];
  /** The last of them, found without reading the rest. */
  lastRowId(): string | undefined;
};

export type RowInput = {
  row_id: string;
  /** Column id to value. null clears the cell; a column left out keeps its. */
  cells?: Record<string, CellValue | null>;
  /** Patch only: values the writer last saw, in any column of the row. The host
   * refuses the write with `cell_changed` when the table has moved past one. */
  expected?: Record<string, CellValue | null>;
  /** The row to place this one after; null for first. */
  after_row_id?: string | null;
};
export type ColumnInput = {
  column_id: string;
  name?: string;
  type?: ColumnType;
  after_column_id?: string | null;
};
export type TableMutation = {
  table_id: string;
  title?: string;
  /** Create or change columns. */
  columns?: ColumnInput[];
  delete_columns?: string[];
  /** Create missing rows and merge cells into existing ones. */
  upsert_rows?: RowInput[];
  /** Merge cells into rows that must exist. */
  patch_rows?: RowInput[];
  delete_rows?: string[];
};
export const TABLE_MUTATION_FIELDS = Object.freeze([
  "title",
  "columns",
  "delete_columns",
  "upsert_rows",
  "patch_rows",
  "delete_rows",
] as const);

export type PreparedTableMutation = {
  changed: boolean;
  title?: string;
  columns: Map<string, { name?: string; type?: ColumnType; position?: string }>;
  deleteColumns: string[];
  /** Cells to set (or clear, for null), and a new position, by row id. */
  rows: Map<string, { position?: string; cells: Map<string, CellValue | null> }>;
  deleteRows: string[];
  counts: { inserted: number; updated: number; unchanged: number; deleted: number };
};

/** Every code a table refusal carries to a caller. */
export const TABLE_ERROR_CODES: readonly string[] = Object.freeze([
  "invalid_table",
  "invalid_cell",
  "unknown_column",
  "table_not_found",
  "row_not_found",
  "cell_changed",
  "column_type_mismatch",
  "table_read_only",
  "table_changed",
  "table_full",
  "table_too_large",
  "table_rate_limited",
  "table_unavailable",
  "table_change_not_found",
  "table_share_forbidden",
  "table_last_place",
  "table_deleted",
  "table_delete_forbidden",
  "table_quota_exceeded",
  "table_owner_quota_exceeded",
]);

export class TableRefusal extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "TableRefusal";
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}
const invalid = (message: string, details?: Record<string, unknown>): never => {
  throw new TableRefusal(400, "invalid_table", message, details);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const quoted = (value: unknown) => `"${String(value).slice(0, 64)}"`;
// Controls other than tab and newline: they draw as nothing and hide content.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ]([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function realDate(text: string): boolean {
  const match = DATE.exec(text);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
function webUrl(text: string): boolean {
  try {
    return ["http:", "https:", "mailto:"].includes(new URL(text).protocol);
  } catch {
    return false;
  }
}

/** Why `value` can't go in a column of `type`, or null when it can. */
export function cellProblem(type: ColumnType, value: unknown): string | null {
  if (type === "number")
    return typeof value === "number" && Number.isFinite(value) ? null : "takes a number";
  if (type === "checkbox") return typeof value === "boolean" ? null : "takes true or false";
  if (typeof value !== "string") return "takes text";
  if (value === "") return "takes text; send null to clear the cell";
  if (CONTROL.test(value)) return "can't hold control characters";
  const limit =
    type === "markdown"
      ? TABLE_LIMITS.markdown
      : type === "tag"
        ? TABLE_LIMITS.tag
        : TABLE_LIMITS.text;
  if (value.length > limit) return `takes at most ${limit} characters`;
  if (type === "date" && !realDate(value)) return "takes a date like 2026-01-31";
  if (type === "url" && !webUrl(value)) return "takes an http, https or mailto address";
  if (type === "tag" && /[\n\t]/.test(value)) return "takes one line";
  return null;
}

/** The column whose value names a row: the first text column, or the first. */
export const headingColumn = <T extends { type: ColumnType }>(columns: T[]): T | undefined =>
  columns.find(({ type }) => type === "text") ?? columns[0];

/**
 * What a person typed as the value to store in a column of `type`: null for an
 * empty cell, or the text itself when it isn't a value of that type, which
 * `cellProblem` then explains.
 */
export function parseCell(type: ColumnType, typed: string): CellValue | null {
  const text = type === "markdown" ? typed.replace(/\s+$/, "") : typed.trim();
  if (text === "") return null;
  if (type === "number") {
    const plain = text.replace(/,(?=\d{3}\b)/g, "");
    return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(plain) ? Number(plain) : text;
  }
  if (type === "checkbox") return /^(?:true|yes|x|1)$/i.test(text);
  if (type === "url" && !/^[a-z][a-z0-9+.-]*:/i.test(text) && /^[^\s/]+\.[^\s]+$/.test(text))
    return `https://${text}`;
  return text;
}
export const cellText = (value: CellValue | null | undefined): string =>
  value === null || value === undefined ? "" : String(value);

/** A stored value carried over to a column's new type. */
export function retypedCell(type: ColumnType, value: CellValue): CellValue | null {
  return typeof value === "string" || !["number", "checkbox"].includes(type)
    ? parseCell(type, String(value))
    : value;
}

function fields(value: unknown, allowed: readonly string[], where: string) {
  if (!isRecord(value)) return invalid(`${where} must be an object`);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) invalid(`${where} takes ${allowed.join(", ")}, not ${quoted(key)}`);
  return value;
}
function list(value: unknown, where: string, limit: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return invalid(`${where} must be a list`);
  if (value.length > limit)
    invalid(`${where} takes at most ${limit} entries in one request; send the rest in another`);
  return value;
}
function label(value: unknown, where: string, limit: number): string {
  if (typeof value !== "string" || !value.trim()) return invalid(`${where} must be text`);
  const text = value.trim();
  if (text.length > limit) invalid(`${where} takes at most ${limit} characters`);
  if (CONTROL.test(text) || /[\n\t]/.test(text)) invalid(`${where} must be one line`);
  return text;
}

/**
 * Positions for the ids in `placed`, put into `order` (ids in display order,
 * `placed` ids left out). Each entry names its anchor: undefined appends, null
 * prepends. An anchor may be another entry, listed before or after, and
 * entries that share an anchor keep the order they were sent in. The host is
 * the only writer, so stored positions are distinct and a gap always exists.
 */
function placements(
  order: string[],
  positionOf: (id: string) => string | undefined,
  placed: readonly (readonly [id: string, after: string | null | undefined])[],
  missing: (id: string) => never,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!placed.length) return out;
  const followers = new Map<string | null, string[]>();
  const ends: string[] = [];
  const known = new Set([...order, ...placed.map(([id]) => id)]);
  for (const [id, after] of placed) {
    if (after === undefined) ends.push(id);
    else if (after !== null && !known.has(after)) missing(after);
    else followers.set(after, [...(followers.get(after) ?? []), id]);
  }
  // Each id, then what was placed after it. The stack holds what is left to
  // draw, last first.
  const sequence: string[] = [];
  const left = [...(followers.get(null) ?? []), ...order, ...ends].reverse();
  while (left.length) {
    const id = left.pop()!;
    sequence.push(id);
    const after = followers.get(id);
    if (after) for (let at = after.length - 1; at >= 0; at--) left.push(after[at]);
  }
  // Entries that only name each other are never reached.
  if (sequence.length < known.size) missing(placed.find(([id]) => !sequence.includes(id))![1]!);
  // One key run per stretch of new ids, between the stored keys around it.
  const fresh = new Set(placed.map(([id]) => id));
  for (let at = 0; at < sequence.length; at++) {
    if (!fresh.has(sequence[at])) continue;
    let end = at;
    const before = at > 0 ? (positionOf(sequence[at - 1]) ?? null) : null;
    // Two rows can share a key once concurrent histories have merged. Those
    // that leave no gap after `before` are placed again with the run.
    while (
      end < sequence.length &&
      (fresh.has(sequence[end]) || (positionOf(sequence[end]) ?? "") <= (before ?? ""))
    )
      end++;
    const right = end < sequence.length ? (positionOf(sequence[end]) ?? null) : null;
    const keys = generateNKeysBetween(before, right, end - at);
    keys.forEach((key, index) => out.set(sequence[at + index], key));
    at = end;
  }
  return out;
}

/**
 * Check `request` against `table` and return what is left to write. Throws a
 * TableRefusal for a request that can't apply; nothing of it applies then.
 */
export function prepareTableMutation(
  table: TableReader,
  request: unknown,
  /** Rows one list may name. The table's own undo may name them all. */
  requestRows: number = TABLE_LIMITS.requestRows,
): PreparedTableMutation {
  const input = fields(request, ["table_id", ...TABLE_MUTATION_FIELDS], "A table edit");
  if (!TABLE_MUTATION_FIELDS.some((name) => input[name] !== undefined))
    invalid(`A table edit needs one of ${TABLE_MUTATION_FIELDS.join(", ")}`);
  const out: PreparedTableMutation = {
    changed: false,
    columns: new Map(),
    deleteColumns: [],
    rows: new Map(),
    deleteRows: [],
    counts: { inserted: 0, updated: 0, unchanged: 0, deleted: 0 },
  };

  if (input.title !== undefined) {
    const title = label(input.title, "title", TABLE_LIMITS.title);
    if (title !== table.title) out.title = title;
  }

  // Columns first: a request may add a column and fill it.
  const columns = new Map(table.columns);
  const dropped = new Set<string>();
  for (const id of list(input.delete_columns, "delete_columns", TABLE_LIMITS.columns)) {
    // Already gone is what the caller wants, so a repeat isn't refused.
    if (!validColumnId(id)) invalid(`delete_columns takes column ids, not ${quoted(id)}`);
    if (!columns.delete(id as string)) continue;
    dropped.add(id as string);
    out.deleteColumns.push(id as string);
  }
  const placedColumns: [string, string | null | undefined][] = [];
  for (const entry of list(input.columns, "columns", TABLE_LIMITS.columns)) {
    const column = fields(entry, ["column_id", "name", "type", "after_column_id"], "A column");
    const id = column.column_id;
    if (!validColumnId(id)) return invalid(`column_id must match ${COLUMN_ID_PATTERN}`);
    if (dropped.has(id)) invalid(`Column "${id}" is both deleted and set in one request`);
    if (out.columns.has(id)) invalid(`columns names "${id}" twice`);
    if (column.type !== undefined && !validColumnType(column.type))
      invalid(`A column's type is one of ${COLUMN_TYPES.join(", ")}, not ${quoted(column.type)}`);
    const type = column.type as ColumnType | undefined;
    const name =
      column.name === undefined
        ? undefined
        : label(column.name, "A column's name", TABLE_LIMITS.columnName);
    const after = column.after_column_id as string | null | undefined;
    const stored = columns.get(id);
    if (!stored) {
      const added = { id, name: name ?? id, type: type ?? "text", position: "" };
      columns.set(id, added);
      out.columns.set(id, { name: added.name, type: added.type });
      placedColumns.push([id, after]);
      continue;
    }
    const change: { name?: string; type?: ColumnType } = {};
    if (name !== undefined && name !== stored.name) change.name = name;
    if (type !== undefined && type !== stored.type) change.type = type;
    columns.set(id, { ...stored, ...change });
    if (after !== undefined) placedColumns.push([id, after]);
    if (Object.keys(change).length || after !== undefined) out.columns.set(id, change);
  }
  if (columns.size > TABLE_LIMITS.columns)
    invalid(`A table holds at most ${TABLE_LIMITS.columns} columns`);
  if (placedColumns.length) {
    const moved = new Set(placedColumns.map(([id]) => id));
    const order = [...table.columns.values()]
      .filter(({ id }) => columns.has(id) && !moved.has(id))
      .map(({ id }) => id);
    const keys = placements(
      order,
      (id) => table.columns.get(id)?.position,
      placedColumns,
      (id) => invalid(`after_column_id names no column "${String(id).slice(0, 64)}"`),
    );
    for (const [id, position] of keys) {
      const change = out.columns.get(id);
      if (position !== table.columns.get(id)?.position)
        out.columns.set(id, { ...change, position });
      // Asked to go where it already is.
      else if (change && !Object.keys(change).length) out.columns.delete(id);
    }
  }

  const deletedRows = new Set<string>();
  for (const id of list(input.delete_rows, "delete_rows", TABLE_LIMITS.rows)) {
    if (!validRowId(id)) return invalid(`delete_rows takes row ids, not ${quoted(id)}`);
    if (deletedRows.has(id)) continue;
    deletedRows.add(id);
    if (!table.hasRow(id)) continue;
    out.deleteRows.push(id);
    out.counts.deleted++;
  }

  // A column that changed type carries its values over, or the whole request
  // is refused naming the first row whose value doesn't fit.
  for (const [columnId, change] of out.columns) {
    if (!change.type || !table.columns.has(columnId)) continue;
    for (const rowId of table.rowIds()) {
      if (deletedRows.has(rowId)) continue;
      const value = table.cell(rowId, columnId);
      if (value === undefined) continue;
      const next = retypedCell(change.type, value);
      const problem = next === null ? null : cellProblem(change.type, next);
      if (problem)
        throw new TableRefusal(
          409,
          "column_type_mismatch",
          `Column "${columns.get(columnId)!.name}" can't become ${change.type}: row "${rowId}" holds ${quoted(value)}, and a ${change.type} cell ${problem}.`,
          { column_id: columnId, row_id: rowId },
        );
      if (next !== value) cellsOf(out, rowId).set(columnId, next);
    }
  }

  const unknownColumn = (rowId: string, columnId: string): never => {
    throw new TableRefusal(
      400,
      "unknown_column",
      `Row "${rowId}" names no column ${quoted(columnId)}. This table's columns are ${[...columns.keys()].join(", ") || "none yet"}.`,
      { row_id: rowId, column_id: columnId.slice(0, 64), column_ids: [...columns.keys()] },
    );
  };
  const placedRows: [string, string | null | undefined][] = [];
  const named = new Set<string>();
  const rowEdits = (value: unknown, where: "upsert_rows" | "patch_rows") => {
    for (const entry of list(value, where, requestRows)) {
      const row = fields(
        entry,
        where === "patch_rows"
          ? ["row_id", "cells", "after_row_id", "expected"]
          : ["row_id", "cells", "after_row_id"],
        `A row in ${where}`,
      );
      const id = row.row_id;
      if (!validRowId(id)) return invalid(`row_id must match ${ROW_ID_PATTERN}`);
      if (deletedRows.has(id)) invalid(`Row "${id}" is both deleted and written in one request`);
      if (named.has(id)) invalid(`Row "${id}" is named twice in one request`);
      named.add(id);
      const exists = table.hasRow(id);
      if (!exists && where === "patch_rows")
        throw new TableRefusal(404, "row_not_found", `This table has no row "${id}".`, {
          row_id: id,
        });
      const after = row.after_row_id as string | null | undefined;
      const cells = row.cells === undefined ? {} : row.cells;
      if (!isRecord(cells)) return invalid(`Row "${id}": cells must be an object`);
      const writes = new Map<string, CellValue | null>();
      for (const [columnId, value] of Object.entries(cells)) {
        const column = columns.get(columnId);
        if (!column) return unknownColumn(id, columnId);
        const problem = value === null ? null : cellProblem(column.type, value);
        if (problem)
          throw new TableRefusal(
            400,
            "invalid_cell",
            `Row "${id}", column "${columnId}": a ${column.type} cell ${problem}.`,
            { row_id: id, column_id: columnId },
          );
        const held = out.rows.get(id)?.cells.get(columnId);
        const stored = held === undefined ? table.cell(id, columnId) : (held ?? undefined);
        if ((value ?? undefined) !== stored || held !== undefined)
          writes.set(columnId, value as CellValue | null);
      }
      if (row.expected !== undefined) {
        if (!isRecord(row.expected)) return invalid(`Row "${id}": expected must be an object`);
        for (const [columnId, seen] of Object.entries(row.expected)) {
          if (!columns.has(columnId)) unknownColumn(id, columnId);
          const current = table.cell(id, columnId) ?? null;
          // A write that already landed is a retry, not a conflict.
          const landed = Object.hasOwn(cells, columnId) && !writes.has(columnId);
          if (current === seen || landed) continue;
          // One code for both, because a tab whose column changed type also
          // sends a value the column can't hold, and `cell_changed` is what
          // lets its person choose which value to keep.
          const { type } = columns.get(columnId)!;
          const problem = seen === null ? null : cellProblem(type, seen);
          throw new TableRefusal(
            409,
            "cell_changed",
            problem
              ? `Row "${id}", column "${columnId}": expected can't match this cell. ${seen === "" ? "An empty cell is null" : `A ${type} cell ${problem}`}.`
              : `Row "${id}", column "${columnId}" changed since you read it.`,
            { row_id: id, column_id: columnId, current },
          );
        }
      }
      if (!exists) {
        out.counts.inserted++;
        placedRows.push([id, after]);
        out.rows.set(id, { cells: writes });
        continue;
      }
      if (after !== undefined) placedRows.push([id, after]);
      if (!writes.size && after === undefined) {
        if (!out.rows.has(id)) out.counts.unchanged++;
        continue;
      }
      const target = cellsOf(out, id);
      for (const [columnId, value] of writes) target.set(columnId, value);
    }
  };
  rowEdits(input.upsert_rows, "upsert_rows");
  rowEdits(input.patch_rows, "patch_rows");
  // Rows whose cells a column's new type converted are updates too.
  out.counts.updated = out.rows.size - out.counts.inserted;
  if (
    out.counts.inserted &&
    table.rowCount - out.counts.deleted + out.counts.inserted > TABLE_LIMITS.rows
  )
    invalid(`A table holds at most ${TABLE_LIMITS.rows} rows`);
  if (placedRows.length) {
    const moved = new Set(placedRows.map(([id]) => id));
    // Rows that only go on the end need the last row's place, not every row's.
    const last = table.lastRowId();
    const appends = placedRows.every(([, after]) => after === undefined);
    const keys = placements(
      appends && !(last !== undefined && moved.has(last))
        ? last === undefined
          ? []
          : [last]
        : table.rowIds().filter((id) => !moved.has(id) && !deletedRows.has(id)),
      (id) => table.rowPosition(id),
      placedRows,
      (id) => invalid(`after_row_id names no row "${String(id).slice(0, 64)}"`),
    );
    for (const [id, position] of keys) {
      const row = out.rows.get(id);
      if (position === table.rowPosition(id)) {
        // Asked to go where it already is.
        if (row && !row.cells.size) {
          out.rows.delete(id);
          out.counts.updated--;
          out.counts.unchanged++;
        }
      } else if (row) row.position = position;
      else out.rows.set(id, { position, cells: new Map() });
    }
  }
  out.changed =
    out.title !== undefined ||
    out.columns.size > 0 ||
    out.deleteColumns.length > 0 ||
    out.rows.size > 0 ||
    out.deleteRows.length > 0;
  return out;
}

function cellsOf(out: PreparedTableMutation, rowId: string): Map<string, CellValue | null> {
  let row = out.rows.get(rowId);
  if (!row) out.rows.set(rowId, (row = { cells: new Map() }));
  return row.cells;
}

/* Reading rows. */

export const FILTER_OPS = Object.freeze([
  "eq",
  "ne",
  "lt",
  "lte",
  "gt",
  "gte",
  "contains",
  "empty",
  "not_empty",
] as const);
export type FilterOp = (typeof FILTER_OPS)[number];
export type TableQuery = {
  /** `value` may be text for any column: "3" and "true" are read by its type. */
  where?: { column_id: string; op: FilterOp; value?: CellValue }[];
  /** Words to find in any text cell, ignoring case. */
  search?: string;
  sort?: { column_id: string; descending?: boolean }[];
  column_ids?: string[];
  row_ids?: string[];
  limit?: number;
  offset?: number;
};
export const TABLE_QUERY_FIELDS = Object.freeze([
  "where",
  "search",
  "sort",
  "column_ids",
  "row_ids",
  "limit",
  "offset",
] as const);
export const QUERY_LIMITS = Object.freeze({
  default: 100,
  max: 1_000,
  bytes: 128 * 1024,
  /** Code units in `search`, and in a `contains` value. Each is looked for in
   * every row. */
  text: 500,
});

// Code-unit order, so a sort is the same on every host and in every browser.
// Dates are ISO text, which this orders correctly within one precision.
export function compareCells(a: CellValue | undefined, b: CellValue | undefined): number {
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return Number(a) - Number(b);
}

/** What a query reads. The rows may come one at a time from storage, so only
 * those that match are held. */
export type TableRows = {
  title: string;
  columns: TableColumn[];
  rowCount: number;
  rows: Iterable<TableRow>;
};

/**
 * The rows of `table` a query asks for: filtered, sorted, cut to its columns
 * and its page. Every condition must hold. A sort puts empty cells last in
 * either direction and keeps the table's own order between equals. Returns
 * fewer rows than `limit`, with `next_offset`, once the answer would pass
 * QUERY_LIMITS.bytes.
 */
export function queryTable(table: TableRows, input: TableQuery) {
  const query = fields(input, TABLE_QUERY_FIELDS, "A table read") as TableQuery;
  const byId = new Map(table.columns.map((column) => [column.id, column]));
  const known = (id: unknown): TableColumn =>
    byId.get(id as string) ??
    (() => {
      throw new TableRefusal(
        400,
        "unknown_column",
        `This table has no column ${quoted(id)}. Its columns are ${[...byId.keys()].join(", ") || "none yet"}.`,
        { column_ids: [...byId.keys()] },
      );
    })();
  const count = (value: unknown, name: string, fallback: number, max: number, min: number) => {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
      return invalid(`${name} is a whole number from ${min} to ${max}`);
    return value as number;
  };
  const limit = count(query.limit, "limit", QUERY_LIMITS.default, QUERY_LIMITS.max, 1);
  const offset = count(query.offset, "offset", 0, TABLE_LIMITS.rows, 0);
  const shown = query.column_ids
    ? list(query.column_ids, "column_ids", TABLE_LIMITS.columns).map(known)
    : table.columns;

  const tests: ((row: TableRow) => boolean)[] = [];
  for (const entry of list(query.where, "where", 32)) {
    const condition = fields(entry, ["column_id", "op", "value"], "A where condition");
    const { id, type } = known(condition.column_id);
    const op = condition.op as FilterOp;
    const value = (
      typeof condition.value === "string" ? parseCell(type, condition.value) : condition.value
    ) as CellValue;
    if (!FILTER_OPS.includes(op)) invalid(`op is one of ${FILTER_OPS.join(", ")}`);
    if (op === "empty" || op === "not_empty") {
      tests.push(({ cells }) => (cells[id] === undefined) === (op === "empty"));
      continue;
    }
    if (op === "contains") {
      // Part of a cell's text, so not read as a value of the column's type.
      const needle = cellText(condition.value as CellValue | undefined).toLowerCase();
      if (!needle) invalid("contains takes text");
      if (needle.length > QUERY_LIMITS.text)
        invalid(`contains takes at most ${QUERY_LIMITS.text} characters`);
      tests.push(({ cells }) => cellText(cells[id]).toLowerCase().includes(needle));
      continue;
    }
    const wants = type === "number" ? "number" : type === "checkbox" ? "boolean" : "string";
    if (typeof value !== wants)
      invalid(`"${id}" is a ${type} column, so ${op} takes a ${wants} value`);
    tests.push(({ cells }) => {
      const cell = cells[id];
      if (cell === undefined) return op === "ne";
      const order = compareCells(cell, value);
      if (op === "eq") return order === 0;
      if (op === "ne") return order !== 0;
      if (op === "lt") return order < 0;
      if (op === "lte") return order <= 0;
      return op === "gt" ? order > 0 : order >= 0;
    });
  }
  if (query.search !== undefined) {
    if (typeof query.search !== "string" || !query.search.trim()) invalid("search takes text");
    if (query.search!.length > QUERY_LIMITS.text)
      invalid(`search takes at most ${QUERY_LIMITS.text} characters`);
    const words = [...new Set(query.search!.toLowerCase().trim().split(/\s+/))];
    tests.push(({ cells }) => {
      const text = Object.values(cells).map(cellText).join("\n").toLowerCase();
      return words.every((word) => text.includes(word));
    });
  }
  if (query.row_ids !== undefined) {
    const ids = new Set(list(query.row_ids, "row_ids", TABLE_LIMITS.requestRows));
    tests.push(({ id }) => ids.has(id));
  }
  const matched: TableRow[] = [];
  for (const row of table.rows) if (tests.every((test) => test(row))) matched.push(row);
  const order = list(query.sort, "sort", 8).map((entry) => {
    const key = fields(entry, ["column_id", "descending"], "A sort key");
    return { id: known(key.column_id).id, sign: key.descending === true ? -1 : 1 };
  });
  if (order.length)
    matched.sort((a, b) => {
      for (const { id, sign } of order) {
        const x = a.cells[id];
        const y = b.cells[id];
        if (x === undefined || y === undefined) {
          if (x === y) continue;
          return x === undefined ? 1 : -1;
        }
        const result = compareCells(x, y);
        if (result) return result * sign;
      }
      return 0;
    });

  const rows: { row_id: string; cells: Record<string, CellValue> }[] = [];
  let bytes = 0;
  for (const row of matched.slice(offset, offset + limit)) {
    const cells = Object.fromEntries(
      shown.flatMap(({ id }) => (row.cells[id] === undefined ? [] : [[id, row.cells[id]]])),
    );
    const entry = { row_id: row.id, cells };
    bytes += new TextEncoder().encode(JSON.stringify(entry)).byteLength + 1;
    // One row always fits, or a reader could never pass it.
    if (rows.length && bytes > QUERY_LIMITS.bytes) break;
    rows.push(entry);
  }
  const next = offset + rows.length;
  return {
    title: table.title,
    columns: shown.map(({ id, name, type }) => ({ column_id: id, name, type })),
    row_count: table.rowCount,
    matched: matched.length,
    rows,
    ...(next < matched.length && { next_offset: next }),
  };
}
