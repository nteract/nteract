import { defineMachine, reject } from "../shared/machine.mjs";
import { SEARCH_BUILDER_VERSION } from "../model/search-sections.mjs";
import { boundedMap } from "./bounded-map.mjs";
import { retryDelay } from "./content-activity.mjs";
import {
  backfillBackoff,
  clearBackfillBackoff,
  markBackfillIneligible,
  pagesToIndex,
  raiseBackfillBackoff,
} from "./user-search-index.mjs";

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
 * reads the index again:
 *
 * - A Page now indexed loses its backoff row.
 * - A Page whose host answered `recipient: false` (this account reads it
 *   through a link or a Project, not a direct grant) or `outcome:
 *   "unavailable"` (the host cannot open it) is recorded ineligible: it is
 *   not pending and no pass asks for it again until a push for it applies.
 * - Any other Page still missing (the host did not answer, or its pass
 *   failed) gets a longer per-Page backoff (`search_backfill`,
 *   user-search-index.mjs) and is not asked again until it expires.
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
 * threw at `now`), `unarmed` (arming the alarm threw: no alarm is known to be
 * armed, so the next search compares again), `changed` (a write touched the
 * account's `page/` or `shared/` keys).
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

/** How long a Page waits after its `attempts`th unanswered ask. */
export const backfillPageDelay = (attempts) =>
  Math.min(
    SEARCH_BACKFILL_BACKOFF.baseMs * 2 ** Math.min(attempts - 1, 30),
    SEARCH_BACKFILL_BACKOFF.maxMs,
  );

const time = (value, label) => {
  if (!Number.isFinite(value)) throw Error(`${label} must be a time in ms`);
};
const count = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw Error(`${label} must be a non-negative integer`);
};
const retryTime = (value) => {
  if (value !== null) time(value, "retryAt");
};

export const searchBackfillMachine = defineMachine({
  name: "search-backfill",
  states: ["unknown", "scheduled", "running", "complete"],
  events: ["noticed", "alarm", "passed", "failed", "unarmed", "changed"],
  initial: { name: "unknown" },
  unreachable: [
    ["unknown", "passed", "only a running pass reports an outcome"],
    ["unknown", "failed", "only a running pass reports an outcome"],
    ["scheduled", "passed", "only a running pass reports an outcome"],
    ["scheduled", "failed", "only a running pass reports an outcome"],
    ["complete", "passed", "only a running pass reports an outcome"],
    ["complete", "failed", "only a running pass reports an outcome"],
    ["unknown", "unarmed", "only entering scheduled arms the alarm"],
    ["running", "unarmed", "only entering scheduled arms the alarm"],
    ["complete", "unarmed", "only entering scheduled arms the alarm"],
  ],
  cases: {
    "unknown/noticed": ["due", "waiting", "nothing"],
    "complete/noticed": ["due", "waiting", "nothing"],
    "scheduled/noticed": ["sooner", "not-sooner"],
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
      unarmed: () => {},
      changed: () => {},
    },
    effects: { arm: (effect) => time(effect.at, "at"), pass: () => {} },
  },
  transition(state, event) {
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
      case "passed":
        // running only (see unreachable).
        if (event.remaining > 0) return schedule(event.now + SEARCH_BACKFILL_PAUSE_MS, 0);
        if (event.retryAt !== null) return schedule(Math.max(event.retryAt, event.now), 0);
        // The pass compared entries that have changed since: the next search
        // compares them again.
        return { state: { name: state.changed ? "unknown" : "complete" }, effects: [] };
      case "failed": {
        // running only (see unreachable).
        const attempt = state.attempt + 1;
        return schedule(event.now + retryDelay(attempt), attempt);
      }
      case "unarmed":
        // scheduled only (see unreachable).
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
 * null), at `now` (ms): `{ pending, due, dueIds, retryAt }`. `pending`
 * counts the eligible Pages pagesToIndex names; `dueIds` are those whose
 * backoff has ended or that have none, in order, and `due` their count;
 * `retryAt` is the earliest backoff end among the rest, or null. A Page
 * recorded ineligible counts nowhere.
 */
export function backfillStatus(storage, candidates, now) {
  const missing = pagesToIndex(storage, candidates, SEARCH_BUILDER_VERSION);
  const backoff = backfillBackoff(storage, missing);
  const todo = missing.filter((pageId) => backoff.get(pageId)?.eligible !== false);
  const dueIds = [];
  let retryAt = null;
  for (const pageId of todo) {
    const until = backoff.get(pageId)?.retryMs ?? 0;
    if (until <= now) dueIds.push(pageId);
    else retryAt = retryAt === null ? until : Math.min(retryAt, until);
  }
  return { pending: todo.length, due: dueIds.length, dueIds, retryAt };
}

/** Whether a host's `/internal/search-sync` answer says this account's
 * index is not its to fill: not a recipient, or a Page it cannot open. */
const declined = (answer) => answer?.recipient === false || answer?.outcome === "unavailable";

/**
 * One backfill pass over `candidates`, the account's listable Pages as
 * backfillStatus takes them: ask the hosts of the first `bounds.batch` due
 * Pages to sync, `bounds.concurrency` at a time, then read the index again.
 * A Page now indexed has its backoff cleared; one still missing whose host
 * declined it (not a recipient, or unavailable) is recorded ineligible; any
 * other still missing has its backoff raised. Returns `{ remaining, retryAt
 * }` from backfillStatus after the pass.
 *
 * `ask(pageId)` asks one host and resolves its answer, `{ outcome,
 * recipient }`; a rejection counts as an unanswered ask.
 */
export async function backfillPass({
  storage,
  candidates,
  ask,
  now = () => Date.now(),
  bounds = searchBackfillBounds,
  map = boundedMap,
}) {
  const due = new Set(backfillStatus(storage, candidates, now()).dueIds.slice(0, bounds.batch));
  const batch = candidates.filter(({ pageId }) => due.has(pageId));
  const answers = await map(batch, bounds.concurrency, ({ pageId }) =>
    ask(pageId).catch(() => null),
  );
  const missing = new Set(pagesToIndex(storage, batch, SEARCH_BUILDER_VERSION));
  const at = now();
  const still = batch.flatMap(({ pageId }, index) =>
    missing.has(pageId) ? [{ pageId, answer: answers[index] }] : [],
  );
  markBackfillIneligible(
    storage,
    still.filter(({ answer }) => declined(answer)).map(({ pageId }) => pageId),
  );
  raiseBackfillBackoff(
    storage,
    still.filter(({ answer }) => !declined(answer)).map(({ pageId }) => pageId),
    (attempts) => at + backfillPageDelay(attempts),
  );
  clearBackfillBackoff(
    storage,
    batch.filter(({ pageId }) => !missing.has(pageId)).map(({ pageId }) => pageId),
  );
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
  #state = searchBackfillMachine.initial;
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
   * Arms the alarm when a pass is wanted sooner than it is armed. */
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

  async #step(event) {
    const result = searchBackfillMachine.step(this.#state, event);
    this.#state = result.state;
    for (const effect of result.effects) {
      if (effect.type === "arm") await this.#arm(effect.at);
      else if (effect.type === "pass") await this.#pass();
    }
  }

  async #arm(at) {
    try {
      await this.arm(at);
    } catch (error) {
      this.onError(error);
      await this.#step({ type: "unarmed" });
    }
  }

  async #pass() {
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
