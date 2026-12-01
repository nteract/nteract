// @ts-check
/**
 * Runs comment-inbox-next-machine.mjs: which thread the Comments panel's
 * "Next waiting thread" control takes the person to.
 *
 * One InboxNext lives as long as its chunk, so the threads it took the
 * person to (`visited`) last for the tab, across Pages; `bind` with another
 * account forgets them, and a new message in one makes it next again. Reads are latest only: each `fetch` effect replaces
 * the read in flight (switchMap), which aborts it, and `cancel` drops it.
 * Nothing reads on a timer: the panel asks when it shows a thread, and the
 * control when it is pressed.
 *
 * A list_comment_inbox answer names the account that answered. One that
 * names another account than the read's (another window signed in) offers
 * nothing: it settles as a failed read, and `onOtherAccount` asks the shell
 * to recheck who is signed in, as InboxCount does.
 */
import { Observable, Subject, Subscription, catchError, map, of, switchMap } from "rxjs";
import { inboxUnavailable } from "./comment-inbox-count.mjs";
import { nextMachine } from "./comment-inbox-next-machine.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {import("./comment-inbox-next-machine.mjs").NextState} NextState
 * @typedef {import("./comment-inbox-next-machine.mjs").NextEvent} NextEvent
 * @typedef {import("./comment-inbox-next-machine.mjs").NextRow} NextRow
 * @typedef {import("./comment-inbox-count.mjs").ToolCall} ToolCall
 * @typedef {(page_id: string, link: { thread: string, title: string }) => void} OpenThread
 */

/** Rows one read asks for: the newest few the For you list holds. */
export const NEXT_PAGE_SIZE = 10;

/**
 * The rows of a list_comment_inbox answer the machine takes. A malformed
 * row is left out.
 *
 * @param {any} answer
 * @returns {NextRow[]}
 */
export function nextRows(answer) {
  const rows = Array.isArray(answer?.threads) ? answer.threads : [];
  return rows
    .filter(
      (/** @type {any} */ row) =>
        typeof row?.page_id === "string" &&
        row.page_id !== "" &&
        typeof row.thread_id === "string" &&
        row.thread_id !== "",
    )
    .map((/** @type {any} */ row) => ({
      page_id: row.page_id,
      thread_id: row.thread_id,
      title: typeof row.title === "string" ? row.title : "",
      message_id: typeof row.last?.message_id === "string" ? row.last.message_id : "",
    }));
}

export class InboxNext {
  store = new Store(/** @type {NextState} */ (nextMachine.initial));
  #call;
  #onOtherAccount;
  /** @type {OpenThread} */
  #open = () => {};
  /** @type {Subject<{ principal: string, read: number } | null>} */
  #requests = new Subject();
  #subscription = new Subscription();

  /** @param {{ call: ToolCall, onOtherAccount?: () => void }} options */
  constructor({ call, onOtherAccount = () => {} }) {
    this.#call = call;
    this.#onOtherAccount = onOtherAccount;
    this.#subscription.add(
      this.#requests
        .pipe(switchMap((request) => (request ? this.#read(request) : of(null))))
        .subscribe((event) => {
          if (event) this.#dispatch(event);
        }),
    );
  }

  /** How a followed row opens: the shell's `open`, which the panel's
   * latest render hands over. */
  opener(/** @type {OpenThread} */ open) {
    this.#open = open;
  }
  /** The account the panel shows, or null when none is signed in. */
  bind(/** @type {string | null} */ principal) {
    this.#dispatch({ type: "bind", principal });
  }
  /** The panel shows thread `thread_id` of Page `page_id` while threads
   * wait: read what comes next. */
  show(/** @type {string} */ page_id, /** @type {string} */ thread_id) {
    this.#dispatch({ type: "show", page_id, thread_id });
  }
  /** No thread shows with something waiting. */
  hide() {
    this.#dispatch({ type: "hide" });
  }
  /** The person pressed the control. */
  press() {
    this.#dispatch({ type: "press" });
  }

  /** @param {NextEvent} event */
  #dispatch(event) {
    const { state, effects } = nextMachine.step(this.store.snapshot(), event);
    this.store.update(() => state);
    for (const effect of effects)
      if (effect.type === "open")
        this.#open(effect.page_id, { thread: effect.thread_id, title: effect.title });
      else
        this.#requests.next(
          effect.type === "fetch" ? { principal: effect.principal, read: effect.read } : null,
        );
  }

  /** Read `read` for `principal`, as the event its answer sends.
   * Unsubscribing aborts it. @returns {Observable<NextEvent>} */
  #read(/** @type {{ principal: string, read: number }} */ { principal, read }) {
    return new Observable((/** @type {import("rxjs").Subscriber<any>} */ subscriber) => {
      const controller = new AbortController();
      this.#call(
        "list_comment_inbox",
        { view: "waiting", limit: NEXT_PAGE_SIZE },
        { signal: controller.signal },
      ).then(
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
        /** @type {NextEvent} */
        const event = other
          ? { type: "failed", read }
          : { type: "answered", read, rows: nextRows(answer) };
        return event;
      }),
      catchError((error) =>
        of(
          /** @type {NextEvent} */ (
            inboxUnavailable(error) ? { type: "unavailable", read } : { type: "failed", read }
          ),
        ),
      ),
    );
  }
}
