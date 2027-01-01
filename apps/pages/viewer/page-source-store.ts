// A Page's named sources, outside React: one store per Page session. Its
// input is the sources document alone (host-doc-replica.ts), so a prose edit
// never reaches it.
//
// - `sources$`: the sources as a projection of the document, by id.
// - `versions(ids)`: `{ [id]: version | null }`, emitted on subscribe and
//   again only when one of those sources changes.
// - `resolve(binding)`: the version a binding reads now. `{ source_id }`
//   follows the source, `{ source_id, revision }` is pinned to one of its
//   history states, and `{ asset_id }` is pinned to that asset.
// - `resolver(decode)`: a resolver that loads a version's bytes through the
//   Page's one byte cache and decodes them with `decode`: Sift's loader for a
//   table, an Arrow decoder for a chart.
// - `sharedResolver(decode, { format })`: the same, for a decoded result no
//   reader owns, decoded once per asset and table format and shared: a module
//   view's ColumnSet, from Parquet or CSV. A decode that fails is kept too,
//   and answers again; a failed fetch is not.
//
// A live table is a source too, by its table_id (table-source.ts). Its versions
// come from the table and not the sources document, and `columnsOf(version)` is its
// data: there are no stored bytes behind its asset id.
//
// A version is `{ source_id?, asset_id, media_type, revision }`. `revision`
// is the source revision it reads, or null for a pinned asset.
//
// A store made with `demand` asks for the sources document while a reader
// waits on a source it doesn't hold, so a Page whose sources document isn't
// open yet keeps looking for it (host-doc-replica.ts demand). Nothing asks
// while every source read is there.
import { Observable, combineLatest, distinctUntilChanged, map, of } from "rxjs";
import { readSource } from "../model/sources-doc.ts";
import { imageAssetUrl, validAssetId } from "../shared/image-assets.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { normalizedBytes, normalizedForm } from "./normalized-bytes.ts";
import { CSV_UNREADABLE, DATAFRAME_LIMITS, fetchDataset } from "./sift-dataset.ts";
import { validTableId } from "../shared/tables.ts";
import { Store } from "./store.ts";
import type { LiveTableSources } from "./table-source.ts";

export type ProjectedPin = Readonly<{ asset_id: string; media_type: string }>;
export type ProjectedSource = Readonly<{
  source_id: string;
  name: string;
  asset_id: string;
  media_type: string;
  revision: string;
  set_at: string;
  /** Why a derived source has no current result; `asset_id` is then an older
   * one, which only a pin reads. */
  problem?: string;
  pins: Readonly<Record<string, ProjectedPin>>;
}>;
export type ProjectedSourcesMap = Readonly<Record<string, ProjectedSource>>;
export type SourceVersion = {
  source_id?: string;
  asset_id: string;
  media_type: string;
  revision: string | null;
  name?: string;
  problem?: string;
};
export type SourceBindingInput = {
  source_id?: string;
  revision?: string;
  asset_id?: string;
  media_type?: string;
};
export type SourcesDocLookupState = { name?: string; checked?: boolean } | null | undefined;
export type SourcesAnswerState = "known" | "unreachable" | "unknown";
export type SharedTableFormat = "parquet" | "csv";
export type DisposableTable = { dispose?: () => void };
export type TableDecoder<T> = (
  bytes: Uint8Array,
  limits: typeof DATAFRAME_LIMITS,
) => T | Promise<T>;
export type ByteCache = {
  signal: AbortSignal;
  bytesOf: (version: SourceVersion, options?: { asCsv?: boolean }) => Promise<Uint8Array>;
  cached: () => string[];
  destroy: () => void;
};
export type SourceResolver<T = unknown> = {
  load: (
    version: SourceVersion,
    options?: { signal?: AbortSignal },
  ) => Promise<SourceVersion & { table: T }>;
  cached: () => string[];
};
export type SharedSourceResolver<T = unknown> = {
  load: (
    version: SourceVersion,
    options?: { signal?: AbortSignal },
  ) => Promise<SourceVersion & { table: T }>;
  decoded: () => string[];
};

const NO_SOURCES: ProjectedSourcesMap = Object.freeze({});

// A shared resolver's table formats: csv() reads a file of any media type as
// CSV, so a CSV uploaded as generic binary still parses.
const SHARED_FORMATS = Object.freeze({ parquet: false, csv: true });

/**
 * Every readable source in a sources document, by id: `{ source_id, name,
 * asset_id, media_type, revision, set_at, pins }`, where `set_at` is the
 * host's last-set instant and `pins` maps each revision
 * the source's history holds to `{ asset_id, media_type }`. An entry the
 * host would refuse to read
 * (model/sources-doc.ts) reads here as missing, so one broken entry hides
 * only itself. `doc` undefined is a Page with no sources document.
 */
export function projectSources(
  doc: import("../types/pages.d.ts").SourcesDoc | null | undefined,
): ProjectedSourcesMap {
  const ids = doc?.sources && typeof doc.sources === "object" ? Object.keys(doc.sources) : [];
  if (!ids.length) return NO_SOURCES;

  const sources: Record<string, ProjectedSource> = {};
  for (const id of ids.sort()) {
    let source;
    try {
      source = readSource(doc, id);
    } catch {
      continue;
    }
    sources[id] = Object.freeze({
      source_id: id,
      name: source.name,
      asset_id: source.asset_id,
      media_type: source.media_type,
      revision: source.source_revision,
      set_at: source.producer.at,
      ...(source.derive?.problem && { problem: source.derive.problem.message }),
      pins: Object.freeze(
        Object.fromEntries(
          (source.history ?? []).map((state) => [
            state.revision,
            Object.freeze({ asset_id: state.asset_id, media_type: state.media_type }),
          ]),
        ),
      ),
    });
  }
  return Object.freeze(sources);
}

/**
 * What the Page knows about its sources document, from the document's
 * lookup state (host-doc-open-machine.ts) and the Page's connection link
 * (sync-status-machine.ts `link`, the one its status shows as Offline):
 * - `known`: the document is open, or the host or this build settled that
 *   there is none to read.
 * - `unreachable`: this tab's stored copy doesn't hold it (`closed` and
 *   `checked`) and the Page is offline, or lookups kept failing (`failed`).
 *   Only a connection reads it now.
 * - `unknown`: not looked up yet, a lookup is running, or a stored miss
 *   while the connection is still being made.
 */
export function sourcesAnswer(
  state: SourcesDocLookupState,
  link: string | undefined,
): SourcesAnswerState {
  switch (state?.name) {
    case "closed":
      return state.checked && link === "offline" ? "unreachable" : "unknown";
    case "opening":
    case "retrying":
      return "unknown";
    case "failed":
      return "unreachable";
    default:
      return "known";
  }
}

/**
 * `sourcesAnswer` for the sources replica's `state$` and the session's
 * sync-status `sync$` states, on change only: what view-draw.ts reads as
 * `sourcesAnswer$`.
 */
export const sourcesAnswer$ = (
  state$: import("rxjs").Observable<SourcesDocLookupState>,
  sync$: import("rxjs").Observable<{ link?: string } | null | undefined>,
): import("rxjs").Observable<SourcesAnswerState> =>
  combineLatest([state$, sync$]).pipe(
    map(([state, sync]) => sourcesAnswer(state, sync?.link)),
    distinctUntilChanged(),
  );

/**
 * Two projections hold the same sources: same ids, and each id's name,
 * asset, media type and revision alike.
 */
export const sameVersion = (
  a: SourceVersion | ProjectedSource | null | undefined,
  b: SourceVersion | ProjectedSource | null | undefined,
): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.asset_id === b.asset_id &&
    a.revision === b.revision &&
    a.media_type === b.media_type &&
    a.name === b.name &&
    a.problem === b.problem);

const sameSources = (a: ProjectedSourcesMap, b: ProjectedSourcesMap): boolean => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((id) => sameVersion(a[id], b[id]) && a[id].set_at === b[id]?.set_at)
  );
};

/** A binding that names nothing this store can read. `reason` is
 * `missing` (the Page holds no such source), `revision` (the source's
 * history holds no such revision), `problem` (a derived source with no
 * current result; the message says why), `invalid` (the binding names
 * nothing) or `closed`. */
export class SourceUnavailable extends Error {
  declare name;
  declare binding;
  declare reason;

  constructor(
    message: string,
    binding: unknown,
    reason: "missing" | "revision" | "problem" | "invalid" | "closed" = "invalid",
  ) {
    super(message);
    this.name = "SourceUnavailable";
    this.binding = binding;
    this.reason = reason;
  }
}

export class PageSourceStore {
  declare pageId;
  declare request;
  declare maxEntries;

  #sources: Store<ProjectedSourcesMap> = new Store(NO_SOURCES);

  #subscription: import("rxjs").Subscription;

  #bytes: ByteCache | undefined;

  #resolvers: Map<Function, SourceResolver> = new Map();

  #sharedResolvers: Map<SharedTableFormat, Map<Function, SharedSourceResolver>> = new Map();

  #demand: (() => () => void) | undefined;

  #csvArrow:
    | (() => Promise<(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => Promise<Uint8Array>>)
    | undefined;
  /** The Page's live tables, for whatever binds one. */
  readonly tables: LiveTableSources | undefined;
  #destroyed = false;
  /** The sources by id, deduplicated per source. */
  sources$ = this.#sources.state$.pipe(distinctUntilChanged(sameSources));

  /**
   * `doc$` emits the sources document, or undefined while there is none.
   *  `demand()` starts asking for it and returns the function that stops:
   *  the store asks while a reader waits on a source it doesn't hold.
   *  `csvArrow()`, when given, resolves with the CSV converter
   *  (normalized-bytes.ts); by default its chunk loads on first use.
   */
  constructor({
    pageId,
    doc$,
    request,
    maxEntries = 4,
    demand,
    csvArrow,
    tables,
  }: {
    pageId: string;
    /** The Page's live tables, for a view that binds one. */
    tables?: LiveTableSources;
    doc$: import("rxjs").Observable<import("../types/pages.d.ts").SourcesDoc | undefined>;
    request?: typeof fetch;
    maxEntries?: number;
    demand?: () => () => void;
    csvArrow?: () => Promise<
      (bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => Promise<Uint8Array>
    >;
  }) {
    if (typeof pageId !== "string" || !pageId) throw Error("A source store needs its Page id");
    this.pageId = pageId;
    this.request = request;
    this.maxEntries = maxEntries;
    this.#demand = demand;
    this.#csvArrow = csvArrow;
    this.tables = tables;
    this.#subscription = doc$.subscribe((doc) => {
      const next = projectSources(doc);
      this.#sources.update((current) => (sameSources(current, next) ? current : next));
    });
  }

  /** The current sources by id. */
  snapshot() {
    return this.#sources.snapshot();
  }

  /**
   * `{ [id]: version | null }` for `ids`, now and on each change to one of
   *  them. Other sources changing, or the document changing without a source
   *  changing, emits nothing. While the last emission holds a null, the
   *  subscriber asks for the sources document (`demand`); it stops when every
   *  source is there or it unsubscribes.
   */
  versions(ids: Iterable<string>): Observable<Record<string, ProjectedSource | null>> {
    const all = [...new Set(ids)];
    const tables = this.tables;
    const live = tables ? all.filter(validTableId) : [];
    const list = all.filter((id) => !live.includes(id));
    const stored$ = this.#sources.state$.pipe(
      map((sources) =>
        Object.fromEntries(list.map((id) => [id, Object.hasOwn(sources, id) ? sources[id] : null])),
      ),
      distinctUntilChanged((a, b) => list.every((id) => sameVersion(a[id], b[id]))),
    );
    const live$: Observable<[string, ProjectedSource | null][]> =
      tables && live.length
        ? combineLatest(
            live.map((id) =>
              tables
                .versions(id)
                .pipe(map((version): [string, ProjectedSource | null] => [id, version])),
            ),
          )
        : of([]);
    const versions$ = combineLatest([stored$, live$]).pipe(
      map(([stored, tables]) => ({ ...stored, ...Object.fromEntries(tables) })),
    );
    return new Observable((subscriber) => {
      let stop: (() => void) | null = null;

      const settle = (waiting: boolean) => {
        if (waiting && !stop && !this.#destroyed && this.#demand) stop = this.#demand();
        else if (!waiting && stop) {
          stop();
          stop = null;
        }
      };
      const subscription = versions$.subscribe({
        next: (versions) => {
          settle(list.some((id) => versions[id] === null));
          subscriber.next(versions);
        },
        error: (error) => subscriber.error(error),
        complete: () => subscriber.complete(),
      });
      return () => {
        subscription.unsubscribe();
        settle(false);
      };
    });
  }

  /**
   * The version a binding reads now. Throws SourceUnavailable for a source
   *  the Page doesn't hold, a pinned revision its history doesn't hold, a
   *  derived source with no current result, and an invalid binding.
   */
  resolve(binding: SourceBindingInput | null | undefined): SourceVersion {
    if (this.#destroyed)
      throw new SourceUnavailable("This Page's sources are closed.", binding, "closed");
    if (this.tables && binding && validTableId(binding.source_id)) {
      const version = this.tables.current(binding.source_id);
      if (!version) throw new SourceUnavailable(this.tables.missing(binding.source_id), binding);
      const { source_id, asset_id, media_type, revision } = version;
      return { source_id, asset_id, media_type, revision };
    }
    if (binding && typeof binding.source_id === "string") {
      const sources = this.#sources.snapshot();
      if (!Object.hasOwn(sources, binding.source_id)) {
        // One ask; a reader that keeps waiting holds demand through
        // versions().
        this.#demand?.()?.();
        throw new SourceUnavailable("This table's source isn't on this Page.", binding, "missing");
      }
      const source = sources[binding.source_id];
      if (binding.revision !== undefined) {
        const pin = Object.hasOwn(source.pins, binding.revision)
          ? source.pins[binding.revision]
          : undefined;
        if (!pin)
          throw new SourceUnavailable(
            "This source's history doesn't hold that revision.",
            binding,
            "revision",
          );
        return {
          source_id: source.source_id,
          asset_id: pin.asset_id,
          media_type: pin.media_type,
          revision: binding.revision,
        };
      }
      if (source.problem !== undefined)
        throw new SourceUnavailable(source.problem, binding, "problem");
      const { source_id, asset_id, media_type, revision } = source;
      return { source_id, asset_id, media_type, revision };
    }
    if (binding && typeof binding.asset_id === "string" && validAssetId(binding.asset_id))
      return {
        asset_id: binding.asset_id,
        media_type: binding.media_type ?? PARQUET_MEDIA_TYPE,
        revision: null,
      };
    throw new SourceUnavailable("This table names no dataset.", binding);
  }

  /** A live table's rows as they are now, for a version of one, or undefined. */
  columnsOf({ source_id: id }: SourceVersion) {
    return this.tables && validTableId(id) ? this.tables.columns(id) : undefined;
  }

  /**
   * The resolver for `decode`, made on first use so the decoder stays in its
   * renderer's chunk: Sift's loadTableFile for a table, a chart's Arrow
   * decoder for a chart. Every resolver reads the Page's one byte cache. Its
   * `load(version, { signal })` returns `{ table, ...version }` for a version
   * from resolve() or versions(), where `table` is what `decode(bytes,
   * limits)` resolved with. `bytes` are the version's normalized bytes
   * (normalized-bytes.ts): Parquet for a Parquet source, Arrow IPC for a
   * CSV one, so `decode` must take either. The caller owns `table` and frees
   * it (`table.dispose?.()`), as Sift does when the table unmounts or a
   * newer version replaces it. A table decoded for a load whose signal
   * aborted first is freed here.
   */
  resolver<T>(decode: TableDecoder<T>): SourceResolver<T> {
    if (this.#destroyed) throw Error("This Page's sources are closed");
    let resolver = this.#resolvers.get(decode) as SourceResolver<T> | undefined;
    if (!resolver) {
      resolver = createResolver(this.#byteCache(), decode, false);
      this.#resolvers.set(decode, resolver);
    }
    return resolver;
  }

  /**
   * The resolver for a `decode` whose result no reader owns: a module
   * view's ColumnSet, which each view copies into its own frame. `format`
   * is the table format the view asked for: "parquet" reads a source as any
   * resolver does; "csv" reads a source of any media type as CSV, converted
   * to Arrow IPC in the byte cache. Its `load` has the same contract as
   * resolver(decode)'s, except that every reader of one asset in one format
   * gets the same `table`, decoded once, and never frees, transfers or
   * changes it. Results are kept by asset and format, so the two formats of
   * one asset never share one: the newest `maxEntries` asset ids per format,
   * least recently used first out, and so is a decode that failed: the same
   * bytes fail the same way. A failed fetch, a refused version or an abort is
   * not kept, so the next reader tries again. One reader's abort leaves the
   * decode running for the others.
   */
  sharedResolver<T>(
    decode: TableDecoder<T>,
    { format = "parquet" }: { format?: SharedTableFormat } = {},
  ): SharedSourceResolver<T> {
    if (this.#destroyed) throw Error("This Page's sources are closed");
    if (!Object.hasOwn(SHARED_FORMATS, format)) throw Error(`Unknown table format: ${format}`);
    let byDecode = this.#sharedResolvers.get(format);
    if (!byDecode) this.#sharedResolvers.set(format, (byDecode = new Map()));
    let shared = byDecode.get(decode) as SharedSourceResolver<T> | undefined;
    if (!shared) {
      const failures: WeakSet<Error> = new WeakSet();

      const marked = async (bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => {
        try {
          return await decode(bytes, limits);
        } catch (error) {
          const failure = error instanceof Error ? error : Error(String(error));
          failures.add(failure);
          throw failure;
        }
      };
      shared = createSharedResolver(
        createResolver(this.#byteCache(), marked, SHARED_FORMATS[format]),
        this.maxEntries,
        failures,
      );
      byDecode.set(decode, shared);
    }
    return shared;
  }

  #byteCache() {
    this.#bytes ??= createByteCache({
      pageId: this.pageId,
      request: this.request,
      maxEntries: this.maxEntries,
      csvArrow: this.#csvArrow,
    });
    return this.#bytes;
  }

  /** Stop following the document, cancel downloads and drop the byte cache.
   * The store then reads as a Page with no sources: snapshot() is empty,
   * resolve() throws SourceUnavailable, and each versions() subscriber gets
   * null for every id it follows. Subscriptions stay open and emit nothing
   * more; the caller ends its own. */
  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#subscription.unsubscribe();
    this.#bytes?.destroy();
    this.#bytes = undefined;
    this.#resolvers.clear();
    this.#sharedResolvers.clear();
    this.#sources.update(() => NO_SOURCES);
  }
}

/**
 * Bytes by asset id, shared by every table and chart on the Page: a
 * dataset's bytes never change for its id. At most `maxEntries` are kept,
 * least recently used first out.
 */
function createByteCache({
  pageId,
  request,
  maxEntries,
  csvArrow,
}: {
  pageId: string;
  request?: typeof fetch;
  maxEntries: number;
  csvArrow?: () => Promise<
    (bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => Promise<Uint8Array>
  >;
}): ByteCache {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 16)
    throw Error("Invalid source cache size");

  const cache: Map<string, Promise<Uint8Array>> = new Map();
  const stop = new AbortController();
  return {
    signal: stop.signal,
    /** The normalized bytes of `version` (normalized-bytes.ts), within
     * DATAFRAME_LIMITS: kept by asset id, and a CSV conversion under its own
     * key, so it runs once per asset. A conversion that fails is kept like a
     * result, since the same bytes fail the same way; a failed fetch is not. */
    bytesOf(version, { asCsv = false } = {}) {
      const csv = normalizedForm(version, { asCsv }) === "csv";
      const key = csv ? `csv ${version.asset_id}` : version.asset_id;
      let pending = cache.get(key);
      if (pending) {
        cache.delete(key);
        cache.set(key, pending);
        return pending;
      }
      const fetchOptions = {
        pageId,
        signal: stop.signal,
        mediaType: version.media_type,
        ...(request && { request }),
      };
      pending = fetchDataset(imageAssetUrl(pageId, version.asset_id), fetchOptions).then((bytes) =>
        normalizedBytes(version, bytes, DATAFRAME_LIMITS, {
          asCsv,
          ...(csvArrow && { csvArrow }),
        }),
      );
      cache.set(key, pending);
      pending.catch((error) => {
        if (error?.name !== CSV_UNREADABLE && cache.get(key) === pending) cache.delete(key);
      });
      while (cache.size > maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return pending;
    },
    cached: () => [...cache.keys()],
    destroy() {
      stop.abort();
      cache.clear();
    },
  };
}

/**
 * A resolver over `bytes` (createByteCache) that decodes the normalized
 * bytes of each version with `decode`; with `asCsv`, every version is read
 * as CSV. Each load decodes its own table, because a Sift table owns a
 * mutable WASM store.
 */
function createResolver<T>(
  bytes: ByteCache,
  decode: TableDecoder<T>,
  asCsv: boolean,
): SourceResolver<T> {
  const stopped = () => new DOMException("Source load stopped", "AbortError");

  async function load(version: SourceVersion, { signal }: { signal?: AbortSignal } = {}) {
    if (bytes.signal.aborted) throw stopped();
    signal?.throwIfAborted();
    if (!version || !validAssetId(version.asset_id))
      throw new SourceUnavailable("This table names no dataset.", version);
    if (!normalizedForm(version, { asCsv }))
      throw new SourceUnavailable(`This build can't show ${version.media_type}.`, version);
    if (version.problem !== undefined)
      throw new SourceUnavailable(version.problem, version, "problem");
    // One reader's abort leaves the shared download running for the others.
    const held = await forReader(bytes.bytesOf(version, { asCsv }), signal);
    if (signal?.aborted || bytes.signal.aborted) throw stopped();
    const table = await decode(held.slice(), DATAFRAME_LIMITS);
    if (signal?.aborted || bytes.signal.aborted) {
      (table as DisposableTable | null | undefined)?.dispose?.();
      throw stopped();
    }
    return { table, ...version };
  }

  return {
    load,
    /** Asset ids whose bytes are held, least recently used first. */
    cached: bytes.cached,
  };
}

/**
 * `resolver`'s loads, decoded once per asset id and shared. At most
 * `maxEntries` results are kept, least recently used first out. A load that
 * rejects with one of `decodeFailures` is kept like a result; any other
 * rejection is dropped.
 */
function createSharedResolver<T>(
  resolver: SourceResolver<T>,
  maxEntries: number,
  decodeFailures: WeakSet<Error>,
): SharedSourceResolver<T> {
  const decoded: Map<string, Promise<SourceVersion & { table: T }>> = new Map();
  return {
    async load(version, { signal } = {}) {
      signal?.throwIfAborted();
      const id = version?.asset_id;
      let pending = decoded.get(id);
      if (pending) decoded.delete(id);
      else {
        pending = resolver.load(version);
        pending.catch((error) => {
          if (!(error instanceof Error && decodeFailures.has(error)) && decoded.get(id) === pending)
            decoded.delete(id);
        });
      }
      decoded.set(id, pending);
      while (decoded.size > maxEntries) {
        const oldest = decoded.keys().next().value;
        if (oldest !== undefined) decoded.delete(oldest);
      }
      const { table } = await forReader(pending, signal);
      return { table, ...version };
    },
    /** Asset ids whose decoded result is held, least recently used first. */
    decoded: () => [...decoded.keys()],
  };
}

function forReader<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
