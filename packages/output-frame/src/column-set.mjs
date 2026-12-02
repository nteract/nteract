// @ts-check
// A ColumnSet is a table as it crosses the frame boundary: plain data a
// structured clone carries, with no class instances. Both sides check it
// with checkColumnSet; the frame reads it through table.mjs.
//
// { numRows, columns: [{ name, type, values, nulls? }] }
//
// `type` is one of COLUMN_TYPES:
// - "number": a Float64Array. 64-bit integers that are all safe integers
//   (within ±(2^53 − 1)), other integers, floats, decimals (as floats) and
//   times of day (ms since midnight).
// - "bigint": a BigInt64Array, or a BigUint64Array for unsigned values; a
//   64-bit integer column with any value that is not a safe integer, exact.
// - "date": a Float64Array of milliseconds since the epoch. Dates and
//   timestamps of every unit.
// - "string": an array of strings.
// - "boolean": an array of booleans.
// - "other": an array of structured-clone values: lists, structs, maps and
//   binary, as a chart reads them.
// `nulls` is absent when the column has no nulls; otherwise a Uint8Array
// validity mask, 1 where a value is present. Where it is 0, an array holds
// null and a typed array holds a value nobody reads.

export const COLUMN_TYPES = Object.freeze([
  "number",
  "bigint",
  "date",
  "string",
  "boolean",
  "other",
]);
export const MAX_COLUMNS = 256;
export const MAX_COLUMN_NAME = 256;

/** @typedef {import("./index.js").ColumnSet} ColumnSet */
/** @typedef {import("./index.js").ColumnSetColumn} Column */
/** @param {string} why */
const invalid = (why) => Error(`Invalid column set: ${why}.`);
/** @param {unknown} value
 * @returns {value is Record<string, unknown>} */
const record = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} type
 * @param {unknown} values
 * @returns {values is Column["values"]} */
function columnValues(type, values) {
  if (type === "number" || type === "date") return values instanceof Float64Array;
  if (type === "bigint") return values instanceof BigInt64Array || values instanceof BigUint64Array;
  return Array.isArray(values);
}

/** Throws for anything that is not a ColumnSet: wrong lengths, an unknown
 * type, values of the wrong kind, or names that are not unique strings of
 * 1 to MAX_COLUMN_NAME characters.
 * @param {unknown} set
 * @returns {asserts set is ColumnSet} */
function validateColumnSet(set) {
  if (!record(set)) throw invalid("not an object");
  const { numRows, columns } = set;
  if (typeof numRows !== "number" || !Number.isSafeInteger(numRows) || numRows < 0)
    throw invalid("numRows");
  if (!Array.isArray(columns) || columns.length > MAX_COLUMNS)
    throw invalid(`at most ${MAX_COLUMNS} columns`);
  const names = new Set();
  for (const column of columns) {
    if (!record(column)) throw invalid("a column is not an object");
    const { name, type, values, nulls } = column;
    if (
      typeof name !== "string" ||
      !name.length ||
      name.length > MAX_COLUMN_NAME ||
      name === "__proto__" ||
      names.has(name)
    )
      throw invalid("column names are unique strings");
    names.add(name);
    if (typeof type !== "string" || !COLUMN_TYPES.includes(type))
      throw invalid(`unknown type for ${name}`);
    if (!columnValues(type, values) || values.length !== numRows)
      throw invalid(`values of ${name} do not match its type and numRows`);
    if (
      nulls !== undefined &&
      (!(nulls instanceof Uint8Array) || nulls.length !== numRows || nulls.some((bit) => bit > 1))
    )
      throw invalid(`nulls of ${name}`);
    if (Array.isArray(values)) {
      for (let row = 0; row < numRows; row++) {
        const present = !nulls || nulls[row] === 1;
        if (
          present
            ? (type === "string" || type === "boolean") && typeof values[row] !== type
            : values[row] !== null
        )
          throw invalid(`values of ${name} do not match its type`);
      }
    }
  }
}

/** @param {unknown} set */
export function checkColumnSet(set) {
  validateColumnSet(set);
  return set;
}

/** A dedicated copy of a checked ColumnSet and the buffers to transfer
 * with it: every typed array of the copy. Arrays are copied by the
 * structured clone that carries the copy.
 * @param {ColumnSet} set
 * @returns {[ColumnSet, ArrayBuffer[]]} */
export function copyColumnSet(set) {
  /** @type {ArrayBuffer[]} */
  const transfer = [];
  /** @template {{ buffer: ArrayBuffer }} T
   * @param {T} copy */
  const transferring = (copy) => {
    transfer.push(copy.buffer);
    return copy;
  };
  const columns = set.columns.map(({ name, type, values, nulls }) => ({
    name,
    type,
    values: Array.isArray(values) ? values : transferring(values.slice()),
    ...(nulls && { nulls: transferring(nulls.slice()) }),
  }));
  return [{ numRows: set.numRows, columns }, transfer];
}
