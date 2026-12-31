// What a read-only draw's widgets show once mounted: each view, diagram,
// dataframe and image as drawn, failed, blocked or still waiting. The card
// shell (card-shell.ts) reports its first screen's views with `viewWidget`;
// the render page (render-page.ts) reports the whole Page with
// `renderWidgets`. Both read only the DOM the widgets draw.
import { RENDER_REPORT_LIMITS } from "../shared/render-report-limits.ts";
import type { RenderWidget, WidgetKind, WidgetState } from "../shared/render-report.ts";
import { VIEW_EMBED_UNAVAILABLE } from "./wordgard-views.ts";

/** The most characters of a status or failure message read here: as many as
 * the render report keeps. A caption's text is not cut here; for a render
 * report, `reportWithinLimits` cuts it as it cuts every message. */
const MESSAGE_CHARACTERS = RENDER_REPORT_LIMITS.widgetMessage;

/** One widget as a card reports it. `renderer` says what drew it. */
export type MountedWidget = {
  kind: WidgetKind;
  id: string;
  state: WidgetState;
  message: string;
  renderer: "chart" | "snapshot" | "caption" | "sift" | "mermaid" | "image" | "component";
};

/** A dataframe has drawn when a cell holds data: Sift's header row and its
 * windowed placeholder rows and skeleton cells don't count. */
export const DATA_CELL = ".sift-row:not(.sift-row-placeholder) .sift-cell:not(.sift-cell-skeleton)";

const text = (element: Element | null | undefined) =>
  (element?.textContent ?? "").trim().slice(0, MESSAGE_CHARACTERS);

const EMPTY_OUTPUT_FRAME = 'iframe[data-output-empty="true"]';
const EMPTY_VIEW_MESSAGE = "View rendered empty (0px height).";

/** A renderer chunk that didn't load (view-output.ts `data-view-load`). */
const LOAD_FAILED = "[data-view-load=failed]";

/**
 * Whether a view embed (wordgard-views.ts) is done: its chart finished
 * (vega-chart.ts `data-chart-status` past "drawing", drawn or in its error
 * state), or it shows a sentence that stays: a blocked view or data that
 * couldn't load (view-draw.ts), or a renderer or chart chunk that didn't
 * load.
 */
export function viewSettled(embed: Element): boolean {
  if (embed.querySelector("[data-widget-caption]")) return true;
  if (embed.querySelector(LOAD_FAILED)) return true;
  const view = embed.querySelector(".pages-view") as HTMLElement | null;
  const state = view?.dataset.viewState;
  // An executable view drawn as its frame's snapshot image.
  if (state === "drawn" && view?.dataset.viewRenderer === "snapshot") return true;
  if (state === "blocked" || state === "failed") return true;
  if (state === "drawn" && view) {
    const chart = view.querySelector(
      ".pages-view-chart:not([hidden]) .pages-chart",
    ) as HTMLElement | null;
    return !!chart && chart.dataset.chartStatus !== "drawing";
  }
  const status = embed.querySelector(":scope > .wordgard-view-status");
  return status?.textContent === VIEW_EMBED_UNAVAILABLE;
}

/**
 * The view embed's own widget: state and message from what it shows. A
 * chart that drew its error box, and a renderer that didn't load, have
 * failed: a card must not take either for a drawn view.
 */
export function viewWidget(embed: HTMLElement): MountedWidget {
  const id = embed.dataset.viewId ?? "";
  const caption = embed.querySelector("[data-widget-caption]");
  if (caption)
    return {
      kind: "view",
      id,
      state: "drawn",
      message: caption.textContent ?? "",
      renderer: "caption",
    };
  const load = embed.querySelector(LOAD_FAILED);
  if (load) return { kind: "view", id, state: "failed", message: text(load), renderer: "chart" };
  const view = embed.querySelector(".pages-view") as HTMLElement | null;
  const state = view?.dataset.viewState;
  const status = embed.querySelector(":scope > .wordgard-view-status");
  const chart = view?.querySelector(".pages-view-chart:not([hidden]) .pages-chart") as
    | HTMLElement
    | null
    | undefined;
  if (state === "drawn" && chart?.dataset.chartStatus === "error")
    return {
      kind: "view",
      id,
      state: "failed",
      message: text(chart.querySelector(".pages-chart-message")),
      renderer: "chart",
    };
  const message = (
    view?.querySelector("[role=status], p")?.textContent ??
    status?.textContent ??
    ""
  )
    .trim()
    .slice(0, MESSAGE_CHARACTERS);
  const renderer = view?.dataset.viewRenderer === "snapshot" ? "snapshot" : "chart";
  if (state === "blocked" || state === "failed")
    return { kind: "view", id, state, message, renderer };
  if (status?.textContent === VIEW_EMBED_UNAVAILABLE)
    return { kind: "view", id, state: "failed", message, renderer: "chart" };
  return {
    kind: "view",
    id,
    state: viewSettled(embed) ? "drawn" : "waiting",
    message: "",
    renderer,
  };
}

/**
 * A live executable view (module-view.ts outside card mode) draws a
 * `figure.pages-anywidget-view` and says how far it got in
 * `data-output-state`: `ready` has drawn, `failed` and `unavailable` have
 * given up with a message, unless `data-output-pending` says its view is
 * still coming, and anything else is still loading.
 */
function liveViewState(
  figure: HTMLElement,
  emptyAsFailed: boolean,
): { state: WidgetState; message: string } {
  const output = figure.dataset.outputState;
  if (output === "ready") {
    if (figure.querySelector(EMPTY_OUTPUT_FRAME))
      return emptyAsFailed
        ? { state: "failed", message: EMPTY_VIEW_MESSAGE }
        : { state: "waiting", message: "" };
    return { state: "drawn", message: "" };
  }
  if (
    output === "failed" ||
    (output === "unavailable" && figure.dataset.outputPending === undefined)
  )
    return { state: "failed", message: text(figure.querySelector(":scope > p")) };
  return { state: "waiting", message: "" };
}

/**
 * What a render page reads in a view embed beyond what a card reads
 * (viewWidget), or null when the card's reading stands:
 * - the placeholder view-output.ts draws until it knows the renderer:
 *   `blocked` with its sentence when the view isn't on the Page, else
 *   waiting;
 * - `unreachable` data, which nothing on a render page reconnects to fetch;
 * - a chart that rendered into an empty output frame. A card never holds
 *   that frame: its chart draws in a frame outside the shell and shows the
 *   snapshot, and a snapshot with nothing in it is the chart's error.
 */
function renderViewState(
  embed: HTMLElement,
  emptyAsFailed: boolean,
): { state: WidgetState; message: string } | null {
  const view = embed.querySelector(".pages-view") as HTMLElement | null;
  const placeholder = embed.querySelector(".pages-view-placeholder") as HTMLElement | null;
  if (!view && placeholder)
    return placeholder.dataset.viewState === "blocked"
      ? { state: "blocked", message: text(placeholder.querySelector(".pages-chart-message")) }
      : { state: "waiting", message: "" };
  if (view?.dataset.viewState === "unreachable")
    return { state: "failed", message: text(view.querySelector("[role=status], p")) };
  const chart = view?.querySelector(".pages-view-chart:not([hidden]) .pages-chart") as
    | HTMLElement
    | null
    | undefined;
  if (
    view?.dataset.viewState === "drawn" &&
    chart?.dataset.chartStatus === "rendered" &&
    embed.querySelector(EMPTY_OUTPUT_FRAME)
  )
    return emptyAsFailed
      ? { state: "failed", message: EMPTY_VIEW_MESSAGE }
      : { state: "waiting", message: "" };
  return null;
}

/** A zero-row table: Sift shows its empty state in place of rows. */
const emptyTable = (canvas: Element | null | undefined) => {
  const empty = canvas?.querySelector(".sift-empty-state") as HTMLElement | null | undefined;
  return !!empty && empty.style.display !== "none";
};

const height = (element: Element) => Math.round(element.getBoundingClientRect().height);

/**
 * What a dataframe table (`.wordgard-dataframe-table`) shows. It has drawn
 * when a cell holds data or Sift shows its zero-row state. It has failed
 * when Sift shows its own error box, the table follows a source the Page
 * doesn't hold, or the lifecycle's sentence says it can't be shown. Anything
 * else is still loading. The card shell and the render page both read this.
 */
export function dataframeState(table: Element): { state: WidgetState; message: string } {
  const canvas = table.querySelector(".wordgard-dataframe-canvas");
  const status = table.querySelector(".wordgard-dataframe-body > p") as HTMLElement | null;
  const shown = status && !status.hidden ? text(status) : "";
  const refusal = canvas?.querySelector("[role=alert], .wordgard-dataframe-missing");
  if (canvas?.querySelector(DATA_CELL) || emptyTable(canvas))
    return { state: "drawn", message: "" };
  if (refusal) return { state: "failed", message: text(refusal) };
  return { state: /unavailable|can't show/i.test(shown) ? "failed" : "waiting", message: shown };
}

/** Every trusted inline component under `root` (wordgard-components.ts), with
 * the reason one shows a dash instead of a value. */
export const componentWidgets = (
  root: Element,
): { element: HTMLElement; id: string; state: WidgetState; message: string }[] =>
  [...root.querySelectorAll<HTMLElement>(".pages-component-figure")].map((element, index) => {
    const { component = "component", state } = element.dataset;
    const failed = state === "unavailable";
    return {
      element,
      id: `${component}-${index}`,
      state: failed ? "failed" : state === "drawn" ? "drawn" : "waiting",
      message: failed ? element.title.slice(0, MESSAGE_CHARACTERS) : "",
    };
  });

/**
 * Each widget a render page drew under `root`, by kind in document order:
 * views, then diagrams, dataframes and images. Ids are the view id for a
 * view; for a dataframe, the source id of a source-bound table, else the
 * asset id of the asset it drew; the asset id for an image; and otherwise
 * the widget's index among its kind. A zero-row table has drawn.
 */
export function renderWidgets(
  root: Element,
  { emptyAsFailed = true }: { emptyAsFailed?: boolean } = {},
): RenderWidget[] {
  const widgets: RenderWidget[] = [];
  for (const node of root.querySelectorAll(".wordgard-view-embed")) {
    const embed = node as HTMLElement;
    const figure = embed.querySelector("figure.pages-anywidget-view") as HTMLElement | null;
    const card = figure?.closest(".pages-view");
    const { kind, id, state, message } =
      figure && !card
        ? { ...viewWidget(embed), ...liveViewState(figure, emptyAsFailed) }
        : { ...viewWidget(embed), ...renderViewState(embed, emptyAsFailed) };
    widgets.push({ kind, id, state, message, height: height(embed) });
  }
  root.querySelectorAll(".wordgard-diagram").forEach((diagram, index) => {
    const status = text(diagram.querySelector(":scope > p[role=status]"));
    const drawn = !!diagram.querySelector(".wordgard-diagram-canvas > svg");
    widgets.push({
      kind: "diagram",
      id: String(index),
      state: drawn ? "drawn" : /unavailable/i.test(status) ? "failed" : "waiting",
      message: drawn ? "" : status,
      height: height(diagram),
    });
  });
  root.querySelectorAll(".wordgard-dataframe-table").forEach((table, index) => {
    const canvas = table.querySelector(".wordgard-dataframe-canvas") as HTMLElement | null;
    widgets.push({
      kind: "dataframe",
      id: canvas?.dataset.sourceId ?? canvas?.dataset.assetId ?? String(index),
      ...dataframeState(table),
      height: height(table),
    });
  });
  root.querySelectorAll(".pages-image").forEach((node, index) => {
    const image = node as HTMLElement;
    const phase = image.dataset.imageState;
    const img = image.querySelector("img");
    const drawn = phase === "ready" && !!img?.complete && img.naturalWidth > 0;
    widgets.push({
      kind: "image",
      id: image.dataset.imageAssetId ?? String(index),
      state: drawn ? "drawn" : phase === "failed" ? "failed" : "waiting",
      message: phase === "failed" ? text(image.querySelector(".pages-image-slot")) : "",
      height: height(image),
    });
  });
  for (const { element, ...component } of componentWidgets(root))
    widgets.push({ kind: "component", ...component, height: height(element) });
  return widgets;
}

/** Whether every widget has drawn or given up. */
export const widgetsSettled = (widgets: readonly RenderWidget[]): boolean =>
  widgets.every((widget) => widget.state !== "waiting");
