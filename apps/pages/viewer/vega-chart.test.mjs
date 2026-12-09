// Unit tests for the @nteract/output-frame Vega-Lite chart host adapter
// (viewer/vega-chart.ts) and the frame-side interactive Vega-Lite renderer
// (viewer/vega-frame.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { of } from "rxjs";
import { checkColumnSet } from "@nteract/output-frame/column-set";
import { CHART_MAX_CELLS, CHART_MAX_ROWS } from "../shared/chart-spec.ts";
import { VEGA_CHART_LIBRARY } from "../shared/widget-imports.ts";
import { chartSnapshot, mount, toColumnSet } from "./vega-chart.ts";
import {
  checkLayoutCollapse,
  cleanItem,
  compileChart,
  deniedLoader,
  buildTooltipContent,
  formatSafeTooltip,
  installCursorGuard,
  mountVegaChart,
  safePaint,
  sanitizeBindings,
  sizedSpec,
  textLimits,
  themeConfig,
} from "./vega-frame.ts";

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

  const overCols = toColumnSet(
    { numRows: 1, columns: Array.from({ length: 257 }, (_, i) => ({ name: `c${i}` })) },
    "tooWide",
  );
  assert.equal(overCols.ok, false);
  assert.match(overCols.error, /257 columns/);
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
        name: "noInput",
        bind: { element: "head" },
      },
      {
        name: "cursor",
        update: "'ur' + 'l(https://evil.example/c), auto'",
      },
      {
        name: "minTotal",
        bind: {
          input: "range",
          min: 0,
          max: 100,
          element: "body",
          style: "background:url(https://evil.example/bg)",
          src: "https://evil.example/src",
        },
      },
    ],
    marks: [
      {
        type: "group",
        signals: [
          { name: "cursor", value: "url(https://evil.example/nested), auto" },
          { name: "nested", bind: { input: "range", min: 1, element: "style" } },
        ],
      },
    ],
    config: {
      signals: [
        { name: "cursor", update: "'ur' + 'l(https://evil.example/cfg), auto'" },
        { name: "cfgBeacon", bind: { input: "image", src: "https://evil.example/px.gif" } },
        { name: "cfgRange", bind: { input: "range", min: 0, element: "body" } },
      ],
    },
  });
  assert.equal(
    sanitized.signals.some((s) => s.name === "cursor"),
    false,
    "user cursor signal stripped",
  );
  assert.equal("bind" in sanitized.signals[0], false, "disallowed input type dropped");
  assert.equal("bind" in sanitized.signals[1], false, "bind without input type dropped");
  assert.deepEqual(sanitized.signals[2].bind, { input: "range", min: 0, max: 100 });
  assert.equal(
    sanitized.marks[0].signals.some((s) => s.name === "cursor"),
    false,
    "nested cursor signal stripped",
  );
  assert.deepEqual(sanitized.marks[0].signals[0].bind, { input: "range", min: 1 });
  assert.equal(
    sanitized.config.signals.some((s) => s.name === "cursor"),
    false,
    "config cursor signal stripped",
  );
  assert.equal("bind" in sanitized.config.signals[0], false, "config disallowed bind dropped");
  assert.deepEqual(sanitized.config.signals[1].bind, { input: "range", min: 0 });
  // Single-object config.signals (which vega-parser wraps via array()) is also sanitized.
  const singleConfig = sanitizeBindings({
    config: { signals: { name: "cursor", value: "url(https://evil.example/s), auto" } },
  });
  assert.deepEqual(singleConfig.config.signals, []);
});

test("formatSafeTooltip handles Date, BigInt, cyclic/null-proto objects, and caps rows/text", () => {
  const esc = (s) => s.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const when = new Date("2026-06-01T12:00:00.000Z");
  assert.equal(formatSafeTooltip(when, esc), "2026-06-01T12:00:00.000Z");
  assert.equal(formatSafeTooltip(new Date(Number.NaN), esc), "Invalid date");

  const cyclic = { label: "loop" };
  cyclic.self = cyclic;
  const nullProto = Object.create(null);
  nullProto.k = "v";
  const recordHtml = formatSafeTooltip(
    {
      title: nullProto,
      when,
      big: { count: 9007199254740993n },
      cyclic,
      long: "x".repeat(600),
    },
    esc,
  );
  assert.match(recordHtml, /2026-06-01T12:00:00\.000Z/);
  assert.match(recordHtml, /9007199254740993/);
  assert.match(recordHtml, /\[Value\]/);
  assert.ok(recordHtml.includes("…"));

  const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, i]));
  const wideHtml = formatSafeTooltip(wide, esc);
  assert.match(wideHtml, /more fields/);
  assert.equal(wideHtml.includes("f49"), false);

  assert.equal(buildTooltipContent(null), null);
  assert.equal(buildTooltipContent(""), null);
  assert.deepEqual(buildTooltipContent("plain"), { text: "plain" });
  const structured = buildTooltipContent({ title: "Task", Errors: 2, Wall: "75.1s" });
  assert.deepEqual(structured, {
    title: "Task",
    rows: [
      { key: "Errors", value: "2" },
      { key: "Wall", value: "75.1s" },
    ],
  });
});

test("cleanItem and PagesSVGRenderer strip CSS url(), unsafe cursors, and bad paint values", async (t) => {
  const item = {
    fill: "url(https://evil.example/fill)",
    stroke: "url(#external)",
    font: "u\\72l(https://evil.example/font)",
    blend: "url(https://evil.example/blend)",
    cursor: "url(https://evil.example/cur), pointer",
  };
  cleanItem(item);
  assert.equal(item.fill, null);
  assert.equal(item.stroke, null);
  assert.equal(item.font, null);
  assert.equal(item.blend, null);
  assert.equal(item.cursor, null);

  assert.equal(safePaint("#2a78d6"), "#2a78d6");
  assert.equal(safePaint("url(https://evil.example/x)"), null);
  const grad = safePaint({
    gradient: "linear",
    stops: [{ offset: 0, color: "url(https://evil.example/s)" }],
  });
  assert.equal(grad.stops[0].color, "transparent");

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
  const el = dom.window.document.querySelector("main");
  const hostileSpec = {
    data: { name: "d" },
    params: [{ name: "cursor", expr: "'ur' + 'l(https://evil.example/c), auto'" }],
    mark: { type: "bar", cursor: "url(https://evil.example/m), pointer" },
    encoding: {
      x: { field: "k", type: "nominal" },
      y: { field: "v", type: "quantitative" },
      fill: { field: "paint", type: "nominal", scale: null },
    },
  };
  const model = {
    get: () => ({
      mimeType: "application/vnd.apache.parquet",
      async parquet() {
        return {
          toArray: () => [{ k: "a", v: 5, paint: "url(https://evil.example/paint)" }],
        };
      },
    }),
    on() {},
  };
  const host = {
    getContext: () => ({ theme: "light", styles: { variables: {} } }),
    onContextChange: () => () => {},
    onSnapshot: () => () => {},
  };
  const teardown = await mountVegaChart(hostileSpec, [["d", "d0"]])({
    model,
    el,
    signal: new AbortController().signal,
    host,
  });
  const bar = el.querySelector('path[role="graphics-symbol"]');
  assert.ok(bar, "chart still renders");
  assert.equal(bar.getAttribute("fill"), null, "unsafe fill url() stripped");
  assert.equal(bar.getAttribute("stroke"), null, "unsafe stroke stripped");
  for (const node of el.querySelectorAll("*")) {
    for (const attr of ["fill", "stroke", "style", "href", "xlink:href", "font-family"]) {
      const val = node.getAttribute(attr);
      assert.equal(Boolean(val && /evil\.example/i.test(val)), false, `no hostile URL in ${attr}`);
    }
  }
  assert.equal(dom.window.document.body.style.cursor, "");
  assert.equal(el.querySelector(".pages-vega-root").style.cursor, "default");
  // Verify installCursorGuard's dataflow operator ranks *after* Vega's own
  // setCursor writer by pulsing both an unsafe url() and an allowed cursor.
  const vegaMod = await import("vega");
  const { expressionInterpreter } = await import("vega-interpreter");
  const pulseRoot = dom.window.document.createElement("div");
  dom.window.document.body.append(pulseRoot);
  const pulseView = new vegaMod.View(vegaMod.parse({}, null, { ast: true }), {
    expr: expressionInterpreter,
    loader: deniedLoader,
    renderer: "svg",
    container: pulseRoot,
  });
  installCursorGuard(pulseView, pulseRoot);
  await pulseView.runAsync();
  pulseView.signal("cursor", { user: "default", item: "pointer" });
  await pulseView.runAsync();
  assert.equal(pulseRoot.style.cursor, "pointer", "allowed cursor stays");
  pulseView.signal("cursor", { user: "default", item: "url(https://evil.example/x), auto" });
  await pulseView.runAsync();
  assert.equal(pulseRoot.style.cursor, "", "unsafe cursor cleared after setCursor");
  assert.equal(dom.window.document.body.style.cursor, "", "body cursor untouched");
  pulseView.finalize();
  pulseRoot.remove();
  teardown();
});

test("mountVegaChart applies a theme change that arrives during initial draw and falls back on color-mix tokens", async (t) => {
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
  const el = dom.window.document.querySelector("main");
  let context = {
    theme: "light",
    styles: {
      variables: {
        "--muted-foreground": "color-mix(in srgb, CanvasText 65%, Canvas)",
        "--border": "color-mix(in srgb, CanvasText 18%, Canvas)",
      },
    },
  };
  let settled = false;
  let firedWhileDrawing = false;
  const model = {
    get: () => ({
      mimeType: "application/vnd.apache.parquet",
      async parquet() {
        return { toArray: () => [{ region: "east", total: 3 }] };
      },
    }),
    on() {},
  };
  const host = {
    getContext: () => context,
    onContextChange(fn) {
      // Fire synchronously on the next microtask while initial draw()'s
      // view.runAsync() is still pending (before render() resolves).
      queueMicrotask(() => {
        firedWhileDrawing = !settled;
        context = {
          theme: "dark",
          styles: {
            variables: {
              "--muted-foreground": "color-mix(in srgb, CanvasText 65%, Canvas)",
              "--border": "color-mix(in srgb, CanvasText 18%, Canvas)",
            },
          },
        };
        fn(context);
      });
      return () => {};
    },
    onSnapshot: () => () => {},
  };
  const teardown = await mountVegaChart(
    {
      data: { name: "sales" },
      mark: "bar",
      encoding: {
        x: { field: "region", type: "nominal" },
        y: { field: "total", type: "quantitative" },
      },
    },
    [["sales", "d0"]],
  )({ model, el, signal: new AbortController().signal, host });
  settled = true;
  assert.equal(firedWhileDrawing, true, "theme change fired before initial draw finished");
  const bar = el.querySelector('path[role="graphics-symbol"]');
  assert.equal(bar.getAttribute("fill"), "#3987e5", "redrew with dark palette");
  const axisLabel = el.querySelector(".role-axis-label text");
  assert.equal(axisLabel.getAttribute("fill"), "#9ca3af", "color-mix fell back to dark hex");
  teardown();
});

test("card mode tears down the output handle and shows error status when snapshot rejects or returns null", async (t) => {
  const dom = new JSDOM("<main></main>", { url: "https://pages.example/p/1" });
  t.after(() => dom.window.close());
  const container = dom.window.document.querySelector("main");
  const { calls, mountOutput } = fakeOutput();

  const rejecting = mount(container, {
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
  assert.equal(container.querySelector("figure.pages-chart").dataset.chartStatus, "error");
  rejecting.destroy();

  const emptySnap = mount(container, {
    spec: SPEC,
    datasets: { Sales_2026: ROWS },
    title: "Null card",
    card: true,
    frameUrl: "https://outputs.example/frame/v2/",
    frameRuntime: async () => "runtime",
    libraryOrigin: "https://pages.example",
    libraryMap: fakeLibraryMap,
    mountOutput,
  });
  calls[1].setSnapshot(null);
  calls[1].ready();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls[1].handle.destroyed, true);
  assert.equal(container.querySelector("figure.pages-chart").dataset.chartStatus, "error");
  emptySnap.destroy();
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

test("compileChart clips truncated quantitative domains so horizontal bars, lines, and layered text do not collapse fit-x", async () => {
  const vega = await import("vega");
  const { expressionInterpreter } = await import("vega-interpreter");
  const theme = { dark: false, text: "#111", muted: "#666", line: "#ddd", font: "sans-serif" };

  const cases = [
    [
      "horizontal bar with truncated domain and cornerRadiusEnd",
      {
        $schema: "https://vega.github.io/schema/vega-lite/v5.json",
        width: 620,
        height: 340,
        data: {
          values: [
            { model: "gemini-4-neon (low)", family: "Google", v2: 0.948 },
            { model: "claude-opus-5.5", family: "Anthropic", v2: 0.942 },
            { model: "pinkling-2-small-v10-grpo (med)", family: "Pinkling v10", v2: 0.915 },
          ],
        },
        mark: { type: "bar", cornerRadiusEnd: 4 },
        encoding: {
          x: { field: "v2", type: "quantitative", scale: { domain: [0.6, 1.0] } },
          y: { field: "model", type: "nominal" },
          color: { field: "family", type: "nominal", legend: { orient: "top", title: null } },
        },
      },
    ],
    [
      "horizontal bar with domainMin and point selection",
      {
        width: 500,
        height: 150,
        data: {
          values: [
            { m: "alpha", v: 0.9 },
            { m: "beta", v: 0.8 },
          ],
        },
        params: [{ name: "pick", select: "point" }],
        mark: "bar",
        encoding: {
          x: { field: "v", type: "quantitative", scale: { domainMin: 0.6 } },
          y: { field: "m", type: "nominal" },
          opacity: { condition: { param: "pick", value: 1 }, value: 0.3 },
        },
      },
    ],
    [
      "layered bar + text with truncated domain",
      {
        width: 620,
        height: 200,
        data: {
          values: [
            { model: "alpha", v2: 0.98, lbl: "0.980" },
            { model: "beta", v2: 0.85, lbl: "0.850" },
          ],
        },
        encoding: { y: { field: "model", type: "nominal" } },
        layer: [
          {
            mark: { type: "bar", cornerRadiusEnd: 4 },
            encoding: { x: { field: "v2", type: "quantitative", scale: { domain: [0.6, 1.0] } } },
          },
          {
            mark: { type: "text", align: "left", dx: 4 },
            encoding: { x: { field: "v2", type: "quantitative" }, text: { field: "lbl" } },
          },
        ],
      },
    ],
    [
      "line with out-of-domain data",
      {
        width: 620,
        height: 200,
        data: {
          values: [
            { x: 0, y: 1 },
            { x: 10, y: 2 },
            { x: 15, y: 5 },
            { x: 20, y: 4 },
          ],
        },
        mark: "line",
        encoding: {
          x: { field: "x", type: "quantitative", scale: { domain: [10, 20] } },
          y: { field: "y", type: "quantitative" },
        },
      },
    ],
    [
      "horizontal bar with explicit autosize fit-x and truncated domain",
      {
        width: 500,
        height: 150,
        autosize: "fit-x",
        data: {
          values: [
            { m: "alpha", v: 0.9 },
            { m: "beta", v: 0.8 },
          ],
        },
        mark: { type: "bar", cornerRadiusEnd: 4 },
        encoding: {
          x: { field: "v", type: "quantitative", scale: { domain: [0.6, 1.0] } },
          y: { field: "m", type: "nominal" },
        },
      },
    ],
    [
      "point with interval brush and truncated domain",
      {
        width: 500,
        height: 150,
        data: {
          values: [
            { x: 0, y: 1 },
            { x: 12, y: 2 },
            { x: 18, y: 5 },
          ],
        },
        params: [{ name: "brush", select: "interval" }],
        mark: "point",
        encoding: {
          x: { field: "x", type: "quantitative", scale: { domain: [10, 20] } },
          y: { field: "y", type: "quantitative" },
        },
      },
    ],
  ];

  for (const [label, spec] of cases) {
    const compiled = compileChart(spec, 640, themeConfig(theme, textLimits(spec, 640)));
    const view = new vega.View(vega.parse(compiled, undefined, { ast: true }), {
      expr: expressionInterpreter,
      renderer: "none",
    });
    await view.runAsync();
    assert.ok(view.width() > 100, `${label}: expected positive plot width, got ${view.width()}`);
    assert.ok(
      view.origin()[0] < spec.width,
      `${label}: expected origin inside viewBox, got ${view.origin()[0]}`,
    );
    assert.doesNotThrow(() => checkLayoutCollapse(compiled, view), label);
    if (spec.params?.some((p) => p.select === "interval")) {
      const brushMarks = (compiled.marks ?? []).filter(
        (m) =>
          typeof m.name === "string" && (m.name.endsWith("_brush") || m.name.endsWith("_brush_bg")),
      );
      assert.equal(brushMarks.length, 2, `${label}: expected brush overlay marks preserved`);
    }
    if (spec.layer) {
      const textMarks = (compiled.marks ?? []).filter((m) => m.type === "text");
      assert.equal(textMarks.length, 1, `${label}: expected text layer mark`);
      assert.equal(textMarks[0].clip, undefined, `${label}: text mark should stay unclipped`);
    }
    view.finalize();
  }
});

test("mountVegaChart fails with an error instead of reporting ready when fit-x collapses to zero width", async (t) => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://pages.test/",
  });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    SVGElement: globalThis.SVGElement,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
  });

  const el = dom.window.document.getElementById("root");
  el.getBoundingClientRect = () => ({
    width: 600,
    height: 300,
    top: 0,
    left: 0,
    right: 600,
    bottom: 300,
  });

  const collapsedSpec = {
    width: 40,
    height: 120,
    data: { values: [{ category: "very long category label that exceeds 40px", value: 10 }] },
    mark: "bar",
    encoding: {
      x: { field: "value", type: "quantitative" },
      y: { field: "category", type: "nominal" },
    },
  };
  const model = { get: () => null, on() {} };
  const host = {
    getContext: () => ({ theme: "light", styles: { variables: {} } }),
    onContextChange: () => () => {},
  };

  await assert.rejects(
    () =>
      mountVegaChart(collapsedSpec)({
        model,
        el,
        signal: new AbortController().signal,
        host,
      }),
    /collapsed to 0px width/,
  );
});

test("checkLayoutCollapse ignores composite specs whose top-level width/height are zero", async () => {
  const vega = await import("vega");
  const { expressionInterpreter } = await import("vega-interpreter");
  const theme = { dark: false, text: "#111", muted: "#666", line: "#ddd", font: "sans-serif" };
  const composite = {
    data: {
      values: [
        { g: "g1", a: "x", b: 1 },
        { g: "g2", a: "y", b: 2 },
      ],
    },
    mark: "bar",
    encoding: {
      column: { field: "g", type: "nominal" },
      x: { field: "a", type: "nominal" },
      y: { field: "b", type: "quantitative" },
    },
  };
  const compiled = compileChart(composite, 640, themeConfig(theme, textLimits(composite, 640)));
  const view = new vega.View(vega.parse(compiled, undefined, { ast: true }), {
    expr: expressionInterpreter,
    renderer: "none",
  });
  await view.runAsync();
  assert.doesNotThrow(() => checkLayoutCollapse(compiled, view));
  view.finalize();
});

test("themeConfig applies theme text and rule colors for dark mode readability", () => {
  const dark = themeConfig({
    dark: true,
    text: "#f3f4f6",
    muted: "#9ca3af",
    line: "#374151",
    font: "sans-serif",
  });
  assert.equal(dark.text.fill, "#f3f4f6");
  assert.equal(dark.rule.color, "#9ca3af");
});

test("mountVegaChart rejects when Vega logs a dataflow runtime error such as an invalid format specifier", async (t) => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://pages.test/",
  });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    SVGElement: globalThis.SVGElement,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
  });

  const el = dom.window.document.getElementById("root");
  el.getBoundingClientRect = () => ({
    width: 600,
    height: 300,
    top: 0,
    left: 0,
    right: 600,
    bottom: 300,
  });

  const badFormatSpec = {
    width: 560,
    height: 190,
    data: {
      values: [
        { millions: 4.34, stage: "Unaudited Actual", year: "Jun 2024" },
        { millions: 0.5, stage: "Sep Budget Proj", year: "Jun 2027" },
      ],
    },
    encoding: {
      x: { field: "year", type: "ordinal" },
      y: { field: "millions", type: "quantitative", scale: { domain: [0, 5] } },
    },
    layer: [
      { mark: "bar" },
      {
        mark: "text",
        encoding: {
          text: { field: "millions", format: "$.2fM", type: "quantitative" },
        },
      },
    ],
  };
  const model = { get: () => null, on() {} };
  const host = {
    getContext: () => ({ theme: "light", styles: { variables: {} } }),
    onContextChange: () => () => {},
  };

  await assert.rejects(
    () =>
      mountVegaChart(badFormatSpec)({
        model,
        el,
        signal: new AbortController().signal,
        host,
      }),
    /invalid format: \$\.2fM/,
  );
});
