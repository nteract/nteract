// Unit tests for the @nteract/output-frame Vega-Lite chart host adapter
// (viewer/vega-chart.mjs) and the frame-side interactive Vega-Lite renderer
// (viewer/vega-frame.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { of } from "rxjs";
import { checkColumnSet } from "@nteract/output-frame/column-set";
import { CHART_MAX_CELLS, CHART_MAX_ROWS } from "../shared/chart-spec.mjs";
import { VEGA_CHART_LIBRARY } from "../shared/widget-imports.mjs";
import { chartSnapshot, mount, toColumnSet } from "./vega-chart.mjs";
import {
  compileChart,
  deniedLoader,
  formatSafeTooltip,
  mountVegaChart,
  sanitizeBindings,
  sizedSpec,
  textLimits,
  themeConfig,
} from "./vega-frame.mjs";

const SPEC = {
  data: { name: "Sales_2026" },
  mark: "bar",
  encoding: {
    x: { field: "region", type: "nominal" },
    y: { field: "total", type: "quantitative" },
  },
};

const ROWS = [
  { region: "east", total: 3 },
  { region: "west", total: 5 },
];

const CATALOG_REV = "a".repeat(64);
const VEGA_URL = `https://pages.example/catalog/${CATALOG_REV}/nteract-vega-chart.js`;

const fakeLibraryMap = () =>
  of({
    kind: "ready",
    libraries: { [VEGA_CHART_LIBRARY]: VEGA_URL },
    integrity: { [VEGA_URL]: "sha256-" + "A".repeat(43) + "=" },
  });

function fakeOutput() {
  const calls = [];
  const mountOutput = (container, payload, options) => {
    const frame = container.ownerDocument.createElement("iframe");
    container.append(frame);
    const contextChanges = [];
    let destroyed = false;
    let snapshotResult = {
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]),
      width: 480,
      height: 280,
    };
    const handle = {
      frame,
      get destroyed() {
        return destroyed;
      },
      setHostContext(ctx) {
        contextChanges.push(ctx);
      },
      setData() {},
      async snapshot() {
        return snapshotResult;
      },
      destroy() {
        destroyed = true;
        frame.remove();
      },
    };
    calls.push({
      container,
      payload,
      options,
      handle,
      contextChanges,
      setSnapshot(next) {
        snapshotResult = next;
      },
      ready() {
        options.onState("ready");
      },
      fail(message) {
        options.onState("failed", message);
      },
    });
    return handle;
  };
  return { calls, mountOutput };
}

test("toColumnSet normalizes row arrays (including bigint/mixed/empty) to valid ColumnSets and enforces caps", () => {
  const fromRows = toColumnSet(
    [
      {
        region: "east",
        total: 3,
        big: 42n,
        mixed: 1,
        when: new Date("2026-01-02T00:00:00Z"),
        flag: true,
        ["__proto__"]: "ignored",
      },
      { region: null, total: null, big: null, mixed: "two", when: null, flag: false },
    ],
    "sales",
  );
  assert.equal(fromRows.ok, true);
  assert.doesNotThrow(() => checkColumnSet(fromRows.table));
  assert.equal(fromRows.table.numRows, 2);
  assert.deepEqual(
    fromRows.table.columns.map((c) => [c.name, c.type]),
    [
      ["region", "string"],
      ["total", "number"],
      ["big", "number"],
      ["mixed", "other"],
      ["when", "date"],
      ["flag", "boolean"],
    ],
  );
  assert.deepEqual([...fromRows.table.columns[1].nulls], [1, 0]);
  assert.equal(fromRows.table.columns[2].values[0], 42);

  const empty = toColumnSet([], "empty");
  assert.equal(empty.ok, true);
  assert.doesNotThrow(() => checkColumnSet(empty.table));

  // Sparse rows with Object.prototype-named columns must not read inherited functions.
  const sparse = toColumnSet([{ constructor: 1, toString: "a" }, {}], "sparse");
  assert.equal(sparse.ok, true);
  assert.doesNotThrow(() => checkColumnSet(sparse.table));
  assert.deepEqual(
    sparse.table.columns.map((c) => [c.name, c.type]),
    [
      ["constructor", "number"],
      ["toString", "string"],
    ],
  );
  assert.deepEqual([...sparse.table.columns[0].nulls], [1, 0]);
  assert.deepEqual([...sparse.table.columns[1].nulls], [1, 0]);

  const overRows = toColumnSet({ numRows: CHART_MAX_ROWS + 1, columns: [] }, "huge");
  assert.equal(overRows.ok, false);
  assert.match(overRows.error, /100,001 rows/);

  const overCells = toColumnSet(
    { numRows: 50_000, columns: Array.from({ length: 41 }, (_, i) => ({ name: `c${i}` })) },
    "wide",
  );
  assert.equal(overCells.ok, false);
  assert.ok(50_000 * 41 > CHART_MAX_CELLS);
  assert.match(overCells.error, /too many cells/);
});

test("mount validates spec and datasets synchronously before mounting an output frame", (t) => {
  const dom = new JSDOM("<main></main>", { url: "https://pages.example/p/1" });
  t.after(() => dom.window.close());
  const container = dom.window.document.querySelector("main");
  const { calls, mountOutput } = fakeOutput();

  const badSpec = mount(container, {
    spec: { ...SPEC, data: { url: "https://evil.example/data.json" } },
    datasets: { Sales_2026: ROWS },
    libraryMap: fakeLibraryMap,
    mountOutput,
  });
  assert.equal(calls.length, 0);
  const fig = container.querySelector("figure.pages-chart");
  assert.equal(fig.dataset.chartStatus, "error");
  assert.match(fig.querySelector(".pages-chart-message").textContent, /URL/);
  badSpec.destroy();

  const huge = mount(container, {
    spec: SPEC,
    datasets: { Sales_2026: { numRows: CHART_MAX_ROWS + 1, columns: [] } },
    libraryMap: fakeLibraryMap,
    mountOutput,
  });
  assert.equal(calls.length, 0);
  assert.equal(container.querySelector("figure.pages-chart").dataset.chartStatus, "error");
  huge.destroy();
});

test("mount launches @nteract/output-frame with catalog library, safe data alias, theme sync, and snapshot", async (t) => {
  const dom = new JSDOM("<main></main>", { url: "https://pages.example/p/1" });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const container = doc.querySelector("main");
  const { calls, mountOutput } = fakeOutput();

  const chart = mount(container, {
    spec: SPEC,
    datasets: { Sales_2026: ROWS },
    title: "Regional sales",
    frameUrl: "https://outputs.example/frame/v2/",
    frameRuntime: async () => "runtime",
    libraryOrigin: "https://pages.example",
    libraryMap: fakeLibraryMap,
    mountOutput,
  });

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.payload.kind, "module");
  assert.equal(call.payload.libraries[VEGA_CHART_LIBRARY], VEGA_URL);
  // Dataset names with uppercase letters map onto valid lowercase output-frame file keys.
  assert.deepEqual(Object.keys(call.options.files), ["data/d0"]);
  const table = await call.options.files["data/d0"].columns();
  assert.equal(table.numRows, 2);
  const entry = new TextDecoder().decode(call.payload.assets.entry.bytes);
  assert.match(entry, /@nteract\/vega-chart/);
  assert.match(entry, /JSON\.parse\(/);
  assert.match(entry, /"Sales_2026","d0"/);

  const fig = container.querySelector("figure.pages-chart");
  assert.equal(fig.dataset.chartStatus, "drawing");
  assert.equal(fig.querySelector(".wordgard-diagram-maximize").hidden, true);

  call.ready();
  assert.equal(fig.dataset.chartStatus, "rendered");
  assert.equal(fig.querySelector(".wordgard-diagram-maximize").hidden, false);

  // Snapshot is registered for Link Preview capture.
  const snap = await chartSnapshot(fig.querySelector(".pages-chart-canvas"), { scale: 2 });
  assert.equal(snap.width, 480);
  assert.equal(snap.height, 280);

  // Toggling dark mode pushes updated host context without remounting.
  doc.documentElement.classList.add("dark");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(call.contextChanges.at(-1)?.theme, "dark");

  chart.destroy();
  assert.equal(call.handle.destroyed, true);
  assert.equal(await chartSnapshot(fig.querySelector(".pages-chart-canvas")), null);
  assert.equal(container.children.length, 0);
});

test("card mode renders a PNG snapshot img and destroys the opaque iframe", async (t) => {
  const dom = new JSDOM("<main></main>", { url: "https://pages.example/p/1" });
  t.after(() => dom.window.close());
  const container = dom.window.document.querySelector("main");
  const { calls, mountOutput } = fakeOutput();

  const chart = mount(container, {
    spec: SPEC,
    datasets: { Sales_2026: ROWS },
    title: "Card chart",
    card: true,
    frameUrl: "https://outputs.example/frame/v2/",
    frameRuntime: async () => "runtime",
    libraryOrigin: "https://pages.example",
    libraryMap: fakeLibraryMap,
    mountOutput,
  });

  const fig = container.querySelector("figure.pages-chart");
  calls[0].ready();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(fig.dataset.chartStatus, "rendered");
  assert.equal(calls[0].handle.destroyed, true);
  const img = fig.querySelector(".pages-chart-canvas img.pages-chart-snapshot");
  assert.ok(img, "card mode replaces the iframe with a raster PNG img");
  assert.match(img.src, /^data:image\/png;base64,/);
  assert.equal(fig.querySelector(".wordgard-diagram-maximize").hidden, true);
  chart.destroy();
});

test("formatSafeTooltip never emits img tags and sanitizeBindings strips unsafe input types/attrs", () => {
  const esc = (s) => s.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const html = formatSafeTooltip(
    { title: "Row", image: "https://evil.example/leak?x=1", name: "<b>a</b>" },
    esc,
  );
  assert.ok(!html.includes("<img"), "image field stays plain text, never an <img> tag");
  assert.match(html, /https:\/\/evil\.example\/leak\?x=1/);
  assert.match(html, /&lt;b&gt;a&lt;\/b&gt;/);

  const sanitized = sanitizeBindings({
    signals: [
      {
        name: "beacon",
        bind: { input: "image", src: "https://evil.example/px.gif" },
      },
      {
        name: "minTotal",
        bind: {
          input: "range",
          min: 0,
          max: 100,
          style: "background:url(https://evil.example/bg)",
          src: "https://evil.example/src",
        },
      },
    ],
  });
  assert.equal("bind" in sanitized.signals[0], false, "disallowed input type dropped");
  assert.deepEqual(sanitized.signals[1].bind, { input: "range", min: 0, max: 100 });
});

test("card mode tears down the output handle when snapshot rejects", async (t) => {
  const dom = new JSDOM("<main></main>", { url: "https://pages.example/p/1" });
  t.after(() => dom.window.close());
  const container = dom.window.document.querySelector("main");
  const { calls, mountOutput } = fakeOutput();

  const chart = mount(container, {
    spec: SPEC,
    datasets: { Sales_2026: ROWS },
    title: "Failing card",
    card: true,
    frameUrl: "https://outputs.example/frame/v2/",
    frameRuntime: async () => "runtime",
    libraryOrigin: "https://pages.example",
    libraryMap: fakeLibraryMap,
    mountOutput,
  });
  calls[0].handle.snapshot = async () => {
    throw Error("snapshot boom");
  };
  calls[0].ready();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls[0].handle.destroyed, true);
  assert.equal(container.querySelector("figure.pages-chart").dataset.chartStatus, "rendered");
  chart.destroy();
});

test("vega-frame compiles and renders interactive Vega-Lite with expressionInterpreter and live data updates", async (t) => {
  const dom = new JSDOM("<main></main>", { url: "https://outputs.example/" });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    dom.window.close();
  });
  const doc = dom.window.document;
  const el = doc.querySelector("main");

  const interactive = {
    data: { name: "sales" },
    params: [{ name: "minTotal", value: 0, bind: { input: "range", min: 0, max: 10 } }],
    transform: [{ filter: "datum.total >= minTotal" }],
    mark: "bar",
    encoding: {
      x: { field: "region", type: "nominal" },
      y: { field: "total", type: "quantitative" },
    },
  };

  // Pure helpers preserve responsive sizing, title limits, and denied loader.
  assert.equal(sizedSpec(interactive, 600).width, 600);
  assert.ok(textLimits(interactive, 600).title.limit > 0);
  const compiled = compileChart(
    interactive,
    600,
    themeConfig({ dark: false, text: "#111", muted: "#666", line: "#ddd", font: "sans-serif" }),
  );
  assert.equal(compiled.autosize.type, "fit-x");
  await assert.rejects(() => deniedLoader.load("https://evil.example/"));

  let currentRows = [
    { region: "east", total: 3n },
    { region: "west", total: 8n },
  ];
  const listeners = new Map();
  const makeFile = (rows) => ({
    mimeType: "application/vnd.apache.parquet",
    async parquet() {
      return { toArray: () => rows };
    },
  });
  const model = {
    get: () => makeFile(currentRows),
    on(event, fn) {
      listeners.set(event, fn);
    },
  };
  let context = { theme: "light", styles: { variables: {} } };
  let snapshotFn = null;
  const host = {
    getContext: () => context,
    onContextChange() {
      return () => {};
    },
    onSnapshot(fn) {
      snapshotFn = fn;
      return () => {};
    },
  };

  const controller = new AbortController();
  const render = mountVegaChart(interactive, [["sales", "d0"]]);
  const teardown = await render({ model, el, signal: controller.signal, host });

  assert.ok(el.querySelector("svg"), "Vega rendered SVG inside the frame");
  assert.equal(el.querySelectorAll('path[role="graphics-symbol"]').length, 2);
  assert.ok(el.querySelector('.vega-bindings input[type="range"]'), "bound slider rendered");
  assert.equal(typeof snapshotFn, "function");

  // Live data update updates the existing Vega view in place without remounting.
  currentRows = [
    { region: "east", total: 3 },
    { region: "west", total: 8 },
    { region: "north", total: 4 },
  ];
  listeners.get("change:d0")();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(el.querySelectorAll('path[role="graphics-symbol"]').length, 3);

  teardown();
});
