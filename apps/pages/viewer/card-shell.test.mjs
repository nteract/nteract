import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { BehaviorSubject } from "rxjs";
import { mount } from "./view-output.ts";
import { MODULE_MEDIA_TYPE } from "../shared/output-view.ts";
import { JSDOM } from "jsdom";
import { createPageData, initializePage } from "../model/page.ts";
import {
  CardDrawDeclined,
  firstScreenReport,
  firstScreenSpans,
  renderCardImages,
  shellBlocks,
  unfinishedFirstScreen,
  viewSettled,
} from "./card-shell.ts";
import { VIEW_EMBED_STATUS, VIEW_EMBED_UNAVAILABLE } from "./wordgard-views.ts";

const page = (markdown) =>
  A.change(
    A.from(createPageData({ pageId: "11111111-1111-4111-8111-111111111111", title: "T" })),
    (d) => initializePage(d, markdown),
  );
const topLevel = (spans) =>
  spans.filter((span) => span.type === "block" && !(span.value?.parents?.length > 0)).length;

test("the shell renders the card's blocks, cut to the first screen's nodes", () => {
  const doc = page(Array.from({ length: 60 }, (_, i) => `Paragraph ${i}`).join("\n\n"));
  const blocks = shellBlocks(doc);
  assert.equal(blocks.length, 1);
  // Every node opens with its marker: 24 markers are 24 nodes.
  assert.equal(topLevel(blocks[0].spans), 24);
  assert.match(String(blocks[0].spans.at(-1).value), /Paragraph 23/);
});

test("a long text cuts at the next node boundary, and one huge node in its text", () => {
  const spans = [
    { type: "block", value: { type: "paragraph", parents: [] } },
    { type: "text", value: "x".repeat(3_000) },
    { type: "block", value: { type: "paragraph", parents: [] } },
    { type: "text", value: "y".repeat(3_000) },
    { type: "block", value: { type: "paragraph", parents: [] } },
    { type: "text", value: "never" },
  ];
  const kept = firstScreenSpans(spans);
  assert.equal(topLevel(kept), 2);
  assert.equal(
    kept.some((span) => span.value === "never"),
    false,
  );
  const huge = firstScreenSpans([
    { type: "block", value: { type: "code-block", parents: [] } },
    { type: "text", value: "z".repeat(50_000) },
  ]);
  assert.equal(huge[1].value.length, 12_000);
});

test("an empty Page has no shell blocks", () => {
  assert.deepEqual(shellBlocks(page("")), []);
});

/** A view embed's DOM as wordgard-views.ts, view-embed.ts and
 * vega-chart.ts build it: `state` is view-draw's, `chart` the figure's
 * `data-chart-status`, `status` the lifecycle's sentence. */
function embed({ state = null, chart = null, chartHidden = false, status = null } = {}) {
  const { document } = new JSDOM("<!doctype html><body></body>").window;
  const section = document.body.appendChild(document.createElement("section"));
  section.className = "wordgard-widget wordgard-view-embed";
  const canvas = section.appendChild(document.createElement("div"));
  canvas.className = "wordgard-view-canvas";
  const line = section.appendChild(document.createElement("p"));
  line.className = "wordgard-view-status";
  line.textContent = status ?? VIEW_EMBED_STATUS.waiting;
  if (state !== null) {
    const view = canvas.appendChild(document.createElement("div"));
    view.className = "pages-view";
    view.dataset.viewState = state;
    const holder = view.appendChild(document.createElement("div"));
    holder.className = "pages-view-chart";
    holder.hidden = chartHidden;
    if (chart !== null) {
      const figure = holder.appendChild(document.createElement("figure"));
      figure.className = "pages-chart";
      figure.dataset.chartStatus = chart;
    }
  }
  return section;
}

test("a chart on the first screen holds the capture until Vega finishes or a sentence stays", () => {
  // The chunk or the view is still on its way.
  assert.equal(viewSettled(embed()), false);
  assert.equal(viewSettled(embed({ status: VIEW_EMBED_STATUS.loading })), false);
  assert.equal(viewSettled(embed({ state: "waiting" })), false);
  assert.equal(viewSettled(embed({ state: "loading" })), false);
  // Drawn, but Vega hasn't finished, or the chart isn't the one shown.
  assert.equal(viewSettled(embed({ state: "drawn" })), false);
  assert.equal(viewSettled(embed({ state: "drawn", chart: "drawing" })), false);
  assert.equal(viewSettled(embed({ state: "drawn", chart: "rendered", chartHidden: true })), false);
  // Finished: a chart, a chart's error state, or a sentence that stays.
  assert.equal(viewSettled(embed({ state: "drawn", chart: "rendered" })), true);
  assert.equal(viewSettled(embed({ state: "drawn", chart: "error" })), true);
  assert.equal(viewSettled(embed({ state: "blocked" })), true);
  assert.equal(viewSettled(embed({ state: "failed" })), true);
  assert.equal(viewSettled(embed({ status: VIEW_EMBED_UNAVAILABLE })), true);
  // An executable view's frame snapshot, once its image is in place.
  const snapshot = (state) => {
    const section = embed({ state });
    section.querySelector(".pages-view").dataset.viewRenderer = "snapshot";
    return section;
  };
  assert.equal(viewSettled(snapshot("drawn")), true);
  assert.equal(viewSettled(snapshot("waiting")), false);
});

test("a card renders an interactive view as a live title without fetching its widget inputs", () => {
  const section = embed();
  const ready = (title) => ({ status: "ready", view: { title, media_type: MODULE_MEDIA_TYPE } });
  const view$ = new BehaviorSubject(ready("Daily activity"));
  const handle = mount(section, { view$, card: true });
  try {
    assert.equal(viewSettled(section), true);
    assert.equal(section.querySelector("[data-widget-caption]").textContent, "Daily activity");
    view$.next(ready("Participation"));
    assert.equal(section.querySelector("[data-widget-caption]").textContent, "Participation");
    assert.equal(section.querySelector("iframe"), null);
  } finally {
    handle.destroy();
  }
  assert.equal(section.querySelector("[data-widget-caption]"), null);
});

test("the first-screen report names each widget's kind, state and renderer", () => {
  const { document } = new JSDOM("<!doctype html><body></body>").window;
  const shell = document.body.appendChild(document.createElement("main"));
  const add = (section, viewId) => {
    const adopted = shell.appendChild(document.importNode(section, true));
    adopted.dataset.viewId = viewId;
    return adopted;
  };
  add(embed({ state: "drawn", chart: "rendered" }), "chart");
  add(embed({ state: "drawn", chart: "drawing" }), "slow");
  add(embed({ state: "blocked" }), "blocked");
  add(embed({ status: VIEW_EMBED_UNAVAILABLE }), "chunk");
  // A chart that drew its error box, and a renderer that never loaded.
  const broken = add(embed({ state: "drawn", chart: "error" }), "broken");
  broken.querySelector(".pages-chart").append(
    Object.assign(document.createElement("p"), {
      className: "pages-chart-message",
      textContent: "Failed to fetch dynamically imported module: blob:x",
    }),
  );
  const unloaded = add(embed(), "unloaded");
  Object.assign(unloaded.querySelector(".wordgard-view-canvas"), {
    textContent: "This view couldn't be loaded.",
  }).dataset.viewLoad = "failed";
  const widget = add(embed(), "widget");
  widget
    .querySelector(".wordgard-view-canvas")
    .append(Object.assign(document.createElement("p"), { textContent: "Daily activity" }));
  widget.querySelector(".wordgard-view-canvas > p").dataset.widgetCaption = "";
  const diagram = shell.appendChild(document.createElement("div"));
  diagram.className = "wordgard-diagram";
  diagram.innerHTML = '<div class="wordgard-diagram-canvas"><svg></svg></div>';
  const table = shell.appendChild(document.createElement("div"));
  table.className = "wordgard-dataframe-table";
  table.innerHTML =
    '<div class="wordgard-dataframe-body"><p>Data unavailable</p></div><div class="wordgard-dataframe-canvas"></div>';
  // Sift's header row, a windowed placeholder row and skeleton cells are no data.
  const loading = shell.appendChild(document.createElement("div"));
  loading.className = "wordgard-dataframe-table";
  loading.innerHTML =
    '<div class="wordgard-dataframe-body"></div><div class="wordgard-dataframe-canvas">' +
    '<div class="sift-header-row" role="row"></div>' +
    '<div class="sift-row sift-row-placeholder" role="row"><div class="sift-cell"></div></div>' +
    '<div class="sift-row" role="row"><div class="sift-cell sift-cell-skeleton"></div></div></div>';
  const rows = shell.appendChild(document.createElement("div"));
  rows.className = "wordgard-dataframe-table";
  rows.innerHTML =
    '<div class="wordgard-dataframe-body"></div><div class="wordgard-dataframe-canvas">' +
    '<div class="sift-row" role="row"><div class="sift-cell">mcp</div></div></div>';

  // Settled tables that hold no data cell: zero rows, a source the Page
  // doesn't hold, and Sift's own error box.
  for (const inner of [
    '<div class="sift-empty-state"><div class="sift-empty-text">No matching rows</div></div>',
    '<p class="wordgard-dataframe-missing">This source is not on this Page.</p>',
    '<div class="sift-root" role="alert">Error: the file could not be read.</div>',
  ]) {
    const settled = shell.appendChild(document.createElement("div"));
    settled.className = "wordgard-dataframe-table";
    settled.innerHTML = `<div class="wordgard-dataframe-body"><p hidden></p></div><div class="wordgard-dataframe-canvas">${inner}</div>`;
  }

  for (const state of ["drawn", "waiting", "unavailable"]) {
    const figure = shell.appendChild(document.createElement("span"));
    figure.className = "pages-component-figure";
    Object.assign(figure.dataset, { component: "Stat", state });
    if (state === "unavailable") figure.title = "This Page has no runs source.";
  }

  assert.deepEqual(
    firstScreenReport(shell).map(({ kind, id, state, renderer }) => [kind, id, state, renderer]),
    [
      ["view", "chart", "drawn", "chart"],
      ["view", "slow", "waiting", "chart"],
      ["view", "blocked", "blocked", "chart"],
      ["view", "chunk", "failed", "chart"],
      ["view", "broken", "failed", "chart"],
      ["view", "unloaded", "failed", "chart"],
      ["view", "widget", "drawn", "caption"],
      ["diagram", "0", "drawn", "mermaid"],
      ["dataframe", "0", "failed", "sift"],
      ["dataframe", "1", "waiting", "sift"],
      ["dataframe", "2", "drawn", "sift"],
      ["dataframe", "3", "drawn", "sift"],
      ["dataframe", "4", "failed", "sift"],
      ["dataframe", "5", "failed", "sift"],
      ["component", "Stat-0", "drawn", "component"],
      ["component", "Stat-1", "waiting", "component"],
      ["component", "Stat-2", "failed", "component"],
    ],
  );
  assert.equal(firstScreenReport(shell).at(-1).message, "This Page has no runs source.");
  assert.equal(firstScreenReport(shell)[6].message, "Daily activity");
  assert.equal(
    firstScreenReport(shell)[4].message,
    "Failed to fetch dynamically imported module: blob:x",
  );
  assert.equal(firstScreenReport(shell)[5].message, "This view couldn't be loaded.");
  assert.equal(viewSettled(unloaded), true, "a renderer that didn't load has given up");
});

const view = (state, fields = {}) => ({
  kind: "view",
  id: "timings_chart",
  state,
  message: "",
  renderer: "chart",
  ...fields,
});

test("a first screen is stored only when every widget finished and every view drew", () => {
  const prose = { kind: "image", id: "0", state: "drawn", message: "", renderer: "image" };
  assert.equal(unfinishedFirstScreen([]), null, "prose alone is whole");
  assert.equal(unfinishedFirstScreen([view("drawn"), prose]), null);
  assert.equal(unfinishedFirstScreen([view("drawn", { renderer: "caption" })]), null);
  assert.equal(unfinishedFirstScreen([prose, view("waiting")]), "waiting");
  assert.equal(unfinishedFirstScreen([prose, view("failed")]), "failed");
  assert.equal(unfinishedFirstScreen([prose, view("blocked")]), "failed");
  assert.equal(unfinishedFirstScreen([view("failed"), view("waiting")]), "waiting");
  // A table's error may be a failed fetch or sources that haven't arrived.
  assert.equal(unfinishedFirstScreen([{ ...prose, kind: "dataframe", state: "failed" }]), "failed");
  assert.equal(unfinishedFirstScreen([{ ...prose, kind: "dataframe", state: "drawn" }]), null);
  assert.equal(unfinishedFirstScreen([{ ...prose, kind: "component", state: "failed" }]), "failed");
  // A diagram or image that gave up is drawn as the Page shows it.
  for (const kind of ["diagram", "dataframe", "image"]) {
    if (kind !== "dataframe")
      assert.equal(unfinishedFirstScreen([{ ...prose, kind, state: "failed" }]), null, kind);
    assert.equal(unfinishedFirstScreen([{ ...prose, kind, state: "waiting" }]), "waiting", kind);
  }
});

test("a declined first screen stops before the raster with its reason and report", async () => {
  const declined = new CardDrawDeclined("waiting", []);
  assert.equal(declined.name, "CardDrawDeclined");
  assert.equal(declined.reason, "waiting");
  // An empty Page refuses before any frame or rasterizer loads.
  await assert.rejects(
    renderCardImages({ doc: page(""), pageId: "p", signal: new AbortController().signal }),
    /no first screen/,
  );
});
