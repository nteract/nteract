// Structural admission and named-dataset extraction for Vega-Lite specs.
// Charts execute inside @nteract/output-frame, so checkChartSpec enforces
// Page admission rules (plain JSON, depth, byte size, Vega-Lite schema, and
// named Page-source datasets) and admits full interactive Vega-Lite specs.
import test from "node:test";
import assert from "node:assert/strict";
import { CHART_SPEC_LIMITS, checkChartSpec } from "../shared/chart-spec.ts";

const BAR = {
  data: { name: "sales" },
  mark: "bar",
  encoding: {
    x: { field: "region", type: "nominal" },
    y: { field: "total", type: "quantitative" },
  },
};

test("admits standard and interactive Vega-Lite specs with named datasets", () => {
  assert.deepEqual(checkChartSpec(BAR, { datasets: ["sales"] }), { ok: true, names: ["sales"] });

  const interactive = {
    $schema: "https://vega.github.io/schema/vega-lite/v6.json",
    data: { name: "sales" },
    params: [
      { name: "picked", select: { type: "point", encodings: ["x"] } },
      { name: "brush", select: "interval" },
      { name: "zoom", select: "interval", bind: "scales" },
      { name: "minTotal", value: 0, bind: { input: "range", min: 0, max: 100 } },
    ],
    transform: [{ filter: "datum.total >= minTotal" }],
    mark: { type: "bar", tooltip: true },
    encoding: {
      x: { field: "region", type: "nominal" },
      y: { field: "total", type: "quantitative" },
      opacity: { condition: { param: "picked", value: 1 }, value: 0.3 },
    },
  };
  assert.deepEqual(checkChartSpec(interactive, { datasets: ["sales"] }), {
    ok: true,
    names: ["sales"],
  });
});

test("extracts named datasets from layers, concat, repeat, facet, and lookup transforms", () => {
  const layered = {
    layer: [
      { data: { name: "bars" }, mark: "bar" },
      { data: { name: "target" }, mark: "rule" },
      { data: { name: "bars" }, mark: "point" },
    ],
  };
  assert.deepEqual(checkChartSpec(layered, { datasets: ["bars", "target"] }), {
    ok: true,
    names: ["bars", "target"],
  });

  const lookup = {
    data: { name: "orders" },
    transform: [
      {
        lookup: "region",
        from: { data: { name: "regions" }, key: "id", fields: ["label"] },
      },
    ],
    mark: "bar",
  };
  assert.deepEqual(checkChartSpec(lookup, { datasets: ["orders", "regions"] }), {
    ok: true,
    names: ["orders", "regions"],
  });

  const concatenated = {
    hconcat: [
      { data: { name: "left" }, mark: "bar" },
      { spec: { data: { name: "right" }, mark: "line" }, facet: { column: { field: "k" } } },
    ],
  };
  assert.deepEqual(checkChartSpec(concatenated), { ok: true, names: ["left", "right"] });

  const withNamedGenerator = {
    layer: [
      { data: { name: "sales" }, mark: "bar" },
      { data: { name: "grid", sequence: { start: 0, stop: 10, step: 1 } }, mark: "rule" },
    ],
  };
  assert.deepEqual(checkChartSpec(withNamedGenerator, { datasets: ["sales"] }), {
    ok: true,
    names: ["sales"],
  });
});

test("accepts inline data.values without requiring named datasets", () => {
  assert.deepEqual(checkChartSpec({ ...BAR, data: { values: [{ a: 1 }] } }), {
    ok: true,
    names: [],
  });
  assert.deepEqual(checkChartSpec({ ...BAR, data: { values: [{ a: 1 }] } }, { datasets: [] }), {
    ok: true,
    names: [],
  });
});

test("refuses URL data, null inline values, inline datasets, missing names, and binding mismatches", () => {
  assert.equal(
    checkChartSpec({ ...BAR, data: { url: "https://example.com/a.json" } }).error,
    "A chart can't load data from a URL (at data).",
  );
  assert.equal(
    checkChartSpec({ ...BAR, data: { values: null } }).error,
    "A chart's inline data.values must not be null (at data.values).",
  );
  assert.equal(
    checkChartSpec({ ...BAR, datasets: { sales: [{ a: 1 }] } }).error,
    "A chart reads named data or inline data.values, not datasets (at datasets).",
  );
  assert.equal(
    checkChartSpec({
      ...BAR,
      transform: [{ lookup: "x", from: { data: { url: "https://evil.example/x" }, key: "x" } }],
    }).error,
    "A chart can't load data from a URL (at transform[0].from.data).",
  );
  assert.equal(
    checkChartSpec({ mark: "bar" }).error,
    "A chart spec must name a dataset or provide inline data.values.",
  );
  assert.equal(
    checkChartSpec({ data: { sequence: { start: 0, stop: 1e9, step: 1 } }, mark: "line" }).error,
    "A chart spec must name a dataset or provide inline data.values.",
  );
  assert.equal(
    checkChartSpec(BAR, { datasets: [] }).error,
    'The spec reads "sales", but data doesn\'t map it to a source.',
  );
  assert.equal(
    checkChartSpec(BAR, { datasets: ["sales", "extra"] }).error,
    'data names "extra", but the spec doesn\'t read it.',
  );
});

test("enforces plain object, depth, byte size, and Vega-Lite schema limits", () => {
  assert.equal(checkChartSpec(null).ok, false);
  assert.equal(checkChartSpec([]).ok, false);
  assert.equal(checkChartSpec("string").ok, false);

  const cyclic = { ...BAR };
  cyclic.self = cyclic;
  assert.equal(checkChartSpec(cyclic).ok, false);

  let deep = { leaf: 1 };
  for (let i = 0; i <= CHART_SPEC_LIMITS.maxDepth; i++) deep = { next: deep };
  assert.equal(checkChartSpec({ ...BAR, deep }).error, "A chart spec is nested too deeply.");

  const huge = { ...BAR, description: "x".repeat(CHART_SPEC_LIMITS.maxBytes) };
  assert.equal(checkChartSpec(huge).error, "spec must be 64 KiB or smaller.");

  assert.equal(
    checkChartSpec({ ...BAR, $schema: "https://vega.github.io/schema/vega/v5.json" }).error,
    "Only Vega-Lite specs are supported.",
  );
  assert.equal(
    checkChartSpec({ ...BAR, $schema: "https://vega.github.io/schema/vega-lite/v5.json" }).ok,
    true,
  );
});
