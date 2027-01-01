// A view embed in a DOM with the real chart renderer, the real vega-frame
// renderer in-process, and the real Parquet ColumnSet decoder: a Parquet
// source decodes once, draws, and a rewritten source redraws; a view that
// isn't on the Page and a removed source each show their one sentence. Also
// measures what decoding and drawing a 100,000-row source costs.
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as A from "@automerge/automerge";
import { setWasmUrl } from "@nteract/sift";
import { JSDOM } from "jsdom";
import {
  DateDay,
  Decimal,
  Field,
  Int32,
  Int64,
  IntervalDayTime,
  List,
  Map_,
  RecordBatch,
  Schema,
  Struct,
  Table,
  TimeMicrosecond,
  TimestampMicrosecond,
  TimestampMillisecond,
  TimestampNanosecond,
  TimestampSecond,
  Uint64,
  Utf8,
  makeData,
  makeVector,
  tableFromIPC,
  vectorFromArray,
} from "apache-arrow";
import { BehaviorSubject, of } from "rxjs";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { checkChartSpec } from "../shared/chart-spec.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { VEGA_CHART_LIBRARY } from "../shared/widget-imports.ts";
import { parquetFromTable, parquetPairs } from "../test/parquet-fixture.mjs";
import { chartTable } from "./chart-arrow.ts";
import { parquetColumns } from "./parquet-columns.ts";
import { PageSourceStore } from "./page-source-store.ts";
import { mount as mountChart } from "./vega-chart.ts";
import { mountVegaChart } from "./vega-frame.ts";
import { decodeArrow } from "./view-arrow.ts";
import { DATAFRAME_LIMITS } from "./sift-dataset.ts";
import { VIEW_MEDIA_TYPE, projectView } from "./view-store.ts";

const require = createRequire(import.meta.url);
setWasmUrl(
  `data:application/wasm;base64,${readFileSync(require.resolve("@nteract/sift/sift.wasm")).toString("base64")}`,
);

/** A decoded source's rows as the Arrow table reader produces them. */
const arrowRows = (bytes) => {
  const table = chartTable(tableFromIPC(bytes));
  const fields = table.schema.fields
    .map((f, index) => [f.name, table.getChildAt(index)])
    .filter(([name]) => name !== "__proto__");
  return Array.from({ length: table.numRows }, (_, rowIndex) => {
    const row = Object.create(null);
    for (const [name, vector] of fields) row[name] = vector.get(rowIndex);
    return row;
  });
};

const FAKE_VEGA_URL = `https://pages.example/catalog/${"a".repeat(64)}/nteract-vega-chart.js`;
const fakeLibraryMap = () =>
  of({ kind: "ready", libraries: { [VEGA_CHART_LIBRARY]: FAKE_VEGA_URL } });

/** In-process output-frame adapter that runs the real vega-frame renderer in JSDOM. */
function mountInProcess(container, input) {
  return mountChart(container, {
    ...input,
    frameUrl: "https://outputs.example/frame/v2/",
    frameRuntime: async () => "runtime",
    libraryOrigin: "https://pages.example",
    libraryMap: fakeLibraryMap,
    mountOutput(canvas, payload, options) {
      const entry = new TextDecoder().decode(payload.assets.entry.bytes);
      const match = /mountVegaChart\(JSON\.parse\(("(?:[^"\\]|\\.)*")\),\s*(\[[\s\S]*\])\);/.exec(
        entry,
      );
      const spec = JSON.parse(JSON.parse(match[1]));
      const bindings = JSON.parse(match[2]);
      const controller = new AbortController();
      const target = canvas.ownerDocument.createElement("div");
      canvas.append(target);
      const model = {
        get(key) {
          const file = options.files?.[`data/${key}`];
          if (!file) return undefined;
          return {
            mimeType: file.mimeType,
            async parquet() {
              const colSet = await file.columns();
              return {
                toArray() {
                  const rows = [];
                  for (let i = 0; i < colSet.numRows; i++) {
                    const row = {};
                    for (const col of colSet.columns) {
                      if (col.nulls && !col.nulls[i]) {
                        row[col.name] = null;
                      } else if (col.type === "date") {
                        row[col.name] = new Date(col.values[i]);
                      } else {
                        row[col.name] = col.values[i];
                      }
                    }
                    rows.push(row);
                  }
                  return rows;
                },
              };
            },
          };
        },
        on(event, listener) {
          listeners.set(event, listener);
        },
      };
      const listeners = new Map();
      const host = {
        getContext: () => options.hostContext,
        onContextChange: () => () => {},
        onSnapshot: () => () => {},
      };
      let teardown;
      void new Promise((resolve) => setTimeout(resolve, 15))
        .then(() =>
          controller.signal.aborted
            ? null
            : mountVegaChart(
                spec,
                bindings,
              )({ model, el: target, signal: controller.signal, host }),
        )
        .then(
          (cleanup) => {
            teardown = cleanup;
            if (!controller.signal.aborted) options.onState("ready");
          },
          (error) => {
            if (!controller.signal.aborted) options.onState("failed", error?.message);
          },
        );
      return {
        frame: target,
        setHostContext() {},
        setData(name, file) {
          options.files[name] = file;
          listeners.get(`change:${name.slice("data/".length)}`)?.();
        },
        snapshot: async () => null,
        destroy() {
          controller.abort();
          teardown?.();
          target.remove();
        },
      };
    },
  });
}

const PAGE = "0b9f2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const asset = (char) => char.repeat(64);
const writer = { principal: "agent", displayName: "Agent", driver: "MCP" };
const until = async (predicate, label) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 10_000) throw Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

function decimal128Data(scale, precision, values) {
  const bytes = new Uint32Array(values.length * 4);
  const valid = new Uint8Array(Math.ceil(values.length / 8));
  let nullCount = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === null) {
      nullCount++;
      continue;
    }
    valid[i >> 3] |= 1 << (i & 7);
    let v = BigInt(value);
    if (v < 0n) v = (1n << 128n) + v;
    for (let word = 0; word < 4; word++) {
      bytes[i * 4 + word] = Number((v >> BigInt(word * 32)) & 0xffffffffn);
    }
  }
  return makeData({
    type: new Decimal(scale, precision, 128),
    length: values.length,
    nullCount,
    nullBitmap: nullCount ? valid : null,
    data: bytes,
  });
}

function nullableTypedData(type, TypedArrayCtor, values) {
  const data = new TypedArrayCtor(values.length);
  const valid = new Uint8Array(Math.ceil(values.length / 8));
  let nullCount = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] === null) {
      nullCount++;
    } else {
      valid[i >> 3] |= 1 << (i & 7);
      data[i] = values[i];
    }
  }
  return makeData({
    type,
    length: values.length,
    nullCount,
    nullBitmap: nullCount ? valid : null,
    data,
  });
}

function buildTable(fieldSpecs) {
  const fields = fieldSpecs.map(([name, vec]) => new Field(name, vec.type, true));
  const schema = new Schema(fields);
  const length = fieldSpecs[0][1].length;
  const structData = makeData({
    type: new Struct(fields),
    length,
    children: fieldSpecs.map(([, vec]) => vec.data[0]),
  });
  return new Table(new RecordBatch(schema, structData));
}

/** Parquet files encoded in memory via Arrow IPC + Sift WASM, by name. */
const files = {};
before(() => {
  files.small = parquetPairs([
    ["east", 3],
    ["west", 5],
    ["north", 2],
  ]);
  files.other = parquetPairs([
    ["east", 9],
    ["west", 1],
  ]);

  const largeCount = 100_000;
  const largeRegions = Array.from({ length: largeCount }, (_, i) => `r${i % 20}`);
  const largeTotals = BigInt64Array.from({ length: largeCount }, (_, i) => BigInt(i));
  const largeShares = Array.from({ length: largeCount }, (_, i) => BigInt(i) * 5n);
  files.large = parquetFromTable({
    region: vectorFromArray(largeRegions, new Utf8()),
    total: makeVector(largeTotals),
    share: makeVector(decimal128Data(1, 18, largeShares)),
  });

  const day2024 = Date.UTC(2024, 0, 2) / 86_400_000;
  const stamp2024Us = BigInt(Date.UTC(2024, 0, 2, 3, 4, 5, 123)) * 1000n;
  const listValues = makeData({ type: new Int32(), length: 2, data: Int32Array.from([1, 2]) });
  const listData = makeData({
    type: new List(new Field("item", new Int32(), true)),
    length: 2,
    nullCount: 1,
    nullBitmap: Uint8Array.from([0b01]),
    valueOffsets: Int32Array.from([0, 2, 2]),
    child: listValues,
  });
  const spanData = makeData({
    type: new IntervalDayTime(),
    length: 2,
    nullCount: 1,
    nullBitmap: Uint8Array.from([0b01]),
    data: Int32Array.from([1, 0, 0, 0]),
  });
  files.typed = parquetFromTable(
    buildTable([
      ["price", makeVector(decimal128Data(2, 10, [1234n, null]))],
      ["big", makeVector(nullableTypedData(new Int64(), BigInt64Array, [9007199254740993n, null]))],
      ["unsigned", makeVector(nullableTypedData(new Uint64(), BigUint64Array, [5n, null]))],
      [
        "clock",
        makeVector(
          nullableTypedData(new TimeMicrosecond(), BigInt64Array, [43_201_500_000n, null]),
        ),
      ],
      ["span", makeVector(spanData)],
      ["day", makeVector(nullableTypedData(new DateDay(), Int32Array, [day2024, null]))],
      [
        "stamp",
        makeVector(
          nullableTypedData(new TimestampMicrosecond(), BigInt64Array, [stamp2024Us, null]),
        ),
      ],
      ["region", vectorFromArray(["east", null], new Utf8())],
      ["list", makeVector(listData)],
      ["__proto__", makeVector(nullableTypedData(new Int32(), Int32Array, [7, null]))],
      ["constructor", makeVector(nullableTypedData(new Int32(), Int32Array, [8, null]))],
    ]),
  );

  const atSec = BigInt(Date.UTC(2024, 0, 2, 3, 4, 5)) / 1000n;
  const atMs = BigInt(Date.UTC(2024, 0, 2, 3, 4, 5, 123));
  const atUs = atMs * 1000n + 456n;
  const atNs = atMs * 1_000_000n + 456_789n;
  const atZonedUs = BigInt(Date.UTC(2024, 0, 2, 1, 4, 5)) * 1000n;
  files.stamps = parquetFromTable({
    s: makeVector(
      makeData({ type: new TimestampSecond(), length: 1, data: BigInt64Array.from([atSec]) }),
    ),
    ms: makeVector(
      makeData({ type: new TimestampMillisecond(), length: 1, data: BigInt64Array.from([atMs]) }),
    ),
    us: makeVector(
      makeData({ type: new TimestampMicrosecond(), length: 1, data: BigInt64Array.from([atUs]) }),
    ),
    ns: makeVector(
      makeData({ type: new TimestampNanosecond(), length: 1, data: BigInt64Array.from([atNs]) }),
    ),
    zoned: makeVector(
      makeData({
        type: new TimestampMicrosecond("UTC"),
        length: 1,
        data: BigInt64Array.from([atZonedUs]),
      }),
    ),
  });

  const recordFields = [
    new Field("count", new Int64(), true),
    new Field("price", new Decimal(2, 5, 128), true),
  ];
  const recordData = makeData({
    type: new Struct(recordFields),
    length: 1,
    children: [
      makeData({ type: new Int64(), length: 1, data: BigInt64Array.from([9007199254740993n]) }),
      decimal128Data(2, 5, [125n]),
    ],
  });
  const countsChild = nullableTypedData(new Int64(), BigInt64Array, [9007199254740993n, null]);
  const countsData = makeData({
    type: new List(new Field("item", new Int64(), true)),
    length: 1,
    valueOffsets: Int32Array.from([0, 2]),
    child: countsChild,
  });
  const pricesChild = decimal128Data(1, 4, [15n]);
  const pricesData = makeData({
    type: new List(new Field("item", new Decimal(1, 4, 128), true)),
    length: 1,
    valueOffsets: Int32Array.from([0, 1]),
    child: pricesChild,
  });
  const lookupEntryField = new Field(
    "entries",
    new Struct([new Field("key", new Utf8(), false), new Field("value", new Int64(), true)]),
    false,
  );
  const lookupEntries = makeData({
    type: lookupEntryField.type,
    length: 1,
    children: [
      vectorFromArray(["k"], new Utf8()).data[0],
      makeData({ type: new Int64(), length: 1, data: BigInt64Array.from([2n]) }),
    ],
  });
  const lookupData = makeData({
    type: new Map_(lookupEntryField, false),
    length: 1,
    valueOffsets: Int32Array.from([0, 1]),
    child: lookupEntries,
  });
  const memberEntries = [
    ["constructor", 1],
    ["toString", 2],
    ["toJSON", 3],
    ["toArray", 4],
    ["__proto__", 5],
    ["plain", 6],
  ];
  const membersData = makeData({
    type: new Struct(memberEntries.map(([name]) => new Field(name, new Int32(), true))),
    length: 1,
    children: memberEntries.map(([, v]) =>
      makeData({ type: new Int32(), length: 1, data: Int32Array.from([v]) }),
    ),
  });
  const wideEntryField = new Field(
    "entries",
    new Struct([new Field("key", new Int64(), false), new Field("value", new Utf8(), true)]),
    false,
  );
  const wideEntries = makeData({
    type: wideEntryField.type,
    length: 2,
    children: [
      makeData({
        type: new Int64(),
        length: 2,
        data: BigInt64Array.from([9007199254740992n, 9007199254740993n]),
      }),
      vectorFromArray(["even", "odd"], new Utf8()).data[0],
    ],
  });
  const wideData = makeData({
    type: new Map_(wideEntryField, false),
    length: 1,
    valueOffsets: Int32Array.from([0, 2]),
    child: wideEntries,
  });
  files.nested = parquetFromTable({
    record: makeVector(recordData),
    counts: makeVector(countsData),
    prices: makeVector(pricesData),
    lookup: makeVector(lookupData),
    members: makeVector(membersData),
    wide: makeVector(wideData),
  });
});

function withDom(run) {
  const { window } = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
    pretendToBeVisual: true,
  });
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document: window.document });
  return Promise.resolve(run(window)).finally(() => {
    Object.assign(globalThis, previous);
    window.close();
  });
}

function sourcesOf(map) {
  let doc = sourcesGenesis(crypto.randomUUID());
  const revisions = {};
  const set = (id, assetId) => {
    doc = A.change(doc, (draft) =>
      setSources(
        draft,
        [
          {
            op: "set_source",
            source_id: id,
            name: id,
            asset_id: assetId,
            source_revision: revisions[id] ?? null,
          },
        ],
        { mediaTypes: new Map([[assetId, PARQUET_MEDIA_TYPE]]), by: writer },
      ),
    );
    revisions[id] = doc.sources[id].revision;
    return doc;
  };
  for (const [id, assetId] of Object.entries(map)) set(id, assetId);
  return {
    set,
    get doc() {
      return doc;
    },
  };
}

/** A store whose assets are the Parquet files above: asset(char) → file. */
function storeOver(sources, byAsset) {
  const doc$ = new BehaviorSubject(sources.doc);
  const store = new PageSourceStore({
    pageId: PAGE,
    doc$,
    request: async (url) =>
      new Response(byAsset[url.slice(-64)], { headers: { "content-type": PARQUET_MEDIA_TYPE } }),
  });
  return { doc$, store };
}

const spec = {
  data: { name: "sales" },
  mark: "bar",
  encoding: {
    x: { field: "region", type: "nominal" },
    y: { field: "total", type: "quantitative", aggregate: "sum" },
  },
};
const ready = (revision = "1", fields = {}) => ({
  status: "ready",
  view: {
    view_id: "sales",
    title: "Sales by region",
    media_type: VIEW_MEDIA_TYPE,
    spec,
    data: { sales: { source_id: "sales" } },
    revision,
    specText: JSON.stringify(spec),
    ...fields,
  },
});

test("a Parquet source decodes once into Arrow IPC bytes a chart reads", async () => {
  const bytes = await decodeArrow(files.small, DATAFRAME_LIMITS);
  assert.ok(bytes instanceof Uint8Array);
  const table = tableFromIPC(bytes);
  assert.equal(table.numRows, 3);
  assert.deepEqual(
    table.schema.fields.map((field) => field.name),
    ["region", "total"],
  );
});

test("each column reaches a chart in a form Vega reads", async () => {
  const [row, empty] = arrowRows(await decodeArrow(files.typed, DATAFRAME_LIMITS));
  assert.ok(!Object.hasOwn(row, "__proto__"));
  assert.equal(row.price, 12.34);
  assert.equal(row.big, 9007199254740992, "past the safe range: the nearest double");
  assert.equal(row.unsigned, 5);
  assert.equal(row.clock, 43_201_500, "time of day in milliseconds");
  assert.equal(row.span, null);
  assert.equal(row.day, Date.UTC(2024, 0, 2));
  assert.equal(row.stamp, Date.UTC(2024, 0, 2, 3, 4, 5, 123));
  assert.equal(row.region, "east");
  assert.deepEqual(row.list, [1, 2]);
  assert.equal(Object.getPrototypeOf(row), null, "rows hold only their columns");
  assert.ok(Object.hasOwn(row, "constructor"));
  assert.equal(row.constructor, 8);
  for (const name of ["price", "big", "unsigned", "clock", "span", "day", "stamp", "region"])
    assert.equal(empty[name], null, `${name} keeps its null`);
});

test("timestamps read as epoch milliseconds in every unit, a zoned one as its instant", async () => {
  const [row] = arrowRows(await decodeArrow(files.stamps, DATAFRAME_LIMITS));
  const at = Date.UTC(2024, 0, 2, 3, 4, 5);
  assert.equal(row.s, at);
  assert.equal(row.ms, at + 123);
  assert.ok(Math.abs(row.us - (at + 123.456)) < 1e-3, "microseconds keep their fraction");
  assert.ok(Math.abs(row.ns - (at + 123.456789)) < 1e-3, "nanoseconds keep their fraction");
  assert.equal(row.zoned, Date.UTC(2024, 0, 2, 1, 4, 5), "+02:00 is two hours before UTC");
});

test("values inside lists, structs and maps read as numbers, and rows serialize", async () => {
  const rows = arrowRows(await decodeArrow(files.nested, DATAFRAME_LIMITS));
  const [row] = rows;
  assert.deepEqual({ ...row.record }, { count: 9007199254740992, price: 1.25 });
  assert.deepEqual(row.counts, [9007199254740992, null]);
  assert.deepEqual(row.prices, [1.5]);
  assert.deepEqual({ ...row.lookup }, { k: 2 });
  assert.doesNotThrow(() => JSON.stringify(rows));
});

test("struct fields named like object members read their values, and map keys stay apart", async () => {
  const [row] = arrowRows(await decodeArrow(files.nested, DATAFRAME_LIMITS));
  const members = row.members;
  for (const [name, value] of Object.entries({
    constructor: 1,
    toString: 2,
    toJSON: 3,
    toArray: 4,
    plain: 6,
  }))
    assert.ok(Object.hasOwn(members, name) && members[name] === value, `${name} is ${value}`);
  assert.ok(!Object.hasOwn(members, "__proto__"), "a __proto__ field is dropped");
  assert.equal(Object.getPrototypeOf(members), null);
  assert.deepEqual(
    Object.entries(row.wide).sort(),
    [
      ["9007199254740992", "even"],
      ["9007199254740993", "odd"],
    ],
    "two keys one double apart keep their own digits",
  );
});

test("an embed draws its view, redraws on a new source version, and shows its sentences", () =>
  withDom(async (window) => {
    const { mountViewEmbed } = await import("./view-embed.ts");
    const sources = sourcesOf({ sales: asset("a") });
    const { doc$, store } = storeOver(sources, {
      [asset("a")]: files.small,
      [asset("b")]: files.other,
    });
    const view$ = new BehaviorSubject({ status: "pending" });
    const container = window.document.body.appendChild(window.document.createElement("div"));
    const embed = mountViewEmbed(container, {
      view$,
      sources: store,
      decode: parquetColumns,
      checkChartSpec,
      mount: mountInProcess,
    });
    const root = container.querySelector(".pages-view");
    assert.equal(root.dataset.viewState, "waiting");
    assert.equal(root.querySelector(".pages-chart-message").textContent, "Loading chart…");

    view$.next(ready());
    await until(() => root.dataset.viewState === "drawn", "the first draw");
    await until(() => root.querySelector(".pages-view-chart svg"), "the chart's SVG");
    const figure = root.querySelector(".pages-view-chart figure.pages-chart");
    assert.equal(figure.querySelector(".pages-chart-title").textContent, "Sales by region");
    assert.equal(root.querySelector(".pages-view-placeholder").hidden, true);
    const bars = () => root.querySelectorAll(".pages-view-chart path[role='graphics-symbol']");
    await until(() => bars().length === 3, "three bars");

    // An agent points the source at a new asset: the drawn chart takes its rows.
    doc$.next(sources.set("sales", asset("b")));
    await until(() => bars().length === 2, "two bars from the new asset");
    assert.equal(root.querySelector(".pages-view-chart figure.pages-chart"), figure);
    assert.equal(
      root.querySelectorAll("figure.pages-chart:not(.pages-view-placeholder)").length,
      1,
    );

    // The source goes away: the chart draws empty and names it.
    doc$.next(
      A.change(sources.doc, (draft) => {
        delete draft.sources.sales;
      }),
    );
    await until(() => !root.querySelector(".pages-view-note").hidden, "the note");
    assert.equal(
      root.querySelector(".pages-view-note").textContent,
      `This chart's source "sales" isn't on this Page.`,
    );

    // A view that isn't on this Page shows one sentence in the bare frame.
    view$.next({
      status: "unavailable",
      reason: "missing",
      sentence: "This chart isn't on this Page.",
    });
    await until(() => root.dataset.viewState === "blocked", "the sentence");
    assert.equal(root.querySelector(".pages-view-placeholder").hidden, false);
    assert.equal(
      root.querySelector(".pages-view-placeholder .pages-chart-message").textContent,
      "This chart isn't on this Page.",
    );
    assert.equal(root.querySelector(".pages-view-chart").childElementCount, 0);
    embed.destroy();
    assert.equal(container.childElementCount, 0);
  }));

/** wordgard.css's reserve rule: the selector an embed matches while it
 * holds `--pages-view-reserve`. */
const RESERVED = (() => {
  const css = readFileSync(new URL("./wordgard.css", import.meta.url), "utf8");
  const at = css.indexOf("min-height: var(--pages-view-reserve");
  const open = css.lastIndexOf("{", at);
  const start = css.lastIndexOf("}", open) + 1;
  return css
    .slice(start, open)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();
})();

test("an embed holds its reserve while its sources are unknown, unreachable, and until the chart draws", () =>
  withDom(async (window) => {
    const { mountViewEmbed } = await import("./view-embed.ts");
    const sources = sourcesOf({ sales: asset("a") });
    const doc$ = new BehaviorSubject(undefined);
    const store = new PageSourceStore({
      pageId: PAGE,
      doc$,
      request: async () =>
        new Response(files.small, { headers: { "content-type": PARQUET_MEDIA_TYPE } }),
    });
    const answer$ = new BehaviorSubject("unknown");
    const section = window.document.body.appendChild(window.document.createElement("section"));
    section.className = "wordgard-widget wordgard-view-embed";
    const canvas = section.appendChild(window.document.createElement("div"));
    canvas.className = "wordgard-view-canvas";
    const view$ = new BehaviorSubject(ready());
    const embed = mountViewEmbed(canvas, {
      view$,
      sources: store,
      sourcesAnswer$: answer$,
      decode: parquetColumns,
      checkChartSpec,
      mount: mountInProcess,
    });
    const root = canvas.querySelector(".pages-view");
    const message = () => root.querySelector(".pages-view-placeholder .pages-chart-message");
    const note = root.querySelector(".pages-view-note");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(root.dataset.viewState, "waiting");
    assert.equal(message().textContent, "Loading chart…");
    assert.ok(section.matches(RESERVED), "unknown: reserved");
    answer$.next("unreachable");
    await until(() => root.dataset.viewState === "unreachable", "unreachable");
    assert.equal(
      message().textContent,
      "This chart's data isn't on this device yet. It draws when Pages reconnects.",
    );
    assert.equal(note.hidden, true, "nothing claims the source is missing");
    assert.ok(section.matches(RESERVED), "unreachable: reserved");
    // The connection opens the sources document.
    doc$.next(sources.doc);
    answer$.next("known");
    await until(() => root.dataset.viewState === "drawn", "the draw");
    assert.ok(section.matches(RESERVED), "drawing: still reserved");
    await until(
      () => root.querySelector(".pages-view-chart .pages-chart[data-chart-status=rendered]"),
      "the rendered chart",
    );
    assert.equal(section.matches(RESERVED), false, "rendered: the chart holds the space");
    assert.equal(note.hidden, true);
    assert.equal(root.querySelectorAll(".pages-view-chart figure.pages-chart").length, 1);
    embed.destroy();
    section.remove();
  }));

test("a padded stored title reaches the chart and its label trimmed, and an unbounded one is refused", () =>
  withDom(async (window) => {
    const { mountViewEmbed } = await import("./view-embed.ts");
    const { store } = storeOver(sourcesOf({ sales: asset("a") }), { [asset("a")]: files.small });
    const stored = (title) =>
      A.from({
        title,
        media_type: VIEW_MEDIA_TYPE,
        spec: JSON.stringify(spec),
        data: { sales: { source_id: "sales" } },
        revision: "1",
        producer: { kind: "agent", at: "2026-11-12T00:00:00.000Z", by: { principal: "a" } },
      });
    const view$ = new BehaviorSubject(projectView("sales", stored(`  Sales${" ".repeat(150)}`)));
    const container = window.document.body.appendChild(window.document.createElement("div"));
    const embed = mountViewEmbed(container, {
      view$,
      sources: store,
      decode: parquetColumns,
      checkChartSpec,
      mount: mountInProcess,
    });
    const root = container.querySelector(".pages-view");
    await until(() => root.dataset.viewState === "drawn", "the draw");
    const figure = root.querySelector(".pages-view-chart figure.pages-chart");
    assert.equal(figure.querySelector(".pages-chart-title").textContent, "Sales");
    assert.equal(root.querySelector(".pages-view-placeholder").getAttribute("aria-label"), "Sales");

    view$.next(projectView("sales", stored(`S${" ".repeat(10_000_000)}`)));
    await until(() => root.dataset.viewState === "blocked", "the refusal");
    assert.equal(
      root.querySelector(".pages-view-placeholder .pages-chart-message").textContent,
      "This chart's view can't be read.",
    );
    const placeholder = root.querySelector(".pages-view-placeholder");
    assert.equal(placeholder.getAttribute("aria-label"), "Chart");
    assert.ok(!root.textContent.includes("   "), "no padding reaches the DOM");
    embed.destroy();
  }));

test("a 100,000-row source decodes and draws, and the cost is reported", () =>
  withDom(async (window) => {
    const { mountViewEmbed } = await import("./view-embed.ts");
    const started = performance.now();
    const bytes = await decodeArrow(files.large, DATAFRAME_LIMITS);
    const decoded = performance.now();
    assert.equal(tableFromIPC(bytes).numRows, 100_000);
    const rows = arrowRows(bytes);
    const converted = performance.now();
    assert.equal(rows.length, 100_000);
    assert.equal(typeof rows[0].total, "number", "a 64-bit integer column reads as numbers");
    assert.equal(rows[3].share, 1.5, "a decimal column reads at its scale");
    assert.equal(rows[99_999].share, 49_999.5);

    const sources = sourcesOf({ sales: asset("c") });
    const { store } = storeOver(sources, { [asset("c")]: files.large });
    const view$ = new BehaviorSubject(ready());
    const container = window.document.body.appendChild(window.document.createElement("div"));
    const drawStart = performance.now();
    const embed = mountViewEmbed(container, {
      view$,
      sources: store,
      decode: parquetColumns,
      checkChartSpec,
      mount: mountInProcess,
    });
    await until(() => container.querySelector(".pages-view-chart svg"), "the large chart");
    const drawn = performance.now();
    console.log(
      `[view-embed] 100,000 rows: parquet ${(files.large.byteLength / 1024).toFixed(0)} KiB, ` +
        `decode ${(decoded - started).toFixed(0)} ms, rows ${(converted - decoded).toFixed(0)} ms, ` +
        `embed first draw ${(drawn - drawStart).toFixed(0)} ms`,
    );
    embed.destroy();
  }));
