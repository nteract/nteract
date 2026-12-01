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

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const only = (value, keys) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};
const isText = (value) => typeof value === "string" && value !== "";
const ACCESS = [null, "owned", "shared"];
function checkRequest(request) {
  check(request !== null && typeof request === "object", "request must be an object");
  only(request, ["query", "projectId", "access"]);
  check(isText(request.query), "request.query must be a non-empty string");
  check(request.projectId === null || isText(request.projectId), "request.projectId is nullable");
  check(ACCESS.includes(request.access), "request.access is null, owned or shared");
}
function checkAnswer(answer) {
  check(answer !== null && typeof answer === "object", "answer must be an object");
  only(answer, ["results", "partial", "pending"]);
  check(Array.isArray(answer.results), "answer.results must be an array");
  for (const result of answer.results)
    check(Array.isArray(result?.sections) && result.sections.length > 0, "results have sections");
  check(typeof answer.partial === "boolean", "answer.partial must be a boolean");
  check(Number.isSafeInteger(answer.pending) && answer.pending >= 0, "answer.pending counts");
}
const fields = (head, keys) => (value) => {
  only(value, [head, ...keys]);
  if (keys.includes("key")) check(isText(value.key), "key is required");
  if (keys.includes("request")) checkRequest(value.request);
  if (keys.includes("available"))
    check(typeof value.available === "boolean", "available must be a boolean");
};
const state = (...keys) => fields("name", keys);
const event = (...keys) => fields("type", keys);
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
      checking(value) {
        state("key", "request", "wanted")(value);
        if (value.wanted === null) return;
        check(typeof value.wanted === "object", "wanted is an object or null");
        only(value.wanted, ["key", "request"]);
        check(isText(value.wanted.key), "wanted.key is required");
        checkRequest(value.wanted.request);
      },
      searching(value) {
        state("key", "request", "answer")(value);
        if (value.answer !== null) checkAnswer(value.answer);
      },
      shown(value) {
        state("request", "answer")(value);
        checkAnswer(value.answer);
      },
      idle: state("request", "available"),
      unavailable: state(),
    },
    events: {
      query: event("key", "request"),
      answered(value) {
        event("key", "answer")(value);
        checkAnswer(value.answer);
      },
      outOfScope: event("key"),
      unavailable: event("key"),
      failed: event("key"),
      clear: event(),
      reset(value) {
        only(value, ["type", "available"]);
        check([true, false, null].includes(value.available), "available is a boolean or null");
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

const ok = (next, ...effects) => ({ state: next, effects });
const sameRequest = (a, b) =>
  a.query === b.query && a.projectId === b.projectId && a.access === b.access;
const ask = (key, request) => ({ type: "fetch", key, request });
const cancel = (key) => ({ type: "cancel", key });
const remember = (available) => ({ type: "remember", available });
const off = (available) => ({ name: "off", available });
const checking = (key, request, wanted) => ({ name: "checking", key, request, wanted });
const searching = (key, request, answer) => ({ name: "searching", key, request, answer });
const SETTLED = new Set(["answered", "outOfScope", "unavailable", "failed"]);
const IN_FLIGHT = new Set(["checking", "searching"]);

/** The machine's first state for an account the tab remembers as
 * `available` (true, false, or null when search_pages has not answered). */
export const bodySearchStart = (available = null) =>
  available === false ? { name: "unavailable" } : off(available === true);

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
}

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
}

function transition(current, event) {
  const { name } = current;
  if (event.type === "reset")
    return ok(
      bodySearchStart(event.available),
      ...(IN_FLIGHT.has(name) ? [cancel(current.key)] : []),
    );
  if (name === "unavailable") return reject(current, BODY_SEARCH_REJECT.unavailable);
  if (IN_FLIGHT.has(name)) {
    if (SETTLED.has(event.type) && event.key !== current.key)
      return reject(current, BODY_SEARCH_REJECT.superseded);
    return name === "checking" ? whileChecking(current, event) : whileSearching(current, event);
  }
  if (SETTLED.has(event.type)) return reject(current, BODY_SEARCH_REJECT.noRequest);
  const available = name === "shown" ? true : current.available;
  if (event.type === "clear")
    return name === "off" ? reject(current, BODY_SEARCH_REJECT.off) : ok(off(available));
  // query, from off, shown or idle. Shown, the answer stays on screen while
  // the new one is asked for; idle asks the same request again.
  const { key, request } = event;
  if (name === "shown") {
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
