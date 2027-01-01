// Tab-local view-state overlay for readers without edit access.
// Kept free of `shared/view-state.ts` runtime imports so `session.ts` does not
// pull view-state validation into the home-route critical path; lazy view
// modules pass validated reducers through `update()`.
import {
  Observable,
  Subject,
  distinctUntilChanged,
  map,
  merge,
  scan,
  shareReplay,
  tap,
} from "rxjs";
import type { ViewStateDocShape } from "../shared/view-state.ts";

export type LocalOverlayMap = Readonly<Record<string, string>>;

export type LocalOverlayUpdater = (
  overlay: LocalOverlayMap,
  hostDoc: ViewStateDocShape | undefined,
) => LocalOverlayMap;

export type LocalViewStateMachine = {
  readonly hasHost: boolean;
  readonly hostDoc: ViewStateDocShape | undefined;
  readonly overlay: LocalOverlayMap;
  readonly effectiveDoc: ViewStateDocShape | undefined;
};

export type LocalViewStateEvent =
  | { readonly kind: "host"; readonly doc: ViewStateDocShape | undefined }
  | { readonly kind: "update"; readonly updater: LocalOverlayUpdater };

export interface LocalViewState {
  /** Host `pages.state` merged with this tab's local overrides. */
  readonly doc$: Observable<ViewStateDocShape | undefined>;
  /** Current tab-local flat-key overrides (`view/...` and `channel/...`). */
  readonly overlay$: Observable<LocalOverlayMap>;
  /** Atomically transform the tab-local overlay against the latest host state. */
  update(updater: LocalOverlayUpdater): boolean;
  /** Current snapshot of tab-local overrides. */
  currentOverlay(): LocalOverlayMap;
}

export function rawHostString(
  doc: ViewStateDocShape | undefined,
  flatKey: string,
): string | undefined {
  const raw = doc?.values?.[flatKey];
  return raw === undefined ? undefined : String(raw);
}

export function mergeHostAndOverlay(
  hostDoc: ViewStateDocShape | undefined,
  overlay: LocalOverlayMap,
): ViewStateDocShape | undefined {
  if (Object.keys(overlay).length === 0) return hostDoc;
  return {
    seq: hostDoc?.seq ?? 0,
    values: {
      ...hostDoc?.values,
      ...overlay,
    },
  };
}

/**
 * Drop any local override whose underlying host value changed remotely so
 * live edits from an editor take precedence over stale local exploration.
 */
export function reconcileRemoteHost(
  overlay: LocalOverlayMap,
  previousHost: ViewStateDocShape | undefined,
  nextHost: ViewStateDocShape | undefined,
): LocalOverlayMap {
  const keys = Object.keys(overlay);
  if (keys.length === 0) return overlay;
  let next: Record<string, string> | null = null;
  for (const flatKey of keys) {
    if (rawHostString(previousHost, flatKey) !== rawHostString(nextHost, flatKey)) {
      if (!next) next = { ...overlay };
      delete next[flatKey];
    }
  }
  return next ? Object.freeze(next) : overlay;
}

export const INITIAL_LOCAL_VIEW_STATE: LocalViewStateMachine = Object.freeze({
  hasHost: false,
  hostDoc: undefined,
  overlay: Object.freeze({}),
  effectiveDoc: undefined,
});

export function localViewStateTransition(
  state: LocalViewStateMachine,
  event: LocalViewStateEvent,
): LocalViewStateMachine {
  if (event.kind === "host") {
    const overlay = state.hasHost
      ? reconcileRemoteHost(state.overlay, state.hostDoc, event.doc)
      : state.overlay;
    if (state.hasHost && event.doc === state.hostDoc && overlay === state.overlay) return state;
    return {
      hasHost: true,
      hostDoc: event.doc,
      overlay,
      effectiveDoc: mergeHostAndOverlay(event.doc, overlay),
    };
  }
  const overlay = event.updater(state.overlay, state.hostDoc);
  if (overlay === state.overlay) return state;
  return {
    ...state,
    overlay,
    effectiveDoc: mergeHostAndOverlay(state.hostDoc, overlay),
  };
}

export function createLocalViewState(
  hostDoc$: Observable<ViewStateDocShape | undefined>,
): LocalViewState {
  const actions$ = new Subject<Extract<LocalViewStateEvent, { kind: "update" }>>();
  let retained: LocalViewStateMachine = INITIAL_LOCAL_VIEW_STATE;
  let active = 0;

  const state$ = new Observable<LocalViewStateMachine>((subscriber) => {
    active += 1;
    const sub = merge(
      hostDoc$.pipe(map((doc): LocalViewStateEvent => ({ kind: "host", doc }))),
      actions$,
    )
      .pipe(
        scan(localViewStateTransition, retained),
        tap((next) => {
          retained = next;
        }),
      )
      .subscribe(subscriber);
    return () => {
      active -= 1;
      sub.unsubscribe();
    };
  }).pipe(shareReplay({ bufferSize: 1, refCount: true }));

  const doc$ = state$.pipe(
    map((s) => s.effectiveDoc),
    distinctUntilChanged(),
  );
  const overlay$ = state$.pipe(
    map((s) => s.overlay),
    distinctUntilChanged(),
  );

  return {
    doc$,
    overlay$,
    update(updater) {
      const before = retained.overlay;
      if (active > 0) actions$.next({ kind: "update", updater });
      else retained = localViewStateTransition(retained, { kind: "update", updater });
      return retained.overlay !== before;
    },
    currentOverlay() {
      return retained.overlay;
    },
  };
}
