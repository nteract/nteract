// Draws each view node (`figure[data-pages-view]`, one `view_id`) as its
// chart. The node is an atomic leaf that stores only the view's id; the view
// itself is a host-written document (view-replicas.ts) whose spec reads the
// Page's sources (page-source-store.ts). Selecting the node and pressing
// Backspace removes the embed; the view document stays.
//
// The embed is bare: the view's title, the chart with no card around it, and the
// Maximize control Mermaid diagrams have. Each embed loads its renderer chunk
// and reads its view and sources near the viewport.
//
// Until its chart draws, an embed reserves the height the chart last drew at
// in this browser (view-heights.ts), or wordgard.css's default, so the Page
// below it holds still while the chunk, the view and the data load. The
// reserve is one inline custom property, `--pages-view-reserve`; the CSS
// applies it and releases it once the embed shows a chart or a sentence that
// stays.
import { watchFigure } from "./capture-figure.ts";
import { clearSavedFigure, figureBlocked, showSavedFigure } from "./saved-figure.ts";
import type { WordgardReplica } from "./WordgardEditor.tsx";
import { Decoration, Widget } from "wordgard/editor";
import { Elt } from "wordgard/doc";
import { PagesView } from "../model/wordgard-doc.ts";
import { readViewNode } from "../shared/views.ts";
import { matchesCurrentFocus } from "./expanded-history.ts";
import * as viewOutput from "./view-output.ts";
import { viewHeight } from "./view-heights.ts";
import { applyWideAttribute, widePreference } from "./wide-blocks.ts";
import { dataframeLifecycle } from "./wordgard-dataframes.ts";
import { reportRendererUnavailable } from "./wordgard-widgets.ts";

export type ViewProjectionStream = import("rxjs").Observable<
  import("./view-store.ts").ViewProjection
>;
export type SourcesAnswerStream = import("rxjs").Observable<
  import("./page-source-store.ts").SourcesAnswerState
>;
export type StateDocStream = import("rxjs").Observable<
  import("../shared/view-state.ts").ViewStateDocShape | undefined
>;
export type SchedulerLike = import("rxjs").SchedulerLike;
export type EmbedComments = import("./embed-discussion.ts").EmbedComments;
export type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
export type ViewHeightsStore = import("./view-heights.ts").ViewHeightsStore;
export type ViewportObserve = import("./wordgard-dataframes.ts").ViewportObserve;
export type DataframeLifecycleHandle = import("./wordgard-dataframes.ts").DataframeLifecycleHandle;
export type ViewOutputOptions = import("./view-output.ts").ViewOutputOptions;
export type SnapshotRasterizer = import("./view-output.ts").SnapshotRasterizer;
/** The theme an executable view's frame follows (module-view.ts `theme`). */
export type ViewTheme = Pick<import("./theme.ts").ThemeStore, "getSnapshot" | "subscribe">;
export type ViewReplicasLike = {
  hold(viewId: string): { view$: ViewProjectionStream; release(): void };
};
export type ViewRendererModule = {
  mount(container: HTMLElement, options: ViewOutputOptions): { destroy(): void };
};
export type ViewFrame = {
  dom: HTMLElement;
  canvas: HTMLDivElement;
  status: HTMLParagraphElement;
  announce: HTMLParagraphElement;
};
export type ViewEmbedValue = {
  viewId: string;
  views: ViewReplicasLike | null;
  sources: PageSourceStore | null;
  sourcesAnswer$: SourcesAnswerStream | null;
  stateDoc$: StateDocStream | null;
  eager: boolean;
  card: boolean;
  snapshotRasterizer: SnapshotRasterizer | null;
  heights: ViewHeightsStore | null;
  comments: EmbedComments | null;
  session?: WordgardReplica;
  theme: ViewTheme | null;
};
export type ViewEmbedMountState = {
  lifecycle: DataframeLifecycleHandle;
  recorder: { connect(): void; disconnect(): void };
};

const closestElement = (target: EventTarget | null, selector: string): Element | null => {
  const el = target as { closest?: (s: string) => Element | null } | null;
  return el?.closest?.(selector) ?? null;
};

// Keep the small dispatcher with the editor so a visible embed can ask
// for its document immediately. Only the selected renderer loads on demand.
export const VIEW_RENDERER = async (): Promise<ViewRendererModule> => viewOutput;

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

/**
 * Let the browser select and copy an output diagnostic and operate the
 * embed’s controls. Clicking the rest of the embed selects the view node.
 */
export const viewEventReachesEditor = (event: Event): boolean =>
  !closestElement(
    event.target,
    ".wordgard-diagram-actions, .pages-view-local-badge, .pages-view-reset, .pages-anywidget-view > p, .pages-anywidget-view > button",
  );

/**
 * The embed's frame: the canvas the chart chunk draws into, and a status
 * line for the time before it draws. `heights` (view-heights.ts) supplies
 * the height to reserve when this browser has drawn the chart before.
 */
function viewHeightKey(viewId: string, wide: boolean): string {
  return wide ? `${viewId}@wide` : viewId;
}

export function viewFrame({
  viewId,
  heights = null,
}: {
  viewId: string;
  heights?: ViewHeightsStore | null;
}): ViewFrame {
  const dom = document.createElement("section");
  dom.className = "wordgard-widget wordgard-view-embed";
  dom.dataset.viewId = viewId;
  const wide = widePreference(null, `view:${viewId}`, false);
  const reserve = heights?.read(viewHeightKey(viewId, wide)) ?? null;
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
 * its park, offscreen included; view-replicas.ts takes the slot of a held
 * view whose document is missing when another view needs it.
 *
 * The section carries `data-embed-state="failed"` while the lifecycle is in
 * its failed state (the chunk didn't load), so wordgard.css releases the
 * reserve around "Chart unavailable."
 */
export function viewLifecycle({
  viewId,
  views,
  sources,
  sourcesAnswer$ = null,
  stateDoc$ = null,
  frame,
  load = VIEW_RENDERER,
  onUnavailable = reportRendererUnavailable,
  comments = null,
  card = false,
  snapshotRasterizer = null,
  session,
  theme = null,
  ...options
}: {
  viewId: string;
  views: ViewReplicasLike | null | undefined;
  sources: PageSourceStore | null | undefined;
  sourcesAnswer$?: SourcesAnswerStream | null;
  stateDoc$?: StateDocStream | null;
  frame: ViewFrame;
  load?: () => Promise<ViewRendererModule>;
  onUnavailable?: (() => void) | null;
  comments?: EmbedComments | null;
  card?: boolean;
  snapshotRasterizer?: SnapshotRasterizer | null;
  session?: WordgardReplica;
  theme?: ViewTheme | null;
  delay?: number;
  park?: number;
  observe?: ViewportObserve;
  scheduler?: SchedulerLike;
}): DataframeLifecycleHandle {
  const mirror = () => {
    if (!frame.dom?.dataset) return;
    if (lifecycle.state === "failed") frame.dom.dataset.embedState = "failed";
    else delete frame.dom.dataset.embedState;
  };
  // Lazy embeds can display an image before they hold a view. Once
  // mounted, watchFigure takes over admission and capture together.
  let openingAccess: import("rxjs").Subscription | undefined;
  const lifecycle = dataframeLifecycle({
    ...frame,
    load: () =>
      load().then((chunk) => ({
        mount: (canvas: HTMLElement) => {
          // A Page without views reads every view as not on this Page: a
          // sentence that stays, like a blocked view (view-draw.ts).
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
          // mounted (view-replicas.ts).
          const held = views.hold(viewId);
          const localViewState =
            !stateDoc$ && !card && !session?.canWrite ? session?.localViewState : null;

          let chart: { destroy(): void };
          try {
            chart = chunk.mount(canvas, {
              view$: held.view$,
              syncState$: session?.sync$?.state$,
              card,
              ...(snapshotRasterizer && { snapshotRasterizer }),
              ...(theme && { theme }),
              sources,
              ...(sourcesAnswer$ && { sourcesAnswer$ }),
              // An explicit `stateDoc$` (used on read-only render pages) stays
              // strictly read-only and never pairs with a session's demand/save.
              ...(stateDoc$
                ? { stateDoc$ }
                : session?.viewState
                  ? {
                      stateDoc$: localViewState?.doc$ ?? session.viewState.doc$,
                      demandState: () => session.viewState!.demand(),
                    }
                  : {}),
              ...(!stateDoc$ &&
                !card &&
                session?.saveViewState &&
                session.canWrite && {
                  saveViewState: (
                    req: import("../shared/view-state.ts").StatePatchRequest,
                    opts?: { keepalive?: boolean },
                  ) => session.saveViewState!(req, opts),
                }),
              ...(localViewState && { localViewState }),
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
          const controller = new AbortController();
          if (session) {
            openingAccess?.unsubscribe();
            watchFigure(session, frame.dom, held.view$, sources, controller.signal);
          }
          return {
            destroy() {
              controller.abort();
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
      openingAccess?.unsubscribe();
      if (session)
        openingAccess = session.phase$?.state$.subscribe(() => {
          if (figureBlocked(session)) clearSavedFigure(frame.dom);
        });
      lifecycle.connect();
      mirror();
    },
    disconnect() {
      openingAccess?.unsubscribe();
      lifecycle.disconnect();
      mirror();
    },
    get state() {
      return lifecycle.state;
    },
  };
}

/**
 * Whether the embed shows its view drawn (view-draw.ts "drawn") as a chart
 * Vega has finished (vega-chart.ts "rendered").
 */
const chartDrawn = (dom: HTMLElement): boolean =>
  !!dom.querySelector?.(
    '.pages-view[data-view-state="drawn"] .pages-view-chart:not([hidden]) .pages-chart[data-chart-status="rendered"]',
  );

/**
 * Expanded charts and diagrams change the Page layout temporarily.
 */
const maximized = (dom: HTMLElement): boolean =>
  !!dom.ownerDocument?.querySelector?.(
    ".diagram-viewer[open], .pages-chart[popover], .pages-anywidget-view[popover]",
  );

/**
 * Remembers the height an embed's chart draws at in `heights`
 * (view-heights.ts), so the next render reserves it. It writes only while
 * the chart is drawn and nothing is maximized, in whole CSS px, and only a
 * height that changed. `connect` starts watching the section's size and
 * `disconnect` stops; without `heights` or a ResizeObserver it does nothing.
 */
export function heightRecorder({
  dom,
  viewId,
  heights,
  Observer = globalThis.ResizeObserver,
}: {
  dom: HTMLElement;
  viewId: string;
  heights?: ViewHeightsStore | null;
  Observer?: typeof ResizeObserver;
}): { connect(): void; disconnect(): void } {
  let observer: ResizeObserver | null = null;
  const isWide = () => dom.closest(".wordgard-view-node")?.getAttribute("data-wide") === "true";
  const currentKey = () => viewHeightKey(viewId, isWide());
  let lastKey = currentKey();
  let recorded = heights?.read(lastKey) ?? null;

  const record = (entries: ResizeObserverEntry[]) => {
    if (!heights || !chartDrawn(dom) || maximized(dom)) return;
    const key = currentKey();
    if (key !== lastKey) {
      lastKey = key;
      recorded = heights.read(key) ?? null;
    }
    const box = entries.at(-1)?.borderBoxSize?.[0];
    const px = viewHeight(box ? box.blockSize : dom.getBoundingClientRect().height);
    if (px === null || px === recorded) return;
    recorded = heights.write(key, px) ?? recorded;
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

const mounted: WeakMap<Node, ViewEmbedMountState> = new WeakMap();

/**
 * A watcher that reports every embed near the viewport at once.
 */
const alwaysNear: ViewportObserve = (_element, onChange) => {
  onChange(true);
  return () => {};
};

const viewEmbed: Widget.Type<ViewEmbedValue> = Widget.define({
  eq: (a, b) =>
    a.viewId === b.viewId &&
    a.views === b.views &&
    a.sources === b.sources &&
    a.sourcesAnswer$ === b.sourcesAnswer$ &&
    a.stateDoc$ === b.stateDoc$ &&
    a.eager === b.eager &&
    a.heights === b.heights &&
    a.comments === b.comments &&
    a.card === b.card &&
    a.snapshotRasterizer === b.snapshotRasterizer &&
    a.session === b.session &&
    a.theme === b.theme,
  render(attrs) {
    const frame = viewFrame(attrs);
    const session = attrs.session;
    if (session) {
      frame.dom.dataset.opening = "";
      showSavedFigure(session, frame.dom, attrs.viewId);
    }
    mounted.set(frame.dom, {
      lifecycle: viewLifecycle({
        viewId: attrs.viewId,
        views: attrs.views,
        sources: attrs.sources,
        sourcesAnswer$: attrs.sourcesAnswer$,
        stateDoc$: attrs.stateDoc$,
        comments: attrs.comments,
        card: attrs.card,
        snapshotRasterizer: attrs.snapshotRasterizer,
        session: attrs.session,
        theme: attrs.theme,
        frame,
        ...((attrs.eager ||
          (!attrs.card &&
            matchesCurrentFocus(
              { kind: "view", id: attrs.viewId },
              frame.dom.ownerDocument.defaultView,
            ))) && { observe: alwaysNear }),
      }),
      recorder: heightRecorder({ dom: frame.dom, viewId: attrs.viewId, heights: attrs.heights }),
    });
    return frame.dom;
  },
  connect(value, dom) {
    if ("closest" in dom && typeof dom.closest === "function") {
      applyWideAttribute(
        dom.closest(".wordgard-view-node"),
        widePreference(null, `view:${value.viewId}`, false),
      );
    }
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
 * its chart. `views` is the Page's view replicas (view-replicas.ts) and
 * `sources` its source store; without them every embed says its chart isn't
 * on this Page. `sourcesAnswer$` says what the Page knows about its sources
 * document (page-source-store.ts `sourcesAnswer$`), so a chart waits for a
 * source the store hasn't read yet rather than drawing without it. `stateDoc$`
 * supplies a read-only `pages.state` stream when no `session` is present,
 * hydrating persisted view state without enabling writes. `eager` draws each chart at once rather than near the
 * viewport. `card` draws each view for a card picture, where an executable
 * view draws its title, unless `snapshotRasterizer` supplies the frame
 * rasterizer's text for a snapshot of its frame (view-output.ts). `heights`
 * (view-heights.ts) remembers each chart's drawn height
 * for the next render's reserve; without it every embed reserves the
 * default. `theme` is the theme an executable view's frame follows; without
 * it, the tab's (theme.ts `themeStore`). An editor without this config draws
 * the node's own inert figure, as a card does.
 */
export function wordgardViews({
  views = null,
  sources = null,
  sourcesAnswer$ = null,
  stateDoc$ = null,
  eager = false,
  card = false,
  snapshotRasterizer = null,
  heights = null,
  comments = null,
  session,
  theme = null,
}: {
  views?: ViewReplicasLike | null;
  sources?: PageSourceStore | null;
  sourcesAnswer$?: SourcesAnswerStream | null;
  stateDoc$?: StateDocStream | null;
  eager?: boolean;
  card?: boolean;
  snapshotRasterizer?: SnapshotRasterizer | null;
  heights?: ViewHeightsStore | null;
  comments?: EmbedComments | null;
  session?: WordgardReplica;
  theme?: ViewTheme | null;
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
            stateDoc$,
            eager,
            card,
            snapshotRasterizer,
            session,
            heights,
            comments,
            theme,
          }),
        ]),
      { atom: true },
    ),
  ];
}
