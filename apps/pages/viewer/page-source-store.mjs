// @ts-check
// A Page's named sources, outside React: one store per Page session. Its
// input is the sources document alone (host-doc-replica.mjs), so a prose edit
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
// A version is `{ source_id?, asset_id, media_type, revision }`. `revision`
// is the source revision it reads, or null for a pinned asset.
//
// A store made with `demand` asks for the sources document while a reader
// waits on a source it doesn't hold, so a Page whose sources document isn't
// open yet keeps looking for it (host-doc-replica.mjs demand). Nothing asks
// while every source read is there.
import { Observable, combineLatest, distinctUntilChanged, map } from "rxjs";
import { readSource } from "../model/sources-doc.mjs";
import { imageAssetUrl, validAssetId } from "../shared/image-assets.mjs";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.mjs";
import { normalizedBytes, normalizedForm } from "./normalized-bytes.mjs";
import { CSV_UNREADABLE, DATAFRAME_LIMITS, fetchDataset } from "./sift-dataset.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {Readonly<{ asset_id: string; media_type: string }>} ProjectedPin
 * @typedef {Readonly<{
 *   source_id: string;
 *   name: string;
 *   asset_id: string;
 *   media_type: string;
 *   revision: string;
 *   set_at: string;
 *   pins: Readonly<Record<string, ProjectedPin>>;
 * }>} ProjectedSource
 * @typedef {Readonly<Record<string, ProjectedSource>>} ProjectedSourcesMap
 * @typedef {{
 *   source_id?: string;
 *   asset_id: string;
 *   media_type: string;
 *   revision: string | null;
 *   name?: string;
 * }} SourceVersion
 * @typedef {{
 *   source_id?: string;
 *   revision?: string;
 *   asset_id?: string;
 *   media_type?: string;
 * }} SourceBindingInput
 * @typedef {{ name?: string; checked?: boolean } | null | undefined} SourcesDocLookupState
 * @typedef {"known" | "unreachable" | "unknown"} SourcesAnswerState
 * @typedef {"parquet" | "csv"} SharedTableFormat
 * @typedef {{ dispose?: () => void }} DisposableTable
 * @typedef {<T>(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => T | Promise<T>} TableDecoder
 * @typedef {{
 *   signal: AbortSignal;
 *   bytesOf: (version: SourceVersion, options?: { asCsv?: boolean }) => Promise<Uint8Array>;
 *   cached: () => string[];
 *   destroy: () => void;
 * }} ByteCache
 * @typedef {{
 *   load: (version: SourceVersion, options?: { signal?: AbortSignal }) => Promise<SourceVersion & { table: any }>;
 *   cached: () => string[];
 * }} SourceResolver
 * @typedef {{
 *   load: (version: SourceVersion, options?: { signal?: AbortSignal }) => Promise<SourceVersion & { table: any }>;
 *   decoded: () => string[];
 * }} SharedSourceResolver
 */

/** @type {ProjectedSourcesMap} */
const NO_SOURCES = Object.freeze({});

// A shared resolver's table formats: csv() reads a file of any media type as
// CSV, so a CSV uploaded as generic binary still parses.
const SHARED_FORMATS = Object.freeze({ parquet: false, csv: true });

/**
 * Every readable source in a sources document, by id: `{ source_id, name,
 * asset_id, media_type, revision, set_at, pins }`, where `set_at` is the
 * host's last-set instant and `pins` maps each revision
 * the source's history holds to `{ asset_id, media_type }`. An entry the
 * host would refuse to read
 * (model/sources-doc.mjs) reads here as missing, so one broken entry hides
 * only itself. `doc` undefined is a Page with no sources document.
 * @param {import("../types/pages.d.ts").SourcesDoc | null | undefined} doc
 * @returns {ProjectedSourcesMap}
 */
export function projectSources(doc) {
  const ids = doc?.sources && typeof doc.sources === "object" ? Object.keys(doc.sources) : [];
  if (!ids.length) return NO_SOURCES;
  /** @type {Record<string, ProjectedSource>} */
  const sources = {};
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
 * lookup state (host-doc-open-machine.mjs) and the Page's connection link
 * (sync-status-machine.mjs `link`, the one its status shows as Offline):
 * - `known`: the document is open, or the host or this build settled that
 *   there is none to read.
 * - `unreachable`: this tab's stored copy doesn't hold it (`closed` and
 *   `checked`) and the Page is offline, or lookups kept failing (`failed`).
 *   Only a connection reads it now.
 * - `unknown`: not looked up yet, a lookup is running, or a stored miss
 *   while the connection is still being made.
 * @param {SourcesDocLookupState} state
 * @param {string | undefined} link
 * @returns {SourcesAnswerState}
 */
export function sourcesAnswer(state, link) {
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

/** `sourcesAnswer` for the sources replica's `state$` and the session's
 * sync-status `sync$` states, on change only: what view-draw.mjs reads as
 * `sourcesAnswer$`.
 * @param {import("rxjs").Observable<SourcesDocLookupState>} state$
 * @param {import("rxjs").Observable<{ link?: string } | null | undefined>} sync$
 * @returns {import("rxjs").Observable<SourcesAnswerState>} */
export const sourcesAnswer$ = (state$, sync$) =>
  combineLatest([state$, sync$]).pipe(
    map(([state, sync]) => sourcesAnswer(state, sync?.link)),
    distinctUntilChanged(),
  );

/** Two projections hold the same sources: same ids, and each id's name,
 * asset, media type and revision alike.
 * @param {SourceVersion | ProjectedSource | null | undefined} a
 * @param {SourceVersion | ProjectedSource | null | undefined} b
 * @returns {boolean} */
export const sameVersion = (a, b) =>
  a === b ||
  (!!a &&
    !!b &&
    a.asset_id === b.asset_id &&
    a.revision === b.revision &&
    a.media_type === b.media_type &&
    a.name === b.name);
/**
 * @param {ProjectedSourcesMap} a
 * @param {ProjectedSourcesMap} b
 * @returns {boolean}
 */
const sameSources = (a, b) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((id) => sameVersion(a[id], b[id]) && a[id].set_at === b[id]?.set_at)
  );
};

/** A binding that names nothing this store can read. `reason` is
 * `missing` (the Page holds no such source), `revision` (the source's
 * history holds no such revision), `invalid` (the binding names nothing) or
 * `closed`. */
export class SourceUnavailable extends Error {
  /**
   * @param {string} message
   * @param {unknown} binding
   * @param {"missing" | "revision" | "invalid" | "closed"} [reason]
   */
  constructor(message, binding, reason = "invalid") {
    super(message);
    this.name = "SourceUnavailable";
    this.binding = binding;
    this.reason = reason;
  }
}

export class PageSourceStore {
  /** @type {Store<ProjectedSourcesMap>} */
  #sources = new Store(NO_SOURCES);
  /** @type {import("rxjs").Subscription} */
  #subscription;
  /** @type {ByteCache | undefined} */
  #bytes;
  /** @type {Map<Function, SourceResolver>} */
  #resolvers = new Map();
  /** @type {Map<SharedTableFormat, Map<Function, SharedSourceResolver>>} */
  #sharedResolvers = new Map();
  /** @type {(() => () => void) | undefined} */
  #demand;
  /** @type {(() => Promise<(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => Promise<Uint8Array>>) | undefined} */
  #csvArrow;
  #destroyed = false;
  /** The sources by id, deduplicated per source. */
  sources$ = this.#sources.state$.pipe(distinctUntilChanged(sameSources));

  /** `doc$` emits the sources document, or undefined while there is none.
   * `demand()` starts asking for it and returns the function that stops:
   * the store asks while a reader waits on a source it doesn't hold.
   * `csvArrow()`, when given, resolves with the CSV converter
   * (normalized-bytes.mjs); by default its chunk loads on first use.
   * @param {{
   *   pageId: string;
   *   doc$: import("rxjs").Observable<import("../types/pages.d.ts").SourcesDoc | undefined>;
   *   request?: typeof fetch;
   *   maxEntries?: number;
   *   demand?: () => () => void;
   *   csvArrow?: () => Promise<(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => Promise<Uint8Array>>;
   * }} options */
  constructor({ pageId, doc$, request, maxEntries = 4, demand, csvArrow }) {
    if (typeof pageId !== "string" || !pageId) throw Error("A source store needs its Page id");
    this.pageId = pageId;
    this.request = request;
    this.maxEntries = maxEntries;
    this.#demand = demand;
    this.#csvArrow = csvArrow;
    this.#subscription = doc$.subscribe((doc) => {
      const next = projectSources(doc);
      this.#sources.update((current) => (sameSources(current, next) ? current : next));
    });
  }

  /** The current sources by id. */
  snapshot() {
    return this.#sources.snapshot();
  }

  /** `{ [id]: version | null }` for `ids`, now and on each change to one of
   * them. Other sources changing, or the document changing without a source
   * changing, emits nothing. While the last emission holds a null, the
   * subscriber asks for the sources document (`demand`); it stops when every
   * source is there or it unsubscribes.
   * @param {Iterable<string>} ids
   * @returns {Observable<Record<string, ProjectedSource | null>>} */
  versions(ids) {
    const list = [...new Set(ids)];
    const versions$ = this.#sources.state$.pipe(
      map((sources) =>
        Object.fromEntries(list.map((id) => [id, Object.hasOwn(sources, id) ? sources[id] : null])),
      ),
      distinctUntilChanged((a, b) => list.every((id) => sameVersion(a[id], b[id]))),
    );
    return new Observable((subscriber) => {
      /** @type {(() => void) | null} */
      let stop = null;
      /** @param {boolean} waiting */
      const settle = (waiting) => {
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

  /** The version a binding reads now. Throws SourceUnavailable for a source
   * the Page doesn't hold, a pinned revision its history doesn't hold, and
   * an invalid binding.
   * @param {SourceBindingInput | null | undefined} binding
   * @returns {SourceVersion} */
  resolve(binding) {
    if (this.#destroyed)
      throw new SourceUnavailable("This Page's sources are closed.", binding, "closed");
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

  /**
   * The resolver for `decode`, made on first use so the decoder stays in its
   * renderer's chunk: Sift's loadTableFile for a table, a chart's Arrow
   * decoder for a chart. Every resolver reads the Page's one byte cache. Its
   * `load(version, { signal })` returns `{ table, ...version }` for a version
   * from resolve() or versions(), where `table` is what `decode(bytes,
   * limits)` resolved with. `bytes` are the version's normalized bytes
   * (normalized-bytes.mjs): Parquet for a Parquet source, Arrow IPC for a
   * CSV one, so `decode` must take either. The caller owns `table` and frees
   * it (`table.dispose?.()`), as Sift does when the table unmounts or a
   * newer version replaces it. A table decoded for a load whose signal
   * aborted first is freed here.
   * @param {(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => unknown} decode
   * @returns {SourceResolver}
   */
  resolver(decode) {
    if (this.#destroyed) throw Error("This Page's sources are closed");
    let resolver = this.#resolvers.get(decode);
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
   * @param {(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => unknown} decode
   * @param {{ format?: SharedTableFormat }} [options]
   * @returns {SharedSourceResolver}
   */
  sharedResolver(decode, { format = "parquet" } = {}) {
    if (this.#destroyed) throw Error("This Page's sources are closed");
    if (!Object.hasOwn(SHARED_FORMATS, format)) throw Error(`Unknown table format: ${format}`);
    let byDecode = this.#sharedResolvers.get(format);
    if (!byDecode) this.#sharedResolvers.set(format, (byDecode = new Map()));
    let shared = byDecode.get(decode);
    if (!shared) {
      /** @type {WeakSet<Error>} */
      const failures = new WeakSet();
      /**
       * @param {Uint8Array} bytes
       * @param {typeof DATAFRAME_LIMITS} limits
       */
      const marked = async (bytes, limits) => {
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
 * @param {{
 *   pageId: string;
 *   request?: typeof fetch;
 *   maxEntries: number;
 *   csvArrow?: () => Promise<(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => Promise<Uint8Array>>;
 * }} options
 * @returns {ByteCache}
 */
function createByteCache({ pageId, request, maxEntries, csvArrow }) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 16)
    throw Error("Invalid source cache size");
  /** @type {Map<string, Promise<Uint8Array>>} */
  const cache = new Map();
  const stop = new AbortController();
  return {
    signal: stop.signal,
    /** The normalized bytes of `version` (normalized-bytes.mjs), within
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

/** A resolver over `bytes` (createByteCache) that decodes the normalized
 * bytes of each version with `decode`; with `asCsv`, every version is read
 * as CSV. Each load decodes its own table, because a Sift table owns a
 * mutable WASM store.
 * @param {ByteCache} bytes
 * @param {(bytes: Uint8Array, limits: typeof DATAFRAME_LIMITS) => unknown} decode
 * @param {boolean} asCsv
 * @returns {SourceResolver} */
function createResolver(bytes, decode, asCsv) {
  const stopped = () => new DOMException("Source load stopped", "AbortError");

  /**
   * @param {SourceVersion} version
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function load(version, { signal } = {}) {
    if (bytes.signal.aborted) throw stopped();
    signal?.throwIfAborted();
    if (!version || !validAssetId(version.asset_id))
      throw new SourceUnavailable("This table names no dataset.", version);
    if (!normalizedForm(version, { asCsv }))
      throw new SourceUnavailable(`This build can't show ${version.media_type}.`, version);
    // One reader's abort leaves the shared download running for the others.
    const held = await forReader(bytes.bytesOf(version, { asCsv }), signal);
    if (signal?.aborted || bytes.signal.aborted) throw stopped();
    const table = await decode(held.slice(), DATAFRAME_LIMITS);
    if (signal?.aborted || bytes.signal.aborted) {
      /** @type {DisposableTable | null | undefined} */ (table)?.dispose?.();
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

/** `resolver`'s loads, decoded once per asset id and shared. At most
 * `maxEntries` results are kept, least recently used first out. A load that
 * rejects with one of `decodeFailures` is kept like a result; any other
 * rejection is dropped.
 * @param {SourceResolver} resolver
 * @param {number} maxEntries
 * @param {WeakSet<Error>} decodeFailures
 * @returns {SharedSourceResolver} */
function createSharedResolver(resolver, maxEntries, decodeFailures) {
  /** @type {Map<string, Promise<SourceVersion & { table: any }>>} */
  const decoded = new Map();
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

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
function forReader(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
