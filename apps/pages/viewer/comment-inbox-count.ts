/**
 * The library's Inbox count: list_comment_inbox's `unread.waiting` for the
 * signed-in account, read with `limit: 1` (the row it lists goes unused).
 * `waiting` counts the unread threads the account takes part in, the rows
 * the inbox screen's default view (For you) lists. Every number this count
 * takes, read or observed, is an answer's `waiting` (unreadWaiting).
 *
 * One state per account (`principal`):
 * - unknown: no answer yet, or the last request failed. The Inbox control
 *   shows without a number.
 * - counted: `waiting` threads wait on the account's person.
 * - unavailable: the deployment has no inbox (`comment_inbox_unavailable`).
 *   The control hides, and nothing asks again for this account in this tab.
 *
 * Every state carries `read`, the number of the one count read whose answer
 * it still takes. A refresh starts read `read + 1`. A count another answer
 * reported (`observed`) is newer than any read in flight, whose server
 * snapshot may predate the mark that changed it, so it also moves `read` on
 * and cancels that read: a late answer can't put an older count back.
 *
 * Events:
 * - bind: the account the library shows. Another account starts over at
 *   unknown and drops the read in flight.
 * - refresh: ask again. The library sends it after it paints, when its tab
 *   regains focus or becomes visible, and so on each return from the inbox,
 *   which mounts the library anew. Nothing polls.
 * - counted / failed: read `read` for `principal` answered.
 * - observed: the inbox screen or the mark sender reported the `waiting`
 *   count its own answer carried, so the number follows a mark without
 *   another request.
 * - unavailable: a read or the inbox screen found no inbox.
 *
 * An event for an account other than the bound one changes nothing. A read
 * answered for another account (another window signed in) settles as failed
 * and asks the shell to recheck who is signed in (`onOtherAccount`).
 */
import { Observable, Subject, Subscription, catchError, map, of, switchMap } from "rxjs";
import { Store } from "./store.ts";

/** list_comment_inbox's answer while the deployment has no inbox. */
const INBOX_UNAVAILABLE = "comment_inbox_unavailable";

export type CountState =
  | { name: "unknown"; principal: string | null; read: number }
  | { name: "counted"; principal: string; waiting: number; read: number }
  | { name: "unavailable"; principal: string; read: number };
export type CountEvent =
  | { type: "bind"; principal: string | null }
  | { type: "refresh" }
  | { type: "counted"; principal: string; read: number; waiting: number }
  | { type: "failed"; principal: string; read: number }
  | { type: "observed"; principal: string; waiting: number }
  | { type: "unavailable"; principal: string };
export type CountEffect = { type: "fetch"; principal: string; read: number } | { type: "cancel" };
export type ToolCall = (
  operation: string,
  args: Record<string, unknown>,
  options: { signal: AbortSignal },
) => Promise<unknown>;

export const COUNT_INITIAL: CountState = Object.freeze({
  name: "unknown",
  principal: null,
  read: 0,
});

/**
 * The next count state and its effects. Pure: an event that changes nothing
 * returns the same state object.
 */
export function countTransition(
  state: CountState,
  event: CountEvent,
): { state: CountState; effects: CountEffect[] } {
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
      state: { name: "counted", principal, waiting: event.waiting, read: read + 1 },
      effects: [{ type: "cancel" }],
    };
  // counted and failed answer one read; only the latest counts.
  if (event.read !== read) return stay;
  if (event.type === "failed")
    return state.name === "unknown"
      ? stay
      : { state: { name: "unknown", principal, read }, effects: [] };
  if (state.name === "counted" && state.waiting === event.waiting) return stay;
  return { state: { name: "counted", principal, waiting: event.waiting, read }, effects: [] };
}

export function inboxField(value: unknown, field: string): unknown {
  return value !== null && typeof value === "object" && field in value
    ? (value as Record<string, unknown>)[field]
    : undefined;
}
export function otherInboxPrincipal(answer: unknown, principal: string | null) {
  const id = inboxField(answer, "principal");
  return !!principal && typeof id === "string" && id !== "" && id !== principal;
}
export const countOrNull = (value: unknown): number | null =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;

/** Every unread thread an answer counts (`unread.total`), or null when it
 * carries none. */
export const unreadTotal = (answer: unknown) =>
  countOrNull(inboxField(inboxField(answer, "unread"), "total"));

/** The unread threads waiting on the account's person that an answer counts
 * (`unread.waiting`), or null when it carries none. The Inbox count shows
 * this number. */
export const unreadWaiting = (answer: unknown) =>
  countOrNull(inboxField(inboxField(answer, "unread"), "waiting"));

/** Whether a failed tool call says the deployment has no inbox. */
export const inboxUnavailable = (error: unknown) => inboxField(error, "code") === INBOX_UNAVAILABLE;

/** Whether a failed mark_comment_inbox_read says another account signed in
 * since the rows it marks were read (its `expected_principal` is not the
 * signed-in account). */
export const markedForAnother = (error: unknown) =>
  inboxField(error, "code") === "inbox_other_account";

/**
 * Runs countTransition for the library. `call` is the viewer's `tool`.
 * The store holds the state; the library reads it with useStore.
 */
export class InboxCount {
  store = new Store(COUNT_INITIAL as CountState);
  #call;
  #onOtherAccount;

  #requests: Subject<{ principal: string; read: number } | null> = new Subject();
  #subscription = new Subscription();

  constructor({
    call,
    onOtherAccount = () => {},
  }: {
    call: ToolCall;
    onOtherAccount?: () => void;
  }) {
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
  bind(principal: string | null) {
    this.#dispatch({ type: "bind", principal });
  }
  /** Ask for the count again, unless the inbox is unavailable. */
  refresh() {
    this.#dispatch({ type: "refresh" });
  }
  /** The `waiting` count another answer carried (unreadWaiting), for
   * `principal`, by default the bound account. */
  observe(waiting: number | null, principal: string | null = this.store.snapshot().principal) {
    if (principal && waiting !== null) this.#dispatch({ type: "observed", principal, waiting });
  }
  /** Another request for `principal` found the inbox unavailable. */
  unavailable(principal: string | null) {
    if (principal) this.#dispatch({ type: "unavailable", principal });
  }
  /** Forget the account: it signed out or another signed in. */
  reset() {
    this.#dispatch({ type: "bind", principal: null });
  }

  #dispatch(event: CountEvent) {
    const { state, effects } = countTransition(this.store.snapshot(), event);
    this.store.update(() => state);
    for (const effect of effects)
      this.#requests.next(
        effect.type === "fetch" ? { principal: effect.principal, read: effect.read } : null,
      );
  }

  /**
   * Count read `read` for `principal`, as the event its answer sends.
   *  Unsubscribing aborts it.
   */
  #ask({ principal, read }: { principal: string; read: number }): Observable<CountEvent> {
    return new Observable((subscriber: import("rxjs").Subscriber<unknown>) => {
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
        const other = otherInboxPrincipal(answer, principal);
        if (other) this.#onOtherAccount();
        const waiting = other ? null : unreadWaiting(answer);

        const event: CountEvent =
          waiting === null
            ? { type: "failed", principal, read }
            : { type: "counted", principal, read, waiting };
        return event;
      }),
      catchError((error) =>
        of(
          (inboxUnavailable(error)
            ? { type: "unavailable", principal }
            : { type: "failed", principal, read }) as CountEvent,
        ),
      ),
    );
  }
}
