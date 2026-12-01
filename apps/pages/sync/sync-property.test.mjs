// @ts-check
import assert from "node:assert/strict";
import { createHash, randomInt } from "node:crypto";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { documentIdToBinary } from "@automerge/automerge-repo";
import { MemoryByteStore } from "./doc-store.mjs";
import { browser, host, reconnect } from "./test-helpers.mjs";

// Seeded property test of the browser sync client against one in-process host.
// Each run draws a step list from a seed: edits from a few bytes to just under
// the per-change limit, edits whose persist fails, disconnects, reconnects,
// reloads from the client's store, oversized edits, and settles. The
// invariants hold for any sync backend the viewer can sit on:
//
// - at every settle, the host and each connected client hold the same heads
//   and content, and the host holds every accepted edit from connected clients;
// - an edit larger than the per-change limit is refused, reaches no replica,
//   and the next edit on that client is accepted;
// - an edit whose local persist fails is reported to its caller;
// - a reload after a clean flush yields the document held in memory, and a
//   reload never drops an edit its caller saw accepted;
// - no client call hangs, and no client error escapes from a timer or frame.
//
// DURABILITY keeps every edit well inside the limit. LIMITS sets a small limit
// and adds near-limit and oversized edits. Waits count event-loop turns, never
// wall time. Replay one case with PAGES_SYNC_SEED=<seed>. PAGES_SYNC_RUNS=<n> adds n
// random seeds. A failure prints the seed and the step list.

/**
 * @typedef {{ limit: number; large: [number, number]; oversize: boolean }} Profile
 * `limit` is the client's per-change limit; `large` the payload range of the
 * largest edits; `oversize` adds edits past the limit.
 */
/** @type {Profile} Every edit well inside a generous limit. */
const DURABILITY = { limit: 256 * 1024, large: [2048, 4096], oversize: false };
/** @type {Profile} A small limit, so near-limit and oversized edits stay fast. */
const LIMITS = { limit: 4096, large: [4096 - 420, 4096 - 180], oversize: true };
/** Room for per-record overhead a backend may count against the limit. */
const MARGIN = 256;
/**
 * Bytes by which the test's measure of a change may exceed the change the
 * client makes. The measure runs on a clone, and the change's timestamp can
 * differ by a second.
 */
const SLACK = 32;
/**
 * A sync round's timeout, counted in event-loop turns rather than wall time.
 * A frame crosses the in-process pipe in one turn, so an answered round never
 * comes close.
 */
const TIMEOUT_TURNS = 50;
const turnTimer = {
  /** @param {() => void} fire */
  set(fire) {
    const timer = { cancelled: false };
    let turn = 0;
    const tick = () => {
      if (timer.cancelled) return;
      if (++turn >= TIMEOUT_TURNS) fire();
      else setTimeout(tick, 0);
    };
    setTimeout(tick, 0);
    return timer;
  },
  /** @param {{ cancelled: boolean } | null} timer */
  clear(timer) {
    if (timer) timer.cancelled = true;
  },
};

// ---- Backend construction ---------------------------------------------------
// The only code that names the sync backend. Everything below uses `Client`.

/**
 * The LIMITS property is a todo on this backend. Repo packs local commits
 * into sedimentree fragments, and a fragment of several sub-limit edits can
 * exceed `maxRecordBytes`. A refused edit stays in the Repo document and is
 * resubmitted with every later write, so each later edit is rejected too, and
 * the stored changes that depend on it stop the store from loading. The
 * viewer passes no `maxRecordBytes`, so in a browser the limit is the
 * backend's 16 MiB default.
 */
const LIMITS_TODO =
  "Repo backend: a refused edit stays in memory, later edits fail, and the store no longer loads";

/** @param {Handle} handle */
const treeIdOf = (handle) =>
  Buffer.from(
    /** @type {Uint8Array} */ (documentIdToBinary(/** @type {any} */ (handle.documentId))),
  ).toString("hex");

/**
 * @typedef {{
 *   doc(): any;
 *   change(fn: (doc: any) => void): unknown;
 *   documentId: string;
 *   url: string;
 * }} Handle
 * @typedef {{
 *   bytes: MemoryByteStore;
 *   create(initial: object): Promise<Handle>;
 *   find(url: string): Promise<Handle>;
 *   flush(): Promise<void>;
 *   synchronize(treeId: string): Promise<{ outcome: string }>;
 *   close(): Promise<void>;
 *   connect(): void;
 *   disconnect(): void;
 * }} Client
 */

/**
 * @param {any} syncHost
 * @param {string} name
 * @param {MemoryByteStore} bytes
 * @param {number} limit
 * @returns {Promise<Client>}
 */
async function makeClient(syncHost, name, bytes, limit) {
  /** @type {any} */
  const options = { bytes, connect: false, maxRecordBytes: limit, syncTimer: turnTimer };
  /** @type {any} */
  const client = await browser(syncHost, { principal: `account:${name}`, senderId: name }, options);
  return {
    bytes,
    create: (initial) => client.repo.create(initial),
    find: (url) => client.repo.find(url),
    flush: () => client.repo.flush(),
    synchronize: (treeId) => client.backend.synchronizeTree(treeId),
    close: () => client.repo.shutdown(),
    connect: () => void reconnect(client, syncHost),
    disconnect: () => client.link?.client.close(),
  };
}

// ---- Generator ----------------------------------------------------------------

/** mulberry32: a small, fast 32-bit PRNG. @param {number} seed */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @typedef {{ kind: "edit"; client: number; size: number }
 *   | { kind: "oversize"; client: number; size: number }
 *   | { kind: "fail-persist"; client: number; size: number }
 *   | { kind: "disconnect"; client: number }
 *   | { kind: "reconnect"; client: number }
 *   | { kind: "reload"; client: number }
 *   | { kind: "settle" }} Step
 */

/**
 * @param {number} seed
 * @param {Profile} profile
 * @returns {{ clients: number; steps: Step[] }}
 */
function generate(seed, { limit, large, oversize }) {
  const random = prng(seed);
  const int = (/** @type {number} */ lo, /** @type {number} */ hi) =>
    lo + Math.floor(random() * (hi - lo + 1));
  const clients = int(2, 3);
  const count = int(16, 28);
  // Mostly small payloads, sometimes one from the profile's large range. A
  // change adds about 200 bytes to its payload.
  const size = () => {
    const r = random();
    if (r < 0.45) return int(1, 32);
    if (r < 0.8) return int(33, 1024);
    return int(...large);
  };
  /** @type {Step[]} */
  const steps = [];
  while (steps.length < count) {
    const client = int(0, clients - 1);
    const r = random();
    if (r < 0.4) steps.push({ kind: "edit", client, size: size() });
    else if (r < 0.48 && oversize) {
      steps.push({ kind: "oversize", client, size: int(limit + 64, limit * 2) });
      steps.push({ kind: "edit", client, size: int(1, 64) });
    } else if (r < 0.56) steps.push({ kind: "fail-persist", client, size: int(1, 256) });
    else if (r < 0.65) steps.push({ kind: "disconnect", client });
    else if (r < 0.76) steps.push({ kind: "reconnect", client });
    else if (r < 0.85) steps.push({ kind: "reload", client });
    else steps.push({ kind: "settle" });
  }
  return { clients, steps };
}

// ---- Model and checks ---------------------------------------------------------

class Violation extends Error {}

/** @param {boolean} ok @param {string} message */
function check(ok, message) {
  if (!ok) throw new Violation(message);
}

const digest = (/** @type {Uint8Array} */ bytes) =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 16);

/**
 * Document content as JSON with sorted keys and byte values replaced by their
 * digest. Replicas can enumerate map keys in different orders.
 */
/** @param {any} doc */
function content(doc) {
  return JSON.stringify(doc, (_key, value) => {
    if (value instanceof Uint8Array) return `bytes:${digest(value)}`;
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, value[k]]),
      );
    return value;
  });
}

const headsOf = (/** @type {A.Doc<any>} */ doc) => [...A.getHeads(doc)].sort();
const editKeys = (/** @type {any} */ doc) => Object.keys(doc?.e ?? {}).sort();

/**
 * Size of the change `fn` makes to `doc`, measured on a throwaway clone with
 * the same actor, so its sequence number and op counter match.
 * @param {A.Doc<any>} doc
 * @param {A.ChangeFn<any>} fn
 */
function changeSize(doc, fn) {
  const scratch = A.clone(doc, { actor: A.getActorId(doc) });
  const changed = A.change(scratch, fn);
  const size = A.getLastLocalChange(changed)?.byteLength ?? 0;
  A.free(changed);
  return size;
}

/** Turns any one client call may take before the test calls it hung. */
const SETTLE_TURNS = TIMEOUT_TURNS * 4;

/**
 * `promise`, or a Violation if it has not settled after SETTLE_TURNS turns.
 * @template T
 * @param {Promise<T>} promise
 * @param {string} what
 * @returns {Promise<T>}
 */
async function bounded(promise, what) {
  let done = false;
  const guard = (async () => {
    for (let i = 0; i < SETTLE_TURNS && !done; i++) await new Promise((r) => setTimeout(r, 0));
    if (!done) throw new Violation(`${what} did not settle within ${SETTLE_TURNS} turns`);
  })();
  try {
    return /** @type {T} */ (await Promise.race([promise, guard]));
  } finally {
    done = true;
    guard.catch(() => {});
  }
}

/** Let queued frames and persistence run. */
const turns = async (/** @type {number} */ n) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

/**
 * Run one generated case. Throws a Violation at the first broken invariant.
 * @param {number} seed
 * @param {Profile} profile
 * @param {{ clients: number; steps: Step[] }} plan
 * @param {(line: string) => void} log
 * @param {unknown[]} faults errors the sync client threw outside any call
 */
async function run(seed, { limit }, plan, log, faults) {
  const random = prng(seed ^ 0x9e3779b9);
  const syncHost = await host();
  /** @type {{ name: string; client: Client; handle: Handle; connected: boolean; mustAccept: boolean }[]} */
  const replicas = [];
  /** Edits present in memory where they were made, by key: author and value. */
  const accepted = new Map();
  /** Keys of edits refused as too large. */
  const refused = new Set();
  let nextKey = 0;

  const first = await makeClient(syncHost, "c0", new MemoryByteStore(), limit);
  first.connect();
  const created = await bounded(first.create({ e: {}, last: "" }), "create");
  const treeId = treeIdOf(created);
  const url = created.url;
  syncHost.register(treeId);
  await bounded(first.flush(), "c0 flush");
  await bounded(first.synchronize(treeId), "c0 sync round");
  replicas.push({ name: "c0", client: first, handle: created, connected: true, mustAccept: false });
  for (let i = 1; i < plan.clients; i++) {
    const client = await makeClient(syncHost, `c${i}`, new MemoryByteStore(), limit);
    client.connect();
    replicas.push({
      name: `c${i}`,
      client,
      handle: await bounded(client.find(url), `c${i} find`),
      connected: true,
      mustAccept: false,
    });
  }

  const hostDoc = () => syncHost.document(treeId);

  /** @param {string} label */
  async function converge(label) {
    const live = replicas.filter((r) => r.connected);
    for (let round = 0; round < 40; round++) {
      for (const r of live) {
        const { outcome } = await bounded(r.client.synchronize(treeId), `${r.name} sync round`);
        if (outcome !== "complete") log(`  ${label}: ${r.name} round ${round} ${outcome}`);
      }
      await turns(2);
      const target = headsOf(await hostDoc()).join(",");
      if (live.every((r) => headsOf(r.handle.doc()).join(",") === target)) break;
    }
    const doc = await hostDoc();
    const expected = { heads: headsOf(doc), content: content(doc) };
    for (const r of live) {
      const got = r.handle.doc();
      check(
        headsOf(got).join(",") === expected.heads.join(","),
        `${label}: ${r.name} heads ${headsOf(got)} differ from the host's ${expected.heads}`,
      );
      check(
        content(got) === expected.content,
        `${label}: ${r.name} content differs from the host's`,
      );
    }
    const onHost = new Set(editKeys(doc));
    for (const key of onHost) {
      check(!refused.has(key), `${label}: refused edit ${key} reached the host`);
      check(accepted.has(key), `${label}: the host holds ${key}, which no caller saw accepted`);
      check(
        content(doc.e[key]) === content(accepted.get(key).value),
        `${label}: the host's ${key} differs from the edit that wrote it`,
      );
    }
    for (const [key, { author }] of accepted)
      if (replicas[author].connected)
        check(onHost.has(key), `${label}: accepted edit ${key} from c${author} is not on the host`);
    for (const r of replicas)
      for (const key of refused)
        check(!(key in (r.handle.doc()?.e ?? {})), `${label}: refused edit ${key} is in ${r.name}`);
  }

  /** @param {number} i @param {number} size @param {"edit" | "oversize" | "fail-persist"} kind */
  async function edit(i, size, kind) {
    const r = replicas[i];
    const key = `k${nextKey++}`;
    const value = new Uint8Array(size);
    for (let n = 0; n < size; n++) value[n] = Math.floor(random() * 256);
    const fn = (/** @type {any} */ d) => {
      d.e[key] = value;
      d.last = key;
    };
    let bytes;
    try {
      bytes = changeSize(r.handle.doc(), fn);
    } catch (error) {
      throw new Violation(`${r.name}'s document can't be read for ${key}: ${error}`);
    }
    // A backend may count record overhead (ids, parents) against the limit, and
    // the measure may be off by SLACK, so a change from MARGIN below the limit
    // to SLACK above it may go either way. Beyond that band it must be
    // refused; below it, accepted.
    const over = bytes > limit + SLACK;
    const near = !over && bytes > limit - MARGIN;
    if (kind === "fail-persist") {
      await bounded(r.client.flush(), `${r.name} flush`).catch(() => {});
      r.client.bytes.failNext();
    }
    /** @type {"accepted" | "rejected"} */
    let outcome = "accepted";
    let reason = "";
    try {
      await bounded(Promise.resolve(r.handle.change(fn)), `${r.name} change`);
    } catch (error) {
      outcome = "rejected";
      reason = String(/** @type {any} */ (error)?.message ?? error);
    }
    log(`  ${key} on ${r.name}: ${bytes} bytes, ${outcome}${reason ? ` (${reason})` : ""}`);
    if (over || (near && outcome === "rejected" && kind !== "fail-persist")) {
      check(outcome === "rejected", `${r.name} accepted ${key}, a ${bytes}-byte change`);
      refused.add(key);
      r.mustAccept = true;
      return;
    }
    if (kind === "fail-persist") {
      if (outcome === "accepted") {
        const flushed = await bounded(r.client.flush(), `${r.name} flush`).then(
          () => "flush resolved",
          () => "flush then rejected",
        );
        throw new Violation(
          `${r.name}'s write of ${key} failed to persist but the change was reported accepted (${flushed})`,
        );
      }
      r.client.bytes.failNext(/** @type {any} */ (null));
      // The edit stays in memory and syncs; only its local persist failed.
      accepted.set(key, { author: i, value, persisted: false });
      return;
    }
    check(
      outcome === "accepted",
      `${r.name} rejected ${key} (${reason})${r.mustAccept ? " after refusing an oversized edit" : ""}`,
    );
    r.mustAccept = false;
    accepted.set(key, { author: i, value, persisted: true });
  }

  /** @param {number} i */
  async function reload(i) {
    const r = replicas[i];
    const flushed = await bounded(r.client.flush(), `${r.name} flush`).then(
      () => true,
      () => false,
    );
    const before = r.handle.doc();
    const held = { heads: headsOf(before), content: content(before), keys: editKeys(before) };
    await bounded(r.client.close(), `${r.name} close`).catch(() => {});
    let client;
    let handle;
    try {
      client = await makeClient(syncHost, r.name, r.client.bytes, limit);
      handle = await bounded(client.find(url), `${r.name} find`);
    } catch (error) {
      throw new Violation(`${r.name} could not reopen from its store: ${error}`);
    }
    const doc = handle.doc();
    log(
      `  ${r.name} reloaded: flush ${flushed ? "resolved" : "rejected"}, ${editKeys(doc).length} edits`,
    );
    if (flushed) {
      check(
        headsOf(doc).join(",") === held.heads.join(","),
        `${r.name} reloaded heads ${headsOf(doc)}, held ${held.heads} at a clean flush`,
      );
      check(content(doc) === held.content, `${r.name} reloaded content differs from memory`);
    }
    const keys = new Set(editKeys(doc));
    for (const key of held.keys)
      if (accepted.get(key)?.persisted)
        check(keys.has(key), `${r.name} lost accepted edit ${key} across a reload`);
    for (const key of refused) check(!keys.has(key), `${r.name} reloaded refused edit ${key}`);
    r.client = client;
    r.handle = handle;
    if (r.connected) client.connect();
  }

  const noFaults = () => {
    if (faults.length) throw new Violation(`a sync client threw outside any call: ${faults[0]}`);
  };
  try {
    await steps();
  } finally {
    for (const r of replicas) await bounded(r.client.close(), `${r.name} close`).catch(() => {});
  }

  async function steps() {
    for (const [index, step] of plan.steps.entries()) {
      log(`step ${index}: ${JSON.stringify(step)}`);
      try {
        switch (step.kind) {
          case "edit":
          case "oversize":
          case "fail-persist":
            await edit(step.client, step.size, step.kind);
            break;
          case "disconnect":
            if (!replicas[step.client].connected) break;
            replicas[step.client].client.disconnect();
            replicas[step.client].connected = false;
            await turns(2);
            break;
          case "reconnect":
            if (replicas[step.client].connected) break;
            replicas[step.client].client.connect();
            replicas[step.client].connected = true;
            break;
          case "reload":
            await reload(step.client);
            break;
          case "settle":
            await converge(`settle at step ${index}`);
            break;
        }
        await turns(1);
        noFaults();
      } catch (error) {
        if (error instanceof Violation) error.message = `step ${index}: ${error.message}`;
        throw error;
      }
    }
    for (const r of replicas)
      if (!r.connected) {
        r.client.connect();
        r.connected = true;
      }
    await converge("final settle");
    const final = await hostDoc();
    check(
      editKeys(final).join(",") === [...accepted.keys()].sort().join(","),
      `final: the host holds ${editKeys(final)}, accepted ${[...accepted.keys()].sort()}`,
    );
    for (let i = 0; i < replicas.length; i++) await reload(i);
    noFaults();
  }
}

// ---- Seeds --------------------------------------------------------------------

const DEFAULT_SEEDS = [1, 2, 3, 5, 8, 13, 21, 34];

function seeds() {
  const env = process.env;
  if (env.PAGES_SYNC_SEED) return [Number(env.PAGES_SYNC_SEED)];
  const extra = Array.from({ length: Number(env.PAGES_SYNC_RUNS ?? 0) }, () =>
    randomInt(1, 2 ** 31),
  );
  return [...DEFAULT_SEEDS, ...extra];
}

/**
 * Run every seed. A client error thrown from a timer or frame handler is
 * captured and reported against the seed that caused it, instead of ending
 * the test without one.
 * @param {Profile} profile
 */
async function property(profile) {
  const failures = [];
  /** @type {unknown[]} */
  const faults = [];
  process.setUncaughtExceptionCaptureCallback((error) => faults.push(error));
  try {
    for (const seed of seeds()) {
      faults.length = 0;
      const plan = generate(seed, profile);
      /** @type {string[]} */
      const lines = [];
      try {
        await run(seed, profile, plan, (line) => lines.push(line), faults);
      } catch (error) {
        failures.push(
          [
            `seed ${seed} (${plan.clients} clients): ${/** @type {Error} */ (error).message}`,
            `replay: PAGES_SYNC_SEED=${seed}`,
            ...lines,
          ].join("\n"),
        );
      }
      // Let a failed run's timers drain before the next seed starts.
      await turns(5);
    }
  } finally {
    process.setUncaughtExceptionCaptureCallback(null);
  }
  assert.equal(failures.length, 0, failures.join("\n\n"));
}

test("sync property: edits, disconnects, reloads and persist failures converge without loss", () =>
  property(DURABILITY));

test(
  "sync property: an edit at or past the size limit is refused and the replica keeps working",
  { todo: LIMITS_TODO || undefined },
  () => property(LIMITS),
);
