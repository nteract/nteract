// @ts-check
import { openAssetByteSource } from "./asset-byte-source.mjs";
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
import { checkViewSpec } from "../shared/view-spec.mjs";
import { VEGA_CHART_LIBRARY } from "../shared/widget-imports.mjs";
import {
  MODULE_MEDIA_TYPE,
  OUTPUT_MAX_TOTAL_BYTES,
  OUTPUT_FRAME_URL,
} from "../shared/anywidget-view.mjs";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.mjs";
import { viewDependencies } from "../shared/view-dependencies.mjs";
import { fetchOutputAsset } from "./output-assets.mjs";
import { mountModuleOutput, readHostContext } from "@nteract/output-frame";
import { hostLibraryRevision, libraryMap$ } from "./library-catalog.mjs";
import { embedDiscussion } from "./embed-discussion.mjs";
import { themeStore } from "./theme.mjs";

/**
 * @typedef {import("@nteract/output-frame").AnywidgetOutput} AnywidgetOutput
 * @typedef {import("@nteract/output-frame").AnywidgetSpec} AnywidgetSpec
 * @typedef {import("@nteract/output-frame").DataInput} DataInput
 * @typedef {import("@nteract/output-frame").FileInput} FileInput
 * @typedef {import("@nteract/output-frame").ModuleOutput} ModuleOutput
 * @typedef {import("@nteract/output-frame").OutputAsset} OutputAsset
 * @typedef {import("@nteract/output-frame").OutputHandle} OutputHandle
 * @typedef {import("./embed-discussion.mjs").EmbedComments} EmbedComments
 * @typedef {import("./library-catalog.mjs").ResolvedLibraryDecision} ResolvedLibraryDecision
 * @typedef {import("./page-source-store.mjs").PageSourceStore} PageSourceStore
 * @typedef {import("./page-source-store.mjs").SourceVersion} SourceVersion
 * @typedef {import("./page-source-store.mjs").SourcesAnswerState} SourcesAnswerState
 * @typedef {import("./view-store.mjs").ProjectedView} ProjectedView
 * @typedef {import("./view-store.mjs").ViewProjection} ViewProjection
 * @typedef {{ asset_id: string; media_type: string }} AssetRef
 * @typedef {{
 *   view: ProjectedView;
 *   spec: unknown;
 *   versions: Record<string, SourceVersion>;
 *   data: Record<string, AssetRef>;
 *   key: string;
 *   error?: undefined;
 * }} AnywidgetPlan
 * @typedef {{
 *   error: string;
 *   view?: undefined;
 *   spec?: undefined;
 *   versions?: undefined;
 *   data?: undefined;
 *   key?: undefined;
 * }} AnywidgetPlanError
 * @typedef {AnywidgetPlan | AnywidgetPlanError} PlanOutcome
 * @typedef {{ kind: "remount" | "data" | "title" | "none"; data: readonly string[]; title: boolean }} PlanChange
 * @typedef {{ value: DataInput; size: number }} LoadedDataEntry
 * @typedef {{
 *   view$: Observable<ViewProjection>;
 *   sources: PageSourceStore;
 *   sourcesAnswer$?: Observable<SourcesAnswerState>;
 *   frameUrl?: string;
 *   mountOutput?: typeof mountModuleOutput;
 *   frameRuntime?: string | (() => string | Promise<string>);
 *   theme?: typeof themeStore;
 *   maxTotalBytes?: number;
 *   columnDecoder?: () => Promise<typeof import("./parquet-columns.mjs").parquetColumns>;
 *   libraryOrigin?: string;
 *   libraryMap?: (pin: string | null | undefined) => Observable<ResolvedLibraryDecision>;
 *   comments?: EmbedComments | null;
 * }} AnywidgetMountOptions
 */

// How many of a view's inputs load at once while it mounts. This bounds the
// bytes arriving before the total check (OUTPUT_MAX_TOTAL_BYTES) counts
// them: a load in flight holds at most two copies of an input of
// OUTPUT_MAX_BYTES, its chunks and the bytes assembled from them
// (output-assets.mjs fetchOutputAsset).
const MOUNT_LOADS = 6;

/**
 * @param {AssetRef | undefined} a
 * @param {AssetRef | undefined} b
 */
const sameAsset = (a, b) => a?.asset_id === b?.asset_id && a?.media_type === b?.media_type;
/**
 * @param {Pick<SourceVersion, "asset_id" | "media_type">} version
 * @returns {AssetRef}
 */
const asset = (version) => ({ asset_id: version.asset_id, media_type: version.media_type });

/**
 * @param {ParentNode | null | undefined} root
 * @param {string} name
 * @returns {string | undefined}
 */
const metaContent = (root, name) => {
  const el = /** @type {HTMLMetaElement | null | undefined} */ (
    root?.querySelector(`meta[name="${name}"]`)
  );
  return el?.content;
};

/**
 * @param {unknown} error
 * @returns {string}
 */
const errorMessage = (error) => {
  if (error && typeof error === "object" && "message" in error) {
    const record = /** @type {{ message?: unknown }} */ (error);
    return String(record.message);
  }
  return String(error);
};

// The table decoder, in a chunk of its own: only a module view that calls
// parquet() or csv() loads it.
const loadColumnDecoder = () => import("./module-parquet.mjs").then((m) => m.parquetColumns);

// The frame runtime from this build (scripts/build-output.mjs writes it), in a
// chunk of its own that loads with the first view's frame. The output host
// serves only a bootstrap, so the runtime always matches this viewer. A failed
// load is not kept: Retry asks again.
/** @type {Promise<string> | undefined} */
let frameRuntimeText;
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
/**
 * @param {ProjectedView} view
 * @param {Pick<PageSourceStore, "resolve">} sources
 * @returns {AnywidgetPlan}
 */
export function anywidgetPlan(view, sources) {
  const checked = checkViewSpec(view.spec, view.data, view.media_type);
  if (!checked.ok) throw Error(checked.error);
  const executable =
    /** @type {import("../shared/view-spec.mjs").ModuleCheckOk | import("../shared/view-spec.mjs").AnywidgetCheckOk} */ (
      checked
    );
  /** @type {Record<string, SourceVersion>} */
  const versions = {};
  /** @type {Map<string, string[]>} */
  const roles = new Map();
  for (const { name, source, location, mediaType, role } of executable.dependencies) {
    const version = sources.resolve(source);
    if (mediaType && version.media_type !== mediaType)
      throw Error(`${location} source "${source.source_id}" must be ${mediaType}.`);
    versions[name] = version;
    roles.set(name, [...(roles.get(name) ?? []), role]);
  }
  const module = view.media_type === MODULE_MEDIA_TYPE;
  /** @type {Record<string, AssetRef>} */
  const code = {};
  /** @type {Record<string, AssetRef>} */
  const data = {};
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

/** @type {Readonly<PlanChange>} */
const REMOUNT = Object.freeze({ kind: "remount", data: Object.freeze([]), title: false });
/** @type {Readonly<PlanChange>} */
const NONE = Object.freeze({ kind: "none", data: Object.freeze([]), title: false });

// What moving from one plan to the next does to a mounted view:
// - "remount": the code identity changed, or either plan is a different error;
// - "data": these data names moved to another asset (`title` says whether the
//   title changed too);
// - "title": only the title changed;
// - "none": nothing visible changed (a revision or producer rewrite).
/**
 * @param {PlanOutcome} previous
 * @param {PlanOutcome} next
 * @returns {PlanChange}
 */
export function planChange(previous, next) {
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
/**
 * @param {HTMLElement} container
 * @param {AnywidgetMountOptions} options
 * @returns {{ destroy(): void }}
 */
export function mount(
  container,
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
    // files and converted CSV files to ColumnSets with (parquet-columns.mjs).
    columnDecoder = loadColumnDecoder,
    // The origin that serves the library catalog: the one the deployment
    // names (worker/output-frame-config.mjs), else this page's own.
    libraryOrigin = metaContent(container.ownerDocument.head, "pages-library-origin") ??
      container.ownerDocument.location.origin,
    // Resolves a view's pin to the library map it mounts with
    // (library-catalog.mjs libraryMap$): the pinned catalog while the library
    // origin serves it, otherwise the one this build carries.
    libraryMap = (pin) =>
      libraryMap$(pin, {
        origin: libraryOrigin,
        current: hostLibraryRevision(),
      }),
    comments = null,
  },
) {
  const doc = container.ownerDocument;
  const root = container.appendChild(doc.createElement("section"));
  root.className = "pages-anywidget-view";
  /** @type {HTMLHeadingElement} */
  let title;
  if (comments) {
    const header = root.appendChild(doc.createElement("div"));
    header.className = "pages-chart-header";
    title = header.appendChild(doc.createElement("h3"));
    const actions = header.appendChild(doc.createElement("div"));
    actions.className = "wordgard-diagram-actions";
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", "View actions");
    embedDiscussion(actions, "view", comments);
  } else {
    title = root.appendChild(doc.createElement("h3"));
  }
  const message = root.appendChild(doc.createElement("p"));
  // A pointer selection in the status line belongs to the browser, including Copy.
  message.tabIndex = -1;
  const button = root.appendChild(doc.createElement("button"));
  button.type = "button";
  button.textContent = "Retry interactive view";
  const output = root.appendChild(doc.createElement("div"));
  /** @type {Observable<PlanOutcome>} */
  const plans$ = view$.pipe(
    switchMap((projection) => {
      if (projection.status !== "ready") {
        const sentence = projection.status === "unavailable" ? projection.sentence : undefined;
        return of(/** @type {PlanOutcome} */ ({ error: sentence ?? "Loading view…" }));
      }
      const view = projection.view;
      /** @type {string[]} */
      let ids;
      try {
        ids = [...new Set(viewDependencies(view).map(({ source }) => source.source_id))];
      } catch (error) {
        return of(/** @type {PlanOutcome} */ ({ error: errorMessage(error) }));
      }
      return combineLatest([sources.versions(ids), sourcesAnswer$ ?? of("known")]).pipe(
        map(() => {
          try {
            return /** @type {PlanOutcome} */ (anywidgetPlan(view, sources));
          } catch (error) {
            return /** @type {PlanOutcome} */ ({ error: errorMessage(error) });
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
            output.replaceChildren();
            title.textContent = first.view?.title ?? "Interactive view";
            button.hidden = true;
            button.disabled = false;
            root.dataset.outputState = first.error ? "unavailable" : "loading";
            message.textContent = first.error ?? "Loading view…";
            delete root.dataset.inputError;
            if (first.error !== undefined) return;
            // The newest plan with this code. A mount starts from it, and
            // later data and title changes are measured against it.
            const latest$ = new BehaviorSubject(first);
            const follow = plans$
              .pipe(
                filter(
                  /** @param {PlanOutcome} plan @returns {plan is AnywidgetPlan} */
                  (plan) => planChange(first, plan).kind !== "remount",
                ),
              )
              .subscribe((plan) => latest$.next(plan));
            /** @type {OutputHandle | undefined} */
            let outputHandle;
            const titles = latest$
              .pipe(
                map((plan) => plan.view.title),
                distinctUntilChanged(),
              )
              .subscribe((text) => {
                title.textContent = text ?? "Interactive view";
                if (outputHandle) outputHandle.frame.title = text || "Interactive output";
              });
            // A mount starts on first render, on Retry, and when the frame
            // reports a data change no listener in the view would show. Each
            // starts from the newest plan, so nothing is left to redeliver.
            /** @type {Subject<void>} */
            const remount$ = new Subject();
            // Each mount first settles the view's library map from this
            // origin's manifests. No frame mounts until it is known: a
            // manifest that fails to load leaves the view unavailable, with
            // Retry, which asks again. A host with no libraries mounts the
            // view without a map.
            /** @param {string} text */
            const unavailable = (text) =>
              new Observable(() => {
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
                            /** @type {import("rxjs").Subscription | undefined} */
                            let changes;
                            // Presentation changes do not change code/input identity.
                            const appearance = theme.subscribe(() =>
                              outputHandle?.setHostContext(
                                readHostContext(root, theme.getSnapshot().resolved),
                              ),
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
                            /** @type {Map<string, number>} */
                            const sizes = new Map();
                            /**
                             * @param {string} name
                             * @param {number} size
                             */
                            const checkTotal = (name, size) => {
                              let total = size;
                              for (const [other, held] of sizes) if (other !== name) total += held;
                              if (total > maxTotalBytes)
                                throw Error(
                                  `This view's inputs exceed ${maxTotalBytes / (1024 * 1024)} MiB.`,
                                );
                            };
                            /**
                             * @param {SourceVersion} version
                             * @param {AbortSignal} signal
                             * @returns {Promise<OutputAsset>}
                             */
                            const loadBytes = async (version, signal) => {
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
                            /**
                             * @param {string} _name
                             * @param {SourceVersion} version
                             * @param {AbortSignal} signal
                             * @returns {Promise<LoadedDataEntry>}
                             */
                            const loadData = async (_name, version, signal) => {
                              if (!module) {
                                const { bytes } = await loadBytes(version, signal);
                                return { value: bytes, size: bytes.byteLength };
                              }
                              const file = await openAssetByteSource(sources.pageId, version, {
                                signal,
                                request: sources.request,
                              });
                              signal.throwIfAborted();
                              /** @param {AbortSignal} request */
                              const within = (request) =>
                                AbortSignal.any([controller.signal, request]);
                              /** @type {FileInput} */
                              const input = {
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
                            /** @type {Map<string, string>} */
                            const failures = new Map();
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
                            /**
                             * @param {string} name
                             * @param {SourceVersion} version
                             */
                            const update = (name, version) =>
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
                                    const handle = /** @type {OutputHandle} */ (outputHandle);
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
                                /** @type {readonly (readonly [string, LoadedDataEntry | OutputAsset])[]} */
                                const loadedEntries = await lastValueFrom(
                                  from(entries).pipe(
                                    mergeMap(async ([name, version]) => {
                                      if (name.startsWith("data/")) {
                                        const entry = await loadData(name, version, signal);
                                        return /** @type {readonly [string, LoadedDataEntry | OutputAsset]} */ ([
                                          name,
                                          entry,
                                        ]);
                                      }
                                      const input = await loadBytes(version, signal);
                                      checkTotal(name, input.bytes.byteLength);
                                      sizes.set(name, input.bytes.byteLength);
                                      return /** @type {readonly [string, LoadedDataEntry | OutputAsset]} */ ([
                                        name,
                                        input,
                                      ]);
                                    }, MOUNT_LOADS),
                                    toArray(),
                                  ),
                                );
                                /** @type {Map<string, LoadedDataEntry | OutputAsset>} */
                                const loaded = new Map(loadedEntries);
                                /** @type {Record<string, OutputAsset>} */
                                const assets = {};
                                /** @type {Record<string, OutputAsset>} */
                                const imports = {};
                                /** @type {Record<string, FileInput>} */
                                const files = {};
                                for (const [name] of entries) {
                                  const input = loaded.get(name);
                                  if (!input) continue;
                                  if (name.startsWith("data/")) {
                                    const dataEntry = /** @type {LoadedDataEntry} */ (input);
                                    files[name] = /** @type {FileInput} */ (dataEntry.value);
                                  } else if (name.startsWith("import/")) {
                                    imports[name.slice(7)] = /** @type {OutputAsset} */ (input);
                                  } else {
                                    assets[name] = /** @type {OutputAsset} */ (input);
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
                                /** @type {ModuleOutput | AnywidgetOutput} */
                                const payload = module
                                  ? {
                                      ...payloadCommon,
                                      kind: "module",
                                      assets: /** @type {{ entry: OutputAsset }} */ (assets),
                                    }
                                  : {
                                      ...payloadCommon,
                                      spec: /** @type {AnywidgetSpec} */ (plan.spec),
                                      assets,
                                    };
                                outputHandle = mountOutput(output, payload, {
                                  files,
                                  frameUrl,
                                  libraryOrigin,
                                  runtime: frameRuntime,
                                  hostContext: readHostContext(root, theme.getSnapshot().resolved),
                                  onState(state, error) {
                                    if (controller.signal.aborted) return;
                                    root.dataset.outputState = state;
                                    message.textContent =
                                      error ??
                                      (state === "ready" ? "" : "Starting interactive view…");
                                    button.hidden = state !== "failed";
                                    button.disabled = state !== "failed";
                                    if (state === "ready") showFailures();
                                    else delete root.dataset.inputError;
                                  },
                                  onUnhandledData() {
                                    if (!controller.signal.aborted) remount$.next();
                                  },
                                });
                                // Each data name follows its newest asset. A newer
                                // change cancels that name's load in progress.
                                /** @type {{ plan: AnywidgetPlan; names: readonly string[] }} */
                                const initialChanges = { plan, names: [] };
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
                                      names.map((name) => /** @type {const} */ ([
                                        name,
                                        next.versions[name],
                                      ])),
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
                              outputHandle?.destroy();
                              outputHandle = undefined;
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
      root.remove();
    },
  };
}
