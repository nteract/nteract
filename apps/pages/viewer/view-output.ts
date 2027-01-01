import { Observable, distinctUntilChanged, scan, shareReplay, switchMap } from "rxjs";
import { preloadExecutableView } from "./view-preloads.ts";
import { loadFrameRuntime } from "./frame-runtime.ts";
import { viewPlaceholder } from "./view-placeholder.ts";
import { isExecutableView } from "../shared/output-view.ts";

export type ViewProjection = import("./view-store.ts").ViewProjection;
export type ViewRendererKind = "placeholder" | "anywidget" | "chart";
/** Resolves with the frame rasterizer's text (scripts/build-output.mjs
 * FRAME_RASTERIZER), which a card's snapshot request carries. */
export type SnapshotRasterizer = () => Promise<string>;
export type ViewOutputOptions = {
  view$: Observable<ViewProjection>;
  sources: import("./page-source-store.ts").PageSourceStore;
  sourcesAnswer$?: Observable<import("./page-source-store.ts").SourcesAnswerState>;
  stateDoc$?: Observable<import("../shared/view-state.ts").ViewStateDocShape | undefined> | null;
  demandState?: (() => () => void) | null;
  saveViewState?:
    | ((
        request: import("../shared/view-state.ts").StatePatchRequest,
        options?: { keepalive?: boolean },
      ) => Promise<import("./view-state-bridge.ts").SavePatchOutcome>)
    | null;
  localViewState?: import("./local-view-state.ts").LocalViewState | null;
  pageId?: string;
  comments?: import("./embed-discussion.ts").EmbedComments | null;
  card?: boolean;
  snapshotRasterizer?: SnapshotRasterizer;
  frameRuntime?: string | (() => string | Promise<string>);
  [key: string]: unknown;
};

// Select a renderer without teaching the chart executor about executable
// views. A media-type change tears down the previous renderer and its data.

export function mount(container: HTMLElement, options: ViewOutputOptions): { destroy(): void } {
  const view$ = options.view$.pipe(shareReplay({ bufferSize: 1, refCount: true }));
  const subscription = view$
    .pipe(
      scan(
        (previous: ViewRendererKind, p: ViewProjection): ViewRendererKind =>
          p.status !== "ready"
            ? previous
            : isExecutableView(p.view.media_type)
              ? "anywidget"
              : "chart",
        "placeholder" as ViewRendererKind,
      ),
      distinctUntilChanged(),
      switchMap(
        (kind) =>
          new Observable((subscriber) => {
            if (kind === "placeholder") {
              const { placeholder, message } = viewPlaceholder(container);
              const status = view$.subscribe((projection) => {
                placeholder.dataset.viewState =
                  projection.status === "unavailable" ? "blocked" : "waiting";
                message.textContent =
                  projection.status === "unavailable" ? projection.sentence : "Loading view…";
              });
              return () => {
                status.unsubscribe();
                placeholder.remove();
              };
            }
            // A grid card is a raster image. Its renderer cannot read an
            // opaque widget frame. Unless the caller supplies the frame
            // rasterizer for a snapshot of the frame (module-view.ts
            // `card`), draw its caption without mounting code.
            if (kind === "anywidget" && options.card && !options.snapshotRasterizer) {
              const caption = container.ownerDocument.createElement("p");
              caption.dataset.widgetCaption = "";
              container.append(caption);
              const titles = view$.subscribe((projection) => {
                const view = projection.status === "ready" ? projection.view : null;
                caption.textContent = view?.title || "Interactive view";
              });
              return () => {
                titles.unsubscribe();
                caption.remove();
              };
            }

            let mounted: { destroy(): void } | undefined;

            // Both renderers need the same runtime. Overlap its download with
            // the renderer import. The mount owns error reporting and retry.
            if (!options.frameRuntime) void loadFrameRuntime().catch(() => {});
            // The opening preview may already have started these downloads.
            if (kind === "anywidget") preloadExecutableView(container.ownerDocument);
            const loader =
              kind === "anywidget" ? import("./module-view.ts") : import("./view-chart.ts");
            void loader
              .then((renderer) => {
                if (subscriber.closed) return;
                mounted = renderer.mount(container, { ...options, view$ });
              })
              .catch(() => {
                if (subscriber.closed) return;
                container.textContent = "This view couldn't be loaded.";
                container.dataset.viewLoad = "failed";
              });
            return () => {
              mounted?.destroy();
              container.replaceChildren();
              delete container.dataset.viewLoad;
            };
          }),
      ),
    )
    .subscribe();
  return {
    destroy() {
      subscription.unsubscribe();
    },
  };
}
