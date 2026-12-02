import { Observable, distinctUntilChanged, scan, shareReplay, switchMap } from "rxjs";
import { viewPlaceholder } from "./view-placeholder.ts";
import { isExecutableView } from "../shared/anywidget-view.mjs";

export type ViewProjection = import("./view-store.ts").ViewProjection;
export type ViewRendererKind = "placeholder" | "anywidget" | "chart";
export type ViewOutputOptions = {
  view$: Observable<ViewProjection>;
  sources: import("./page-source-store.ts").PageSourceStore;
  sourcesAnswer$?: Observable<import("./page-source-store.ts").SourcesAnswerState>;
  pageId?: string;
  comments?: import("./embed-discussion.ts").EmbedComments | null;
  card?: boolean;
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

            let mounted: { destroy(): void } | undefined;

            const loader =
              kind === "anywidget" ? import("./anywidget-view.ts") : import("./view-chart.ts");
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
