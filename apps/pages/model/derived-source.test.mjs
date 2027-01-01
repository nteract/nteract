import assert from "node:assert/strict";
import test from "node:test";
import {
  DeriveInvalid,
  MAX_DERIVE_BYTES,
  checkDerive,
  storedDerivation,
} from "./derived-source.ts";

const count = [{ fn: "count" }];

test("a definition keeps known fields in one order and names each aggregate", () => {
  const checked = checkDerive({
    last: 30,
    aggregate: [{ fn: "mean", column: "pass" }, { fn: "count" }],
    every: { step: "day", column: "at" },
    sort: [{ column: "at" }],
    from: "runs",
  });
  assert.equal(
    JSON.stringify(checked),
    '{"from":"runs","every":{"column":"at","step":"day"},"aggregate":[{"fn":"mean","column":"pass","as":"pass_mean"},{"fn":"count","as":"count"}],"sort":[{"column":"at","order":"asc"}],"last":30}',
  );
  assert.deepEqual(checkDerive(checked), checked);
});

test("anything a definition doesn't declare is refused by name", () => {
  for (const [definition, message] of [
    [null, /derive must be an object/],
    [{}, /derive.from must be a source_id/],
    [{ from: "../runs" }, /derive.from must be a source_id/],
    [{ from: "https://example.com/a.parquet" }, /derive.from must be a source_id/],
    [{ from: "runs", sql: "select 1" }, /derive does not take sql/],
    // What read_page adds to a definition, sent back.
    [{ from: "runs", input_revision: "1" }, /Leave input_revision and problem out of derive/],
    [{ from: "runs", select: ["\ud800"] }, /must name a column/],
    [{ from: "runs", where: [{ column: "a", op: "eq", value: "\ud800" }] }, /well-formed Unicode/],
    [{ from: "runs", where: [] }, /derive.where must be a list of 1 to 8/],
    [{ from: "runs", where: [{ column: "a", op: "like", value: "b" }] }, /op must be one of eq/],
    [{ from: "runs", where: [{ column: "a", op: "null", value: 1 }] }, /op null takes no value/],
    [{ from: "runs", where: [{ column: "a", op: "eq" }] }, /value must be a string, a number/],
    [{ from: "runs", where: [{ column: "a", op: "eq", value: NaN }] }, /value must be a string/],
    [{ from: "runs", where: [{ column: "a", op: "eq", value: {} }] }, /value must be a string/],
    [{ from: "runs", group_by: ["a"] }, /need derive.aggregate/],
    [{ from: "runs", aggregate: count, select: ["count"] }, /without derive.aggregate/],
    [{ from: "runs", group_by: ["a", "a"], aggregate: count }, /names a twice/],
    [{ from: "runs", group_by: ["count"], aggregate: count }, /names count twice/],
    [{ from: "runs", group_by: ["a"], aggregate: [{ fn: "sum" }] }, /sum needs a column/],
    [
      { from: "runs", group_by: ["a"], aggregate: count, select: ["a"] },
      /without derive.aggregate/,
    ],
    [{ from: "runs", every: { column: "a", step: "year" }, aggregate: count }, /step must be/],
    [
      { from: "runs", every: { column: "a", step: "day", last: 0 }, aggregate: count },
      /derive.every.last must be a whole number/,
    ],
    [{ from: "runs", select: ["__proto__"] }, /must name a column/],
    [{ from: "runs", first: 1, last: 1 }, /first or last, not both/],
    [{ from: "runs", last: 0 }, /whole number from 1/],
    [{ from: "runs", last: 1.5 }, /whole number from 1/],
    [
      { from: "runs", where: [{ column: "a", op: "in", values: ["x".repeat(MAX_DERIVE_BYTES)] }] },
      /at most 4096 bytes/,
    ],
  ])
    assert.throws(
      () => checkDerive(definition),
      (error) => error instanceof DeriveInvalid && message.test(error.message),
      JSON.stringify(definition),
    );
});

test("first and last across several groups per step need a rank", () => {
  const daily = {
    from: "runs",
    every: { column: "at", step: "day" },
    group_by: ["model"],
    aggregate: count,
  };
  const sort = (...columns) => columns.map((column) => ({ column, order: "desc" }));
  for (const cut of [
    { last: 30 },
    { first: 30 },
    { last: 30, sort: sort("at") },
    { last: 30, sort: sort("model", "count") },
  ])
    assert.throws(
      () => checkDerive({ ...daily, ...cut }),
      /counts rows across all groups.*use derive.every.last.*sort by an aggregate/,
    );
  const every = { ...daily.every, last: 30 };
  assert.deepEqual(checkDerive({ ...daily, every }).every, every);
  for (const fine of [
    { ...daily, first: 5, sort: sort("count", "at") },
    { ...daily, every, first: 5, sort: sort("count") },
    { ...daily, group_by: undefined, last: 30 },
    { ...daily, every: undefined, first: 3 },
    { from: "runs", aggregate: count },
  ])
    assert.ok(checkDerive(fine));
});

test("a stored definition this build can't read stays derived, with a problem", () => {
  assert.equal(storedDerivation(undefined), undefined);
  const stored = { definition: '{"from":"runs","last":1}', input_revision: "3" };
  assert.deepEqual(storedDerivation(stored), { from: "runs", last: 1, input_revision: "3" });
  for (const newer of [
    { ...stored, definition: '{"from":"runs","window":7}' },
    { ...stored, definition: "{" },
    { input_revision: "3" },
    null,
  ])
    assert.equal(storedDerivation(newer).problem.code, "unreadable_input");
});
