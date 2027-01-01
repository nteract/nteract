// View-metadata reducers for `LocalViewState`, imported only by lazy view
// chunks so `shared/view-state.ts` stays off the home-route critical path.
import { ROOT_MODEL_ID } from "@nteract/output-frame/schema";
import {
  channelStateKey,
  channelTypeRules,
  readViewLiveState,
  prepareStateMutation,
  viewStateKey,
  type ViewStateDocShape,
  type ViewStateMeta,
} from "../shared/view-state.ts";
import {
  mergeHostAndOverlay,
  type LocalOverlayMap,
  type LocalViewState,
} from "./local-view-state.ts";

export type LocalViewOverrideStatus = {
  /** Any persisted key this view reads currently has a tab-local override. */
  any: boolean;
  /** At least one writable persisted key on this view has a tab-local override. */
  writable: boolean;
};

function flatKeyForRule(viewMeta: ViewStateMeta, key: string): string | null {
  const rule = Object.hasOwn(viewMeta.persistence, key) ? viewMeta.persistence[key] : undefined;
  if (!rule) return null;
  if (rule.scope === "channel") return channelStateKey(rule.name, 1);
  return viewStateKey(viewMeta.view_id, ROOT_MODEL_ID, key, viewMeta.state_since[key] ?? 1);
}

/** Validate against the views loaded in this tab. A view's own default is
 * not a channel value. Only Reset discards a reader's explicit selection. */
export function applyLocalPatch(
  overlay: LocalOverlayMap,
  hostDoc: ViewStateDocShape | undefined,
  viewMeta: ViewStateMeta,
  patch: Record<string, unknown>,
  linkedViews: Iterable<ViewStateMeta> = [viewMeta],
): LocalOverlayMap {
  try {
    const { sets, deletes } = prepareStateMutation(
      mergeHostAndOverlay(hostDoc, overlay),
      { view_id: viewMeta.view_id, patch },
      viewMeta,
      (name) => channelTypeRules(linkedViews, name),
    );
    if (!Object.keys(sets).length) return overlay;
    const next = { ...overlay, ...sets };
    // The shared validator prunes obsolete generations for this view.
    for (const key of deletes) delete next[key];
    return Object.freeze(next);
  } catch {
    return overlay;
  }
}

/** A linked view may load after a reader has already used a control.
 * Drop only selections the newly mounted view cannot display. */
export function trackLocalView(local: LocalViewState, view: ViewStateMeta, signal: AbortSignal) {
  local.track(view, signal);
  return local.update((overlay) => {
    if (!Object.keys(overlay).length) return overlay;
    const { channels } = readViewLiveState({ seq: 0, values: overlay }, view);
    let next: Record<string, string> | undefined;
    for (const rule of Object.values(view.persistence)) {
      if (rule.scope !== "channel" || Object.hasOwn(channels, rule.name)) continue;
      const key = channelStateKey(rule.name);
      if (!Object.hasOwn(overlay, key)) continue;
      next ??= { ...overlay };
      delete next[key];
    }
    return next ? Object.freeze(next) : overlay;
  });
}

/** Clear every writable tab-local override belonging to `viewMeta`. */
export function resetLocalView(overlay: LocalOverlayMap, viewMeta: ViewStateMeta): LocalOverlayMap {
  if (Object.keys(overlay).length === 0) return overlay;
  let next: Record<string, string> | null = null;
  for (const [key, rule] of Object.entries(viewMeta.persistence)) {
    if (rule.scope === "channel" && rule.mode === "read") continue;
    const flatKey = flatKeyForRule(viewMeta, key);
    if (!flatKey) continue;
    if (Object.hasOwn(overlay, flatKey)) {
      if (!next) next = { ...overlay };
      delete next[flatKey];
    }
  }
  return next ? Object.freeze(next) : overlay;
}

/** Whether `viewMeta` currently displays any (or any writable) tab-local override. */
export function localViewOverrideStatus(
  overlay: LocalOverlayMap,
  viewMeta: ViewStateMeta,
): LocalViewOverrideStatus {
  let any = false;
  let writable = false;
  if (Object.keys(overlay).length === 0) return { any, writable };
  for (const [key, rule] of Object.entries(viewMeta.persistence)) {
    const flatKey = flatKeyForRule(viewMeta, key);
    if (!flatKey || !Object.hasOwn(overlay, flatKey)) continue;
    any = true;
    if (rule.scope === "shared" || rule.mode !== "read") writable = true;
    if (any && writable) break;
  }
  return { any, writable };
}

export function patchLocalView(
  local: LocalViewState,
  viewMeta: ViewStateMeta,
  patch: Record<string, unknown>,
): boolean {
  return local.update((overlay, hostDoc) =>
    applyLocalPatch(overlay, hostDoc, viewMeta, patch, local.linkedViews),
  );
}

export function clearLocalView(local: LocalViewState, viewMeta: ViewStateMeta): void {
  local.update((overlay) => resetLocalView(overlay, viewMeta));
}
