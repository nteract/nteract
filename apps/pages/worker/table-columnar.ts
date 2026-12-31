/**
 * A whole live table as a Parquet file or an Arrow IPC stream, for readers that
 * take columns: Sift, pandas, Polars, DuckDB. Sift's WASM writes both. The
 * gateway encodes, so a large download doesn't hold up the table's edits.
 */
import type { CellValue, TableColumn } from "../shared/tables.ts";
import { TABLE_LIMITS } from "../shared/tables.ts";
import { HttpError } from "./auth.ts";
import { markSiftTrapped, siftTrapped } from "./sift-health.ts";

export type WholeTable = {
  seq: number;
  title: string;
  columns: TableColumn[];
  rows: [id: string, cells: Record<string, CellValue>][];
};
export const COLUMNAR_FORMATS = Object.freeze({
  parquet: "application/vnd.apache.parquet",
  arrow: "application/vnd.apache.arrow.stream",
});
export type ColumnarFormat = keyof typeof COLUMNAR_FORMATS;
type Sift = typeof import("#sift-wasm");

/** The first column, which holds each row's id. */
const ROW_ID = "row_id";
/** What Sift may allocate for one table, above what it holds already. */
const MAX_ALLOCATION = 48 * 1024 * 1024;
const MAX_DECODED = 32 * 1024 * 1024;

const unavailable = (message: string) => new HttpError(503, message, "table_unavailable");

/** Columns by the name a person gave them. A name that is taken gets a number,
 * since a data frame needs each one once. */
export function columnNames(columns: readonly { name: string }[]): string[] {
  const taken = new Set([ROW_ID, ...columns.map(({ name }) => name)]);
  const used = new Set([ROW_ID]);
  return columns.map(({ name }) => {
    let unique = name;
    for (let n = 2; used.has(unique) || (unique !== name && taken.has(unique)); n++)
      unique = `${name}_${n}`;
    used.add(unique);
    return unique;
  });
}

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ZONED = /(?:z|[+-]\d{2}:?\d{2})$/i;
/** A date cell as UTC milliseconds. A time with no zone is read as UTC. */
const utcMs = (value: string) =>
  Date.parse(BARE_DATE.test(value) || ZONED.test(value) ? value : `${value}Z`);

/** The SQLite type Sift's writer reads as the column's Arrow type, and how a cell
 * is handed to it. The writer stores a value it can't read as null, so each cell
 * is given in the form its type takes. A date column holds dates, or timestamps
 * when any of its cells has a time. */
function encoding(type: TableColumn["type"], values: () => Iterable<CellValue | undefined>) {
  if (type === "number") return { sql: "REAL" };
  if (type === "checkbox") return { sql: "BOOLEAN" };
  if (type !== "date") return { sql: "TEXT" };
  for (const value of values())
    if (value !== undefined && !BARE_DATE.test(String(value)))
      return { sql: "TIMESTAMP_MS", cell: (cell: CellValue) => utcMs(String(cell)) };
  return { sql: "DATE" };
}

export async function encodeTable(
  table: WholeTable,
  format: ColumnarFormat,
  load: () => Promise<Sift> = () => import("#sift-wasm"),
): Promise<Uint8Array> {
  const names = columnNames(table.columns);
  const shape = table.columns.map(({ id, type }, at) => ({
    id,
    name: names[at],
    ...encoding(type, function* () {
      for (const [, cells] of table.rows) yield cells[id];
    }),
  }));
  const schema = [
    { name: ROW_ID, type: "TEXT" },
    ...shape.map(({ name, sql }) => ({ name, type: sql })),
  ];
  const rows = table.rows.map(([rowId, cells]) =>
    Object.fromEntries([
      [ROW_ID, rowId],
      ...shape.map(({ id, name, cell }) => {
        const value = cells[id];
        return [name, value === undefined ? null : cell ? cell(value) : value];
      }),
    ]),
  );
  const sift = await load();
  // Nothing waits from here on, so no other reader runs under this cap.
  if (siftTrapped(sift)) throw unavailable("This table can't be encoded right now. Try again.");
  try {
    sift.set_allocation_cap(sift.allocated_bytes() + MAX_ALLOCATION);
    try {
      const parquet = sift.write_parquet_from_sqlite(schema, rows);
      return format === "parquet"
        ? parquet
        : sift.parquet_to_ipc_bounded(
            parquet,
            TABLE_LIMITS.rows,
            TABLE_LIMITS.columns + 1,
            MAX_DECODED,
          );
    } finally {
      if (!siftTrapped(sift)) sift.set_allocation_cap(0);
    }
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    markSiftTrapped(sift);
    throw unavailable("This table couldn't be encoded. Read it in parts with read_table.");
  }
}
