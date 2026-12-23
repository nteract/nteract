// The render page's widget report: each kind in each state, live executable
// views included, with ids and heights, read from the DOM the widgets draw.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { VIEW_EMBED_UNAVAILABLE } from "./wordgard-views.ts";
import { renderWidgets, viewWidget, widgetsSettled } from "./widget-report.ts";

const ASSET = "b".repeat(64);

function page(html) {
  const dom = new JSDOM(`<!doctype html><main>${html}</main>`);
  const main = dom.window.document.querySelector("main");
  // jsdom has no layout: each widget reports the height the test gives it.
  for (const element of main.querySelectorAll("[data-h]"))
    element.getBoundingClientRect = () => ({ height: Number(element.dataset.h) });
  return main;
}
const chart = (id, state, status = "rendered") =>
  `<section class="wordgard-view-embed" data-view-id="${id}" data-h="240"><div class="wordgard-view-canvas"><div class="pages-view" data-view-state="${state}"><div class="pages-view-chart"><div class="pages-chart" data-chart-status="${status}"></div></div><p>${state === "failed" ? "The data didn't load." : ""}</p></div></div><p class="wordgard-view-status"></p></section>`;
const live = (id, output, message = "") =>
  `<section class="wordgard-view-embed" data-view-id="${id}" data-h="320.4"><div class="wordgard-view-canvas"><figure class="pages-anywidget-view" ${output ? `data-output-state="${output}"` : ""}><div class="pages-chart-header"><h3>View</h3></div><p>${message}</p></figure></div></section>`;

test("views: charts by view state, live executable views by output state", () => {
  const main = page(
    [
      chart("chart-drawn", "drawn"),
      chart("chart-drawing", "drawn", "drawing"),
      chart("chart-failed", "failed"),
      chart("chart-blocked", "blocked"),
      `<section class="wordgard-view-embed" data-view-id="chart-chunk" data-h="40"><div class="wordgard-view-canvas"></div><p class="wordgard-view-status">${VIEW_EMBED_UNAVAILABLE}</p></section>`,
      live("live-ready", "ready"),
      live("live-loading", "loading", "Starting interactive view…"),
      live("live-failed", "failed", "TypeError: boom"),
      live("live-unavailable", "unavailable", "This view isn't on this Page."),
      live("live-new", null),
    ].join(""),
  );
  assert.deepEqual(
    renderWidgets(main).map(({ id, state, message, height }) => [id, state, message, height]),
    [
      ["chart-drawn", "drawn", "", 240],
      ["chart-drawing", "waiting", "", 240],
      ["chart-failed", "failed", "The data didn't load.", 240],
      ["chart-blocked", "blocked", "", 240],
      ["chart-chunk", "failed", VIEW_EMBED_UNAVAILABLE, 40],
      ["live-ready", "drawn", "", 320],
      ["live-loading", "waiting", "", 320],
      ["live-failed", "failed", "TypeError: boom", 320],
      ["live-unavailable", "failed", "This view isn't on this Page.", 320],
      ["live-new", "waiting", "", 320],
    ],
  );
});

test("diagrams, dataframes and images, with their ids and heights", () => {
  const main = page(
    [
      `<div class="wordgard-diagram" data-h="300"><div class="wordgard-diagram-canvas"><svg></svg></div></div>`,
      `<div class="wordgard-diagram" data-h="80"><p role="status">Diagram unavailable: parse error</p></div>`,
      `<div class="wordgard-diagram" data-h="80"><p role="status">Drawing diagram…</p></div>`,
      `<section class="wordgard-dataframe-table" data-h="200"><div class="wordgard-dataframe-body"><div class="wordgard-dataframe-canvas" data-source-id="usage"><div class="sift-row"><div class="sift-cell">1</div></div></div><p hidden></p></div></section>`,
      `<section class="wordgard-dataframe-table" data-h="90"><div class="wordgard-dataframe-body"><div class="wordgard-dataframe-canvas"><div class="sift-root" role="alert">Error: This asset isn't on this Page.</div></div><p hidden></p></div></section>`,
      `<section class="wordgard-dataframe-table" data-h="90"><div class="wordgard-dataframe-body"><div class="wordgard-dataframe-canvas" hidden></div><p>This build can't show text/plain.</p></div></section>`,
      `<section class="wordgard-dataframe-table" data-h="90"><div class="wordgard-dataframe-body"><div class="wordgard-dataframe-canvas"><div class="sift-row sift-row-placeholder"><div class="sift-cell">…</div></div></div><p hidden></p></div></section>`,
      `<span class="pages-image" data-image-asset-id="${ASSET}" data-image-state="ready" data-h="150"><span class="pages-image-slot"><img alt="Cat"></span></span>`,
      `<span class="pages-image" data-image-state="failed" data-h="20"><span class="pages-image-slot"><span>Image unavailable: Map</span></span></span>`,
      `<span class="pages-image" data-image-asset-id="${ASSET}" data-image-state="preferred" data-h="0"><span class="pages-image-slot"><img alt=""></span></span>`,
    ].join(""),
  );
  // jsdom never loads an image: the drawn one reads as loaded.
  const [drawnImage] = main.querySelectorAll("img");
  Object.defineProperty(drawnImage, "complete", { value: true });
  Object.defineProperty(drawnImage, "naturalWidth", { value: 640 });
  assert.deepEqual(renderWidgets(main), [
    { kind: "diagram", id: "0", state: "drawn", message: "", height: 300 },
    {
      kind: "diagram",
      id: "1",
      state: "failed",
      message: "Diagram unavailable: parse error",
      height: 80,
    },
    { kind: "diagram", id: "2", state: "waiting", message: "Drawing diagram…", height: 80 },
    { kind: "dataframe", id: "usage", state: "drawn", message: "", height: 200 },
    {
      kind: "dataframe",
      id: "1",
      state: "failed",
      message: "Error: This asset isn't on this Page.",
      height: 90,
    },
    {
      kind: "dataframe",
      id: "2",
      state: "failed",
      message: "This build can't show text/plain.",
      height: 90,
    },
    { kind: "dataframe", id: "3", state: "waiting", message: "", height: 90 },
    { kind: "image", id: ASSET, state: "drawn", message: "", height: 150 },
    { kind: "image", id: "1", state: "failed", message: "Image unavailable: Map", height: 20 },
    { kind: "image", id: ASSET, state: "waiting", message: "", height: 0 },
  ]);
  assert.equal(widgetsSettled(renderWidgets(main)), false);
  assert.equal(
    widgetsSettled(renderWidgets(main).filter((widget) => widget.state !== "waiting")),
    true,
  );
});

const embed = (id, inner) =>
  `<section class="wordgard-view-embed" data-view-id="${id}" data-h="100"><div class="wordgard-view-canvas"${inner.attrs ?? ""}>${inner.html ?? inner}</div></section>`;
const placeholder = (state, sentence) =>
  `<figure class="pages-chart pages-view-placeholder" data-view-state="${state}"><figcaption class="pages-chart-header" hidden></figcaption><div class="pages-chart-frame"><p class="pages-chart-message">${sentence}</p></div></figure>`;

test("a render page reads what a card's reading leaves waiting in a view", () => {
  const main = page(
    [
      embed(
        "chart-error",
        `<div class="pages-view" data-view-state="drawn"><div class="pages-view-chart"><figure class="pages-chart" data-chart-status="error"><p class="pages-chart-message">Too many rows to draw.</p></figure></div></div>`,
      ),
      embed("not-on-page", placeholder("blocked", "This chart isn't on this Page.")),
      embed("coming", placeholder("waiting", "Loading view…")),
      embed(
        "unreachable",
        `<div class="pages-view" data-view-state="unreachable"><p>This chart's data isn't on this device yet.</p></div>`,
      ),
      embed("chunk", { attrs: ' data-view-load="failed"', html: "This view couldn't be loaded." }),
      live("pending", "unavailable", "Loading view…").replace(
        'data-output-state="unavailable"',
        'data-output-state="unavailable" data-output-pending=""',
      ),
    ].join(""),
  );
  assert.deepEqual(
    renderWidgets(main).map(({ id, state, message }) => [id, state, message]),
    [
      ["chart-error", "failed", "Too many rows to draw."],
      ["not-on-page", "blocked", "This chart isn't on this Page."],
      ["coming", "waiting", ""],
      ["unreachable", "failed", "This chart's data isn't on this device yet."],
      ["chunk", "failed", "This view couldn't be loaded."],
      ["pending", "waiting", ""],
    ],
  );
  // A card reads a chart's error and an unloaded renderer as failed too, so
  // it never stores a picture of either (card-shell.ts). The placeholder and
  // unreachable data stay waiting for a card: both can still draw.
  const embeds = [...main.querySelectorAll(".wordgard-view-embed")];
  assert.deepEqual(
    embeds.slice(0, 5).map((element) => {
      const { state, message } = viewWidget(element);
      return [state, message];
    }),
    [
      ["failed", "Too many rows to draw."],
      ["waiting", ""],
      ["waiting", ""],
      ["waiting", ""],
      ["failed", "This view couldn't be loaded."],
    ],
  );
});

test("a zero-row table has drawn; a pinned table reports its asset id", () => {
  const main = page(
    [
      `<section class="wordgard-dataframe-table" data-h="120"><div class="wordgard-dataframe-body"><div class="wordgard-dataframe-canvas" data-asset-id="${ASSET}"><div class="sift-row-pool" style="display: none"></div><div class="sift-empty-state"><div class="sift-empty-text">No matching rows</div></div></div><p hidden></p></div></section>`,
      `<section class="wordgard-dataframe-table" data-h="120"><div class="wordgard-dataframe-body"><div class="wordgard-dataframe-canvas" data-asset-id="${ASSET}"><div class="sift-empty-state" style="display: none"></div></div><p hidden></p></div></section>`,
    ].join(""),
  );
  assert.deepEqual(
    renderWidgets(main).map(({ id, state }) => [id, state]),
    [
      [ASSET, "drawn"],
      [ASSET, "waiting"],
    ],
  );
});

test("ready views and rendered charts with a 0px empty output frame report failed", () => {
  const main = page(
    [
      `<section class="wordgard-view-embed" data-view-id="live-empty" data-h="1"><div class="wordgard-view-canvas"><figure class="pages-anywidget-view" data-output-state="ready"><iframe data-output-empty="true"></iframe></figure></div></section>`,
      `<section class="wordgard-view-embed" data-view-id="live-nonempty" data-h="300"><div class="wordgard-view-canvas"><figure class="pages-anywidget-view" data-output-state="ready"><iframe></iframe></figure></div></section>`,
      `<section class="wordgard-view-embed" data-view-id="chart-empty" data-h="1"><div class="wordgard-view-canvas"><div class="pages-view" data-view-state="drawn"><div class="pages-view-chart"><div class="pages-chart" data-chart-status="rendered"><iframe data-output-empty="true"></iframe></div></div></div></div></section>`,
      `<section class="wordgard-view-embed" data-view-id="chart-drawing" data-h="1"><div class="wordgard-view-canvas"><div class="pages-view" data-view-state="drawn"><div class="pages-view-chart"><div class="pages-chart" data-chart-status="drawing"><iframe data-output-empty="true"></iframe></div></div></div></div></section>`,
      `<section class="wordgard-view-embed" data-view-id="chart-nonempty" data-h="240"><div class="wordgard-view-canvas"><div class="pages-view" data-view-state="drawn"><div class="pages-view-chart"><div class="pages-chart" data-chart-status="rendered"><iframe></iframe></div></div></div></div></section>`,
    ].join(""),
  );
  assert.deepEqual(
    renderWidgets(main).map(({ id, state, message }) => [id, state, message]),
    [
      ["live-empty", "failed", "View rendered empty (0px height)."],
      ["live-nonempty", "drawn", ""],
      ["chart-empty", "failed", "View rendered empty (0px height)."],
      ["chart-drawing", "waiting", ""],
      ["chart-nonempty", "drawn", ""],
    ],
  );
  // During settle polling (`emptyAsFailed: false`), empty frames stay waiting
  // so async-mounting views have a grace window to paint and clear the flag.
  assert.deepEqual(
    renderWidgets(main, { emptyAsFailed: false }).map(({ id, state }) => [id, state]),
    [
      ["live-empty", "waiting"],
      ["live-nonempty", "drawn"],
      ["chart-empty", "waiting"],
      ["chart-drawing", "waiting"],
      ["chart-nonempty", "drawn"],
    ],
  );
});
