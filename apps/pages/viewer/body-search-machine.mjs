// @ts-check
/**
 * The library's body-text search (search_pages) as a state machine.
 *
 * The library asks search_pages alongside its title search whenever it lists
 * a non-empty query (Library.jsx). The answer shows as the "In the text"
 * section above the rows (BodySearchSection.jsx). BodySearch (body-search.mjs)
 * interprets this machine for the account the library shows and owns the
 * requests.
 *
 * `request` is what one search asks: `{ query, projectId, access }`, the
 * query non-empty and normalized (normalizePagesQuery), `access` the tab's
 * list_pages `access` (null, "owned" or "shared"). A tab change is a new
 * request.
 *
 * `answer` is an answer as BodySearch keeps it (bodySearchAnswer): the
 * results with at least one section, `partial`, and `pending`, the count of
 * Pages the account's index is still filling (`indexing.pending`, or 0).
 *
 * `available` says whether search_pages has answered for this account, so
 * the library may say what body search covers. It starts from the tab's
 * memory (body-search-loader.mjs `BODY_SEARCH_MEMORY`). While it is false the tab
 * doesn't know whether the deployment has body search: at most one request
 * is in flight, and a newer query waits for it rather than aborting it, so a
 * deployment without body search sees one request.
 *
 * States:
 * - off: no query.
 * - checking: availability is unknown and the request for `request` is in
 *   flight under `key`. `wanted` is what the library lists now: `{ key,
 *   request }`, the request in flight or a newer one waiting for this
 *   answer, or null when the box was cleared. Nothing shows.
 * - searching: search is available and the request for `request` is in
 *   flight under `key`. `answer` is the answer that showed before it, or
 *   null; it stays on screen, marked stale, until this one settles.
 * - shown: `answer` is search_pages' answer for `request`.
 * - idle: the request for `request` settled with nothing to show: it failed,
 *   or search_pages refused its Project (search_scope_unavailable). The same
 *   request asked again tries again.
 * - unavailable: this deployment has no body search (search_unavailable).
 *   Nothing is asked until a reset.
 *
 * Events:
 * - query: the library lists `request`; `key` names its fetch. Searching, a
 *   new request supersedes the one in flight; checking, it waits.
 * - answered / outOfScope / unavailable / failed: the request under `key`
 *   settled. A key that no longer matches belongs to a superseded request.
 *   Only an unavailable answer says the deployment has no body search; a
 *   failure or a scope refusal leaves availability unknown.
 * - clear: the query is empty.
 * - reset: start over for an account the tab remembers as `available`
 *   (true, false, or null): the library's account changed, or it stopped
 *   listening. The request in flight is abandoned.
 *
 * Effects: `fetch` asks search_pages for `request` under `key`; `cancel`
 * aborts the request under `key`; `remember` keeps `available` for the
 * account.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {{ query: string; projectId: string | null; access: "owned" | "shared" | null }} BodySearchRequest
 * @typedef {{ sections: unknown[]; [key: string]: unknown }} BodySearchResultItem
 * @typedef {{ results: BodySearchResultItem[]; partial: boolean; pending: number }} BodySearchAnswer
 * @typedef {{ key: string; request: BodySearchRequest }} BodySearchWanted
 * @typedef {
 *   | { name: "off"; available: boolean }
 *   | { name: "checking"; key: string; request: BodySearchRequest; wanted: BodySearchWanted | null }
 *   | { name: "searching"; key: string; request: BodySearchRequest; answer: BodySearchAnswer | null }
 *   | { name: "shown"; request: BodySearchRequest; answer: BodySearchAnswer }
 *   | { name: "idle"; request: BodySearchRequest; available: boolean }
 *   | { name: "unavailable" }
 * } BodySearchState
 * @typedef {
 *   | { type: "query"; key: string; request: BodySearchRequest }
 *   | { type: "answered"; key: string; answer: BodySearchAnswer }
 *   | { type: "outOfScope"; key: string }
 *   | { type: "unavailable"; key: string }
 *   | { type: "failed"; key: string }
 *   | { type: "clear" }
 *   | { type: "reset"; available: boolean | null }
 * } BodySearchEvent
 * @typedef {
 *   | { type: "fetch"; key: string; request: BodySearchRequest }
 *   | { type: "cancel"; key: string }
 *   | { type: "remember"; available: boolean }
 * } BodySearchEffect
 */

/**
 * @param {boolean} condition
 * @param {string} message
 */
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
/**
 * @param {Record<string, unknown>} value
 * @param {readonly string[]} keys
 */
const only = (value, keys) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};
/** @param {unknown} value */
const isText = (value) => typeof value === "string" && value !== "";
/** @type {readonly (string | null)[]} */
const ACCESS = [null, "owned", "shared"];
/** @param {unknown} request */
function checkRequest(request) {
  check(request !== null && typeof request === "object", "request must be an object");
  const obj = /** @type {Record<string, unknown>} */ (request);
  only(obj, ["query", "projectId", "access"]);
  check(isText(obj.query), "request.query must be a non-empty string");
  check(obj.projectId === null || isText(obj.projectId), "request.projectId is nullable");
  check(
    obj.access === null || (typeof obj.access === "string" && ACCESS.includes(obj.access)),
    "request.access is null, owned or shared",
  );
}
/** @param {unknown} answer */
function checkAnswer(answer) {
  check(answer !== null && typeof answer === "object", "answer must be an object");
  const obj = /** @type {Record<string, unknown>} */ (answer);
  only(obj, ["results", "partial", "pending"]);
  check(Array.isArray(obj.results), "answer.results must be an array");
  for (const result of /** @type {unknown[]} */ (obj.results)) {
    const rec =
      result !== null && typeof result === "object"
        ? /** @type {Record<string, unknown>} */ (result)
        : null;
    check(Array.isArray(rec?.sections) && rec.sections.length > 0, "results have sections");
  }
  check(typeof obj.partial === "boolean", "answer.partial must be a boolean");
  check(
    typeof obj.pending === "number" && Number.isSafeInteger(obj.pending) && obj.pending >= 0,
    "answer.pending counts",
  );
}
/**
 * @param {string} head
 * @param {readonly string[]} keys
 */
const fields = (head, keys) => /** @param {Record<string, unknown>} value */ (value) => {
  only(value, [head, ...keys]);
  if (keys.includes("key")) check(isText(value.key), "key is required");
  if (keys.includes("request")) checkRequest(value.request);
  if (keys.includes("available"))
    check(typeof value.available === "boolean", "available must be a boolean");
};
/** @param {...string} keys */
const state = (...keys) => fields("name", keys);
/** @param {...string} keys */
const event = (...keys) => fields("type", keys);
/** @param {...string} keys */
const effect = (...keys) => fields("type", keys);

export const bodySearchSpec = Object.freeze({
  name: "body-search",
  states: ["off", "checking", "searching", "shown", "idle", "unavailable"],
  events: ["query", "answered", "outOfScope", "unavailable", "failed", "clear", "reset"],
  cases: {
    "off/query": ["known", "unknown"],
    "idle/query": ["known", "unknown"],
    "checking/query": ["new", "inFlight", "same"],
    "checking/answered": ["current", "cleared", "newer", "superseded"],
    "checking/outOfScope": ["current", "cleared", "newer", "superseded"],
    "checking/failed": ["current", "cleared", "newer", "superseded"],
    "checking/unavailable": ["current", "superseded"],
    "checking/clear": ["wanted", "cleared"],
    "searching/query": ["new", "same"],
    "searching/answered": ["current", "superseded"],
    "searching/outOfScope": ["current", "superseded"],
    "searching/unavailable": ["current", "superseded"],
    "searching/failed": ["current", "superseded"],
    "shown/query": ["new", "same"],
  },
  validate: {
    states: {
      off: state("available"),
      /** @param {Record<string, unknown>} value */
      checking(value) {
        state("key", "request", "wanted")(value);
        if (value.wanted === null) return;
        check(typeof value.wanted === "object", "wanted is an object or null");
        const wanted = /** @type {Record<string, unknown>} */ (value.wanted);
        only(wanted, ["key", "request"]);
        check(isText(wanted.key), "wanted.key is required");
        checkRequest(wanted.request);
      },
      /** @param {Record<string, unknown>} value */
      searching(value) {
        state("key", "request", "answer")(value);
        if (value.answer !== null) checkAnswer(value.answer);
      },
      /** @param {Record<string, unknown>} value */
      shown(value) {
        state("request", "answer")(value);
        checkAnswer(value.answer);
      },
      idle: state("request", "available"),
      unavailable: state(),
    },
    events: {
      query: event("key", "request"),
      /** @param {Record<string, unknown>} value */
      answered(value) {
        event("key", "answer")(value);
        checkAnswer(value.answer);
      },
      outOfScope: event("key"),
      unavailable: event("key"),
      failed: event("key"),
      clear: event(),
      /** @param {Record<string, unknown>} value */
      reset(value) {
        only(value, ["type", "available"]);
        check(
          value.available === true || value.available === false || value.available === null,
          "available is a boolean or null",
        );
      },
    },
    effects: {
      fetch: effect("key", "request"),
      cancel: effect("key"),
      remember: effect("available"),
    },
  },
});

export const BODY_SEARCH_REJECT = Object.freeze({
  noRequest: "No search is in flight",
  superseded: "A newer search superseded this one",
  asking: "That search is already in flight",
  shown: "That search already shows",
  off: "There is no query to clear",
  unavailable: "This deployment has no body search",
});

/**
 * @param {BodySearchState} next
 * @param {...BodySearchEffect} effects
 * @returns {import("../shared/machine.mjs").TransitionResult<BodySearchState, BodySearchEffect>}
 */
const ok = (next, ...effects) => ({ state: next, effects });
/**
 * @param {BodySearchRequest} a
 * @param {BodySearchRequest} b
 */
const sameRequest = (a, b) =>
  a.query === b.query && a.projectId === b.projectId && a.access === b.access;
/**
 * @param {string} key
 * @param {BodySearchRequest} request
 * @returns {BodySearchEffect}
 */
const ask = (key, request) => ({ type: "fetch", key, request });
/**
 * @param {string} key
 * @returns {BodySearchEffect}
 */
const cancel = (key) => ({ type: "cancel", key });
/**
 * @param {boolean} available
 * @returns {BodySearchEffect}
 */
const remember = (available) => ({ type: "remember", available });
/**
 * @param {boolean} available
 * @returns {BodySearchState}
 */
const off = (available) => ({ name: "off", available });
/**
 * @param {string} key
 * @param {BodySearchRequest} request
 * @param {BodySearchWanted | null} wanted
 * @returns {BodySearchState}
 */
const checking = (key, request, wanted) => ({ name: "checking", key, request, wanted });
/**
 * @param {string} key
 * @param {BodySearchRequest} request
 * @param {BodySearchAnswer | null} answer
 * @returns {BodySearchState}
 */
const searching = (key, request, answer) => ({ name: "searching", key, request, answer });

/** The machine's first state for an account the tab remembers as
 * `available` (true, false, or null when search_pages has not answered).
 * @param {boolean | null} [available]
 * @returns {BodySearchState} */
export const bodySearchStart = (available = null) =>
  available === false ? { name: "unavailable" } : off(available === true);

/**
 * @param {Extract<BodySearchState, { name: "checking" }>} current
 * @param {Exclude<BodySearchEvent, { type: "reset" }>} event
 * @returns {import("../shared/machine.mjs").TransitionResult<BodySearchState, BodySearchEffect>}
 */
function whileChecking(current, event) {
  const { key, request, wanted } = current;
  switch (event.type) {
    case "query":
      if (wanted && sameRequest(event.request, wanted.request))
        return reject(current, BODY_SEARCH_REJECT.asking);
      // Back to the request in flight: its answer is the one to show.
      if (sameRequest(event.request, request)) return ok(checking(key, request, { key, request }));
      return ok(checking(key, request, { key: event.key, request: event.request }));
    case "clear":
      if (!wanted) return reject(current, BODY_SEARCH_REJECT.off);
      return ok(checking(key, request, null));
    case "unavailable":
      return ok({ name: "unavailable" }, remember(false));
    case "answered":
      if (!wanted) return ok(off(true), remember(true));
      if (wanted.key === key)
        return ok({ name: "shown", request, answer: event.answer }, remember(true));
      // Search exists, and this answer is for a query no longer listed.
      return ok(
        searching(wanted.key, wanted.request, null),
        remember(true),
        ask(wanted.key, wanted.request),
      );
    case "outOfScope":
    case "failed":
      // Still unknown: the newest query is asked, still alone.
      if (!wanted) return ok(off(false));
      if (wanted.key === key) return ok({ name: "idle", request, available: false });
      return ok(checking(wanted.key, wanted.request, wanted), ask(wanted.key, wanted.request));
  }
  throw new Error(`unknown event ${/** @type {{ type?: unknown }} */ (event).type}`);
}

/**
 * @param {Extract<BodySearchState, { name: "searching" }>} current
 * @param {Exclude<BodySearchEvent, { type: "reset" }>} event
 * @returns {import("../shared/machine.mjs").TransitionResult<BodySearchState, BodySearchEffect>}
 */
function whileSearching(current, event) {
  switch (event.type) {
    case "query":
      if (sameRequest(event.request, current.request))
        return reject(current, BODY_SEARCH_REJECT.asking);
      return ok(
        searching(event.key, event.request, current.answer),
        cancel(current.key),
        ask(event.key, event.request),
      );
    case "answered":
      return ok({ name: "shown", request: current.request, answer: event.answer });
    case "outOfScope":
    case "failed":
      return ok({ name: "idle", request: current.request, available: true });
    case "unavailable":
      return ok({ name: "unavailable" }, remember(false));
    case "clear":
      return ok(off(true), cancel(current.key));
  }
  throw new Error(`unknown event ${/** @type {{ type?: unknown }} */ (event).type}`);
}

/**
 * @param {BodySearchState} current
 * @param {BodySearchEvent} event
 * @returns {import("../shared/machine.mjs").TransitionResult<BodySearchState, BodySearchEffect>}
 */
function transition(current, event) {
  if (event.type === "reset")
    return ok(
      bodySearchStart(event.available),
      ...(current.name === "checking" || current.name === "searching" ? [cancel(current.key)] : []),
    );
  if (current.name === "unavailable") return reject(current, BODY_SEARCH_REJECT.unavailable);
  if (current.name === "checking" || current.name === "searching") {
    if (
      (event.type === "answered" ||
        event.type === "outOfScope" ||
        event.type === "unavailable" ||
        event.type === "failed") &&
      event.key !== current.key
    )
      return reject(current, BODY_SEARCH_REJECT.superseded);
    return current.name === "checking"
      ? whileChecking(current, event)
      : whileSearching(current, event);
  }
  if (
    event.type === "answered" ||
    event.type === "outOfScope" ||
    event.type === "unavailable" ||
    event.type === "failed"
  )
    return reject(current, BODY_SEARCH_REJECT.noRequest);
  const available = current.name === "shown" ? true : current.available;
  if (event.type === "clear")
    return current.name === "off" ? reject(current, BODY_SEARCH_REJECT.off) : ok(off(available));
  // query, from off, shown or idle. Shown, the answer stays on screen while
  // the new one is asked for; idle asks the same request again.
  const { key, request } = event;
  if (current.name === "shown") {
    if (sameRequest(request, current.request)) return reject(current, BODY_SEARCH_REJECT.shown);
    return ok(searching(key, request, current.answer), ask(key, request));
  }
  return available
    ? ok(searching(key, request, null), ask(key, request))
    : ok(checking(key, request, { key, request }), ask(key, request));
}

export const bodySearchMachine = defineMachine({
  ...bodySearchSpec,
  initial: bodySearchStart(),
  transition,
});
