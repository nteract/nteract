// Capture a fresh default render after the visible one settles. The live
// iframe may already contain a reader's filters, text or other interactions.
import {
  EMPTY,
  Observable,
  catchError,
  defer,
  combineLatest,
  distinctUntilChanged,
  map,
  startWith,
  type SchedulerLike,
  firstValueFrom,
  from,
  fromEvent,
  takeUntil,
  of,
  switchMap,
  take,
  timer,
} from "rxjs";
import { isExecutableView } from "../shared/output-view.ts";
import { validTableId } from "../shared/tables.ts";
import { viewDependencies } from "../shared/view-dependencies.ts";
import { MAX_SNAPSHOT_BYTES, viewFingerprint, type ViewSnapshot } from "../shared/view-snapshot.ts";
import type { WordgardReplica } from "./WordgardEditor.tsx";
import type { PageSourceStore } from "./page-source-store.ts";
import type { ReadyViewProjection, ViewProjection } from "./view-store.ts";
import { themeStore } from "./theme.ts";
import { uploadPageImage } from "./image-upload.ts";
import { frameSnapshotRasterizer } from "./frame-runtime.ts";
import { clearSavedFigure, figureBlocked, showSavedFigure } from "./saved-figure.ts";
import { mount } from "./view-output.ts";

function element(root: HTMLElement, selector: string) {
  return new Observable<Element>((subscriber) => {
    const read = () => {
      // view-output reports import or mount failures on the host itself.
      const node = root.matches(selector) ? root : root.querySelector(selector);
      if (node) subscriber.next(node);
    };
    const Observer = root.ownerDocument.defaultView?.MutationObserver ?? MutationObserver;
    const observer = new Observer(read);
    observer.observe(root, { subtree: true, childList: true, attributes: true });
    read();
    return () => observer.disconnect();
  }).pipe(take(1));
}

// A declined capture is final. Release the renderer and Web Lock on its
// first terminal state, reserving the timeout for a frame that never answers.
const CAPTURE_RESULT = [
  '[data-view-renderer="snapshot"] img',
  "img.pages-chart-snapshot",
  '[data-view-renderer="caption"]',
  "[data-widget-caption]",
  '[data-chart-status="error"]',
  '[data-view-load="failed"]',
  '[data-view-state="blocked"]',
  '[data-view-state="failed"]',
  '[data-view-state="unreachable"]',
].join(",");

export function captureResult(host: HTMLElement, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve(null);
  return firstValueFrom(
    element(host, CAPTURE_RESULT).pipe(
      map((node) => (node.tagName === "IMG" ? (node as HTMLImageElement) : null)),
      takeUntil(fromEvent(signal, "abort")),
    ),
    { defaultValue: null },
  );
}

async function defaultImage(
  width: number,
  projection: ReadyViewProjection,
  sources: PageSourceStore,
  signal: AbortSignal,
) {
  const host = document.createElement("div");
  host.inert = true;
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position:fixed;left:0;top:0;width:${width}px;opacity:0;pointer-events:none;z-index:-2147483647`;
  document.body.append(host);
  let view;
  try {
    view = mount(host, {
      view$: of(projection),
      sources,
      card: true,
      snapshotRasterizer: frameSnapshotRasterizer,
    });
    const image = await captureResult(host, signal);
    if (!image?.src.startsWith("data:image/png;base64,")) return null;
    const data = image.src.split(",")[1];
    if (data.length > Math.ceil(MAX_SNAPSHOT_BYTES / 3) * 4) return null;
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    if (bytes.length > MAX_SNAPSHOT_BYTES) return null;
    return new File([bytes], "figure.png", { type: "image/png" });
  } finally {
    view?.destroy();
    host.remove();
  }
}

function capture(
  session: WordgardReplica,
  dom: HTMLElement,
  projection: ReadyViewProjection,
  sources: PageSourceStore,
  fingerprint: string,
) {
  const pictures = session.connection?.view_snapshots;
  const principal = session.identity?.principal;
  const theme = themeStore.getSnapshot().resolved;
  const id = projection.view.view_id;
  if (
    !pictures ||
    !principal ||
    !session.canWrite ||
    pictures[id]?.[theme]?.fingerprint === fingerprint ||
    !navigator.locks
  )
    return EMPTY;
  return new Observable<void>((subscriber) => {
    const controller = new AbortController();
    const signal = controller.signal;
    const allowed = () =>
      !signal.aborted &&
      dom.isConnected &&
      session.canWrite &&
      session.identity?.principal === principal &&
      session.connection?.view_snapshots === pictures &&
      themeStore.getSnapshot().resolved === theme &&
      pictures[id]?.[theme]?.fingerprint !== fingerprint;
    // One extra renderer at a time, including when several figures appear
    // together. Never block the live render or a Page write on capture.
    void navigator.locks
      .request("pages-figure-capture", { signal }, async () => {
        if (!allowed()) return;
        const timeout = timer(15000).subscribe(() => controller.abort());
        try {
          const file = await defaultImage(
            Math.max(200, Math.round(dom.getBoundingClientRect().width)),
            projection,
            sources,
            signal,
          );
          if (!file || !allowed()) return;
          const { asset_id } = await uploadPageImage(session.pageId, file, signal);
          if (!allowed()) return;
          const response = await fetch(
            `/api/pages/${encodeURIComponent(session.pageId)}/view-snapshot`,
            {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              signal,
              body: JSON.stringify({ principal, view_id: id, theme, fingerprint, asset_id }),
            },
          );
          if (!response.ok) return;
          const saved = (await response.json()) as ViewSnapshot;
          if (allowed() && saved.fingerprint === fingerprint) {
            const executable = isExecutableView(projection.view.media_type);
            pictures[id] = {
              ...pictures[id],
              [theme]: saved,
              executable: executable ? true : undefined,
            };
            if (executable) dom.dataset.previewAsset = saved.asset_id;
            showSavedFigure(session, dom, id, projection.view.revision, executable);
          }
        } finally {
          timeout.unsubscribe();
        }
      })
      .catch(() => {})
      .finally(() => subscriber.complete());
    return () => controller.abort();
  });
}

// Changes to a binding interrupt a pending capture immediately, even
// while the replacement digest is still being computed. A missing source
// may become readable later, so keep listening for its next version.
type Inputs = { projection: ReadyViewProjection; fingerprint: string };
function inputVersions(
  projection: ViewProjection,
  sources: PageSourceStore,
): Observable<Inputs | null> {
  return defer(() => {
    if (projection.status !== "ready") return of(null);
    const ids = viewDependencies(projection.view).map(({ source }) => source.source_id);
    // A live table's figure changes with every edit, so no picture of it is kept.
    if (ids.some(validTableId)) return of(null);
    return sources.versions(ids).pipe(
      switchMap(() =>
        from(viewFingerprint(projection.view, (binding) => sources.resolve(binding))).pipe(
          map((fingerprint) => ({ projection, fingerprint })),
          catchError(() => of(null)),
          startWith(null),
        ),
      ),
    );
  }).pipe(catchError(() => of(null)));
}

export function capturePlan(
  inputs: Inputs | null,
  session: WordgardReplica,
  theme: "light" | "dark",
) {
  if (!inputs) return "waiting";
  const pictures = session.connection?.view_snapshots;
  if (pictures?.[inputs.projection.view.view_id]?.[theme]?.fingerprint === inputs.fingerprint)
    return "reuse";
  if (!pictures || !session.canWrite || !session.identity?.principal) return "skip";
  return "capture";
}

export const settledFigure = (ready: Observable<unknown>, scheduler?: SchedulerLike) =>
  ready.pipe(
    take(1),
    switchMap(() => timer(750, scheduler)),
  );

export function watchFigure(
  session: WordgardReplica,
  dom: HTMLElement,
  view$: Observable<ViewProjection>,
  sources: PageSourceStore,
  signal: AbortSignal,
) {
  const live = element(dom, '[data-output-state="ready"],[data-chart-status="rendered"]');
  const done = live.subscribe(() => {
    delete dom.dataset.opening;
  });
  // A local replica can draw before discovery. Wait for a writer's
  // connection and cancel work on disconnect, theme or document change.
  // A pause can retire previews independently of both the view lookup
  // and sync status. The link can still report connected after a refusal.
  const access = combineLatest([
    session.sync$?.state$ ?? of(null),
    session.phase$?.state$ ?? of(null),
  ]).pipe(
    map(([sync]) =>
      figureBlocked(session)
        ? ("blocked" as const)
        : sync?.link === "connected"
          ? session.connection
          : undefined,
    ),
  );
  const writer = access.pipe(
    map((connection) => (connection !== "blocked" && session.canWrite ? connection : null)),
    distinctUntilChanged(),
  );
  const theme = new Observable<"light" | "dark">((subscriber) => {
    const read = () => subscriber.next(themeStore.getSnapshot().resolved);
    read();
    return themeStore.subscribe(read);
  }).pipe(distinctUntilChanged());
  // Readers can receive an updated picture too. Only the writer stream
  // above can authorize a capture.
  const display = combineLatest([
    view$.pipe(startWith(null)),
    access.pipe(distinctUntilChanged()),
    theme,
  ]).subscribe(([projection, connection]) => {
    if (connection === "blocked" || projection?.status === "unavailable") {
      clearSavedFigure(dom);
      return;
    }
    if (projection?.status === "ready")
      showSavedFigure(
        session,
        dom,
        projection.view.view_id,
        projection.view.revision,
        isExecutableView(projection.view.media_type),
      );
  });
  const inputs = view$.pipe(switchMap((projection) => inputVersions(projection, sources)));
  const subscription = combineLatest([inputs, writer, theme])
    .pipe(
      switchMap(([version, connection, mode]) => {
        const plan = capturePlan(version, session, mode);
        // The cover picker must never offer an old browser hint. Expose only
        // a host snapshot matching the projection, sources and current theme.
        delete dom.dataset.previewAsset;
        if (!version) return EMPTY;
        if (plan === "reuse") {
          const view = version.projection.view;
          const saved = connection?.view_snapshots?.[view.view_id]?.[mode];
          if (saved && isExecutableView(view.media_type)) dom.dataset.previewAsset = saved.asset_id;
          return EMPTY;
        }
        if (!connection || plan !== "capture") return EMPTY;
        return settledFigure(live).pipe(
          switchMap(() => capture(session, dom, version.projection, sources, version.fingerprint)),
        );
      }),
    )
    .subscribe();
  signal.addEventListener(
    "abort",
    () => {
      delete dom.dataset.previewAsset;
      display.unsubscribe();
      done.unsubscribe();
      subscription.unsubscribe();
    },
    { once: true },
  );
}
