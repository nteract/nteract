// What Pages owns around Sift's derive engine: that every step a definition can
// name reaches it, its refusals become problems, and its limits hold. The
// engine's own rules are tested in crates/nteract-predicate/src/derive/tests.rs.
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
import {
  DERIVE_AGGREGATES,
  DERIVE_STEPS,
  FILTER_OPS,
  checkDerive,
} from "../model/derived-source.ts";
import { MAX_GROUPED_CELLS, deriveTables } from "./derive-table.ts";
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
const derive = (definition, input = runs()) =>
  deriveTables(sift, input, [checkDerive({ from: "runs", ...definition })])[0];
const rows = (definition, input) => {
  const result = derive(definition, input);
  assert.ok(result.bytes, JSON.stringify(result.problem));
  return rowsOf(read(result.bytes));
};
const tokens = (definition) => rows(definition).map((row) => Number(row.tokens));

test("every op, step and aggregate a definition can name reaches the engine", () => {
  for (const op of FILTER_OPS) {
    const filter = { column: "model", op };
    if (op === "in") filter.values = ["Sol"];
    else if (!op.endsWith("null")) filter.value = "Sol";
    assert.ok(rows({ where: [filter] }), op);
  }
  for (const step of DERIVE_STEPS)
    for (const fn of DERIVE_AGGREGATES) {
      const [first] = rows({
        every: { column: "at", step, last: 9 },
        group_by: ["model"],
        aggregate: [{ fn, column: "tokens", as: "value" }],
        sort: [{ column: "value", order: "desc" }],
        first: 1,
      });
      assert.deepEqual(Object.keys(first), ["at", "model", "value"]);
      assert.notEqual(first.value, null, `${step} ${fn}`);
    }
});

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
    [{ sort: [{ column: "n", order: "asc" }] }, "type_mismatch", /be compared/, decimal],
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

test("the largest inputs stay inside the allocation cap", () => {
  const n = 250_000;
  const input = parquetFromTable({
    id: vectorFromArray(
      Array.from({ length: n }, (_, i) => `run-${(i * 7919) % n}`.padEnd(40, "-")),
      new Utf8(),
    ),
  });
  const sorted = { sort: [{ column: "id", order: "asc" }] };
  const grouped = { group_by: ["id"], aggregate: [{ fn: "count", as: "runs" }] };
  const results = deriveTables(
    sift,
    input,
    [sorted, grouped, { ...sorted, first: 1 }].map((steps) =>
      checkDerive({ from: "runs", ...steps }),
    ),
  );
  assert.ok(results[0].bytes, JSON.stringify(results[0].problem));
  assert.equal(results[1].problem.code, "result_too_large", "10 MB of keys, over the text limit");
  assert.equal(rowsOf(read(results[2].bytes))[0].id, "run-0".padEnd(40, "-"));
});

test("an input Sift has no room for is too large, not unreadable", () => {
  const refuse = (message) => ({
    ...sift,
    load_parquet_bounded() {
      throw new Error(message);
    },
  });
  for (const [message, code] of [
    ["Table file exceeds decoded bytes limit (20 > 16)", "input_too_large"],
    ["Parquet rows can take 50 decoded bytes, more than the memory left", "input_too_large"],
    ["Parquet page size is negative", "unreadable_input"],
  ]) {
    const definition = checkDerive({ from: "runs", last: 1 });
    const [{ problem }] = deriveTables(refuse(message), new Uint8Array(), [definition]);
    assert.equal(problem.code, code);
    assert.ok(problem.message.includes(message));
  }
});

test("an input with no rows, and a result column with no values, are results", () => {
  const empty = parquetFromTable({ n: makeVector(new Int32Array(0)) });
  assert.deepEqual(rows({ last: 5 }, empty), []);
  assert.deepEqual(rows({ aggregate: [{ fn: "count" }] }, empty), [{ count: 0 }]);
  const none = rows({
    where: [{ column: "model", op: "eq", value: "Mars" }],
    aggregate: [{ fn: "max", column: "pass", as: "pass" }],
  });
  assert.deepEqual(none, [{ pass: null }]);
});

test("the same input and definition give the same bytes", () => {
  const definition = { group_by: ["model"], aggregate: [{ fn: "sum", column: "cost", as: "c" }] };
  assert.deepEqual(derive(definition).bytes, derive(definition).bytes);
});
