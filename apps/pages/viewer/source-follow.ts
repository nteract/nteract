// A table that follows a source: each version the Page's source store
// reports replaces the table, and the container records which version drew.
// The renderer (sift-table.tsx) supplies `render`; this module owns the
// subscription and the loads.

import { map, distinctUntilChanged } from "rxjs";
import { SourceUnavailable, sameVersion } from "./page-source-store.ts";

export type SourceVersion = import("./page-source-store.ts").SourceVersion;
export type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
export type DataframeLimits = typeof import("./sift-dataset.ts").DATAFRAME_LIMITS;
export type FollowSourceOptions = {
  binding: { source_id: string; revision?: string };
  sources: PageSourceStore;
  loadTableFile: typeof import("@nteract/sift").loadTableFile;
  render: (
    key: string,
    load: (() => Promise<unknown>) | null,
    version: SourceVersion | null,
    problem?: string,
  ) => void;
  onDrawn?: (version: SourceVersion) => void;
};

/**
 * The `data-*` attributes a followed table carries for the version it drew:
 * `sourceId`, `assetId` and `sourceRevision`.
 */
export function markDrawnVersion(
  element: HTMLElement | null | undefined,
  version: SourceVersion | null | undefined,
) {
  if (!element?.dataset) return;
  if (!version) {
    delete element.dataset.assetId;
    delete element.dataset.sourceRevision;
    return;
  }
  element.dataset.assetId = version.asset_id;
  element.dataset.sourceRevision = version.revision ?? "";
}

/**
 * The key a version draws under: a new key replaces the table.
 */
export const versionKey = (version: SourceVersion | null | undefined): string =>
  version ? `${version.asset_id}:${version.revision ?? ""}` : "missing";

/**
 * Follow `binding.source_id` in `sources` (page-source-store.ts). For each
 * version, including the one current on subscribe, calls `render(key, load,
 * version)`: `load()` resolves with that version's decoded table, which the
 * renderer then owns, and `version` null means the Page holds no such
 * source, or a derived source with no current result: `problem` then says why. `onDrawn(version)` runs when a version's table loaded.
 *
 * A version's load is aborted when a newer version replaces it or the
 * follow is destroyed; a table decoded after that is freed by the resolver.
 * Returns `{ destroy }`.
 */
export function followSource({
  binding,
  sources,
  loadTableFile,
  render,
  onDrawn,
}: FollowSourceOptions): { destroy(): void } {
  const id = binding.source_id;
  const resolver = sources.resolver(loadTableFile);

  let current: AbortController | null = null;
  const subscription = sources
    .versions([id])
    .pipe(
      map((): { version: SourceVersion | null; problem?: string } => {
        try {
          return { version: sources.resolve(binding) };
        } catch (error) {
          if (!(error instanceof SourceUnavailable)) throw error;
          return {
            version: null,
            ...(error.reason === "problem" && { problem: error.message }),
          };
        }
      }),
      distinctUntilChanged((a, b) => sameVersion(a.version, b.version) && a.problem === b.problem),
    )
    .subscribe(({ version, problem }) => {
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
      render(versionKey(version), load, version, problem);
    });
  return {
    destroy() {
      subscription.unsubscribe();
      current?.abort();
      current = null;
    },
  };
}
