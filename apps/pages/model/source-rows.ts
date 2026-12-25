/**
 * The rows of a keyed source: a CSV or JSON source whose entry in the sources
 * document declares a key column (model/sources-doc.ts `table`). The Page host
 * and the viewer's grid both read and write rows through this module, so they
 * agree on what a cell holds.
 *
 * A table keeps each cell as its file holds it: CSV text, or a JSON value. A
 * write changes only the cells it names, so the text of every other cell
 * survives a rewrite of the file. `decodeCell` turns a stored cell into the
 * value its column's type gives, and `encodeCell` is the reverse.
 *
 * CSV has one empty cell, so null and "" are both null there.
 */
import { CSV_MEDIA_TYPE, JSON_MEDIA_TYPE } from "../shared/output-view.ts";
import { MAX_COLUMN_NAME } from "../shared/sources.ts";

export type ColumnType = import("../shared/sources.ts").ColumnType;
export type Column = import("../shared/sources.ts").Column;
export type TableShape = import("../shared/sources.ts").TableShape;
export type CellValue = string | number | boolean | null;
export type RowObject = Record<string, CellValue>;
export type SourceTable = {
  mediaType: string;
  shape: TableShape;
  /** Stored cells by row key, in file order. */
  rows: Map<string, readonly CellValue[]>;
};
export type RowOperation =
  | { op: "upsert_rows" | "patch_rows"; source_id: string; rows: Record<string, unknown>[] }
  | { op: "delete_rows"; source_id: string; keys: (string | number)[]; key?: string };
export type RowCounts = { inserted: number; updated: number; deleted: number; missing: number };
/** Bounds on a column's value; an empty cell is outside all of them. */
export type Range = Partial<Record<(typeof BOUNDS)[number], string | number>>;
export type RowSelection = {
  where?: Record<string, CellValue | CellValue[] | Range>;
  columns?: string[];
  limit?: number;
  after?: string | number;
};
export type SelectedRows = {
  rows: RowObject[];
  matched: number;
  next_after?: string;
};

/** The source media types that can hold keyed rows. */
export const ROW_MEDIA_TYPES: readonly string[] = [CSV_MEDIA_TYPE, JSON_MEDIA_TYPE];
export const ROW_OPS: readonly string[] = ["upsert_rows", "patch_rows", "delete_rows"];
export const MAX_TABLE_COLUMNS = 256;
/** A Page host holds a whole table in memory while it merges a write, so a
 * table of many small cells is bounded apart from its file's size. */
export const MAX_TABLE_ROWS = 50_000;
export const MAX_TABLE_CELLS = 1_000_000;
/** Operations in one batch, as in any edit_page batch (page.ts). */
export const MAX_ROW_OPERATIONS = 100;
export const DEFAULT_ROW_LIMIT = 100;
export const MAX_ROW_LIMIT = 1000;
const BOUNDS = ["gt", "gte", "lt", "lte"] as const;
const ROWS_EXAMPLE = '{"where":{"status":"open"},"columns":["title"],"limit":50}';

function refuse(code: "invalid_rows" | "row_not_found", message: string, details?: object): never {
  throw Object.assign(Error(message), {
    status: code === "row_not_found" ? 404 : 400,
    code,
    ...(details && { details }),
  });
}
const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const shown = (value: unknown): string => {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};
/** A whole number a double can't tell from its neighbours. */
const wide = (value: unknown) => Number.isInteger(value) && !Number.isSafeInteger(value);
const listed = (names: readonly string[]): string =>
  names.length > 30
    ? `${names.slice(0, 30).join(", ")} and ${names.length - 30} more`
    : names.join(", ");

const INTEGER = /^(?:0|-?[1-9]\d*)$/;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

const realDate = (text: string): boolean => {
  if (!DATE.test(text)) return false;
  const at = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === text;
};
const realTimestamp = (text: string): boolean => {
  const day = TIMESTAMP.exec(text)?.[1];
  return !!day && realDate(day) && !Number.isNaN(Date.parse(text.replace(" ", "T")));
};

/** Whether CSV `text` reads as `type`. A digit string with a leading zero is
 * text, so a postal code or a padded ID keeps it. */
const reads = (type: ColumnType, text: string): boolean => {
  switch (type) {
    case "integer":
      return INTEGER.test(text);
    case "number":
      return NUMBER.test(text) && Number.isFinite(Number(text));
    case "boolean":
      return /^(?:true|false)$/i.test(text);
    case "date":
      return realDate(text);
    case "timestamp":
      return realTimestamp(text);
    default:
      return true;
  }
};

const typeOfValue = (value: CellValue): ColumnType =>
  typeof value === "boolean"
    ? "boolean"
    : typeof value === "number"
      ? Number.isSafeInteger(value)
        ? "integer"
        : "number"
      : "text";

/** A column's type from every cell it holds: the narrowest type they all
 * read as, and text for a column with no values. */
function inferType(mediaType: string, cells: Iterable<CellValue>): ColumnType {
  let candidates: ColumnType[] = ["boolean", "integer", "number", "date", "timestamp"];
  let any = false;
  for (const cell of cells) {
    if (cell === null) continue;
    any = true;
    candidates =
      mediaType === CSV_MEDIA_TYPE
        ? candidates.filter((type) => reads(type, cell as string))
        : candidates.filter(
            (type) => type === typeOfValue(cell) || (type === "number" && typeof cell === "number"),
          );
    if (!candidates.length) return "text";
  }
  return any ? candidates[0] : "text";
}

/** A stored cell as its column's value. An integer past 2^53 stays its digits. */
export function decodeCell(mediaType: string, type: ColumnType, cell: CellValue): CellValue {
  if (cell === null || mediaType !== CSV_MEDIA_TYPE || typeof cell !== "string") return cell;
  if (type === "integer" || type === "number") {
    const value = Number(cell);
    return type === "integer" && !Number.isSafeInteger(value) ? cell : value;
  }
  return type === "boolean" ? cell.toLowerCase() === "true" : cell;
}

const EXPECTED: Record<ColumnType, string> = {
  text: "text",
  integer: "a whole number",
  number: "a number",
  boolean: "true or false",
  date: "a date as YYYY-MM-DD",
  timestamp: "an ISO 8601 time, such as 2026-01-31T09:00:00Z",
};

/** `value` as the cell a file stores for `column`, or an invalid_rows refusal
 * when the column's type can't hold it. */
export function encodeCell(mediaType: string, column: Column, value: unknown): CellValue {
  if (value === null || (value === "" && mediaType === CSV_MEDIA_TYPE)) return null;
  const { type } = column;
  const fits =
    type === "integer"
      ? Number.isSafeInteger(value) || (typeof value === "string" && /^-?[1-9]\d{15,}$/.test(value))
      : type === "number"
        ? typeof value === "number" && Number.isFinite(value)
        : type === "boolean"
          ? typeof value === "boolean"
          : typeof value === "string" && reads(type, value);
  if (!fits) refuse("invalid_rows", `${column.name} takes ${EXPECTED[type]}, not ${shown(value)}`);
  if (typeof value === "string" && !value.isWellFormed())
    refuse("invalid_rows", `${column.name} holds a lone UTF-16 surrogate`);
  return mediaType === CSV_MEDIA_TYPE ? String(value) : (value as CellValue);
}

/** What a person typed into a cell, as the value a row write sends. Throws
 * with the reason when the column can't hold it. */
export function parseTyped(column: Column, typed: string): CellValue {
  if (column.type === "text") return typed === "" ? null : typed;
  const text = typed.trim();
  if (!text) return null;
  if (!reads(column.type, text))
    refuse("invalid_rows", `${column.name} takes ${EXPECTED[column.type]}`);
  if (column.type === "number" && digits(text) !== digits(String(Number(text))))
    refuse("invalid_rows", `${column.name} can't keep every digit of ${shown(text)}`);
  return decodeCell(CSV_MEDIA_TYPE, column.type, text);
}

/** Refuse a table past the limits, before its cells are built. */
function checkSize(rows: number, columns: number): void {
  if (columns > MAX_TABLE_COLUMNS)
    refuse("invalid_rows", `A keyed source holds up to ${MAX_TABLE_COLUMNS} columns`);
  if (rows > MAX_TABLE_ROWS || rows * columns > MAX_TABLE_CELLS)
    refuse(
      "invalid_rows",
      `A keyed source holds up to ${MAX_TABLE_ROWS.toLocaleString("en-US")} rows and ${MAX_TABLE_CELLS.toLocaleString("en-US")} cells; this one has more`,
    );
}

function csvRecords(text: string): (string | null)[][] {
  const records: (string | null)[][] = [];
  let record: (string | null)[] = [];
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const end = text.length;
  const finish = () => {
    // A blank line holds no row.
    if (record.length > 1 || record[0] !== null) {
      records.push(record);
      checkSize(records.length - 1, records[0].length);
    }
    record = [];
  };
  while (at < end) {
    let value = "";
    if (text.charCodeAt(at) === 34) {
      for (;;) {
        const close = text.indexOf('"', at + 1);
        if (close < 0) refuse("invalid_rows", "This CSV has a quote that never closes");
        value += text.slice(at + 1, close);
        at = close + 1;
        if (text.charCodeAt(at) !== 34) break;
        value += '"';
      }
    }
    const start = at;
    let unit = NaN;
    while (at < end && (unit = text.charCodeAt(at)) !== 44 && unit !== 10 && unit !== 13) at++;
    value += text.slice(start, at);
    record.push(value === "" ? null : value);
    if (at >= end) break;
    at++;
    if (unit === 44) {
      if (at === end) record.push(null);
      continue;
    }
    if (unit === 13 && text.charCodeAt(at) === 10) at++;
    finish();
  }
  if (record.length) finish();
  return records;
}

function jsonRecords(
  text: string,
  columns: readonly Column[] = [],
): { names: string[]; records: CellValue[][] } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    refuse("invalid_rows", "This source isn't valid JSON");
  }
  if (!Array.isArray(value) || !value.every(isMap))
    refuse("invalid_rows", "Keyed JSON is an array of row objects");
  // Known columns come first, so a table with no rows left keeps them.
  const all = new Set(columns.map(({ name }) => name));
  for (const row of value) {
    for (const name of Object.keys(row)) all.add(name);
    checkSize(value.length, all.size);
  }
  const names = [...all];
  return {
    names,
    records: value.map((row) =>
      names.map((name) => {
        const cell = Object.hasOwn(row, name) ? row[name] : null;
        if (cell !== null && typeof cell === "object")
          refuse(
            "invalid_rows",
            `${shown(name)} holds a nested value; a keyed row holds plain values`,
          );
        return cell as CellValue;
      }),
    ),
  };
}

/** The digits a number is written with: 1.50 and 15e-1 are both 15. */
const digits = (text: string) =>
  text
    .replace(/[eE].*$/, "")
    .replace(/[-.]/g, "")
    .replace(/^0+|0+$/g, "");

/**
 * Refuse JSON `text` with a number that reading and writing it again would
 * change, such as 9007199254740993 or 1e400. Checked once, when a source
 * gains its key: every later file is one writeTable wrote.
 */
export function checkExactNumbers(text: string): void {
  type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;
  const check: Reviver = (_, value, context) => {
    if (
      typeof value === "number" &&
      context?.source !== undefined &&
      !(Number.isFinite(value) && digits(context.source) === digits(String(value)))
    )
      refuse(
        "invalid_rows",
        `The number ${shown(context.source)} would lose digits when its row is written; store it as a string`,
      );
    return value;
  };
  try {
    JSON.parse(text, check as (key: string, value: unknown) => unknown);
  } catch (error) {
    // Text that doesn't parse is readTable's to refuse.
    if ((error as { code?: string }).code === "invalid_rows") throw error;
  }
}

/**
 * The table `text` holds, keyed by `key`. Without `columns` their types are
 * read from the cells; a caller that knows them (the source's stored shape, or
 * a Parquet schema) passes them, so one odd value never changes a column's
 * type. Refuses a file with a missing, empty or repeated key, a repeated or
 * empty column name, or a ragged row.
 */
export function readTable(
  text: string,
  mediaType: string,
  key: string,
  columns?: readonly Column[],
): SourceTable {
  let names: string[], records: CellValue[][];
  if (mediaType === CSV_MEDIA_TYPE) {
    const [header, ...rest] = csvRecords(text);
    names = (header ?? []).map((name) => name ?? "");
    records = rest;
  } else if (mediaType === JSON_MEDIA_TYPE) ({ names, records } = jsonRecords(text, columns));
  else refuse("invalid_rows", `A keyed source holds CSV or JSON rows, not ${mediaType}`);
  if (!names.length) refuse("invalid_rows", "A keyed source needs at least one row or a header");
  if (new Set(names).size !== names.length || names.some((n) => !n || n.length > MAX_COLUMN_NAME))
    refuse("invalid_rows", `Column names are unique and 1 to ${MAX_COLUMN_NAME} characters`);
  checkSize(records.length, names.length);
  const keyIndex = names.indexOf(key);
  if (keyIndex < 0)
    refuse("invalid_rows", `No column named ${shown(key)}; this source has ${listed(names)}`);

  const rows = new Map<string, CellValue[]>();
  for (const [index, cells] of records.entries()) {
    if (cells.length !== names.length)
      refuse(
        "invalid_rows",
        `Row ${index + 1} has ${cells.length} cells; the header names ${names.length}`,
      );
    const cell = cells[keyIndex];
    if (cell === null || cell === "") refuse("invalid_rows", `Row ${index + 1} has no ${key}`);
    const id = String(cell);
    if (rows.has(id)) refuse("invalid_rows", `Two rows have the ${key} ${shown(id)}`);
    rows.set(id, cells);
  }
  const known = new Map(columns?.map(({ name, type }) => [name, type]));
  const typeOf = (name: string, index: number): ColumnType => {
    const type =
      known.get(name) ??
      inferType(
        mediaType,
        records.map((cells) => cells[index]),
      );
    if (index !== keyIndex || type === "integer") return type;
    // A key is compared as its text, and 1.50 and 1.5 are one number. JSON
    // keys that are all whole stay integers however long one is.
    const whole = type === "number" && records.every((cells) => Number.isInteger(cells[index]));
    return whole ? "integer" : "text";
  };
  const shape = {
    key,
    columns: names.map((name, index) => ({ name, type: typeOf(name, index) })),
  };
  return { mediaType, shape, rows };
}

const csvCell = (cell: CellValue): string => {
  if (cell === null) return "";
  const text = String(cell);
  return /[",\r\n]/.test(text) || text.charCodeAt(0) === 0xfeff
    ? `"${text.replaceAll('"', '""')}"`
    : text;
};

/** The file `table` is stored as. */
export function writeTable({ mediaType, shape, rows }: SourceTable): string {
  const names = shape.columns.map(({ name }) => name);
  if (mediaType === CSV_MEDIA_TYPE) {
    const lines = [names.map(csvCell).join(",")];
    for (const cells of rows.values()) lines.push(cells.map(csvCell).join(","));
    return `${lines.join("\n")}\n`;
  }
  const lines = Array.from(rows.values(), (cells) =>
    JSON.stringify(Object.fromEntries(names.map((name, index) => [name, cells[index]]))),
  );
  return `[\n${lines.join(",\n")}\n]\n`;
}

/** The row a caller's key names, as the text its cell stores. */
function rowId({ name, type }: Column, given: unknown): string {
  if (wide(given))
    refuse("invalid_rows", `${name} ${shown(given)} is past 2^53, so write it as a string`);
  // " 7" is 7 in an integer column.
  const id = type === "integer" ? String(given ?? "").trim() : String(given ?? "");
  if (!id) refuse("invalid_rows", `Each row names its ${name}`);
  return id;
}

/** Refuse a malformed row operation. Cells are checked against the table. */
export function checkRowOperation(op: unknown): RowOperation {
  if (!isMap(op) || !ROW_OPS.includes(String(op.op)))
    refuse("invalid_rows", `A row write is ${ROW_OPS.join(", ")}`);
  const list = op.op === "delete_rows" ? "keys" : "rows";
  const extra = Object.keys(op).find(
    (field) => !["op", "source_id", list].includes(field) && !(list === "keys" && field === "key"),
  );
  if (extra) refuse("invalid_rows", `${op.op} does not take ${shown(extra)}`);
  const items = op[list];
  if (!Array.isArray(items) || !items.length)
    refuse("invalid_rows", `${op.op} takes ${list}, a non-empty array`);
  const valid = (item: unknown) =>
    list === "rows" ? isMap(item) : typeof item === "string" || typeof item === "number";
  if (!items.every(valid))
    refuse(
      "invalid_rows",
      list === "rows"
        ? "Each row is an object of column name to value, its key column included"
        : "Each key is a string or a number",
    );
  return op as RowOperation;
}

/**
 * `table` after `op`, as a new table; `table` itself is unchanged.
 *
 * - `upsert_rows` sets the cells each row names, and adds a row whose key is
 *   new at the end. Cells it doesn't name keep their value, or are null in a
 *   new row.
 * - `patch_rows` does the same for rows that exist, and refuses with
 *   `row_not_found` when a key doesn't, so an edit never revives a deleted row.
 * - `delete_rows` removes rows; a key with no row counts as `missing`. Its
 *   optional `key` names the key column its keys were read from, and refuses
 *   when the source has another now. A row names that column itself.
 *
 * An operation applies whole or not at all. `rows` is the map the result is
 * written into: a batch that drops everything when one operation refuses
 * passes its own, so the rows are copied once and not once per operation.
 */
export function applyRows(
  table: SourceTable,
  op: RowOperation,
  rows = new Map(table.rows),
): { table: SourceTable; counts: RowCounts } {
  const { shape, mediaType } = table;
  const counts: RowCounts = { inserted: 0, updated: 0, deleted: 0, missing: 0 };
  const places = new Map(shape.columns.map((column, index) => [column.name, index]));
  const keyIndex = places.get(shape.key) as number;
  const keyColumn = shape.columns[keyIndex];
  if (op.op === "delete_rows") {
    if (op.key !== undefined && op.key !== shape.key)
      refuse("invalid_rows", `This source's key is now ${shape.key}, not ${shown(op.key)}`);
    for (const key of op.keys)
      rows.delete(rowId(keyColumn, key)) ? counts.deleted++ : counts.missing++;
    return { table: { ...table, rows }, counts };
  }
  for (const row of op.rows) {
    const given = Object.hasOwn(row, shape.key) ? row[shape.key] : undefined;
    const id = rowId(keyColumn, given);
    const before = rows.get(id);
    if (!before && op.op === "patch_rows")
      refuse("row_not_found", `No row has the ${shape.key} ${shown(id)}`, { key: id });
    const cells: CellValue[] = before ? [...before] : shape.columns.map(() => null);
    if (!before)
      cells[keyIndex] = encodeCell(
        mediaType,
        keyColumn,
        typeof given === "string" ? parseTyped(keyColumn, id) : given,
      );
    let changed = !before;
    for (const [name, value] of Object.entries(row)) {
      const index = places.get(name);
      if (index === undefined)
        refuse(
          "invalid_rows",
          `No column named ${shown(name)}; this source has ${listed([...places.keys()])}`,
        );
      if (index === keyIndex) continue;
      const cell = encodeCell(mediaType, shape.columns[index], value);
      if (cells[index] !== cell) {
        cells[index] = cell;
        changed = true;
      }
    }
    if (!changed) continue;
    rows.set(id, cells);
    if (before) counts.updated++;
    else counts.inserted++;
  }
  checkSize(rows.size, shape.columns.length);
  return { table: { ...table, rows }, counts };
}

const plain = (value: unknown): value is CellValue => value === null || typeof value !== "object";

function checkFilter(name: string, wanted: unknown): void {
  if (Array.isArray(wanted) ? wanted.every(plain) : plain(wanted)) return;
  const bounds = isMap(wanted) ? Object.entries(wanted) : [];
  if (
    !bounds.length ||
    !bounds.every(
      ([bound, at]) =>
        (BOUNDS as readonly string[]).includes(bound) &&
        (typeof at === "number" || typeof at === "string"),
    )
  )
    refuse(
      "invalid_rows",
      `rows.where.${shown(name)} is a value, a list of values, or bounds such as {"gte":10,"lt":20}`,
    );
}

/** The test one column's filter makes of a decoded cell. Numbers compare as
 * numbers, and dates and text in character order. */
function filterOf(
  { name, type }: Column,
  wanted: CellValue | CellValue[] | Range,
): (value: CellValue) => boolean {
  if (Array.isArray(wanted) || plain(wanted)) {
    // "7" finds 7, so a filter never depends on how a caller wrote the value.
    const texts = new Set([wanted].flat().map((one) => (one === null ? null : String(one))));
    return (value) => texts.has(value === null ? null : String(value));
  }
  const numeric = type === "integer" || type === "number";
  const text = (value: unknown) => String(value).trim();
  // A long ID is its digits, and a BigInt compares with a number exactly.
  const comparable = (value: unknown) =>
    !numeric ? String(value) : INTEGER.test(text(value)) ? BigInt(text(value)) : Number(value);
  const bounds = Object.entries(wanted).map(([bound, at]) => {
    if (type === "integer" && wide(at))
      refuse(
        "invalid_rows",
        `rows.where.${name} ${shown(at)} is past 2^53, so write it as a string`,
      );
    if (numeric && !NUMBER.test(text(at)) && !Number.isFinite(at))
      refuse("invalid_rows", `rows.where.${name} compares numbers, not ${shown(at)}`);
    return [bound, comparable(at)] as const;
  });
  return (cell) => {
    if (cell === null || cell === "") return false;
    const value = comparable(cell);
    return bounds.every(([bound, at]) => {
      if (bound === "gt") return value > at;
      if (bound === "gte") return value >= at;
      return bound === "lt" ? value < at : value <= at;
    });
  };
}

/** Refuse a malformed `rows` selector of a source read. */
export function checkRowSelection(value: unknown): RowSelection {
  if (!isMap(value))
    refuse(
      "invalid_rows",
      `rows is an object with where, columns, limit and after: ${ROWS_EXAMPLE}`,
    );
  const extra = Object.keys(value).find(
    (field) => !["where", "columns", "limit", "after"].includes(field),
  );
  if (extra)
    refuse(
      "invalid_rows",
      `rows does not take ${shown(extra)}. source_id goes beside rows, and a column's filter inside where: {"source_id":"…","rows":${ROWS_EXAMPLE}}`,
    );
  const { where, columns, limit, after } = value;
  if (where !== undefined && !isMap(where))
    refuse("invalid_rows", "rows.where is an object of column name to a value or a list of values");
  for (const [name, wanted] of Object.entries(where ?? {})) checkFilter(name, wanted);
  if (
    columns !== undefined &&
    !(Array.isArray(columns) && columns.every((name) => typeof name === "string"))
  )
    refuse("invalid_rows", "rows.columns is an array of column names");
  if (
    limit !== undefined &&
    !(Number.isSafeInteger(limit) && Number(limit) >= 1 && Number(limit) <= MAX_ROW_LIMIT)
  )
    refuse("invalid_rows", `rows.limit is an integer from 1 to ${MAX_ROW_LIMIT}`);
  if (after !== undefined && typeof after !== "string" && typeof after !== "number")
    refuse("invalid_rows", "rows.after is the next_after of an earlier read");
  return value as RowSelection;
}

/**
 * The rows of `table` that match every column of `where` (a value, a list of
 * values any of which matches, or bounds), in file order after the row `after` names:
 * up to `limit`, with the key and the chosen `columns`. `matched` counts every
 * match, and `next_after` continues a read that stopped at the limit.
 */
export function selectRows(table: SourceTable, selection: RowSelection): SelectedRows {
  const { shape, mediaType } = table;
  const place = (name: string): number => {
    const index = shape.columns.findIndex((column) => column.name === name);
    if (index < 0)
      refuse(
        "invalid_rows",
        `No column named ${shown(name)}; this source has ${listed(shape.columns.map((c) => c.name))}`,
      );
    return index;
  };
  const tests = Object.entries(selection.where ?? {}).map(([name, wanted]) => {
    const index = place(name);
    return { index, passes: filterOf(shape.columns[index], wanted) };
  });
  const wanted = new Set([shape.key, ...(selection.columns ?? [])].map(place));
  const picked = selection.columns
    ? [...wanted].sort((a, b) => a - b)
    : shape.columns.map((_, index) => index);
  const after = selection.after === undefined ? undefined : String(selection.after);
  if (after !== undefined && !table.rows.has(after))
    refuse("row_not_found", "rows.after names a row that was deleted; read from the start", {
      key: after,
    });
  const limit = selection.limit ?? DEFAULT_ROW_LIMIT;
  const value = (cells: readonly CellValue[], index: number) =>
    decodeCell(mediaType, shape.columns[index].type, cells[index]);

  const rows: RowObject[] = [];
  let matched = 0,
    started = after === undefined,
    last: string | undefined,
    more = false;
  for (const [key, cells] of table.rows) {
    if (tests.every((test) => test.passes(value(cells, test.index)))) {
      matched++;
      if (started && rows.length < limit) {
        rows.push(
          Object.fromEntries(
            picked.map((index) => [shape.columns[index].name, value(cells, index)]),
          ),
        );
        last = key;
      } else if (started) more = true;
    }
    if (key === after) started = true;
  }
  return { rows, matched, ...(more && last !== undefined && { next_after: last }) };
}
