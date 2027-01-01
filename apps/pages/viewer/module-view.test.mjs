// An executable view loads only what its own record binds. A Page source is
// data to the view whatever its id, so a source named widget-imports is read
// by nothing and listed like any other source.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";
import { withModulePreloads } from "../scripts/viewer-chunks.mjs";
import { BehaviorSubject, of } from "rxjs";
import { channelStateKey, viewStateKey } from "../shared/view-state.ts";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { readView, setView, viewGenesis } from "../model/view-doc.ts";
import { imageAssetUrl } from "../shared/image-assets.ts";
import { anywidgetPlan, mount, planChange } from "./module-view.ts";
import { createLocalViewState } from "./local-view-state.ts";
import { mount as mountViewOutput } from "./view-output.ts";
import { forgetLibraryMaps, libraryMap$, sha256Integrity } from "./library-catalog.ts";
import { PageSourceStore } from "./page-source-store.ts";
import { projectSourcesPanel } from "./sources-panel-store.ts";
import { sourceLine } from "./source-line.ts";
import { parquetColumns } from "./parquet-columns.ts";
import { csvArrow as convertCsv } from "./csv-arrow.ts";
import { parquetFixture } from "../test/parquet-fixture.mjs";

// The CSV converter, as a source store loads it.
const csvArrow = async () => convertCsv;

const PAGE = "33333333-3333-4333-8333-333333333333";
const by = { principal: "account:test", displayName: "Test", driver: "Agent" };
// A loopback output host.
const FRAME = "http://127.0.0.1:9896/frame/v2/";
const encoder = new TextEncoder();
const sha256 = async (bytes) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");

const entry = encoder.encode("export default { render() {} };");
const entryId = await sha256(entry);
const moduleBytes = encoder.encode("export const injected = true;");
const moduleId = await sha256(moduleBytes);
const declaration = encoder.encode(
  JSON.stringify({
    catalog: "standard",
    catalog_revision: "e".repeat(64),
    imports: ["react"],
    modules: [{ name: "injected", source_id: "entry", revision: "1", asset_id: moduleId }],
  }),
);
const declarationId = await sha256(declaration);
// An entry that imports one of the host's libraries.
const plot = encoder.encode('import * as d3 from "d3";\nexport default { render() {} };');
const plotId = await sha256(plot);
const assets = new Map([
  [entryId, { bytes: entry, media_type: "text/javascript" }],
  [plotId, { bytes: plot, media_type: "text/javascript" }],
  [moduleId, { bytes: moduleBytes, media_type: "text/javascript" }],
  [declarationId, { bytes: declaration, media_type: "application/octet-stream" }],
]);

const sourcesDoc = A.change(sourcesGenesis(PAGE), (draft) =>
  setSources(
    draft,
    [
      {
        op: "set_source",
        source_id: "entry",
        name: "Entry",
        source_revision: null,
        asset_id: entryId,
      },
      {
        op: "set_source",
        source_id: "widget-imports",
        name: "Imports",
        source_revision: null,
        asset_id: declarationId,
      },
      {
        op: "set_source",
        source_id: "plot",
        name: "Plot",
        source_revision: null,
        asset_id: plotId,
      },
    ],
    { by, mediaTypes: new Map([...assets].map(([id, asset]) => [id, asset.media_type])) },
  ),
);

function viewRecord(catalogRevision, entrySource = "entry") {
  const doc = A.change(viewGenesis("44444444-4444-4444-8444-444444444444"), (draft) =>
    setView(
      draft,
      {
        op: "set_view",
        view_id: "daily",
        title: "Daily",
        view_type: "module",
        module: { source_id: entrySource },
        view_revision: null,
      },
      { sourcesDoc, by, catalogRevision },
    ),
  );
  return readView(doc, "daily");
}

async function mountView(view, { libraryMap, head = "" } = {}) {
  const { window } = new JSDOM(`<!doctype html><head>${head}</head><body></body>`, {
    url: "https://pages.tailnet.example/",
  });
  const requested = [];
  const request = async (url) => {
    requested.push(url);
    const id = url.split("/").at(-1);
    const asset = assets.get(id);
    if (!asset) return new Response(null, { status: 404 });
    return new Response(asset.bytes, { headers: { "content-type": asset.media_type } });
  };
  const sources = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(sourcesDoc),
    request,
  });
  let mounted;
  const settled = new Promise((resolve) => {
    mounted = mount(window.document.body, {
      view$: of({ status: "ready", view }),
      sources,
      frameUrl: FRAME,
      theme: { subscribe: () => () => {}, getSnapshot: () => ({ resolved: "light" }) },
      ...(libraryMap && { libraryMap }),
      mountOutput(_container, payload, options) {
        resolve({ payload, frameUrl: options.frameUrl, libraryOrigin: options.libraryOrigin });
        return { destroy() {}, setHostContext() {} };
      },
    });
    const root = window.document.querySelector(".pages-anywidget-view");
    new window.MutationObserver(() => {
      if (root.dataset.outputState === "failed")
        resolve({ failed: root.querySelector("p").textContent });
    }).observe(root, { attributes: true, subtree: true, childList: true });
  });
  const result = await settled;
  mounted.destroy();
  sources.destroy();
  return { ...result, requested };
}

test("a source named widget-imports is an ordinary source an executable view never loads", async () => {
  const declarationUrl = imageAssetUrl(PAGE, declarationId);
  const moduleUrl = imageAssetUrl(PAGE, moduleId);
  // The library map comes from the library step (libraryMap), never a Page
  // source.
  const pinned = { react: `https://pages.example/catalog/${"a".repeat(64)}/react.js` };
  for (const catalog of [null, "a".repeat(64)]) {
    const view = viewRecord(catalog);
    assert.equal(view.catalog_revision, catalog ?? undefined);
    const asked = [];
    const mounted = await mountView(view, {
      libraryMap: (revision) => {
        asked.push(revision);
        return of({ kind: "ready", libraries: revision ? pinned : undefined });
      },
    });
    assert.equal(mounted.failed, undefined, mounted.failed);
    assert.deepEqual(asked, [catalog]);
    assert.deepEqual(mounted.requested, [imageAssetUrl(PAGE, entryId)]);
    assert.ok(!mounted.requested.includes(declarationUrl));
    assert.ok(!mounted.requested.includes(moduleUrl));
    assert.equal(mounted.payload.imports, undefined);
    assert.deepEqual(mounted.payload.libraries, catalog ? pinned : undefined);
    // The frame URL is the configured bootstrap, with no catalog in it.
    assert.equal(mounted.frameUrl, FRAME);
  }

  const view = viewRecord("a".repeat(64));
  const panel = projectSourcesPanel(
    sourcesDoc,
    { unreadableBlocks: 0, placements: [{ key: "v:0", kind: "view", viewId: "daily" }] },
    { daily: { status: "ready", view } },
  );
  const listed = panel.sources.find((source) => source.source_id === "widget-imports");
  assert.equal(listed.name, "Imports");
  assert.equal(listed.media_type, "application/octet-stream");
  assert.deepEqual(listed.uses, []);
  assert.ok(panel.sources.every((source) => source.uses.every((use) => use.role !== "catalog")));
  assert.deepEqual(
    panel.libraryPins.map((pin) => pin.digest),
    ["a".repeat(64)],
  );
  const line = sourceLine(
    {
      "widget-imports": {
        source_id: "widget-imports",
        name: "Imports",
        revision: "1",
        set_at: new Date().toISOString(),
        media_type: "application/octet-stream",
        asset_id: declarationId,
      },
    },
    Date.now(),
  );
  assert.deepEqual(
    line.entries.map((entry) => entry.id),
    ["widget-imports"],
  );
});

// A module view keeps its frame when a followed data source moves. Its plan
// splits code identity from data inputs.
const PARQUET = "application/vnd.apache.parquet";
const files = {
  entry2: [encoder.encode("export function render() { /* v2 */ }"), "text/javascript"],
  label1: [encoder.encode("first label"), "application/octet-stream"],
  label2: [encoder.encode("second label"), "application/octet-stream"],
  table1: [parquetFixture({ days: 5 }), PARQUET],
  table2: [parquetFixture({ days: 9 }), PARQUET],
  // A Parquet-typed file Sift cannot decode.
  tableBad: [encoder.encode("PAR1 not a Parquet file PAR1"), PARQUET],
  // The table source moving to a file that arrives whole.
  tableWhole: [encoder.encode("not parquet"), "application/octet-stream"],
  labelBig: [encoder.encode("L".repeat(20)), "application/octet-stream"],
  note1: [encoder.encode("n"), "application/octet-stream"],
  note2: [encoder.encode("n".repeat(10)), "application/octet-stream"],
  cities1: [encoder.encode("city,people\nOslo,3\nBergen,\n"), "text/csv"],
  cities2: [encoder.encode("city,people\nOslo,4\n"), "text/csv"],
  // A CSV uploaded before CSV was a source type.
  citiesBinary: [encoder.encode("city,people\nTromsø,1\n"), "application/octet-stream"],
  citiesRagged: [encoder.encode("city,people\nOslo\n"), "text/csv"],
};
// JavaScript sources a module view imports by name.
const LIBS = ["lib-a", "lib-b", "lib-c", "lib-d", "lib-e", "lib-f", "lib-g"];
for (const name of LIBS)
  files[name] = [encoder.encode(`export const name = "${name}";`), "text/javascript"];
const ids = {};
for (const [name, [bytes, media_type]] of Object.entries(files)) {
  ids[name] = await sha256(bytes);
  assets.set(ids[name], { bytes, media_type });
}
const mediaTypes = new Map([...assets].map(([id, asset]) => [id, asset.media_type]));
const setSource = (source_id, asset_id, source_revision) => ({
  op: "set_source",
  source_id,
  name: source_id,
  source_revision,
  asset_id,
});
const moveSources = (doc, operations, types = mediaTypes) =>
  A.change(A.clone(doc), (draft) => setSources(draft, operations, { by, mediaTypes: types }));
const dataSources = moveSources(sourcesDoc, [
  setSource("label", ids.label1, null),
  setSource("table", ids.table1, null),
  setSource("note", ids.note1, null),
  ...LIBS.map((name) => setSource(name, ids[name], null)),
]);

// Writes the "chart" module view, as set_view would, and returns its record.
function moduleViewWriter() {
  let doc = viewGenesis("55555555-5555-4555-8555-555555555555");
  return (fields, writer = by) => {
    const revision = readView(doc, "chart")?.revision ?? null;
    doc = A.change(doc, (draft) =>
      setView(
        draft,
        {
          op: "set_view",
          view_id: "chart",
          title: "Chart",
          view_type: "module",
          module: { source_id: "entry" },
          data: { label: { source_id: "label" }, table: { source_id: "table" } },
          view_revision: revision,
          ...fields,
        },
        { sourcesDoc: dataSources, by: writer },
      ),
    );
    return readView(doc, "chart");
  };
}

const plan = (key, data, title = "T") => ({ key, data, view: { title } });

// A deployment on a private address names a public library origin
// (worker/output-frame-config.ts); the frame host checks the library map
// against it.
test("a view's libraries come from the shell's library origin, else the page's", async () => {
  const libraryMap = () => of({ kind: "none" });
  for (const [head, expected] of [
    ["", "https://pages.tailnet.example"],
    [
      '<meta name="pages-library-origin" content="https://libraries.example">',
      "https://libraries.example",
    ],
  ]) {
    const mounted = await mountView(viewRecord(null), { libraryMap, head });
    assert.equal(mounted.failed, undefined, mounted.failed);
    assert.equal(mounted.libraryOrigin, expected, head);
  }
});

test("a view reads its pinned catalog manifest from the shell's library origin", async (t) => {
  forgetLibraryMaps();
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 404 });
  });
  const pin = "a".repeat(64);
  const mounted = await mountView(viewRecord(pin), {
    head: '<meta name="pages-library-origin" content="https://libraries.example">',
  });
  assert.equal(mounted.failed, undefined, mounted.failed);
  assert.deepEqual(asked, [`https://libraries.example/catalog/${pin}/manifest.json`]);
  assert.equal(mounted.libraryOrigin, "https://libraries.example");
});

test("a plan change is a remount, a data change, a title change or nothing", () => {
  const a = { asset_id: "a".repeat(64), media_type: "application/octet-stream" };
  const b = { asset_id: "b".repeat(64), media_type: "application/octet-stream" };
  const base = plan("code", { "data/x": a, "data/y": a });
  const none = { kind: "none", data: [], title: false };
  const remount = { kind: "remount", data: [], title: false };
  for (const [next, expected] of [
    [plan("code", { "data/x": a, "data/y": a }), none],
    [plan("code", { "data/x": b, "data/y": a }), { kind: "data", data: ["data/x"], title: false }],
    [
      plan("code", { "data/x": b, "data/y": b }, "U"),
      { kind: "data", data: ["data/x", "data/y"], title: true },
    ],
    [plan("code", { "data/x": a, "data/y": a }, "U"), { kind: "title", data: [], title: true }],
    [
      plan("code", { "data/x": { ...a, media_type: PARQUET }, "data/y": a }),
      { kind: "data", data: ["data/x"], title: false },
    ],
    [plan("other", { "data/x": a, "data/y": a }), remount],
    [plan("other", { "data/x": b, "data/y": a }, "U"), remount],
    [{ error: "This view isn't executable." }, remount],
  ])
    assert.deepEqual({ ...planChange(base, next) }, expected);
  assert.equal(planChange({ error: "e" }, { error: "e" }).kind, "none");
  assert.equal(planChange({ error: "e" }, { error: "f" }).kind, "remount");
  assert.equal(planChange({ error: "e" }, base).kind, "remount");
  // Every module view data name is a file, so a name that moves between
  // Parquet and another type is a data change like any other.
  const store = new PageSourceStore({ pageId: PAGE, doc$: new BehaviorSubject(dataSources) });
  const whole = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(moveSources(dataSources, [setSource("table", ids.tableWhole, "1")])),
  });
  const view = moduleViewWriter()({});
  for (const [from, to] of [
    [store, whole],
    [whole, store],
  ])
    assert.deepEqual(
      { ...planChange(anywidgetPlan(view, from), anywidgetPlan(view, to)) },
      { kind: "data", data: ["data/table"], title: false },
    );
  store.destroy();
  whole.destroy();
});

test("a module view plan follows code for remounts and data for updates", () => {
  const write = moduleViewWriter();
  const store = new PageSourceStore({ pageId: PAGE, doc$: new BehaviorSubject(dataSources) });
  const first = anywidgetPlan(write({}), store);
  assert.deepEqual(Object.keys(first.data), ["data/label", "data/table"]);
  // The code identity names no data asset and no data type.
  assert.doesNotMatch(first.key, new RegExp(ids.table1));
  assert.doesNotMatch(first.key, /parquet/);
  // Another Parquet file under the same name is a data change.
  const nextTable = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(moveSources(dataSources, [setSource("table", ids.table2, "1")])),
  });
  assert.deepEqual(
    { ...planChange(first, anywidgetPlan(write({}), nextTable)) },
    { kind: "data", data: ["data/table"], title: false },
  );
  nextTable.destroy();
  // A producer-only rewrite and a title rewrite keep the code identity.
  const rewritten = anywidgetPlan(write({}, { ...by, displayName: "Other" }), store);
  assert.equal(planChange(first, rewritten).kind, "none");
  assert.equal(planChange(first, anywidgetPlan(write({ title: "Renamed" }), store)).kind, "title");
  // A different entry is new code.
  const moved = moveSources(dataSources, [setSource("entry", ids.entry2, "1")]);
  const other = new PageSourceStore({ pageId: PAGE, doc$: new BehaviorSubject(moved) });
  assert.equal(planChange(first, anywidgetPlan(write({ title: "Chart" }), other)).kind, "remount");
  // A view that becomes non-executable is a plan error, and so a remount.
  const chart = { ...write({}), media_type: "application/vnd.vegalite.v5+json", spec: {} };
  let error;
  try {
    anywidgetPlan(chart, store);
  } catch (caught) {
    error = { error: caught.message };
  }
  assert.ok(error);
  assert.equal(planChange(first, error).kind, "remount");
  store.destroy();
  other.destroy();
});

async function until(predicate, message) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(message);
}

// The asset route's responses: a Parquet file is served as its media type,
// every other file as octet-stream; each names its media type.
// `log` records each request as [asset id, "HEAD" | "range" | "whole"].
function assetRequest(gate, log = []) {
  return async (url, options = {}) => {
    await gate;
    const id = url.split("/").at(-1);
    log.push([id, options.method === "HEAD" ? "HEAD" : options.headers?.Range ? "range" : "whole"]);
    const asset = assets.get(id);
    if (!asset) return new Response(null, { status: 404 });
    const headers = {
      "content-type": asset.media_type === PARQUET ? PARQUET : "application/octet-stream",
      "x-pages-media-type": asset.media_type,
      "content-length": String(asset.bytes.byteLength),
    };
    if (options.method === "HEAD") return new Response(null, { headers });
    const range = /^bytes=(\d+)-(\d+)$/.exec(options.headers?.Range ?? "");
    if (range) {
      const [start, end] = [Number(range[1]), Number(range[2])];
      return new Response(asset.bytes.slice(start, end + 1), {
        status: 206,
        headers: {
          ...headers,
          "content-length": String(end - start + 1),
          "content-range": `bytes ${start}-${end}/${asset.bytes.byteLength}`,
        },
      });
    }
    return new Response(asset.bytes, { headers });
  };
}

// `ready: false` leaves the fake frame starting until the test calls
// onState; `gate` holds every asset response until it resolves; `rejectData`
// makes the frame refuse setData for a name once. `store` shares one
// Page's sources between views; `decode` is the Parquet decoder.
function mountModuleView(
  t,
  {
    listening = true,
    ready = true,
    gate,
    rejectData,
    fields = {},
    maxTotalBytes,
    store,
    syncState$,
    decode = parquetColumns,
    stateDoc$,
    writeViewState,
    localViewState,
  } = {},
) {
  const write = moduleViewWriter();
  const { window } = new JSDOM("<!doctype html><body></body>");
  const doc$ = store?.doc$ ?? new BehaviorSubject(dataSources);
  const log = [];
  const sources =
    store?.sources ??
    new PageSourceStore({ pageId: PAGE, doc$, request: assetRequest(gate, log), csvArrow });
  const view$ = new BehaviorSubject({ status: "ready", view: write(fields) });
  const calls = { mounts: [], destroyed: 0, data: [], state: [] };
  const mounted = mount(window.document.body, {
    view$,
    sources,
    frameUrl: FRAME,
    syncState$,
    stateDoc$,
    writeViewState,
    localViewState,
    maxTotalBytes,
    columnDecoder: async () => decode,
    theme: { subscribe: () => () => {}, getSnapshot: () => ({ resolved: "light" }) },
    mountOutput(_container, payload, options) {
      const handle = {
        frame: { title: payload.title },
        destroy: () => calls.destroyed++,
        setHostContext() {},
        setState: (patch) => calls.state.push(patch),
        setData(name, value) {
          if (rejectData === name) {
            rejectData = undefined;
            throw Error("The frame refused this input.");
          }
          calls.data.push([name, value]);
          // A frame whose view has no change listener reports the change back.
          if (!listening) queueMicrotask(() => options.onUnhandledData(name));
        },
      };
      calls.mounts.push({ payload, options, handle });
      if (ready) options.onState("ready");
      return handle;
    },
  });
  t.after(() => {
    mounted.destroy();
    if (!store) sources.destroy();
    window.close();
  });
  const root = window.document.querySelector(".pages-anywidget-view");
  return { write, doc$, view$, calls, root, log };
}

// What the frame asks a file input for.
const asking = () => new AbortController().signal;
const rows = async (input) => (await input.columns("parquet", asking())).numRows;
const head = async (input) => new TextDecoder().decode(await input.read(0, 4));
const whole = async (input) => new TextDecoder().decode(await input.bytes(asking()));
// Requests for data assets other than HEAD: bytes fetched for data.
const dataReads = (log) =>
  log.filter(([id, kind]) => kind !== "HEAD" && id !== entryId && id !== moduleId);

test("a followed data source moving to a new asset updates the mounted view in place", async (t) => {
  const { doc$, calls, root, log } = mountModuleView(t);
  await until(() => calls.mounts.length === 1, "the view never mounted");
  const { files: inputs } = calls.mounts[0].options;
  // The mount opens each file for its size and fetches no data bytes.
  assert.deepEqual(dataReads(log), []);
  assert.deepEqual(
    { ...inputs["data/label"], read: 0, bytes: 0, columns: 0 },
    { mimeType: "application/octet-stream", byteLength: 11, read: 0, bytes: 0, columns: 0 },
  );
  // A file that is not Parquet refuses parquet() before anything is fetched.
  await assert.rejects(inputs["data/label"].columns("parquet", asking()), {
    message: "This file is not Parquet.",
  });
  assert.deepEqual(dataReads(log), []);
  assert.equal(inputs["data/table"].mimeType, PARQUET);
  assert.equal(inputs["data/table"].byteLength, files.table1[0].byteLength);
  // Each read happens when the frame asks.
  assert.equal(await whole(inputs["data/label"]), "first label");
  assert.equal(await head(inputs["data/table"]), "PAR1");
  assert.equal(await rows(inputs["data/table"]), 5);
  doc$.next(moveSources(dataSources, [setSource("label", ids.label2, "1")]));
  await until(() => calls.data.length === 1, "the label change never reached the frame");
  assert.equal(calls.data[0][0], "data/label");
  const asked = dataReads(log).length;
  assert.equal(await whole(calls.data[0][1]), "second label");
  assert.equal(dataReads(log).length, asked + 1, "the change fetched nothing until asked");
  doc$.next(
    moveSources(dataSources, [
      setSource("label", ids.label2, "1"),
      setSource("table", ids.table2, "1"),
    ]),
  );
  await until(() => calls.data.length === 2, "the table change never reached the frame");
  assert.equal(calls.data[1][0], "data/table");
  assert.equal(calls.data[1][1].byteLength, files.table2[0].byteLength);
  assert.equal(await rows(calls.data[1][1]), 9);
  // The new file stays readable after its load has finished.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await head(calls.data[1][1]), "PAR1");
  assert.equal(calls.mounts.length, 1, "no remount");
  assert.equal(calls.destroyed, 0, "the frame stays");
  assert.equal(root.dataset.outputState, "ready");
});

test("an entry change remounts, a title change relabels, a producer rewrite does nothing", async (t) => {
  const { write, doc$, view$, calls, root } = mountModuleView(t);
  await until(() => calls.mounts.length === 1, "the view never mounted");
  view$.next({ status: "ready", view: write({}, { ...by, displayName: "Someone else" }) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.mounts.length, 1);
  view$.next({ status: "ready", view: write({ title: "Renamed" }) });
  await until(() => root.querySelector("h3").textContent === "Renamed", "title not updated");
  assert.equal(calls.mounts[0].handle.frame.title, "Renamed");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.mounts.length, 1);
  assert.equal(calls.destroyed, 0);
  assert.deepEqual(calls.data, []);
  doc$.next(moveSources(dataSources, [setSource("entry", ids.entry2, "1")]));
  await until(() => calls.mounts.length === 2, "an entry change did not remount");
  assert.equal(calls.destroyed, 1);
  assert.deepEqual(calls.data, []);
});

test("a data change that fails to load keeps the mounted view and its earlier data", async (t) => {
  const { doc$, calls, root } = mountModuleView(t);
  await until(() => calls.mounts.length === 1, "the view never mounted");
  const missing = "f".repeat(64);
  const broken = moveSources(
    dataSources,
    [setSource("label", missing, "1")],
    new Map([[missing, "application/octet-stream"]]),
  );
  doc$.next(broken);
  await until(() => root.dataset.inputError === "data/label", "the failure was not shown");
  assert.match(root.querySelector("p").textContent, /earlier data/);
  assert.equal(root.dataset.outputState, "ready");
  assert.equal(calls.destroyed, 0);
  assert.deepEqual(calls.data, []);
  doc$.next(moveSources(broken, [setSource("label", ids.label2, "2")]));
  await until(() => calls.data.length === 1, "the next change did not load");
  assert.equal(root.dataset.inputError, undefined);
  assert.equal(root.querySelector("p").textContent, "");
});

test("a view with no listener for a data change is mounted again with the new data", async (t) => {
  const { doc$, calls, root } = mountModuleView(t, { listening: false });
  await until(() => calls.mounts.length === 1, "the view never mounted");
  doc$.next(moveSources(dataSources, [setSource("label", ids.label2, "1")]));
  await until(() => calls.mounts.length === 2, "the unhandled change did not remount");
  assert.equal(calls.destroyed, 1, "the old frame is gone");
  assert.equal(await whole(calls.mounts[1].options.files["data/label"]), "second label");
  // The new mount starts from the newest plan: nothing is redelivered.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.mounts.length, 2);
  assert.equal(calls.data.length, 1);
  assert.equal(root.dataset.outputState, "ready");
});

test("a refused data change shows its failure; module view files count toward no mount total", async (t) => {
  const { doc$, calls, root } = mountModuleView(t, {
    // The entry alone: the files are read only on request.
    maxTotalBytes: entry.byteLength,
    rejectData: "data/label",
  });
  await until(() => calls.mounts.length === 1, "the view never mounted");
  const big = moveSources(dataSources, [setSource("label", ids.labelBig, "1")]);
  doc$.next(big);
  await until(() => root.dataset.inputError === "data/label", "the refusal was not shown");
  assert.match(root.querySelector("p").textContent, /refused/);
  doc$.next(moveSources(big, [setSource("label", ids.label2, "2")]));
  await until(() => calls.data.length === 1, "the next change was not delivered");
  assert.equal(root.dataset.inputError, undefined);
});

test("an input failure shows only on a ready frame and never touches a failed one", async (t) => {
  const { doc$, calls, root } = mountModuleView(t, { ready: false });
  await until(() => calls.mounts.length === 1, "the view never mounted");
  const { onState } = calls.mounts[0].options;
  onState("booting");
  const missing = "f".repeat(64);
  const broken = moveSources(
    dataSources,
    [setSource("label", missing, "1")],
    new Map([[missing, "application/octet-stream"]]),
  );
  doc$.next(broken);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(root.dataset.inputError, undefined, "not while the frame is starting");
  assert.doesNotMatch(root.querySelector("p").textContent, /earlier data/);
  onState("ready");
  assert.equal(root.dataset.inputError, "data/label");
  assert.match(root.querySelector("p").textContent, /earlier data/);
  onState("failed", "The output failed.");
  const button = root.querySelector(":scope > button");
  assert.equal(button.hidden, false);
  assert.equal(root.dataset.inputError, undefined);
  doc$.next(moveSources(broken, [setSource("label", ids.label2, "2")]));
  await until(() => calls.data.length === 1, "the next change did not load");
  assert.equal(button.hidden, false, "Retry stays on a failed frame");
  assert.equal(button.disabled, false);
  assert.equal(root.querySelector("p").textContent, "The output failed.");
});

test("a title change while inputs load reaches the new frame's title", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { write, view$, calls, root } = mountModuleView(t, { gate });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.mounts.length, 0);
  view$.next({ status: "ready", view: write({ title: "Renamed while loading" }) });
  await until(
    () => root.querySelector("h3").textContent === "Renamed while loading",
    "label not updated",
  );
  release();
  await until(() => calls.mounts.length === 1, "the view never mounted");
  assert.equal(calls.mounts[0].handle.frame.title, "Renamed while loading");
});

test("a mounting view loads six inputs at a time and hands them to the frame in plan order", async (t) => {
  const doc$ = new BehaviorSubject(dataSources);
  const answer = assetRequest();
  // Whole-file requests, held until the test answers each: the entry and the
  // imports. A module view's files are opened with HEAD and answered at once.
  const held = [];
  const sources = new PageSourceStore({
    pageId: PAGE,
    doc$,
    csvArrow,
    request: async (url, options = {}) => {
      if (options.method !== "HEAD" && !options.headers?.Range)
        await new Promise((release) => held.push({ id: url.split("/").at(-1), release }));
      return answer(url, options);
    },
  });
  t.after(() => sources.destroy());
  const { calls } = mountModuleView(t, {
    store: { doc$, sources },
    fields: { imports: Object.fromEntries(LIBS.map((name) => [name, { source_id: name }])) },
  });
  await until(() => held.length === 6, "six inputs were not asked for together");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(held.length, 6, "a seventh input was asked for before one arrived");
  assert.equal(calls.mounts.length, 0);
  // Answer the newest request first, so the inputs arrive out of plan order.
  let answered = 0;
  while (answered < LIBS.length + 1) {
    await until(() => held.length > 0, "an input was never asked for");
    held.pop().release();
    answered++;
  }
  await until(() => calls.mounts.length === 1, "the view never mounted");
  const { payload } = calls.mounts[0];
  assert.deepEqual(Object.keys(payload.imports), LIBS);
  assert.deepEqual(
    LIBS.map((name) => payload.imports[name].assetId),
    LIBS.map((name) => ids[name]),
  );
  assert.equal(Object.values(payload.assets)[0].assetId, entryId);
});

test("an input that fails while a view mounts ends the other loads and shows Retry", async (t) => {
  const doc$ = new BehaviorSubject(dataSources);
  const answer = assetRequest();
  const aborted = [];
  const sources = new PageSourceStore({
    pageId: PAGE,
    doc$,
    csvArrow,
    request: async (url, options = {}) => {
      const id = url.split("/").at(-1);
      if (options.method === "HEAD") return answer(url, options);
      if (id === ids["lib-a"]) return new Response(null, { status: 500 });
      // Every other whole-file request waits until the mount gives it up.
      await new Promise((_, reject) =>
        options.signal.addEventListener("abort", () => {
          aborted.push(id);
          reject(options.signal.reason);
        }),
      );
    },
  });
  t.after(() => sources.destroy());
  const { calls, root } = mountModuleView(t, {
    store: { doc$, sources },
    fields: { imports: { "lib-a": { source_id: "lib-a" }, "lib-b": { source_id: "lib-b" } } },
  });
  await until(() => root.dataset.outputState === "failed", "the failure was not shown");
  assert.match(root.querySelector("p").textContent, /500/);
  assert.equal(root.querySelector(":scope > button").hidden, false);
  assert.deepEqual(aborted.toSorted(), [entryId, ids["lib-b"]].toSorted());
  assert.equal(calls.mounts.length, 0);
});

for (const initial of ["offline", "connected"]) {
  test(
    "a late network failure after admission retries only if this attempt saw disconnection (" +
      initial +
      ")",
    async (t) => {
      const syncState$ = new BehaviorSubject({ link: initial });
      const doc$ = new BehaviorSubject(dataSources);
      const answer = assetRequest();
      const gate = Promise.withResolvers();
      let pending = false;
      let recovered = false;
      const sources = new PageSourceStore({
        pageId: PAGE,
        doc$,
        csvArrow,
        request: async (...args) => {
          if (recovered) return answer(...args);
          pending = true;
          await gate.promise;
          throw new TypeError("Failed to fetch");
        },
      });
      t.after(() => sources.destroy());
      const { root, calls } = mountModuleView(t, { store: { doc$, sources }, syncState$ });
      await until(() => pending, "inputs never started");
      syncState$.next({ link: "connected" });
      recovered = true;
      gate.resolve();
      if (initial === "connected") {
        await until(
          () => root.dataset.outputState === "failed",
          "always-connected failures should wait",
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(calls.mounts.length, 0);
        syncState$.next({ link: "offline" });
        syncState$.next({ link: "connected" });
      }
      await until(() => root.dataset.outputState === "ready", "late failure missed recovery");
      assert.equal(calls.mounts.length, 1);
      assert.equal(syncState$.observed, false);
    },
  );
}

for (const recovery of ["reconnect", "offscreen", "manual", "permanent", "unmounted"]) {
  test("an interrupted input load handles " + recovery + " without repeated mounts", async (t) => {
    const doc$ = new BehaviorSubject(dataSources);
    const syncState$ = new BehaviorSubject({ link: "offline" });
    const answer = assetRequest();
    let offline = true;
    const sources = new PageSourceStore({
      pageId: PAGE,
      doc$,
      csvArrow,
      request: async (...args) => {
        if (offline) {
          if (recovery === "permanent") return new Response(null, { status: 403 });
          throw new TypeError("Failed to fetch");
        }
        return answer(...args);
      },
    });
    t.after(() => sources.destroy());
    const { root, calls, view$ } = mountModuleView(t, { store: { doc$, sources }, syncState$ });
    await until(() => root.dataset.outputState === "failed", "missing input failure");
    assert.equal(root.hasAttribute("data-network-failure"), recovery !== "permanent");
    assert.equal(root.querySelector(":scope > button").hidden, false);
    offline = false;
    let intersect;
    if (recovery === "offscreen") {
      root.ownerDocument.defaultView.IntersectionObserver = class {
        constructor(notify) {
          intersect = (isIntersecting) => notify([{ isIntersecting }]);
        }
        observe(el) {
          assert.equal(el, root);
        }
        disconnect() {
          intersect = undefined;
        }
      };
    }
    if (recovery === "manual") root.querySelector(":scope > button").click();
    if (recovery === "unmounted") view$.next({ status: "unavailable", sentence: "Gone" });
    syncState$.next({ link: "connected" });
    syncState$.next({ link: "connected" });
    if (recovery === "offscreen") {
      intersect(false);
      assert.equal(root.dataset.outputState, "failed");
      syncState$.next({ link: "offline" });
      assert.equal(intersect, undefined);
      syncState$.next({ link: "connected" });
      intersect(true);
      assert.equal(intersect, undefined);
    }
    if (recovery === "permanent" || recovery === "unmounted") {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls.mounts.length, 0);
    } else {
      await until(() => root.dataset.outputState === "ready", "the new admission never recovered");
      assert.equal(root.hasAttribute("data-network-failure"), false);
      assert.equal(calls.mounts.length, 1);
    }
    assert.equal(syncState$.observed, false);
  });
}

test("two module views over one Parquet asset decode it once", async (t) => {
  const doc$ = new BehaviorSubject(dataSources);
  const sources = new PageSourceStore({ pageId: PAGE, doc$, request: assetRequest() });
  t.after(() => sources.destroy());
  let decodes = 0;
  const decode = async (bytes, limits) => {
    decodes++;
    return parquetColumns(bytes, limits);
  };
  const store = { doc$, sources };
  const one = mountModuleView(t, { store, decode });
  const two = mountModuleView(t, { store, decode });
  await until(
    () => one.calls.mounts.length === 1 && two.calls.mounts.length === 1,
    "the views never mounted",
  );
  const first = one.calls.mounts[0].options.files["data/table"];
  const second = two.calls.mounts[0].options.files["data/table"];
  assert.equal(decodes, 0, "nothing decodes until a view asks");
  const [a, b] = await Promise.all([
    first.columns("parquet", asking()),
    second.columns("parquet", asking()),
  ]);
  assert.equal(decodes, 1);
  assert.equal(a, b, "one cached ColumnSet; each frame gets a copy");
  doc$.next(moveSources(dataSources, [setSource("table", ids.table2, "1")]));
  await until(
    () => one.calls.data.length === 1 && two.calls.data.length === 1,
    "the change did not reach both views",
  );
  assert.equal(decodes, 1, "a data change decodes nothing");
  assert.equal(await rows(two.calls.data[0][1]), 9);
  assert.equal(await rows(one.calls.data[0][1]), 9);
  assert.equal(decodes, 2, "the new asset decodes once for both");
});

test("a Parquet file that cannot be decoded rejects its table and leaves the view ready", async (t) => {
  const bad = moveSources(dataSources, [setSource("table", ids.tableBad, "1")]);
  const doc$ = new BehaviorSubject(bad);
  const sources = new PageSourceStore({ pageId: PAGE, doc$, request: assetRequest() });
  t.after(() => sources.destroy());
  const { calls, root } = mountModuleView(t, { store: { doc$, sources } });
  await until(() => calls.mounts.length === 1, "the view never mounted");
  assert.equal(root.dataset.outputState, "ready");
  const input = calls.mounts[0].options.files["data/table"];
  await assert.rejects(input.columns("parquet", asking()), /^Error: Parquet footer length exceeds/);
  assert.equal(root.dataset.outputState, "ready");
  assert.equal(root.dataset.inputError, undefined);
  // A data change to a good file is a delivered file whose table reads.
  doc$.next(moveSources(bad, [setSource("table", ids.table2, "2")]));
  await until(() => calls.data.length === 1, "the change was not delivered");
  assert.equal(await rows(calls.data[0][1]), 9);
});

// The rows csv() reads from a file input, as the frame's columnRows builds them.
const csvRows = async (input) => {
  const { columnRows } = await import("@nteract/output-frame/table");
  return columnRows(await input.columns("csv", asking()));
};

test("csv() over a CSV source converts it once for two views and follows a new version", async (t) => {
  const withCsv = moveSources(dataSources, [setSource("table", ids.cities1, "1")]);
  const doc$ = new BehaviorSubject(withCsv);
  const log = [];
  let conversions = 0;
  const sources = new PageSourceStore({
    pageId: PAGE,
    doc$,
    request: assetRequest(undefined, log),
    csvArrow: async () => async (bytes, limits) => {
      conversions++;
      return convertCsv(bytes, limits);
    },
  });
  t.after(() => sources.destroy());
  const store = { doc$, sources };
  const one = mountModuleView(t, { store });
  const two = mountModuleView(t, { store });
  await until(
    () => one.calls.mounts.length === 1 && two.calls.mounts.length === 1,
    "the views never mounted",
  );
  const first = one.calls.mounts[0].options.files["data/table"];
  const second = two.calls.mounts[0].options.files["data/table"];
  assert.equal(first.mimeType, "text/csv");
  const [a, b] = await Promise.all([csvRows(first), csvRows(second)]);
  assert.deepEqual(a.columns, ["city", "people"]);
  assert.deepEqual(
    [...a],
    [
      { city: "Oslo", people: 3 },
      { city: "Bergen", people: null },
    ],
  );
  assert.deepEqual([...b], [...a]);
  assert.equal(conversions, 1, "one conversion for both views");
  // parquet() on a CSV source is refused before any read.
  await assert.rejects(first.columns("parquet", asking()), {
    message: "This file is not Parquet.",
  });
  doc$.next(moveSources(withCsv, [setSource("table", ids.cities2, "2")]));
  await until(
    () => one.calls.data.length === 1 && two.calls.data.length === 1,
    "the new version did not reach both views",
  );
  assert.deepEqual([...(await csvRows(one.calls.data[0][1]))], [{ city: "Oslo", people: 4 }]);
  assert.deepEqual([...(await csvRows(two.calls.data[0][1]))], [{ city: "Oslo", people: 4 }]);
  assert.equal(conversions, 2, "the new version converts once");
});

test("csv() reads a CSV stored as generic binary; one that does not parse rejects plainly", async (t) => {
  const { doc$, calls, root } = mountModuleView(t);
  await until(() => calls.mounts.length === 1, "the view never mounted");
  const moved = moveSources(dataSources, [setSource("table", ids.citiesBinary, "1")]);
  doc$.next(moved);
  await until(() => calls.data.length === 1, "the change was not delivered");
  const binary = calls.data[0][1];
  assert.equal(binary.mimeType, "application/octet-stream");
  assert.deepEqual([...(await csvRows(binary))], [{ city: "Tromsø", people: 1 }]);
  doc$.next(moveSources(moved, [setSource("table", ids.citiesRagged, "2")]));
  await until(() => calls.data.length === 2, "the second change was not delivered");
  await assert.rejects(calls.data[1][1].columns("csv", asking()), {
    message: /^This file can't be read as CSV: .*unequal lengths/,
  });
  assert.equal(root.dataset.outputState, "ready");
});

// The library step of a mount, end to end through libraryMap$: the manifests
// it asks for, in order, and what the frame then receives.
const ORIGIN = "https://pages.example";
const catalogManifest = (file, digit) =>
  `{"imports":{"d3":"${file}"},"files":{"${file}":"${digit.repeat(64)}"}}\n`;
const pinnedManifest = catalogManifest("d3.js", "1");
const currentManifest = catalogManifest("d3-next.js", "2");
const pinnedRevision = await sha256(encoder.encode(pinnedManifest));
const currentRevision = await sha256(encoder.encode(currentManifest));
const manifestUrl = (revision) => `${ORIGIN}/catalog/${revision}/manifest.json`;
const notFound = () => new Response("No such library file\n", { status: 404 });

/** Mount `view` on a document whose host names `current` as its catalog,
 * answering manifest requests from `answers` in order. */
function mountWithLibraries(t, view, { current, answers, onAsset, syncState$ }) {
  t.after(forgetLibraryMaps);
  const { window } = new JSDOM(`<!doctype html><head></head><body></body>`, {
    url: ORIGIN + "/",
  });
  const sources = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(sourcesDoc),
    request: async (url) => {
      onAsset?.();
      const asset = assets.get(url.split("/").at(-1));
      return new Response(asset.bytes, { headers: { "content-type": asset.media_type } });
    },
  });
  const asked = [];
  const mounts = [];
  const fetch = async (url) => {
    asked.push(url);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const mounted = mount(window.document.body, {
    syncState$,
    view$: of({ status: "ready", view }),
    sources,
    frameUrl: FRAME,
    theme: { subscribe: () => () => {}, getSnapshot: () => ({ resolved: "light" }) },
    ...(current !== undefined && {
      libraryMap: (pin) => libraryMap$(pin, { origin: ORIGIN, current, fetch }),
    }),
    mountOutput(_container, payload, options) {
      mounts.push({ payload, options });
      return { destroy() {}, setHostContext() {} };
    },
  });
  t.after(() => {
    mounted.destroy();
    sources.destroy();
    window.close();
  });
  const root = window.document.querySelector(".pages-anywidget-view");
  return { window, root, asked, mounts, fetch };
}

for (const failure of ["offline", "http"]) {
  test(
    "a pinned manifest " + failure + " failure only recovers on a network interruption",
    async (t) => {
      const syncState$ = new BehaviorSubject({ link: "offline" });
      const network = failure === "offline";
      const { root, asked, mounts } = mountWithLibraries(t, viewRecord(pinnedRevision), {
        current: currentRevision,
        syncState$,
        answers: [
          network ? new TypeError("network down") : new Response("", { status: 503 }),
          new Response(pinnedManifest),
        ],
      });
      await until(() => root.dataset.outputState === "failed", "manifest request never failed");
      assert.equal(root.hasAttribute("data-network-failure"), network);
      syncState$.next({ link: "connected" });
      if (network) {
        await until(() => mounts.length === 1, "missed manifest retry");
        assert.deepEqual(asked, [manifestUrl(pinnedRevision), manifestUrl(pinnedRevision)]);
        assert.deepEqual(mounts[0].payload.libraries, d3At(pinnedRevision, "d3.js"));
      } else {
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(asked, [manifestUrl(pinnedRevision)]);
        assert.equal(root.querySelector(":scope > button").hidden, false);
      }
    },
  );
}

const d3At = (revision, file) => ({ d3: `${ORIGIN}/catalog/${revision}/${file}` });

for (const [name, first] of [
  ["missing", notFound],
  ["altered", () => new Response('{"imports":{}}\n')],
])
  test(`a view whose pinned manifest is ${name} mounts with the host's current libraries`, async (t) => {
    const { root, asked, mounts } = mountWithLibraries(t, viewRecord(pinnedRevision), {
      current: currentRevision,
      answers: [first(), new Response(currentManifest)],
    });
    await until(() => mounts.length === 1, "the view never mounted");
    assert.notEqual(root.dataset.outputState, "failed");
    assert.deepEqual(asked, [manifestUrl(pinnedRevision), manifestUrl(currentRevision)]);
    assert.deepEqual(mounts[0].payload.libraries, d3At(currentRevision, "d3-next.js"));
    assert.deepEqual(mounts[0].payload.libraryIntegrity, {
      [`${ORIGIN}/catalog/${currentRevision}/d3-next.js`]: sha256Integrity("2".repeat(64)),
    });
    assert.equal(mounts[0].options.frameUrl, FRAME);
  });

test("a view whose pinned manifest this host serves mounts with the pinned libraries", async (t) => {
  const { asked, mounts } = mountWithLibraries(t, viewRecord(pinnedRevision), {
    current: currentRevision,
    answers: [new Response(pinnedManifest)],
  });
  await until(() => mounts.length === 1, "the view never mounted");
  assert.deepEqual(asked, [manifestUrl(pinnedRevision)]);
  assert.deepEqual(mounts[0].payload.libraries, d3At(pinnedRevision, "d3.js"));
});

// The save-time rule that a view imports the host's libraries holds at run
// time for a view saved with no pin: it gets the map of the host's own build.
test("a view with no pin that imports a library mounts with the host's current map", async (t) => {
  const view = viewRecord(null, "plot");
  assert.equal(view.catalog_revision, undefined);
  const { asked, mounts } = mountWithLibraries(t, view, {
    current: currentRevision,
    answers: [new Response(currentManifest)],
  });
  await until(() => mounts.length === 1, "the view never mounted");
  assert.deepEqual(asked, [manifestUrl(currentRevision)]);
  assert.deepEqual(mounts[0].payload.libraries, d3At(currentRevision, "d3-next.js"));
});

for (const [name, current, answers] of [
  ["serves no catalog", currentRevision, () => [notFound(), notFound()]],
  ["names no catalog", null, () => [notFound()]],
])
  test(`a host that ${name} mounts the view without a library map`, async (t) => {
    const { root, mounts } = mountWithLibraries(t, viewRecord(pinnedRevision), {
      current,
      answers: answers(),
    });
    await until(() => mounts.length === 1, "the view never mounted");
    assert.notEqual(root.dataset.outputState, "failed");
    assert.equal(mounts[0].payload.libraries, undefined);
    assert.equal(mounts[0].payload.libraryIntegrity, undefined);
  });

for (const [name, answers] of [
  ["the pinned manifest fails", () => [new Response("", { status: 503 })]],
  ["the current manifest fails", () => [notFound(), new TypeError("network down")]],
])
  test(`a view whose ${name.replace("the ", "")} shows the retry message, and Retry loads it again`, async (t) => {
    const queue = [...answers(), new Response(pinnedManifest)];
    const { window, root, asked, mounts } = mountWithLibraries(t, viewRecord(pinnedRevision), {
      current: currentRevision,
      answers: queue,
    });
    const button = root.querySelector(":scope > button");
    await until(() => root.dataset.outputState === "failed", "the view never failed");
    assert.equal(
      root.querySelector("p").textContent,
      "This view's libraries didn't load. Retry to try again.",
    );
    assert.equal(button.hidden, false);
    assert.equal(button.disabled, false);
    assert.equal(mounts.length, 0);
    assert.equal(root.querySelector("iframe"), null);
    const before = asked.length;
    button.dispatchEvent(new window.MouseEvent("click"));
    await until(() => mounts.length === 1, "Retry never mounted the view");
    assert.deepEqual(asked.slice(before), [manifestUrl(pinnedRevision)]);
    assert.deepEqual(mounts[0].payload.libraries, d3At(pinnedRevision, "d3.js"));
  });

test("interactive views mount View comments gated on comment access", (t) => {
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://pages.example/p/1",
  });
  t.after(() => window.close());
  const container = window.document.body.appendChild(window.document.createElement("div"));
  const sources = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(sourcesDoc),
    request: async () => new Response(null, { status: 404 }),
  });
  let allowed = false,
    count = 2,
    shown = 0,
    opened = 0;
  const view = mount(container, {
    view$: new BehaviorSubject({ status: "loading" }),
    sources,
    frameUrl: FRAME,
    comments: {
      allowed: () => allowed,
      count: () => count,
      show: () => shown++,
      open: () => opened++,
    },
  });
  t.after(() => view.destroy());
  const group = container.querySelector(".embed-discussion");
  const counter = container.querySelector("[data-view-threads]");
  const add = container.querySelector("[data-view-comment]");
  assert.equal(group.getAttribute("aria-label"), "View comments");
  assert.equal(add.hidden, true);
  assert.equal(counter.hidden, true);
  assert.equal(group.hidden, true);
  counter.click();
  add.click();
  assert.equal(shown, 0);
  assert.equal(opened, 0);
  allowed = true;
  add.dispatchEvent(new window.Event("pages-comment-access"));
  assert.equal(group.hidden, false);
  assert.equal(add.hidden, false);
  assert.equal(counter.hidden, false);
  assert.equal(counter.textContent, "2");
  counter.click();
  add.click();
  assert.equal(shown, 1);
  assert.equal(opened, 1);
});

test("user module views exclude the internal @nteract/vega-chart catalog entry", async (t) => {
  const { VEGA_CHART_LIBRARY } = await import("../shared/widget-imports.ts");
  const bothManifest = JSON.stringify({
    imports: { d3: "d3.js", [VEGA_CHART_LIBRARY]: "nteract-vega-chart.js" },
    files: { "d3.js": "1".repeat(64), "nteract-vega-chart.js": "2".repeat(64) },
  });
  const bothRev = await sha256(encoder.encode(bothManifest));
  const both = mountWithLibraries(t, viewRecord(null, "plot"), {
    current: bothRev,
    answers: [new Response(bothManifest, { status: 200 })],
  });
  await until(() => both.mounts.length === 1, "view with d3 + vega catalog never mounted");
  assert.deepEqual(both.mounts[0].payload.libraries, {
    d3: `${ORIGIN}/catalog/${bothRev}/d3.js`,
  });
  assert.ok(both.mounts[0].payload.libraryIntegrity);

  const vegaOnlyManifest = JSON.stringify({
    imports: { [VEGA_CHART_LIBRARY]: "nteract-vega-chart.js" },
    files: { "nteract-vega-chart.js": "2".repeat(64) },
  });
  const vegaOnlyRev = await sha256(encoder.encode(vegaOnlyManifest));
  const vegaOnly = mountWithLibraries(t, viewRecord(null, "plot"), {
    current: vegaOnlyRev,
    answers: [new Response(vegaOnlyManifest, { status: 200 })],
  });
  await until(() => vegaOnly.mounts.length === 1, "view with vega-only catalog never mounted");
  assert.equal(vegaOnly.mounts[0].payload.libraries, undefined);
  assert.equal(vegaOnly.mounts[0].payload.libraryIntegrity, undefined);
});

// A card draws an executable view as its title unless the caller supplies the
// frame rasterizer for a snapshot of its frame (view-output.ts
// `snapshotRasterizer`).
const SNAPSHOT_PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4);

// The frame rasterizer's text a caller supplies.
const RASTERIZER_TEXT = "export default () => null;";
const snapshotRasterizer = async () => RASTERIZER_TEXT;

// A card embed whose view mounts through view-output.ts with `options`.
// `answer.snapshot` is what the fake frame answers a snapshot request with: a
// snapshot, nothing (null), or a function that returns the answer's promise.
function mountCard(t, { answer, ...options }) {
  const { window } = new JSDOM(
    '<!doctype html><body><section class="wordgard-view-embed"></section></body>',
    { url: "https://pages.tailnet.example/" },
  );
  t.after(() => window.close());
  const section = window.document.querySelector("section");
  const sources = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(sourcesDoc),
    request: async (url) => {
      const asset = assets.get(url.split("/").at(-1));
      return asset
        ? new Response(asset.bytes, { headers: { "content-type": asset.media_type } })
        : new Response(null, { status: 404 });
    },
  });
  t.after(() => sources.destroy());
  const frames = [];
  const handle = mountViewOutput(section, {
    view$: of({ status: "ready", view: viewRecord(null) }),
    sources,
    card: true,
    frameUrl: FRAME,
    theme: { subscribe: () => () => {}, getSnapshot: () => ({ resolved: "light" }) },
    libraryMap: () => of({ kind: "none" }),
    mountOutput(container, _payload, { onState }) {
      const frame = {
        container,
        snapshots: [],
        destroyed: false,
        onState,
        handle: {
          frame: window.document.createElement("iframe"),
          setHostContext() {},
          setData() {},
          snapshot(request) {
            frame.snapshots.push(request);
            return typeof answer.snapshot === "function"
              ? answer.snapshot()
              : Promise.resolve(answer.snapshot ?? null);
          },
          destroy() {
            frame.destroyed = true;
            onState("disposed");
          },
        },
      };
      frames.push(frame);
      return frame.handle;
    },
    ...options,
  });
  t.after(() => handle.destroy());
  return { window, section, frames, handle };
}

test("a card draws an executable view as its title unless it is given a rasterizer", async (t) => {
  const { section, frames } = mountCard(t, { answer: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(section.querySelector("[data-widget-caption]").textContent, "Daily");
  assert.equal(section.querySelector(".pages-view"), null);
  assert.equal(frames.length, 0, "no frame mounts");
});

test("a snapshot card mounts its frame outside the card and shows the picture", async (t) => {
  const answer = { snapshot: { bytes: SNAPSHOT_PNG, width: 300, height: 120 } };
  const { window, section, frames } = mountCard(t, { answer, snapshotRasterizer });
  await until(() => frames.length === 1, "no frame mounted");
  const view = section.querySelector(".pages-view");
  assert.equal(view.dataset.viewState, "waiting");
  assert.equal(view.dataset.viewRenderer, undefined);
  // While it waits, a deadline capture shows the title and no status line.
  assert.equal(view.querySelector(".pages-chart-header > h3").textContent, "Daily");
  assert.equal(view.querySelector(".pages-anywidget-view > p").hidden, true);
  const [frame] = frames;
  // The frame's host sits in the caller's document, outside the card, in the
  // viewport but transparent.
  assert.equal(section.contains(frame.container), false);
  assert.equal(frame.container.parentElement, window.document.body);
  assert.equal(frame.container.getAttribute("aria-hidden"), "true");
  assert.match(frame.container.style.cssText, /position: fixed/);
  assert.match(frame.container.style.cssText, /opacity: 0/);
  for (const state of ["booting", "loading", "importing", "initializing", "rendering"])
    frame.onState(state);
  assert.equal(view.dataset.viewState, "waiting");
  frame.onState("ready");
  await until(() => view.dataset.viewState === "drawn", "no picture");
  assert.deepEqual(frame.snapshots, [{ scale: 2, timeoutMs: 8_000, rasterizer: RASTERIZER_TEXT }]);
  assert.equal(view.dataset.viewRenderer, "snapshot");
  const img = view.querySelector("img");
  assert.equal(img.alt, "Daily");
  assert.equal(img.width, 300);
  assert.equal(img.height, 120);
  assert.match(img.src, /^data:image\/png;base64,/);
  assert.equal(section.querySelector("[data-widget-caption]"), null);
  // One mount, one picture: the frame and its host are gone.
  assert.equal(frame.destroyed, true);
  assert.equal(frame.container.isConnected, false);
  assert.equal(frames.length, 1);
  assert.equal(view.querySelector("button:not([hidden])"), null, "no Retry");
  assert.equal(view.querySelector(".wordgard-diagram-maximize:not([hidden])"), null);
});

test("a snapshot card with no picture, or a failed frame, shows the title caption", async (t) => {
  for (const fail of [false, true]) {
    const { section, frames } = mountCard(t, { answer: {}, snapshotRasterizer });
    await until(() => frames.length === 1, "no frame mounted");
    const view = section.querySelector(".pages-view");
    assert.equal(view.dataset.viewState, "waiting");
    frames[0].onState(fail ? "failed" : "ready");
    await until(() => view.dataset.viewState === "drawn", "no caption");
    assert.equal(view.dataset.viewRenderer, "caption");
    assert.equal(view.querySelector("[data-widget-caption]").textContent, "Daily");
    assert.equal(view.querySelector("img"), null);
    assert.equal(view.querySelector(".pages-anywidget-view").hidden, true);
    assert.equal(frames[0].destroyed, true);
    assert.equal(frames[0].container.isConnected, false);
    assert.equal(frames[0].snapshots.length, fail ? 0 : 1);
  }
});

test("a snapshot card whose frame or rasterizer lets it down still shows the caption", async (t) => {
  for (const [name, options, sent] of [
    ["the snapshot request rejects", { answer: { snapshot: () => Promise.reject(Error("gone")) } }],
    [
      "the rasterizer cannot be loaded",
      {
        answer: {},
        snapshotRasterizer: async () => {
          throw Error("no chunk");
        },
      },
      { scale: 2, timeoutMs: 8_000 },
    ],
    [
      "the rasterizer never comes",
      { answer: {}, snapshotRasterizer: () => new Promise(() => {}) },
      { scale: 2, timeoutMs: 8_000 },
    ],
  ]) {
    const { section, frames } = mountCard(t, { snapshotRasterizer, ...options });
    await until(() => frames.length === 1, `${name}: no frame mounted`);
    const view = section.querySelector(".pages-view");
    frames[0].onState("ready");
    // The wait for a rasterizer that never comes is 1 s.
    for (let i = 0; i < 150 && view.dataset.viewState !== "drawn"; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(view.dataset.viewRenderer, "caption", name);
    assert.equal(view.querySelector("img"), null, name);
    assert.equal(frames[0].destroyed, true, name);
    assert.equal(frames[0].container.isConnected, false, name);
    assert.equal(frames[0].snapshots.length, 1, name);
    // Without the rasterizer the request still goes, for a view's own handler.
    if (sent) assert.deepEqual(frames[0].snapshots[0], sent, name);
  }
});

test("a card destroyed while its snapshot is pending writes nothing and lets its frame go", async (t) => {
  const pending = Promise.withResolvers();
  const { section, frames, handle } = mountCard(t, {
    answer: { snapshot: () => pending.promise },
    snapshotRasterizer,
  });
  await until(() => frames.length === 1, "no frame mounted");
  frames[0].onState("ready");
  await until(() => frames[0].snapshots.length === 1, "no snapshot requested");
  handle.destroy();
  assert.equal(frames[0].destroyed, true);
  assert.equal(frames[0].container.isConnected, false);
  pending.resolve({ bytes: SNAPSHOT_PNG, width: 300, height: 120 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(section.querySelector("img"), null);
  assert.equal(section.querySelector("[data-widget-caption]"), null);
});

test("entry loads alongside the manifest but no frame mounts before verification", async (t) => {
  const pending = Promise.withResolvers();
  let assets = 0;
  const { asked, mounts } = mountWithLibraries(t, viewRecord(pinnedRevision), {
    current: currentRevision,
    answers: [pending.promise],
    onAsset: () => assets++,
  });
  await until(() => assets > 0, "entry waited for catalog");
  assert.deepEqual(asked, [manifestUrl(pinnedRevision)]);
  assert.equal(mounts.length, 0);
  pending.resolve(new Response(pinnedManifest));
  await until(() => mounts.length === 1, "verified view never mounted");
  assert.deepEqual(mounts[0].payload.libraries, d3At(pinnedRevision, "d3.js"));
});

test("renderer dependencies stay inert until an executable view needs them, once per document", (t) => {
  const html = withModulePreloads(
    '<!doctype html><head>    <link rel="stylesheet" href="/app.css" />\n</head><body></body>',
    [],
    { preload: ["public/chunks/SHARED23.js"], prefetch: ["public/chunks/SHARED23.js"] },
  );
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const { head, body } = window.document;
  const links = () => head.querySelectorAll('link[rel="modulepreload"]');
  const view$ = new BehaviorSubject({ status: "waiting" });
  function start(options) {
    const section = body.appendChild(window.document.createElement("section"));
    return mountViewOutput(section, { view$, frameRuntime: "fixture", ...options });
  }
  const caption = start({ card: true });
  view$.next({ status: "ready", view: viewRecord(null) });
  assert.equal(links().length, 0);
  caption.destroy();
  view$.next({ status: "waiting" });
  const first = start({});
  assert.equal(links().length, 0);
  view$.next({ status: "ready", view: viewRecord(null) });
  assert.equal(links()[0].getAttribute("href"), "/chunks/SHARED23.js");
  assert.equal(head.querySelector("#executable-view-prefetch"), null);
  const second = start({});
  assert.equal(links().length, 1);
  first.destroy();
  second.destroy();
});

// A mounted view with two shared keys backed by a live Automerge `pages.state` document.
async function mountSharedState(t, { threshold, cutoff } = {}) {
  let currentDoc = A.change(A.init({ actor: "aa".repeat(16) }), { time: 0 }, (d) => {
    d.format = 1;
    d.seq = 0;
    d.values = {};
    if (threshold !== undefined)
      d.values[viewStateKey("chart", "root", "threshold", 1)] = new A.ImmutableString(
        JSON.stringify(threshold),
      );
    if (cutoff !== undefined)
      d.values[viewStateKey("chart", "root", "cutoff", 1)] = new A.ImmutableString(
        JSON.stringify(cutoff),
      );
  });
  const stateDoc$ = new BehaviorSubject(currentDoc);
  const mountedViews = new Set();
  let commits = 0;
  let flushes = 0;
  const writeViewState = {
    doc: () => currentDoc,
    isReady: () => true,
    whenReady: async () => true,
    change: (callback) => {
      commits++;
      currentDoc = A.change(currentDoc, callback);
      stateDoc$.next(currentDoc);
      return Promise.resolve();
    },
    flush: () => {
      flushes++;
    },
    mountedViews,
    trackView: (view, signal) => {
      mountedViews.add(view);
      signal.addEventListener("abort", () => mountedViews.delete(view), { once: true });
    },
    registerReapply: () => {},
  };
  const mounted = mountModuleView(t, {
    fields: {
      state: { threshold: 0.5, cutoff: 1 },
      persistence: {
        threshold: { scope: "shared", type: "number" },
        cutoff: { scope: "shared", type: "number" },
      },
    },
    stateDoc$,
    writeViewState,
  });
  const { calls, root } = mounted;
  await until(() => calls.mounts.length === 1, "the view never mounted");
  const edit = (patch) => {
    calls.state.push(patch);
    calls.mounts.at(-1).options.onStateSave(patch);
  };
  const shown = () => Object.assign({}, calls.mounts.at(-1).payload.state, ...calls.state);
  const button = root.querySelector(".pages-view-reset");
  return {
    ...mounted,
    stateDoc$,
    writeViewState,
    getDoc: () => currentDoc,
    setRemoteDoc: (next) => {
      currentDoc = next;
      stateDoc$.next(currentDoc);
    },
    commits: () => commits,
    flushes: () => flushes,
    edit,
    shown,
    button,
  };
}

test("editor clicks commit directly to pages.state at 0ms, update linked views immediately, and coalesce rapid drags", async (t) => {
  let currentDoc = A.change(A.init({ actor: "bb".repeat(16) }), { time: 0 }, (d) => {
    d.format = 1;
    d.seq = 0;
    d.values = { [channelStateKey("confetti.total")]: new A.ImmutableString("10") };
  });
  const stateDoc$ = new BehaviorSubject(currentDoc);
  const mountedViews = new Set();
  let commits = 0;
  const writeViewState = {
    doc: () => currentDoc,
    isReady: () => true,
    whenReady: async () => true,
    change: (callback) => {
      commits++;
      currentDoc = A.change(currentDoc, callback);
      stateDoc$.next(currentDoc);
      return Promise.resolve();
    },
    flush: () => {},
    mountedViews,
    trackView: (view, signal) => {
      mountedViews.add(view);
      signal.addEventListener("abort", () => mountedViews.delete(view), { once: true });
    },
    registerReapply: () => {},
  };

  const controls = mountModuleView(t, {
    fields: {
      view_id: "controls",
      state: { total: 0 },
      persistence: {
        total: { scope: "channel", name: "confetti.total", type: "number", mode: "read-write" },
      },
    },
    stateDoc$,
    writeViewState,
  });
  const tally = mountModuleView(t, {
    fields: {
      view_id: "tally",
      state: { total: 0 },
      persistence: {
        total: { scope: "channel", name: "confetti.total", type: "number", mode: "read" },
      },
    },
    stateDoc$,
    writeViewState,
  });

  await until(
    () => controls.calls.mounts.length === 1 && tally.calls.mounts.length === 1,
    "linked editor views never mounted",
  );
  const controlsReset = controls.root.querySelector(".pages-view-reset");
  const save = controls.calls.mounts[0].options.onStateSave;

  // Click 1 commits synchronously at 0 ms; tally updates immediately with zero network wait.
  save({ total: 11 });
  assert.equal(commits, 1);
  assert.deepEqual(tally.calls.state.at(-1), { total: 11 });
  assert.equal(controlsReset.hidden, false);

  // Rapid burst during 80 ms coalesce window batches into one Automerge commit.
  save({ total: 12 });
  save({ total: 13 });
  assert.equal(commits, 1);
  await until(() => commits === 2, "coalesced drag never committed");
  assert.deepEqual(tally.calls.state.at(-1), { total: 13 });

  // Local validation failure restores the originating iframe without mutating Automerge.
  controls.calls.state.push({ total: "bad" });
  save({ total: "bad" });
  await until(() => controls.calls.state.at(-1)?.total === 13, "rejected value not restored");
  assert.equal(commits, 2);

  // Reset clears pages.state at 0 ms and immediately restores both controls and tally.
  controlsReset.click();
  assert.equal(commits, 3);
  assert.deepEqual(tally.calls.state.at(-1), { total: 0 });
  assert.deepEqual(controls.calls.state.at(-1), { total: 0 });
  assert.equal(controlsReset.hidden, true);
});

test("editor Reset overrides a coalesced pending edit and returns every shared key to default at 0ms", async (t) => {
  const f = await mountSharedState(t, { threshold: 0.7 });
  assert.equal(f.button.hidden, false);
  f.edit({ cutoff: 2 });
  assert.equal(f.commits(), 1);
  // Rapid second edit enters the trailing coalesce buffer.
  f.edit({ cutoff: 3 });
  assert.equal(f.commits(), 1);
  // Clicking Reset clears both keys immediately and cancels the buffered edit.
  f.button.click();
  assert.equal(f.commits(), 2);
  assert.equal(f.shown().cutoff, 1);
  assert.equal(f.shown().threshold, 0.5);
  assert.equal(f.button.hidden, true);
  await new Promise((resolve) => setTimeout(resolve, 110));
  assert.equal(f.commits(), 2, "buffered edit was cancelled by Reset");
});

test("editor rollback emission from host reverts the mounted view to authoritative state", async (t) => {
  const f = await mountSharedState(t, { threshold: 0.7 });
  const acked = A.clone(f.getDoc());
  f.edit({ threshold: 0.9 });
  assert.equal(f.shown().threshold, 0.9);
  // Host refusal triggers SyncClient rollback -> viewState.doc$ emits acked snapshot.
  f.setRemoteDoc(acked);
  assert.equal(f.shown().threshold, 0.7);
});

test("read-only mount hydrates channel state from stateDoc$ without write controls", async (t) => {
  const stateDoc$ = new BehaviorSubject({
    seq: 1,
    values: { [channelStateKey("region")]: JSON.stringify("North") },
  });
  const mounted = mountModuleView(t, {
    fields: {
      state: { region: "All" },
      persistence: {
        region: { scope: "channel", name: "region", mode: "read-write" },
      },
    },
    stateDoc$,
    writeViewState: null,
  });
  const { calls, root } = mounted;
  await until(() => calls.mounts.length === 1, "the view never mounted");
  assert.deepEqual(calls.mounts[0].payload.state, { region: "North" });
  assert.equal(calls.mounts[0].options.hostContext.canSave, false);
  assert.equal(calls.mounts[0].options.onStateSave, undefined);
  assert.equal(calls.mounts[0].options.persistedKeys, undefined);
  assert.equal(root.querySelector(".pages-view-local-badge").hidden, true);
  assert.equal(root.querySelector(".pages-view-reset").hidden, true);
  // Post-mount stateDoc$ emissions reach the read-only frame directly.
  stateDoc$.next({
    seq: 2,
    values: { [channelStateKey("region")]: JSON.stringify("South") },
  });
  assert.deepEqual(calls.state.at(-1), { region: "South" });
});

test("editor mount sets hostContext.canSave true and hides local-only badge", async (t) => {
  const f = await mountSharedState(t, { threshold: 0.7 });
  assert.equal(f.calls.mounts[0].options.hostContext.canSave, true);
  assert.equal(f.root.querySelector(".pages-view-local-badge").hidden, true);
  assert.equal(f.button.hidden, false);
});

test("viewer tab-local overlay links views across channels, shows This tab only, and resets locally", async (t) => {
  const hostDoc$ = new BehaviorSubject({
    seq: 1,
    values: { [channelStateKey("region")]: JSON.stringify("North") },
  });
  const localViewState = createLocalViewState(hostDoc$);

  const controls = mountModuleView(t, {
    fields: {
      view_id: "controls",
      state: { region: "All" },
      persistence: {
        region: { scope: "channel", name: "region", mode: "read-write" },
      },
    },
    stateDoc$: localViewState.doc$,
    writeViewState: null,
    localViewState,
  });
  const tally = mountModuleView(t, {
    fields: {
      view_id: "tally",
      state: { region: "All" },
      persistence: {
        region: { scope: "channel", name: "region", type: "string", mode: "read" },
      },
    },
    stateDoc$: localViewState.doc$,
    writeViewState: null,
    localViewState,
  });

  await until(
    () => controls.calls.mounts.length === 1 && tally.calls.mounts.length === 1,
    "linked viewer views never mounted",
  );

  const controlsBadge = controls.root.querySelector(".pages-view-local-badge");
  const controlsReset = controls.root.querySelector(".pages-view-reset");
  const tallyBadge = tally.root.querySelector(".pages-view-local-badge");
  const tallyReset = tally.root.querySelector(".pages-view-reset");

  assert.equal(controls.calls.mounts[0].options.hostContext.canSave, false);
  assert.equal(tally.calls.mounts[0].options.hostContext.canSave, false);
  assert.deepEqual(controls.calls.mounts[0].options.persistedKeys, ["region"]);
  assert.equal(typeof controls.calls.mounts[0].options.onStateSave, "function");
  assert.equal(tally.calls.mounts[0].options.onStateSave, undefined);
  assert.equal(controlsBadge.hidden, true);
  assert.equal(controlsReset.hidden, true);
  assert.equal(tallyBadge.hidden, true);
  assert.equal(tallyReset.hidden, true);

  // Viewer changes the channel in controls: tally updates live, host doc stays untouched.
  controls.calls.mounts[0].options.onStateSave({ region: "South" });
  assert.deepEqual(tally.calls.state.at(-1), { region: "South" });
  assert.equal(hostDoc$.value.values[channelStateKey("region")], JSON.stringify("North"));
  assert.equal(controlsBadge.hidden, false);
  assert.match(controlsBadge.textContent, /This tab only/);
  assert.equal(controlsReset.hidden, false);
  assert.equal(tallyBadge.hidden, false);
  assert.equal(tallyReset.hidden, true, "read-only consumer does not show Reset");

  // Local Reset restores both views to the Page's saved state and hides chrome.
  controlsReset.click();
  assert.deepEqual(controls.calls.state.at(-1), { region: "North" });
  assert.deepEqual(tally.calls.state.at(-1), { region: "North" });
  assert.equal(controlsBadge.hidden, true);
  assert.equal(controlsReset.hidden, true);
  assert.equal(tallyBadge.hidden, true);

  assert.match(controls.root.textContent, /Back to the Page’s saved values/);
  // Only the consumer declares a type. The writer must roll back an invalid input.
  controls.calls.mounts[0].options.onStateSave({ region: 5 });
  assert.deepEqual(controls.calls.state.at(-1), { region: "North" });
  assert.equal(controlsBadge.hidden, true);

  // The editor changes the baseline while the viewer explores.
  controls.calls.mounts[0].options.onStateSave({ region: "East" });
  assert.equal(controlsBadge.hidden, false);
  hostDoc$.next({
    seq: 2,
    values: { [channelStateKey("region")]: JSON.stringify("West") },
  });
  assert.deepEqual(controls.calls.state.at(-1), { region: "East" });
  assert.deepEqual(tally.calls.state.at(-1), { region: "East" });
  assert.equal(controlsBadge.hidden, false);
  assert.equal(tallyBadge.hidden, false);
  controlsReset.click();
  assert.deepEqual(controls.calls.state.at(-1), { region: "West" });
  assert.deepEqual(tally.calls.state.at(-1), { region: "West" });
  assert.equal(controlsBadge.hidden, true);
  assert.equal(tallyBadge.hidden, true);
});

test("a late typed chart explains a rejected selection until the next local change", async (t) => {
  const localViewState = createLocalViewState(new BehaviorSubject(undefined));
  const writer = mountModuleView(t, {
    fields: {
      view_id: "controls",
      state: { region: "All" },
      persistence: {
        region: { scope: "channel", name: "region" },
      },
    },
    localViewState,
  });
  await until(() => writer.calls.mounts.length === 1, "writer never mounted");
  const save = writer.calls.mounts[0].options.onStateSave;
  save({ region: 5 });
  const chart = mountModuleView(t, {
    fields: {
      view_id: "chart",
      state: { region: "All" },
      persistence: {
        region: { scope: "channel", name: "region", type: "string", mode: "read" },
      },
    },
    localViewState,
  });
  await until(() => chart.calls.mounts.length === 1, "chart never mounted");
  assert.match(chart.root.textContent, /selection was reset/);
  assert.deepEqual(writer.calls.state.at(-1), { region: "All" });
  save({ region: "East" });
  assert.doesNotMatch(chart.root.textContent, /selection was reset/);
  assert.deepEqual(chart.calls.state.at(-1), { region: "East" });
});
