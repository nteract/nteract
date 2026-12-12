import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import {
  DATAFRAME_LIMITS,
  DATAFRAME_MAX_HEIGHT_PX,
  DATAFRAME_MIN_HEIGHT_PX,
  applyDataframeHeight,
  applyDataframeWide,
  dataframeFitHeight,
  dataframePrefersWide,
  ensureSiftStyles,
  fetchDataset,
} from "./sift-dataset.ts";
import { createWideToggle } from "./wide-blocks.ts";

const src = `/api/pages/33333333-3333-4333-8333-333333333333/assets/${"b".repeat(64)}`;
const respond =
  (status, type = PARQUET_MEDIA_TYPE, body = new Uint8Array([1, 2, 3])) =>
  async () =>
    new Response(status === 200 ? body : JSON.stringify({ error: "x" }), {
      status,
      headers: { "content-type": type },
    });

test("a dataset is read same-origin with the reader's session", async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const bytes = await fetchDataset(src, {
    pageId: "33333333-3333-4333-8333-333333333333",
    signal,
    request: async (url, init) => {
      calls.push([url, init]);
      return respond(200, `${PARQUET_MEDIA_TYPE}; charset=binary`)();
    },
  });
  assert.deepEqual(bytes, new Uint8Array([1, 2, 3]));
  assert.deepEqual(calls, [[src, { credentials: "same-origin", signal }]]);
});

test("access, missing assets and other media types fail with a reason", async () => {
  for (const [request, message] of [
    [respond(401), /access/],
    [respond(403), /access/],
    [respond(404), /isn't stored/],
    [respond(500), /\(500\)/],
    [respond(200, "image/png"), /isn't a Parquet dataset/],
  ])
    await assert.rejects(
      fetchDataset(src, { pageId: "33333333-3333-4333-8333-333333333333", request }),
      { message },
    );
});

test("a src outside this origin's Page assets is never requested", async () => {
  let requested = false;
  const request = async () => {
    requested = true;
    return respond(200)();
  };
  for (const value of ["https://example.com/x.parquet", `${src}?redirect=1`])
    await assert.rejects(fetchDataset(value, { request }), /Page asset path/);
  assert.equal(requested, false);
});

test("a src on another Page is refused before any request", async () => {
  let requested = false;
  const request = async () => {
    requested = true;
    return respond(200)();
  };
  await assert.rejects(
    fetchDataset(src, { pageId: "44444444-4444-4444-8444-444444444444", request }),
    /another Page/,
  );
  assert.equal(requested, false);
  assert.deepEqual(
    await fetchDataset(src, { pageId: "33333333-3333-4333-8333-333333333333", request }),
    new Uint8Array([1, 2, 3]),
  );
});

test("Sift's stylesheet is added once", () => {
  const { window } = new JSDOM("<!doctype html><head></head><body></body>");
  ensureSiftStyles(window.document, ".sift-root{color:red}");
  ensureSiftStyles(window.document, ".sift-root{color:blue}");
  const styles = window.document.querySelectorAll("style[data-pages-sift]");
  assert.equal(styles.length, 1);
  assert.equal(styles[0].textContent, ".sift-root{color:red}");
  window.close();
});

test("Page datasets decode under explicit limits", () => {
  assert.deepEqual(DATAFRAME_LIMITS, {
    maxBytes: 5 * 1024 * 1024,
    maxRows: 250_000,
    maxColumns: 256,
    maxDecodedBytes: 128 * 1024 * 1024,
  });
});

test("a fetch without the host Page's id is refused", async () => {
  await assert.rejects(fetchDataset(src, { request: respond(200) }), /another Page/);
});

test("dataframeFitHeight keeps small tables compact and clamps tall tables at the ceiling", () => {
  assert.equal(dataframeFitHeight(0), DATAFRAME_MIN_HEIGHT_PX);
  assert.equal(dataframeFitHeight(-5), DATAFRAME_MIN_HEIGHT_PX);
  assert.equal(dataframeFitHeight(Number.NaN), DATAFRAME_MIN_HEIGHT_PX);
  assert.equal(dataframeFitHeight(2), DATAFRAME_MIN_HEIGHT_PX);
  assert.equal(dataframeFitHeight(3), 260);
  assert.equal(dataframeFitHeight(10), 540);
  assert.equal(dataframeFitHeight(15), DATAFRAME_MAX_HEIGHT_PX);
  assert.equal(dataframeFitHeight(250_000), DATAFRAME_MAX_HEIGHT_PX);
});

test("applyDataframeHeight sets and clears --dataframe-height on the canvas", () => {
  const { window } = new JSDOM("<!doctype html><div></div>");
  const el = window.document.querySelector("div");
  applyDataframeHeight(el, 2);
  assert.equal(el.style.getPropertyValue("--dataframe-height"), `${DATAFRAME_MIN_HEIGHT_PX}px`);
  applyDataframeHeight(el, 20);
  assert.equal(el.style.getPropertyValue("--dataframe-height"), `${DATAFRAME_MAX_HEIGHT_PX}px`);
  applyDataframeHeight(el, null);
  assert.equal(el.style.getPropertyValue("--dataframe-height"), "");
  window.close();
});

test("dataframePrefersWide detects wide Sift schemas past the 960px prose measure", () => {
  assert.equal(dataframePrefersWide(null), false);
  assert.equal(dataframePrefersWide([{ width: 320 }, { width: 320 }, { width: 320 }]), false);
  // 4 narrow numeric columns fit inside 960px (64 + 600 = 664px).
  assert.equal(
    dataframePrefersWide([{ width: 150 }, { width: 150 }, { width: 150 }, { width: 150 }]),
    false,
  );
  // 4 wide columns overflow 960px (64 + 960 = 1024px).
  assert.equal(
    dataframePrefersWide([{ width: 240 }, { width: 240 }, { width: 240 }, { width: 240 }]),
    true,
  );
  // 6 typical columns overflow 960px (64 + 960 = 1024px).
  assert.equal(dataframePrefersWide(Array.from({ length: 6 }, () => ({ width: 160 }))), true);
});

test("applyDataframeWide auto-widens the host dataframe frame without overriding explicit reader choice", () => {
  const dom = new JSDOM(
    '<!doctype html><body><section class="wordgard-dataframe-table"><div class="wordgard-dataframe-canvas"></div></section></body>',
  );
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const data = new Map();
    const storage = {
      getItem: (k) => (data.has(k) ? data.get(k) : null),
      setItem: (k, v) => data.set(k, String(v)),
    };
    const frame = dom.window.document.querySelector(".wordgard-dataframe-table");
    const canvas = dom.window.document.querySelector(".wordgard-dataframe-canvas");
    const { button } = createWideToggle({
      target: () => frame,
      pageId: "p-sift",
      blockKey: "dataframe:wide",
      defaultWide: false,
      noun: "table",
      storage,
    });
    assert.equal(frame.getAttribute("data-wide"), null);

    applyDataframeWide(
      canvas,
      Array.from({ length: 6 }, () => ({ width: 170 })),
    );
    assert.equal(frame.getAttribute("data-wide"), "true");
    assert.equal(button.getAttribute("aria-pressed"), "true");

    // Reader explicitly collapses to prose width; subsequent source reloads respect it.
    button.click();
    assert.equal(frame.getAttribute("data-wide"), null);
    applyDataframeWide(
      canvas,
      Array.from({ length: 8 }, () => ({ width: 170 })),
    );
    assert.equal(frame.getAttribute("data-wide"), null);

    // Clearing on unmount/error still respects the saved override.
    applyDataframeWide(canvas, null);
    assert.equal(frame.getAttribute("data-wide"), null);
  } finally {
    globalThis.document = prevDoc;
    dom.window.close();
  }
});
