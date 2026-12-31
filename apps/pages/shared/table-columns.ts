/**
 * A live table as named columns of one type each, for readers that take columns:
 * the Parquet and Arrow the Worker writes (worker/table-columnar.ts), and what an
 * open tab hands a chart or a view (viewer/table-source.ts). Both start with a
 * `row_id` column.
 */
import type { ColumnSet, ColumnSetColumn } from "@nteract/output-frame";
import type { CellValue, TableSnapshot } from "./tables.ts";

/** The first column, which holds each row's id. */
export const ROW_ID = "row_id";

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
/** Whether a date cell holds a date with no time. */
export const bareDate = (value: CellValue) => BARE_DATE.test(String(value));
/** A date cell as UTC milliseconds. A time with no zone is read as UTC. */
export const utcMs = (value: CellValue): number => {
  const text = String(value);
  return Date.parse(bareDate(text) || ZONED.test(text) ? text : `${text}Z`);
};

/** The table as the ColumnSet a frame takes, rows in the table's order. */
export function snapshotColumns({ columns, rows }: TableSnapshot): ColumnSet {
  const names = columnNames(columns);
  const numRows = rows.length;
  const out: ColumnSetColumn[] = [
    { name: ROW_ID, type: "string", values: rows.map(({ id }) => id) },
  ];
  for (const [at, { id, type }] of columns.entries()) {
    // The frame takes no column by this name (output-frame column-set.ts).
    if (names[at] === "__proto__") continue;
    let nulls: Uint8Array | undefined;
    const missing = (row: number) => {
      nulls ??= new Uint8Array(numRows).fill(1);
      nulls[row] = 0;
    };
    const cells = <T>(values: { [row: number]: T }, read: (cell: CellValue) => T, none?: T) => {
      for (let row = 0; row < numRows; row++) {
        const cell = rows[row].cells[id];
        if (cell !== undefined) values[row] = read(cell);
        else {
          missing(row);
          if (none !== undefined) values[row] = none;
        }
      }
      return values;
    };
    const numeric = type === "number" || type === "date";
    const values = numeric
      ? cells(new Float64Array(numRows), type === "date" ? utcMs : Number)
      : cells(Array(numRows).fill(null), type === "checkbox" ? Boolean : String);
    out.push({
      name: names[at],
      type: numeric ? type : type === "checkbox" ? "boolean" : "string",
      values: values as ColumnSetColumn["values"],
      ...(nulls && { nulls }),
    });
  }
  return { numRows, columns: out };
}
