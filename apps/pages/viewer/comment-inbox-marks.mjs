// @ts-check
/**
 * Runs comment-inbox-marks-machine.mjs: the tab's read marks for the
 * account's comment inbox, and which message of a thread a mark names.
 *
 * One InboxMarks lives as long as the shell, so a mark asked for just before
 * an in-app navigation is still sent after it. Timers run on `scheduler`
 * (RxJS), so tests drive the batch window and the retry in virtual time.
 * Every timer and request belongs to one Subscription that `cancel` replaces:
 * a reply that lands after a stop or a reset never reaches the machine.
 */
import { Observable, Subscription, asyncScheduler, timer } from "rxjs";
import { isAgentAuthor } from "../model/comment-actor.mjs";
import { byCreated, createdOrder } from "../model/comment-order.mjs";
import { inboxUnavailable, markedForAnother, unreadWaiting } from "./comment-inbox-count.mjs";
import { marksMachine } from "./comment-inbox-marks-machine.mjs";

/**
 * @typedef {import("./comment-inbox-marks-machine.mjs").MarksState} MarksState
 * @typedef {import("./comment-inbox-marks-machine.mjs").MarksEvent} MarksEvent
 * @typedef {import("./comment-inbox-marks-machine.mjs").MarksEffect} MarksEffect
 * @typedef {import("./comment-inbox-marks-machine.mjs").MarkTarget} MarkTarget
 * @typedef {import("./comment-inbox-count.mjs").ToolCall} ToolCall
 * @typedef {{ principal?: string, driver?: string }} Author
 * @typedef {{ id: string, deletedAt?: unknown, author?: Author }} ThreadMessage
 * @typedef {{ id: string, messages: ThreadMessage[] }} Thread
 */

/** How long a Page's batch stays open after its first mark. */
export const MARK_BATCH_MS = 500;
/** How long a mark answered `held: false` waits before its one repeat. */
export const MARK_HOLD_MS = 5_000;

/**
 * Whether a failed mark request stops marks for the session: the session
 * ended (401), the credential can't write (403, but not a mark for another
 * account), or the deployment has no inbox.
 *
 * @param {any} error
 */
export const stopsMarks = (error) =>
  error?.status === 401 ||
  (error?.status === 403 && !markedForAnother(error)) ||
  inboxUnavailable(error);

/**
 * The newest message of `thread` that is not deleted, as the Page host
 * picks it: by the operation that created it in the comments document
 * (model/comment-order.mjs), never by its author's clock. `sourceOf(id)` is
 * the stored message (session.commentMessage); one it can't find sorts
 * first.
 *
 * @param {Thread} thread
 * @param {(messageId: string) => unknown} sourceOf
 * @returns {ThreadMessage | null}
 */
export function newestMessage(thread, sourceOf) {
  /** @type {ThreadMessage | null} */
  let newest = null;
  let order = { counter: 0, actor: "" };
  for (const message of thread.messages) {
    if (message.deletedAt) continue;
    const at = createdOrder(sourceOf(message.id));
    if (!newest || byCreated(at, order) > 0) {
      newest = message;
      order = at;
    }
  }
  return newest;
}

/**
 * The mark for showing `thread` to `principal`'s person: its newest message,
 * or null when there is nothing to mark. A message the person wrote from the
 * browser never makes a row unread for them, so it needs no mark.
 *
 * @param {Thread} thread
 * @param {(messageId: string) => unknown} sourceOf
 * @param {string | null} principal
 * @returns {{ thread_id: string, message_id: string } | null}
 */
export function threadMark(thread, sourceOf, principal) {
  const newest = newestMessage(thread, sourceOf);
  if (!newest) return null;
  if (principal && newest.author?.principal === principal && !isAgentAuthor(newest.author))
    return null;
  return { thread_id: thread.id, message_id: newest.id };
}

export class InboxMarks {
  /** @type {MarksState} */
  #state = marksMachine.initial;
  #call;
  #onUnread;
  #onRecount;
  #onOtherAccount;
  #scheduler;
  #batchMs;
  #holdMs;
  #work = new Subscription();

  /**
   * - call: the viewer's `tool`.
   * - onUnread(waiting): the `waiting` count a mark's answer carried
   *   (unreadWaiting), for the Inbox count, when no other mark request
   *   overlapped it.
   * - onRecount(): mark requests overlapped, so their counts may be out of
   *   order; read the count again. Called once the last one settles.
   * - onOtherAccount(): the server refused a mark because another account
   *   signed in since its rows or Page session were read.
   *
   * @param {{ call: ToolCall, onUnread?: (waiting: number) => void, onRecount?: () => void, onOtherAccount?: () => void }} options
   * @param {{ scheduler?: import("rxjs").SchedulerLike, batchMs?: number, holdMs?: number }} [timing]
   */
  constructor(
    { call, onUnread = () => {}, onRecount = () => {}, onOtherAccount = () => {} },
    { scheduler = asyncScheduler, batchMs = MARK_BATCH_MS, holdMs = MARK_HOLD_MS } = {},
  ) {
    this.#call = call;
    this.#onUnread = onUnread;
    this.#onRecount = onRecount;
    this.#onOtherAccount = onOtherAccount;
    this.#scheduler = scheduler;
    this.#batchMs = batchMs;
    this.#holdMs = holdMs;
  }

  /** The machine state, for tests. */
  snapshot() {
    return this.#state;
  }
  /** Mark `thread_id` of `page_id` read through `message_id`, for the
   * account `principal` whose Page session or inbox rows showed it. Never
   * waits and never throws: the request goes when the batch closes. Without
   * an account or any of the ids, nothing is sent. */
  mark(
    /** @type {Omit<MarkTarget, "principal"> & { principal: string | null }} */ {
      page_id,
      principal,
      thread_id,
      message_id,
    },
  ) {
    const known = (/** @type {unknown} */ value) => typeof value === "string" && value !== "";
    if (![page_id, principal, thread_id, message_id].every(known)) return;
    this.#dispatch({
      type: "mark",
      page_id,
      principal: /** @type {string} */ (principal),
      thread_id,
      message_id,
    });
  }
  /** Send nothing more this session. */
  stop() {
    this.#dispatch({ type: "stop" });
  }
  /** Start over for another account: drop every mark, timer and request. */
  reset() {
    this.#dispatch({ type: "reset" });
  }

  /** @param {MarksEvent} event */
  #dispatch(event) {
    const result = marksMachine.step(this.#state, event);
    if (result.rejected) return;
    this.#state = result.state;
    for (const effect of result.effects) this.#run(effect);
  }

  /** @param {MarksEffect} effect */
  #run(effect) {
    switch (effect.type) {
      case "batch":
        this.#after(this.#batchMs, {
          type: "flush",
          page_id: effect.page_id,
          principal: effect.principal,
        });
        return;
      case "hold":
        this.#after(this.#holdMs, { type: "retry", request: effect.request });
        return;
      case "send":
        this.#send(effect);
        return;
      case "observe":
        this.#onUnread(effect.waiting);
        return;
      case "recount":
        this.#onRecount();
        return;
      case "cancel":
        this.#work.unsubscribe();
        this.#work = new Subscription();
        return;
    }
  }

  /** @param {number} ms @param {MarksEvent} event */
  #after(ms, event) {
    this.#work.add(timer(ms, this.#scheduler).subscribe(() => this.#dispatch(event)));
  }

  /** @param {{ request: number, page_id: string, principal: string, marks: { thread_id: string, message_id: string }[] }} effect */
  #send({ request, page_id, principal, marks }) {
    const args = { page_id, marks, expected_principal: principal };
    const reply = new Observable((/** @type {import("rxjs").Subscriber<any>} */ subscriber) => {
      const controller = new AbortController();
      this.#call("mark_comment_inbox_read", args, { signal: controller.signal }).then(
        (answer) => {
          subscriber.next(answer);
          subscriber.complete();
        },
        (error) => subscriber.error(error),
      );
      return () => controller.abort();
    });
    this.#work.add(
      reply.subscribe({
        next: (answer) =>
          this.#dispatch({
            type: "answered",
            request,
            held: answer?.held === true,
            waiting: unreadWaiting(answer),
          }),
        error: (error) => {
          this.#dispatch({ type: "failed", request, stop: stopsMarks(error) });
          if (markedForAnother(error)) this.#onOtherAccount();
        },
      }),
    );
  }
}
