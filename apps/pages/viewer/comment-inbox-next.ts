/**
 * Runs comment-inbox-next-machine.ts: which thread the Comments panel's
 * "Next waiting thread" control takes the person to.
 *
 * One InboxNext lives as long as its chunk, so the threads it took the
 * person to (`visited`) last for the tab, across Pages; `bind` with another
 * account forgets them, and a new message in one makes it next again.
 * Reads are latest only: each `fetch` effect replaces the read in flight
 * (switchMap), which aborts it, and `cancel` drops it. Nothing reads on a
 * timer: the panel asks when it shows a thread, and the control when it is
 * pressed. A press with an unsent draft reads for a thread on this Page
 * first. When none waits, the read settles with `ask`, and `confirmLeave`
 * asks the person whether to leave the draft for another Page; a yes presses
 * again without it.
 *
 * A list_comment_inbox answer names the account that answered. One that
 * names another account than the read's (another window signed in) offers
 * nothing: it settles as a failed read, and `onOtherAccount` asks the shell
 * to recheck who is signed in, as InboxCount does.
 */
import { Observable, Subject, Subscription, catchError, map, of, switchMap } from "rxjs";
import {
  countOrNull,
  inboxField,
  inboxUnavailable,
  otherInboxPrincipal,
} from "./comment-inbox-count.ts";
import { nextMachine } from "./comment-inbox-next-machine.ts";
import { Store } from "./store.ts";

export type NextState = import("./comment-inbox-next-machine.ts").NextState;
export type NextEvent = import("./comment-inbox-next-machine.ts").NextEvent;
export type NextRow = import("./comment-inbox-next-machine.ts").NextRow;
export type ToolCall = import("./comment-inbox-count.ts").ToolCall;
export type OpenThread = (page_id: string, link: { thread: string; title: string }) => void;

/** What `ask` asks before a press leaves an unsent comment for another
 * Page. */
export const LEAVE_UNSENT =
  "You have an unsent comment on this Page. Open the next waiting thread and discard it?";

/** Rows one read asks for: the newest few the For you list holds. */
export const NEXT_PAGE_SIZE = 10;

/**
 * The rows of a list_comment_inbox answer the machine takes. A malformed
 * row is left out.
 */
export function nextRows(answer: unknown): NextRow[] {
  const rows = inboxField(answer, "threads");
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    const page_id = inboxField(row, "page_id");
    const thread_id = inboxField(row, "thread_id");
    if (typeof page_id !== "string" || !page_id || typeof thread_id !== "string" || !thread_id)
      return [];
    const title = inboxField(row, "title");
    const message = inboxField(inboxField(row, "last"), "message_id");
    return [
      {
        page_id,
        thread_id,
        title: typeof title === "string" ? title : "",
        message_id: typeof message === "string" ? message : "",
      },
    ];
  });
}

/**
 * The cursor of a list_comment_inbox answer's next page, or null when it
 * has none.
 */
export const nextBefore = (answer: unknown) => countOrNull(inboxField(answer, "next_before"));

export class InboxNext {
  store = new Store(nextMachine.initial as NextState);
  #call;
  #onOtherAccount;
  #confirmLeave;

  #open: OpenThread = () => {};

  #requests: Subject<{ principal: string; read: number; before: number | null } | null> =
    new Subject();
  #subscription = new Subscription();

  constructor({
    call,
    onOtherAccount = () => {},
    confirmLeave = (message) => globalThis.confirm(message),
  }: {
    call: ToolCall;
    onOtherAccount?: () => void;
    confirmLeave?: (message: string) => boolean;
  }) {
    this.#call = call;
    this.#onOtherAccount = onOtherAccount;
    this.#confirmLeave = confirmLeave;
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
  opener(open: OpenThread) {
    this.#open = open;
  }
  /** The account the panel shows, or null when none is signed in. */
  bind(principal: string | null) {
    this.#dispatch({ type: "bind", principal });
  }
  /** The panel shows thread `thread_id` of Page `page_id` while threads
   * wait: read what comes next. */
  show(page_id: string, thread_id: string) {
    this.#dispatch({ type: "show", page_id, thread_id });
  }
  /** No thread shows with something waiting. */
  hide() {
    this.#dispatch({ type: "hide" });
  }
  /** The person pressed the control, with an unsent comment draft on the
   * Page or not. */
  press(drafts = false) {
    this.#dispatch({ type: "press", drafts });
  }

  #dispatch(event: NextEvent) {
    const { state, effects } = nextMachine.step(this.store.snapshot(), event);
    this.store.update(() => state);
    for (const effect of effects)
      if (effect.type === "open")
        this.#open(effect.page_id, { thread: effect.thread_id, title: effect.title });
      else if (effect.type === "ask") {
        if (this.#confirmLeave(LEAVE_UNSENT)) this.press(false);
      } else
        this.#requests.next(
          effect.type === "fetch"
            ? { principal: effect.principal, read: effect.read, before: effect.before }
            : null,
        );
  }

  /**
   * Read `read` for `principal`, from cursor `before`, as the event its
   *  answer sends. Unsubscribing aborts it.
   */
  #read({
    principal,
    read,
    before,
  }: {
    principal: string;
    read: number;
    before: number | null;
  }): Observable<NextEvent> {
    return new Observable((subscriber: import("rxjs").Subscriber<unknown>) => {
      const controller = new AbortController();
      this.#call(
        "list_comment_inbox",
        { view: "waiting", limit: NEXT_PAGE_SIZE, ...(before !== null && { before }) },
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
        const other = otherInboxPrincipal(answer, principal);
        if (other) this.#onOtherAccount();

        const event: NextEvent = other
          ? { type: "failed", read }
          : { type: "answered", read, rows: nextRows(answer), before: nextBefore(answer) };
        return event;
      }),
      catchError((error) =>
        of(
          (inboxUnavailable(error)
            ? { type: "unavailable", read }
            : { type: "failed", read }) as NextEvent,
        ),
      ),
    );
  }
}
