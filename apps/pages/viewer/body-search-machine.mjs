/**
 * The library's body-text search (search_pages) as a state machine.
 *
 * The library asks search_pages alongside its title search whenever it lists
 * a non-empty query (Library.jsx). The answer shows as the "In the text"
 * section above the rows (BodySearchSection.jsx). BodySearch (body-search.mjs)
 * interprets this machine and owns the requests.
 *
 * `request` is what one search asks: `{ query, projectId }`, the query
 * non-empty and normalized (normalizePagesQuery). The library's tabs filter
 * an answer by `source` where it shows, so a tab change asks nothing.
 *
 * `answer` is an answer as BodySearch keeps it (bodySearchAnswer): the
 * results with at least one section, `partial`, and `pending`, the count of
 * Pages the account's index is still filling (`indexing.pending`, or 0).
 *
 * `available` says whether search_pages has answered in this tab, so the
 * library may say what body search covers. It starts from the tab's memory
 * (body-search.mjs `BODY_SEARCH_MEMORY`).
 *
 * States:
 * - off: no query.
 * - searching: the request for `request` is in flight under `key`. `answer`
 *   is the answer that showed before it, or null; it stays on screen, marked
 *   stale, until this one settles.
 * - shown: `answer` is search_pages' answer for `request`.
 * - idle: the request for `request` settled with nothing to show: it failed,
 *   or search_pages refused its Project (search_scope_unavailable). The same
 *   request asked again tries again.
 * - unavailable: this deployment has no body search (search_unavailable).
 *   Nothing is asked again for the life of the tab.
 *
 * Events:
 * - query: ask `request` under `key`. A new request supersedes the one in
 *   flight; the request already in flight or shown is not asked again.
 * - answered / outOfScope / unavailable / failed: the request under `key`
 *   settled. A key that no longer matches belongs to a superseded request.
 * - clear: the query is empty, or the library stopped listening.
 *
 * Effects: `fetch` asks search_pages for `request` under `key`; `cancel`
 * aborts the request under `key`; `remember` keeps `available` for the tab.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const only = (value, keys) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};
const isText = (value) => typeof value === "string" && value !== "";
function checkRequest(request) {
  check(request !== null && typeof request === "object", "request must be an object");
  only(request, ["query", "projectId"]);
  check(isText(request.query), "request.query must be a non-empty string");
  check(request.projectId === null || isText(request.projectId), "request.projectId is nullable");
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
  states: ["off", "searching", "shown", "idle", "unavailable"],
  events: ["query", "answered", "outOfScope", "unavailable", "failed", "clear"],
  cases: {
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
      searching(value) {
        state("key", "request", "answer", "available")(value);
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
const sameRequest = (a, b) => a.query === b.query && a.projectId === b.projectId;
const ask = (key, request) => ({ type: "fetch", key, request });
const cancel = (key) => ({ type: "cancel", key });
const searching = (key, request, answer, available) => ({
  name: "searching",
  key,
  request,
  answer,
  available,
});
const SETTLED = new Set(["answered", "outOfScope", "unavailable", "failed"]);

function transition(current, event) {
  const { name } = current;
  if (name === "unavailable") return reject(current, BODY_SEARCH_REJECT.unavailable);
  if (name === "searching") {
    if (SETTLED.has(event.type) && event.key !== current.key)
      return reject(current, BODY_SEARCH_REJECT.superseded);
    const { available } = current;
    switch (event.type) {
      case "query":
        if (sameRequest(event.request, current.request))
          return reject(current, BODY_SEARCH_REJECT.asking);
        return ok(
          searching(event.key, event.request, current.answer, available),
          cancel(current.key),
          ask(event.key, event.request),
        );
      case "answered":
        return ok(
          { name: "shown", request: current.request, answer: event.answer },
          ...(available ? [] : [{ type: "remember", available: true }]),
        );
      case "outOfScope":
      case "failed":
        return ok({ name: "idle", request: current.request, available });
      case "unavailable":
        return ok({ name: "unavailable" }, { type: "remember", available: false });
      case "clear":
        return ok({ name: "off", available }, cancel(current.key));
    }
  }
  if (SETTLED.has(event.type)) return reject(current, BODY_SEARCH_REJECT.noRequest);
  const available = name === "shown" ? true : current.available;
  if (event.type === "clear")
    return name === "off"
      ? reject(current, BODY_SEARCH_REJECT.off)
      : ok({ name: "off", available });
  // query, from off, shown or idle. Shown, the answer stays on screen while
  // the new one is asked for; idle asks the same request again.
  if (name === "shown") {
    if (sameRequest(event.request, current.request))
      return reject(current, BODY_SEARCH_REJECT.shown);
    return ok(
      searching(event.key, event.request, current.answer, available),
      ask(event.key, event.request),
    );
  }
  return ok(searching(event.key, event.request, null, available), ask(event.key, event.request));
}

/** The machine's first state in a tab that remembers `available` (true,
 * false, or null when search_pages has not answered yet). */
export const bodySearchStart = (available = null) =>
  available === false ? { name: "unavailable" } : { name: "off", available: available === true };

export const bodySearchMachine = defineMachine({
  ...bodySearchSpec,
  initial: bodySearchStart(),
  transition,
});
