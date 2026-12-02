// @ts-check
import { Observable, distinctUntilChanged, scan, shareReplay, switchMap } from "rxjs";
import { viewPlaceholder } from "./view-placeholder.mjs";
import { isExecutableView } from "../shared/anywidget-view.mjs";

/**
 * @typedef {import("./view-store.mjs").ViewProjection} ViewProjection
 * @typedef {"placeholder" | "anywidget" | "chart"} ViewRendererKind
 * @typedef {{
 *   view$: Observable<ViewProjection>;
 *   sources: import("./page-source-store.mjs").PageSourceStore;
 *   sourcesAnswer$?: Observable<import("./page-source-store.mjs").SourcesAnswerState>;
 *   pageId?: string;
 *   comments?: unknown;
 *   card?: boolean;
 *   [key: string]: unknown;
 * }} ViewOutputOptions
 */

// Select a renderer without teaching the chart executor about executable
// views. A media-type change tears down the previous renderer and its data.
/**
 * @param {HTMLElement} container
 * @param {ViewOutputOptions} options
 * @returns {{ destroy(): void }}
 */
export function mount(container, options) {
  const view$ = options.view$.pipe(shareReplay({ bufferSize: 1, refCount: true }));
  const subscription = view$
    .pipe(
      scan(
        /**
         * @param {ViewRendererKind} previous
         * @param {ViewProjection} p
         * @returns {ViewRendererKind}
         */
        (previous, p) =>
          p.status !== "ready"
            ? previous
            : isExecutableView(p.view.media_type)
              ? "anywidget"
              : "chart",
        /** @type {ViewRendererKind} */ ("placeholder"),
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
            // opaque widget frame. Draw its caption without mounting code.
            if (kind === "anywidget" && options.card) {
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
            /** @type {{ destroy(): void } | undefined} */
            let mounted;
            /** @type {Promise<{ mount: (container: HTMLElement, options: any) => { destroy(): void } }>} */
            const loader =
              kind === "anywidget" ? import("./anywidget-view.mjs") : import("./view-chart.mjs");
            void loader
              .then((renderer) => {
                if (subscriber.closed) return;
                mounted = renderer.mount(container, { ...options, view$ });
              })
              .catch(() => {
                if (!subscriber.closed) container.textContent = "This view couldn't be loaded.";
              });
            return () => {
              mounted?.destroy();
              container.replaceChildren();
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
