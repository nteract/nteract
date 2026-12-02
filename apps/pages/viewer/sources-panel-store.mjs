// @ts-check
// Read-only, Page-local inspection. Existing host-document replicas own all
// loading/retry state; this projection holds view demand only while inspected.
import {
  Observable,
  combineLatest,
  distinctUntilChanged,
  map,
  of,
  shareReplay,
  switchMap,
} from "rxjs";
import { nativeRead, readChildren, readKind } from "../model/native-read.mjs";
import * as A from "@automerge/automerge/slim";
import { orderedBlockIds } from "../model/order.mjs";
import { readSource } from "../model/sources-doc.mjs";
import {
  isExecutableView,
  ANYWIDGET_MEDIA_TYPE,
  MODULE_MEDIA_TYPE,
} from "../shared/anywidget-view.mjs";
import { parseAssetPath } from "../shared/dataset-assets.mjs";
import { viewDependencies } from "../shared/view-dependencies.mjs";
import { sourcesAnswer } from "./page-source-store.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {{
 *   key: string;
 *   blockId: string;
 *   ordinal: number;
 *   kind: "dataframe";
 *   title?: string;
 *   binding?: import("../types/pages.d.ts").PagesSourceBinding;
 *   src?: string;
 *   media_type?: string;
 * }} DataframePlacement
 * @typedef {{
 *   key: string;
 *   blockId: string;
 *   ordinal: number;
 *   kind: "view";
 *   title?: string;
 *   viewId: string;
 * }} ViewPlacement
 * @typedef {DataframePlacement | ViewPlacement} SourcePlacement
 * @typedef {{ placements: SourcePlacement[]; unreadableBlocks: number }} SourcePlacementsResult
 * @typedef {{ placements: SourcePlacement[]; unreadable: boolean }} BlockPlacementCacheEntry
 * @typedef {{
 *   key: string;
 *   blockId: string;
 *   ordinal: number;
 *   kind: "dataframe" | "view";
 *   title: string;
 *   type: string;
 *   revision?: string | null;
 *   input?: string;
 *   role?: string;
 *   location?: string;
 *   viewId?: string;
 *   binding?: import("../types/pages.d.ts").PagesSourceBinding;
 *   src?: string;
 *   media_type?: string;
 * }} SourceUse
 * @typedef {{
 *   source_id: string;
 *   name: string;
 *   kind?: "attachment";
 *   asset_id?: string;
 *   src?: string;
 *   media_type?: string;
 *   source_revision?: string;
 *   producer?: Record<string, unknown>;
 *   history?: readonly Record<string, unknown>[];
 *   availability: "available" | "unreadable" | "missing";
 *   uses: SourceUse[];
 * }} SourcesPanelItem
 * @typedef {ViewPlacement & { title: string; digest: string }} LibraryPinEntry
 * @typedef {ViewPlacement & { status: string }} UnresolvedViewEntry
 * @typedef {{
 *   title?: string;
 *   media_type: string;
 *   spec: unknown;
 *   data?: Record<string, import("../types/pages.d.ts").PagesSourceBinding>;
 *   revision?: string;
 *   catalog_revision?: string;
 * }} PanelViewData
 * @typedef {{ status: "ready"; view: PanelViewData } | { status: string; [key: string]: unknown }} PanelViewState
 * @typedef {{
 *   sources: SourcesPanelItem[];
 *   libraryPins: LibraryPinEntry[];
 *   answer: string;
 *   unresolvedViews: UnresolvedViewEntry[];
 *   unreadableSources: number;
 *   unreadableBlocks: number;
 * }} SourcesPanelProjection
 * @typedef {{
 *   hidden?: boolean;
 *   doc?: import("../types/pages.d.ts").PageDoc;
 *   subscribe: (fn: () => void) => () => void;
 *   sources: {
 *     demand: () => () => void;
 *     doc$: Observable<import("../types/pages.d.ts").SourcesDoc | undefined>;
 *     state$: Store<{ name: string; checked?: boolean }>;
 *   };
 *   views: {
 *     hold: (id: string) => {
 *       view$: Observable<PanelViewState>;
 *       release: () => void;
 *     };
 *   };
 *   sync$: Store<{ link?: string }>;
 * }} SourcesPanelSession
 */

/** @type {Record<string, string>} */
const SOURCE_MEDIA_LABELS = {
  "application/vnd.apache.parquet": "Parquet",
  "text/javascript": "JavaScript",
  "text/css": "CSS",
  "audio/wav": "WAV audio",
  "application/json": "JSON",
  "text/csv": "CSV",
  "application/octet-stream": "Binary",
  "application/vnd.vegalite.v6+json": "Vega-Lite chart",
  [ANYWIDGET_MEDIA_TYPE]: "Anywidget",
  [MODULE_MEDIA_TYPE]: "Module view",
};

/**
 * @param {string | undefined} type
 * @returns {string}
 */
export function sourceMediaLabel(type) {
  return (type ? SOURCE_MEDIA_LABELS[type] : undefined) ?? type ?? "Unknown type";
}

/**
 * @param {Pick<SourcesPanelItem, "kind" | "name" | "source_id" | "media_type" | "uses">} source
 * @param {string} query
 * @returns {boolean}
 */
export function sourceMatchesQuery(source, query) {
  const titles = source.kind === "attachment" ? source.uses.map((use) => use.title).join(" ") : "";
  return `${source.name} ${source.source_id} ${sourceMediaLabel(source.media_type)} ${titles}`
    .toLocaleLowerCase()
    .includes(query.toLocaleLowerCase());
}

/** Include every placement, including nested and offscreen nodes. Never use
 * the mounted DOM as the dependency inventory. Direct attachments remain
 * distinct from named sources, even when they currently share the same bytes.
 * @param {import("../types/pages.d.ts").PageDoc | null | undefined} doc
 * @param {WeakMap<object, BlockPlacementCacheEntry>} [cache]
 * @returns {SourcePlacementsResult} */
export function sourcePlacements(doc, cache = new WeakMap()) {
  /** @type {SourcePlacement[]} */
  const placements = [];
  let unreadableBlocks = 0;
  if (!doc) return { placements, unreadableBlocks };
  for (const blockId of orderedBlockIds(doc)) {
    try {
      const block = doc.blocks[blockId];
      const cached = cache.get(block);
      if (cached) {
        placements.push(...cached.placements);
        unreadableBlocks += cached.unreadable ? 1 : 0;
        continue;
      }
      /** @type {SourcePlacement[]} */
      const found = [];
      const ordinals = { dataframe: 0, view: 0 };
      let unreadable = false;
      const read = nativeRead(block, doc.page_id);
      /** @param {any} node */
      const visit = (node) => {
        const kind = readKind(node);
        if (kind === "unknown") unreadable = true;
        if (kind === "dataframe" || kind === "view") {
          const attrs = node.param;
          const at = read.source.get(node);
          const ordinal = ordinals[kind]++;
          const key =
            at == null ? `${blockId}:${kind}:${ordinal}` : A.getCursor(block, ["richText"], at);
          if (kind === "view") {
            found.push({
              key,
              blockId,
              ordinal,
              kind,
              title: attrs.title,
              viewId: attrs.view_id,
            });
          } else {
            found.push({
              key,
              blockId,
              ordinal,
              kind,
              title: attrs.title,
              binding: attrs.binding,
              src: attrs.src,
              media_type: attrs.media_type,
            });
          }
        }
        for (const child of readChildren(node)) visit(child);
      };
      for (const node of read.nodes) visit(node);
      cache.set(block, { placements: found, unreadable });
      placements.push(...found);
      if (unreadable) unreadableBlocks++;
    } catch {
      unreadableBlocks++;
    }
  }
  return { placements, unreadableBlocks };
}

/**
 * @param {import("../types/pages.d.ts").SourcesDoc | null | undefined} doc
 * @param {SourcePlacementsResult} placements
 * @param {Record<string, PanelViewState>} views
 * @param {string} [answer]
 * @returns {SourcesPanelProjection}
 */
export function projectSourcesPanel(doc, placements, views, answer = "known") {
  /** @type {Map<string, SourcesPanelItem>} */
  const sources = new Map();
  /** @type {LibraryPinEntry[]} */
  const libraryPins = [];
  let unreadableSources = 0;
  for (const id of Object.keys(doc?.sources ?? {})) {
    if (doc?.sources?.[id]?.deleted) continue;
    try {
      const source = readSource(doc, id);
      sources.set(id, {
        ...source,
        uses: [],
        availability: "available",
      });
    } catch {
      unreadableSources++;
      sources.set(id, { source_id: id, name: id, uses: [], availability: "unreadable" });
    }
  }
  /** @type {UnresolvedViewEntry[]} */
  const unresolvedViews = [];
  /**
   * @param {import("../types/pages.d.ts").PagesSourceBinding | null | undefined} binding
   * @param {SourceUse} use
   */
  const add = (binding, use) => {
    if (!binding?.source_id) return;
    const id = binding.source_id;
    let entry = sources.get(id);
    if (!entry) {
      entry = { source_id: id, name: id, uses: [], availability: "missing" };
      sources.set(id, entry);
    }
    entry.uses.push({ ...use, revision: binding.revision ?? null });
  };
  for (const placement of placements.placements) {
    if (placement.kind === "dataframe") {
      const asset = !placement.binding && placement.src ? parseAssetPath(placement.src) : null;
      if (asset) {
        // This is a UI identity, never a source id sent to the host. Include the
        // original path so a foreign Page's attachment cannot alias a local one.
        const id = `asset:${placement.src}`;
        let entry = sources.get(id);
        if (!entry) {
          entry = {
            source_id: id,
            kind: "attachment",
            asset_id: asset.assetId,
            src: placement.src,
            name: placement.title || "Attached table",
            media_type: placement.media_type,
            availability: "available",
            uses: [],
          };
          sources.set(id, entry);
        }
        entry.uses.push({
          ...placement,
          title: placement.title || "Table",
          type: "Table",
        });
        continue;
      }
      add(placement.binding, { ...placement, title: placement.title || "Table", type: "Table" });
      continue;
    }
    const state = views[placement.viewId];
    if (state?.status !== "ready" || !("view" in state)) {
      unresolvedViews.push({ ...placement, status: state?.status ?? "pending" });
      continue;
    }
    const view = /** @type {PanelViewData} */ (state.view);
    let dependencies;
    try {
      dependencies = viewDependencies(view);
    } catch {
      unresolvedViews.push({ ...placement, status: "unreadable" });
      continue;
    }
    if (isExecutableView(view.media_type) && view.catalog_revision) {
      libraryPins.push({
        ...placement,
        title: view.title || placement.viewId,
        digest: view.catalog_revision,
      });
    }
    for (const { source, role, location } of dependencies) {
      add(source, {
        ...placement,
        key: `${placement.key}:${location}`,
        input: location.replace(/^(spec|data)\./, ""),
        role,
        location,
        title: view.title || placement.viewId,
        type: sourceMediaLabel(view.media_type),
      });
    }
  }
  return {
    sources: [...sources.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.source_id.localeCompare(b.source_id),
    ),
    answer,
    libraryPins,
    unresolvedViews,
    unreadableSources,
    unreadableBlocks: placements.unreadableBlocks,
  };
}

/**
 * @template T
 * @param {T} a
 * @param {T} b
 */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** @type {SourcesPanelProjection} */
const EMPTY = {
  sources: [],
  libraryPins: [],
  answer: "unknown",
  unresolvedViews: [],
  unreadableSources: 0,
  unreadableBlocks: 0,
};

/**
 * @param {SourcesPanelSession} session
 * @returns {{ store: Store<SourcesPanelProjection>; start: () => () => void }}
 */
export function sourcesPanelStore(session) {
  const store = new Store(EMPTY);
  return {
    store,
    start() {
      /** @type {WeakMap<object, BlockPlacementCacheEntry>} */
      const cache = new WeakMap();
      const stopDemand = session.sources.demand();
      /** @type {Observable<SourcePlacementsResult>} */
      const placements$ = new Observable(
        /** @param {import("rxjs").Subscriber<import("../types/pages.d.ts").PageDoc | undefined>} subscriber */
        (subscriber) => {
          const publish = () => subscriber.next(session.hidden ? undefined : session.doc);
          const stop = session.subscribe(publish);
          publish();
          return stop;
        },
      ).pipe(
        distinctUntilChanged(),
        map((doc) => sourcePlacements(doc, cache)),
        distinctUntilChanged(same),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
      /** @type {Observable<Record<string, PanelViewState>>} */
      const views$ = placements$.pipe(
        map(({ placements }) =>
          [
            ...new Set(
              placements
                .filter(
                  /** @returns {p is ViewPlacement} */
                  (p) => p.kind === "view",
                )
                .map((p) => p.viewId),
            ),
          ].sort(),
        ),
        distinctUntilChanged(same),
        switchMap((ids) =>
          ids.length
            ? combineLatest(
                ids.map(
                  (id) =>
                    new Observable(
                      /** @param {import("rxjs").Subscriber<[string, PanelViewState]>} subscriber */
                      (subscriber) => {
                        const held = session.views.hold(id);
                        const subscription = held.view$.subscribe((state) =>
                          subscriber.next([
                            id,
                            state.status === "ready" && "view" in state
                              ? {
                                  status: "ready",
                                  view: {
                                    title: /** @type {PanelViewData} */ (state.view).title,
                                    media_type: /** @type {PanelViewData} */ (state.view)
                                      .media_type,
                                    spec: /** @type {PanelViewData} */ (state.view).spec,
                                    data: /** @type {PanelViewData} */ (state.view).data,
                                    revision: /** @type {PanelViewData} */ (state.view).revision,
                                    catalog_revision: /** @type {PanelViewData} */ (state.view)
                                      .catalog_revision,
                                  },
                                }
                              : state,
                          ]),
                        );
                        return () => {
                          subscription.unsubscribe();
                          held.release();
                        };
                      },
                    ),
                ),
              ).pipe(
                map((entries) =>
                  /** @type {Record<string, PanelViewState>} */ (Object.fromEntries(entries)),
                ),
              )
            : of(/** @type {Record<string, PanelViewState>} */ ({})),
        ),
      );
      const subscription = combineLatest([
        session.sources.doc$,
        placements$,
        views$,
        session.sources.state$.state$,
        session.sync$.state$,
      ])
        .pipe(
          map(([doc, placements, views, state, sync]) =>
            projectSourcesPanel(
              doc,
              placements,
              views,
              state.name === "unreadable" || state.name === "unserved"
                ? state.name
                : sourcesAnswer(state, sync?.link),
            ),
          ),
          distinctUntilChanged(same),
        )
        .subscribe((value) => store.update(() => value));
      return () => {
        subscription.unsubscribe();
        stopDemand();
        store.update(() => EMPTY);
      };
    },
  };
}
