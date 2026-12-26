/**
 * A stored Parquet dataset as CSV rows, for a source that becomes keyed
 * (source-rows.ts). Sift's WASM decodes the whole file to Arrow, which is
 * bounded by the 5 MiB asset cap and the limits below. Column types come from
 * the Parquet schema, so a column of digits stored as text stays text.
 *
 * CSV has no nested or binary cells: a list or struct is written as its JSON
 * text, and a binary or duration column refuses, as an infinity does. An empty
 * string and a NaN become null. A time of day is written as 09:30:00.
 */
import { DataType, tableFromIPC, type Vector } from "apache-arrow";
import { exactCell } from "./dataset-preview.ts";
import { markSiftTrapped, siftTrapped } from "./sift-health.ts";
import {
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  writeTable,
  type CellValue,
  type Column,
  type ColumnType,
} from "../model/source-rows.ts";
import { CSV_MEDIA_TYPE } from "../shared/dataset-assets.ts";

const MAX_DECODED = 32 * 1024 * 1024;
/** Digits of a timestamp's count that are below one second, by Arrow unit. */
const FRACTION_DIGITS = [0, 3, 6, 9];

function refuse(message: string): never {
  throw Object.assign(Error(message), { status: 400, code: "invalid_rows" });
}

const valueType = (type: DataType): DataType =>
  DataType.isDictionary(type) ? valueType(type.dictionary) : type;

function columnType(type: DataType): ColumnType {
  if (DataType.isBool(type)) return "boolean";
  if (DataType.isInt(type)) return "integer";
  if (DataType.isFloat(type) || DataType.isDecimal(type)) return "number";
  if (DataType.isDate(type)) return "date";
  return DataType.isTimestamp(type) ? "timestamp" : "text";
}

/** An epoch count as ISO 8601, with the fraction its unit holds. */
function isoTime(count: bigint, digits: number, zone: string): string {
  const scale = 10n ** BigInt(digits);
  const fraction = ((count % scale) + scale) % scale;
  const seconds = Number((count - fraction) / scale);
  const text = new Date(seconds * 1000).toISOString().slice(0, 19);
  return `${text}${fraction ? `.${String(fraction).padStart(digits, "0")}` : ""}${zone}`;
}

function decimal(coefficient: string, scale: number): string {
  const digits = coefficient.replace("-", "").padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const text = scale > 0 ? `${whole}.${digits.slice(-scale)}` : digits;
  return coefficient.startsWith("-") ? `-${text}` : text;
}

const UNNESTED = [
  DataType.isDate,
  DataType.isTime,
  DataType.isTimestamp,
  DataType.isDuration,
  DataType.isInterval,
  DataType.isDecimal,
  DataType.isBinary,
  DataType.isLargeBinary,
  DataType.isFixedSizeBinary,
];
/** Whether a list or struct holds, at any depth, values JSON can't write. */
const nests = (type: DataType): boolean =>
  (type.children ?? []).some(({ type: child }) => {
    const inner = valueType(child);
    return UNNESTED.some((is) => is(inner)) || nests(inner);
  });

/** One Arrow column's cells as CSV text. */
function csvCells(name: string, vector: Vector): CellValue[] {
  const type = valueType(vector.type);
  if (DataType.isBinary(type) || DataType.isLargeBinary(type) || DataType.isFixedSizeBinary(type))
    refuse(`The column ${name} holds binary data, which a keyed source can't store as rows`);
  if (DataType.isDuration(type) || DataType.isInterval(type))
    refuse(`The column ${name} holds durations, which a keyed source can't store as rows`);
  if (nests(type))
    refuse(
      `The column ${name} nests dates, times, decimals or binary data, which a keyed source can't store`,
    );
  const infinite = (): never =>
    refuse(`The column ${name} holds an infinity, which a keyed source can't store`);
  const count = (row: number) => String(exactCell(vector, row));
  const text = (row: number): CellValue => {
    if (DataType.isDate(type)) {
      const value = Number(count(row));
      // Unit 0 counts days, and 1 milliseconds.
      return new Date(type.unit === 0 ? value * 86_400_000 : value).toISOString().slice(0, 10);
    }
    if (DataType.isTimestamp(type))
      return isoTime(BigInt(count(row)), FRACTION_DIGITS[type.unit], type.timezone ? "Z" : "");
    if (DataType.isTime(type))
      return isoTime(BigInt(count(row)), FRACTION_DIGITS[type.unit], "").slice(11);
    if (DataType.isDecimal(type)) return decimal(count(row), type.scale);
    const value: unknown = vector.get(row);
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "number") {
      if (Math.abs(value) === Infinity) infinite();
      return Number.isNaN(value) ? null : String(value);
    }
    if (typeof value === "object")
      return JSON.stringify(value, (_, item: unknown) =>
        typeof item === "bigint"
          ? item.toString()
          : item === Infinity || item === -Infinity
            ? infinite()
            : item,
      );
    return String(value);
  };
  return Array.from({ length: vector.length }, (_, row) =>
    vector.isValid(row) ? text(row) : null,
  );
}

/** Parquet `bytes` as a CSV file's text and the columns its schema names. */
export async function parquetRows(bytes: Uint8Array): Promise<{ text: string; columns: Column[] }> {
  const sift = await import("#sift-wasm");
  if (siftTrapped(sift)) throw Error("Sift trapped earlier in this isolate");
  let ipc: Uint8Array;
  try {
    ipc = sift.parquet_to_ipc_bounded(bytes, MAX_TABLE_ROWS, MAX_TABLE_COLUMNS, MAX_DECODED);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) markSiftTrapped(sift);
    refuse(`This Parquet file can't be read as rows: ${String(error).slice(0, 200)}`);
  }
  const table = tableFromIPC(ipc);
  const columns = table.schema.fields.map((field) => ({
    name: field.name,
    type: columnType(valueType(field.type)),
  }));
  const cells = columns.map(({ name }, index) => csvCells(name, table.getChildAt(index) as Vector));
  const rows = new Map<string, CellValue[]>();
  for (let row = 0; row < table.numRows; row++)
    rows.set(
      String(row),
      cells.map((column) => column[row]),
    );
  const text = writeTable({ mediaType: CSV_MEDIA_TYPE, shape: { key: "", columns }, rows });
  return { text, columns };
}
