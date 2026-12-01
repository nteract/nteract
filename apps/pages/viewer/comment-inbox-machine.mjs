// @ts-check
/**
 * The comment inbox screen (Inbox.jsx) as a state machine: one paged reading
 * of list_comment_inbox for one view (unread, open or resolved).
 *
 * The rows live beside this state in InboxListing (comment-inbox.mjs); the
 * machine owns which request is in flight, the first answer's `cursor`, the
 * `before` of the next page, the unread total and whether a Page host left
 * its rows out (`partial`).
 *
 * States:
 * - idle: nothing requested yet.
 * - loading: the first page for `view` is in flight under `key`. `slow` turns
 *   true once the loading delay passed, so a fast answer never flashes a
 *   loading line.
 * - ready: rows are shown. `before` continues the listing, or is null at its
 *   end.
 * - more: the page at `before` is in flight under `key`; rows stay shown.
 * - stalled: the page at `before` failed. The rows already shown stay.
 * - marking: Mark all read is in flight under `key`; rows stay shown.
 * - refreshing: the first page is in flight again under `key`, after Mark all
 *   read or a Retry of a partial answer. Rows stay shown until it lands.
 * - failed: the first page failed with the server's error `code`, or null.
 *   Nothing is listed. `comment_inbox_unavailable` means the deployment has
 *   no inbox.
 *
 * Every state that lists rows carries `{ view, cursor, before, unread,
 * partial }`:
 * - cursor: the first answer's `cursor`, which Mark all read marks through. A
 *   later page keeps it; a refresh takes its own first answer's.
 * - unread: the latest answer's `unread.total`. Mark all read needs it above
 *   zero.
 * - partial: whether a page shown since the first left out a Page host's
 *   rows. It is data, not a failure: the rows that came back show.
 *
 * Events:
 * - load: list `view` from its first page. It supersedes any request in
 *   flight, so a filter chosen during a load always wins.
 * - slow: the loading delay for `key` passed.
 * - more: the next page (Load more), or a retry of the one that stalled.
 * - refresh: the first page again with the rows still shown. From failed it
 *   is a retry, with nothing shown.
 * - markAll: mark every row read through `cursor`.
 * - loaded / failed / marked: the request under `key` settled. A key that no
 *   longer matches belongs to a superseded request and changes nothing.
 *
 * Effects, run by the driver after the transition, in order: `fetch` asks
 * for one page (`before` null for the first); `wait` starts the loading delay
 * for `key`; `show` puts the settled answer's rows on screen, replacing them
 * for a first page and appending otherwise; `mark` sends Mark all read
 * through `through`; `report` hands a failure that leaves rows on screen to
 * the screen's banner.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {"unread" | "open" | "resolved"} InboxView
 * @typedef {{ view: InboxView, cursor: number, before: number | null, unread: number, partial: boolean }} Listed
 * @typedef {{ name: "idle" }} Idle
 * @typedef {{ name: "loading", key: string, view: InboxView, slow: boolean }} Loading
 * @typedef {Listed & { name: "ready" }} Ready
 * @typedef {Listed & { name: "more" | "marking" | "refreshing", key: string }} InFlight
 * @typedef {Listed & { name: "stalled", message: string }} Stalled
 * @typedef {{ name: "failed", view: InboxView, message: string, code: string | null }} Failed
 * @typedef {Idle | Loading | Ready | InFlight | Stalled | Failed} InboxState
 * @typedef {{ cursor: number, before: number | null, unread: number, partial: boolean }} Page
 * @typedef {{ type: "load", key: string, view: InboxView }
 *   | { type: "slow", key: string }
 *   | { type: "more", key: string }
 *   | { type: "refresh", key: string }
 *   | { type: "markAll", key: string }
 *   | ({ type: "loaded", key: string } & Page)
 *   | { type: "failed", key: string, message: string, code: string | null }
 *   | { type: "marked", key: string }} InboxEvent
 * @typedef {{ type: "fetch", key: string, view: InboxView, before: number | null }
 *   | { type: "wait", key: string }
 *   | { type: "show", key: string, append: boolean }
 *   | { type: "mark", key: string, through: number }
 *   | { type: "report", message: string }} InboxEffect
 * @typedef {{ state: InboxState, effects: InboxEffect[], rejected?: string }} InboxStep
 */

/** @type {readonly InboxView[]} */
export const INBOX_SCREEN_VIEWS = Object.freeze(["unread", "open", "resolved"]);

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
/** @type {Record<string, (value: any) => void>} */
const FIELDS = {
  key: (value) => check(typeof value === "string" && value !== "", "key is required"),
  view: (value) => check(INBOX_SCREEN_VIEWS.includes(value), "view must be an inbox view"),
  slow: (value) => check(typeof value === "boolean", "slow is a boolean"),
  cursor: (value) => check(isCount(value), "cursor must be a count"),
  before: (value) => check(value === null || isCount(value), "before must be a count or null"),
  unread: (value) => check(isCount(value), "unread must be a count"),
  partial: (value) => check(typeof value === "boolean", "partial is a boolean"),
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
const LISTED = ["view", "cursor", "before", "unread", "partial"];
/** @param {string[]} keys */
const state = (...keys) => fields("name", keys);
/** @param {string[]} keys */
const event = (...keys) => fields("type", keys);

export const inboxSpec = Object.freeze({
  name: "comment-inbox",
  states: ["idle", "loading", "ready", "more", "stalled", "marking", "refreshing", "failed"],
  events: ["load", "slow", "more", "refresh", "markAll", "loaded", "failed", "marked"],
  unreachable: [
    ["idle", "slow", "A loading delay starts only with load, which leaves idle"],
    ["idle", "loaded", "Nothing is requested before the first load"],
    ["idle", "failed", "Nothing is requested before the first load"],
    ["idle", "marked", "Nothing is requested before the first load"],
  ],
  cases: {
    "loading/slow": ["current", "stale", "shown"],
    "loading/loaded": ["current", "stale"],
    "loading/failed": ["current", "stale"],
    "more/loaded": ["current", "stale"],
    "more/failed": ["current", "stale"],
    "refreshing/loaded": ["current", "stale"],
    "refreshing/failed": ["current", "stale"],
    "marking/marked": ["current", "stale"],
    "marking/failed": ["current", "stale"],
    "ready/more": ["next", "end"],
    "ready/markAll": ["unread", "none"],
    "stalled/markAll": ["unread", "none"],
  },
  validate: {
    states: {
      idle: state(),
      loading: state("key", "view", "slow"),
      ready: state(...LISTED),
      more: state("key", ...LISTED),
      stalled: state(...LISTED, "message"),
      marking: state("key", ...LISTED),
      refreshing: state("key", ...LISTED),
      failed: state("view", "message", "code"),
    },
    events: {
      load: event("key", "view"),
      slow: event("key"),
      more: event("key"),
      refresh: event("key"),
      markAll: event("key"),
      loaded: event("key", "cursor", "before", "unread", "partial"),
      failed: event("key", "message", "code"),
      marked: event("key"),
    },
    effects: {
      fetch: event("key", "view", "before"),
      wait: event("key"),
      show: event("key", "append"),
      mark: event("key", "through"),
      report: event("message"),
    },
  },
});

/** list_comment_inbox's answer while the deployment has no inbox. */
export const INBOX_UNAVAILABLE = "comment_inbox_unavailable";

export const REJECT = Object.freeze({
  nothingListed: "Nothing is listed yet",
  busy: "A request is already in flight",
  end: "The inbox has no more pages",
  reload: "The first page failed; load it again",
  stale: "A newer request superseded this one",
  idle: "No request is in flight",
  nothingUnread: "Nothing is unread",
  shown: "The loading line already shows",
});

/** The states that list rows. */
const LISTING = new Set(["ready", "more", "stalled", "marking", "refreshing"]);
/** The states with a request in flight under their `key`. */
const IN_FLIGHT = new Set(["loading", "more", "marking", "refreshing"]);

/** @param {InboxState} current @returns {Listed} */
const listed = (current) => {
  const { view, cursor, before, unread, partial } = /** @type {Listed} */ (current);
  return { view, cursor, before, unread, partial };
};

/**
 * @param {InboxState} current
 * @param {InboxEvent} input
 * @returns {InboxStep}
 */
function transition(current, input) {
  if (input.type === "load")
    return {
      state: { name: "loading", key: input.key, view: input.view, slow: false },
      effects: [
        { type: "fetch", key: input.key, view: input.view, before: null },
        { type: "wait", key: input.key },
      ],
    };
  if (input.type === "slow") {
    if (current.name !== "loading") return reject(current, REJECT.idle);
    if (current.key !== input.key) return reject(current, REJECT.stale);
    if (current.slow) return reject(current, REJECT.shown);
    return { state: { ...current, slow: true }, effects: [] };
  }
  if (input.type === "more" || input.type === "refresh" || input.type === "markAll")
    return request(current, input);
  // loaded, failed and marked settle the request under `key`.
  if (!IN_FLIGHT.has(current.name)) return reject(current, REJECT.idle);
  const flying = /** @type {Loading | InFlight} */ (current);
  if (flying.key !== input.key) return reject(current, REJECT.stale);
  if (input.type === "marked") {
    if (current.name !== "marking") return reject(current, REJECT.idle);
    const kept = listed(current);
    return {
      state: { name: "refreshing", key: input.key, ...kept },
      effects: [{ type: "fetch", key: input.key, view: kept.view, before: null }],
    };
  }
  if (input.type === "loaded") {
    const page = {
      cursor: input.cursor,
      before: input.before,
      unread: input.unread,
      partial: input.partial,
    };
    if (current.name === "more")
      return {
        state: {
          name: "ready",
          ...listed(current),
          before: page.before,
          unread: page.unread,
          partial: current.partial || page.partial,
        },
        effects: [{ type: "show", key: input.key, append: true }],
      };
    if (current.name === "marking") return reject(current, REJECT.idle);
    return {
      state: { name: "ready", view: flying.view, ...page },
      effects: [{ type: "show", key: input.key, append: false }],
    };
  }
  // failed
  if (current.name === "more")
    return {
      state: { name: "stalled", ...listed(current), message: input.message },
      effects: [{ type: "report", message: input.message }],
    };
  if (current.name === "marking")
    return {
      state: { name: "ready", ...listed(current) },
      effects: [{ type: "report", message: input.message }],
    };
  return {
    state: { name: "failed", view: flying.view, message: input.message, code: input.code },
    effects: [],
  };
}

/**
 * more, refresh and markAll: a new request from a settled state.
 *
 * @param {InboxState} current
 * @param {{ type: "more" | "refresh" | "markAll", key: string }} input
 * @returns {InboxStep}
 */
function request(current, input) {
  if (current.name === "idle") return reject(current, REJECT.nothingListed);
  if (IN_FLIGHT.has(current.name)) return reject(current, REJECT.busy);
  if (current.name === "failed") {
    if (input.type !== "refresh") return reject(current, REJECT.reload);
    return {
      state: { name: "loading", key: input.key, view: current.view, slow: false },
      effects: [
        { type: "fetch", key: input.key, view: current.view, before: null },
        { type: "wait", key: input.key },
      ],
    };
  }
  if (!LISTING.has(current.name)) return reject(current, REJECT.idle);
  const kept = listed(current);
  if (input.type === "more") {
    if (kept.before === null) return reject(current, REJECT.end);
    return {
      state: { name: "more", key: input.key, ...kept },
      effects: [{ type: "fetch", key: input.key, view: kept.view, before: kept.before }],
    };
  }
  if (input.type === "markAll") {
    if (kept.unread === 0) return reject(current, REJECT.nothingUnread);
    return {
      state: { name: "marking", key: input.key, ...kept },
      effects: [{ type: "mark", key: input.key, through: kept.cursor }],
    };
  }
  return {
    state: { name: "refreshing", key: input.key, ...kept },
    effects: [{ type: "fetch", key: input.key, view: kept.view, before: null }],
  };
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
  return {
    view: current.name === "idle" ? null : /** @type {Listed | Loading | Failed} */ (current).view,
    loading: current.name === "loading",
    slow: current.name === "loading" && current.slow,
    rows,
    refreshing: current.name === "refreshing",
    marking: current.name === "marking",
    loadingMore: current.name === "more",
    stalled: current.name === "stalled",
    failed: current.name === "failed",
    unavailable: current.name === "failed" && current.code === INBOX_UNAVAILABLE,
    canLoadMore: current.name === "ready" && kept?.before !== null,
    unread: kept?.unread ?? 0,
    partial: kept?.partial ?? false,
    canMarkAll: (current.name === "ready" || current.name === "stalled") && (kept?.unread ?? 0) > 0,
  };
}
