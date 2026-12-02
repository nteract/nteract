// @ts-check
import { pageState } from "./authz.mjs";
import { boundedMap } from "./bounded-map.mjs";
import {
  COMMENT_INBOX_PUSH_KEY,
  inboxPush,
  inboxRecipients,
  inboxRemoval,
  inboxSnapshot,
} from "./comment-inbox-push.mjs";
import {
  aheadRecord,
  nextPushState,
  planSync,
  pushRecord,
  pushRevisions,
  settledRecord,
  syncPending,
} from "./search-push.mjs";
import { SearchCallRefused, pushWriterMachine } from "./search-push-writer.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("./comment-inbox-push.mjs").InboxThread} InboxThread
 * @typedef {import("./search-push.mjs").PageMetadataLike} PageMetadataLike
 * @typedef {import("./search-push.mjs").PushRecord} PushRecord
 * @typedef {import("./search-push-writer.mjs").PushWriterEvent} PushWriterEvent
 * @typedef {import("./search-push-writer.mjs").PushWriterState} PushWriterState
 * @typedef {import("./search-push-writer.mjs").SearchSendFn} SearchSendFn
 * @typedef {import("./search-push-writer.mjs").SyncOutcome} SyncOutcome
 * @typedef {PushRecord & { reached: string[] }} InboxPushRecord
 * @typedef {{ title: string; threads: InboxThread[]; heads: string[] | null }} InboxBuiltDocument
 * @typedef {{
 *   storage: PagesDurableObjectStorage;
 *   build: () => Promise<InboxBuiltDocument | null> | InboxBuiltDocument | null;
 *   metadata: () => (PageMetadataLike & { pageId: string }) | null | undefined;
 *   heads: () => string[] | null;
 *   send: SearchSendFn;
 *   hold?: (work: Promise<unknown>) => void;
 *   onError?: (error: unknown) => void;
 *   now?: () => number;
 * }} CommentInboxWriterOptions
 */

/**
 * Bringing the comment inboxes of a Page's readers up to date
 * (comment-inbox-push.mjs on this side, user-comment-inbox.mjs on theirs),
 * only while the comment inbox gate is on (comment-inbox-gate.mjs).
 *
 * One pass reads the record (`COMMENT_INBOX_PUSH_KEY`), builds the Page's
 * thread rows from the open comments document, and plans its deliveries
 * (planSync): a push to each recipient (inboxRecipients) whose inbox is
 * behind, a removal to each principal that holds the Page and is no longer
 * a recipient. The record, with `held[p] = 0` for each new push target and
 * each removal target, is stored and synced before the first call leaves,
 * as for search (search-push-writer.mjs). A push carries every row the
 * recipient should hold, so there is no follow-up. An answer other than
 * `applied: true`, or a rejected call, fails that delivery; the acknowledged
 * ones are stored as the outcome, and any failed delivery fails the pass.
 * Deliveries run `commentInboxBounds.concurrency` at a time.
 *
 * The record also keeps `reached`: every principal a push was ever sent
 * to. A removal for Trash or lost access leaves the read marks in that
 * principal's inbox and takes the principal out of `held`, so `held` alone
 * would let a later purge skip an inbox that still has marks.
 * removeDeletedInboxPage sends the purge to everyone in `reached`.
 *
 * A Page with no record and no recipient, such as one nobody has commented
 * on, sends and stores nothing: most Pages never write a record.
 *
 * An active Page whose comments document is not open sends and stores
 * nothing: its recipients depend on the threads, so nothing is known about
 * who should hold it. A Page that is not active has no recipients, so every
 * principal in `held` gets a removal and nothing is built.
 *
 * The machine is search's (pushWriterMachine), with the same states,
 * events and effect. As there, `requested` and `restored` start nothing;
 * only `start` and `tick`, from a live request's `pump()`, do, because
 * celld drops I/O started in a request that has already responded. The
 * comments document's `change` listener only calls `request()`. A comment
 * that arrives over a socket is applied after its frame's handler has
 * pumped, so each resident socket's request also runs `serve()`, which
 * pumps when a request arrives.
 */
export const commentInboxBounds = Object.freeze({ concurrency: 4, timeoutMs: 10_000 });

export const commentInboxWriterMachine = pushWriterMachine("comment-inbox-writer");

const RECORD_LABEL = "comment inbox push";

/** The stored comment inbox push record: search-push.mjs's pushRecord shape
 * plus `reached`, a sorted list of principals (absent reads as none).
 * @param {unknown} value
 * @returns {InboxPushRecord | null}
 */
function inboxRecord(value) {
  const record = pushRecord(value, RECORD_LABEL);
  if (!record) return null;
  const reached = record.reached ?? [];
  if (!Array.isArray(reached) || reached.some((principal) => typeof principal !== "string"))
    throw Error(`The ${RECORD_LABEL} record is malformed`);
  return record.reached
    ? /** @type {InboxPushRecord} */ (record)
    : /** @type {InboxPushRecord} */ ({ ...record, reached });
}

/** `record` holding `reached` (sorted), or `record` itself when it already
 * does.
 * @param {PushRecord | null} record
 * @param {string[]} reached
 * @returns {InboxPushRecord | null}
 */
function withReached(record, reached) {
  if (!record) return null;
  const known = /** @type {string[] | undefined} */ (record.reached);
  const same =
    Array.isArray(known) &&
    known.length === reached.length &&
    known.every((principal, i) => principal === reached[i]);
  return same
    ? /** @type {InboxPushRecord} */ (record)
    : /** @type {InboxPushRecord} */ ({ ...record, reached });
}

/**
 * Runs the machine for one Page host.
 *
 * - `storage` is the host's Durable Object storage, for
 *   `COMMENT_INBOX_PUSH_KEY`.
 * - `build()` returns `{ title, threads, heads }` for the open comments
 *   document, or null when none is open. `title` is the title as listings
 *   store it, `threads` is inboxThreads' output and `heads` the comments
 *   document's heads.
 * - `metadata()` returns the Page's current host metadata.
 * - `heads()` returns the comments document's heads, or null without one.
 * - `send(principal, path, body)` POSTs `body` to that principal's Catalog
 *   and resolves its parsed JSON answer. It rejects with SearchCallRefused
 *   when the Catalog answered with a 4xx, and with any other error when it
 *   did not answer: the call threw, timed out, or got a 5xx.
 * - `hold(work)` keeps the calling request running until `work` settles.
 * - `now()` is this host's clock, in ms.
 */
export class CommentInboxWriter {
  /** @type {PushWriterState} */
  #state = commentInboxWriterMachine.initial;
  /** @type {Promise<void> | undefined} */
  #restored;
  /** Passes started so far; a pass is named by its number. */
  #started = 0;
  /** `sync()` calls waiting for pass `pass` to end.
   * @type {{ pass: number; resolve: (outcome: SyncOutcome) => void }[]}
   */
  #waiters = [];
  /** Resolvers for `serve()` loops waiting for a request.
   * @type {Set<() => void>}
   */
  #sleepers = new Set();
  /** @param {CommentInboxWriterOptions} options */
  constructor({
    storage,
    build,
    metadata,
    heads,
    send,
    hold = () => {},
    onError = () => {},
    now = () => Date.now(),
  }) {
    this.storage = storage;
    this.build = build;
    this.metadata = metadata;
    this.heads = heads;
    this.send = send;
    this.hold = hold;
    this.onError = onError;
    this.now = now;
  }

  get state() {
    return this.#state;
  }

  /** Read the record once, and queue a pass when anything is pending. For
   * an active Page that is syncPending over the open comments document's
   * heads and recipients, or a snapshot other than the record's (a title
   * change); with no comments document open, nothing is pending. For a Page
   * that is not active it is a principal left in `held`. A record that
   * can't be read queues a pass, which fails and logs as every pass over it
   * will. */
  restore() {
    this.#restored ??= (async () => {
      let pending;
      try {
        pending = await this.#pending();
      } catch (error) {
        this.onError(error);
        pending = true;
      }
      if (this.#state.name === "unread") this.#step({ type: "restored", pending });
    })();
    return this.#restored;
  }

  async #pending() {
    const record = inboxRecord(await this.storage.get(COMMENT_INBOX_PUSH_KEY));
    const metadata = this.metadata();
    if (pageState(metadata) !== "active")
      return Boolean(record) && syncPending(record, { heads: null, recipients: [] });
    const built = await this.build();
    if (!built) return false;
    const recipients = inboxRecipients(metadata, built.threads);
    if (!record) return recipients.length > 0;
    return (
      syncPending(record, { heads: this.heads(), recipients }) ||
      record.snapshot !== (await inboxSnapshot(built))
    );
  }

  /** Ask for a pass. Safe from any context: it waits for `pump()`, which a
   * `serve()` loop runs at once when there is one. */
  request() {
    this.#step({ type: "requested" });
    this.#wake();
  }

  /** From a live request that stays open, such as a resident socket's: pump
   * whenever a pass is asked for, until `until` settles or the host stops.
   * Its continuations run in the caller's request, so a pass it starts is
   * held by a request that has not responded.
   * @param {Promise<unknown>} until
   */
  async serve(until) {
    let open = true;
    const close = () => {
      open = false;
      this.#wake();
    };
    until.then(close, close);
    while (open && !this.#stopped) {
      this.pump();
      await new Promise((resolve) => this.#sleepers.add(/** @type {() => void} */ (resolve)));
    }
  }

  #wake() {
    const sleepers = [...this.#sleepers];
    this.#sleepers.clear();
    for (const resolve of sleepers) resolve();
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
   * answers one.
   * @returns {Promise<SyncOutcome>}
   */
  sync() {
    if (this.#stopped) return Promise.resolve("stopped");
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
    const result = commentInboxWriterMachine.step(this.#state, event);
    this.#state = result.state;
    if (this.#stopped) {
      this.#answer(Infinity, "stopped");
      this.#wake();
    }
    for (const effect of result.effects)
      if (effect.type === "sync") this.hold(this.#sync(++this.#started));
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

  /** @param {number} pass */
  async #sync(pass) {
    /** @type {"synced" | "failed" | undefined} */
    let outcome;
    try {
      outcome = await this.#pass();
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

  /** One pass. Returns `synced` or `failed`, or nothing once stopped.
   * @returns {Promise<"synced" | "failed" | undefined>}
   */
  async #pass() {
    const record = inboxRecord(await this.storage.get(COMMENT_INBOX_PUSH_KEY));
    if (this.#stopped) return;
    const metadata = this.metadata();
    // Without a record every principal in `held` would read as removed.
    if (!metadata) throw Error("Comment inbox push has no Page record");
    const active = pageState(metadata) === "active";
    const built = active ? await this.build() : null;
    if (this.#stopped) return;
    if (active && !built) return "synced";
    const recipients = inboxRecipients(metadata, built?.threads ?? []);
    if (!record && !recipients.length) return "synced";
    const state = built ? nextPushState(record, await inboxSnapshot(built), null) : null;
    const plan = planSync(record, {
      recipients,
      revision: state?.revision ?? null,
      built: Boolean(state),
    });
    // aheadRecord builds a record of its own fields, so `reached` is put on
    // whatever it returns: everyone reached before, and this pass's pushes.
    const ahead = withReached(
      aheadRecord(record, {
        state,
        heads: built?.heads ?? null,
        pushes: plan.pushes,
        removals: plan.removals,
      }),
      [
        ...new Set([...(record?.reached ?? []), ...plan.pushes.map((push) => push.principal)]),
      ].sort(),
    );
    if (this.#stopped) return;
    if (ahead !== record) {
      await this.storage.put(COMMENT_INBOX_PUSH_KEY, ahead);
      await this.storage.sync?.();
      if (this.#stopped) return;
    }
    const { aclRevision, lifecycleRevision } = pushRevisions(metadata);
    /**
     * @param {string} principal
     * @param {string} path
     * @param {unknown} body
     */
    const applied = async (principal, path, body) =>
      (await this.send(principal, path, body))?.applied === true;
    const deliveries = [
      ...plan.pushes.map(({ principal, source }) => ({
        principal,
        removal: false,
        run: () =>
          applied(principal, "/internal/comment-inbox-push", {
            source,
            push: inboxPush(
              {
                pageId: metadata.pageId,
                title: /** @type {InboxBuiltDocument} */ (built).title,
                threads: /** @type {InboxBuiltDocument} */ (built).threads,
                aclRevision,
                lifecycleRevision,
                state: /** @type {{ revision: number }} */ (state),
              },
              { principal, source },
            ),
          }),
      })),
      ...plan.removals.map((principal) => ({
        principal,
        removal: true,
        run: () =>
          applied(
            principal,
            "/internal/comment-inbox-remove",
            inboxRemoval({
              pageId: metadata.pageId,
              aclRevision,
              lifecycleRevision,
              revision: /** @type {InboxPushRecord} */ (ahead).revision,
            }),
          ),
      })),
    ];
    /** @type {unknown} */
    let failure;
    const acknowledged = await boundedMap(
      deliveries,
      commentInboxBounds.concurrency,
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
      if (settled !== ahead) await this.storage.put(COMMENT_INBOX_PUSH_KEY, settled);
    }
    return acknowledged.every(Boolean) ? "synced" : "failed";
  }
}

/**
 * The comment inbox step of a permanent deletion (purge or tombstone), run
 * by the Page host's `retireIndex` lifecycle effect whatever the comment
 * inbox gate says: a deployment that turned the inbox off still removes a
 * deleted Page from the inboxes it reached, and a Catalog honors a purged
 * removal with the gate off (comment-inbox-gate.mjs). The writer is stopped
 * by then; the record (`COMMENT_INBOX_PUSH_KEY`) still names every
 * principal whose inbox may hold the Page's rows (`held`) or its read marks
 * (`reached`).
 *
 * Sends `/internal/comment-inbox-remove`, purged, at `metadata`'s revisions
 * (the deleted record's) and the record's push revision, to every principal
 * in `held` or `reached`, `bounds.concurrency` at a time, through `send`
 * (the writer's contract). A principal leaves both only when its Catalog
 * purged the Page or can never take this removal:
 *
 * - A 200 with `applied: true`. An inbox applies a purged removal at any
 *   revisions (applyInboxRemoval), so this is the answer of every Catalog
 *   that read it: the rows and read marks are gone, or there were none.
 * - A 400 (SearchCallRefused), logged: the Catalog read the removal and
 *   refused its form. Repeating the same body cannot change that, and
 *   keeping the principal would hold the Page's deletion open for good.
 *
 * Every other outcome keeps it, a 200 that is not `applied` included: no
 * inbox gives that answer to a purge, so it says nothing about what the
 * Catalog holds. The reduced record is stored; once no principal is left
 * the record is deleted. Throws while any principal is kept, so the
 * lifecycle repeats the step. No record: nothing to do.
 * @param {{
 *   storage: PagesDurableObjectStorage;
 *   metadata: PageMetadataLike & { pageId: string };
 *   send: SearchSendFn;
 *   onError?: (error: unknown) => void;
 *   bounds?: { readonly concurrency: number };
 * }} params
 * @returns {Promise<void>}
 */
export async function removeDeletedInboxPage({
  storage,
  metadata,
  send,
  onError = () => {},
  bounds = commentInboxBounds,
}) {
  const record = inboxRecord(await storage.get(COMMENT_INBOX_PUSH_KEY));
  if (!record) return;
  const principals = [...new Set([...Object.keys(record.held), ...record.reached])];
  const body = inboxRemoval({
    pageId: metadata.pageId,
    ...pushRevisions(metadata),
    revision: record.revision,
    purged: true,
  });
  /** @type {unknown} */
  let unanswered;
  const answered = await boundedMap(principals, bounds.concurrency, async (principal) => {
    try {
      const answer = await send(principal, "/internal/comment-inbox-remove", body);
      if (answer?.applied === true) return true;
      unanswered ??= Error("A comment inbox did not apply a deleted Page's removal");
      return false;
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
    await storage.delete(COMMENT_INBOX_PUSH_KEY);
    return;
  }
  if (left.length < principals.length)
    await storage.put(COMMENT_INBOX_PUSH_KEY, {
      ...record,
      held: Object.fromEntries(
        left
          .filter((principal) => Object.hasOwn(record.held, principal))
          .map((principal) => [principal, record.held[principal]]),
      ),
      reached: record.reached.filter((principal) => left.includes(principal)),
    });
  throw Error(`${left.length} comment inboxes did not answer the Page's removal`, {
    cause: unanswered,
  });
}
