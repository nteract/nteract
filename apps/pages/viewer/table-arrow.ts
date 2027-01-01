/**
 * A ColumnSet as an Arrow IPC stream, which is what Sift loads. In the chunk of
 * the renderer that needs it, with apache-arrow. The buffers are laid out here:
 * apache-arrow's own builders compile code, which the Page's content policy refuses.
 */
import {
  Bool,
  DateDay,
  Float64,
  Table,
  TimestampMillisecond,
  Utf8,
  makeData,
  makeVector,
  tableToIPC,
} from "apache-arrow";
import type { Vector } from "apache-arrow";
import type { ColumnSet, ColumnSetColumn } from "@nteract/output-frame";

const DAY_MS = 86_400_000;

/** One bit for each entry, lowest first, as Arrow packs them. */
function packed(length: number, on: (row: number) => boolean): Uint8Array {
  const bits = new Uint8Array(Math.ceil(length / 8));
  for (let row = 0; row < length; row++) if (on(row)) bits[row >> 3] |= 1 << (row & 7);
  return bits;
}

function utf8(values: readonly unknown[]) {
  const encoder = new TextEncoder();
  const parts = values.map((value) => encoder.encode(value === null ? "" : String(value)));
  const valueOffsets = new Int32Array(parts.length + 1);
  parts.forEach((part, row) => (valueOffsets[row + 1] = valueOffsets[row] + part.length));
  const data = new Uint8Array(valueOffsets[parts.length]);
  parts.forEach((part, row) => data.set(part, valueOffsets[row]));
  return { valueOffsets, data };
}

function vector({ type, values, nulls }: ColumnSetColumn): Vector {
  const { length } = values;
  const shape = {
    length,
    nullCount: nulls ? nulls.reduce((count, present) => count + (present ? 0 : 1), 0) : 0,
    nullBitmap: nulls && packed(length, (row) => nulls[row] === 1),
  };
  if (type === "number")
    return makeVector(makeData({ ...shape, type: new Float64(), data: values as Float64Array }));
  if (type === "boolean")
    return makeVector(
      makeData({ ...shape, type: new Bool(), data: packed(length, (row) => values[row] === true) }),
    );
  if (type !== "date")
    return makeVector(
      makeData({ ...shape, type: new Utf8(), ...utf8(values as readonly unknown[]) }),
    );
  const times = values as Float64Array;
  // A column of dates with no times reads as dates.
  return times.every((at) => at % DAY_MS === 0)
    ? makeVector(
        makeData({
          ...shape,
          type: new DateDay(),
          data: Int32Array.from(times, (at) => at / DAY_MS),
        }),
      )
    : makeVector(
        makeData({
          ...shape,
          type: new TimestampMillisecond(),
          data: BigInt64Array.from(times, (at) => BigInt(Math.trunc(at))),
        }),
      );
}

/** `set` without the columns named in `leave`. */
export function columnsToIpc(set: ColumnSet, leave: readonly string[] = []): Uint8Array {
  const columns = set.columns.filter(({ name }) => !leave.includes(name));
  return tableToIPC(
    new Table(Object.fromEntries(columns.map((column) => [column.name, vector(column)]))),
    "stream",
  );
}
