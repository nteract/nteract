import assert from "node:assert/strict";
import test from "node:test";
import { modulePreloads } from "./module-preloads.ts";

const revision = "a".repeat(64);
const root = `https://example.test/catalog/${revision}/`;
const plot = "@observablehq/plot";
const chunks = { plotHash: ["shared.js", "scale.js"], d3Hash: ["shared.js", "extra.js"] };
const catalog = {
  kind: "ready",
  revision,
  libraries: { [plot]: root + "plot.js", d3: root + "d3.js" },
  integrity: {
    [root + "plot.js"]: "plotHash",
    [root + "d3.js"]: "d3Hash",
    [root + "shared.js"]: "digest",
    [root + "scale.js"]: "digest",
  },
};
const bytes = (source) => new TextEncoder().encode(source);
const hints = (source, outcome = catalog, graph = chunks, imports = {}) =>
  modulePreloads(bytes(source), outcome, { chunks: graph, imports });

test("static module imports hint only their verified chunks, once in import order", () => {
  assert.deepEqual(hints('import * as Plot from "@observablehq/plot"; export * from "d3"'), [
    root + "shared.js",
    root + "scale.js",
  ]);
  assert.deepEqual(hints('import "d3"'), [root + "shared.js"]);
  assert.equal(hints('import "d3"', { ...catalog, libraries: {} }), undefined);
});

test("unknown builds, dynamic imports, comments and large or unreadable modules stay lazy", () => {
  for (const code of [
    'import("d3")',
    '// import "d3"',
    `export default "import 'd3'"`,
    'import "constructor"',
    'import "https://elsewhere.example/d3.js"',
    'import "d3"; const invalid = (',
    'import "d3";' + " ".repeat(65536),
  ])
    assert.equal(hints(code), undefined, code.slice(0, 50));
  for (const outcome of [
    { kind: "none" },
    { ...catalog, integrity: { ...catalog.integrity, [root + "d3.js"]: "unknown" } },
  ])
    assert.equal(hints('import "d3"', outcome), undefined);
});

test("a large static graph has a bounded number of hints", () => {
  const files = Array.from({ length: 20 }, (_, i) => i + ".js");
  const integrity = Object.fromEntries(files.map((file) => [root + file, "digest"]));
  assert.equal(
    hints(
      'import "d3"',
      { ...catalog, integrity: { ...integrity, [root + "d3.js"]: "d3Hash" } },
      { d3Hash: files },
    ).length,
    8,
  );
});

test("byte-identical entries reuse the hint but resolve chunks inside the pinned catalog", () => {
  const pin = "b".repeat(64);
  const other = root.replace(revision, pin);
  const pinned = {
    kind: "ready",
    revision: pin,
    libraries: { d3: other + "d3.js" },
    integrity: { [other + "d3.js"]: "d3Hash", [other + "shared.js"]: "oldChunk" },
  };
  assert.deepEqual(hints('import "d3"', pinned), [other + "shared.js"]);
  const imports = { chart: { bytes: bytes('import "d3"') } };
  assert.deepEqual(hints('import "chart"', pinned, chunks, imports), [other + "shared.js"]);
  pinned.integrity[other + "d3.js"] = "olderBuild";
  assert.equal(hints('import "chart"', pinned, chunks, imports), undefined);
});

test("static component re-exports and cycles reach Plot, unused and dynamic bindings stay lazy", () => {
  const imports = {
    chart: { bytes: bytes('export * from "axis"') },
    axis: { bytes: bytes('import "chart"; import "@observablehq/plot"') },
    lazy: { bytes: bytes('import("axis")') },
  };
  const resolve = (source) => hints(source, catalog, chunks, imports);
  assert.deepEqual(resolve('import "chart"; import "axis"'), [
    root + "shared.js",
    root + "scale.js",
  ]);
  assert.deepEqual(resolve('import "chart"'), [root + "shared.js", root + "scale.js"]);
  assert.equal(resolve('import "lazy"; import("chart")'), undefined);
  assert.equal(resolve('import "constructor"'), undefined);
});

test("the source and module budgets apply across the graph and preserve direct hints", () => {
  const imports = Object.fromEntries(
    Array.from({ length: 16 }, (_, i) => [
      "c" + i,
      { bytes: bytes(i === 15 ? 'import "@observablehq/plot"' : 'import "c' + (i + 1) + '"') },
    ]),
  );
  assert.deepEqual(hints('import "c0"; import "d3"', catalog, chunks, imports), [
    root + "shared.js",
  ]);
  assert.deepEqual(hints('import "c1"', catalog, chunks, imports), [
    root + "shared.js",
    root + "scale.js",
  ]);
  imports.c1.bytes = bytes('import "c15"' + " ".repeat(32768));
  imports.c0.bytes = bytes('import "c1"' + " ".repeat(32768));
  assert.equal(hints('import "c0"', catalog, chunks, imports), undefined);
});
