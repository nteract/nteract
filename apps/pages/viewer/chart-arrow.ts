// A chart's view of a decoded Arrow table: Arrow's shape, with each value
// converted on read to a plain form Vega reads (`decimalNumber`, `chartReader`,
// and `chartTable`). Arrow only: no DOM, no WASM.
//
// Values, by Arrow type:
// - Decimal: numbers, scaled by the field's scale (12.34, not 1234; a
//   negative scale multiplies).
// - 64-bit integers: numbers. A value past Number.MAX_SAFE_INTEGER becomes
//   the nearest double, as any chart axis would show it.
// - Time of day: milliseconds since midnight, whatever the stored unit.
// - Date and timestamp: epoch milliseconds, which Vega takes as temporal
//   values. Arrow reads every unit (second to nanosecond) to milliseconds,
//   keeping a fraction below one. A timestamp with a time zone is stored as
//   the UTC instant; one without reads as that wall time in UTC.
// - Dictionary: its values, converted by the dictionary's value type.
// - List, struct and map: plain arrays and objects, each value converted by
//   its own type, so a 64-bit integer or a decimal inside reads as a number.
// - Interval and duration: null. A chart has no scale for them.
// - Anything else: as Arrow reads it.
// A column or struct field named `__proto__` is dropped: as a key it would
// set an object's prototype instead of a field.
import { DataType, TimeUnit } from "apache-arrow";

export type ChartColumn = { length: number; get(row: number): unknown };
export type ChartTable = Readonly<{
  schema: Readonly<{ fields: import("apache-arrow").Field[] }>;
  numRows: number;
  numCols: number;
  getChildAt: (index: number) => ChartColumn | null;
}>;
export type ChartValueReader = (value: unknown) => unknown;

/**
 * Milliseconds per stored unit of a time-of-day column.
 */
const MS_PER: Record<number, number> = {
  [TimeUnit.SECOND]: 1000,
  [TimeUnit.MILLISECOND]: 1,
  [TimeUnit.MICROSECOND]: 1 / 1000,
  [TimeUnit.NANOSECOND]: 1 / 1_000_000,
};

const DROPPED = "__proto__";

/**
 * A decimal's unscaled value `big` at `scale`, as a number. The whole and
 * fractional parts convert apart, so a wide decimal keeps its cents.
 */
export function decimalNumber(big: bigint, scale: number): number {
  if (scale <= 0) return Number(big) * 10 ** -scale;
  const unit = 10n ** BigInt(scale);
  return Number(big / unit) + Number(big % unit) / Number(unit);
}

/**
 * A decimal's stored words (32-bit, low first, two's complement) as the
 * signed BigInt they hold.
 */
const unscaled = (words: ArrayLike<number>): bigint => {
  let big = 0n;
  for (let index = words.length - 1; index >= 0; index--) big = (big << 32n) | BigInt(words[index]);
  return BigInt.asIntN(words.length * 32, big);
};

const TWO_32 = 2 ** 32;
const SAFE_HIGH = 2 ** 21;

/**
 * A decimal's value at `scale`. When its unscaled value is a safe integer
 * (every high word is the low two's sign) and 10 ** scale is exact, one
 * double division gives the nearest number; anything wider goes through
 * BigInt.
 */
const decimalValue = (words: ArrayLike<number>, scale: number): number => {
  const high = words[1] | 0;
  const sign = high < 0 ? 0xffffffff : 0;
  let small = Math.abs(scale) <= 22 && high > -SAFE_HIGH && high < SAFE_HIGH;
  for (let index = 2; small && index < words.length; index++) small = words[index] === sign;
  if (!small) return decimalNumber(unscaled(words), scale);
  const whole = high * TWO_32 + words[0];
  return scale <= 0 ? whole * 10 ** -scale : whole / 10 ** scale;
};

/**
 * Any BigInt in `value`, nested or not, as a number.
 */
const plain = (value: unknown): unknown => {
  if (typeof value === "bigint") return Number(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plain);

  const out: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value)) if (key !== DROPPED) out[key] = plain(item);
  return out;
};

const same: ChartValueReader = (value) => value;

const nullable =
  <T>(read: (value: T) => unknown): ChartValueReader =>
  (value) =>
    value === null || value === undefined ? null : read(value as T);

/**
 * How to read one value of `type` as a chart reads it.
 */
export function chartReader(type: import("apache-arrow").DataType): ChartValueReader {
  if (DataType.isDictionary(type)) return chartReader(type.dictionary);
  if (DataType.isDecimal(type))
    return nullable((value: ArrayLike<number>) => decimalValue(value, type.scale));
  if (DataType.isInt(type) && type.bitWidth === 64) return nullable(Number);
  if (DataType.isTime(type))
    return nullable((value: number | bigint) => Number(value) * MS_PER[type.unit]);
  if (DataType.isDate(type) || DataType.isTimestamp(type)) return nullable(Number);
  if (DataType.isInterval(type) || DataType.isDuration(type)) return () => null;
  if (DataType.isList(type) || DataType.isFixedSizeList(type)) {
    const item = chartReader(type.children[0].type);
    return nullable((list: { length: number; get(index: number): unknown }) =>
      Array.from({ length: list.length }, (_, index) => item(list.get(index))),
    );
  }
  if (DataType.isStruct(type)) {
    // Fields are read by position through the row's iterator. Arrow's
    // StructRow resolves a name as its own member first, so `row.toJSON` is
    // a method even when a field has that name.

    const fields: [string, ChartValueReader][] = type.children.map((field) => [
      field.name,
      chartReader(field.type),
    ]);
    return nullable((row: Iterable<[string, unknown]>) => {
      const out: Record<string, unknown> = Object.create(null);
      let index = 0;
      for (const [, value] of row) {
        const [name, read] = fields[index++];
        if (name !== DROPPED) out[name] = read(value);
      }
      return out;
    });
  }
  if (DataType.isMap(type)) {
    // A key is named by its stored value's own text (a BigInt's full
    // digits), so two keys a chart number can't tell apart stay apart. Only
    // values convert.
    const item = chartReader(type.children[0].type.children[1].type);
    return nullable((map: Iterable<[unknown, unknown]>) => {
      const out: Record<string, unknown> = Object.create(null);
      for (const [key, value] of map) {
        const name = String(key);
        if (name !== DROPPED) out[name] = item(value);
      }
      return out;
    });
  }
  if (DataType.isUnion(type)) return nullable(plain);
  return same;
}

/**
 * `table` as a chart table: Arrow's shape (`schema.fields`, `numRows`,
 * `getChildAt(index).get(row)`) with each value read as a chart reads it
 * (see above), converted when the renderer reads it.
 */
export function chartTable(table: import("apache-arrow").Table): ChartTable {
  const columns = table.schema.fields
    .map((field, index) => ({ field, vector: table.getChildAt(index) }))
    .filter(({ field }) => field.name !== DROPPED)
    .map(({ field, vector }) => {
      const read = chartReader(field.type);

      const column: ChartColumn | null =
        read === same
          ? vector
          : {
              length: vector?.length ?? 0,

              get: (row: number) => read(vector?.get(row) ?? null),
            };
      return { field, column };
    });
  return Object.freeze({
    schema: Object.freeze({ fields: columns.map(({ field }) => field) }),
    numRows: table.numRows,
    numCols: columns.length,
    getChildAt: (index) => columns[index]?.column ?? null,
  });
}
