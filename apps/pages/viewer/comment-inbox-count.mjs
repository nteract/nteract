// @ts-check
/**
 * The library's Inbox count: list_comment_inbox's `unread.total` for the
 * signed-in account, read with `limit: 1` (the row it lists goes unused).
 *
 * One state per account (`principal`):
 * - unknown: no answer yet, or the last request failed. The Inbox control
 *   shows without a number.
 * - counted: `total` threads are unread.
 * - unavailable: the deployment has no inbox (`comment_inbox_unavailable`).
 *   The control hides, and nothing asks again for this account in this tab.
 *
 * Every state carries `read`, the number of the one count read whose answer
 * it still takes. A refresh starts read `read + 1`. A total another answer
 * reported (`observed`) is newer than any read in flight, whose server
 * snapshot may predate the mark that changed it, so it also moves `read` on
 * and cancels that read: a late answer can't put an older total back.
 *
 * Events:
 * - bind: the account the library shows. Another account starts over at
 *   unknown and drops the read in flight.
 * - refresh: ask again. The library sends it after it paints, when its tab
 *   regains focus or becomes visible, and so on each return from the inbox,
 *   which mounts the library anew. Nothing polls.
 * - counted / failed: read `read` for `principal` answered.
 * - observed: the inbox screen or the mark sender reported the total its own
 *   answer carried, so the number follows a mark without another request.
 * - unavailable: a read or the inbox screen found no inbox.
 *
 * An event for an account other than the bound one changes nothing. A read
 * answered for another account (another window signed in) settles as failed
 * and asks the shell to recheck who is signed in (`onOtherAccount`).
 */
import { Observable, Subject, Subscription, catchError, map, of, switchMap } from "rxjs";
import { Store } from "./store.mjs";

/** list_comment_inbox's answer while the deployment has no inbox. */
const INBOX_UNAVAILABLE = "comment_inbox_unavailable";

/**
 * @typedef {{ name: "unknown", principal: string | null, read: number }
 *   | { name: "counted", principal: string, total: number, read: number }
 *   | { name: "unavailable", principal: string, read: number }} CountState
 * @typedef {{ type: "bind", principal: string | null }
 *   | { type: "refresh" }
 *   | { type: "counted", principal: string, read: number, total: number }
 *   | { type: "failed", principal: string, read: number }
 *   | { type: "observed", principal: string, total: number }
 *   | { type: "unavailable", principal: string }} CountEvent
 * @typedef {{ type: "fetch", principal: string, read: number } | { type: "cancel" }} CountEffect
 * @typedef {(operation: string, args: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<any>} ToolCall
 */

/** @type {CountState} */
export const COUNT_INITIAL = Object.freeze({ name: "unknown", principal: null, read: 0 });

/**
 * The next count state and its effects. Pure: an event that changes nothing
 * returns the same state object.
 *
 * @param {CountState} state
 * @param {CountEvent} event
 * @returns {{ state: CountState, effects: CountEffect[] }}
 */
export function countTransition(state, event) {
  const stay = { state, effects: [] };
  const { read } = state;
  if (event.type === "bind") {
    if (event.principal === state.principal) return stay;
    return {
      state: { name: "unknown", principal: event.principal, read: read + 1 },
      effects: [{ type: "cancel" }],
    };
  }
  if (event.type === "refresh") {
    if (state.principal === null || state.name === "unavailable") return stay;
    return {
      state: { ...state, read: read + 1 },
      effects: [{ type: "fetch", principal: state.principal, read: read + 1 }],
    };
  }
  if (event.principal !== state.principal || state.name === "unavailable") return stay;
  const { principal } = event;
  if (event.type === "unavailable")
    return { state: { name: "unavailable", principal, read }, effects: [{ type: "cancel" }] };
  if (event.type === "observed")
    return {
      state: { name: "counted", principal, total: event.total, read: read + 1 },
      effects: [{ type: "cancel" }],
    };
  // counted and failed answer one read; only the latest counts.
  if (event.read !== read) return stay;
  if (event.type === "failed")
    return state.name === "unknown"
      ? stay
      : { state: { name: "unknown", principal, read }, effects: [] };
  if (state.name === "counted" && state.total === event.total) return stay;
  return { state: { name: "counted", principal, total: event.total, read }, effects: [] };
}

/** The unread total an answer carries, or null when it carries none. */
export function unreadTotal(/** @type {any} */ answer) {
  const total = answer?.unread?.total;
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/** Whether a failed tool call says the deployment has no inbox. */
export const inboxUnavailable = (/** @type {any} */ error) => error?.code === INBOX_UNAVAILABLE;

/** Whether a failed mark_comment_inbox_read says another account signed in
 * since the rows it marks were read (its `expected_principal` is not the
 * signed-in account). */
export const markedForAnother = (/** @type {any} */ error) => error?.code === "inbox_other_account";

/**
 * Runs countTransition for the library. `call` is the viewer's `tool`.
 * The store holds the state; the library reads it with useStore.
 */
export class InboxCount {
  store = new Store(/** @type {CountState} */ (COUNT_INITIAL));
  #call;
  #onOtherAccount;
  /** @type {Subject<{ principal: string, read: number } | null>} */
  #requests = new Subject();
  #subscription = new Subscription();

  /** @param {{ call: ToolCall, onOtherAccount?: () => void }} options */
  constructor({ call, onOtherAccount = () => {} }) {
    this.#call = call;
    this.#onOtherAccount = onOtherAccount;
    this.#subscription.add(
      this.#requests
        .pipe(switchMap((request) => (request ? this.#ask(request) : of(null))))
        .subscribe((event) => {
          if (event) this.#dispatch(event);
        }),
    );
  }

  /** The account the library shows, or null when none is signed in. */
  bind(/** @type {string | null} */ principal) {
    this.#dispatch({ type: "bind", principal });
  }
  /** Ask for the count again, unless the inbox is unavailable. */
  refresh() {
    this.#dispatch({ type: "refresh" });
  }
  /** An unread total another answer carried, for `principal`, by default
   * the bound account. */
  observe(
    /** @type {number | null} */ total,
    /** @type {string | null} */ principal = this.store.snapshot().principal,
  ) {
    if (principal && total !== null) this.#dispatch({ type: "observed", principal, total });
  }
  /** Another request for `principal` found the inbox unavailable. */
  unavailable(/** @type {string | null} */ principal) {
    if (principal) this.#dispatch({ type: "unavailable", principal });
  }
  /** Forget the account: it signed out or another signed in. */
  reset() {
    this.#dispatch({ type: "bind", principal: null });
  }

  /** @param {CountEvent} event */
  #dispatch(event) {
    const { state, effects } = countTransition(this.store.snapshot(), event);
    this.store.update(() => state);
    for (const effect of effects)
      this.#requests.next(
        effect.type === "fetch" ? { principal: effect.principal, read: effect.read } : null,
      );
  }

  /** Count read `read` for `principal`, as the event its answer sends.
   * Unsubscribing aborts it. @returns {Observable<CountEvent>} */
  #ask(/** @type {{ principal: string, read: number }} */ { principal, read }) {
    return new Observable((/** @type {import("rxjs").Subscriber<any>} */ subscriber) => {
      const controller = new AbortController();
      this.#call("list_comment_inbox", { limit: 1 }, { signal: controller.signal }).then(
        (answer) => {
          subscriber.next(answer);
          subscriber.complete();
        },
        (error) => subscriber.error(error),
      );
      return () => controller.abort();
    }).pipe(
      map((answer) => {
        const other =
          typeof answer?.principal === "string" &&
          answer.principal !== "" &&
          answer.principal !== principal;
        if (other) this.#onOtherAccount();
        const total = other ? null : unreadTotal(answer);
        /** @type {CountEvent} */
        const event =
          total === null
            ? { type: "failed", principal, read }
            : { type: "counted", principal, read, total };
        return event;
      }),
      catchError((error) =>
        of(
          /** @type {CountEvent} */ (
            inboxUnavailable(error)
              ? { type: "unavailable", principal }
              : { type: "failed", principal, read }
          ),
        ),
      ),
    );
  }
}
