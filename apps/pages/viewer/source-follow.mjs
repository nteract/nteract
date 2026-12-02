// @ts-check
// A table that follows a source: each version the Page's source store
// reports replaces the table, and the container records which version drew.
// The renderer (sift-table.jsx) supplies `render`; this module owns the
// subscription and the loads.

import { map, distinctUntilChanged } from "rxjs";
import { SourceUnavailable, sameVersion } from "./page-source-store.mjs";

/**
 * @typedef {import("./page-source-store.mjs").SourceVersion} SourceVersion
 * @typedef {import("./page-source-store.mjs").PageSourceStore} PageSourceStore
 * @typedef {typeof import("./sift-dataset.mjs").DATAFRAME_LIMITS} DataframeLimits
 * @typedef {{
 *   binding: { source_id: string; revision?: string };
 *   sources: PageSourceStore;
 *   loadTableFile: (bytes: Uint8Array, limits: DataframeLimits) => unknown;
 *   render: (
 *     key: string,
 *     load: (() => Promise<unknown>) | null,
 *     version: SourceVersion | null,
 *   ) => void;
 *   onDrawn?: (version: SourceVersion) => void;
 * }} FollowSourceOptions
 */

/** The `data-*` attributes a followed table carries for the version it drew:
 * `sourceId`, `assetId` and `sourceRevision`.
 * @param {HTMLElement | null | undefined} element
 * @param {SourceVersion | null | undefined} version */
export function markDrawnVersion(element, version) {
  if (!element?.dataset) return;
  if (!version) {
    delete element.dataset.assetId;
    delete element.dataset.sourceRevision;
    return;
  }
  element.dataset.assetId = version.asset_id;
  element.dataset.sourceRevision = version.revision ?? "";
}

/** The key a version draws under: a new key replaces the table.
 * @param {SourceVersion | null | undefined} version
 * @returns {string} */
export const versionKey = (version) =>
  version ? `${version.asset_id}:${version.revision ?? ""}` : "missing";

/**
 * Follow `binding.source_id` in `sources` (page-source-store.mjs). For each
 * version, including the one current on subscribe, calls `render(key, load,
 * version)`: `load()` resolves with that version's decoded table, which the
 * renderer then owns, and `version` null means the Page holds no such
 * source. `onDrawn(version)` runs when a version's table loaded.
 *
 * A version's load is aborted when a newer version replaces it or the
 * follow is destroyed; a table decoded after that is freed by the resolver.
 * Returns `{ destroy }`.
 * @param {FollowSourceOptions} options
 * @returns {{ destroy(): void }}
 */
export function followSource({ binding, sources, loadTableFile, render, onDrawn }) {
  const id = binding.source_id;
  const resolver = sources.resolver(loadTableFile);
  /** @type {AbortController | null} */
  let current = null;
  const subscription = sources
    .versions([id])
    .pipe(
      map(() => {
        try {
          return sources.resolve(binding);
        } catch (error) {
          if (!(error instanceof SourceUnavailable)) throw error;
          return null;
        }
      }),
      distinctUntilChanged((a, b) => sameVersion(a, b)),
    )
    .subscribe((version) => {
      current?.abort();
      const controller = new AbortController();
      current = controller;
      const load = version
        ? async () => {
            const loaded = await resolver.load(version, { signal: controller.signal });
            if (controller.signal.aborted) {
              loaded.table.dispose?.();
              throw new DOMException("Source load stopped", "AbortError");
            }
            onDrawn?.(version);
            return loaded.table;
          }
        : null;
      render(versionKey(version), load, version);
    });
  return {
    destroy() {
      subscription.unsubscribe();
      current?.abort();
      current = null;
    },
  };
}
