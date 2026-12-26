// A Page's live tables: keyed rows and typed columns, each table stored in its
// own `pages.table` document (model/table-doc.ts) and placed in the Page body
// by a `live-table` node. These are the limits, names, value rules and row
// queries the host, the tool schemas (mcp.ts) and the viewer share. Nothing
// here reads Automerge.

/** The block type of a live table node, in spans and features.json. */
export const LIVE_TABLE_BLOCK = "live-table";
/** A DOM figure holding a live table node carries this attribute, and its
 * table id in LIVE_TABLE_ID_ATTR. */
export const LIVE_TABLE_ATTR = "data-pages-live-table";
export const LIVE_TABLE_ID_ATTR = "data-table-id";

/** The most live tables a Page holds. */
/** Stored history a table may reach, after which it is read-only. Rewriting
 * every row of a table takes memory in proportion to it, and the Page's host
 * has 128 MB for everything it serves. */
export const MAX_TABLE_HISTORY = 2 * 1024 * 1024;
export const MAX_TABLES = 10;
/** The most rows and columns one table holds. */
export const MAX_TABLE_ROWS = 5_000;
export const MAX_TABLE_COLUMNS = 64;
/** The longest cell text, in UTF-16 code units. */
export const MAX_CELL_LENGTH = 16_384;
export const MAX_COLUMN_NAME = 120;
export const MAX_TABLE_TITLE = 200;
export const MAX_ROW_ID = 256;
/** The most rows one agent write names, and one read returns. */
export const MAX_ROWS_PER_WRITE = 500;
export const MAX_ROWS_PER_READ = 500;
/** The rows a read returns when it names no limit. */
export const DEFAULT_ROWS = 50;

export const TABLE_ID_PATTERN = "^[a-z][a-z0-9_-]{0,63}$";
/** A column id: what agents name a column by. The person-facing name is the
 * column's `name`. */
export const COLUMN_ID_PATTERN = "^[a-z][a-z0-9_]{0,63}$";

const TABLE_ID = new RegExp(TABLE_ID_PATTERN);
const COLUMN_ID = new RegExp(COLUMN_ID_PATTERN);
// Object keys that would reach a prototype.
const RESERVED = new Set(["constructor", "prototype", "__proto__"]);
// `id` names the row itself in tool arguments and answers.
const RESERVED_COLUMNS = new Set([...RESERVED, "id"]);

export const COLUMN_TYPES = Object.freeze([
  "text",
  "number",
  "checkbox",
  "date",
  "url",
  "tag",
] as const);
export type ColumnType = (typeof COLUMN_TYPES)[number];
export type CellValue = string | number | boolean;
export type TableColumn = Readonly<{
  id: string;
  name: string;
  type: ColumnType;
  position: string;
}>;
export type TableRow = Readonly<{
  id: string;
  position: string;
  cells: Readonly<Record<string, CellValue>>;
}>;
export type LiveTable = Readonly<{
  title: string;
  columns: readonly TableColumn[];
  rows: readonly TableRow[];
}>;

export const validTableId = (id: unknown): id is string =>
  typeof id === "string" && TABLE_ID.test(id) && !RESERVED.has(id);

export const validColumnId = (id: unknown): id is string =>
  typeof id === "string" && COLUMN_ID.test(id) && !RESERVED_COLUMNS.has(id);

/** A row id: a canonical key such as `arxiv:2612.40749` or a URL. Any visible
 * text without control characters or outer spaces. */
export const validRowId = (id: unknown): id is string =>
  typeof id === "string" &&
  id.length > 0 &&
  id.length <= MAX_ROW_ID &&
  id === id.trim() &&
  id.isWellFormed() &&
  // eslint-disable-next-line no-control-regex
  !/[\u0000-\u001f\u007f]/.test(id) &&
  !RESERVED.has(id);

export const validColumnType = (type: unknown): type is ColumnType =>
  typeof type === "string" && (COLUMN_TYPES as readonly string[]).includes(type);

/**
 * A stored live table node's attrs, read leniently for decode and host
 * validation: `{ table_id }` when it is a well-formed table id, else null.
 */
export function readLiveTableNode(value: unknown): { table_id: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = (value as { table_id?: unknown }).table_id;
  return validTableId(id) ? { table_id: id } : null;
}

/** A live table node's Markdown line. */
export const liveTableLine = (tableId: string) => `[Live table: ${tableId}]`;

/**
 * A column id for a column a person named, unique among `taken`: the name in
 * lower case with other characters as underscores.
 */
export function columnIdFor(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+|_+$/g, "")
    .slice(0, 48);
  const base = slug || "column";
  if (!used.has(base) && validColumnId(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}_${n}`)) return `${base}_${n}`;
}

const DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/** An ISO 8601 calendar date, with an optional time, that exists. */
export function validDate(value: string): boolean {
  const match = DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(2000, month - 1, day));
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    (value.length === 10 || !Number.isNaN(Date.parse(value)))
  );
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * `value` as a cell of `type` stores it, or undefined when the type can't hold
 * it. Null and empty text clear a cell and never reach here.
 */
export function coerceCell(type: ColumnType, value: unknown): CellValue | undefined {
  if (typeof value === "number" && !Number.isFinite(value)) return undefined;
  if (!["string", "number", "boolean"].includes(typeof value)) return undefined;
  const scalar = value as CellValue;
  if (typeof scalar === "string" && (scalar.length > MAX_CELL_LENGTH || !scalar.isWellFormed()))
    return undefined;
  switch (type) {
    case "number": {
      if (typeof scalar === "number") return scalar;
      if (typeof scalar === "boolean") return undefined;
      const text = scalar.trim();
      const plain = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)
        ? text.replaceAll(",", "")
        : text;
      const number = NUMBER.test(plain) ? Number(plain) : NaN;
      return Number.isFinite(number) ? number : undefined;
    }
    case "checkbox":
      if (typeof scalar === "boolean") return scalar;
      if (typeof scalar === "string" && /^(true|false)$/i.test(scalar.trim()))
        return scalar.trim().toLowerCase() === "true";
      return undefined;
    case "date": {
      if (typeof scalar !== "string") return undefined;
      const text = scalar.trim();
      return validDate(text) ? text : undefined;
    }
    default:
      return typeof scalar === "string" ? scalar : String(scalar);
  }
}

/** Whether a stored cell reads as its column's type. A person can type text
 * into a number column, and a column's type can change under its cells: the
 * value stays as written and only reads as a mismatch. */
export const cellFits = (type: ColumnType, value: CellValue): boolean =>
  coerceCell(type, value) !== undefined;

/** A URL a cell may link to, or null. */
export function cellHref(value: CellValue): string | null {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return null;
  try {
    return new URL(value.trim()).href;
  } catch {
    return null;
  }
}

export const cellText = (value: CellValue | undefined): string =>
  value === undefined ? "" : String(value);

// --- Queries ----------------------------------------------------------------

export const FILTER_OPERATORS = Object.freeze([
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "empty",
] as const);
export type FilterOperator = (typeof FILTER_OPERATORS)[number];
export type TableQuery = {
  filter?: Record<string, unknown>;
  search?: string;
  /** Column ids, each with an optional `-` for descending. `id` sorts by row id. */
  sort?: readonly string[];
};

const invalid = (message: string, details?: Record<string, unknown>) =>
  Object.assign(Error(message), {
    status: 400,
    code: "invalid_table_query",
    ...(details && { details }),
  });

const columnValue = (row: TableRow, id: string): CellValue | undefined =>
  id === "id" ? row.id : Object.hasOwn(row.cells, id) ? row.cells[id] : undefined;

/**
 * Order two present values of a column: numbers and booleans by value, dates
 * by time, and text in a fixed, case-insensitive order. A value the type can't
 * read sorts after the ones it can.
 */
function compareValues(type: ColumnType, a: CellValue, b: CellValue): number {
  if (type === "number" || type === "checkbox" || type === "date") {
    const rank = (value: CellValue) => {
      const read = coerceCell(type, value);
      if (read === undefined) return undefined;
      return type === "date" ? Date.parse(read as string) : Number(read);
    };
    const [x, y] = [rank(a), rank(b)];
    if (x !== undefined && y !== undefined) return x - y;
    if (x !== undefined) return -1;
    if (y !== undefined) return 1;
  }
  const [x, y] = [String(a).toLowerCase(), String(b).toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
}

type Test = (row: TableRow) => boolean;

function filterTest(column: string, type: ColumnType, condition: unknown): Test {
  const same = (value: CellValue | undefined, wanted: unknown) => {
    if (wanted === null) return value === undefined;
    if (value === undefined) return false;
    const read = coerceCell(type, wanted);
    if (read === undefined)
      throw invalid(`filter.${column} can't compare a ${type} column with that value`);
    return compareValues(type, value, read) === 0;
  };
  if (condition === null || typeof condition !== "object") {
    same("", condition);
    return (row) => same(columnValue(row, column), condition);
  }
  if (Array.isArray(condition)) {
    if (condition.length > 100) throw invalid(`filter.${column} takes up to 100 values`);
    for (const wanted of condition) same("", wanted);
    return (row) => condition.some((wanted) => same(columnValue(row, column), wanted));
  }
  // Some callers write {op: "gt", value: 3} for {gt: 3}.
  const { op, value: operand, ...rest } = condition as Record<string, unknown>;
  const conditions: Record<string, unknown> =
    typeof op === "string" && operand !== undefined && !Object.keys(rest).length
      ? { [op]: operand }
      : (condition as Record<string, unknown>);
  const tests = Object.entries(conditions).map(([operator, wanted]): Test => {
    if (!(FILTER_OPERATORS as readonly string[]).includes(operator))
      throw invalid(
        `filter.${column} takes ${FILTER_OPERATORS.join(", ")}, not "${operator.slice(0, 32)}"`,
      );
    if (operator === "empty") {
      if (typeof wanted !== "boolean") throw invalid(`filter.${column}.empty is true or false`);
      return (row) => (columnValue(row, column) === undefined) === wanted;
    }
    if (operator === "contains") {
      if (typeof wanted !== "string") throw invalid(`filter.${column}.contains is text`);
      const text = wanted.toLowerCase();
      return (row) => cellText(columnValue(row, column)).toLowerCase().includes(text);
    }
    if (operator === "eq" || operator === "ne") {
      same("", wanted);
      return (row) => same(columnValue(row, column), wanted) === (operator === "eq");
    }
    const bound = coerceCell(type, wanted);
    if (bound === undefined)
      throw invalid(`filter.${column}.${operator} can't compare a ${type} column with that value`);
    return (row) => {
      const value = columnValue(row, column);
      if (value === undefined || !cellFits(type, value)) return false;
      const order = compareValues(type, value, bound);
      return operator === "gt"
        ? order > 0
        : operator === "gte"
          ? order >= 0
          : operator === "lt"
            ? order < 0
            : order <= 0;
    };
  });
  if (!tests.length) throw invalid(`filter.${column} names no condition`);
  return (row) => tests.every((test) => test(row));
}

/**
 * The rows of `table` that match `query`, in its order. Every condition must
 * hold; `search` matches the row id and any cell, ignoring case. Rows keep
 * the table's own order where the sort ties, and an empty cell sorts last in
 * either direction. Throws `invalid_table_query` naming the columns when a
 * filter or sort names one the table doesn't have.
 */
export function queryRows(table: LiveTable, query: TableQuery = {}): readonly TableRow[] {
  const types = new Map<string, ColumnType>([
    ["id", "text"],
    ...table.columns.map(({ id, type }): [string, ColumnType] => [id, type]),
  ]);
  const typeOf = (column: string, use: string): ColumnType => {
    const type = types.get(column);
    if (!type)
      throw invalid(`${use} names no column "${column.slice(0, 64)}" in this table`, {
        columns: table.columns.map(({ id }) => id),
      });
    return type;
  };
  const tests = Object.entries(query.filter ?? {}).map(([column, condition]) =>
    filterTest(column, typeOf(column, "filter"), condition),
  );
  const search = query.search?.trim().toLowerCase();
  if (search) {
    const shown = table.columns.map(({ id }) => id);
    tests.push(
      (row) =>
        row.id.toLowerCase().includes(search) ||
        shown.some((id) => cellText(columnValue(row, id)).toLowerCase().includes(search)),
    );
  }
  const rows = tests.length
    ? table.rows.filter((row) => tests.every((test) => test(row)))
    : table.rows;
  const keys = (query.sort ?? []).map((key) => {
    const descending = key.startsWith("-");
    const column = descending ? key.slice(1) : key;
    return { column, descending, type: typeOf(column, "sort") };
  });
  if (!keys.length) return rows;
  return [...rows].sort((a, b) => {
    for (const { column, descending, type } of keys) {
      const [x, y] = [columnValue(a, column), columnValue(b, column)];
      if (x === undefined && y === undefined) continue;
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      const order = compareValues(type, x, y);
      if (order) return descending ? -order : order;
    }
    return 0;
  });
}
