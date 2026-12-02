import { isResponseObject as isMap } from "./response-values.ts";
// The host's Parquet footer summary, fenced by the immutable asset being shown.
// A source change cancels the old read; no dataset bytes are downloaded here.
import { Observable, distinctUntilChanged, map, of, scan, switchMap } from "rxjs";
import { sameVersion } from "./page-source-store.ts";
import { tool } from "./request.ts";
import { Store } from "./store.ts";

export type ProjectedSource = import("./page-source-store.ts").ProjectedSource;
export type SchemaSourceRecord = { asset_id?: string; summary?: Record<string, unknown> | null };
export type SchemaState =
  | { name: "loading"; version: ProjectedSource | null }
  | { name: "unavailable"; version: ProjectedSource | null; message?: string }
  | { name: "failed"; version: ProjectedSource; message: string }
  | { name: "ready"; version: ProjectedSource; summary: Record<string, unknown> };
export type SchemaEvent =
  | { type: "missing" }
  | { type: "load"; version: ProjectedSource }
  | { type: "loaded"; assetId: string; source?: SchemaSourceRecord | null }
  | { type: "failed"; assetId: string; message: string };
export type SchemaSessionLike = {
  pageId: string;
  pageSources: Pick<import("./page-source-store.ts").PageSourceStore, "versions">;
};

export const initialSchema: SchemaState = { name: "loading", version: null };

export function schemaTransition(state: SchemaState, event: SchemaEvent): SchemaState {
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

export function sourceSchemaStore(
  session: SchemaSessionLike,
  sourceId: string,
  read: typeof tool = tool,
): { store: Store<SchemaState>; start(): () => void } {
  const store: Store<SchemaState> = new Store(initialSchema);
  return {
    store,
    start() {
      const subscription = session.pageSources
        .versions([sourceId])
        .pipe(
          map((versions) => versions[sourceId]),
          distinctUntilChanged((previous, current) => sameVersion(previous, current)),
          switchMap((version) =>
            !version
              ? of({ type: "missing" } as SchemaEvent)
              : new Observable((subscriber: import("rxjs").Subscriber<SchemaEvent>) => {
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
                        source:
                          isMap(result) &&
                          isMap(result.source) &&
                          typeof result.source.asset_id === "string"
                            ? {
                                asset_id: result.source.asset_id,
                                summary: isMap(result.source.summary)
                                  ? result.source.summary
                                  : null,
                              }
                            : null,
                      });
                      subscriber.complete();
                    },
                    (error) => {
                      const err = error as { message?: unknown } | null | undefined;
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
                }),
          ),
          scan(schemaTransition, initialSchema),
        )
        .subscribe((value) => store.update(() => value));
      return () => subscription.unsubscribe();
    },
  };
}
