import assert from "node:assert/strict";
import { test } from "node:test";
import { BehaviorSubject } from "rxjs";
import { MAX_STEPS, componentShape, formatStat, reduceSteps } from "./component-data.ts";
import { componentView$ } from "./wordgard-components.ts";

const set = {
  numRows: 5,
  columns: [
    { name: "day", type: "number", values: Float64Array.of(3, 1, 2, 1, 2) },
    { name: "model", type: "string", values: ["a", "a", "a", "b", "b"] },
    {
      name: "pass",
      type: "number",
      values: Float64Array.of(0.9, 0.5, 0, 0.2, 0.4),
      nulls: Uint8Array.of(1, 1, 0, 1, 1),
    },
    { name: "ok", type: "boolean", values: [true, true, false, false, true] },
  ],
};
const shape = (name, attrs) => componentShape({ name, attrs: { source: "runs", ...attrs } }, set);

test("a sparkline filters, orders and leaves a gap for a missing value", () => {
  assert.deepEqual(shape("Sparkline", { column: "pass", where: "model=a", by: "day" }).points, [
    0.5,
    null,
    0.9,
  ]);
});

test("every groups rows by date and leaves a gap for a day with no rows", () => {
  const at = (day, hour) => Date.UTC(2026, 11, day, hour);
  const visits = {
    numRows: 5,
    columns: [
      {
        name: "at",
        type: "date",
        values: Float64Array.of(at(4, 1), at(1, 0), at(1, 23), at(2, 5), at(4, 9)),
      },
      { name: "n", type: "number", values: Float64Array.of(10, 1, 2, 0, 5) },
    ],
  };
  const points = (attrs) =>
    componentShape(
      { name: "Sparkline", attrs: { source: "s", column: "n", by: "at", ...attrs } },
      visits,
    ).points;
  assert.deepEqual(points({ every: "day", agg: "sum" }), [3, 0, null, 15]);
  assert.deepEqual(points({ every: "day", agg: "count" }), [2, 1, null, 2]);
  assert.deepEqual(points({ every: "week", agg: "max" }), [10]);
  assert.throws(
    () => shape("Sparkline", { column: "pass", by: "day", every: "day" }),
    /isn't a date/,
  );
});

test("a stat aggregates present values, and a boolean mean is a rate", () => {
  assert.equal(shape("Stat", { column: "pass", agg: "mean" }).text, "0.5");
  assert.equal(shape("Stat", { column: "pass", agg: "median", where: "model=b" }).text, "0.3");
  assert.equal(shape("Stat", { column: "ok", agg: "mean", format: "percent" }).text, "60%");
  assert.equal(shape("Stat", { column: "pass", agg: "count" }).text, "4");
  assert.equal(shape("Stat", { column: "pass" }).text, "0.4");
});

test("small figures stay distinct, and dollars read as dollars", () => {
  assert.equal(formatStat(0.0138), "0.0138");
  assert.equal(formatStat(0.0131), "0.0131");
  assert.equal(formatStat(1234.567), "1,234.57");
  assert.equal(formatStat(0.014, "usd"), "$0.014");
  assert.equal(formatStat(0.2, "usd"), "$0.20");
  assert.equal(formatStat(-64, "usd"), "-$64.00");
});

test("a component says why it can't draw", () => {
  assert.throws(() => shape("Stat", { column: "cost" }), /no cost column/);
  assert.throws(() => shape("Stat", { column: "model" }), /isn't a number/);
  assert.throws(() => shape("Stat", { column: "pass", where: "model=z" }), /No pass where/);
});

test("reducing a long line keeps its spike", () => {
  const values = Array.from({ length: 10_000 }, () => 1);
  values[4321] = 99;
  const steps = reduceSteps(values, "line");
  assert.ok(steps.length <= MAX_STEPS);
  assert.ok(steps.includes(99));
});

test("bars draw every value up to the limit, then keep each group's extreme", () => {
  const days = Array.from({ length: 91 }, () => 40);
  days[60] = -64;
  days[62] = 483;
  assert.deepEqual(reduceSteps(days, "bar"), days);
  const year = [...days, ...days, ...days, ...days];
  const bars = reduceSteps(year, "bar");
  assert.equal(bars.length, MAX_STEPS);
  assert.ok(bars.includes(483));
  assert.ok(bars.includes(-64) || bars.filter((bar) => bar === 483).length === 4);
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a component follows its source and keeps its drawing until the next one is ready", async () => {
  const version = (asset_id) => ({ runs: { asset_id, media_type: "text/csv", revision: "1" } });
  const versions = new BehaviorSubject(version("one"));
  const aborted = [];
  let release;
  const sources = {
    versions: () => versions,
    sharedResolver: () => ({
      load: ({ asset_id }, { signal }) => {
        signal.addEventListener("abort", () => aborted.push(asset_id));
        if (asset_id === "slow") return new Promise(() => {});
        if (asset_id === "two") return new Promise((resolve) => (release = resolve));
        return Promise.resolve({ table: set });
      },
    }),
  };
  const seen = [];
  const subscription = componentView$(
    { name: "Stat", attrs: { source: "runs", column: "pass" } },
    sources,
    { decoder: async () => () => {} },
  ).subscribe((view) => seen.push(view.shape?.text ?? view.message ?? view.state));
  await settle();
  assert.deepEqual(seen, ["waiting", "0.4"]);
  versions.next(version("slow"));
  await settle();
  versions.next(version("two"));
  await settle();
  assert.deepEqual(seen, ["waiting", "0.4"]);
  assert.ok(aborted.includes("slow"));
  release({
    table: { numRows: 1, columns: [{ name: "pass", type: "number", values: Float64Array.of(7) }] },
  });
  await settle();
  versions.next({ runs: null });
  await settle();
  assert.deepEqual(seen, ["waiting", "0.4", "7", "This Page has no runs source."]);
  subscription.unsubscribe();
});
