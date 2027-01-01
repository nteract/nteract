// A derived source: a named source whose content the Page host computes from
// another named source on the same Page. This file owns the definition an
// agent writes (`derive` on set_source) and what a source stores about it.
//
// A definition is data. It names one input source and fixed steps, applied in
// this order:
//
//   where      keep rows that pass every condition
//   group_by, every, aggregate
//              one row per group, or per step of time in each group; one row
//              in all when neither is given
//   select     keep these columns, in this order (without aggregate)
//   sort       order the rows
//   first, last
//              keep that many rows from one end
//
// There is no expression, function call, file name or URL in it, so the most
// a definition can do is read its one input. The result depends on the input's
// bytes and the definition alone: no clock, so "the last 30 days" is written
// as `every: { step: "day", last: 30 }`, counted back from the latest day in
// the data.
//
// The input is an uploaded source, never another derived one. That keeps a
// cycle impossible and bounds the work one source write can cause to
// MAX_DERIVED_PER_SOURCE results.
import { SOURCE_ID_PATTERN, validSourceId } from "../shared/sources.ts";

export const FILTER_OPS = Object.freeze([
  "eq",
  "ne",
  "lt",
  "lte",
  "gt",
  "gte",
  "in",
  "null",
  "not_null",
] as const);
export const DERIVE_STEPS = Object.freeze(["hour", "day", "week", "month"] as const);
export const DERIVE_AGGREGATES = Object.freeze([
  "count",
  "sum",
  "mean",
  "median",
  "min",
  "max",
] as const);

export type FilterOp = (typeof FILTER_OPS)[number];
export type DeriveStep = (typeof DERIVE_STEPS)[number];
export type DeriveAggregate = (typeof DERIVE_AGGREGATES)[number];
export type FilterValue = string | number | boolean;
export type DeriveFilter = {
  column: string;
  op: FilterOp;
  value?: FilterValue;
  values?: FilterValue[];
};
export type DeriveDefinition = {
  from: string;
  where?: DeriveFilter[];
  group_by?: string[];
  /** `last` keeps that many steps, ending at the latest one in the data, in
   * every group. */
  every?: { column: string; step: DeriveStep; last?: number };
  aggregate?: { fn: DeriveAggregate; column?: string; as: string }[];
  select?: string[];
  sort?: { column: string; order: "asc" | "desc" }[];
  first?: number;
  last?: number;
};

/** Why a derived source has no current result. `message` is for people and
 * agents. */
export type DeriveProblem = { code: DeriveProblemCode; message: string };
export const DERIVE_PROBLEMS = Object.freeze([
  "missing_input",
  "unsupported_input",
  "missing_column",
  "type_mismatch",
  "input_too_large",
  "result_too_large",
  "unreadable_input",
] as const);
export type DeriveProblemCode = (typeof DERIVE_PROBLEMS)[number];

/** What a read returns for a derived source: its definition, the input
 * revision the host last computed it from, and the problem when that input
 * gave no result. */
export type SourceDerivation = DeriveDefinition & {
  input_revision: string;
  problem?: DeriveProblem;
};

/** The most derived sources that read one input. Each is computed again in
 * every write that changes the input. */
export const MAX_DERIVED_PER_SOURCE = 8;
/** The longest definition, as JSON. */
export const MAX_DERIVE_BYTES = 4096;
/** The most rows a derived source holds: a table reader's own limit
 * (viewer/sift-dataset.ts DATAFRAME_LIMITS). */
export const MAX_DERIVED_ROWS = 250_000;
const MAX_COLUMN_NAME = 256;
const MAX_ITEMS = Object.freeze({
  where: 8,
  values: 64,
  group_by: 4,
  aggregate: 16,
  select: 64,
  sort: 4,
});
const FIELDS = [
  "from",
  "where",
  "group_by",
  "every",
  "aggregate",
  "select",
  "sort",
  "first",
  "last",
];

/** What a read adds to a definition (SourceDerivation). */
const READ_ONLY = ["input_revision", "problem"];

export class DeriveInvalid extends Error {}

const refuse = (message: string): never => {
  throw new DeriveInvalid(message);
};
const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function fields(value: unknown, where: string, allowed: readonly string[]) {
  if (!isMap(value)) return refuse(`${where} must be an object`);
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra !== undefined && where === "derive" && READ_ONLY.includes(extra))
    refuse(`Leave ${READ_ONLY.join(" and ")} out of derive. Only reads return them.`);
  if (extra !== undefined)
    refuse(`${where} does not take ${extra.slice(0, 64)}. It takes ${allowed.join(", ")}.`);
  return value;
}
function list(value: unknown, where: string, max: number): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > max)
    return refuse(`${where} must be a list of 1 to ${max}`);
  return value;
}
function column(value: unknown, where: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > MAX_COLUMN_NAME ||
    !value.isWellFormed() ||
    value === "__proto__"
  )
    return refuse(`${where} must name a column`);
  return value;
}
function oneOf<T extends string>(value: unknown, where: string, values: readonly T[]): T {
  if (!values.includes(value as T)) return refuse(`${where} must be one of ${values.join(", ")}`);
  return value as T;
}
function filterValue(value: unknown, where: string): FilterValue {
  if (typeof value === "string" && !value.isWellFormed())
    refuse(`${where} must be well-formed Unicode`);
  if (typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))
    return value as FilterValue;
  return refuse(`${where} must be a string, a number or a boolean`);
}
function rowCount(value: unknown, where: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_DERIVED_ROWS)
    return refuse(`${where} must be a whole number from 1 to ${MAX_DERIVED_ROWS}`);
  return value as number;
}
function distinct(names: string[], where: string): string[] {
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) refuse(`${where} names ${repeated.slice(0, 64)} twice`);
  return names;
}

function filter(value: unknown, index: number): DeriveFilter {
  const where = `derive.where[${index}]`;
  const raw = fields(value, where, ["column", "op", "value", "values"]);
  const op = oneOf(raw.op, `${where}.op`, FILTER_OPS);
  const name = column(raw.column, `${where}.column`);
  const takes = op === "in" ? "values" : op === "null" || op === "not_null" ? null : "value";
  for (const key of ["value", "values"])
    if (key !== takes && raw[key] !== undefined) refuse(`${where} with op ${op} takes no ${key}`);
  if (takes === null) return { column: name, op };
  if (takes === "value")
    return { column: name, op, value: filterValue(raw.value, `${where}.value`) };
  return {
    column: name,
    op,
    values: list(raw.values, `${where}.values`, MAX_ITEMS.values).map((item, at) =>
      filterValue(item, `${where}.values[${at}]`),
    ),
  };
}

/**
 * `value` as a definition holding only known fields, in a fixed key order.
 * Throws DeriveInvalid, with a message for the writer, for anything else.
 * Column names and types are checked against the input when it is computed.
 */
export function checkDerive(value: unknown): DeriveDefinition {
  const raw = fields(value, "derive", FIELDS);
  if (!validSourceId(raw.from))
    return refuse(`derive.from must be a source_id matching ${SOURCE_ID_PATTERN}`);
  const definition: DeriveDefinition = { from: raw.from };
  if (raw.where !== undefined)
    definition.where = list(raw.where, "derive.where", MAX_ITEMS.where).map(filter);
  if (raw.group_by !== undefined)
    definition.group_by = distinct(
      list(raw.group_by, "derive.group_by", MAX_ITEMS.group_by).map((name, index) =>
        column(name, `derive.group_by[${index}]`),
      ),
      "derive.group_by",
    );
  if (raw.every !== undefined) {
    const every = fields(raw.every, "derive.every", ["column", "step", "last"]);
    definition.every = {
      column: column(every.column, "derive.every.column"),
      step: oneOf(every.step, "derive.every.step", DERIVE_STEPS),
      ...(every.last !== undefined && { last: rowCount(every.last, "derive.every.last") }),
    };
  }
  if (raw.aggregate !== undefined)
    definition.aggregate = list(raw.aggregate, "derive.aggregate", MAX_ITEMS.aggregate).map(
      (item, index) => {
        const where = `derive.aggregate[${index}]`;
        const entry = fields(item, where, ["fn", "column", "as"]);
        const fn = oneOf(entry.fn, `${where}.fn`, DERIVE_AGGREGATES);
        if (entry.column === undefined && fn !== "count") refuse(`${where}.${fn} needs a column`);
        const name =
          entry.column === undefined ? undefined : column(entry.column, `${where}.column`);
        return {
          fn,
          ...(name !== undefined && { column: name }),
          as: column(entry.as ?? (name === undefined ? fn : `${name}_${fn}`), `${where}.as`),
        };
      },
    );
  if ((definition.group_by || definition.every) && !definition.aggregate)
    refuse("derive.group_by and derive.every need derive.aggregate");
  if (definition.aggregate)
    distinct(
      [
        ...(definition.every ? [definition.every.column] : []),
        ...(definition.group_by ?? []),
        ...definition.aggregate.map((item) => item.as),
      ],
      "The derived result",
    );
  if (raw.select !== undefined) {
    if (definition.aggregate)
      refuse("derive.select goes without derive.aggregate, which already names the columns");
    definition.select = distinct(
      list(raw.select, "derive.select", MAX_ITEMS.select).map((name, index) =>
        column(name, `derive.select[${index}]`),
      ),
      "derive.select",
    );
  }
  if (raw.sort !== undefined)
    definition.sort = list(raw.sort, "derive.sort", MAX_ITEMS.sort).map((item, index) => {
      const where = `derive.sort[${index}]`;
      const entry = fields(item, where, ["column", "order"]);
      return {
        column: column(entry.column, `${where}.column`),
        order: oneOf(entry.order ?? "asc", `${where}.order`, ["asc", "desc"] as const),
      };
    });
  if (raw.first !== undefined && raw.last !== undefined)
    refuse("derive takes first or last, not both");
  if (raw.first !== undefined) definition.first = rowCount(raw.first, "derive.first");
  if (raw.last !== undefined) definition.last = rowCount(raw.last, "derive.last");
  // One end of a result with several groups per step is a count of rows, not
  // of steps. It means something only when an aggregate ranks the rows.
  const cut = raw.first !== undefined ? "first" : raw.last !== undefined ? "last" : undefined;
  if (
    cut &&
    definition.every &&
    definition.group_by &&
    !definition.aggregate?.some((item) => item.as === definition.sort?.[0].column)
  )
    refuse(
      `derive.${cut} counts rows across all groups, not steps. For the latest steps in every group, use derive.every.last. To rank the rows, sort by an aggregate first.`,
    );
  if (new TextEncoder().encode(JSON.stringify(definition)).length > MAX_DERIVE_BYTES)
    refuse(`derive holds at most ${MAX_DERIVE_BYTES} bytes as JSON`);
  return definition;
}

/**
 * A stored derivation, `{ definition, input_revision, problem? }`, as a read
 * returns it, or undefined for a source that isn't derived. The definition is
 * stored as JSON text because it is only ever replaced whole. One this build
 * can't read still reads as derived, with a problem, so its rows never pass
 * for current ones.
 */
export function storedDerivation(value: unknown): SourceDerivation | undefined {
  if (value === undefined) return undefined;
  const input_revision =
    isMap(value) && typeof value.input_revision === "string" ? value.input_revision : "";
  try {
    if (!isMap(value) || typeof value.definition !== "string" || !input_revision)
      throw new DeriveInvalid("Malformed derivation");
    const definition = checkDerive(JSON.parse(value.definition));
    const problem = value.problem;
    if (problem === undefined) return { ...definition, input_revision };
    if (!isMap(problem) || typeof problem.message !== "string")
      throw new DeriveInvalid("Malformed derivation problem");
    return {
      ...definition,
      input_revision,
      problem: {
        code: DERIVE_PROBLEMS.includes(problem.code as DeriveProblemCode)
          ? (problem.code as DeriveProblemCode)
          : "unreadable_input",
        message: problem.message,
      },
    };
  } catch {
    return {
      from: "",
      input_revision,
      problem: {
        code: "unreadable_input",
        message: "This build can't read this source's definition.",
      },
    };
  }
}
