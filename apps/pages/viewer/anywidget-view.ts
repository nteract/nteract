import { openAssetByteSource } from "./asset-byte-source.ts";
import {
  BehaviorSubject,
  Observable,
  combineLatest,
  distinctUntilChanged,
  filter,
  from,
  fromEvent,
  groupBy,
  lastValueFrom,
  map,
  merge,
  mergeMap,
  of,
  scan,
  share,
  startWith,
  Subject,
  switchMap,
  toArray,
} from "rxjs";
import { checkViewSpec } from "../shared/view-spec.ts";
import { createWideToggle } from "./wide-blocks.ts";
import { VEGA_CHART_LIBRARY } from "../shared/widget-imports.ts";
import {
  MODULE_MEDIA_TYPE,
  OUTPUT_MAX_TOTAL_BYTES,
  OUTPUT_FRAME_URL,
} from "../shared/anywidget-view.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { viewDependencies } from "../shared/view-dependencies.ts";
import { fetchOutputAsset } from "./output-assets.ts";
import { mountModuleOutput, readHostContext } from "@nteract/output-frame";
import { createOutputTooltip } from "./output-tooltip.ts";
import { hostLibraryRevision, libraryMap$ } from "./library-catalog.ts";
import { embedDiscussion } from "./embed-discussion.ts";
import { liveViewMaximize } from "./live-view-maximize.ts";
import { pngDataUrl } from "./chart-snapshots.ts";
import { themeStore } from "./theme.ts";

export type AnywidgetOutput = import("@nteract/output-frame").AnywidgetOutput;
export type AnywidgetSpec = import("@nteract/output-frame").AnywidgetSpec;
export type DataInput = import("@nteract/output-frame").DataInput;
export type FileInput = import("@nteract/output-frame").FileInput;
export type ModuleOutput = import("@nteract/output-frame").ModuleOutput;
export type OutputAsset = import("@nteract/output-frame").OutputAsset;
export type OutputHandle = import("@nteract/output-frame").OutputHandle;
export type OutputSnapshot = import("@nteract/output-frame").OutputSnapshot;
export type EmbedComments = import("./embed-discussion.ts").EmbedComments;
export type ResolvedLibraryDecision = import("./library-catalog.ts").ResolvedLibraryDecision;
export type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
export type SourceVersion = import("./page-source-store.ts").SourceVersion;
export type SourcesAnswerState = import("./page-source-store.ts").SourcesAnswerState;
export type ProjectedView = import("./view-store.ts").ProjectedView;
export type ViewProjection = import("./view-store.ts").ViewProjection;
export type AssetRef = { asset_id: string; media_type: string };
export type AnywidgetPlan = {
  view: ProjectedView;
  spec: unknown;
  versions: Record<string, SourceVersion>;
  data: Record<string, AssetRef>;
  key: string;
  error?: undefined;
  pending?: undefined;
  title?: undefined;
};
// `pending`: the view is still being looked up, so the error is the loading
// sentence. `title`: the title of a view whose plan failed.
export type AnywidgetPlanError = {
  error: string;
  pending?: true;
  title?: string;
  view?: undefined;
  spec?: undefined;
  versions?: undefined;
  data?: undefined;
  key?: undefined;
};
export type PlanOutcome = AnywidgetPlan | AnywidgetPlanError;
export type PlanChange = {
  kind: "remount" | "data" | "title" | "none";
  data: readonly string[];
  title: boolean;
};
export type LoadedDataEntry = { value: DataInput; size: number };
export type AnywidgetMountOptions = {
  view$: Observable<ViewProjection>;
  sources: PageSourceStore;
  sourcesAnswer$?: Observable<SourcesAnswerState>;
  frameUrl?: string;
  mountOutput?: typeof mountModuleOutput;
  frameRuntime?: string | (() => string | Promise<string>);
  theme?: typeof themeStore;
  maxTotalBytes?: number;
  columnDecoder?: () => Promise<typeof import("./parquet-columns.ts").parquetColumns>;
  libraryOrigin?: string;
  libraryMap?: (pin: string | null | undefined) => Observable<ResolvedLibraryDecision>;
  comments?: EmbedComments | null;
  card?: boolean;
  snapshotRasterizer?: () => Promise<string>;
};

// How many of a view's inputs load at once while it mounts. This bounds the
// bytes arriving before the total check (OUTPUT_MAX_TOTAL_BYTES) counts
// them: a load in flight holds at most two copies of an input of
// OUTPUT_MAX_BYTES, its chunks and the bytes assembled from them
// (output-assets.ts fetchOutputAsset).
const MOUNT_LOADS = 6;

const sameAsset = (a: AssetRef | undefined, b: AssetRef | undefined) =>
  a?.asset_id === b?.asset_id && a?.media_type === b?.media_type;

const asset = (version: Pick<SourceVersion, "asset_id" | "media_type">): AssetRef => ({
  asset_id: version.asset_id,
  media_type: version.media_type,
});

const metaContent = (root: ParentNode | null | undefined, name: string): string | undefined => {
  const el = root?.querySelector(`meta[name="${name}"]`) as HTMLMetaElement | null | undefined;
  return el?.content;
};

const errorMessage = (error: unknown): string => {
  if (error && typeof error === "object" && "message" in error) {
    const record = error as { message?: unknown };
    return String(record.message);
  }
  return String(error);
};

// How long a card waits for its frame to answer a snapshot request: the
// rasterizer settles the view (at most 2 s), then loads what the picture
// needs (at most 2 s per resource) and draws.
const CARD_SNAPSHOT_TIMEOUT_MS = 8_000;
// How long a ready card view waits for its caller's rasterizer text. The text
// started loading with the mount, so this is on top of the frame's own start.
const CARD_RASTERIZER_WAIT_MS = 1_000;

/** `promise`'s value, or undefined once `ms` have passed without it. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms, undefined);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });

// The table decoder, in a chunk of its own: only a module view that calls
// parquet() or csv() loads it.
const loadColumnDecoder = () => import("./module-parquet.ts").then((m) => m.parquetColumns);

// The frame runtime from this build (scripts/build-output.mjs writes it), in a
// chunk of its own that loads with the first view's frame. The output host
// serves only a bootstrap, so the runtime always matches this viewer. A failed
// load is not kept: Retry asks again.

let frameRuntimeText: Promise<string> | undefined;
const loadFrameRuntime = () =>
  (frameRuntimeText ??= import("../.output-dist/frame-runtime.mjs").then(
    (m) => m.FRAME_RUNTIME,
    (error) => {
      frameRuntimeText = undefined;
      throw error;
    },
  ));

// A plan splits a view into its code identity, `key`, and its data inputs,
// `data`: name → asset. The frame's lifetime follows `key` alone.
// - Code: the media type, the stored spec, the catalog revision, and the asset
//   of every other dependency: a module view's entry and imports, an
//   anywidget's modules and stylesheets.
// - Data: a module view's data/<alias> files; an anywidget's sources used
//   only as buffers.
// The title, the view revision and its producer are neither.

export function anywidgetPlan(
  view: ProjectedView,
  sources: Pick<PageSourceStore, "resolve">,
): AnywidgetPlan {
  const checked = checkViewSpec(view.spec, view.data, view.media_type);
  if (!checked.ok) throw Error(checked.error);
  const executable = checked as
    | import("../shared/view-spec.ts").ModuleCheckOk
    | import("../shared/view-spec.ts").AnywidgetCheckOk;

  const versions: Record<string, SourceVersion> = {};

  const roles: Map<string, string[]> = new Map();
  for (const { name, source, location, mediaType, role } of executable.dependencies) {
    const version = sources.resolve(source);
    if (mediaType && version.media_type !== mediaType)
      throw Error(`${location} source "${source.source_id}" must be ${mediaType}.`);
    versions[name] = version;
    roles.set(name, [...(roles.get(name) ?? []), role]);
  }
  const module = view.media_type === MODULE_MEDIA_TYPE;

  const code: Record<string, AssetRef> = {};

  const data: Record<string, AssetRef> = {};
  for (const [name, version] of Object.entries(versions)) {
    const isData = module
      ? name.startsWith("data/")
      : (roles.get(name) ?? []).every((role) => role === "buffer");
    (isData ? data : code)[name] = asset(version);
  }
  const key = JSON.stringify([view.media_type, view.spec, view.catalog_revision ?? null, code]);
  return {
    view,
    spec: "spec" in executable ? executable.spec : undefined,
    versions,
    data,
    key,
  };
}

const REMOUNT: Readonly<PlanChange> = Object.freeze({
  kind: "remount",
  data: Object.freeze([]),
  title: false,
});

const NONE: Readonly<PlanChange> = Object.freeze({
  kind: "none",
  data: Object.freeze([]),
  title: false,
});

// What moving from one plan to the next does to a mounted view:
// - "remount": the code identity changed, or either plan is a different error;
// - "data": these data names moved to another asset (`title` says whether the
//   title changed too);
// - "title": only the title changed;
// - "none": nothing visible changed (a revision or producer rewrite).

export function planChange(previous: PlanOutcome, next: PlanOutcome): PlanChange {
  if (previous.error !== undefined || next.error !== undefined)
    return previous.error === next.error ? NONE : REMOUNT;
  if (previous.key !== next.key) return REMOUNT;
  const data = Object.keys(next.data).filter(
    (name) => !sameAsset(previous.data[name], next.data[name]),
  );
  const title = previous.view.title !== next.view.title;
  if (data.length) return { kind: "data", data, title };
  return title ? { kind: "title", data: [], title } : NONE;
}

// One mount per code identity. A code change cancels all loading and destroys
// the old frame before rendering the new code. A data change loads the new
// input and hands it to the mounted frame; a view with no listener for it is
// mounted again. A title change relabels it.
//
// A card (`card`) is a raster image, and its rasterizer cannot read an opaque
// frame. The view draws once per code identity in a frame outside the card,
// the frame answers one snapshot request, and the card shows that PNG. The
// request carries the frame rasterizer's text, which draws a view that
// registered no snapshot handler of its own. A card has no Maximize, no Retry
// and no data changes. When no picture comes, the card shows the view's title
// as a caption instead.

export function mount(
  container: HTMLElement,
  {
    view$,
    sources,
    sourcesAnswer$ = of("known"),
    frameUrl = metaContent(container.ownerDocument, "pages-output-frame-url") ?? OUTPUT_FRAME_URL,
    mountOutput = mountModuleOutput,
    // Resolves with the frame runtime's text, which the output host's
    // bootstrap runs.
    frameRuntime = loadFrameRuntime,
    theme = themeStore,
    // The most bytes one view's frame holds from mount: its entry, imports
    // and anywidget assets and buffers.
    maxTotalBytes = OUTPUT_MAX_TOTAL_BYTES,
    // Resolves with the decoder `sources.sharedResolver` decodes Parquet
    // files and converted CSV files to ColumnSets with (parquet-columns.ts).
    columnDecoder = loadColumnDecoder,
    // The origin that serves the library catalog: the one the deployment
    // names (worker/output-frame-config.ts), else this page's own.
    libraryOrigin = metaContent(container.ownerDocument.head, "pages-library-origin") ??
      container.ownerDocument.location.origin,
    // Resolves a view's pin to the library map it mounts with
    // (library-catalog.ts libraryMap$): the pinned catalog while the library
    // origin serves it, otherwise the one this build carries.
    libraryMap = (pin) =>
      libraryMap$(pin, {
        origin: libraryOrigin,
        current: hostLibraryRevision(),
      }),
    comments = null,
    card = false,
    // Resolves with the frame rasterizer's text (scripts/build-output.mjs
    // FRAME_RASTERIZER), which a card's snapshot request carries. The caller
    // supplies it: the viewer bundle never imports it.
    snapshotRasterizer,
  }: AnywidgetMountOptions,
): { destroy(): void } {
  const doc = container.ownerDocument;
  // A card's view sits in a `.pages-view` element, as a chart embed's does
  // (view-embed.ts), which says how far the picture got: `data-view-state`
  // is "waiting" until the picture or the caption is in place, then "drawn",
  // and `data-view-renderer` names which of the two it is: "snapshot" or
  // "caption".
  const cardView = card ? container.appendChild(doc.createElement("div")) : null;
  if (cardView) {
    cardView.className = "pages-view";
    cardView.dataset.viewState = "waiting";
  }
  const root = (cardView ?? container).appendChild(doc.createElement("figure"));
  root.className = "pages-anywidget-view";

  const header = root.appendChild(doc.createElement("div"));
  header.className = "pages-chart-header";
  const title = header.appendChild(doc.createElement("h3"));
  title.className = "pages-chart-title";
  function label(text?: string | null) {
    const name = text || "Interactive view";
    title.textContent = name;
    root.setAttribute("aria-label", name);
  }
  const actions = header.appendChild(doc.createElement("div"));
  actions.className = "wordgard-diagram-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "View actions");
  if (comments && !card) embedDiscussion(actions, "view", comments);
  const viewId = container.closest?.(".wordgard-view-embed")?.getAttribute("data-view-id");
  const wideToggle =
    !card && viewId
      ? createWideToggle({
          target: () => header.closest(".wordgard-view-node"),
          blockKey: `view:${viewId}`,
          defaultWide: false,
          noun: "view",
        })
      : null;
  if (wideToggle) actions.append(wideToggle.button);
  const message = root.appendChild(doc.createElement("p"));
  // A pointer selection in the status line belongs to the browser, including Copy.
  message.tabIndex = -1;
  // A card shell captures what is drawn at its deadline, so a card shows the
  // title alone while its picture is pending, never a status line.
  message.hidden = card;
  const button = root.appendChild(doc.createElement("button"));
  button.type = "button";
  button.textContent = "Retry interactive view";
  const output = root.appendChild(doc.createElement("div"));
  const expanded = liveViewMaximize(root, output, "Maximize view");
  const maximize = actions.appendChild(expanded.button);
  // A card's frame takes the theme its card draws in: card-shell.ts sets it
  // on the card document's root.
  const resolvedTheme = (): "light" | "dark" =>
    card
      ? doc.documentElement.classList.contains("dark")
        ? "dark"
        : "light"
      : theme.getSnapshot().resolved;

  let caption: HTMLParagraphElement | null = null;
  const cardWaiting = () => {
    if (!cardView) return;
    caption?.remove();
    caption = null;
    root.hidden = false;
    cardView.dataset.viewState = "waiting";
    delete cardView.dataset.viewRenderer;
  };
  // The picture stands where the frame would on the Page: the view's section
  // keeps its header, and the status line is empty.
  const cardSnapshot = (snapshot: OutputSnapshot) => {
    if (!cardView) return;
    const img = doc.createElement("img");
    img.src = pngDataUrl(snapshot.bytes);
    img.alt = title.textContent || "Interactive view";
    img.width = snapshot.width;
    img.height = snapshot.height;
    img.style.cssText = "display:block;width:100%;height:auto";
    output.replaceChildren(img);
    message.textContent = "";
    cardView.dataset.viewState = "drawn";
    cardView.dataset.viewRenderer = "snapshot";
  };
  // The caption a card shows when no picture comes: the view's title, as a
  // card draws every executable view when its caller supplies no frame
  // rasterizer (view-output.ts). The view's section stays out of the picture.
  const cardCaption = () => {
    if (!cardView) return;
    output.replaceChildren();
    root.hidden = true;
    delete root.dataset.outputState;
    if (!caption) {
      caption = cardView.appendChild(doc.createElement("p"));
      caption.dataset.widgetCaption = "";
    }
    caption.textContent = title.textContent || "Interactive view";
    cardView.dataset.viewState = "drawn";
    cardView.dataset.viewRenderer = "caption";
  };

  const plans$: Observable<PlanOutcome> = view$.pipe(
    switchMap((projection) => {
      if (projection.status !== "ready") {
        return of(
          (projection.status === "unavailable"
            ? { error: projection.sentence }
            : { error: "Loading view…", pending: true }) as PlanOutcome,
        );
      }
      const view = projection.view;

      let ids: string[];
      try {
        ids = [...new Set(viewDependencies(view).map(({ source }) => source.source_id))];
      } catch (error) {
        return of({ error: errorMessage(error), title: view.title } as PlanOutcome);
      }
      return combineLatest([sources.versions(ids), sourcesAnswer$ ?? of("known")]).pipe(
        map(() => {
          try {
            return anywidgetPlan(view, sources) as PlanOutcome;
          } catch (error) {
            return { error: errorMessage(error), title: view.title } as PlanOutcome;
          }
        }),
      );
    }),
    share(),
  );
  const subscription = plans$
    .pipe(
      distinctUntilChanged((a, b) => planChange(a, b).kind !== "remount"),
      switchMap(
        (first) =>
          new Observable(() => {
            maximize.hidden = true;
            output.replaceChildren();
            label(first.view?.title ?? first.title);
            button.hidden = true;
            button.disabled = false;
            root.dataset.outputState = first.error ? "unavailable" : "loading";
            // A plan waiting for its view document reads `unavailable`, as
            // the height reserve keys on (wordgard.css); `data-output-pending`
            // says it is still coming.
            if (first.pending) root.dataset.outputPending = "";
            else delete root.dataset.outputPending;
            message.textContent = first.error ?? "Loading view…";
            delete root.dataset.inputError;
            if (first.error !== undefined) {
              if (first.pending) cardWaiting();
              else cardCaption();
              return;
            }
            cardWaiting();
            // The newest plan with this code. A mount starts from it, and
            // later data and title changes are measured against it.
            const latest$ = new BehaviorSubject(first);
            const follow = plans$
              .pipe(
                filter(
                  (plan: PlanOutcome): plan is AnywidgetPlan =>
                    planChange(first, plan).kind !== "remount",
                ),
              )
              .subscribe((plan) => latest$.next(plan));

            let outputHandle: OutputHandle | undefined;
            const titles = latest$
              .pipe(
                map((plan) => plan.view.title),
                distinctUntilChanged(),
              )
              .subscribe((text) => {
                label(text);
                if (caption) caption.textContent = text || "Interactive view";
                if (outputHandle) outputHandle.frame.title = text || "Interactive output";
              });
            // A mount starts on first render, on Retry, and when the frame
            // reports a data change no listener in the view would show. Each
            // starts from the newest plan, so nothing is left to redeliver.

            const remount$: Subject<void> = new Subject();
            // Each mount first settles the view's library map from this
            // origin's manifests. No frame mounts until it is known: a
            // manifest that fails to load leaves the view unavailable, with
            // Retry, which asks again. A host with no libraries mounts the
            // view without a map.

            const unavailable = (text: string) =>
              new Observable(() => {
                if (card) {
                  cardCaption();
                  return;
                }
                root.dataset.outputState = "failed";
                message.textContent = text;
                button.disabled = false;
                button.hidden = false;
              });
            const activation = merge(fromEvent(button, "click"), remount$)
              .pipe(
                startWith(null),
                switchMap(() => {
                  button.disabled = true;
                  button.hidden = true;
                  maximize.hidden = true;
                  root.dataset.outputState = "loading";
                  message.textContent = "Loading view libraries…";
                  delete root.dataset.inputError;
                  return libraryMap(latest$.value.view.catalog_revision ?? null).pipe(
                    switchMap((outcome) =>
                      outcome.kind === "failed"
                        ? unavailable(outcome.message)
                        : new Observable(() => {
                            const readyLibraries =
                              outcome.kind === "ready" ? outcome.libraries : undefined;
                            const readyIntegrity =
                              outcome.kind === "ready" ? outcome.integrity : undefined;
                            const filteredLibraries = readyLibraries
                              ? Object.entries(readyLibraries).filter(
                                  ([name]) => name !== VEGA_CHART_LIBRARY,
                                )
                              : [];
                            const libraries = filteredLibraries.length
                              ? Object.fromEntries(filteredLibraries)
                              : undefined;
                            const controller = new AbortController();
                            // A card's rasterizer text starts loading with the
                            // mount, so it is here when the view is ready. It
                            // never rejects. A snapshot without it is still
                            // answered by a view's own handler.
                            const rasterizer =
                              card && snapshotRasterizer
                                ? Promise.resolve()
                                    .then(snapshotRasterizer)
                                    .catch(() => undefined)
                                : undefined;
                            // A card's frame mounts outside the card, in the
                            // caller's own document (see mountOutput below).
                            let snapshotHost: HTMLDivElement | undefined;
                            // Set once the frame has done its part: a card's
                            // snapshot is requested, or the frame is let go.
                            // The frame's later states are not this mount's.
                            let done = false;

                            const hostTooltip = card
                              ? null
                              : createOutputTooltip(doc, () => outputHandle?.frame ?? null);
                            const release = () => {
                              done = true;
                              hostTooltip?.destroy();
                              outputHandle?.destroy();
                              outputHandle = undefined;
                              snapshotHost?.remove();
                              snapshotHost = undefined;
                            };
                            // A card's one snapshot, then the frame goes. Reading
                            // `outputHandle` waits a microtask, so a "ready"
                            // reported while mountOutput() runs sees the handle.
                            const picture = () => {
                              done = true;
                              void Promise.resolve()
                                .then(async () => {
                                  const handle = outputHandle;
                                  if (!handle) return null;
                                  // A rasterizer that never comes must not
                                  // hold the card: the snapshot's own time
                                  // limit starts only once it is requested.
                                  const text =
                                    rasterizer &&
                                    (await within(rasterizer, CARD_RASTERIZER_WAIT_MS));
                                  return handle.snapshot({
                                    scale: 2,
                                    timeoutMs: CARD_SNAPSHOT_TIMEOUT_MS,
                                    ...(text !== undefined && { rasterizer: text }),
                                  });
                                })
                                .then(
                                  (snapshot) => {
                                    if (controller.signal.aborted) return;
                                    release();
                                    if (snapshot) cardSnapshot(snapshot);
                                    else cardCaption();
                                  },
                                  () => {
                                    if (controller.signal.aborted) return;
                                    release();
                                    cardCaption();
                                  },
                                );
                            };

                            let changes: import("rxjs").Subscription | undefined;
                            // Presentation changes do not change code/input identity.
                            const appearance = theme.subscribe(() =>
                              outputHandle?.setHostContext(readHostContext(root, resolvedTheme())),
                            );
                            button.disabled = true;
                            button.hidden = true;
                            message.textContent = "Loading view inputs…";
                            root.dataset.outputState = "loading";
                            delete root.dataset.inputError;
                            const plan = latest$.value;
                            const module = plan.view.media_type === MODULE_MEDIA_TYPE;
                            // Bytes the frame holds from mount, by name: the entry,
                            // imports and anywidget assets and buffers. Each buffer
                            // change replaces its name's share of the view's total.
                            // A size is recorded only once the frame holds it. A
                            // module view's files count nothing here; the frame
                            // host keeps their whole-file total itself.

                            const sizes: Map<string, number> = new Map();

                            const checkTotal = (name: string, size: number) => {
                              let total = size;
                              for (const [other, held] of sizes) if (other !== name) total += held;
                              if (total > maxTotalBytes)
                                throw Error(
                                  `This view's inputs exceed ${maxTotalBytes / (1024 * 1024)} MiB.`,
                                );
                            };

                            const loadBytes = async (
                              version: SourceVersion,
                              signal: AbortSignal,
                            ): Promise<OutputAsset> => {
                              const loaded = await fetchOutputAsset(sources.pageId, version, {
                                signal,
                                request: sources.request,
                              });
                              signal.throwIfAborted();
                              return loaded;
                            };
                            // A module view's file is opened for its size at
                            // mount and read only when the view asks: ranges from
                            // the asset, the whole file through fetchOutputAsset
                            // (5 MiB), and a ColumnSet from Parquet or CSV through
                            // the Page's shared cache, so views of one asset decode
                            // it once per format. Those reads run under the mount and the
                            // frame's request, not this load. An anywidget buffer
                            // arrives whole.

                            const loadData = async (
                              _name: string,
                              version: SourceVersion,
                              signal: AbortSignal,
                            ): Promise<LoadedDataEntry> => {
                              if (!module) {
                                const { bytes } = await loadBytes(version, signal);
                                return { value: bytes, size: bytes.byteLength };
                              }
                              const file = await openAssetByteSource(sources.pageId, version, {
                                signal,
                                request: sources.request,
                              });
                              signal.throwIfAborted();

                              const within = (request: AbortSignal) =>
                                AbortSignal.any([controller.signal, request]);

                              const input: FileInput = {
                                mimeType: version.media_type,
                                byteLength: file.byteLength,
                                read: file.read,
                                bytes: async (request) =>
                                  (await loadBytes(version, within(request))).bytes,
                              };
                              // parquet() reads a Parquet source; csv() reads any
                              // file, converted once in the source store.
                              input.columns = async (format, request) => {
                                if (
                                  format === "parquet" &&
                                  version.media_type !== PARQUET_MEDIA_TYPE
                                )
                                  throw Error("This file is not Parquet.");
                                const decode = await columnDecoder();
                                const loaded = await sources
                                  .sharedResolver(decode, { format })
                                  .load(version, { signal: within(request) });
                                return loaded.table;
                              };
                              return { value: input, size: 0 };
                            };
                            // Data changes that failed to load, by name. The frame
                            // keeps the data it has for those names.

                            const failures: Map<string, string> = new Map();
                            // Shown only on a ready frame: a frame still starting
                            // has no earlier data, and a failed one owns the
                            // message and Retry.
                            const showFailures = () => {
                              if (root.dataset.outputState !== "ready") return;
                              if (!failures.size) {
                                if (root.dataset.inputError === undefined) return;
                                delete root.dataset.inputError;
                                message.textContent = "";
                                button.hidden = true;
                                button.disabled = true;
                                return;
                              }
                              root.dataset.inputError = [...failures.keys()].join(" ");
                              message.textContent = `This view still shows its earlier data. ${[...failures.values()][0]}`;
                              button.hidden = false;
                              button.disabled = false;
                            };
                            // A load ends when a newer change for its name arrives
                            // or the mount ends. Once handed to the frame, a file
                            // reads under the mount's signal, not the load's.

                            const update = (name: string, version: SourceVersion) =>
                              new Observable((subscriber) => {
                                const loading = new AbortController();
                                let delivered = false;
                                void (async () => {
                                  try {
                                    const input = await loadData(
                                      name,
                                      version,
                                      AbortSignal.any([controller.signal, loading.signal]),
                                    );
                                    if (loading.signal.aborted) return;
                                    checkTotal(name, input.size);
                                    const handle = outputHandle as OutputHandle;
                                    handle.setData(name, input.value);
                                    sizes.set(name, input.size);
                                    delivered = true;
                                    failures.delete(name);
                                  } catch (error) {
                                    if (loading.signal.aborted) return;
                                    failures.set(name, errorMessage(error));
                                  }
                                  showFailures();
                                  subscriber.complete();
                                })();
                                return () => {
                                  if (!delivered) loading.abort();
                                };
                              });
                            void (async () => {
                              // Ends the loads still running when this mount
                              // fails.
                              const loads = new AbortController();
                              try {
                                // The inputs load MOUNT_LOADS at a time, and the
                                // frame starts only once every one is here.
                                // Nothing depends on the order they arrive in:
                                // the maps the frame gets keep the plan's order.
                                // Each input counts toward the total as it
                                // arrives, so the bytes held stay within the
                                // total plus MOUNT_LOADS loads in flight.
                                const signal = AbortSignal.any([controller.signal, loads.signal]);
                                const entries = Object.entries(plan.versions);

                                const loadedEntries: readonly (readonly [
                                  string,
                                  LoadedDataEntry | OutputAsset,
                                ])[] = await lastValueFrom(
                                  from(entries).pipe(
                                    mergeMap(async ([name, version]) => {
                                      if (name.startsWith("data/")) {
                                        const entry = await loadData(name, version, signal);
                                        return [name, entry] as readonly [
                                          string,
                                          LoadedDataEntry | OutputAsset,
                                        ];
                                      }
                                      const input = await loadBytes(version, signal);
                                      checkTotal(name, input.bytes.byteLength);
                                      sizes.set(name, input.bytes.byteLength);
                                      return [name, input] as readonly [
                                        string,
                                        LoadedDataEntry | OutputAsset,
                                      ];
                                    }, MOUNT_LOADS),
                                    toArray(),
                                  ),
                                );

                                const loaded: Map<string, LoadedDataEntry | OutputAsset> = new Map(
                                  loadedEntries,
                                );

                                const assets: Record<string, OutputAsset> = {};

                                const imports: Record<string, OutputAsset> = {};

                                const files: Record<string, FileInput> = {};
                                for (const [name] of entries) {
                                  const input = loaded.get(name);
                                  if (!input) continue;
                                  if (name.startsWith("data/")) {
                                    const dataEntry = input as LoadedDataEntry;
                                    files[name] = dataEntry.value as FileInput;
                                  } else if (name.startsWith("import/")) {
                                    imports[name.slice(7)] = input as OutputAsset;
                                  } else {
                                    assets[name] = input as OutputAsset;
                                  }
                                }
                                controller.signal.throwIfAborted();
                                const payloadCommon = {
                                  // The newest title: it may have changed while
                                  // inputs loaded.
                                  title: latest$.value.view.title,
                                  ...(Object.keys(imports).length && { imports }),
                                  ...(libraries && { libraries }),
                                  ...(libraries &&
                                    readyIntegrity && {
                                      libraryIntegrity: readyIntegrity,
                                    }),
                                };

                                const payload: ModuleOutput | AnywidgetOutput = module
                                  ? {
                                      ...payloadCommon,
                                      kind: "module",
                                      assets: assets as { entry: OutputAsset },
                                    }
                                  : {
                                      ...payloadCommon,
                                      spec: plan.spec as AnywidgetSpec,
                                      assets,
                                    };
                                // A card's frame mounts in the caller's own
                                // document, not the card's: the card shell is a
                                // same-origin child iframe, and the bootstrap
                                // answers only its parent window. It sits inside
                                // the viewport, transparent and under everything,
                                // rather than offscreen, so the browser keeps
                                // rendering the cross-origin frame while the view
                                // draws. It is as wide as the card's output.
                                if (card) {
                                  const host = globalThis.document ?? doc;
                                  const width = Math.max(
                                    200,
                                    Math.round(output.getBoundingClientRect().width || 580),
                                  );
                                  snapshotHost = host.createElement("div");
                                  snapshotHost.inert = true;
                                  snapshotHost.setAttribute("aria-hidden", "true");
                                  snapshotHost.style.cssText = `position:fixed;left:0;top:0;width:${width}px;opacity:0;pointer-events:none;z-index:-2147483647`;
                                  host.body.append(snapshotHost);
                                }
                                outputHandle = mountOutput(snapshotHost ?? output, payload, {
                                  files,
                                  frameUrl,
                                  libraryOrigin,
                                  runtime: frameRuntime,
                                  hostContext: readHostContext(root, resolvedTheme()),
                                  ...(hostTooltip && {
                                    onTooltip(tooltip) {
                                      if (controller.signal.aborted || done) return;
                                      hostTooltip.update(tooltip);
                                    },
                                  }),
                                  onState(state, error) {
                                    if (controller.signal.aborted || done) return;
                                    if (card && state === "failed") {
                                      release();
                                      cardCaption();
                                      return;
                                    }
                                    maximize.hidden = card || state !== "ready";
                                    if (!maximize.hidden) expanded.maybeAutoOpen();
                                    root.dataset.outputState = state;
                                    message.textContent =
                                      error ??
                                      (state === "ready" ? "" : "Starting interactive view…");
                                    button.hidden = state !== "failed";
                                    button.disabled = state !== "failed";
                                    if (state === "ready") showFailures();
                                    else delete root.dataset.inputError;
                                    if (card && state === "ready") picture();
                                  },
                                  onUnhandledData() {
                                    if (!controller.signal.aborted) remount$.next();
                                  },
                                });
                                // A card takes one picture and follows no data
                                // change.
                                if (card) return;
                                // Each data name follows its newest asset. A newer
                                // change cancels that name's load in progress.

                                const initialChanges: {
                                  plan: AnywidgetPlan;
                                  names: readonly string[];
                                } = { plan, names: [] };
                                changes = latest$
                                  .pipe(
                                    scan(
                                      (previous, next) => ({
                                        plan: next,
                                        names: planChange(previous.plan, next).data,
                                      }),
                                      initialChanges,
                                    ),
                                    mergeMap(({ plan: next, names }) =>
                                      names.map((name) => [name, next.versions[name]] as const),
                                    ),
                                    groupBy(([name]) => name),
                                    mergeMap((name$) =>
                                      name$.pipe(
                                        switchMap(([name, version]) => update(name, version)),
                                      ),
                                    ),
                                  )
                                  .subscribe();
                              } catch (error) {
                                loads.abort();
                                if (controller.signal.aborted) return;
                                if (card) {
                                  release();
                                  cardCaption();
                                  return;
                                }
                                root.dataset.outputState = "failed";
                                message.textContent = errorMessage(error);
                                button.disabled = false;
                                button.hidden = false;
                              }
                            })();
                            return () => {
                              controller.abort();
                              changes?.unsubscribe();
                              appearance();
                              release();
                            };
                          }),
                    ),
                  );
                }),
              )
              .subscribe();
            return () => {
              activation.unsubscribe();
              titles.unsubscribe();
              follow.unsubscribe();
            };
          }),
      ),
    )
    .subscribe();
  return {
    destroy() {
      subscription.unsubscribe();
      expanded.destroy();
      root.remove();
    },
  };
}
