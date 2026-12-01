// @ts-check
/**
 * The Comments panel's "Next waiting thread" control, as a state machine.
 * InboxNext (comment-inbox-next.mjs) runs it.
 *
 * The next thread is the newest row of the account's For you list
 * (list_comment_inbox, `view: "waiting"`) that is neither the thread on
 * screen nor one this control already took the person to in this tab
 * (`visited`). The thread on screen is left out here, not by the server, so
 * a read mark that hasn't landed yet can't offer the same thread again; and
 * `visited` keeps a credential that sends no marks (read-only) from going
 * round in a loop. `visited` holds each thread with its newest message, so
 * a thread that got a message since the visit is offered again. When a page
 * of rows holds no such thread and the list has more (`before`), the read
 * goes on to the next page, up to NEXT_PAGES pages.
 *
 * Leaving the Page unmounts the Comments panel, whose reply drafts live
 * nowhere else. So a press with an unsent draft on the Page (`drafts`) looks
 * on this Page first (`stay`). Its read follows the newest such row that is
 * on this Page, and the draft stays. A row on another Page that is newer
 * does not stop it: the read keeps the newest one it passes (`elsewhere`)
 * and goes on to more pages while none on this Page turns up. When the
 * pages run out with nothing on this Page, the read settles offering
 * `elsewhere` and asks whether to leave the draft for it (`ask`).
 *
 * States, each for one account (`principal`):
 * - idle: no thread shows with something waiting, or the last read failed.
 *   No control.
 * - loading: read `read` is in flight for thread `thread_id` of Page
 *   `page_id`; `pages` pages of it have answered so far. A read again for
 *   the same thread keeps the row it offered (`next`) on screen meanwhile.
 *   With `follow`, the person pressed the control, and the answer opens the
 *   next thread; with `stay` as well, the next thread on this Page.
 *   `elsewhere` is the newest row on another Page that a `stay` read has
 *   passed in the pages answered so far, or null; it is null in every other
 *   state, and outside a `stay` read.
 * - ready: read `read` answered; `next` is the row to offer, or null when
 *   nothing else waits. The control shows only with a row.
 * - unavailable: the deployment has no inbox. Nothing reads again for this
 *   account in this tab.
 *
 * Events:
 * - bind: the account the panel shows. Another account starts over at idle
 *   with nothing visited, and drops the read in flight.
 * - show: the panel shows thread `thread_id` of Page `page_id` while
 *   threads wait. It reads again (`fetch`) from the first page, replacing a
 *   read in flight and its `elsewhere`. For the thread already on screen, a
 *   press that read was following still follows, and still stays.
 * - hide: no thread shows, the panel closed, or nothing waits. Drops the
 *   read in flight.
 * - press: the person pressed the control, with or without an unsent draft
 *   on the Page (`drafts`). It reads again and follows the answer's next
 *   row; pressed during a read, it follows that read's. With `drafts`, the
 *   read stays.
 * - answered / failed: read `read` answered with `rows`, newest first, and
 *   the list's cursor for more (`before`), or failed. Only the latest read
 *   counts: an answer for a thread no longer on screen was for an older
 *   read, and changes nothing.
 * - unavailable: read `read` found no inbox.
 *
 * Effects: `fetch` reads the list for `principal` as read `read`, from
 * cursor `before` (null: the newest rows); `cancel` drops the read in
 * flight; `open` opens Page `page_id` with thread `thread_id` shown; `ask`
 * asks the person whether to leave an unsent draft for the row offered
 * (`next`), and a yes presses again without it. That press follows the
 * newest row anywhere, which may be newer than the one offered.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {{ page_id: string, thread_id: string, title: string, message_id: string }} NextRow
 * @typedef {"idle" | "loading" | "ready" | "unavailable"} NextName
 * @typedef {{
 *   name: NextName,
 *   principal: string | null,
 *   page_id: string | null,
 *   thread_id: string | null,
 *   read: number,
 *   pages: number,
 *   follow: boolean,
 *   stay: boolean,
 *   next: NextRow | null,
 *   elsewhere: NextRow | null,
 *   visited: readonly string[],
 * }} NextState
 * @typedef {{ type: "bind", principal: string | null }
 *   | { type: "show", page_id: string, thread_id: string }
 *   | { type: "hide" }
 *   | { type: "press", drafts: boolean }
 *   | { type: "answered", read: number, rows: NextRow[], before: number | null }
 *   | { type: "failed", read: number }
 *   | { type: "unavailable", read: number }} NextEvent
 * @typedef {{ type: "fetch", principal: string, read: number, before: number | null }
 *   | { type: "cancel" }
 *   | { type: "ask" }
 *   | ({ type: "open" } & NextRow)} NextEffect
 * @typedef {{ state: NextState, effects: NextEffect[], rejected?: string }} NextStep
 */

/** How many pages of the list one read goes through for a thread to offer. */
export const NEXT_PAGES = 5;

/** A thread, whatever it holds. */
const threadKey = (/** @type {{ page_id: string, thread_id: string }} */ row) =>
  `${row.page_id}/${row.thread_id}`;
/** The key `visited` keeps for a row: the thread as of its newest message. */
export const visitKey = (/** @type {NextRow} */ row) => `${threadKey(row)}/${row.message_id}`;

/** @param {boolean} condition @param {string} message */
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
/** @param {unknown} value */
const isText = (value) => typeof value === "string" && value !== "";
/** @param {unknown} value */
const isRead = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;
/** @param {unknown} value */
const isCursor = (value) => value === null || isRead(value);
/** @param {any} value */
const checkRow = (value) => {
  check(isText(value?.page_id) && isText(value?.thread_id), "a row names a Page and thread");
  check(typeof value.title === "string", "a row has a title");
  check(typeof value.message_id === "string", "a row names its newest message");
};
/** @param {any} value */
const checkState = (value) => {
  check(value.principal === null || isText(value.principal), "principal is text or null");
  check(isRead(value.read), "read is a count");
  check(isRead(value.pages) && value.pages < NEXT_PAGES, "pages is a count under NEXT_PAGES");
  check(typeof value.follow === "boolean", "follow is a boolean");
  check(typeof value.stay === "boolean", "stay is a boolean");
  check(Array.isArray(value.visited) && value.visited.every(isText), "visited lists threads");
  const showing = value.name === "loading" || value.name === "ready";
  check(
    showing
      ? isText(value.principal) && isText(value.page_id) && isText(value.thread_id)
      : value.page_id === null && value.thread_id === null,
    "a thread shows, for an account, exactly while loading or ready",
  );
  check(value.follow === false || value.name === "loading", "only a read follows");
  check(value.stay === false || value.follow, "only a press stays");
  check(value.pages === 0 || value.name === "loading", "only a read goes on to more pages");
  if (value.next !== null) {
    check(showing, "a row is offered only beside a thread");
    checkRow(value.next);
  }
  if (value.elsewhere !== null) {
    check(value.stay, "only a read that stays keeps a row elsewhere");
    checkRow(value.elsewhere);
    check(value.elsewhere.page_id !== value.page_id, "the row kept elsewhere is on another Page");
  }
};
/** @param {any} value */
const checkRead = (value) => check(isRead(value.read), "read is a count");

export const nextSpec = Object.freeze({
  name: "comment-inbox-next",
  states: ["idle", "loading", "ready", "unavailable"],
  events: ["bind", "show", "hide", "press", "answered", "failed", "unavailable"],
  unreachable: [],
  cases: {
    "idle/bind": ["other", "same"],
    "idle/show": ["read", "noAccount"],
    "loading/show": ["same", "other"],
    "loading/press": ["follow", "already"],
    "ready/press": ["read", "stay", "none"],
    "loading/answered": [
      "offer",
      "none",
      "follow",
      "here",
      "more",
      "moreElsewhere",
      "last",
      "ask",
      "nowhere",
      "stale",
    ],
    "loading/failed": ["failed", "stale"],
    "loading/unavailable": ["unavailable", "stale"],
  },
  validate: {
    states: {
      idle: checkState,
      loading: checkState,
      ready: checkState,
      unavailable: checkState,
    },
    events: {
      bind: (/** @type {any} */ value) =>
        check(value.principal === null || isText(value.principal), "principal is text or null"),
      show: (/** @type {any} */ value) =>
        check(isText(value.page_id) && isText(value.thread_id), "show names a Page and thread"),
      hide: () => {},
      press: (/** @type {any} */ value) =>
        check(typeof value.drafts === "boolean", "drafts is a boolean"),
      answered: (/** @type {any} */ value) => {
        checkRead(value);
        check(Array.isArray(value.rows), "rows is an array");
        value.rows.forEach(checkRow);
        check(isCursor(value.before), "before is a cursor or null");
      },
      failed: checkRead,
      unavailable: checkRead,
    },
    effects: {
      fetch: (/** @type {any} */ value) => {
        check(isText(value.principal), "principal is required");
        checkRead(value);
        check(isCursor(value.before), "before is a cursor or null");
      },
      cancel: () => {},
      ask: () => {},
      open: checkRow,
    },
  },
});

export const REJECT = Object.freeze({
  same: "The panel already shows this account",
  noAccount: "No account is known",
  unavailable: "The deployment has no inbox",
  hidden: "No thread shows",
  nothing: "Nothing waits to follow",
  following: "The read in flight already follows",
  stale: "No read in flight answers to this",
});

/** @type {NextState} */
export const NEXT_INITIAL = Object.freeze({
  name: "idle",
  principal: null,
  page_id: null,
  thread_id: null,
  read: 0,
  pages: 0,
  follow: false,
  stay: false,
  next: null,
  elsewhere: null,
  visited: Object.freeze(/** @type {string[]} */ ([])),
});

/**
 * `current` with no thread on screen, as `name`.
 *
 * @param {NextState} current
 * @param {NextName} name
 * @returns {NextState}
 */
const away = (current, name) => ({
  ...current,
  name,
  page_id: null,
  thread_id: null,
  pages: 0,
  follow: false,
  stay: false,
  next: null,
  elsewhere: null,
});

/**
 * Read `read + 1` for thread `thread_id` of Page `page_id`, from its first
 * page, with nothing kept elsewhere. The row offered for that same thread
 * stays on screen while it reads.
 *
 * @param {NextState} current
 * @param {{ page_id: string, thread_id: string }} shown
 * @param {{ follow: boolean, stay: boolean }} press
 * @returns {NextStep}
 */
function fetch(current, { page_id, thread_id }, { follow, stay }) {
  const read = current.read + 1;
  const same = current.page_id === page_id && current.thread_id === thread_id;
  return {
    state: {
      ...current,
      name: "loading",
      page_id,
      thread_id,
      read,
      pages: 0,
      follow,
      stay,
      next: same ? current.next : null,
      elsewhere: null,
    },
    effects: [
      { type: "fetch", principal: /** @type {string} */ (current.principal), read, before: null },
    ],
  };
}

/** The fields of a row the machine keeps. */
const nextRow = (/** @type {NextRow} */ row) => ({
  page_id: row.page_id,
  thread_id: row.thread_id,
  title: row.title,
  message_id: row.message_id,
});

/** The thread on screen while loading or ready. */
const shown = (/** @type {NextState} */ state) => ({
  page_id: /** @type {string} */ (state.page_id),
  thread_id: /** @type {string} */ (state.thread_id),
});

/**
 * @param {NextState} current
 * @param {NextEvent} input
 * @returns {NextStep}
 */
function transition(current, input) {
  if (input.type === "bind") {
    if (input.principal === current.principal) return reject(current, REJECT.same);
    return {
      state: { ...NEXT_INITIAL, principal: input.principal, read: current.read + 1 },
      effects: [{ type: "cancel" }],
    };
  }
  if (current.name === "unavailable") return reject(current, REJECT.unavailable);
  if (input.type === "show") {
    if (current.principal === null) return reject(current, REJECT.noAccount);
    const same = current.page_id === input.page_id && current.thread_id === input.thread_id;
    return fetch(
      current,
      input,
      same ? { follow: current.follow, stay: current.stay } : { follow: false, stay: false },
    );
  }
  if (input.type === "hide") {
    if (current.name === "idle") return reject(current, REJECT.hidden);
    return {
      state: away(current, "idle"),
      effects: current.name === "loading" ? [{ type: "cancel" }] : [],
    };
  }
  if (input.type === "press") {
    if (current.name === "loading")
      return current.follow
        ? reject(current, REJECT.following)
        : { state: { ...current, follow: true, stay: input.drafts }, effects: [] };
    if (current.name !== "ready" || current.next === null) return reject(current, REJECT.nothing);
    return fetch(current, shown(current), { follow: true, stay: input.drafts });
  }
  if (current.name !== "loading" || input.read !== current.read)
    return reject(current, REJECT.stale);
  if (input.type === "unavailable") return { state: away(current, "unavailable"), effects: [] };
  if (input.type === "failed") return { state: away(current, "idle"), effects: [] };
  const here = threadKey(shown(current));
  const waits = (/** @type {NextRow} */ row) =>
    threadKey(row) !== here && !current.visited.includes(visitKey(row));
  // A read that stays looks for a row on this Page, and keeps the first row
  // on another Page it passes; any other read takes the first row.
  const found = input.rows.find(
    (row) => waits(row) && (!current.stay || row.page_id === current.page_id),
  );
  const passed = current.stay
    ? (current.elsewhere ?? input.rows.find((row) => waits(row) && row.page_id !== current.page_id))
    : undefined;
  const elsewhere = passed ? nextRow(passed) : null;
  if (!found && input.before !== null && current.pages + 1 < NEXT_PAGES) {
    const read = current.read + 1;
    return {
      state: { ...current, read, pages: current.pages + 1, elsewhere },
      effects: [
        {
          type: "fetch",
          principal: /** @type {string} */ (current.principal),
          read,
          before: input.before,
        },
      ],
    };
  }
  const next = found ? nextRow(found) : null;
  /** @type {NextState} */
  const ready = {
    ...current,
    name: "ready",
    pages: 0,
    follow: false,
    stay: false,
    elsewhere: null,
  };
  if (current.follow && next)
    return {
      state: { ...ready, next: null, visited: [...current.visited, visitKey(next)] },
      effects: [{ type: "open", ...next }],
    };
  if (current.stay)
    return { state: { ...ready, next: elsewhere }, effects: elsewhere ? [{ type: "ask" }] : [] };
  return { state: { ...ready, next }, effects: [] };
}

export const nextMachine = defineMachine({
  ...nextSpec,
  initial: NEXT_INITIAL,
  transition,
});
