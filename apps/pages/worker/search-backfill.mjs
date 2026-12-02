// @ts-check
import { defineMachine, reject } from "../shared/machine.mjs";
import { SEARCH_BUILDER_VERSION } from "../model/search-sections.mjs";
import { boundedMap } from "./bounded-map.mjs";
import { retryDelay } from "./content-activity.mjs";
import {
  backfillBackoff,
  clearBackfillBackoff,
  dropIndexedPages,
  indexFences,
  markBackfillIneligible,
  pagesToIndex,
  raiseBackfillBackoff,
  removePage,
  unlistedPages,
} from "./user-search-index.mjs";

/**
 * @typedef {import("./user-search-index.mjs").SearchStorage} SearchStorage
 * @typedef {{ pageId: string; contentMs: number | null }} BackfillCandidate
 * @typedef {{
 *   outcome?: string;
 *   recipient?: boolean;
 *   state?: string;
 *   [key: string]: unknown;
 * }} BackfillAskAnswer
 * @typedef {{ name: "unknown" }
 *   | { name: "scheduled"; at: number; attempt: number }
 *   | { name: "running"; attempt: number; changed: boolean }
 *   | { name: "complete" }
 * } SearchBackfillState
 * @typedef {{ type: "noticed"; now: number; due: number; retryAt: number | null }
 *   | { type: "alarm"; now: number }
 *   | { type: "passed"; now: number; remaining: number; retryAt: number | null }
 *   | { type: "failed"; now: number }
 *   | { type: "unarmed"; at: number }
 *   | { type: "changed" }
 * } SearchBackfillEvent
 * @typedef {{ type: "arm"; at: number } | { type: "pass" }} SearchBackfillEffect
 * @typedef {{
 *   pass: () => Promise<{ remaining: number; retryAt: number | null }>;
 *   arm: (at: number) => Promise<void> | void;
 *   onError?: (error: unknown) => void;
 *   now?: () => number;
 * }} SearchBackfillOptions
 */

/**
 * The search index backfill of one account's Catalog.
 *
 * A Page reaches an account's index when its host pushes it
 * (search-push.mjs). A Page whose host has not pushed since the index
 * existed, pushed with an older section builder, or pushed before the
 * content time this Catalog's entry holds, is missing. The backfill finds
 * those among the account's listable Pages (its active owned Pages and its
 * `shared/` entries, each with its entry's content time) with pagesToIndex,
 * and asks each one's host to sync (`POST /internal/search-sync`, naming
 * this Catalog's principal as `recipient`), a bounded batch per pass. The
 * host pushes into this Catalog's `search` lane while the pass waits,
 * treating this account's index as holding nothing, and the pass then
 * reads the index again.
 *
 * The backfill also sweeps. Every live index row whose Page the account's
 * entries do not list (an unlisted row, unlistedPages) is asked about the
 * same way, so text cannot outlive its Page or this account's access to it
 * while the gate was off. The host's answer carries the Page's `state`
 * (`active`, `trashed`, `deleted`, or `missing` for no record).
 *
 * After the asks:
 *
 * - A Page whose host answered `deleted` or `missing` loses every row
 *   (dropIndexedPages).
 * - A listed Page now indexed loses its backoff row.
 * - A listed Page whose host answered `recipient: false` (this account
 *   reads it through a link or a Project, not a direct grant) or `outcome:
 *   "unavailable"` (the host cannot open it) is settled: it is not pending
 *   and no pass asks for it again until a push for it applies.
 * - An unlisted row whose host answered `recipient: false` is tombstoned at
 *   the revisions it held when the pass asked (removePage): the row is not
 *   this account's to hold, and a later grant pushes at a higher ACL
 *   revision, which passes the tombstone.
 * - An unlisted row whose host answered `recipient: true` (a Project's
 *   content document, which its owner's index holds and the location scan
 *   does not list) is settled once the host synced it, or answered
 *   `outcome: "unavailable"` (the host cannot open it).
 * - Any other Page (the host did not answer, or its pass failed) gets a
 *   longer per-Page backoff (`search_backfill`, user-search-index.mjs) and
 *   is not asked again until it expires.
 *
 * Only a `search_pages` request notices the backfill, so an account that
 * never searches never asks its Page hosts for anything. A push arriving
 * does not. A write to the Catalog's `page/` or `shared/` keys makes a
 * complete backfill compare again at the next search (`changed`). A write
 * during a pass marks the pass: it may have compared the entries before the
 * write, so with nothing left to ask it ends in `unknown`, not `complete`.
 *
 * States:
 * - unknown: this object has not compared its entries with its index.
 * - scheduled: an alarm is armed for `at` (ms); `attempt` counts the passes
 *   that failed in a row.
 * - running: a pass is running; `attempt` as above. `changed` is true once
 *   the account's entries changed while it ran.
 * - complete: nothing is left to ask, now or after a backoff, until the
 *   account's entries change.
 *
 * Events: `noticed` (a search at `now` found `due` Pages to ask now, and the
 * earliest backoff among the rest ends at `retryAt`, or null), `alarm` (the
 * alarm fired at `now`), `passed` (the pass ended at `now` with `remaining`
 * Pages to ask now and the earliest backoff at `retryAt`), `failed` (the pass
 * threw at `now`), `unarmed` (arming the alarm for `at` threw: while that is
 * still the scheduled time, no alarm is known to be armed, so the next search
 * compares again), `changed` (a write touched the account's `page/` or
 * `shared/` keys).
 *
 * Effects: `arm` the alarm for `at`; `pass`.
 *
 * Where effects run. The pass runs inside the alarm invocation and finishes
 * before the alarm returns, so every Page host call starts from a live
 * invocation, as celld requires (content-activity.mjs). `noticed` only arms
 * the alarm, from the search request that noticed it.
 */

/** How long a pass that left Pages to ask waits before the next. */
export const SEARCH_BACKFILL_PAUSE_MS = 1_000;
/** Each pass asks at most `batch` Page hosts, `concurrency` at a time, and
 * waits at most `timeoutMs` for each. */
export const searchBackfillBounds = { batch: 20, concurrency: 4, timeoutMs: 15_000 };
/** The per-Page backoff: `baseMs` after the first unanswered ask, doubling
 * with each one after, at most `maxMs`. */
export const SEARCH_BACKFILL_BACKOFF = Object.freeze({ baseMs: 60_000, maxMs: 24 * 60 * 60_000 });

/** How long a Page waits after its `attempts`th unanswered ask.
 * @param {number} attempts
 * @returns {number}
 */
export const backfillPageDelay = (attempts) =>
  Math.min(
    SEARCH_BACKFILL_BACKOFF.baseMs * 2 ** Math.min(attempts - 1, 30),
    SEARCH_BACKFILL_BACKOFF.maxMs,
  );

/**
 * @param {unknown} value
 * @param {string} label
 */
const time = (value, label) => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw Error(`${label} must be a time in ms`);
};
/**
 * @param {unknown} value
 * @param {string} label
 */
const count = (value, label) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error(`${label} must be a non-negative integer`);
};
/** @param {unknown} value */
const retryTime = (value) => {
  if (value !== null) time(value, "retryAt");
};

/** @type {import("../shared/machine.mjs").Machine<SearchBackfillState, SearchBackfillEvent, SearchBackfillEffect>} */
export const searchBackfillMachine = defineMachine({
  name: "search-backfill",
  states: ["unknown", "scheduled", "running", "complete"],
  events: ["noticed", "alarm", "passed", "failed", "unarmed", "changed"],
  initial: /** @type {SearchBackfillState} */ ({ name: "unknown" }),
  unreachable: [
    ["unknown", "passed", "only a running pass reports an outcome"],
    ["unknown", "failed", "only a running pass reports an outcome"],
    ["scheduled", "passed", "only a running pass reports an outcome"],
    ["scheduled", "failed", "only a running pass reports an outcome"],
    ["complete", "passed", "only a running pass reports an outcome"],
    ["complete", "failed", "only a running pass reports an outcome"],
  ],
  cases: {
    "unknown/noticed": ["due", "waiting", "nothing"],
    "complete/noticed": ["due", "waiting", "nothing"],
    "scheduled/noticed": ["sooner", "not-sooner"],
    "scheduled/unarmed": ["current", "stale"],
    "running/passed": ["more", "waiting", "done", "changed"],
    "running/changed": ["first", "again"],
  },
  validate: {
    states: {
      unknown: () => {},
      scheduled: (state) => {
        time(state.at, "at");
        count(state.attempt, "attempt");
      },
      running: (state) => {
        count(state.attempt, "attempt");
        if (typeof state.changed !== "boolean") throw Error("changed must be a boolean");
      },
      complete: () => {},
    },
    events: {
      noticed: (event) => {
        time(event.now, "now");
        count(event.due, "due");
        retryTime(event.retryAt);
      },
      alarm: (event) => time(event.now, "now"),
      passed: (event) => {
        time(event.now, "now");
        count(event.remaining, "remaining");
        retryTime(event.retryAt);
      },
      failed: (event) => time(event.now, "now"),
      unarmed: (event) => time(event.at, "at"),
      changed: () => {},
    },
    effects: { arm: (effect) => time(effect.at, "at"), pass: () => {} },
  },
  transition(state, event) {
    /**
     * @param {number} at
     * @param {number} attempt
     * @returns {import("../shared/machine.mjs").TransitionResult<SearchBackfillState, SearchBackfillEffect>}
     */
    const schedule = (at, attempt) => ({
      state: { name: "scheduled", at, attempt },
      effects: [{ type: "arm", at }],
    });
    switch (event.type) {
      case "noticed": {
        if (state.name === "running")
          return reject(state, "a pass is running; its outcome schedules the next");
        // A Page to ask now asks now; otherwise the earliest backoff.
        const at = event.due > 0 ? event.now : event.retryAt;
        if (state.name === "scheduled")
          return at !== null && at < state.at
            ? schedule(at, state.attempt)
            : reject(state, "the alarm is already armed as soon");
        if (at === null)
          return state.name === "complete"
            ? reject(state, "nothing is left to ask")
            : { state: { name: "complete" }, effects: [] };
        return schedule(at, 0);
      }
      case "alarm":
        if (state.name === "running") return reject(state, "a pass is already running");
        if (state.name === "complete") return reject(state, "nothing is left to ask");
        // A freshly loaded object (unknown) compares its entries in the pass.
        return {
          state: {
            name: "running",
            attempt: state.name === "scheduled" ? state.attempt : 0,
            changed: false,
          },
          effects: [{ type: "pass" }],
        };
      case "passed": {
        // running only (see unreachable).
        const running = /** @type {{ name: "running"; attempt: number; changed: boolean }} */ (
          state
        );
        if (event.remaining > 0) return schedule(event.now + SEARCH_BACKFILL_PAUSE_MS, 0);
        if (event.retryAt !== null) return schedule(Math.max(event.retryAt, event.now), 0);
        // The pass compared entries that have changed since: the next search
        // compares them again.
        return { state: { name: running.changed ? "unknown" : "complete" }, effects: [] };
      }
      case "failed": {
        // running only (see unreachable).
        const running = /** @type {{ name: "running"; attempt: number; changed: boolean }} */ (
          state
        );
        const attempt = running.attempt + 1;
        return schedule(event.now + retryDelay(attempt), attempt);
      }
      case "unarmed":
        if (state.name !== "scheduled" || state.at !== event.at)
          return reject(state, "the failed arm no longer owns the scheduled state");
        return { state: { name: "unknown" }, effects: [] };
      case "changed":
        if (state.name === "running")
          return state.changed
            ? reject(state, "the pass is already marked")
            : { state: { ...state, changed: true }, effects: [] };
        // A scheduled pass, and the next search from unknown, compare the
        // entries as they are then.
        if (state.name !== "complete")
          return reject(state, "the next pass or search compares the entries");
        return { state: { name: "unknown" }, effects: [] };
    }
  },
});

/**
 * Where an account's backfill stands for `candidates`, its listable Pages as
 * `[{ pageId, contentMs }]` (contentMs: its entry's content time in ms, or
 * null), at `now` (ms): `{ pending, due, dueIds, retryAt, unlisted }`.
 * `pending` counts the Pages to ask: those pagesToIndex names among the
 * candidates, then the unlisted rows (unlistedPages), less the settled
 * ones; `dueIds` are those whose backoff has ended or that have none, in
 * that order, and `due` their count; `retryAt` is the earliest backoff end
 * among the rest, or null. `unlisted` is the set of unlisted rows' Page
 * ids. A settled Page counts nowhere.
 * @param {SearchStorage} storage
 * @param {BackfillCandidate[]} candidates
 * @param {number} now
 * @returns {{
 *   pending: number;
 *   due: number;
 *   dueIds: string[];
 *   retryAt: number | null;
 *   unlisted: Set<string>;
 * }}
 */
export function backfillStatus(storage, candidates, now) {
  const unlisted = unlistedPages(
    storage,
    candidates.map(({ pageId }) => pageId),
  );
  const missing = [...pagesToIndex(storage, candidates, SEARCH_BUILDER_VERSION), ...unlisted];
  const backoff = backfillBackoff(storage, missing);
  const todo = missing.filter((pageId) => backoff.get(pageId)?.eligible !== false);
  /** @type {string[]} */
  const dueIds = [];
  /** @type {number | null} */
  let retryAt = null;
  for (const pageId of todo) {
    const until = backoff.get(pageId)?.retryMs ?? 0;
    if (until <= now) dueIds.push(pageId);
    else retryAt = retryAt === null ? until : Math.min(retryAt, until);
  }
  return { pending: todo.length, due: dueIds.length, dueIds, retryAt, unlisted: new Set(unlisted) };
}

/** Whether a host's `/internal/search-sync` answer says this account's
 * index is not its to fill: not a recipient, or a Page it cannot open.
 * @param {BackfillAskAnswer | null | undefined} answer
 */
const declined = (answer) => answer?.recipient === false || answer?.outcome === "unavailable";
/** Whether a host's answer says the Page is gone for good.
 * @param {BackfillAskAnswer | null | undefined} answer
 */
const gone = (answer) => answer?.state === "deleted" || answer?.state === "missing";

/**
 * One backfill pass over `candidates`, the account's listable Pages as
 * backfillStatus takes them: ask the hosts of the first `bounds.batch` due
 * Pages, listed and unlisted, to sync, `bounds.concurrency` at a time, then
 * read the index again and settle each as the module header says. Returns
 * `{ remaining, retryAt }` from backfillStatus after the pass.
 *
 * `ask(pageId)` asks one host and resolves its answer, `{ outcome,
 * recipient, state }`; a rejection counts as an unanswered ask.
 * @param {{
 *   storage: SearchStorage;
 *   candidates: BackfillCandidate[];
 *   ask: (pageId: string) => Promise<BackfillAskAnswer | null | undefined>;
 *   isListed?: (pageId: string) => Promise<boolean> | boolean;
 *   now?: () => number;
 *   bounds?: { batch: number; concurrency: number };
 *   map?: typeof boundedMap;
 * }} params
 * @returns {Promise<{ remaining: number; retryAt: number | null }>}
 */
export async function backfillPass({
  storage,
  candidates,
  ask,
  isListed = () => false,
  now = () => Date.now(),
  bounds = searchBackfillBounds,
  map = boundedMap,
}) {
  const status = backfillStatus(storage, candidates, now());
  const batch = status.dueIds.slice(0, bounds.batch);
  const listed = new Map(candidates.map((candidate) => [candidate.pageId, candidate]));
  // An unlisted row is tombstoned at the revisions it held when asked, so a
  // grant's push that lands during the ask, at a higher revision, stays.
  const fences = indexFences(
    storage,
    batch.filter((pageId) => status.unlisted.has(pageId)),
  );
  const answers = await map(batch, bounds.concurrency, (pageId) => ask(pageId).catch(() => null));
  const missing = new Set(
    pagesToIndex(
      storage,
      batch.flatMap((pageId) => {
        const item = listed.get(pageId);
        return item ? [item] : [];
      }),
      SEARCH_BUILDER_VERSION,
    ),
  );
  const at = now();
  /** @type {{ drop: string[]; settle: string[]; tombstone: string[]; raise: string[]; clear: string[] }} */
  const outcome = { drop: [], settle: [], tombstone: [], raise: [], clear: [] };
  for (const [index, pageId] of batch.entries()) {
    const answer = answers[index];
    if (gone(answer)) {
      outcome.drop.push(pageId);
      if (listed.has(pageId)) outcome.settle.push(pageId);
    } else if (!answer) outcome.raise.push(pageId);
    else if (listed.has(pageId)) {
      if (!missing.has(pageId)) outcome.clear.push(pageId);
      else if (declined(answer)) outcome.settle.push(pageId);
      else outcome.raise.push(pageId);
    } else if (answer.recipient === true) {
      // The host pushes to this account. Only a pass that failed is asked
      // again; a host that cannot open the Page pushes when it next can.
      if (answer.outcome === "synced" || answer.outcome === "unavailable") {
        // A Page created, restored, or shared mid-pass may now be listed; only
        // settle genuinely unlisted Pages (e.g. a Project's content document
        // or an unopened-format document). Isolate storage errors per Page.
        let stillListed = false;
        try {
          stillListed = Boolean(await isListed(pageId));
        } catch {
          outcome.raise.push(pageId);
          continue;
        }
        if (stillListed && answer.outcome === "synced") outcome.clear.push(pageId);
        else outcome.settle.push(pageId);
      } else outcome.raise.push(pageId);
    } else outcome.tombstone.push(pageId);
  }
  dropIndexedPages(storage, outcome.drop);
  for (const pageId of outcome.tombstone) {
    const fence = fences.get(pageId);
    if (fence) removePage(storage, { pageId, ...fence, now: at });
  }
  markBackfillIneligible(storage, outcome.settle);
  raiseBackfillBackoff(storage, outcome.raise, (attempts) => at + backfillPageDelay(attempts));
  clearBackfillBackoff(storage, [...outcome.clear, ...outcome.tombstone]);
  const after = backfillStatus(storage, candidates, at);
  return { remaining: after.due, retryAt: after.retryAt };
}

/**
 * Runs the machine for one Catalog.
 *
 * - `pass()` runs one pass (backfillPass) and returns `{ remaining, retryAt
 *   }`.
 * - `arm(at)` sets the object's alarm for `at` (ms).
 * - `now()` is the object's clock, in ms.
 */
export class SearchBackfill {
  /** @type {SearchBackfillState} */
  #state = searchBackfillMachine.initial;
  /** @type {Promise<void>} */
  #arming = Promise.resolve();
  /** @param {SearchBackfillOptions} options */
  constructor({ pass, arm, onError = () => {}, now = () => Date.now() }) {
    this.pass = pass;
    this.arm = arm;
    this.onError = onError;
    this.now = now;
  }

  get state() {
    return this.#state;
  }

  /** From a `search_pages` request: `{ due, retryAt }` from backfillStatus.
   * Arms the alarm when a pass is wanted sooner than it is armed.
   * @param {{ due: number; retryAt: number | null }} status
   */
  async notice({ due, retryAt }) {
    await this.#step({ type: "noticed", now: this.now(), due, retryAt });
  }

  /** From the object's alarm: run a pass when one is wanted, and arm the
   * next. Settles when the pass and the arm have. */
  async alarm() {
    await this.#step({ type: "alarm", now: this.now() });
  }

  /** A write touched the account's `page/` or `shared/` keys: a complete
   * backfill compares again at the next search, and a running pass ends in
   * `unknown`. Starts nothing. */
  changed() {
    this.#state = searchBackfillMachine.step(this.#state, { type: "changed" }).state;
  }

  /** @param {SearchBackfillEvent} event */
  async #step(event) {
    const result = searchBackfillMachine.step(this.#state, event);
    this.#state = result.state;
    for (const effect of result.effects) {
      if (effect.type === "arm") await this.#arm(effect.at);
      else if (effect.type === "pass") await this.#pass();
    }
  }

  /** @param {number} at */
  async #arm(at) {
    // Serialize setAlarm writes so a slower earlier target can never overwrite
    // a newer sooner alarm in DO storage, and skip superseded targets.
    const run = this.#arming.then(async () => {
      if (this.#state.name !== "scheduled" || this.#state.at !== at) return;
      try {
        await this.arm(at);
      } catch (error) {
        this.onError(error);
        await this.#step({ type: "unarmed", at });
      }
    });
    this.#arming = run.catch(() => {});
    await run;
  }

  async #pass() {
    /** @type {SearchBackfillEvent} */
    let outcome;
    try {
      const { remaining, retryAt } = await this.pass();
      outcome = { type: "passed", now: this.now(), remaining, retryAt };
    } catch (error) {
      this.onError(error);
      outcome = { type: "failed", now: this.now() };
    }
    await this.#step(outcome);
  }
}
