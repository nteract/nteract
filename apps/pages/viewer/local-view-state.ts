// Reader selections belong to this PageSession, never to the synced document.
// Keep validation in the lazy view chunk, off the home route.
import { BehaviorSubject, combineLatest, map, shareReplay, tap, type Observable } from "rxjs";
import type { ViewStateDocShape, ViewStateMeta } from "../shared/view-state.ts";

export type LocalOverlayMap = Readonly<Record<string, string>>;
export type LocalOverlayUpdater = (
  overlay: LocalOverlayMap,
  hostDoc: ViewStateDocShape | undefined,
) => LocalOverlayMap;

export interface LocalViewState {
  readonly doc$: Observable<ViewStateDocShape | undefined>;
  readonly linkedViews: ReadonlySet<ViewStateMeta>;
  track(view: ViewStateMeta, signal: AbortSignal): void;
  update(updater: LocalOverlayUpdater): boolean;
  currentOverlay(): LocalOverlayMap;
}

export function mergeHostAndOverlay(
  hostDoc: ViewStateDocShape | undefined,
  overlay: LocalOverlayMap,
): ViewStateDocShape | undefined {
  if (Object.keys(overlay).length === 0) return hostDoc;
  return {
    seq: hostDoc?.seq ?? 0,
    values: { ...hostDoc?.values, ...overlay },
  };
}

/**
 * A host edit changes the baseline for Reset, never the reader's selection.
 * Keeping the two inputs independent also preserves selections when the last
 * embed unmounts and the next one subscribes to a newer host document.
 */
export function createLocalViewState(
  hostDoc$: Observable<ViewStateDocShape | undefined>,
): LocalViewState {
  const overlay = new BehaviorSubject<LocalOverlayMap>(Object.freeze({}));
  const linkedViews = new Set<ViewStateMeta>();
  let hostDoc: ViewStateDocShape | undefined;
  // The host replica emits its current document synchronously on subscription.
  const saved$ = hostDoc$.pipe(
    tap((doc) => {
      hostDoc = doc;
    }),
  );
  const doc$ = combineLatest([saved$, overlay]).pipe(
    map(([doc, selections]) => mergeHostAndOverlay(doc, selections)),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
  return {
    doc$,
    linkedViews,
    track(view, signal) {
      if (signal.aborted) return;
      linkedViews.add(view);
      signal.addEventListener("abort", () => linkedViews.delete(view), { once: true });
    },
    update(updater) {
      const next = updater(overlay.value, hostDoc);
      if (next === overlay.value) return false;
      overlay.next(next);
      return true;
    },
    currentOverlay: () => overlay.value,
  };
}
