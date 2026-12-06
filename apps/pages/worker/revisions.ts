import { PAGE_FAMILY } from "./document-modules.ts";

/**
 * Revision handles: the short names agents use for one revision of one
 * document. A handle opens with the letter of its document's type module:
 * `r<n>` names a Page document revision and `c<n>` a comments document
 * revision. Browsers, sync and host-to-host calls keep Automerge
 * heads; only the agent edge sees a handle.
 *
 * Each document's host keeps a counter and a table from handle number to
 * `{ heads, at }`, `at` being the host time it was minted:
 *
 *   host/revision/<doc>/counter    the last number minted
 *   host/revision/<doc>/latest     { n, heads, at } of that number
 *   host/revision/<doc>/h/<n>      { heads, at }, n zero-padded to 16 digits
 *
 * A number is never reissued for other heads, but two numbers may name the
 * same heads. Minting writes all three keys in one multi-key put, and a
 * handle reaches a caller only after a sync barrier, so a crash before the
 * barrier forgets only a number nobody holds. A write's handles go into the
 * put that records its pending journal entry (revisionPlan), so the receipt
 * and its handles exist together.
 *
 * The fence. A write that names handle h, and has no stored receipt, is
 * refused with `resync_required` when h was minted at or before the
 * journal's receipt horizon (fencedHeads). Any write that named h was
 * recorded at or after h's `at`, because journal time never runs behind the
 * latest handle; so when h is newer than the horizon, no receipt of a write
 * against h has been forgotten, and a write against an older h can't be told
 * from a retry. This holds for writes that don't move the document they
 * name, such as a comment on a Page revision.
 *
 * So that a quiet document stays writable, a plan never hands out a handle
 * at or before the horizon: it reuses the latest handle only when it names
 * the same heads and is newer than the horizon, and mints at a time after
 * the horizon even when the clock reads earlier.
 *
 * The table keeps the newest REVISION_LIMIT handles of a document; the
 * latest is never dropped. Callers serialize minting with the resource's
 * mutation queue.
 */
export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type RevisionRecord = { heads: string[]; at: number };
export type LatestRevisionRecord = { n: number; heads: string[]; at: number };
export type RevisionDocState = {
  latest: LatestRevisionRecord | undefined;
  counter: number;
  minted: boolean;
};
export type RevisionStorage = PagesDurableObjectStorage;
export type RevisionPlan = {
  writes: Record<string, unknown>;
  handle(doc: string, heads: readonly string[]): Promise<string>;
  needsBarrier(): boolean;
  settle(): Promise<void>;
};

export const REVISION_LIMIT = 2000;
/**
 * `kind → handle letter` for each document of a Page the agent edge names
 * by handle, from its type module.
 */
export const REVISION_DOCS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    [...PAGE_FAMILY]
      .filter(([, module]) => module.revisionLetter !== null)
      .map(([kind, module]) => [kind, module.revisionLetter as string]),
  ),
);
export const REVISION_PATTERN = new RegExp(
  `^[${Object.values(REVISION_DOCS).join("")}][1-9][0-9]{0,15}$`,
);
const PREFIX = "host/revision/";

const counterKey = (doc: string) => `${PREFIX}${doc}/counter`;

const latestKey = (doc: string) => `${PREFIX}${doc}/latest`;

const recordPrefix = (doc: string) => `${PREFIX}${doc}/h/`;

export const revisionKey = (doc: string, n: number) =>
  `${recordPrefix(doc)}${String(n).padStart(16, "0")}`;
/**
 * Per storage: the latest number of each document known durable in this
 * isolate. A reused handle confirmed here needs no barrier of its own.
 */
const confirmed: WeakMap<RevisionStorage, Map<string, number>> = new WeakMap();

function reject(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw Object.assign(new Error(message), { status, code, ...(details && { details }) });
}

function letterOf(doc: string): string {
  const letter = REVISION_DOCS[doc];
  if (!letter) throw new TypeError(`Unknown revision document ${doc}`);
  return letter;
}

export const formatRevision = (doc: string, n: number): string => `${letterOf(doc)}${n}`;

const sameHeads = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && [...left].sort().join() === [...right].sort().join();

function syncStorage(storage: RevisionStorage): Promise<void> {
  if (typeof storage.sync !== "function") throw new TypeError("Storage does not support sync()");
  return storage.sync();
}

function isRevisionRecord(value: unknown): value is RevisionRecord {
  return Boolean(
    value &&
    typeof value === "object" &&
    "heads" in value &&
    Array.isArray(value.heads) &&
    "at" in value &&
    typeof value.at === "number",
  );
}

function isLatestRevisionRecord(value: unknown): value is LatestRevisionRecord {
  return Boolean(isRevisionRecord(value) && "n" in value && typeof value.n === "number");
}

/**
 * The number a handle names for document `doc`, or a 400
 * `invalid_revision` for anything else, a handle with the other document's
 * letter included.
 */
export function parseRevision(value: unknown, doc: string, name: string = "revision"): number {
  const letter = letterOf(doc);
  const noun = PAGE_FAMILY.get(doc)?.revisionNoun ?? doc;
  if (typeof value !== "string" || !REVISION_PATTERN.test(value) || value[0] !== letter) {
    if (typeof value === "string" && REVISION_PATTERN.test(value) && value[0] !== letter) {
      const wrong = [...PAGE_FAMILY.values()].find((module) => module.revisionLetter === value[0]);
      if (wrong?.revisionField)
        reject(
          400,
          "invalid_revision",
          `${name} must be the ${noun} revision (${letter}…), not ${wrong.revisionField} (${wrong.revisionLetter}…); use a ${letter}… revision from a read or receipt of this ${noun}`,
        );
    }
    reject(
      400,
      "invalid_revision",
      `${name} must be a ${letter}… revision from a read or receipt of this ${noun}`,
    );
  }
  const n = Number(value.slice(1));
  if (!Number.isSafeInteger(n)) reject(400, "invalid_revision", `${name} is out of range`);
  return n;
}

/**
 * The latest minted handle of `doc`: `{ n, heads, at }`, or undefined
 * before the first one.
 */
export async function latestRevision(
  storage: RevisionStorage,
  doc: string,
): Promise<LatestRevisionRecord | undefined> {
  letterOf(doc);
  const value = await storage.get(latestKey(doc));
  return isLatestRevisionRecord(value) ? value : undefined;
}

/**
 * The stored record of handle number `n`: `{ heads, at }`, or undefined
 * when it was never minted or was pruned.
 */
export async function revisionRecord(
  storage: RevisionStorage,
  doc: string,
  n: number,
): Promise<RevisionRecord | undefined> {
  const value = await storage.get(revisionKey(doc, n));
  return isRevisionRecord(value) ? value : undefined;
}

/**
 * Handles minted for one put. `handle(doc, heads)` reuses the latest handle
 * when it names the same heads and was minted after `horizon`, and otherwise
 * takes the next number; `writes` collects the keys to put, alone or beside a
 * journal entry. After that put, `settle()` runs the barrier the handles need
 * and prunes old records. `at` is the host time the handles record, raised
 * past `horizon`; `horizon` is the journal's receipt horizon
 * (operation-journal.ts revisionClock), so no handle a plan returns is one
 * the fence refuses.
 */
export function revisionPlan(
  storage: RevisionStorage,
  at: number,
  horizon: number = 0,
): RevisionPlan {
  if (!Number.isSafeInteger(at) || at < 0) throw new TypeError("Invalid revision time");
  if (!Number.isSafeInteger(horizon)) throw new TypeError("Invalid receipt horizon");
  at = Math.max(at, horizon + 1);

  const docs: Map<string, RevisionDocState> = new Map();

  const writes: Record<string, unknown> = {};
  return {
    writes,

    async handle(doc: string, heads: readonly string[]): Promise<string> {
      if (!Array.isArray(heads) || heads.some((head) => typeof head !== "string"))
        throw new TypeError("Revision heads must be a list of hashes");
      let state = docs.get(doc);
      if (!state) {
        const latest = await latestRevision(storage, doc);
        const counter = (await storage.get(counterKey(doc))) ?? 0;
        if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 0)
          throw Error("Invalid stored revision counter");
        state = { latest, counter, minted: false };
        docs.set(doc, state);
      }
      if (state.latest && state.latest.at > horizon && sameHeads(state.latest.heads, heads))
        return formatRevision(doc, state.latest.n);
      // The counter never moves back: a put that landed without a confirmed
      // barrier may already have spent a number.
      const n = Math.max(state.counter, state.latest?.n ?? 0) + 1;
      const record = { heads: [...heads], at };
      Object.assign(writes, {
        [counterKey(doc)]: n,
        [latestKey(doc)]: { n, ...record },
        [revisionKey(doc, n)]: record,
      });
      state.latest = { n, ...record };
      state.counter = n;
      state.minted = true;
      return formatRevision(doc, n);
    },
    /** Whether a handle from this plan still needs a sync barrier: one was
     * minted, or a reused one isn't known durable in this isolate. */
    needsBarrier() {
      return [...docs].some(([doc, state]) =>
        Boolean(
          state.latest && (state.minted || confirmed.get(storage)?.get(doc) !== state.latest.n),
        ),
      );
    },
    /** After the put and its barrier: note the handles durable and drop
     * records older than the newest REVISION_LIMIT. */
    async settle() {
      let known = confirmed.get(storage);
      if (!known) confirmed.set(storage, (known = new Map()));
      for (const [doc, state] of docs) {
        if (!state.latest) continue;
        known.set(doc, state.latest.n);
        if (state.minted) await prune(storage, doc, state.latest.n - REVISION_LIMIT);
      }
    },
  };
}

/**
 * Delete records numbered at or below `cutoff`. Numbers are contiguous, so
 * one mint retires about one record; a short list also clears any that a
 * failed delete left behind.
 */
async function prune(storage: RevisionStorage, doc: string, cutoff: number): Promise<void> {
  if (cutoff < 1) return;
  const prefix = recordPrefix(doc);
  for (const [key] of await storage.list({ prefix, limit: 8 })) {
    if (Number(key.slice(prefix.length)) > cutoff) break;
    await storage.delete(key);
  }
}

/**
 * The handles naming each `[doc, heads]` of `requests`, in order, minted
 * where the latest handle names other heads or is no newer than `horizon`
 * (revisionPlan). New ones share one put and one barrier.
 */
export async function revisionsFor(
  storage: RevisionStorage,
  requests: Iterable<readonly [string, readonly string[]]>,
  at: number = Date.now(),
  horizon: number = 0,
): Promise<string[]> {
  const plan = revisionPlan(storage, at, horizon);

  const handles: string[] = [];
  for (const [doc, heads] of requests) handles.push(await plan.handle(doc, heads));
  if (Object.keys(plan.writes).length) await storage.put(plan.writes);
  if (plan.needsBarrier()) await syncStorage(storage);
  await plan.settle();
  return handles;
}

/**
 * The handle naming `heads` in `doc` (revisionsFor for one).
 */
export async function revisionFor(
  storage: RevisionStorage,
  doc: string,
  heads: readonly string[],
  at: number = Date.now(),
  horizon: number = 0,
): Promise<string> {
  return (await revisionsFor(storage, [[doc, heads]], at, horizon))[0];
}

/**
 * The heads a handle names, or a 409 `resync_required` when this host
 * never minted it or has pruned it.
 */
export async function headsFor(
  storage: RevisionStorage,
  doc: string,
  handle: unknown,
  name: string = "revision",
): Promise<string[]> {
  const n = parseRevision(handle, doc, name);
  const record = await revisionRecord(storage, doc, n);
  if (!record)
    return reject(
      409,
      "resync_required",
      `${name} ${handle} is unknown or too old; read again and decide from what the document holds now`,
    );
  return [...record.heads];
}

/**
 * The fence for a new write against handle `handle` of `doc`, given the
 * journal's receipt horizon: `resync_required` when the handle is unknown,
 * pruned, or was minted at or before the horizon, since then a receipt of a
 * write against it may be gone and a retry can't be told from a new request.
 * The caller consults it only for a request with no stored receipt. Returns
 * the heads the handle names.
 */
export async function fencedHeads(
  storage: RevisionStorage,
  doc: string,
  handle: unknown,
  horizon: number,
  name: string = "revision",
): Promise<string[]> {
  if (!Number.isSafeInteger(horizon)) throw new TypeError("Invalid receipt horizon");
  const n = parseRevision(handle, doc, name);
  const record = await revisionRecord(storage, doc, n);
  if (!record)
    return reject(
      409,
      "resync_required",
      `${name} ${handle} is unknown or too old; read again and decide from what the document holds now`,
    );
  if (record.at <= horizon)
    return reject(
      409,
      "resync_required",
      `${name} ${handle} is older than the receipts this Page keeps; read again and decide from what the document holds now`,
    );
  return [...record.heads];
}
