// @ts-check
import { defineMachine, reject } from "../shared/machine.mjs";
import { boundedMap } from "./bounded-map.mjs";
import { retryDelay } from "./content-activity.mjs";
import {
  SEARCH_PUSH_KEY,
  aheadRecord,
  nextPushState,
  planPush,
  planSync,
  pushKeys,
  pushRevisions,
  pushSnapshot,
  rowsForMissing,
  searchPushRecord,
  searchRecipients,
  settledRecord,
  syncPending,
} from "./search-push.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("./search-push.mjs").PageMetadataLike} PageMetadataLike
 * @typedef {import("./search-push.mjs").PushRecord} PushRecord
 * @typedef {import("./search-push.mjs").PushState} PushState
 * @typedef {import("./search-push.mjs").SearchPushInputs} SearchPushInputs
 * @typedef {import("./search-push.mjs").SearchRecipientSource} SearchRecipientSource
 * @typedef {import("./search-push.mjs").SearchSection} SearchSection
 * @typedef {{ name: "unread" }
 *   | { name: "idle" }
 *   | { name: "queued"; attempt: number }
 *   | { name: "syncing"; again: boolean; attempt: number }
 *   | { name: "waiting"; attempt: number; retryAt: number }
 *   | { name: "stopped" }
 * } PushWriterState
 * @typedef {{ type: "restored"; pending: boolean }
 *   | { type: "requested" }
 *   | { type: "start" }
 *   | { type: "tick"; now: number }
 *   | { type: "synced" }
 *   | { type: "failed"; now: number }
 *   | { type: "stop" }
 * } PushWriterEvent
 * @typedef {{ type: "sync" }} PushWriterEffect
 * @typedef {"synced" | "failed" | "stopped"} SyncOutcome
 * @typedef {{
 *   title: string;
 *   sections: readonly SearchSection[];
 *   truncated?: boolean;
 *   contentUpdatedAt?: string | null;
 *   heads: string[] | null;
 * }} SearchBuiltDocument
 * @typedef {{ applied?: boolean; missing?: string[] }} SearchSendAnswer
 * @typedef {(principal: string, path: string, body: unknown) => Promise<SearchSendAnswer | null | undefined>} SearchSendFn
 * @typedef {{
 *   storage: PagesDurableObjectStorage;
 *   build: () => Promise<SearchBuiltDocument | null> | SearchBuiltDocument | null;
 *   metadata: () => (PageMetadataLike & { pageId: string }) | null | undefined;
 *   heads: () => string[] | null;
 *   send: SearchSendFn;
 *   contentTime?: () => string | null | undefined;
 *   hold?: (work: Promise<unknown>) => void;
 *   onError?: (error: unknown) => void;
 *   now?: () => number;
 * }} SearchPushWriterOptions
 */

/**
 * Bringing a Page's readers' search indexes up to date (search-push.mjs on
 * this side, user-search-index.mjs on theirs), only while the search index
 * gate is on (search-gate.mjs).
 *
 * One pass reads the record (`SEARCH_PUSH_KEY`), builds the Page's sections
 * from the loaded document, and plans its deliveries (planSync): a push to
 * each recipient whose index is behind, a removal to each principal that
 * holds the Page and is no longer a recipient. The record, with `held[p] =
 * 0` for each new push target and each removal target, is stored and synced
 * before the first call leaves, so a push that lands without an
 * acknowledgement still gets its removal later, and a removal that lands
 * without one still gets a push if the principal is a recipient again.
 * A recipient named by `sync({ refresh })` (its Catalog's backfill asking)
 * gets a push with the order alone in the pass that call starts or joins,
 * whatever `held` says, and answers with the rows it is missing.
 * Deliveries run `searchPushBounds.concurrency` at a time.
 * A push answered with `missing` is followed by rowsForMissing; a second
 * `missing` answer, an `applied: false` answer, or a rejected call fails
 * that delivery. The acknowledged ones are stored as the outcome, and any
 * failed delivery fails the pass.
 *
 * States:
 * - unread: the record hasn't been read yet.
 * - idle: every index this host knows of is up to date.
 * - queued: a pass waits for a live request to start it. `attempt` counts
 *   the failed passes before it.
 * - syncing: a pass is running; `again` asks for another once it ends.
 * - waiting: the last pass failed (`attempt` in a row); a live request at
 *   or after `retryAt` starts the retry. No timer is armed. A new request
 *   queues a pass at once.
 * - stopped: the host is going away: the Page is being deleted, or this
 *   object is retiring. Terminal, so a late outcome changes nothing.
 *
 * Events: `restored` (`pending`: syncPending's answer), `requested`,
 * `start` (a live request), `tick` (a live request's pump while waiting, at
 * `now`), `synced`, `failed` (at `now`), `stop`.
 *
 * Effects: `sync`, one pass.
 *
 * Where effects run. As for content activity (content-activity.mjs), celld
 * drops I/O started in a request that has already responded. `requested`
 * and `restored` start nothing; only `start` and `tick`, from a live
 * request's `pump()`, do.
 */
export const searchPushBounds = Object.freeze({ concurrency: 4, timeoutMs: 10_000 });

/**
 * @param {unknown} value
 * @param {string} label
 * @param {number} [min]
 */
const count = (value, label, min = 0) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw Error(`${label} must be a count`);
};
/**
 * @param {unknown} value
 * @param {string} label
 */
const ms = (value, label) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error(`${label} must be a time in ms`);
};
/** @param {Record<string, unknown>} state */
const attempts = (state) => count(state.attempt, "attempt");
/** @param {Record<string, unknown>} event */
const at = (event) => ms(event.now, "now");

/** The machine the module comment describes, named `name`. The search push
 * writer and the comment inbox writer (comment-inbox-writer.mjs) each run
 * one, so a change to its states or transitions changes both.
 * @param {string} name
 * @returns {import("../shared/machine.mjs").Machine<PushWriterState, PushWriterEvent, PushWriterEffect>}
 */
export const pushWriterMachine = (name) =>
  defineMachine({
    name,
    states: ["unread", "idle", "queued", "syncing", "waiting", "stopped"],
    events: ["restored", "requested", "start", "tick", "synced", "failed", "stop"],
    initial: /** @type {PushWriterState} */ ({ name: "unread" }),
    unreachable: [
      ["unread", "synced", "only a running pass reports an outcome"],
      ["unread", "failed", "only a running pass reports an outcome"],
      ["idle", "synced", "only a running pass reports an outcome"],
      ["idle", "failed", "only a running pass reports an outcome"],
      ["queued", "synced", "only a running pass reports an outcome"],
      ["queued", "failed", "only a running pass reports an outcome"],
      ["waiting", "synced", "only a running pass reports an outcome"],
      ["waiting", "failed", "only a running pass reports an outcome"],
    ],
    cases: {
      "unread/restored": ["pending", "settled"],
      "syncing/requested": ["first", "again"],
      "waiting/tick": ["early", "due"],
      "syncing/synced": ["done", "again"],
      "syncing/failed": ["done", "again"],
    },
    validate: {
      states: {
        unread: () => {},
        idle: () => {},
        queued: attempts,
        syncing: (state) => {
          attempts(state);
          if (typeof state.again !== "boolean") throw Error("again must be a boolean");
        },
        waiting: (state) => {
          count(state.attempt, "attempt", 1);
          ms(state.retryAt, "retryAt");
        },
        stopped: () => {},
      },
      events: {
        restored: (event) => {
          if (typeof event.pending !== "boolean") throw Error("pending must be a boolean");
        },
        requested: () => {},
        start: () => {},
        tick: at,
        synced: () => {},
        failed: at,
        stop: () => {},
      },
      effects: { sync: () => {} },
    },
    transition(state, event) {
      if (state.name === "stopped") return reject(state, "the Page host stopped");
      /**
       * @param {number} attempt
       * @returns {import("../shared/machine.mjs").TransitionResult<PushWriterState, PushWriterEffect>}
       */
      const queue = (attempt) => ({ state: { name: "queued", attempt }, effects: [] });
      /**
       * @param {number} attempt
       * @returns {import("../shared/machine.mjs").TransitionResult<PushWriterState, PushWriterEffect>}
       */
      const run = (attempt) => ({
        state: { name: "syncing", again: false, attempt },
        effects: [{ type: "sync" }],
      });
      switch (event.type) {
        case "restored":
          if (state.name !== "unread") return reject(state, "the writer is past its restore");
          return event.pending ? queue(0) : { state: { name: "idle" }, effects: [] };
        case "requested":
          // Before the read nothing is known: the pass reads the record itself.
          if (state.name === "unread" || state.name === "idle") return queue(0);
          if (state.name === "waiting") return queue(state.attempt);
          if (state.name === "syncing")
            return state.again
              ? reject(state, "another pass is already asked for")
              : { state: { ...state, again: true }, effects: [] };
          return reject(state, "a pass is already queued");
        case "start":
          if (state.name === "queued") return run(state.attempt);
          if (state.name === "syncing") return reject(state, "a pass is running");
          return reject(state, "no pass is queued");
        case "tick":
          if (state.name !== "waiting") return reject(state, "no retry waits");
          if (event.now < state.retryAt) return reject(state, "the retry is not due yet");
          return run(state.attempt);
        case "synced": {
          // syncing only (see unreachable).
          const syncing = /** @type {{ name: "syncing"; again: boolean; attempt: number }} */ (
            state
          );
          if (syncing.again) return queue(0);
          return { state: { name: "idle" }, effects: [] };
        }
        case "failed": {
          // syncing only (see unreachable). A request during the failed pass
          // queues at once, as one during `waiting` does.
          const syncing = /** @type {{ name: "syncing"; again: boolean; attempt: number }} */ (
            state
          );
          const attempt = syncing.attempt + 1;
          if (syncing.again) return queue(attempt);
          return {
            state: { name: "waiting", attempt, retryAt: event.now + retryDelay(attempt) },
            effects: [],
          };
        }
        case "stop":
          return { state: { name: "stopped" }, effects: [] };
      }
    },
  });

export const searchPushWriterMachine = pushWriterMachine("search-push-writer");

/**
 * Runs the machine for one Page host.
 *
 * - `storage` is the host's Durable Object storage, for `SEARCH_PUSH_KEY`.
 * - `build()` returns `{ title, sections, truncated, contentUpdatedAt,
 *   heads }` for the loaded document, or null when there is nothing to push
 *   (no document, a Page that isn't active). `title` is the title as
 *   listings store it.
 * - `metadata()` returns the Page's current host metadata.
 * - `heads()` returns the open document's heads, or null without one.
 * - `send(principal, path, body)` POSTs `body` to that principal's Catalog
 *   and resolves its parsed JSON answer. It rejects with SearchCallRefused
 *   when the Catalog answered with a 4xx, and with any other error when it
 *   did not answer: the call threw, timed out, or got a 5xx.
 * - `contentTime()` returns the host's content time (ISO, or null), the
 *   one `build()` would report, for the restore's comparison.
 * - `hold(work)` keeps the calling request running until `work` settles.
 * - `now()` is this host's clock, in ms.
 */
export class SearchPushWriter {
  /** @type {PushWriterState} */
  #state = searchPushWriterMachine.initial;
  /** @type {Promise<void> | undefined} */
  #restored;
  /** What this host last pushed in this object's life, `{ revision, keys }`,
   * or null. A recipient that acknowledged that revision holds those keys,
   * so its next push carries only the rest. It lives beside the machine,
   * not in it: it is set partway through a pass, after the plan, and the
   * transition never branches on it. Another object, or one that restarted,
   * knows nothing and sends the order alone.
   * @type {{ revision: number; keys: Set<string> } | null}
   */
  #sent = null;
  /** Passes started so far; a pass is named by its number. */
  #started = 0;
  /** `sync()` calls waiting for pass `pass` to end.
   * @type {{ pass: number; resolve: (outcome: SyncOutcome) => void }[]}
   */
  #waiters = [];
  /** Principals whose Catalog asked for the Page (`sync({ refresh })`), for
   * the next pass to start. In memory, beside the machine: the transition
   * never branches on it, and one lost with this object is asked for again
   * by that Catalog's backfill.
   * @type {Set<string>}
   */
  #refresh = new Set();
  /** @param {SearchPushWriterOptions} options */
  constructor({
    storage,
    build,
    metadata,
    heads,
    send,
    contentTime = () => undefined,
    hold = () => {},
    onError = () => {},
    now = () => Date.now(),
  }) {
    this.storage = storage;
    this.build = build;
    this.metadata = metadata;
    this.heads = heads;
    this.send = send;
    this.contentTime = contentTime;
    this.hold = hold;
    this.onError = onError;
    this.now = now;
  }

  get state() {
    return this.#state;
  }

  /** Read the record once, and queue a pass when anything is pending
   * (syncPending). A record that can't be read queues one, which fails and
   * logs as every pass over it will. */
  restore() {
    this.#restored ??= (async () => {
      let pending;
      try {
        const record = searchPushRecord(await this.storage.get(SEARCH_PUSH_KEY));
        pending = syncPending(record, {
          heads: this.heads(),
          recipients: searchRecipients(this.metadata()),
          contentUpdatedAt: this.contentTime(),
        });
      } catch (error) {
        this.onError(error);
        pending = true;
      }
      if (this.#state.name === "unread") this.#step({ type: "restored", pending });
    })();
    return this.#restored;
  }

  /** Ask for a pass. Safe from any context: it waits for `pump()`. */
  request() {
    this.#step({ type: "requested" });
  }

  /** From a live request: start a queued pass, or a retry that is due.
   * Cheap when nothing waits. */
  pump() {
    if (this.#state.name === "queued") this.#step({ type: "start" });
    else if (this.#state.name === "waiting") this.#step({ type: "tick", now: this.now() });
  }

  /** From a live request: ask for a pass and start it. Resolves with the
   * outcome of the next pass to start, `synced`, `failed` or `stopped`. A
   * pass already running may have built before this call, so it never
   * answers one. `refresh`, a principal, is pushed in that pass while it is
   * a recipient, as if its index held nothing (planSync).
   * @param {{ refresh?: string }} [options]
   * @returns {Promise<SyncOutcome>}
   */
  sync({ refresh } = {}) {
    if (this.#stopped) return Promise.resolve("stopped");
    if (typeof refresh === "string") this.#refresh.add(refresh);
    const pass = this.#started + 1;
    /** @type {Promise<SyncOutcome>} */
    const outcome = new Promise((resolve) => this.#waiters.push({ pass, resolve }));
    this.request();
    this.pump();
    return outcome;
  }

  /** Terminal. A pass already running stores nothing more and its outcome
   * changes nothing. */
  stop() {
    this.#step({ type: "stop" });
  }

  get #stopped() {
    return this.#state.name === "stopped";
  }

  /** @param {PushWriterEvent} event */
  #step(event) {
    const result = searchPushWriterMachine.step(this.#state, event);
    this.#state = result.state;
    if (this.#stopped) this.#answer(Infinity, "stopped");
    for (const effect of result.effects)
      if (effect.type === "sync") {
        const refresh = this.#refresh;
        this.#refresh = new Set();
        this.hold(this.#sync(++this.#started, refresh));
      }
  }

  /** Resolve the `sync()` calls waiting for pass `pass` or an earlier one.
   * @param {number} pass
   * @param {SyncOutcome} outcome
   */
  #answer(pass, outcome) {
    const waiting = this.#waiters;
    this.#waiters = waiting.filter((waiter) => waiter.pass > pass);
    for (const waiter of waiting) if (waiter.pass <= pass) waiter.resolve(outcome);
  }

  /**
   * @param {number} pass
   * @param {Set<string>} refresh
   */
  async #sync(pass, refresh) {
    /** @type {"synced" | "failed" | undefined} */
    let outcome;
    try {
      outcome = await this.#pass(refresh);
    } catch (error) {
      if (this.#stopped) return;
      this.onError(error);
      outcome = "failed";
    }
    if (this.#stopped || !outcome) return;
    this.#step(outcome === "synced" ? { type: "synced" } : { type: "failed", now: this.now() });
    this.#answer(pass, outcome);
    // A request that arrived during the pass runs in this same request.
    this.pump();
  }

  /** One pass, pushing to the recipients in `refresh` whatever `held`
   * says. Returns `synced` or `failed`, or nothing once stopped.
   * @param {Set<string>} refresh
   * @returns {Promise<"synced" | "failed" | undefined>}
   */
  async #pass(refresh) {
    const record = searchPushRecord(await this.storage.get(SEARCH_PUSH_KEY));
    const built = await this.build();
    if (this.#stopped) return;
    const metadata = this.metadata();
    // Without a record every principal in `held` would read as revoked.
    if (!metadata) throw Error("Search push has no Page record");
    const state = built
      ? nextPushState(record, await pushSnapshot(built), built.contentUpdatedAt ?? null)
      : null;
    const plan = planSync(record, {
      recipients: searchRecipients(metadata),
      revision: state?.revision ?? null,
      built: Boolean(state),
      refresh,
    });
    const ahead = aheadRecord(record, {
      state,
      heads: built?.heads ?? null,
      pushes: plan.pushes,
      removals: plan.removals,
    });
    if (this.#stopped) return;
    if (ahead !== record) {
      await this.storage.put(SEARCH_PUSH_KEY, ahead);
      await this.storage.sync?.();
      if (this.#stopped) return;
    }
    const revisions = pushRevisions(metadata);
    /** @type {SearchPushInputs | null} */
    const inputs =
      state && built
        ? {
            pageId: metadata.pageId,
            title: built.title,
            sections: built.sections,
            truncated: built.truncated,
            contentUpdatedAt: built.contentUpdatedAt ?? null,
            ...revisions,
            state,
          }
        : null;
    const sent = this.#sent;
    if (plan.pushes.length && state && built)
      this.#sent = { revision: state.revision, keys: new Set(pushKeys(built.sections)) };
    const deliveries = [
      ...plan.pushes.map(({ principal, source }) => ({
        principal,
        removal: false,
        run: () =>
          this.#push(principal, source, {
            .../** @type {SearchPushInputs} */ (inputs),
            known:
              sent && !refresh.has(principal) && ahead?.held[principal] === sent.revision
                ? sent.keys
                : null,
          }),
      })),
      ...plan.removals.map((principal) => ({
        principal,
        removal: true,
        run: async () =>
          (
            await this.send(principal, "/internal/search-remove", {
              page_id: metadata.pageId,
              acl_revision: revisions.aclRevision,
              lifecycle_revision: revisions.lifecycleRevision,
            })
          )?.applied === true,
      })),
    ];
    /** @type {unknown} */
    let failure;
    const acknowledged = await boundedMap(
      deliveries,
      searchPushBounds.concurrency,
      async (delivery) => {
        try {
          return await delivery.run();
        } catch (error) {
          failure ??= error;
          return false;
        }
      },
    );
    if (this.#stopped) return;
    if (failure) this.onError(failure);
    if (ahead) {
      const settled = settledRecord(ahead, {
        pushed: deliveries.filter((d, i) => acknowledged[i] && !d.removal).map((d) => d.principal),
        removed: deliveries.filter((d, i) => acknowledged[i] && d.removal).map((d) => d.principal),
      });
      if (settled !== ahead) await this.storage.put(SEARCH_PUSH_KEY, settled);
    }
    return acknowledged.every(Boolean) ? "synced" : "failed";
  }

  /** One push, and its follow-up when the recipient names missing rows.
   * `known` is the keys the recipient holds, or null when this host doesn't
   * know. True when the recipient's index acknowledged it complete.
   * @param {string} principal
   * @param {SearchRecipientSource} source
   * @param {SearchPushInputs & { known: ReadonlySet<string> | null }} params
   * @returns {Promise<boolean>}
   */
  async #push(principal, source, { known, ...inputs }) {
    const first = await this.send(principal, "/internal/search-push", {
      source,
      push: planPush({ ...inputs, known }),
    });
    if (first?.applied !== true) return false;
    if (!first.missing?.length) return true;
    const second = await this.send(principal, "/internal/search-push", {
      source,
      push: rowsForMissing(inputs, first.missing),
    });
    return second?.applied === true && !second.missing?.length;
  }
}

/** A Catalog's 4xx answer to a host call. `send` rejects with it: the
 * Catalog was reached and has decided, unlike a call that threw, timed out
 * or got a 5xx. */
export class SearchCallRefused extends Error {
  /** @param {number} status */
  constructor(status) {
    super(`Search call refused with ${status}`);
    this.name = "SearchCallRefused";
    this.status = status;
  }
}

/**
 * The search step of a permanent deletion (purge or tombstone), run by the
 * Page host's `retireIndex` lifecycle effect while the search gate is on.
 * The writer is stopped by then; the record (`SEARCH_PUSH_KEY`) still names
 * every principal whose index may hold the Page.
 *
 * Sends `/internal/search-remove` at `metadata`'s revisions (the deleted
 * record's) to every principal in `held`, `bounds.concurrency` at a time,
 * through `send` (the writer's contract). A principal leaves `held` only
 * when its Catalog removed the Page or can never take this removal:
 *
 * - A 200 with `applied: true`: the rows are gone and a tombstone holds the
 *   deleted record's revisions.
 * - A 200 with `applied: false`, logged through `onError`. removePage
 *   refuses only a removal below the revisions it stores, and the deleted
 *   record holds the highest ACL and lifecycle revisions this Page ever
 *   had, so no push or removal from this host is above them. A refusal
 *   means a fence this host never sent; repeating the removal cannot pass
 *   it either.
 * - A 400 (SearchCallRefused), logged: the Catalog read the removal and
 *   refused its form. Repeating the same body cannot change that.
 *
 * Every other outcome keeps the principal: any other 4xx (a 404 from a
 * Catalog whose gate is still off, a 403, a 429), a 5xx, a throw or a
 * timeout. The reduced record is stored; once `held` is empty the record is
 * deleted. Throws while any principal is kept, so the lifecycle repeats the
 * step, as it repeats a failed tag delete. No record: nothing to do.
 * @param {{
 *   storage: PagesDurableObjectStorage;
 *   metadata: PageMetadataLike & { pageId: string };
 *   send: SearchSendFn;
 *   onError?: (error: unknown) => void;
 *   bounds?: { readonly concurrency: number };
 * }} params
 * @returns {Promise<void>}
 */
export async function removeDeletedPage({
  storage,
  metadata,
  send,
  onError = () => {},
  bounds = searchPushBounds,
}) {
  const record = searchPushRecord(await storage.get(SEARCH_PUSH_KEY));
  if (!record) return;
  const principals = Object.keys(record.held);
  const { aclRevision, lifecycleRevision } = pushRevisions(metadata);
  const body = {
    page_id: metadata.pageId,
    acl_revision: aclRevision,
    lifecycle_revision: lifecycleRevision,
  };
  /** @type {unknown} */
  let unanswered;
  const answered = await boundedMap(principals, bounds.concurrency, async (principal) => {
    try {
      const answer = await send(principal, "/internal/search-remove", body);
      if (answer?.applied !== true)
        onError(Error("A search index refused a deleted Page's removal at its final revisions"));
      return true;
    } catch (error) {
      if (error instanceof SearchCallRefused && error.status === 400) {
        onError(error);
        return true;
      }
      unanswered ??= error;
      return false;
    }
  });
  const left = principals.filter((_, index) => !answered[index]);
  if (!left.length) {
    await storage.delete(SEARCH_PUSH_KEY);
    return;
  }
  if (left.length < principals.length)
    await storage.put(SEARCH_PUSH_KEY, {
      ...record,
      held: Object.fromEntries(left.map((principal) => [principal, record.held[principal]])),
    });
  throw Error(`${left.length} search indexes did not answer the Page's removal`, {
    cause: unanswered,
  });
}
