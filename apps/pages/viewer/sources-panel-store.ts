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
import { nativeRead, readChildren, readKind } from "../model/native-read.ts";
import * as A from "@automerge/automerge/slim";
import { orderedBlockIds } from "../model/order.ts";
import { readSource } from "../model/sources-doc.ts";
import { isExecutableView, MODULE_MEDIA_TYPE } from "../shared/output-view.ts";
import { parseAssetPath } from "../shared/dataset-assets.ts";
import { viewDependencies } from "../shared/view-dependencies.ts";
import { sourcesAnswer } from "./page-source-store.ts";
import { validTableId } from "../shared/tables.ts";
import { Store } from "./store.ts";

export type DataframePlacement = {
  key: string;
  blockId: string;
  ordinal: number;
  kind: "dataframe";
  title?: string;
  binding?: import("../types/pages.d.ts").PagesSourceBinding;
  src?: string;
  media_type?: string;
};
export type ViewPlacement = {
  key: string;
  blockId: string;
  ordinal: number;
  kind: "view";
  title?: string;
  viewId: string;
};
export type SourcePlacement = DataframePlacement | ViewPlacement;
export type SourcePlacementsResult = { placements: SourcePlacement[]; unreadableBlocks: number };
export type BlockPlacementCacheEntry = { placements: SourcePlacement[]; unreadable: boolean };
export type SourceUse = {
  key: string;
  blockId: string;
  ordinal: number;
  kind: "dataframe" | "view";
  title: string;
  type: string;
  revision?: string | null;
  input?: string;
  role?: string;
  location?: string;
  viewId?: string;
  binding?: import("../types/pages.d.ts").PagesSourceBinding;
  src?: string;
  media_type?: string;
};
export type SourcesPanelItem = {
  source_id: string;
  name: string;
  kind?: "attachment" | "table";
  asset_id?: string;
  src?: string;
  media_type?: string;
  source_revision?: string;
  derive?: import("../model/derived-source.ts").SourceDerivation;
  producer?: Record<string, unknown>;
  history?: readonly Record<string, unknown>[];
  availability: "available" | "unreadable" | "missing";
  uses: SourceUse[];
};
export type LibraryPinEntry = ViewPlacement & { title: string; digest: string };
export type UnresolvedViewEntry = ViewPlacement & { status: string };
export type PanelViewData = {
  title?: string;
  media_type: string;
  spec: unknown;
  data?: Record<string, import("../types/pages.d.ts").PagesSourceBinding>;
  revision?: string;
  catalog_revision?: string;
};
export type PanelViewState =
  | { status: "ready"; view: PanelViewData }
  | { status: string; [key: string]: unknown };
export type SourcesPanelProjection = {
  sources: SourcesPanelItem[];
  libraryPins: LibraryPinEntry[];
  answer: string;
  unresolvedViews: UnresolvedViewEntry[];
  unreadableSources: number;
  unreadableBlocks: number;
};
export type SourcesPanelSession = {
  hidden?: boolean;
  doc?: import("../types/pages.d.ts").PageDoc;
  subscribe: (fn: () => void) => () => void;
  sources: {
    demand: () => () => void;
    doc$: Observable<import("../types/pages.d.ts").SourcesDoc | undefined>;
    state$: { state$: Observable<{ name: string; checked?: boolean }> };
  };
  views: {
    hold: (id: string) => {
      view$: Observable<PanelViewState>;
      release: () => void;
    };
  };
  sync$: { state$: Observable<{ link?: string }> };
};

const SOURCE_MEDIA_LABELS: Record<string, string> = {
  "application/vnd.apache.parquet": "Parquet",
  "text/javascript": "JavaScript",
  "text/css": "CSS",
  "audio/wav": "WAV audio",
  "application/json": "JSON",
  "text/csv": "CSV",
  "application/octet-stream": "Binary",
  "application/vnd.vegalite.v6+json": "Vega-Lite chart",
  [MODULE_MEDIA_TYPE]: "Interactive view",
};

export function sourceMediaLabel(type: string | undefined): string {
  return (type ? SOURCE_MEDIA_LABELS[type] : undefined) ?? type ?? "Unknown type";
}

export function sourceMatchesQuery(
  source: Pick<SourcesPanelItem, "kind" | "name" | "source_id" | "media_type" | "uses">,
  query: string,
): boolean {
  const titles = source.kind === "attachment" ? source.uses.map((use) => use.title).join(" ") : "";
  return `${source.name} ${source.source_id} ${sourceMediaLabel(source.media_type)} ${titles}`
    .toLocaleLowerCase()
    .includes(query.toLocaleLowerCase());
}

/**
 * Include every placement, including nested and offscreen nodes. Never use
 * the mounted DOM as the dependency inventory. Direct attachments remain
 * distinct from named sources, even when they currently share the same bytes.
 */
export function sourcePlacements(
  doc: import("../types/pages.d.ts").PageDoc | null | undefined,
  cache: WeakMap<object, BlockPlacementCacheEntry> = new WeakMap(),
): SourcePlacementsResult {
  const placements: SourcePlacement[] = [];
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

      const found: SourcePlacement[] = [];
      const ordinals = { dataframe: 0, view: 0 };
      let unreadable = false;
      const read = nativeRead(block, doc.page_id);

      const visit = (node: (typeof read.nodes)[number]) => {
        const kind = readKind(node);
        if (kind === "unknown") unreadable = true;
        if (kind === "dataframe" || kind === "view") {
          const at = read.source.get(node);
          const ordinal = ordinals[kind]++;
          const key =
            at == null ? `${blockId}:${kind}:${ordinal}` : A.getCursor(block, ["richText"], at);
          if (kind === "view") {
            const attrs = (node as import("wordgard/doc").Leaf<{ view_id: string; title?: string }>)
              .param;
            found.push({
              key,
              blockId,
              ordinal,
              kind,
              title: attrs.title,
              viewId: attrs.view_id,
            });
          } else {
            const attrs = (
              node as import("wordgard/doc").Leaf<
                Pick<DataframePlacement, "src" | "binding" | "media_type" | "title">
              >
            ).param;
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

export function projectSourcesPanel(
  doc: import("../types/pages.d.ts").SourcesDoc | null | undefined,
  placements: SourcePlacementsResult,
  views: Record<string, PanelViewState>,
  answer: string = "known",
): SourcesPanelProjection {
  const sources: Map<string, SourcesPanelItem> = new Map();

  const libraryPins: LibraryPinEntry[] = [];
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

  const unresolvedViews: UnresolvedViewEntry[] = [];

  const add = (
    binding: import("../types/pages.d.ts").PagesSourceBinding | null | undefined,
    use: SourceUse,
  ) => {
    if (!binding?.source_id) return;
    const id = binding.source_id;
    let entry = sources.get(id);
    if (!entry) {
      entry = validTableId(id)
        ? { source_id: id, kind: "table", name: "Live table", uses: [], availability: "available" }
        : { source_id: id, name: id, uses: [], availability: "missing" };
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
    const view = state.view as PanelViewData;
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

const same = <T>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);

const EMPTY: SourcesPanelProjection = {
  sources: [],
  libraryPins: [],
  answer: "unknown",
  unresolvedViews: [],
  unreadableSources: 0,
  unreadableBlocks: 0,
};

export function sourcesPanelStore(session: SourcesPanelSession): {
  store: Store<SourcesPanelProjection>;
  start: () => () => void;
} {
  const store = new Store(EMPTY);
  return {
    store,
    start() {
      const cache: WeakMap<object, BlockPlacementCacheEntry> = new WeakMap();
      const stopDemand = session.sources.demand();

      const placements$: Observable<SourcePlacementsResult> = new Observable(
        (
          subscriber: import("rxjs").Subscriber<import("../types/pages.d.ts").PageDoc | undefined>,
        ) => {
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

      const views$: Observable<Record<string, PanelViewState>> = placements$.pipe(
        map(({ placements }) =>
          [
            ...new Set(
              placements.filter((p): p is ViewPlacement => p.kind === "view").map((p) => p.viewId),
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
                      (subscriber: import("rxjs").Subscriber<[string, PanelViewState]>) => {
                        const held = session.views.hold(id);
                        const subscription = held.view$.subscribe((state) =>
                          subscriber.next([
                            id,
                            state.status === "ready" && "view" in state
                              ? {
                                  status: "ready",
                                  view: {
                                    title: (state.view as PanelViewData).title,
                                    media_type: (state.view as PanelViewData).media_type,
                                    spec: (state.view as PanelViewData).spec,
                                    data: (state.view as PanelViewData).data,
                                    revision: (state.view as PanelViewData).revision,
                                    catalog_revision: (state.view as PanelViewData)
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
                map((entries) => Object.fromEntries(entries) as Record<string, PanelViewState>),
              )
            : of({} as Record<string, PanelViewState>),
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
