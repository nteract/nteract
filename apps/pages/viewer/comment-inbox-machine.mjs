// @ts-check
/**
 * The comment inbox screen (Inbox.jsx) as a state machine: one paged reading
 * of list_comment_inbox for one view (waiting, unread, open or resolved), and
 * the Mark all read beside it.
 *
 * The rows live beside this state in InboxListing (comment-inbox.mjs); the
 * machine owns which read is in flight, the first answer's `cursor`, the
 * `before` of the next page, the unread counts, whether a Page host left its
 * rows out (`partial`), and which Mark all read is in flight (`mark`).
 *
 * States, for the reading:
 * - idle: nothing requested yet.
 * - loading: the first page for `view` is in flight under `key`. `slow` turns
 *   true once the loading delay passed, so a fast answer never flashes a
 *   loading line.
 * - ready: rows are shown. `before` continues the listing, or is null at its
 *   end.
 * - more: the page at `before` is in flight under `key`; rows stay shown.
 *   `skips` counts the pages before it that came back with no rows and were
 *   followed without a click.
 * - stalled: the page at `before` failed. The rows already shown stay.
 * - refreshing: the first page is in flight again under `key`, after Mark all
 *   read or a Retry. Rows stay shown until it lands.
 * - failed: the first page failed with the server's error `code`, or null.
 *   Nothing is listed. `comment_inbox_unavailable` means the deployment has
 *   no inbox.
 *
 * Every state that lists rows carries `{ view, cursor, before, unread,
 * waiting, partial, shown, arrived, reread }`:
 * - cursor: the first answer's `cursor`, which Mark all read marks through. A
 *   later page keeps it; a refresh takes its own first answer's.
 * - unread, waiting: the latest answer's `unread.total` and `unread.waiting`.
 *   `waiting` counts the rows the waiting view lists; `unread` counts every
 *   unread row.
 * - partial: whether a page shown since the first left out a Page host's
 *   rows. It is data, not a failure: the rows that came back show.
 * - shown: how many rows the reading's pages held.
 * - arrived: whether a later page returned a `cursor` above the first
 *   page's: a row arrived during the reading. The counts come from the
 *   newest answer and the rows from every page, so they agree only when
 *   nothing arrived; a row that moved up between two pages is on neither.
 * - reread: whether this reading is its load's one catch-up.
 *
 * Every state but idle carries `mark`: the key of the Mark all read in
 * flight, or null. It is independent of the reading: a filter chosen while it
 * is in flight lists the new view, and the mark still lands. When it does,
 * the view selected then is read again from its first page.
 *
 * A page can come back with no rows and a `before`: the server left out
 * every row it could not confirm access to. Such a page is followed at once,
 * up to EMPTY_PAGES_FOLLOWED times in a row, and then Load more waits for a
 * click. A reading is complete when it is ready, at its end, and not
 * partial; only a complete reading with no rows is empty.
 *
 * A complete reading with no rows whose view counts threads (viewCount)
 * means the counted threads are on Pages the account can't open, unless a
 * row arrived during it. Then the view is read again from its first page
 * once, as a catch-up (`reread`). A catch-up never starts another, so steady
 * activity can't loop: a load, a Retry or a landed Mark all read starts at
 * most two readings. inboxView says whether an empty reading's count holds
 * (`unlisted`) or not (`unsettled`).
 *
 * Events:
 * - load: list `view` from its first page. It supersedes any read in flight.
 * - slow: the loading delay for `key` passed.
 * - more: the next page (Load more), or a retry of the one that stalled.
 * - refresh: the first page again with the rows still shown. From failed it
 *   is a retry, with nothing shown.
 * - markAll: mark the view's unread rows read through `cursor`
 *   (markScope). It needs that scope's count above zero.
 * - loaded / failed: the read under `key` settled. `rows` is how many rows
 *   the page holds. A key that no longer matches belongs to a superseded read
 *   and changes nothing.
 * - marked / markFailed: the Mark all read under `key` settled.
 *
 * Effects, run by the driver after the transition, in order: `fetch` asks
 * for one page (`before` null for the first); `wait` starts the loading delay
 * for `key`; `show` puts the settled answer's rows on screen, replacing them
 * for a first page and appending otherwise; `mark` sends Mark all read
 * through `through` for the rows of `view`, a ReadScope; `report` hands a failure that leaves rows on screen to
 * the screen's banner.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {"waiting" | "unread" | "open" | "resolved"} InboxView
 * @typedef {"waiting" | "unread"} ReadScope
 *   mark_comment_inbox_read's `view`: the rows a Mark all read covers.
 * @typedef {{ view: InboxView, cursor: number, before: number | null, unread: number, waiting: number, partial: boolean, shown: number, arrived: boolean, reread: boolean }} Listed
 * @typedef {{ mark: string | null }} Marking
 * @typedef {{ name: "idle" }} Idle
 * @typedef {Marking & { name: "loading", key: string, view: InboxView, slow: boolean }} Loading
 * @typedef {Listed & Marking & { name: "ready" }} Ready
 * @typedef {Listed & Marking & { name: "more", key: string, skips: number }} More
 * @typedef {Listed & Marking & { name: "refreshing", key: string }} Refreshing
 * @typedef {Listed & Marking & { name: "stalled", message: string }} Stalled
 * @typedef {Marking & { name: "failed", view: InboxView, message: string, code: string | null }} Failed
 * @typedef {Idle | Loading | Ready | More | Refreshing | Stalled | Failed} InboxState
 * @typedef {{ cursor: number, before: number | null, unread: number, waiting: number, partial: boolean, rows: number }} Page
 * @typedef {{ type: "load", key: string, view: InboxView }
 *   | { type: "slow", key: string }
 *   | { type: "more", key: string }
 *   | { type: "refresh", key: string }
 *   | { type: "markAll", key: string }
 *   | ({ type: "loaded", key: string } & Page)
 *   | { type: "failed", key: string, message: string, code: string | null }
 *   | { type: "marked", key: string }
 *   | { type: "markFailed", key: string, message: string }} InboxEvent
 * @typedef {{ type: "fetch", key: string, view: InboxView, before: number | null }
 *   | { type: "wait", key: string }
 *   | { type: "show", key: string, append: boolean }
 *   | { type: "mark", key: string, through: number, view: ReadScope }
 *   | { type: "report", message: string }} InboxEffect
 * @typedef {{ state: InboxState, effects: InboxEffect[], rejected?: string }} InboxStep
 */

/** @type {readonly InboxView[]} */
export const INBOX_SCREEN_VIEWS = Object.freeze(["waiting", "unread", "open", "resolved"]);

/**
 * The rows Mark all read covers from `view`: the waiting view clears only
 * the rows it lists, so an unread thread the account never joined stays
 * unread. Every other view marks every unread row.
 *
 * @param {InboxView} view
 * @returns {ReadScope}
 */
export const markScope = (view) => (view === "waiting" ? "waiting" : "unread");

/** How many pages in a row that hold no rows are followed without a click. */
export const EMPTY_PAGES_FOLLOWED = 3;

/** @param {boolean} condition @param {string} message */
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
/** @param {Record<string, unknown>} value @param {string[]} keys */
const only = (value, keys) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
  for (const key of keys) check(key in value, `${key} is required`);
};
/** @param {unknown} value */
const isCount = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;
/** @param {unknown} value */
const isKey = (value) => typeof value === "string" && value !== "";
/** @type {Record<string, (value: any) => void>} */
const FIELDS = {
  key: (value) => check(isKey(value), "key is required"),
  mark: (value) => check(value === null || isKey(value), "mark is a key or null"),
  view: (value) => check(INBOX_SCREEN_VIEWS.includes(value), "view must be an inbox view"),
  slow: (value) => check(typeof value === "boolean", "slow is a boolean"),
  cursor: (value) => check(isCount(value), "cursor must be a count"),
  before: (value) => check(value === null || isCount(value), "before must be a count or null"),
  unread: (value) => check(isCount(value), "unread must be a count"),
  waiting: (value) => check(isCount(value), "waiting must be a count"),
  partial: (value) => check(typeof value === "boolean", "partial is a boolean"),
  rows: (value) => check(isCount(value), "rows must be a count"),
  skips: (value) => check(isCount(value), "skips must be a count"),
  shown: (value) => check(isCount(value), "shown must be a count"),
  arrived: (value) => check(typeof value === "boolean", "arrived is a boolean"),
  reread: (value) => check(typeof value === "boolean", "reread is a boolean"),
  message: (value) => check(typeof value === "string", "message must be a string"),
  code: (value) =>
    check(value === null || (typeof value === "string" && value !== ""), "code is text or null"),
  append: (value) => check(typeof value === "boolean", "append is a boolean"),
  through: (value) => check(isCount(value), "through must be a count"),
};
/** @param {"name" | "type"} head @param {string[]} keys */
const fields = (head, keys) => (/** @type {Record<string, unknown>} */ value) => {
  only(value, [head, ...keys]);
  for (const key of keys) FIELDS[key](value[key]);
};
const LISTED = [
  "view",
  "cursor",
  "before",
  "unread",
  "waiting",
  "partial",
  "shown",
  "arrived",
  "reread",
  "mark",
];
/** @param {string[]} keys */
const state = (...keys) => fields("name", keys);
/** @param {string[]} keys */
const event = (...keys) => fields("type", keys);

export const inboxSpec = Object.freeze({
  name: "comment-inbox",
  states: ["idle", "loading", "ready", "more", "stalled", "refreshing", "failed"],
  events: [
    "load",
    "slow",
    "more",
    "refresh",
    "markAll",
    "loaded",
    "failed",
    "marked",
    "markFailed",
  ],
  unreachable: [
    ["idle", "slow", "A loading delay starts only with load, which leaves idle"],
    ["idle", "loaded", "Nothing is requested before the first load"],
    ["idle", "failed", "Nothing is requested before the first load"],
    ["idle", "marked", "Mark all read needs a listing, which idle has not"],
    ["idle", "markFailed", "Mark all read needs a listing, which idle has not"],
  ],
  cases: {
    "loading/slow": ["current", "stale", "shown"],
    "loading/loaded": ["current", "stale", "empty", "unlisted"],
    "loading/failed": ["current", "stale"],
    "loading/marked": ["current", "stale"],
    "more/loaded": ["current", "stale", "empty", "enough", "arrival", "arrivalAgain"],
    "more/failed": ["current", "stale"],
    "refreshing/loaded": ["current", "stale"],
    "refreshing/failed": ["current", "stale"],
    "ready/more": ["next", "end"],
    "ready/markAll": ["unread", "waiting", "none", "pending"],
    "ready/marked": ["current", "stale"],
    "ready/markFailed": ["current", "stale"],
    "stalled/markAll": ["unread", "none"],
    "more/markAll": ["unread", "pending"],
  },
  validate: {
    states: {
      idle: state(),
      loading: state("key", "view", "slow", "mark"),
      ready: state(...LISTED),
      more: state("key", ...LISTED, "skips"),
      stalled: state(...LISTED, "message"),
      refreshing: state("key", ...LISTED),
      failed: state("view", "message", "code", "mark"),
    },
    events: {
      load: event("key", "view"),
      slow: event("key"),
      more: event("key"),
      refresh: event("key"),
      markAll: event("key"),
      loaded: event("key", "cursor", "before", "unread", "waiting", "partial", "rows"),
      failed: event("key", "message", "code"),
      marked: event("key"),
      markFailed: event("key", "message"),
    },
    effects: {
      fetch: event("key", "view", "before"),
      wait: event("key"),
      show: event("key", "append"),
      mark: (/** @type {Record<string, unknown>} */ value) => {
        event("key", "through", "view")(value);
        check(value.view === "waiting" || value.view === "unread", "view must be a read scope");
      },
      report: event("message"),
    },
  },
});

/** list_comment_inbox's answer while the deployment has no inbox. */
export const INBOX_UNAVAILABLE = "comment_inbox_unavailable";

export const REJECT = Object.freeze({
  nothingListed: "Nothing is listed yet",
  busy: "A read is already in flight",
  end: "The inbox has no more pages",
  reload: "The first page failed; load it again",
  stale: "A newer request superseded this one",
  idle: "No read is in flight",
  nothingUnread: "Nothing is unread",
  shown: "The loading line already shows",
  marking: "Mark all read is already in flight",
  noMark: "No Mark all read is in flight",
});

/** The states that list rows. */
const LISTING = new Set(["ready", "more", "stalled", "refreshing"]);
/** The states with a read in flight under their `key`. */
const IN_FLIGHT = new Set(["loading", "more", "refreshing"]);

/** @param {InboxState} current @returns {Listed} */
const listed = (current) => {
  const { view, cursor, before, unread, waiting, partial, shown, arrived, reread } =
    /** @type {Listed} */ (current);
  return { view, cursor, before, unread, waiting, partial, shown, arrived, reread };
};
/** @param {InboxState} current */
const markOf = (current) => (current.name === "idle" ? null : current.mark);

/** How many rows Mark all read from `listing` would cover. */
const markable = (/** @type {Listed} */ listing) =>
  markScope(listing.view) === "waiting" ? listing.waiting : listing.unread;

/** The threads `listing`'s view counts: For you's `waiting`, Unread's
 * `unread`, and none for Open and Resolved, which have no count. */
const viewCount = (/** @type {Listed} */ listing) =>
  listing.view === "waiting" ? listing.waiting : listing.view === "unread" ? listing.unread : 0;

/** The first page of `view` under `key`, with nothing shown. */
const loading = (
  /** @type {string} */ key,
  /** @type {InboxView} */ view,
  mark = /** @type {string | null} */ (null),
) => ({
  state: /** @type {Loading} */ ({ name: "loading", key, view, slow: false, mark }),
  effects: /** @type {InboxEffect[]} */ ([
    { type: "fetch", key, view, before: null },
    { type: "wait", key },
  ]),
});

/**
 * @param {InboxState} current
 * @param {InboxEvent} input
 * @returns {InboxStep}
 */
function transition(current, input) {
  switch (input.type) {
    case "load":
      return loading(input.key, input.view, markOf(current));
    case "slow":
      if (current.name !== "loading") return reject(current, REJECT.idle);
      if (current.key !== input.key) return reject(current, REJECT.stale);
      if (current.slow) return reject(current, REJECT.shown);
      return { state: { ...current, slow: true }, effects: [] };
    case "more":
    case "refresh":
      return request(current, input);
    case "markAll":
      return markAll(current, input.key);
    case "marked":
    case "markFailed":
      return markSettled(current, input);
    case "loaded":
    case "failed":
      return readSettled(current, input);
  }
}

/**
 * more and refresh: a new read from a settled state.
 *
 * @param {InboxState} current
 * @param {{ type: "more" | "refresh", key: string }} input
 * @returns {InboxStep}
 */
function request(current, input) {
  if (current.name === "idle") return reject(current, REJECT.nothingListed);
  if (IN_FLIGHT.has(current.name)) return reject(current, REJECT.busy);
  if (current.name === "failed") {
    if (input.type !== "refresh") return reject(current, REJECT.reload);
    return loading(input.key, current.view, current.mark);
  }
  const kept = listed(current);
  const { mark } = /** @type {Ready | Stalled} */ (current);
  if (input.type === "more") {
    if (kept.before === null) return reject(current, REJECT.end);
    return {
      state: { name: "more", key: input.key, ...kept, mark, skips: 0 },
      effects: [{ type: "fetch", key: input.key, view: kept.view, before: kept.before }],
    };
  }
  return {
    state: { name: "refreshing", key: input.key, ...kept, reread: false, mark },
    effects: [{ type: "fetch", key: input.key, view: kept.view, before: null }],
  };
}

/**
 * Mark all read under `key`, beside whatever read is in flight.
 *
 * @param {InboxState} current
 * @param {string} key
 * @returns {InboxStep}
 */
function markAll(current, key) {
  if (current.name === "idle") return reject(current, REJECT.nothingListed);
  if (current.name === "loading") return reject(current, REJECT.busy);
  if (current.name === "failed") return reject(current, REJECT.reload);
  if (current.mark !== null) return reject(current, REJECT.marking);
  const kept = listed(current);
  if (markable(kept) === 0) return reject(current, REJECT.nothingUnread);
  return {
    state: { ...current, mark: key },
    effects: [{ type: "mark", key, through: kept.cursor, view: markScope(kept.view) }],
  };
}

/**
 * marked and markFailed. A mark that landed reads the view selected now
 * again from its first page, under the mark's key.
 *
 * @param {InboxState} current
 * @param {{ type: "marked", key: string } | { type: "markFailed", key: string, message: string }} input
 * @returns {InboxStep}
 */
function markSettled(current, input) {
  const mark = markOf(current);
  if (mark === null) return reject(current, REJECT.noMark);
  if (mark !== input.key) return reject(current, REJECT.stale);
  if (input.type === "markFailed")
    return {
      state: /** @type {InboxState} */ ({ ...current, mark: null }),
      effects: [{ type: "report", message: input.message }],
    };
  if (current.name === "loading" || current.name === "failed")
    return loading(input.key, current.view);
  const kept = listed(current);
  return {
    state: { name: "refreshing", key: input.key, ...kept, reread: false, mark: null },
    effects: [{ type: "fetch", key: input.key, view: kept.view, before: null }],
  };
}

/**
 * loaded and failed: the read under `key` settled.
 *
 * @param {InboxState} current
 * @param {Extract<InboxEvent, { type: "loaded" | "failed" }>} input
 * @returns {InboxStep}
 */
function readSettled(current, input) {
  if (!IN_FLIGHT.has(current.name)) return reject(current, REJECT.idle);
  const flying = /** @type {Loading | More | Refreshing} */ (current);
  if (flying.key !== input.key) return reject(current, REJECT.stale);
  const { mark } = flying;
  if (input.type === "failed") {
    if (flying.name === "more")
      return {
        state: { name: "stalled", ...listed(flying), mark, message: input.message },
        effects: [{ type: "report", message: input.message }],
      };
    return {
      state: { name: "failed", view: flying.view, message: input.message, code: input.code, mark },
      effects: [],
    };
  }
  const append = flying.name === "more";
  const page = append
    ? {
        ...listed(flying),
        before: input.before,
        unread: input.unread,
        waiting: input.waiting,
        partial: flying.partial || input.partial,
        shown: flying.shown + input.rows,
        arrived: flying.arrived || input.cursor > flying.cursor,
      }
    : {
        view: flying.view,
        cursor: input.cursor,
        before: input.before,
        unread: input.unread,
        waiting: input.waiting,
        partial: input.partial,
        shown: input.rows,
        arrived: false,
        reread: flying.name === "refreshing" && flying.reread,
      };
  const skips = flying.name === "more" ? flying.skips : 0;
  const show = /** @type {InboxEffect} */ ({ type: "show", key: input.key, append });
  // A page the access check emptied is followed at once, within the budget.
  if (input.rows === 0 && page.before !== null && !page.partial && skips < EMPTY_PAGES_FOLLOWED)
    return {
      state: { name: "more", key: input.key, ...page, mark, skips: skips + 1 },
      effects: [show, { type: "fetch", key: input.key, view: page.view, before: page.before }],
    };
  // An empty reading whose count a row that arrived during it may explain
  // is read again from its first page, once per load.
  if (
    page.before === null &&
    !page.partial &&
    page.shown === 0 &&
    viewCount(page) > 0 &&
    page.arrived &&
    !page.reread
  )
    return {
      state: { name: "refreshing", key: input.key, ...page, reread: true, mark },
      effects: [show, { type: "fetch", key: input.key, view: page.view, before: null }],
    };
  return { state: { name: "ready", ...page, mark }, effects: [show] };
}

export const inboxMachine = defineMachine({
  ...inboxSpec,
  initial: { name: "idle" },
  transition,
});

/** What the screen reads from a state. */
export function inboxView(/** @type {InboxState} */ current) {
  const rows = LISTING.has(current.name);
  const kept = rows ? listed(current) : null;
  const mark = markOf(current);
  const complete = current.name === "ready" && kept?.before === null && !kept.partial;
  const empty = complete && kept.shown === 0;
  return {
    view: current.name === "idle" ? null : /** @type {Listed | Loading | Failed} */ (current).view,
    loading: current.name === "loading",
    slow: current.name === "loading" && current.slow,
    rows,
    refreshing: current.name === "refreshing",
    marking: mark !== null,
    loadingMore: current.name === "more",
    stalled: current.name === "stalled",
    failed: current.name === "failed",
    unavailable: current.name === "failed" && current.code === INBOX_UNAVAILABLE,
    canLoadMore: current.name === "ready" && kept?.before !== null,
    // Every row the view holds has been read: no page left, none left out.
    complete,
    // A complete reading with no rows: the view's count when nothing
    // arrived during the reading, so the counted threads are on Pages the
    // account can't open; `unsettled` when a row arrived and the count can't
    // be read that way.
    unlisted: empty && !kept.arrived ? viewCount(kept) : 0,
    unsettled: empty && kept.arrived && viewCount(kept) > 0,
    unread: kept?.unread ?? 0,
    waiting: kept?.waiting ?? 0,
    partial: kept?.partial ?? false,
    canMarkAll: rows && mark === null && kept !== null && markable(kept) > 0,
  };
}
