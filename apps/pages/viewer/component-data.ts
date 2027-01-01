// What a trusted component draws, computed from its source's columns
// (parquet-columns.ts ColumnSet). Pure: no DOM, no fetching. A component names
// columns and one equality filter; it never holds an expression.
import type { ComponentAttrs, PageComponent } from "../model/component-catalog.ts";

export type ColumnSet = import("@nteract/output-frame").ColumnSet;
type Column = import("@nteract/output-frame").ColumnSetColumn;
export type SparklineShape = Readonly<{
  kind: "sparkline";
  type: "line" | "bar";
  /** One value per drawn step; null leaves a gap. */
  points: readonly (number | null)[];
  label: string;
}>;
export type StatShape = Readonly<{ kind: "stat"; text: string; label: string }>;
export type TextShape = Readonly<{ kind: "text"; text: string; label: string }>;
export type MentionShape = Readonly<{
  kind: "mention";
  mentionKind: "user" | "agent";
  text: string;
  label: string;
  imageUrl: string | null;
  self: boolean;
  resolved: boolean;
}>;
export type ComponentShape = SparklineShape | StatShape | TextShape | MentionShape;

/** Keep a bound label in the surrounding sentence, even for multiline input. */
export function inlineText(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() || undefined : undefined;
}

/** A component that can't be drawn from this data. `message` is for readers. */
export class ComponentDataError extends Error {}

/** The most steps a sparkline draws; a longer series is reduced to them. */
export const MAX_STEPS = 96;

const present = (column: Column, row: number) => !column.nulls || column.nulls[row] === 1;

function columnNamed(set: ColumnSet, name: string): Column {
  const column = set.columns.find((candidate) => candidate.name === name);
  if (!column) throw new ComponentDataError(`This source has no ${name} column.`);
  return column;
}

/** A cell as a number: booleans count as 1 and 0, so a mean is a rate. */
function numeric(column: Column, row: number): number | null {
  if (!present(column, row)) return null;
  const value: unknown = column.values[row];
  const number =
    typeof value === "number"
      ? value
      : typeof value === "bigint" || typeof value === "boolean"
        ? Number(value)
        : NaN;
  return Number.isFinite(number) ? number : null;
}

/** Row numbers the component reads: filtered by `where`, ordered by `by`. */
export function componentRows(set: ColumnSet, { where, by }: ComponentAttrs): number[] {
  let rows = Array.from({ length: set.numRows }, (_, row) => row);
  if (where) {
    const at = where.indexOf("=");
    const column = columnNamed(set, where.slice(0, at));
    const wanted = where.slice(at + 1);
    if (column.type === "date" || column.type === "other")
      throw new ComponentDataError(
        `where can't match ${column.name}. Use a text, number or true/false column.`,
      );
    rows = rows.filter((row) => present(column, row) && String(column.values[row]) === wanted);
  }
  if (by) {
    const column = columnNamed(set, by);
    if (column.type === "other") throw new ComponentDataError(`by can't order ${column.name}.`);
    const values = column.values as ArrayLike<number | string>;
    // NaN has no place in an order.
    rows = rows.filter((row) => present(column, row) && !Number.isNaN(values[row]));
    rows.sort((a, b) => (values[a] < values[b] ? -1 : values[a] > values[b] ? 1 : a - b));
  }
  return rows;
}

function numericColumn(set: ColumnSet, name: string): Column {
  const column = columnNamed(set, name);
  if (column.type === "string" || column.type === "other" || column.type === "date")
    throw new ComponentDataError(`${name} isn't a number column.`);
  return column;
}

/**
 * `values` as at most `steps` steps. A line keeps each bucket's lowest and
 * highest value, in order; a bar is its bucket's value farthest from zero.
 * Neither averages, so a spike or a negative never disappears.
 */
export function reduceSteps(
  values: readonly (number | null)[],
  type: "line" | "bar",
  steps = MAX_STEPS,
): (number | null)[] {
  if (values.length <= steps) return [...values];
  const buckets = type === "bar" ? steps : steps / 2;
  const out: (number | null)[] = [];
  for (let bucket = 0; bucket < buckets; bucket++) {
    const slice = values.slice(
      Math.floor((bucket * values.length) / buckets),
      Math.floor(((bucket + 1) * values.length) / buckets),
    );
    const numbers = slice.filter((value): value is number => value !== null);
    if (type === "bar") {
      out.push(
        numbers.length ? numbers.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a)) : null,
      );
      continue;
    }
    if (!numbers.length) {
      out.push(null, null);
      continue;
    }
    const low = Math.min(...numbers);
    const high = Math.max(...numbers);
    out.push(...(slice.indexOf(low) <= slice.indexOf(high) ? [low, high] : [high, low]));
  }
  return out;
}

// Below 1, two decimals would make 0.014 and 0.013 read the same.
const small = (value: number) => value !== 0 && Math.abs(value) < 1;
const compact = (value: number) =>
  value.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
// A number past the safe integers has lost its last digits, so it is written
// rounded instead of in digits that look exact.
const plain = (value: number) =>
  Math.abs(value) > Number.MAX_SAFE_INTEGER
    ? compact(value)
    : value.toLocaleString(
        "en-US",
        small(value) ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 },
      );

/** A figure as text. `percent` reads a fraction: 0.71 is 71%. */
export function formatStat(value: number, format = "number"): string {
  if (format === "percent")
    return value.toLocaleString("en-US", { style: "percent", maximumFractionDigits: 1 });
  if (format === "compact") return compact(value);
  if (format === "usd")
    return value.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
      ...(small(value) && { maximumFractionDigits: 3 }),
    });
  return plain(value);
}

function aggregate(values: readonly number[], agg: string): number {
  switch (agg) {
    case "first":
      return values[0];
    case "sum":
      return values.reduce((a, b) => a + b, 0);
    case "mean":
      return values.reduce((a, b) => a + b, 0) / values.length;
    case "min":
      return values.reduce((a, b) => Math.min(a, b));
    case "max":
      return values.reduce((a, b) => Math.max(a, b));
    case "median": {
      const sorted = [...values].sort((a, b) => a - b);
      const middle = sorted.length >> 1;
      return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    }
    default:
      return values[values.length - 1];
  }
}

/**
 * What `component` draws from `set`. Throws ComponentDataError, with a message
 * for readers, when a column is missing or there is nothing to draw.
 */
export function componentShape({ name, attrs }: PageComponent, set: ColumnSet): ComponentShape {
  const rows = componentRows(set, attrs);
  const { column: columnName, where } = attrs;
  const subject = where ? `${columnName} where ${where}` : columnName;
  if (name === "Text") {
    const column = columnNamed(set, columnName);
    if (column.type !== "string") throw new ComponentDataError(`${columnName} isn't text.`);
    if (attrs.agg !== "first") rows.reverse();
    for (const row of rows) {
      if (!present(column, row)) continue;
      const text = inlineText(column.values[row]);
      if (text) return { kind: "text", text, label: text };
    }
    throw new ComponentDataError(`No ${subject} text.`);
  }
  if (name === "Stat" && attrs.agg === "count") {
    const column = columnNamed(set, columnName);
    const count = rows.filter((row) => present(column, row)).length;
    const text = formatStat(count, attrs.format);
    return { kind: "stat", text, label: `${text}, count of ${subject}` };
  }
  const column = numericColumn(set, columnName);
  const values = rows.map((row) => numeric(column, row));
  const numbers = values.filter((value): value is number => value !== null);
  if (!numbers.length) throw new ComponentDataError(`No ${subject} values.`);
  if (name === "Stat") {
    const agg = attrs.agg ?? "last";
    const text = formatStat(aggregate(numbers, agg), attrs.format);
    return { kind: "stat", text, label: `${text}, ${agg} ${subject}` };
  }
  const type = attrs.type === "bar" ? "bar" : "line";
  const range = `${plain(aggregate(numbers, "min"))} to ${plain(aggregate(numbers, "max"))}`;
  return {
    kind: "sparkline",
    type,
    points: reduceSteps(values, type),
    label: `${subject}: ${numbers.length} values, ${range}, latest ${plain(aggregate(numbers, "last"))}`,
  };
}
