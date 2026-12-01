// @ts-check
/**
 * Interprets comment-inbox-machine.mjs for the inbox screen (Inbox.jsx), and
 * projects its rows into Page groups.
 *
 * The store holds the machine state and the rows on screen. Rows reach it
 * only through the machine's `show` effect, so a superseded read never
 * overwrites a newer one. Reads are latest only: each `fetch` effect replaces
 * the read in flight (switchMap), which aborts it. Mark all read runs beside
 * them (mergeMap) and is never aborted by a read, so a filter chosen while it
 * is in flight doesn't cancel it. The loading delay is a timer on
 * `scheduler`, so tests run it in virtual time.
 *
 * A list_comment_inbox answer names the account that answered. One that
 * names another account than `principal` (another window signed in) shows
 * nothing: it settles as a failed read, and `onOtherAccount` asks the shell
 * to recheck who is signed in, as the library and the Projects list do.
 *
 * The listing does nothing while disconnected: React connects it on mount
 * and disconnects it on unmount, which abandons the reads and the timer.
 * Every shown answer's `waiting` count (unreadWaiting) goes to `onUnread`
 * from the same `show` effect, and a Mark all read's from its answer, so the
 * library's Inbox count follows what this screen saw. The count is the same
 * for every view, so a listing of any view reports it.
 */
import {
  Observable,
  Subject,
  Subscription,
  asyncScheduler,
  map,
  mergeMap,
  of,
  switchMap,
  timer,
} from "rxjs";
import { failureMessage } from "./alerts.mjs";
import { INBOX_UNAVAILABLE, inboxMachine } from "./comment-inbox-machine.mjs";
import { markedForAnother, unreadTotal, unreadWaiting } from "./comment-inbox-count.mjs";
import { Store } from "./store.mjs";
import { pageLinkPath, pageTitleSlug } from "../shared/routes.mjs";
import { plainText, threadPreview, threadTitle } from "./comment-thread-display.mjs";

/**
 * @typedef {import("./comment-inbox-machine.mjs").InboxState} InboxState
 * @typedef {import("./comment-inbox-machine.mjs").InboxEvent} InboxEvent
 * @typedef {import("./comment-inbox-machine.mjs").InboxEffect} InboxEffect
 * @typedef {import("./comment-inbox-machine.mjs").InboxView} InboxView
 * @typedef {import("./comment-inbox-count.mjs").ToolCall} ToolCall
 * @typedef {{ name?: string, model?: string }} InboxAgent
 * @typedef {{ principal: string, displayName: string, driver: string, agent?: InboxAgent }} InboxAuthor
 * @typedef {{
 *   page_id: string,
 *   title: string,
 *   source: "owned" | "shared",
 *   page_truncated: boolean,
 *   thread_id: string,
 *   status: "open" | "resolved",
 *   quote: string,
 *   opening: string,
 *   message_count: number,
 *   participating: boolean,
 *   actors: InboxAuthor[],
 *   last: { message_id: string, created_at: string, author: InboxAuthor, preview: string },
 *   activity_seq: number,
 *   unread: boolean,
 * }} InboxRow One row of list_comment_inbox (worker/comment-inbox-read.mjs).
 * @typedef {{ state: InboxState, rows: readonly InboxRow[] }} InboxSnapshot
 */

/** Rows per list_comment_inbox request. */
export const INBOX_PAGE_SIZE = 50;
/** How long a first page may take before the screen says it is loading. */
export const INBOX_LOADING_DELAY_MS = 400;
/** What the screen says about an answer for another account. */
export const OTHER_ACCOUNT_MESSAGE = "Another account answered. Checking who is signed in.";
/** What Mark all read says when the screen knows no account. */
export const NO_ACCOUNT_MESSAGE = "Sign in to mark the inbox read.";

const NO_ROWS = Object.freeze(/** @type {InboxRow[]} */ ([]));
const NO_ANSWER = Object.freeze({ rows: NO_ROWS, waiting: null });

/** Appended rows keep the first occurrence of each thread. A row that moved
 * up during a read is on no later page, so a repeat is rare. */
export function appendRows(
  /** @type {readonly InboxRow[]} */ rows,
  /** @type {readonly InboxRow[]} */ next,
) {
  const seen = new Set(rows.map(rowKey));
  const added = next.filter((row) => !seen.has(rowKey(row)) && seen.add(rowKey(row)));
  return added.length ? [...rows, ...added] : rows;
}

/** A thread's key across Pages. */
export const rowKey = (/** @type {InboxRow} */ row) => JSON.stringify([row.page_id, row.thread_id]);

/** Whether an answer names an account other than `principal`. An answer
 * that names none, or a request made for no known account, can't tell. */
export const answeredForAnother = (
  /** @type {any} */ answer,
  /** @type {string | null} */ principal,
) =>
  !!principal &&
  typeof answer?.principal === "string" &&
  answer.principal !== "" &&
  answer.principal !== principal;

/** A Promise as an Observable of its one value. `abortable` aborts the call
 * when the subscription ends. */
function reply(
  /** @type {(signal: AbortSignal) => Promise<any>} */ start,
  { abortable = true } = {},
) {
  return new Observable((/** @type {import("rxjs").Subscriber<any>} */ subscriber) => {
    const controller = new AbortController();
    start(controller.signal).then(
      (answer) => {
        subscriber.next(answer);
        subscriber.complete();
      },
      (error) => subscriber.error(error),
    );
    return abortable ? () => controller.abort() : undefined;
  });
}

export class InboxListing {
  store = new Store(/** @type {InboxSnapshot} */ ({ state: inboxMachine.initial, rows: NO_ROWS }));
  #call;
  #principal;
  #report;
  #onUnread;
  #onUnavailable;
  #onOtherAccount;
  #newKey;
  #scheduler;
  #delay;
  /** Answers the machine has not shown yet, by request key. */
  /** @type {Map<string, { rows: readonly InboxRow[], waiting: number | null }>} */
  #answers = new Map();
  /** @type {Subject<InboxEffect & { type: "fetch" }>} */
  #reads = new Subject();
  /** @type {Subject<InboxEffect & { type: "mark" }>} */
  #marks = new Subject();
  /** @type {Subject<string>} */
  #waits = new Subject();
  #connected = false;

  /**
   * - call: the viewer's `tool`.
   * - principal: the account this screen shows. An answer that names
   *   another shows nothing.
   * - report(message): a failure that leaves rows on screen, for the banner.
   * - onUnread(waiting): the `waiting` count an answer carried, the Inbox
   *   count's number.
   * - onUnavailable(): the deployment has no inbox.
   * - onOtherAccount(): an answer named another account.
   *
   * @param {{ call: ToolCall, principal?: string | null, report?: (message: string) => void, onUnread?: (waiting: number) => void, onUnavailable?: () => void, onOtherAccount?: () => void }} options
   * @param {{ newKey?: () => string, scheduler?: import("rxjs").SchedulerLike, delay?: number }} [timing]
   */
  constructor(
    {
      call,
      principal = null,
      report = () => {},
      onUnread = () => {},
      onUnavailable = () => {},
      onOtherAccount = () => {},
    },
    {
      newKey = () => crypto.randomUUID(),
      scheduler = asyncScheduler,
      delay = INBOX_LOADING_DELAY_MS,
    } = {},
  ) {
    this.#call = call;
    this.#principal = principal;
    this.#report = report;
    this.#onUnread = onUnread;
    this.#onUnavailable = onUnavailable;
    this.#onOtherAccount = onOtherAccount;
    this.#newKey = newKey;
    this.#scheduler = scheduler;
    this.#delay = delay;
  }

  /** Run reads, marks and the loading delay while connected. Returns the
   * disconnect, for a React effect's cleanup. */
  connect() {
    const subscription = new Subscription();
    subscription.add(
      this.#reads
        .pipe(switchMap((effect) => this.#read(effect)))
        .subscribe((event) => this.#dispatch(event)),
    );
    subscription.add(
      this.#marks
        .pipe(mergeMap((effect) => this.#mark(effect)))
        .subscribe((event) => this.#dispatch(event)),
    );
    subscription.add(
      this.#waits
        .pipe(
          switchMap((key) =>
            timer(this.#delay, this.#scheduler).pipe(
              map(() => /** @type {InboxEvent} */ ({ type: "slow", key })),
            ),
          ),
        )
        .subscribe((event) => this.#dispatch(event)),
    );
    this.#connected = true;
    return () => {
      subscription.unsubscribe();
      this.#connected = false;
      this.#answers.clear();
    };
  }
  snapshot() {
    return this.store.snapshot();
  }
  /** List `view` from its first page, superseding the read in flight. */
  load(/** @type {InboxView} */ view) {
    return this.#dispatch({ type: "load", key: this.#newKey(), view });
  }
  /** The next page, or a retry of the one that stalled. */
  more() {
    return this.#dispatch({ type: "more", key: this.#newKey() });
  }
  /** The first page again: Retry of a partial or failed answer. */
  refresh() {
    return this.#dispatch({ type: "refresh", key: this.#newKey() });
  }
  /** Mark the view's unread rows read through the first answer's cursor
   * (markScope); once it lands, the view selected then is read again. */
  markAll() {
    return this.#dispatch({ type: "markAll", key: this.#newKey() });
  }

  /** @param {InboxEvent} event */
  #dispatch(event) {
    if (!this.#connected) return false;
    const result = inboxMachine.step(this.snapshot().state, event);
    if (result.rejected) return false;
    this.store.update((/** @type {InboxSnapshot} */ current) => ({
      ...current,
      state: result.state,
    }));
    for (const effect of result.effects) this.#run(effect);
    if (result.state.name === "failed" && result.state.code === INBOX_UNAVAILABLE)
      this.#onUnavailable();
    return true;
  }

  /** @param {InboxEffect} effect */
  #run(effect) {
    switch (effect.type) {
      case "fetch":
        this.#reads.next(effect);
        return;
      case "mark":
        this.#marks.next(effect);
        return;
      case "wait":
        this.#waits.next(effect.key);
        return;
      case "show": {
        const { rows, waiting } = this.#answers.get(effect.key) ?? NO_ANSWER;
        this.#answers.delete(effect.key);
        this.store.update((/** @type {InboxSnapshot} */ current) => ({
          ...current,
          rows: effect.append ? appendRows(current.rows, rows) : rows,
        }));
        if (waiting !== null) this.#onUnread(waiting);
        return;
      }
      case "report":
        this.#report(effect.message);
        return;
    }
  }

  /**
   * One page, as the event its answer sends. Unsubscribing aborts it.
   *
   * @param {InboxEffect & { type: "fetch" }} effect
   * @returns {Observable<InboxEvent>}
   */
  #read({ key, view, before }) {
    return new Observable((/** @type {import("rxjs").Subscriber<InboxEvent>} */ subscriber) =>
      reply((signal) =>
        this.#call(
          "list_comment_inbox",
          { view, limit: INBOX_PAGE_SIZE, ...(before !== null && { before }) },
          { signal },
        ),
      ).subscribe({
        next: (answer) => {
          if (answeredForAnother(answer, this.#principal)) {
            subscriber.next({ type: "failed", key, message: OTHER_ACCOUNT_MESSAGE, code: null });
            this.#onOtherAccount();
            return;
          }
          const page = answerPage(answer);
          this.#answers.set(key, { rows: page.rows, waiting: unreadWaiting(answer) });
          subscriber.next({ type: "loaded", key, ...page.event });
          // An answer the machine refused never shows.
          this.#answers.delete(key);
        },
        error: (error) => {
          const code = typeof error?.code === "string" && error.code ? error.code : null;
          subscriber.next({ type: "failed", key, message: failureMessage(error), code });
        },
        complete: () => subscriber.complete(),
      }),
    );
  }

  /**
   * Mark all read through `through` for the rows of `view`, as the event its
   * answer sends. It names
   * the account whose rows it marks (`expected_principal`), so the server
   * refuses it when another account signed in since; that refusal takes the
   * other-account path. With no account, nothing is sent. It is never
   * aborted: once sent, it lands.
   *
   * @param {InboxEffect & { type: "mark" }} effect
   * @returns {Observable<InboxEvent>}
   */
  #mark({ key, through, view }) {
    const principal = this.#principal;
    if (!principal)
      return of(
        /** @type {InboxEvent} */ ({ type: "markFailed", key, message: NO_ACCOUNT_MESSAGE }),
      );
    const args = { through, view, expected_principal: principal };
    return new Observable((/** @type {import("rxjs").Subscriber<InboxEvent>} */ subscriber) =>
      reply((signal) => this.#call("mark_comment_inbox_read", args, { signal }), {
        abortable: false,
      }).subscribe({
        next: (answer) => {
          const waiting = unreadWaiting(answer);
          if (waiting !== null) this.#onUnread(waiting);
          subscriber.next({ type: "marked", key });
        },
        error: (error) => {
          const other = markedForAnother(error);
          subscriber.next({
            type: "markFailed",
            key,
            message: other ? OTHER_ACCOUNT_MESSAGE : failureMessage(error),
          });
          if (other) this.#onOtherAccount();
        },
        complete: () => subscriber.complete(),
      }),
    );
  }
}

/**
 * A list_comment_inbox answer as rows and the `loaded` event's fields. A
 * malformed field reads as the empty value, never as a failure.
 *
 * @param {any} answer
 */
export function answerPage(answer) {
  const count = (/** @type {unknown} */ value) =>
    Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0
      ? /** @type {number} */ (value)
      : null;
  const rows = /** @type {InboxRow[]} */ (Array.isArray(answer?.threads) ? answer.threads : []);
  return {
    rows,
    event: {
      cursor: count(answer?.cursor) ?? 0,
      before: count(answer?.next_before),
      unread: unreadTotal(answer) ?? 0,
      waiting: unreadWaiting(answer) ?? 0,
      partial: answer?.partial === true,
      rows: rows.length,
    },
  };
}

/**
 * Rows grouped by Page, in the order the server listed them: newest arrival
 * first, and each Page's group where its first row is. `truncated` says the
 * Page has more threads for this account than the inbox holds.
 *
 * @param {readonly InboxRow[]} rows
 */
export function inboxGroups(rows) {
  /** @type {Map<string, { pageId: string, title: string, href: string, slug: string | null, truncated: boolean, rows: InboxRow[] }>} */
  const groups = new Map();
  for (const row of rows) {
    let group = groups.get(row.page_id);
    if (!group) {
      group = {
        pageId: row.page_id,
        title: row.title || "Untitled",
        href: pageLinkPath({ page_id: row.page_id, title: row.title }),
        slug: pageTitleSlug(row.title),
        truncated: false,
        rows: [],
      };
      groups.set(row.page_id, group);
    }
    group.truncated ||= row.page_truncated === true;
    group.rows.push(row);
  }
  return [...groups.values()];
}

/**
 * What one row shows: its link (the Page with the thread open), the opening
 * as its title, the newest message's preview, and who wrote that message.
 * A one-message thread previews the rest of its opening.
 *
 * @param {InboxRow} row
 */
export function inboxRow(row) {
  const { title } = threadTitle(row.opening);
  const page = pageLinkPath({ page_id: row.page_id, title: row.title });
  const preview = row.message_count > 1 ? plainText(row.last?.preview) : threadPreview(row.opening);
  return {
    key: rowKey(row),
    href: `${page}?thread=${encodeURIComponent(row.thread_id)}`,
    slug: pageTitleSlug(row.title),
    title: title || "Comment",
    preview,
    quote: row.quote ?? "",
    author: row.last?.author ?? null,
    at: row.last?.created_at ?? "",
    count: Number.isSafeInteger(row.message_count) ? row.message_count : 0,
    resolved: row.status === "resolved",
    unread: row.unread === true,
  };
}
