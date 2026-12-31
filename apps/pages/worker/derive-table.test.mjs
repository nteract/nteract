import assert from "node:assert/strict";
import test from "node:test";
import {
  Bool,
  Decimal,
  Float64,
  Table,
  TimestampMicrosecond,
  Utf8,
  makeData,
  makeVector,
  tableFromIPC,
  vectorFromArray,
} from "apache-arrow";
import { parquet_to_ipc_bounded } from "@nteract/sift/wasm";
import * as sift from "#sift-wasm";
import { checkDerive } from "../model/derived-source.ts";
import { MAX_GROUPED_CELLS, deriveTables as derivedTables } from "./derive-table.ts";
import { parquetFromTable } from "../test/parquet-fixture.mjs";

const times = (list) =>
  makeVector(
    makeData({
      type: new TimestampMicrosecond("UTC"),
      length: list.length,
      data: BigInt64Array.from(list, (at) => BigInt(Date.parse(at)) * 1000n),
    }),
  );
// Invented runs: two models over four days, with nothing on 3 November.
const RUNS = [
  ["2026-11-01T09:00:00Z", "Sol", true, 1.5, 10n],
  ["2026-11-01T23:59:59Z", "Luna", false, 4, 20n],
  ["2026-11-02T00:00:00Z", "Sol", false, null, 30n],
  ["2026-11-04T12:00:00Z", "Sol", true, NaN, 40n],
  ["2026-11-04T13:00:00Z", null, true, 2.5, 50n],
];
const runs = () =>
  parquetFromTable({
    at: times(RUNS.map(([at]) => at)),
    model: vectorFromArray(
      RUNS.map(([, model]) => model),
      new Utf8(),
    ),
    pass: vectorFromArray(
      RUNS.map(([, , pass]) => pass),
      new Bool(),
    ),
    cost: vectorFromArray(
      RUNS.map(([, , , cost]) => cost),
      new Float64(),
    ),
    tokens: makeVector(BigInt64Array.from(RUNS.map((row) => row[4]))),
  });
const read = (bytes) => tableFromIPC(parquet_to_ipc_bounded(bytes, 250_000, 256, 2 ** 26));
const rowsOf = (table) => table.toArray().map((row) => ({ ...row.toJSON() }));
/** The engine as a Worker runs it: compiling code from a string is refused. */
const deriveTables = (...args) => {
  const compile = globalThis.Function;
  globalThis.Function = function () {
    throw new EvalError("Code generation from strings disallowed for this context");
  };
  try {
    return derivedTables(...args);
  } finally {
    globalThis.Function = compile;
  }
};
const derive = (definition, input = runs()) =>
  deriveTables(sift, input, [checkDerive({ from: "runs", ...definition })])[0];
const rows = (definition, input) => {
  const result = derive(definition, input);
  assert.ok(result.bytes, JSON.stringify(result.problem));
  return rowsOf(read(result.bytes));
};
const tokens = (definition) => rows(definition).map((row) => Number(row.tokens));

test("filters compare each column type, and a null or NaN passes no comparison", () => {
  const where = (...filters) => tokens({ where: filters });
  assert.deepEqual(where({ column: "model", op: "eq", value: "Sol" }), [10, 30, 40]);
  assert.deepEqual(where({ column: "model", op: "ne", value: "Sol" }), [20]);
  assert.deepEqual(where({ column: "model", op: "null" }), [50]);
  assert.deepEqual(where({ column: "model", op: "in", values: ["Luna", "Mars"] }), [20]);
  assert.deepEqual(where({ column: "pass", op: "eq", value: true }), [10, 40, 50]);
  assert.deepEqual(where({ column: "cost", op: "gte", value: 2.5 }), [20, 50]);
  assert.deepEqual(where({ column: "cost", op: "not_null" }), [10, 20, 40, 50]);
  assert.deepEqual(where({ column: "tokens", op: "gt", value: 29.5 }), [30, 40, 50]);
  assert.deepEqual(where({ column: "at", op: "lt", value: "2026-11-02" }), [10, 20]);
  assert.deepEqual(where({ column: "at", op: "gte", value: "2026-11-04T14:30:00+02:00" }), [50]);
  assert.deepEqual(
    where({ column: "model", op: "eq", value: "Sol" }, { column: "tokens", op: "lt", value: 40 }),
    [10, 30],
  );
});

test("sort puts missing values last either way, and first and last cut one end", () => {
  const cost = (order) => tokens({ sort: [{ column: "cost", order }] });
  assert.deepEqual(cost("asc"), [10, 50, 20, 30, 40]);
  assert.deepEqual(cost("desc"), [20, 50, 10, 30, 40]);
  assert.deepEqual(tokens({ last: 2 }), [40, 50]);
  assert.deepEqual(tokens({ sort: [{ column: "tokens", order: "desc" }], first: 2 }), [50, 40]);
  assert.deepEqual(tokens({ last: 99 }), [10, 20, 30, 40, 50]);
});

test("kept rows keep their exact column types, and select orders the columns", () => {
  const all = read(derive({ last: 1 }).bytes);
  const types = Object.fromEntries(all.schema.fields.map(({ name, type }) => [name, String(type)]));
  assert.deepEqual(types, {
    at: "Timestamp<MICROSECOND, UTC>",
    model: "Utf8",
    pass: "Bool",
    cost: "Float64",
    tokens: "Int64",
  });
  const picked = read(derive({ select: ["tokens", "model"], last: 2 }).bytes);
  assert.deepEqual(
    picked.schema.fields.map(({ name }) => name),
    ["tokens", "model"],
  );
});

test("a day with no rows is a row with no values, and a count is never a zero for it", () => {
  const daily = rows({
    every: { column: "at", step: "day" },
    aggregate: [
      { fn: "count" },
      { fn: "mean", column: "pass", as: "pass_rate" },
      { fn: "sum", column: "tokens", as: "tokens" },
      { fn: "max", column: "cost", as: "worst" },
    ],
  });
  assert.deepEqual(
    daily.map((row) => [
      new Date(row.at).toISOString().slice(0, 10),
      row.count,
      row.pass_rate,
      row.tokens === null ? null : Number(row.tokens),
      row.worst,
    ]),
    [
      ["2026-11-01", 2, 0.5, 30, 4],
      ["2026-11-02", 1, 0, 30, null],
      ["2026-11-03", null, null, null, null],
      ["2026-11-04", 2, 1, 90, 2.5],
    ],
  );
});

test("groups and steps combine, in step order then first-seen order", () => {
  const out = rows({
    where: [{ column: "model", op: "not_null" }],
    every: { column: "at", step: "month" },
    group_by: ["model"],
    aggregate: [{ fn: "median", column: "tokens", as: "tokens" }],
  });
  assert.deepEqual(
    out.map(({ model, tokens }) => [model, tokens]),
    [
      ["Sol", 30],
      ["Luna", 20],
    ],
  );
  // A null key is a group of its own, apart from the text "null".
  const keyed = rows({ group_by: ["model"], aggregate: [{ fn: "count", as: "runs" }] });
  assert.deepEqual(
    keyed.map(({ model, runs }) => [model, runs]),
    [
      ["Sol", 3],
      ["Luna", 1],
      [null, 1],
    ],
  );
  assert.equal(rows({ group_by: ["model"], aggregate: [{ fn: "count" }], last: 1 }).length, 1);
});

test("every.last keeps the latest steps in every group, gaps included", () => {
  const latest = (last, more) =>
    rows({
      every: { column: "at", step: "day", last },
      group_by: ["model"],
      aggregate: [{ fn: "count", as: "runs" }],
      ...more,
    }).map(({ at, model, runs }) => [new Date(at).getUTCDate(), model, runs]);
  // 3 November opens the window with no rows, and Luna has none in it.
  assert.deepEqual(latest(2), [
    [3, "Sol", null],
    [3, null, null],
    [4, "Sol", 1],
    [4, null, 1],
  ]);
  assert.equal(latest(4).length, 4 * 3);
  // It never reaches back before the first step.
  assert.deepEqual(latest(99), latest(4));
  // where runs first, so the window ends at the latest kept row.
  assert.deepEqual(latest(1, { where: [{ column: "at", op: "lt", value: "2026-11-02" }] }), [
    [1, "Sol", 1],
    [1, "Luna", 1],
  ]);
  // Without groups it equals the last rows of the whole result.
  const daily = { aggregate: [{ fn: "count", as: "runs" }] };
  assert.deepEqual(
    rows({ ...daily, every: { column: "at", step: "day", last: 2 } }),
    rows({ ...daily, every: { column: "at", step: "day" }, last: 2 }),
  );
  // Ranked by an aggregate, first counts rows across the groups.
  assert.deepEqual(latest(4, { sort: [{ column: "runs", order: "desc" }], first: 1 }), [
    [1, "Sol", 1],
  ]);
});

test("aggregate alone is one row, over no rows too", () => {
  const overall = (where) =>
    rows({
      where,
      aggregate: [
        { fn: "count", as: "runs" },
        { fn: "count", column: "cost", as: "priced" },
        { fn: "mean", column: "pass", as: "pass_rate" },
        { fn: "sum", column: "tokens", as: "tokens" },
        { fn: "max", column: "model", as: "model" },
      ],
    });
  assert.deepEqual(overall(), [{ runs: 5, priced: 4, pass_rate: 0.6, tokens: 150n, model: "Sol" }]);
  assert.deepEqual(overall([{ column: "model", op: "eq", value: "Mars" }]), [
    { runs: 0, priced: 0, pass_rate: null, tokens: null, model: null },
  ]);
});

test("a month of five-minute rows sums by day, with a gap for each day that has none", () => {
  const start = Date.UTC(2026, 9, 28);
  const samples = Array.from({ length: 32 * 288 }, (_, i) => i).filter(
    (i) => ![9, 20].includes(Math.floor(i / 288)),
  );
  const input = parquetFromTable({
    at: times(samples.map((i) => new Date(start + i * 300_000).toISOString())),
    n: makeVector(Int32Array.from(samples, (i) => i % 7)),
  });
  const daily = rows(
    { every: { column: "at", step: "day" }, aggregate: [{ fn: "sum", column: "n", as: "n" }] },
    input,
  );
  const expected = Array.from({ length: 32 }, () => null);
  for (const i of samples) expected[Math.floor(i / 288)] += i % 7;
  assert.deepEqual(
    daily.map(({ n }) => (n === null ? null : Number(n))),
    expected,
  );
  assert.equal(new Date(daily[0].at).getTime(), start);
});

test("weeks start on Monday and months on the first, before 1970 too", () => {
  const input = parquetFromTable({
    at: times(["1969-12-28T12:00:00Z", "1969-12-29T00:00:00Z", "2026-11-01T00:00:00Z"]),
    n: makeVector(Int32Array.from([1, 2, 3])),
  });
  const starts = (step, first) =>
    rows(
      { every: { column: "at", step }, aggregate: [{ fn: "sum", column: "n", as: "n" }], first },
      input,
    ).map((row) => new Date(row.at).toISOString().slice(0, 10));
  assert.deepEqual(starts("week", 2), ["1969-12-22", "1969-12-29"]);
  assert.deepEqual(starts("month", 2), ["1969-12-01", "1970-01-01"]);
  // A placeholder date in year 1 keeps its own month.
  const year1 = parquetFromTable({ at: times(["0001-02-03T00:00:00Z"]) });
  const [first] = rows(
    { every: { column: "at", step: "month" }, aggregate: [{ fn: "count" }] },
    year1,
  );
  assert.equal(new Date(first.at).toISOString().slice(0, 10), "0001-02-01");
  // A cell no calendar holds stops the result rather than landing in a step.
  const wild = parquetFromTable({
    at: makeVector(
      makeData({
        type: new TimestampMicrosecond("UTC"),
        length: 1,
        data: BigInt64Array.from([2n ** 63n - 1n]),
      }),
    ),
  });
  const { problem } = derive(
    { every: { column: "at", step: "hour" }, aggregate: [{ fn: "count" }] },
    wild,
  );
  assert.match(problem.message, /outside the calendar/);
});

test("sums of 64-bit integers are exact, and one that overflows is a problem", () => {
  const input = (values) => parquetFromTable({ n: makeVector(BigInt64Array.from(values)), k: vectorFromArray(values.map(() => "a"), new Utf8()) }); // prettier-ignore
  const sum = { group_by: ["k"], aggregate: [{ fn: "sum", column: "n", as: "n" }] };
  assert.equal(rows(sum, input([2n ** 60n, 1n]))[0].n, 2n ** 60n + 1n);
  assert.equal(derive(sum, input([2n ** 62n, 2n ** 62n])).problem.code, "result_too_large");
});

test("no matching rows is an empty table with its columns, not a problem", () => {
  const none = [{ column: "model", op: "eq", value: "Mars" }];
  const kept = read(derive({ where: none, select: ["model"] }).bytes);
  assert.equal(kept.numRows, 0);
  assert.deepEqual(
    kept.schema.fields.map(({ name }) => name),
    ["model"],
  );
  const daily = read(
    derive({ where: none, every: { column: "at", step: "day" }, aggregate: [{ fn: "count" }] })
      .bytes,
  );
  assert.equal(daily.numRows, 0);
  assert.deepEqual(
    daily.schema.fields.map(({ name }) => name),
    ["at", "count"],
  );
});

test("a definition the input can't satisfy names the column, and leaves the others alone", () => {
  const decimal = parquetFromTable({
    n: makeVector(
      makeData({ type: new Decimal(2, 38), length: 1, data: new Uint32Array([1, 0, 0, 0]) }),
    ),
  });
  const mean = (column) => ({
    every: { column: "at", step: "day" },
    aggregate: [{ fn: "mean", column, as: "m" }],
  });
  for (const [definition, code, message, input] of [
    [{ select: ["price"] }, "missing_column", /no price column.*at, model, pass, cost, tokens/],
    [mean("price"), "missing_column", /no price column/],
    [mean("model"), "type_mismatch", /model holds text, so it has no mean/],
    [{ ...mean("cost"), every: { column: "model", step: "day" } }, "type_mismatch", /not dates/],
    [{ where: [{ column: "cost", op: "eq", value: "4" }] }, "type_mismatch", /holds numbers/],
    [{ where: [{ column: "at", op: "gt", value: "2026-02-30" }] }, "type_mismatch", /ISO date/],
    [{ sort: [{ column: "n", order: "asc" }] }, "type_mismatch", /can't read/, decimal],
    [{ first: 1 }, "unreadable_input", /can't be read as Parquet/, new Uint8Array(64)],
  ]) {
    const { problem } = derive(definition, input);
    assert.equal(problem?.code, code, JSON.stringify(definition));
    assert.match(problem.message, message);
  }
  const [bad, good] = deriveTables(sift, runs(), [
    checkDerive({ from: "runs", select: ["price"] }),
    checkDerive({ from: "runs", last: 1 }),
  ]);
  assert.equal(bad.problem.code, "missing_column");
  assert.ok(good.bytes);
});

test("text and boolean cells keep their exact values, nulls and lengths", () => {
  const model = ["", "naïve", null, "日本", "🛰️ Sol", "a", "", null, "z"];
  const pass = [true, null, false, true, true, null, false, true, true];
  const input = parquetFromTable({
    n: makeVector(Int32Array.from(model.keys())),
    model: vectorFromArray(model, new Utf8()),
    pass: vectorFromArray(pass, new Bool()),
  });
  assert.deepEqual(
    rows({ sort: [{ column: "n", order: "desc" }] }, input),
    model.map((_, n) => ({ n, model: model[n], pass: pass[n] })).reverse(),
  );
  const grouped = rows(
    { group_by: ["model", "pass"], aggregate: [{ fn: "count", as: "n" }] },
    input,
  );
  assert.equal(grouped.length, 9);
  assert.ok(grouped.some((row) => row.model === null && row.pass === false));
  assert.deepEqual(rows({ where: [{ column: "n", op: "gt", value: 99 }] }, input), []);
});

test("a result over the limits stops before it is built, and memory is given back", () => {
  const input = parquetFromTable({
    at: times(["1900-01-01T00:00:00Z", "2026-11-01T00:00:00Z"]),
    n: makeVector(Int32Array.from([1, 2])),
  });
  const before = sift.allocated_bytes();
  const { problem } = derive(
    { every: { column: "at", step: "hour" }, aggregate: [{ fn: "count" }] },
    input,
  );
  assert.equal(problem.code, "result_too_large");
  assert.match(problem.message, new RegExp(String(MAX_GROUPED_CELLS)));
  // One old row can't push a short window over the limit.
  const hours = { every: { column: "at", step: "hour", last: 24 }, aggregate: [{ fn: "count" }] };
  assert.equal(rows(hours, input).length, 24);
  const wide = parquetFromTable(
    new Table(
      Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`c${i}`, makeVector(new Float64Array(200_000))]),
      ),
    ),
  );
  assert.equal(derive({ first: 1 }, wide).problem.code, "input_too_large");
  assert.ok(sift.allocated_bytes() - before < 4096, "nothing stays allocated");
});

test("the same input and definition give the same bytes", () => {
  const definition = { group_by: ["model"], aggregate: [{ fn: "sum", column: "cost", as: "c" }] };
  assert.deepEqual(derive(definition).bytes, derive(definition).bytes);
});
