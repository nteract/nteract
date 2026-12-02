// @ts-check
// The host's Parquet footer summary, fenced by the immutable asset being shown.
// A source change cancels the old read; no dataset bytes are downloaded here.
import { Observable, distinctUntilChanged, map, of, scan, switchMap } from "rxjs";
import { sameVersion } from "./page-source-store.mjs";
import { tool } from "./request.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {import("./page-source-store.mjs").ProjectedSource} ProjectedSource
 * @typedef {{ asset_id?: string; summary?: Record<string, unknown> | null }} SchemaSourceRecord
 * @typedef {
 *   | { name: "loading"; version: ProjectedSource | null }
 *   | { name: "unavailable"; version: ProjectedSource | null; message?: string }
 *   | { name: "failed"; version: ProjectedSource; message: string }
 *   | { name: "ready"; version: ProjectedSource; summary: Record<string, unknown> }
 * } SchemaState
 * @typedef {
 *   | { type: "missing" }
 *   | { type: "load"; version: ProjectedSource }
 *   | { type: "loaded"; assetId: string; source?: SchemaSourceRecord | null }
 *   | { type: "failed"; assetId: string; message: string }
 * } SchemaEvent
 * @typedef {{
 *   pageId: string;
 *   pageSources: Pick<import("./page-source-store.mjs").PageSourceStore, "versions">;
 * }} SchemaSessionLike
 */

/** @type {SchemaState} */
export const initialSchema = { name: "loading", version: null };

/**
 * @param {SchemaState} state
 * @param {SchemaEvent} event
 * @returns {SchemaState}
 */
export function schemaTransition(state, event) {
  if (event.type === "missing") return { name: "unavailable", version: null };
  if (event.type === "load") return { name: "loading", version: event.version };
  if (state.name !== "loading" || !state.version || state.version.asset_id !== event.assetId)
    return state;
  if (event.type === "failed")
    return { ...state, version: state.version, name: "failed", message: event.message };
  if (event.type === "loaded") {
    if (event.source?.asset_id !== state.version.asset_id)
      return {
        ...state,
        name: "unavailable",
        message: "This source changed. Its schema will appear when the latest revision arrives.",
      };
    return event.source.summary
      ? { ...state, version: state.version, name: "ready", summary: event.source.summary }
      : { ...state, name: "unavailable" };
  }
  return state;
}

/**
 * @param {SchemaSessionLike} session
 * @param {string} sourceId
 * @param {typeof tool} [read]
 * @returns {{ store: Store<SchemaState>; start(): () => void }}
 */
export function sourceSchemaStore(session, sourceId, read = tool) {
  /** @type {Store<SchemaState>} */
  const store = new Store(initialSchema);
  return {
    store,
    start() {
      const subscription = session.pageSources
        .versions([sourceId])
        .pipe(
          map((versions) => versions[sourceId]),
          distinctUntilChanged(sameVersion),
          switchMap((version) =>
            !version
              ? of(/** @type {SchemaEvent} */ ({ type: "missing" }))
              : new Observable(
                  /** @param {import("rxjs").Subscriber<SchemaEvent>} subscriber */
                  (subscriber) => {
                    const controller = new AbortController();
                    subscriber.next({ type: "load", version });
                    read(
                      "read_page",
                      { page_id: session.pageId, source_id: sourceId },
                      { signal: controller.signal },
                    ).then(
                      (result) => {
                        subscriber.next({
                          type: "loaded",
                          assetId: version.asset_id,
                          source: result.source,
                        });
                        subscriber.complete();
                      },
                      (error) => {
                        const err = /** @type {{ message?: unknown } | null | undefined} */ (error);
                        const message =
                          typeof err?.message === "string" && err.message
                            ? err.message
                            : "Couldn't load the schema.";
                        subscriber.next({
                          type: "failed",
                          assetId: version.asset_id,
                          message,
                        });
                        subscriber.complete();
                      },
                    );
                    return () => controller.abort();
                  },
                ),
          ),
          scan(schemaTransition, initialSchema),
        )
        .subscribe((value) => store.update(() => value));
      return () => subscription.unsubscribe();
    },
  };
}
