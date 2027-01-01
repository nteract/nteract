// View-metadata reducers for `LocalViewState`, imported only by lazy view
// chunks so `shared/view-state.ts` stays off the home-route critical path.
import { ROOT_MODEL_ID } from "@nteract/output-frame/schema";
import {
  channelStateKey,
  prepareStateMutation,
  viewStateKey,
  type ViewStateDocShape,
  type ViewStateMeta,
} from "../shared/view-state.ts";
import {
  mergeHostAndOverlay,
  rawHostString,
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

/**
 * Validate `patch` with the same rules the host applies (`prepareStateMutation`)
 * and fold its writes into the tab-local overlay. Returns the previous overlay
 * reference unchanged when the patch is invalid or produces no net change.
 */
export function applyLocalPatch(
  overlay: LocalOverlayMap,
  hostDoc: ViewStateDocShape | undefined,
  viewMeta: ViewStateMeta,
  patch: Record<string, unknown>,
): LocalOverlayMap {
  const effectiveDoc = mergeHostAndOverlay(hostDoc, overlay);
  let prepared: ReturnType<typeof prepareStateMutation>;
  try {
    prepared = prepareStateMutation(effectiveDoc, { view_id: viewMeta.view_id, patch }, viewMeta);
  } catch {
    return overlay;
  }
  const entries = Object.entries(prepared.sets);
  if (entries.length === 0) return overlay;

  const flatToModelKey = new Map<string, string>();
  for (const key of Object.keys(viewMeta.persistence)) {
    const flatKey = flatKeyForRule(viewMeta, key);
    if (flatKey) flatToModelKey.set(flatKey, key);
  }

  let next: Record<string, string> | null = null;
  for (const [flatKey, encoded] of entries) {
    const hostRaw = rawHostString(hostDoc, flatKey);
    const modelKey = flatToModelKey.get(flatKey);
    const baseline =
      hostRaw !== undefined
        ? hostRaw
        : modelKey !== undefined && Object.hasOwn(viewMeta.state, modelKey)
          ? JSON.stringify(viewMeta.state[modelKey])
          : undefined;
    if (baseline !== undefined && encoded === baseline) {
      if (Object.hasOwn(overlay, flatKey) || (next && Object.hasOwn(next, flatKey))) {
        if (!next) next = { ...overlay };
        delete next[flatKey];
      }
    } else if (overlay[flatKey] !== encoded) {
      if (!next) next = { ...overlay };
      next[flatKey] = encoded;
    }
  }
  return next ? Object.freeze(next) : overlay;
}

/** Clear every writable tab-local override belonging to `viewMeta`. */
export function resetLocalView(overlay: LocalOverlayMap, viewMeta: ViewStateMeta): LocalOverlayMap {
  if (Object.keys(overlay).length === 0) return overlay;
  let next: Record<string, string> | null = null;
  for (const [key, rule] of Object.entries(viewMeta.persistence)) {
    if (rule.scope === "channel" && rule.mode === "read") continue;
    const flatKey = flatKeyForRule(viewMeta, key);
    if (!flatKey) continue;
    if (Object.hasOwn(overlay, flatKey) || (next && Object.hasOwn(next, flatKey))) {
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
  return local.update((overlay, hostDoc) => applyLocalPatch(overlay, hostDoc, viewMeta, patch));
}

export function clearLocalView(local: LocalViewState, viewMeta: ViewStateMeta): void {
  local.update((overlay) => resetLocalView(overlay, viewMeta));
}
