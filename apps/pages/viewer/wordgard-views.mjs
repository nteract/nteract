// @ts-check
// Draws each view node (`figure[data-pages-view]`, one `view_id`) as its
// chart. The node is an atomic leaf that stores only the view's id; the view
// itself is a host-written document (view-replicas.mjs) whose spec reads the
// Page's sources (page-source-store.mjs). Selecting the node and pressing
// Backspace removes the embed; the view document stays.
//
// The embed is bare: the view's title, the chart with no card around it, and the
// Maximize control Mermaid diagrams have. Each embed loads its renderer chunk
// and reads its view and sources near the viewport.
//
// Until its chart draws, an embed reserves the height the chart last drew at
// in this browser (view-heights.mjs), or wordgard.css's default, so the Page
// below it holds still while the chunk, the view and the data load. The
// reserve is one inline custom property, `--pages-view-reserve`; the CSS
// applies it and releases it once the embed shows a chart or a sentence that
// stays.
import { Decoration, Widget } from "wordgard/editor";
import { Elt } from "wordgard/doc";
import { PagesView } from "../model/wordgard-doc.mjs";
import { readViewNode } from "../shared/views.mjs";
import { viewHeight } from "./view-heights.mjs";
import { dataframeLifecycle } from "./wordgard-dataframes.mjs";
import { reportRendererUnavailable } from "./wordgard-widgets.mjs";

/**
 * @typedef {import("rxjs").Observable<import("./view-store.mjs").ViewProjection>} ViewProjectionStream
 * @typedef {import("rxjs").Observable<import("./page-source-store.mjs").SourcesAnswerState>} SourcesAnswerStream
 * @typedef {import("rxjs").SchedulerLike} SchedulerLike
 * @typedef {import("./embed-discussion.mjs").EmbedComments} EmbedComments
 * @typedef {import("./page-source-store.mjs").PageSourceStore} PageSourceStore
 * @typedef {import("./view-heights.mjs").ViewHeightsStore} ViewHeightsStore
 * @typedef {import("./wordgard-dataframes.mjs").ViewportObserve} ViewportObserve
 * @typedef {import("./wordgard-dataframes.mjs").DataframeLifecycleHandle} DataframeLifecycleHandle
 * @typedef {import("./view-output.mjs").ViewOutputOptions} ViewOutputOptions
 * @typedef {{
 *   hold(viewId: string): { view$: ViewProjectionStream; release(): void };
 * }} ViewReplicasLike
 * @typedef {{
 *   mount(container: HTMLElement, options: ViewOutputOptions): { destroy(): void };
 * }} ViewRendererModule
 * @typedef {{
 *   dom: HTMLElement;
 *   canvas: HTMLDivElement;
 *   status: HTMLParagraphElement;
 *   announce: HTMLParagraphElement;
 * }} ViewFrame
 * @typedef {{
 *   viewId: string;
 *   views: ViewReplicasLike | null;
 *   sources: PageSourceStore | null;
 *   sourcesAnswer$: SourcesAnswerStream | null;
 *   eager: boolean;
 *   card: boolean;
 *   heights: ViewHeightsStore | null;
 *   comments: EmbedComments | null;
 * }} ViewEmbedValue
 * @typedef {{
 *   lifecycle: DataframeLifecycleHandle;
 *   recorder: { connect(): void; disconnect(): void };
 * }} ViewEmbedMountState
 */

/**
 * @param {EventTarget | null} target
 * @param {string} selector
 * @returns {Element | null}
 */
const closestElement = (target, selector) => {
  const el = /** @type {{ closest?: (s: string) => Element | null } | null} */ (target);
  return el?.closest?.(selector) ?? null;
};

/** The chart chunk, with `mount(container, { view$, sources, sourcesAnswer$
 * })` returning `{ destroy }`.
 * @returns {Promise<ViewRendererModule>} */
export const VIEW_RENDERER = () => import("./view-output.mjs");

/** What an embed says before its chart chunk is drawing, and if the chunk
 * can't load. */
export const VIEW_EMBED_STATUS = Object.freeze({
  waiting: "This chart loads when you scroll to it.",
  loading: "Loading chart…",
});
export const VIEW_EMBED_UNAVAILABLE = "Chart unavailable.";
/** What an embed says on a Page that can't hold views. */
export const VIEW_NOT_HERE = "This chart isn't on this Page.";
/** The custom property that holds an embed's remembered height. */
export const VIEW_RESERVE_PROPERTY = "--pages-view-reserve";

/** Let the browser select and copy an output diagnostic and operate the
 * embed’s controls. Clicking the rest of the embed selects the view node.
 * @param {Event} event
 * @returns {boolean} */
export const viewEventReachesEditor = (event) =>
  !closestElement(
    event.target,
    ".wordgard-diagram-actions, .pages-anywidget-view > p, .pages-anywidget-view > button",
  );

/** The embed's frame: the canvas the chart chunk draws into, and a status
 * line for the time before it draws. `heights` (view-heights.mjs) supplies
 * the height to reserve when this browser has drawn the chart before.
 * @param {{ viewId: string; heights?: ViewHeightsStore | null }} options
 * @returns {ViewFrame} */
export function viewFrame({ viewId, heights = null }) {
  const dom = document.createElement("section");
  dom.className = "wordgard-widget wordgard-view-embed";
  dom.dataset.viewId = viewId;
  const reserve = heights?.read(viewId) ?? null;
  if (reserve !== null) dom.style.setProperty(VIEW_RESERVE_PROPERTY, `${reserve}px`);
  dom.setAttribute("aria-roledescription", "chart");
  const canvas = dom.appendChild(document.createElement("div"));
  canvas.className = "wordgard-view-canvas";
  const status = dom.appendChild(document.createElement("p"));
  status.className = "wordgard-view-status";
  status.textContent = VIEW_EMBED_STATUS.waiting;
  const announce = dom.appendChild(document.createElement("p"));
  announce.className = "sr-only";
  announce.setAttribute("role", "status");
  return { dom, canvas, status, announce };
}

/**
 * One embed's lifecycle, under dataframeLifecycle's rules: nothing happens
 * until the embed nears the viewport (or at once, `eager`). Then the chart
 * chunk loads and the embed holds its view for as long as the chart is
 * mounted, so an embed that never came near the viewport costs no lookup
 * and no timer. The chart stays mounted until the embed is disconnected past
 * its park, offscreen included; view-replicas.mjs takes the slot of a held
 * view whose document is missing when another view needs it.
 *
 * The section carries `data-embed-state="failed"` while the lifecycle is in
 * its failed state (the chunk didn't load), so wordgard.css releases the
 * reserve around "Chart unavailable."
 * @param {{
 *   viewId: string;
 *   views: ViewReplicasLike | null | undefined;
 *   sources: PageSourceStore | null | undefined;
 *   sourcesAnswer$?: SourcesAnswerStream | null;
 *   frame: ViewFrame;
 *   load?: () => Promise<ViewRendererModule>;
 *   onUnavailable?: (() => void) | null;
 *   comments?: EmbedComments | null;
 *   card?: boolean;
 *   delay?: number;
 *   park?: number;
 *   observe?: ViewportObserve;
 *   scheduler?: SchedulerLike;
 * }} options
 * @returns {DataframeLifecycleHandle}
 */
export function viewLifecycle({
  viewId,
  views,
  sources,
  sourcesAnswer$ = null,
  frame,
  load = VIEW_RENDERER,
  onUnavailable = reportRendererUnavailable,
  comments = null,
  card = false,
  ...options
}) {
  const mirror = () => {
    if (!frame.dom?.dataset) return;
    if (lifecycle.state === "failed") frame.dom.dataset.embedState = "failed";
    else delete frame.dom.dataset.embedState;
  };
  const lifecycle = dataframeLifecycle({
    ...frame,
    load: () =>
      load().then((chunk) => ({
        /** @param {HTMLElement} canvas */
        mount: (canvas) => {
          // A Page without views reads every view as not on this Page: a
          // sentence that stays, like a blocked view (view-draw.mjs).
          if (!views || !sources) {
            canvas.textContent = VIEW_NOT_HERE;
            if (canvas.dataset) canvas.dataset.viewState = "blocked";
            return {
              destroy() {
                canvas.textContent = "";
                if (canvas.dataset) delete canvas.dataset.viewState;
              },
            };
          }
          // A held view asks for its document for as long as the chart is
          // mounted (view-replicas.mjs).
          const held = views.hold(viewId);
          /** @type {{ destroy(): void }} */
          let chart;
          try {
            chart = chunk.mount(canvas, {
              view$: held.view$,
              card,
              sources,
              ...(sourcesAnswer$ && { sourcesAnswer$ }),
              ...(comments && {
                comments: {
                  allowed: comments.allowed,
                  count: () => comments.count?.(frame.dom) ?? 0,
                  show: () => comments.show?.(frame.dom),
                  open: () => comments.open(frame.dom),
                },
              }),
            });
          } catch (error) {
            held.release();
            throw error;
          }
          return {
            destroy() {
              // A chart that throws while tearing down still lets go of
              // its view, so its slot frees.
              try {
                chart.destroy();
              } catch {
              } finally {
                held.release();
              }
            },
          };
        },
      })),
    attrs: {},
    texts: VIEW_EMBED_STATUS,
    unavailable: VIEW_EMBED_UNAVAILABLE,
    onUnavailable: () => {
      mirror();
      onUnavailable?.();
    },
    ...options,
  });
  return {
    connect() {
      lifecycle.connect();
      mirror();
    },
    disconnect() {
      lifecycle.disconnect();
      mirror();
    },
    get state() {
      return lifecycle.state;
    },
  };
}

/** Whether the embed shows its view drawn (view-draw.mjs "drawn") as a chart
 * Vega has finished (vega-chart.mjs "rendered").
 * @param {HTMLElement} dom
 * @returns {boolean} */
const chartDrawn = (dom) =>
  !!dom.querySelector?.(
    '.pages-view[data-view-state="drawn"] .pages-view-chart:not([hidden]) .pages-chart[data-chart-status="rendered"]',
  );

/** Whether a chart or diagram is open in the expanded viewer
 * (diagram-viewer.mjs): a modal over the Page that hides the root's
 * overflow, so the Page behind it isn't laid out as a reader sees it.
 * @param {HTMLElement} dom
 * @returns {boolean} */
const maximized = (dom) => !!dom.ownerDocument?.querySelector?.(".diagram-viewer[open]");

/**
 * Remembers the height an embed's chart draws at in `heights`
 * (view-heights.mjs), so the next render reserves it. It writes only while
 * the chart is drawn and nothing is maximized, in whole CSS px, and only a
 * height that changed. `connect` starts watching the section's size and
 * `disconnect` stops; without `heights` or a ResizeObserver it does nothing.
 * @param {{
 *   dom: HTMLElement;
 *   viewId: string;
 *   heights?: ViewHeightsStore | null;
 *   Observer?: typeof ResizeObserver;
 * }} options
 * @returns {{ connect(): void; disconnect(): void }}
 */
export function heightRecorder({ dom, viewId, heights, Observer = globalThis.ResizeObserver }) {
  /** @type {ResizeObserver | null} */
  let observer = null;
  let recorded = heights?.read(viewId) ?? null;
  /** @param {ResizeObserverEntry[]} entries */
  const record = (entries) => {
    if (!heights || !chartDrawn(dom) || maximized(dom)) return;
    const box = entries.at(-1)?.borderBoxSize?.[0];
    const px = viewHeight(box ? box.blockSize : dom.getBoundingClientRect().height);
    if (px === null || px === recorded) return;
    recorded = heights.write(viewId, px) ?? recorded;
  };
  return {
    connect() {
      if (!heights || !Observer || observer) return;
      observer = new Observer(record);
      observer.observe(dom);
    },
    disconnect() {
      observer?.disconnect();
      observer = null;
    },
  };
}

/** @type {WeakMap<Node, ViewEmbedMountState>} */
const mounted = new WeakMap();

/** A watcher that reports every embed near the viewport at once.
 * @type {ViewportObserve} */
const alwaysNear = (_element, onChange) => {
  onChange(true);
  return () => {};
};

/** @type {Widget.Type<ViewEmbedValue>} */
const viewEmbed = Widget.define({
  eq: (a, b) =>
    a.viewId === b.viewId &&
    a.views === b.views &&
    a.sources === b.sources &&
    a.sourcesAnswer$ === b.sourcesAnswer$ &&
    a.eager === b.eager &&
    a.heights === b.heights &&
    a.comments === b.comments &&
    a.card === b.card,
  render(attrs) {
    const frame = viewFrame(attrs);
    mounted.set(frame.dom, {
      lifecycle: viewLifecycle({
        viewId: attrs.viewId,
        views: attrs.views,
        sources: attrs.sources,
        sourcesAnswer$: attrs.sourcesAnswer$,
        comments: attrs.comments,
        card: attrs.card,
        frame,
        ...(attrs.eager && { observe: alwaysNear }),
      }),
      recorder: heightRecorder({ dom: frame.dom, viewId: attrs.viewId, heights: attrs.heights }),
    });
    return frame.dom;
  },
  connect(_value, dom) {
    const embed = mounted.get(dom);
    embed?.lifecycle.connect();
    embed?.recorder.connect();
  },
  disconnect(_value, dom) {
    const embed = mounted.get(dom);
    embed?.recorder.disconnect();
    embed?.lifecycle.disconnect();
  },
  propagateEvent: viewEventReachesEditor,
});

/**
 * Editor config that draws every view node (the Page model's PagesView) as
 * its chart. `views` is the Page's view replicas (view-replicas.mjs) and
 * `sources` its source store; without them every embed says its chart isn't
 * on this Page. `sourcesAnswer$` says what the Page knows about its sources
 * document (page-source-store.mjs `sourcesAnswer$`), so a chart waits for a
 * source the store hasn't read yet rather than drawing without it. `eager` draws each chart at once rather than near the
 * viewport. `heights` (view-heights.mjs) remembers each chart's drawn height
 * for the next render's reserve; without it every embed reserves the
 * default. An editor without this config draws
 * the node's own inert figure, as a card does.
 * @param {{
 *   views?: ViewReplicasLike | null;
 *   sources?: PageSourceStore | null;
 *   sourcesAnswer$?: SourcesAnswerStream | null;
 *   eager?: boolean;
 *   card?: boolean;
 *   heights?: ViewHeightsStore | null;
 *   comments?: EmbedComments | null;
 * }} [options]
 */
export function wordgardViews({
  views = null,
  sources = null,
  sourcesAnswer$ = null,
  eager = false,
  card = false,
  heights = null,
  comments = null,
} = {}) {
  return [
    Decoration.Tag.shape(
      PagesView,
      // Wordgard adds selection attributes to an Elt in place. A bare
      // Widget gets wrapped/unwrapped instead, reparenting and reloading any
      // iframe inside it even though the widget itself is reused.
      (tag) =>
        Elt.mk("div", { class: "wordgard-view-node" }, [
          viewEmbed.of({
            viewId: readViewNode(tag.param)?.view_id ?? "",
            views,
            sources,
            sourcesAnswer$,
            eager,
            card,
            heights,
            comments,
          }),
        ]),
      { atom: true },
    ),
  ];
}
