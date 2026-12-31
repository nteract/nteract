// Computes derived sources (model/derived-source.ts) from one Parquet input:
// Sift decodes the input and writes each result, and the steps between run
// here over whole columns. Synchronous, so the allocation cap it sets on the
// shared Sift instance covers this work alone.
//
// Rows move by index and keep their exact Arrow types: a kept row, a group
// key, a minimum and a maximum are the input's own cells. Only counts, sums,
// means, medians and time steps are new values.
import {
  Bool,
  DataType,
  DateDay,
  Float64,
  Int32,
  Int64,
  Table,
  TimeUnit,
  TimestampMillisecond,
  Utf8,
  makeData,
  makeVector,
  tableFromIPC,
  tableToIPC,
  type Vector,
} from "apache-arrow";
import {
  MAX_DERIVED_ROWS,
  type DeriveDefinition,
  type DeriveFilter,
  type DeriveProblem,
  type DeriveProblemCode,
  type DeriveStep,
  type FilterValue,
} from "../model/derived-source.ts";
import { DATASET_MAX_BYTES } from "../shared/dataset-assets.ts";
import { markSiftTrapped, siftTrapped } from "./sift-health.ts";

type Sift = Pick<
  typeof import("#sift-wasm"),
  | "allocated_bytes"
  | "set_allocation_cap"
  | "load_parquet_bounded"
  | "num_rows"
  | "get_viewport"
  | "get_viewport_by_indices"
  | "write_parquet_ipc"
  | "free"
>;

// The Page host shares 128 MB with everything else in its isolate, and WASM
// memory never shrinks. A 16 MiB decode with eight results peaked at 31 MiB
// of WASM.
const MAX_DECODED = 16 * 1024 * 1024;
const MAX_ALLOCATION = 48 * 1024 * 1024;
const MAX_COLUMNS = 256;
/** The most cells a grouped result holds. */
export const MAX_GROUPED_CELLS = 1_000_000;

export type DerivedResult = { bytes: Uint8Array } | { problem: DeriveProblem };

/** Stops one definition with the problem its source then reports. */
class Stop extends Error {
  declare code: DeriveProblemCode;
  constructor(code: DeriveProblemCode, message: string) {
    super(message);
    this.code = code;
  }
}
const stop = (code: DeriveProblemCode, message: string): never => {
  throw new Stop(code, message);
};

type Kind = "number" | "int64" | "time" | "string" | "boolean";
type Raw = number | bigint | string | boolean;
type Column = {
  name: string;
  type: DataType;
  kind: Kind;
  values: ArrayLike<Raw>;
  /** 1 where a value is present; undefined when every one is. */
  valid?: Uint8Array;
};

function kindOf(type: DataType): Kind | null {
  if (DataType.isInt(type)) return type.bitWidth === 64 ? "int64" : "number";
  if (DataType.isFloat(type)) return type.precision === 0 ? null : "number";
  if (DataType.isDate(type) || DataType.isTimestamp(type)) return "time";
  if (DataType.isUtf8(type) || DataType.isLargeUtf8(type)) return "string";
  return DataType.isBool(type) ? "boolean" : null;
}

function readColumn(table: Table, name: string): Column {
  const index = table.schema.fields.findIndex((field) => field.name === name);
  const vector = index < 0 ? null : table.getChildAt(index);
  if (!vector) {
    const names = table.schema.fields.slice(0, 20).map((field) => field.name);
    return stop("missing_column", `There is no ${name} column. It has ${names.join(", ")}.`);
  }
  const dictionary = DataType.isDictionary(vector.type);
  const type: DataType = dictionary ? vector.type.dictionary : vector.type;
  const kind = kindOf(type);
  if (!kind || (dictionary && kind !== "string"))
    return stop("type_mismatch", `${name} is ${vector.type}, which a derived source can't read.`);
  const length = vector.length;
  let valid: Uint8Array | undefined;
  if (vector.nullCount > 0) {
    valid = new Uint8Array(length);
    for (let row = 0; row < length; row++) if (vector.isValid(row)) valid[row] = 1;
  }
  let values: ArrayLike<Raw>;
  if (kind === "string" || kind === "boolean") {
    const cells: Raw[] = Array.from({ length });
    for (let row = 0; row < length; row++) cells[row] = vector.get(row) as Raw;
    values = cells;
  } else values = rawValues(vector);
  return { name, type, kind, values, ...(valid && { valid }) };
}

/** A fixed-width column's stored numbers, without Arrow's per-cell reads. */
function rawValues(vector: Vector): ArrayLike<Raw> {
  const chunks = vector.data.map((data) => data.values.subarray(0, data.length));
  if (chunks.length === 1) return chunks[0];
  const Values = (vector.type as DataType).ArrayType as new (length: number) => {
    set(values: ArrayLike<Raw>, at: number): void;
  } & ArrayLike<Raw>;
  const joined = new Values(vector.length);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.length;
  }
  return joined;
}

const present = (column: Column, row: number) => !column.valid || column.valid[row] === 1;
/** Whether a cell takes part in a comparison or an aggregate: not null, and
 * not NaN, which has no order. */
const usable = (column: Column, row: number) =>
  present(column, row) && !Number.isNaN(column.values[row] as number);

/** A date or timestamp cell as epoch milliseconds. */
function millisOf({ type }: Column): (raw: Raw) => number {
  if (DataType.isDate(type))
    return type.unit === 0 ? (raw) => Number(raw) * 86_400_000 : (raw) => Number(raw);
  switch ((type as import("apache-arrow").Timestamp).unit) {
    case TimeUnit.SECOND:
      return (raw) => Number(raw) * 1000;
    case TimeUnit.MILLISECOND:
      return (raw) => Number(raw);
    case TimeUnit.MICROSECOND:
      return (raw) => Number(raw) / 1000;
    default:
      return (raw) => Number((raw as bigint) / 1000n) / 1000;
  }
}

const ISO_TIME =
  /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
/** An ISO date or time as epoch milliseconds; UTC when it names no zone. */
function isoMillis(text: string): number | null {
  const match = ISO_TIME.exec(text);
  if (!match) return null;
  // Date.parse rolls 2026-02-30 into March.
  const day = Date.parse(`${match[1]}T00:00:00Z`);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const ms = text.length === 10 ? day : Date.parse(match[2] ? text : `${text}Z`);
  return Number.isNaN(ms) ? null : ms;
}

const HOLDS: Readonly<Record<Kind, string>> = {
  number: "numbers",
  int64: "numbers",
  time: "dates",
  string: "text",
  boolean: "true or false",
};

/** `value` as `column`'s cells compare to it. */
function comparable(column: Column, value: FilterValue): Raw {
  const { kind, name } = column;
  if (kind === "time") {
    const ms = typeof value === "string" ? isoMillis(value) : null;
    return (
      ms ??
      stop(
        "type_mismatch",
        `${name} holds dates. Compare it to an ISO date or time such as "2026-11-01".`,
      )
    );
  }
  const wanted = kind === "int64" ? "number" : kind;
  if (typeof value !== wanted)
    return stop("type_mismatch", `${name} holds ${HOLDS[kind]}, not ${JSON.stringify(value)}.`);
  return value;
}

/** Whether each row passes `filter`. A null passes only `null`. */
function passes(column: Column, filter: DeriveFilter): (row: number) => boolean {
  if (filter.op === "null") return (row) => !present(column, row);
  if (filter.op === "not_null") return (row) => present(column, row);
  const { values } = column;
  const cell =
    column.kind === "time"
      ? (
          (millis) =>
          (row: number): Raw =>
            millis(values[row])
        )(millisOf(column))
      : (row: number): Raw => values[row];
  const same = (a: Raw, b: Raw) => !(a < b) && !(a > b);
  if (filter.op === "in") {
    const wanted = (filter.values ?? []).map((value) => comparable(column, value));
    return (row) => usable(column, row) && wanted.some((value) => same(cell(row), value));
  }
  const value = comparable(column, filter.value as FilterValue);
  const test: (a: Raw) => boolean = {
    eq: (a: Raw) => same(a, value),
    ne: (a: Raw) => !same(a, value),
    lt: (a: Raw) => a < value,
    lte: (a: Raw) => !(a > value),
    gt: (a: Raw) => a > value,
    gte: (a: Raw) => !(a < value),
  }[filter.op];
  return (row) => usable(column, row) && test(cell(row));
}

function keptRows(table: Table, filters: readonly DeriveFilter[] = []): Uint32Array {
  const tests = filters.map((filter) => passes(readColumn(table, filter.column), filter));
  const rows = new Uint32Array(table.numRows);
  let kept = 0;
  for (let row = 0; row < rows.length; row++)
    if (tests.every((test) => test(row))) rows[kept++] = row;
  return rows.subarray(0, kept);
}

/** `rows` sorted and cut to one end. Nulls and NaN sort last either way, and
 * equal rows keep their order. */
function arranged(
  table: Table,
  rows: Uint32Array,
  { sort, first, last }: DeriveDefinition,
): Uint32Array {
  let out = rows;
  if (sort) {
    const by = sort.map(({ column, order }) => ({
      column: readColumn(table, column),
      sign: order === "desc" ? -1 : 1,
    }));
    out = rows.slice().sort((a, b) => {
      for (const { column, sign } of by) {
        const hasA = usable(column, a);
        const hasB = usable(column, b);
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (!hasA) continue;
        const x = column.values[a];
        const y = column.values[b];
        if (x < y) return -sign;
        if (x > y) return sign;
      }
      return a - b;
    });
  }
  if (first !== undefined) return out.slice(0, first);
  return last !== undefined ? out.slice(-last) : out;
}

const DAY = 86_400_000;
/** The furthest a Date reaches from 1970, in milliseconds. */
const MAX_TIME = 8.64e15;
type Steps = { of: (ms: number) => number; start: (step: number) => number };
/** UTC steps as consecutive integers. A week starts on Monday. */
const STEPS: Readonly<Record<DeriveStep, Steps>> = {
  hour: { of: (ms) => Math.floor(ms / 3_600_000), start: (step) => step * 3_600_000 },
  day: { of: (ms) => Math.floor(ms / DAY), start: (step) => step * DAY },
  week: {
    of: (ms) => Math.floor((ms + 3 * DAY) / (7 * DAY)),
    start: (step) => step * 7 * DAY - 3 * DAY,
  },
  month: {
    of: (ms) => {
      const date = new Date(ms);
      return date.getUTCFullYear() * 12 + date.getUTCMonth();
    },
    // Date.UTC reads the years 0 to 99 as 1900 to 1999.
    start: (step) => new Date(0).setUTCFullYear(Math.floor(step / 12), ((step % 12) + 12) % 12, 1),
  },
};

function bitmap(valid: Uint8Array): { nullBitmap: Uint8Array; nullCount: number } {
  const nullBitmap = new Uint8Array((valid.length + 7) >> 3);
  let nullCount = 0;
  for (let i = 0; i < valid.length; i++)
    if (valid[i]) nullBitmap[i >> 3] |= 1 << (i & 7);
    else nullCount++;
  return { nullBitmap, nullCount };
}

function fixed(type: DataType, data: ArrayLike<Raw>, valid?: Uint8Array): Vector {
  return makeVector(
    makeData({ type, length: data.length, data, ...(valid && bitmap(valid)) } as never),
  );
}

// Text and booleans are laid out here, as Arrow buffers. Arrow's own builders
// (`vectorFromArray` among them) compile a function from a string, which a
// Worker refuses.
function strings(rows: ArrayLike<number>, column: Column): Vector {
  const { values } = column;
  const length = rows.length;
  const encoder = new TextEncoder();
  const cells: (Uint8Array | null)[] = [];
  const valid = new Uint8Array(length);
  const valueOffsets = new Int32Array(length + 1);
  for (let at = 0; at < length; at++) {
    const row = rows[at];
    const cell = row < 0 || !present(column, row) ? null : encoder.encode(String(values[row]));
    cells.push(cell);
    valid[at] = cell ? 1 : 0;
    valueOffsets[at + 1] = valueOffsets[at] + (cell?.length ?? 0);
  }
  const data = new Uint8Array(valueOffsets[length]);
  for (let at = 0; at < length; at++) {
    const cell = cells[at];
    if (cell) data.set(cell, valueOffsets[at]);
  }
  return makeVector(makeData({ type: new Utf8(), length, valueOffsets, data, ...bitmap(valid) }));
}

function booleans(rows: ArrayLike<number>, column: Column): Vector {
  const { values } = column;
  const length = rows.length;
  const valid = new Uint8Array(length);
  const set = new Uint8Array(length);
  for (let at = 0; at < length; at++) {
    const row = rows[at];
    if (row < 0 || !present(column, row)) continue;
    valid[at] = 1;
    if (values[row]) set[at] = 1;
  }
  const data = bitmap(set).nullBitmap;
  return makeVector(makeData({ type: new Bool(), length, data, ...bitmap(valid) }));
}

/** `column`'s cells at `rows`, in its own type; -1 gives a null. */
function take(column: Column, rows: ArrayLike<number>): Vector {
  const { kind, type, values } = column;
  const length = rows.length;
  if (kind === "string") return strings(rows, column);
  if (kind === "boolean") return booleans(rows, column);
  const Values = (values as unknown as { constructor: new (length: number) => Raw[] }).constructor;
  const data = new Values(length);
  const valid = new Uint8Array(length);
  for (let at = 0; at < length; at++) {
    const row = rows[at];
    if (row < 0 || !present(column, row)) continue;
    data[at] = values[row];
    valid[at] = 1;
  }
  return fixed(type, data, valid);
}

/**
 * One row per group. With `every`, one row per step from the first step any
 * kept row falls in to the last, in each group: a step with no rows is null in
 * every aggregate, counts included, so a day nobody measured is a gap and
 * never a zero. Rows are in step order, then in the order groups first
 * appear. A row with no date falls in no step and is left out.
 *
 * `every.last` drops the rows before its steps first, so a group with none in
 * them has no rows in the result. With neither `every` nor `group_by` there is
 * always one row: over no kept rows its counts are 0 and the rest is null.
 */
function grouped(table: Table, rows: Uint32Array, definition: DeriveDefinition): Table {
  const { every, group_by = [], aggregate = [] } = definition;
  const keys = group_by.map((name) => readColumn(table, name));
  let kept = rows;
  let steps: Float64Array | undefined;
  let low = 0;
  let span = 1;
  if (every) {
    const dates = readColumn(table, every.column);
    if (dates.kind !== "time")
      stop("type_mismatch", `${every.column} holds ${HOLDS[dates.kind]}, not dates.`);
    const millis = millisOf(dates);
    const { of } = STEPS[every.step];
    kept = rows.filter((row) => present(dates, row));
    steps = Float64Array.from(kept, (row) => {
      const ms = millis(dates.values[row]);
      if (!(Math.abs(ms) <= MAX_TIME))
        stop("type_mismatch", `${every.column} holds a date outside the calendar.`);
      return of(ms);
    });
    if (kept.length) {
      const all = steps;
      const high = all.reduce((a, b) => Math.max(a, b));
      const first = all.reduce((a, b) => Math.min(a, b));
      low = every.last === undefined ? first : Math.max(first, high - every.last + 1);
      if (low > first) {
        kept = kept.filter((_, at) => all[at] >= low);
        steps = all.filter((step) => step >= low);
      }
      span = high - low + 1;
    }
  }
  const seen = new Map<string, number>();
  const firstRows: number[] = [];
  const groupOf = new Uint32Array(kept.length);
  for (let at = 0; at < kept.length; at++) {
    const row = kept[at];
    let key = "";
    for (const column of keys) {
      const text = present(column, row) ? String(column.values[row]) : null;
      key += text === null ? "-" : `${text.length}:${text}`;
    }
    let group = seen.get(key);
    if (group === undefined) {
      seen.set(key, (group = firstRows.length));
      firstRows.push(row);
    }
    groupOf[at] = group;
  }
  const whole = !every && !keys.length;
  const groups = whole ? 1 : firstRows.length;
  const length = groups * span;
  const width = keys.length + aggregate.length + (every ? 1 : 0);
  if (length > MAX_DERIVED_ROWS || length * width > MAX_GROUPED_CELLS)
    stop(
      "result_too_large",
      `The result has ${length} rows of ${width} columns, over ${MAX_DERIVED_ROWS} rows or ${MAX_GROUPED_CELLS} cells.`,
    );
  const cells = groupOf.map((group, at) => (steps ? (steps[at] - low) * groups : 0) + group);

  const columns: Record<string, Vector> = Object.create(null);
  if (every) {
    const { start } = STEPS[every.step];
    const at = (cell: number) => start(low + Math.floor(cell / groups));
    columns[every.column] =
      every.step === "hour"
        ? fixed(
            new TimestampMillisecond("UTC"),
            BigInt64Array.from({ length }, (_, cell) => BigInt(at(cell))),
          )
        : fixed(
            new DateDay(),
            Int32Array.from({ length }, (_, cell) => at(cell) / DAY),
          );
  }
  const keyRows = Uint32Array.from({ length }, (_, cell) => firstRows[cell % groups]);
  for (const column of keys) columns[column.name] = take(column, keyRows);
  const loaded = new Map<string, Column>();
  for (const { fn, column: name, as } of aggregate) {
    let column: Column | undefined;
    if (name !== undefined) {
      column = loaded.get(name) ?? readColumn(table, name);
      loaded.set(name, column);
    }
    columns[as] = aggregated(fn, column, kept, cells, length, whole);
  }
  return new Table(columns);
}

/** `column`'s `fn` in each cell. A cell with no rows is null, except that
 * `whole` counts it as 0. */
function aggregated(
  fn: string,
  column: Column | undefined,
  rows: Uint32Array,
  cells: Uint32Array,
  length: number,
  whole: boolean,
): Vector {
  const counts = new Int32Array(length);
  if (!column || fn === "count") {
    const valid = new Uint8Array(length).fill(whole ? 1 : 0);
    for (let at = 0; at < rows.length; at++) {
      valid[cells[at]] = 1;
      if (!column || present(column, rows[at])) counts[cells[at]]++;
    }
    return fixed(new Int32(), counts, valid);
  }
  const { kind, name, type, values } = column;
  if (fn === "min" || fn === "max") {
    const best = new Int32Array(length).fill(-1);
    for (let at = 0; at < rows.length; at++) {
      const row = rows[at];
      if (!usable(column, row)) continue;
      const held = best[cells[at]];
      if (held < 0 || (fn === "min" ? values[row] < values[held] : values[row] > values[held]))
        best[cells[at]] = row;
    }
    return take(column, best);
  }
  if (kind === "string" || kind === "time")
    stop("type_mismatch", `${name} holds ${HOLDS[kind]}, so it has no ${fn}.`);
  for (let at = 0; at < rows.length; at++) if (usable(column, rows[at])) counts[cells[at]]++;
  const valid = Uint8Array.from(counts, (count) => (count ? 1 : 0));

  if (fn === "sum" && kind === "int64") {
    const sums: bigint[] = Array.from({ length }, () => 0n);
    for (let at = 0; at < rows.length; at++)
      if (usable(column, rows[at])) sums[cells[at]] += values[rows[at]] as bigint;
    if (sums.some((sum) => BigInt.asIntN(64, sum) !== sum))
      stop("result_too_large", `A sum of ${name} doesn't fit in a 64-bit integer.`);
    return fixed(new Int64(), BigInt64Array.from(sums), valid);
  }
  if (fn === "median") {
    const starts = new Uint32Array(length + 1);
    for (let cell = 0; cell < length; cell++) starts[cell + 1] = starts[cell] + counts[cell];
    const next = starts.slice();
    const all = new Float64Array(starts[length]);
    for (let at = 0; at < rows.length; at++)
      if (usable(column, rows[at])) all[next[cells[at]]++] = Number(values[rows[at]]);
    const medians = Float64Array.from({ length }, (_, cell) => {
      if (!counts[cell]) return 0;
      const own = all.subarray(starts[cell], starts[cell + 1]).sort();
      const middle = own.length >> 1;
      return own.length % 2 ? own[middle] : (own[middle - 1] + own[middle]) / 2;
    });
    return fixed(new Float64(), medians, valid);
  }
  const sums = new Float64Array(length);
  for (let at = 0; at < rows.length; at++)
    if (usable(column, rows[at])) sums[cells[at]] += Number(values[rows[at]]);
  if (fn === "mean")
    return fixed(
      new Float64(),
      sums.map((sum, cell) => (counts[cell] ? sum / counts[cell] : 0)),
      valid,
    );
  // A 32-bit integer or a boolean can't sum past a safe integer in
  // MAX_DERIVED_ROWS rows.
  return DataType.isFloat(type)
    ? fixed(new Float64(), sums, valid)
    : fixed(
        new Int64(),
        BigInt64Array.from(sums, (sum) => BigInt(sum)),
        valid,
      );
}

/** A grouped table's rows at `rows`. */
function takeRows(table: Table, rows: Uint32Array): Table {
  const columns: Record<string, Vector> = Object.create(null);
  for (const { name } of table.schema.fields) columns[name] = take(readColumn(table, name), rows);
  return new Table(columns);
}

/**
 * Each of `definitions` over the Parquet file `input`, in order: the result
 * as Parquet bytes, or the problem that stopped it. One definition's problem
 * leaves the others' results alone. The same input and definition give the
 * same bytes.
 */
export function deriveTables(
  sift: Sift,
  input: Uint8Array,
  definitions: readonly DeriveDefinition[],
): DerivedResult[] {
  const failed = (code: DeriveProblemCode, message: string): DerivedResult[] =>
    definitions.map(() => ({ problem: { code, message } }));
  const unavailable = () =>
    failed("unreadable_input", "The Page host couldn't read this input. Set it again to retry.");
  if (siftTrapped(sift)) return unavailable();
  let handle: number | undefined;
  try {
    sift.set_allocation_cap(sift.allocated_bytes() + MAX_ALLOCATION);
    let table: Table;
    try {
      handle = sift.load_parquet_bounded(input, MAX_DERIVED_ROWS, MAX_COLUMNS, MAX_DECODED);
      table = tableFromIPC(sift.get_viewport(handle, 0, sift.num_rows(handle)));
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) throw error;
      const why = String(error instanceof Error ? error.message : error).slice(0, 200);
      return /limit|exceed|too (many|large)/i.test(why)
        ? failed("input_too_large", `The input is too large to compute from: ${why}`)
        : failed("unreadable_input", `The input can't be read as Parquet: ${why}`);
    }
    const store = handle;
    return definitions.map((definition) => {
      try {
        return { bytes: deriveOne(sift, store, table, definition) };
      } catch (error) {
        if (error instanceof Stop)
          return { problem: { code: error.code, message: error.message.slice(0, 500) } };
        throw error;
      }
    });
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    markSiftTrapped(sift);
    return unavailable();
  } finally {
    if (!siftTrapped(sift)) {
      if (handle !== undefined) sift.free(handle);
      sift.set_allocation_cap(0);
    }
  }
}

function deriveOne(
  sift: Sift,
  store: number,
  table: Table,
  definition: DeriveDefinition,
): Uint8Array {
  const kept = keptRows(table, definition.where);
  let ipc: Uint8Array;
  if (definition.aggregate) {
    const groups = grouped(table, kept, definition);
    const every = Uint32Array.from({ length: groups.numRows }, (_, row) => row);
    const rows = arranged(groups, every, definition);
    ipc = tableToIPC(rows === every ? groups : takeRows(groups, rows));
  } else {
    const select = definition.select;
    for (const name of select ?? [])
      if (!table.schema.fields.some((field) => field.name === name)) readColumn(table, name);
    const rows = arranged(table, kept, definition);
    // Sift takes at least one row; no rows is the input's columns alone.
    const picked = rows.length
      ? tableFromIPC(sift.get_viewport_by_indices(store, rows))
      : new Table(table.schema);
    ipc = tableToIPC(select ? picked.select(select) : picked);
  }
  const bytes = sift.write_parquet_ipc(ipc);
  if (bytes.length > DATASET_MAX_BYTES)
    stop(
      "result_too_large",
      `The result is ${bytes.length} bytes of Parquet, over ${DATASET_MAX_BYTES}.`,
    );
  return bytes;
}
