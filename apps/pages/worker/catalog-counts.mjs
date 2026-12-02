// @ts-check
/**
 * Stored counts of a Catalog's `page/` and `trash/` keys.
 *
 * `host/count/active` and `host/count/trash` equal the number of keys under
 * `page/` and `trash/`. Pending creations and Trash or restore reservations
 * are keys too, so the counts are at least what countCapacity counts;
 * capacityFor (catalog.mjs) relies on that.
 *
 * Every write that adds or removes such a key runs in one storage transaction
 * that reads the key's existence and the stored counts and writes the entry
 * with the new counts. Counted writes run one at a time per object: each waits
 * for the previous one to commit or roll back, so two writes never derive
 * counts from the same stored value. A caller's own transaction holds that turn
 * for its whole run, and the writes inside it join it.
 *
 * Memory holds the counts only as a cache, through the countCache machine. It
 * takes a committed value only after its transaction resolves, so a rolled-back
 * or retried transaction never leaves a count it computed. A failed write marks
 * the cache invalid and the next read loads storage.
 *
 * Until the counts are first stored (capacityFor or verifyCounts does that),
 * writes leave them absent. A build without this wrapper writes keys without
 * counts; verifyCounts, which every Page listing runs, repairs that.
 */
import { listAll } from "./catalog.mjs";
import { holdUntilSettled } from "./request-hold.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("./request-hold.mjs").WaitUntilContext} WaitUntilContext
 * @typedef {"page/" | "trash/"} CountedPrefix
 * @typedef {Record<CountedPrefix, number>} CatalogCounts
 * @typedef {{ name: "unloaded" }
 *   | { name: "loaded"; counts: CatalogCounts | null }
 *   | { name: "writing"; prior: CountCacheState }
 *   | { name: "invalid" }
 * } CountCacheState
 * @typedef {{ type: "read"; counts: CatalogCounts | null }
 *   | { type: "begin" }
 *   | { type: "commit"; counts?: CatalogCounts | null }
 *   | { type: "fail" }
 * } CountCacheEvent
 * @typedef {PagesDurableObjectStorage & {
 *   put(keyOrEntries: string | Record<string, unknown>, valueOrOptions?: unknown, options?: unknown): Promise<void>;
 *   delete(keyOrKeys: string | string[], options?: unknown): Promise<boolean | number | void>;
 *   deleteAll?: (options?: unknown) => Promise<void>;
 *   transaction?: <T>(closure: (txn: CountableStorage) => Promise<T> | T) => Promise<T>;
 *   transactionSync?: <T>(closure: () => T) => T;
 * }} CountableStorage
 * @typedef {{ counts?: CatalogCounts | null }} CountTally
 * @typedef {(keys: string[] | typeof ALL_KEYS) => () => void} OnWriteHook
 */

/** Where each counted prefix keeps its count. */
export const COUNT_KEYS = Object.freeze({
  "page/": "host/count/active",
  "trash/": "host/count/trash",
});
/** @type {readonly CountedPrefix[]} */
const COUNTED = /** @type {CountedPrefix[]} */ (Object.keys(COUNT_KEYS));
/**
 * @param {unknown} key
 * @returns {CountedPrefix | undefined}
 */
const countedPrefix = (key) =>
  typeof key === "string" ? COUNTED.find((prefix) => key.startsWith(prefix)) : undefined;
/**
 * @param {CatalogCounts} counts
 * @returns {Record<string, number>}
 */
const countEntries = (counts) =>
  Object.fromEntries(COUNTED.map((prefix) => [COUNT_KEYS[prefix], counts[prefix]]));
/**
 * @param {CatalogCounts | null} a
 * @param {CatalogCounts | null} b
 * @returns {boolean}
 */
const sameCounts = (a, b) =>
  a === b || (!!a && !!b && COUNTED.every((prefix) => a[prefix] === b[prefix]));

/**
 * The count cache's states:
 *
 * - `unloaded`: nothing read yet.
 * - `loaded`: `counts` equals storage; null means storage holds no counts.
 * - `writing`: a counted write holds the turn; `prior` is the state before it.
 * - `invalid`: a write failed, so storage may hold either value.
 *
 * Events: `read` (counts read from storage), `begin` (a write takes the
 * turn), `commit` (its transaction resolved; `counts` is what it stored, or
 * undefined when it wrote none) and `fail`. Returns `{ state }`, or
 * `{ state, rejected }` with the state unchanged.
 * @param {CountCacheState} state
 * @param {CountCacheEvent} event
 * @returns {{ state: CountCacheState; rejected?: string }}
 */
export function countCache(state, event) {
  /** @param {string} rejected */
  const reject = (rejected) => ({ state, rejected });
  switch (event.type) {
    case "read":
      if (state.name === "writing") return reject("a write holds the turn");
      return { state: { name: "loaded", counts: event.counts } };
    case "begin":
      if (state.name === "writing") return reject("a write already holds the turn");
      return { state: { name: "writing", prior: state } };
    case "commit":
      if (state.name !== "writing") return reject("no write holds the turn");
      return {
        state:
          event.counts !== undefined
            ? { name: "loaded", counts: event.counts }
            : state.prior.name === "loaded"
              ? state.prior
              : { name: "unloaded" },
      };
    case "fail":
      if (state.name !== "writing") return reject("no write holds the turn");
      return { state: { name: "invalid" } };
    default:
      return reject("unknown event");
  }
}

/**
 * @param {PagesDurableObjectStorage} storage
 * @returns {Promise<CatalogCounts | null>}
 */
async function readCounts(storage) {
  const active = await storage.get(COUNT_KEYS["page/"]);
  const trash = await storage.get(COUNT_KEYS["trash/"]);
  return typeof active === "number" &&
    Number.isSafeInteger(active) &&
    typeof trash === "number" &&
    Number.isSafeInteger(trash)
    ? { "page/": active, "trash/": trash }
    : null;
}

/**
 * Counted writes against one transaction (or plain storage). `tally.counts`
 * is what the transaction has stored so far: undefined until it reads them,
 * null when storage holds none. Writes inside one transaction also run in
 * turn, so their reads and the tally agree.
 * @param {CountableStorage} target
 * @param {CountTally} tally
 */
function transactionWriter(target, tally) {
  /** @type {Promise<void>} */
  let turn = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  const inTurn = (work) => {
    const run = turn.then(work);
    turn = run.then(
      () => {},
      () => {},
    );
    return run;
  };
  /**
   * @param {readonly string[]} keys
   * @param {boolean} adding
   * @returns {Promise<CatalogCounts | null>}
   */
  const delta = async (keys, adding) => {
    /** @type {CatalogCounts} */
    const change = { "page/": 0, "trash/": 0 };
    let changed = false;
    for (const key of new Set(keys)) {
      const prefix = countedPrefix(key);
      if (!prefix || ((await target.get(key)) !== undefined) === adding) continue;
      change[prefix] += adding ? 1 : -1;
      changed = true;
    }
    return changed ? change : null;
  };
  /**
   * @param {CatalogCounts | null} change
   * @returns {Promise<Record<string, number> | null>}
   */
  const next = async (change) => {
    if (tally.counts === undefined) tally.counts = await readCounts(target);
    if (!change || !tally.counts) return null;
    const prev = tally.counts;
    tally.counts = /** @type {CatalogCounts} */ (
      Object.fromEntries(
        COUNTED.map((prefix) => [prefix, Math.max(0, prev[prefix] + change[prefix])]),
      )
    );
    return countEntries(tally.counts);
  };
  return {
    /**
     * @param {string | Record<string, unknown>} keyOrEntries
     * @param {unknown} [valueOrOptions]
     * @param {unknown} [options]
     */
    put: (keyOrEntries, valueOrOptions, options) =>
      inTurn(async () => {
        const single = typeof keyOrEntries === "string";
        const keys = single ? [keyOrEntries] : Object.keys(keyOrEntries);
        const counts = keys.some(countedPrefix) ? await next(await delta(keys, true)) : null;
        if (!counts) return target.put(keyOrEntries, valueOrOptions, options);
        const entries = single ? { [keyOrEntries]: valueOrOptions } : { ...keyOrEntries };
        return target.put({ ...entries, ...counts }, single ? options : valueOrOptions);
      }),
    /**
     * @param {string | string[]} keyOrKeys
     * @param {unknown} [options]
     */
    delete: (keyOrKeys, options) =>
      inTurn(async () => {
        const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
        const counts = keys.some(countedPrefix) ? await next(await delta(keys, false)) : null;
        // Issued in one step, so storage without transactions still batches
        // them.
        const [result] = await Promise.all([
          target.delete(keyOrKeys, options),
          counts && target.put(counts),
        ]);
        return result;
      }),
    /** Store `counts` as given.
     * @param {CatalogCounts} counts
     */
    store: (counts) =>
      inTurn(async () => {
        await target.put(countEntries(counts));
        tally.counts = { ...counts };
      }),
  };
}

/** `storage` with its own methods, plus `overrides`.
 * @template {object} T
 * @template {Record<PropertyKey, unknown>} O
 * @param {T} storage
 * @param {O} overrides
 * @returns {T & O}
 */
function overlay(storage, overrides) {
  return /** @type {T & O} */ (
    new Proxy(storage, {
      get(target, name) {
        if (Object.hasOwn(overrides, name)) return overrides[name];
        const value = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })
  );
}

/** What onWrite hears for a write that may change any key. */
export const ALL_KEYS = "all";
/** onWrite's default: no one watches the writes.
 * @type {OnWriteHook}
 */
const unwatched = () => () => {};

/**
 * The Catalog's storage, keeping the stored counts. `ctx` is the object's
 * state: each counted write holds the request open until it settles
 * (request-hold.mjs), so a caller that goes away can't strand the turn.
 *
 * `onWrite(keys)` hears of every write before it is issued: the keys of a
 * put or delete, or ALL_KEYS for a transaction,
 * `transactionSync` or `deleteAll`. It returns a function this calls once
 * the write settles, whether it succeeded or failed. These overrides are the
 * only write methods the Catalog uses; one added here must report too.
 * @template {CountableStorage} S
 * @param {S} storage
 * @param {{ ctx?: WaitUntilContext; onWrite?: OnWriteHook }} [options]
 * @returns {S & {
 *   counts: () => Promise<CatalogCounts | null>;
 *   rebuildCounts: () => Promise<CatalogCounts>;
 *   verifyCounts: (scanned: CatalogCounts) => Promise<boolean>;
 * }}
 */
export function countedStorage(storage, { ctx, onWrite = unwatched } = {}) {
  /**
   * @template T
   * @param {string[] | typeof ALL_KEYS} keys
   * @param {() => T} issue
   * @returns {T}
   */
  const watched = (keys, issue) => {
    const settle = onWrite(keys);
    /** @type {T} */
    let run;
    try {
      run = issue();
    } catch (error) {
      settle();
      throw error;
    }
    Promise.resolve(run).then(settle, settle);
    return run;
  };
  /** @type {CountCacheState} */
  let cache = { name: "unloaded" };
  /** @type {Promise<void>} */
  let turn = Promise.resolve();
  /** @param {CountCacheEvent} event */
  const step = (event) => {
    const result = countCache(cache, event);
    if (result.rejected) throw new Error(`Count cache: ${result.rejected}`);
    cache = result.state;
  };
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  const inTurn = (work) => {
    const run = turn.then(work);
    turn = run.then(
      () => {},
      () => {},
    );
    holdUntilSettled(ctx, run);
    return run;
  };
  /**
   * @template T
   * @param {(target: CountableStorage) => Promise<T> | T} work
   * @returns {Promise<T>}
   */
  const transact = (work) =>
    typeof storage.transaction === "function"
      ? storage.transaction(work)
      : Promise.resolve(work(storage));
  /** Run `work(writer, target)` as one counted write.
   * @template T
   * @param {(writer: ReturnType<typeof transactionWriter>, target: CountableStorage) => Promise<T> | T} work
   * @returns {Promise<T>}
   */
  const write = (work) =>
    inTurn(async () => {
      step({ type: "begin" });
      /** @type {CountTally} */
      let tally = {};
      try {
        const result = await transact((target) => {
          // A transaction that retries runs this again from a fresh tally.
          tally = {};
          return work(transactionWriter(target, tally), target);
        });
        step({ type: "commit", counts: tally.counts });
        return result;
      } catch (error) {
        step({ type: "fail" });
        throw error;
      }
    });
  /** @returns {Promise<CatalogCounts | null>} */
  const counts = () =>
    inTurn(async () => {
      if (cache.name !== "loaded") step({ type: "read", counts: await readCounts(storage) });
      const loaded = /** @type {{ name: "loaded"; counts: CatalogCounts | null }} */ (cache);
      return loaded.counts && { ...loaded.counts };
    });
  const deleteAllFn = storage.deleteAll;
  const transactionSyncFn = storage.transactionSync;
  const overrides = {
    /**
     * @param {string | Record<string, unknown>} keyOrEntries
     * @param {unknown} [valueOrOptions]
     * @param {unknown} [options]
     */
    put: (keyOrEntries, valueOrOptions, options) => {
      const keys = typeof keyOrEntries === "string" ? [keyOrEntries] : Object.keys(keyOrEntries);
      return watched(keys, () => {
        if (!keys.some(countedPrefix)) return storage.put(keyOrEntries, valueOrOptions, options);
        return write((writer) => writer.put(keyOrEntries, valueOrOptions, options));
      });
    },
    /**
     * @param {string | string[]} keyOrKeys
     * @param {unknown} [options]
     */
    delete: (keyOrKeys, options) => {
      const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      return watched(keys, () => {
        if (!keys.some(countedPrefix)) return storage.delete(keyOrKeys, options);
        return write((writer) => writer.delete(keyOrKeys, options));
      });
    },
    ...(typeof deleteAllFn === "function" && {
      /** @param {unknown} [options] */
      deleteAll: (options) => watched(ALL_KEYS, () => deleteAllFn.call(storage, options)),
    }),
    ...(typeof transactionSyncFn === "function" && {
      /**
       * @template T
       * @param {() => T} run
       * @returns {T}
       */
      transactionSync: (run) =>
        watched(ALL_KEYS, () => /** @type {T} */ (transactionSyncFn.call(storage, run))),
    }),
    /** The stored counts, or null before they are first stored. */
    counts,
    /** Count every key under both prefixes and store the result. */
    rebuildCounts: () =>
      write(async (writer, target) => {
        /** @type {CatalogCounts} */
        const counted = {
          "page/": (await listAll(target, "page/")).size,
          "trash/": (await listAll(target, "trash/")).size,
        };
        await writer.store(counted);
        return counted;
      }),
    /** Store `scanned`, counts read by a full scan, if they differ from the
     * stored ones. Returns true when stored counts existed and disagreed. A
     * count written between the scan and this turn is overwritten by the
     * scan, so callers scan inside the Catalog's serial queue.
     * @param {CatalogCounts} scanned
     */
    verifyCounts: (scanned) =>
      write(async (writer, target) => {
        const stored = await readCounts(target);
        if (sameCounts(stored, scanned)) return false;
        await writer.store(scanned);
        return stored !== null;
      }),
    ...(typeof storage.transaction === "function" && {
      /**
       * @template T
       * @param {(txn: CountableStorage) => Promise<T> | T} run
       * @returns {Promise<T>}
       */
      transaction: (run) =>
        watched(ALL_KEYS, () =>
          write((writer, target) => {
            /** @type {CountableStorage} */
            const joined = overlay(target, {
              put: writer.put,
              delete: writer.delete,
              /**
               * @template U
               * @param {(txn: CountableStorage) => Promise<U> | U} inner
               */
              transaction: (inner) => Promise.resolve(inner(joined)),
            });
            return run(joined);
          }),
        ),
    }),
  };
  return overlay(storage, overrides);
}
