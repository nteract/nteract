// Bounded, stateless Parquet row reads. Authorization and source resolution
// happen at the asset edge; this reader accepts only the resulting immutable key.
import { DataType, Type, tableFromIPC, type Vector } from "apache-arrow";
import { readParquetTail, FooterUnreadable, type AssetR2Bucket } from "./dataset-summary.ts";
import { readBoundedBytes, BodyTooLargeError } from "./http-safety.ts";
import { siftTrapped, markSiftTrapped } from "./sift-health.ts";

type Sift = typeof import("#sift-wasm");
const MAX_ROWS = 100;
const MAX_PREFIX_ROWS = 1000;
const MAX_COLUMNS = 32;
const MAX_INPUT = 4 * 1024 * 1024;
const MAX_DECODED = 8 * 1024 * 1024;
const MAX_ALLOCATION = 32 * 1024 * 1024;
const MAX_CELL = 2048;
const VERSION = 1;
const encoder = new TextEncoder();
const utf8Bytes = (text: string) => encoder.encode(text).length;
const jsonBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));
export class PreviewUnavailable extends Error {}
type Cursor = { v: number; asset: string; group: number; row: number };
type Cell = string | number | boolean | null | { omitted: string };
export type DatasetPreview = {
  format: "parquet";
  encoding: string;
  columns: { name: string; type: string }[];
  rows: Cell[][];
  row_group: number;
  row_offset: number;
  next_cursor: string | null;
  continuation_unavailable?: string;
};

function position(cursor: string | undefined, asset: string): Cursor {
  if (!cursor) return { v: VERSION, asset, group: 0, row: 0 };
  if (cursor.length > 256) throw new PreviewUnavailable("Invalid Parquet cursor");
  let c: Cursor;
  try {
    c = JSON.parse(cursor);
  } catch {
    throw new PreviewUnavailable("Invalid Parquet cursor");
  }
  if (
    c?.v !== VERSION ||
    c.asset !== asset ||
    !Number.isSafeInteger(c.group) ||
    c.group < 0 ||
    !Number.isSafeInteger(c.row) ||
    c.row < 0 ||
    c.row >= MAX_PREFIX_ROWS
  )
    throw new PreviewUnavailable(
      "Parquet cursor belongs to another asset/reader or exceeds the preview prefix",
    );
  return c;
}

// Each invocation is synchronous: another request cannot run with this call's
// temporary allocation cap. A trap poisons all consumers of the shared module.
function useSift<T>(sift: Sift, work: () => T): T {
  if (siftTrapped(sift)) throw new PreviewUnavailable("Sift trapped earlier in this isolate");
  try {
    return work();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      markSiftTrapped(sift);
      throw new PreviewUnavailable("Sift trapped while reading this preview");
    }
    throw error;
  }
}
function bounded<T>(sift: Sift, work: () => T): T {
  useSift(sift, () => sift.set_allocation_cap(sift.allocated_bytes() + MAX_ALLOCATION));
  try {
    return useSift(sift, work);
  } finally {
    if (!siftTrapped(sift)) useSift(sift, () => sift.set_allocation_cap(0));
  }
}
function columnType(type: DataType): string {
  if (DataType.isDecimal(type))
    return `Decimal${type.bitWidth}(precision=${type.precision}, scale=${type.scale}; value=coefficient*10^(-scale))`;
  if (DataType.isDictionary(type))
    return `Dictionary<${type.indices}, ${columnType(type.dictionary)}>`;
  return type.toString();
}

/** Decimal coefficient and temporal epoch counts are strings, with their
 * scale/unit in the Arrow type. Never pass timestamps through Arrow's Date API. */
export function exactCell(vector: Vector, row: number): Cell {
  if (!Number.isInteger(row) || row < 0 || row >= vector.length)
    throw new PreviewUnavailable("Arrow row is out of range");
  if (!vector.isValid(row)) return null;
  let local = row;
  const data = vector.data.find((chunk) => {
    if (local < chunk.length) return true;
    local -= chunk.length;
    return false;
  });
  if (!data) throw new PreviewUnavailable("Arrow row is out of range");
  const type = vector.type;
  if (DataType.isDictionary(type)) {
    const index = Number(data.values[local]);
    if (!data.dictionary) throw new PreviewUnavailable("Arrow dictionary missing");
    return exactCell(data.dictionary, index);
  }
  if (
    DataType.isTimestamp(type) ||
    DataType.isDate(type) ||
    DataType.isTime(type) ||
    DataType.isDuration(type)
  )
    return String(data.values[local]);
  if (DataType.isDecimal(type)) {
    const words = data.values.subarray(local * data.stride, (local + 1) * data.stride);
    if (!words.length || words.length !== data.stride)
      throw new PreviewUnavailable("Invalid Arrow decimal storage");
    let value = 0n;
    for (let i = words.length - 1; i >= 0; i--)
      value = (value << 32n) | BigInt(Number(words[i]) >>> 0);
    if (Number(words[words.length - 1]) >>> 31) value -= 1n << BigInt(words.length * 32);
    return value.toString();
  }
  if (
    ![
      Type.Null,
      Type.Bool,
      Type.Int,
      Type.Float,
      Type.Utf8,
      Type.LargeUtf8,
      Type.Binary,
      Type.LargeBinary,
      Type.FixedSizeBinary,
    ].includes(type.typeId)
  )
    return { omitted: "unsupported_nested_or_interval_type" };
  const value: unknown = vector.get(row);
  if (value instanceof Uint8Array) {
    if (value.length > MAX_CELL / 2) return { omitted: "cell_byte_limit" };
    return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number")
    return Number.isFinite(value) ? (Object.is(value, -0) ? "-0" : value) : String(value);
  if (typeof value === "boolean" || value === null) return value;
  if (typeof value === "string")
    return utf8Bytes(value) <= MAX_CELL ? value : { omitted: "cell_byte_limit" };
  return { omitted: "unsupported_type" };
}

export async function readDatasetPreview({
  bucket,
  key,
  assetId,
  maxBytes = 32 * 1024,
  cursor,
  signal,
  sift: load = () => import("#sift-wasm"),
}: {
  bucket: AssetR2Bucket;
  key: string;
  assetId: string;
  maxBytes?: number;
  cursor?: string;
  signal?: AbortSignal;
  sift?: () => Promise<Sift>;
}): Promise<DatasetPreview> {
  signal?.throwIfAborted();
  const at = position(cursor, assetId);
  const sift = await load();
  if (siftTrapped(sift)) throw new PreviewUnavailable("Sift trapped earlier in this isolate");
  let read;
  try {
    read = await readParquetTail(
      bucket,
      key,
      (trailer) => bounded(sift, () => sift.parquet_footer_length(trailer)),
      signal,
    );
  } catch (error) {
    if (
      error instanceof FooterUnreadable ||
      error instanceof BodyTooLargeError ||
      typeof error === "string" ||
      error instanceof WebAssembly.RuntimeError
    )
      throw new PreviewUnavailable(String(error));
    throw error;
  }
  signal?.throwIfAborted();
  if (!read) throw new PreviewUnavailable("Parquet asset is missing");
  let file: number | undefined;
  let store: number | undefined;
  try {
    file = bounded(sift, () =>
      sift.parquet_open(
        read.tail,
        read.size,
        Math.min(MAX_PREFIX_ROWS, at.row + MAX_ROWS),
        MAX_COLUMNS,
        MAX_DECODED,
        true,
      ),
    );
    const f = file;
    const info = bounded(sift, () => sift.parquet_file_info(f)) as {
      num_row_groups: number;
      row_group_rows: number[];
      column_names: string[];
    };
    // Empty row groups require no data reads and cannot create a stuck cursor.
    while (at.group < info.num_row_groups && info.row_group_rows[at.group] === 0) at.group++;
    if (at.group >= info.num_row_groups)
      throw new PreviewUnavailable("Parquet preview has no rows");
    if (at.row >= info.row_group_rows[at.group])
      throw new PreviewUnavailable("Parquet cursor row is out of range");
    const chunks = bounded(sift, () => sift.parquet_row_group_ranges(f, at.group));
    // One bounded R2 window covers all chunks, including overlaps and touching
    // chunks. Widely scattered layouts fall back to direct download.
    let start = Infinity,
      end = 0;
    for (let i = 0; i < chunks.length; i += 2)
      if (chunks[i + 1] > 0) {
        start = Math.min(start, chunks[i]);
        end = Math.max(end, chunks[i] + chunks[i + 1]);
      }
    const ranges = start < end ? new Float64Array([start, end - start]) : new Float64Array();
    const total = ranges.length ? ranges[1] : 0;
    if (total > MAX_INPUT)
      throw new PreviewUnavailable("Parquet row group exceeds the fetched byte window budget");
    const data = new Uint8Array(total);
    let written = 0;
    for (let i = 0; i < ranges.length; i += 2) {
      signal?.throwIfAborted();
      const object = await bucket.get(key, { range: { offset: ranges[i], length: ranges[i + 1] } });
      if (!object) throw new PreviewUnavailable("Parquet asset is missing");
      const chunk = await readBoundedBytes(object.body, ranges[i + 1], { signal });
      if (chunk.length !== ranges[i + 1])
        throw new PreviewUnavailable("Unexpected Parquet range length");
      data.set(chunk, written);
      written += chunk.length;
    }
    signal?.throwIfAborted();
    let decodedRows = 0;
    const ipc = bounded(sift, () => {
      store = sift.parquet_create_store(f);
      const rows = sift.parquet_append_row_group(f, store, at.group, ranges, data);
      decodedRows = rows;
      if (rows <= at.row)
        throw new PreviewUnavailable("Parquet prefix exceeds the decoded memory budget");
      return sift.get_viewport(store, at.row, rows);
    });
    if (ipc.length > MAX_DECODED)
      throw new PreviewUnavailable("Parquet IPC exceeds the preview budget");
    let table;
    try {
      table = tableFromIPC(ipc);
    } catch {
      throw new PreviewUnavailable("Arrow representation is unsupported by this preview reader");
    }
    const result: DatasetPreview = {
      format: "parquet",
      encoding:
        "Arrow types; int64/uint64 as decimal strings; decimal as unscaled coefficient string; temporal as epoch/unit-count string; binary as hex; non-finite floats as strings; null as null",
      columns: table.schema.fields.map((field) => ({
        name: field.name,
        type: columnType(field.type),
      })),
      rows: [],
      row_group: at.group,
      row_offset: at.row,
      next_cursor: null,
    };
    const next = (count: number): string | null => {
      let row = at.row + count,
        group = at.group;
      if (row >= info.row_group_rows[group]) {
        group++;
        row = 0;
      }
      while (group < info.num_row_groups && info.row_group_rows[group] === 0) group++;
      return group < info.num_row_groups
        ? JSON.stringify({ v: VERSION, asset: assetId, group, row })
        : null;
    };
    const vectors = table.schema.fields.map((_, col) => table.getChildAt(col)!);
    // Exact UTF-8 JSON length of `result` with `rows: []` and `next_cursor: null`
    // (4 bytes). Each row adds its serialized JSON length (+1 byte for the comma
    // after the first row), and a non-null cursor replaces the 4-byte `null`.
    const emptyBytes = jsonBytes(result);
    const budget = maxBytes - 128;
    let rowsBytes = 0;
    for (let row = 0; row < table.numRows; row++) {
      const cells = vectors.map((vector) => exactCell(vector, row));
      const rowBytes = jsonBytes(cells);
      const sepBytes = result.rows.length > 0 ? 1 : 0;
      const candidateCursor = next(result.rows.length + 1);
      const cursorDelta = candidateCursor === null ? 0 : jsonBytes(candidateCursor) - 4;
      if (emptyBytes + rowsBytes + sepBytes + rowBytes + cursorDelta > budget) break;
      result.rows.push(cells);
      rowsBytes += sepBytes + rowBytes;
      result.next_cursor = candidateCursor;
    }
    if (!result.rows.length)
      throw new PreviewUnavailable("Parquet preview budget cannot hold one row and its schema");
    if (
      at.row + result.rows.length >= MAX_PREFIX_ROWS &&
      result.next_cursor &&
      JSON.parse(result.next_cursor).group === at.group
    ) {
      result.next_cursor = null;
      result.continuation_unavailable =
        "row_group_prefix_limit; download the original for further rows";
    }
    if (
      result.next_cursor &&
      at.row + result.rows.length === decodedRows &&
      decodedRows < Math.min(MAX_PREFIX_ROWS, at.row + MAX_ROWS, info.row_group_rows[at.group])
    ) {
      result.next_cursor = null;
      result.continuation_unavailable =
        "decoded_memory_limit; download the original for further rows";
    }
    return result;
  } catch (error) {
    if (error instanceof PreviewUnavailable) throw error;
    if (
      typeof error === "string" ||
      error instanceof WebAssembly.RuntimeError ||
      error instanceof BodyTooLargeError
    )
      throw new PreviewUnavailable(String(error));
    throw error;
  } finally {
    if (!siftTrapped(sift)) {
      if (store !== undefined) useSift(sift, () => sift.free(store!));
      if (file !== undefined) useSift(sift, () => sift.parquet_close(file!));
    }
  }
}
