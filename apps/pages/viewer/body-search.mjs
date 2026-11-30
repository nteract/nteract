// Interprets body-search-machine.mjs for the Pages library: search_pages
// asked beside the title search, and what the "In the text" section shows.
//
// Library.jsx hands `show` every request its listing lists (the listing's own
// debounce, so both searches run in step) and reads the store. One request
// is in flight at a time. Once search is known to exist, a newer one aborts
// it through its AbortSignal; before that, the newer one waits (the
// machine's `checking` state). An answer for a superseded key never reaches
// the store.
//
// BodySearch is bound to the account the library shows (`bind`), as the
// card loader is (page-cards.mjs). It asks nothing without one, and an
// answer whose `principal` names anyone else, or no one, counts as a
// failure: none of its text reaches the store. Another account starts over
// from that account's memory.
//
// A deployment without body search answers search_unavailable once; the tab
// remembers it for the account (BODY_SEARCH_MEMORY) and never asks for it
// again, so the library looks and requests exactly as it does without this
// module. Any other failure shows nothing: the title search is the primary
// result.
import { bodySearchMachine, bodySearchStart } from "./body-search-machine.mjs";
import { Store } from "./store.mjs";
import { libraryRequest, pagePath } from "../shared/routes.mjs";

/** Results one library search asks for. */
export const BODY_SEARCH_LIMIT = 10;
/** Sections a result shows, search_pages' own most. */
export const BODY_SEARCH_SECTIONS = 3;
/** search_pages' code when the deployment has no body search. */
export const SEARCH_UNAVAILABLE = "search_unavailable";
/** search_pages' code for a Project the caller doesn't own. */
export const SEARCH_SCOPE_UNAVAILABLE = "search_scope_unavailable";

/** What this tab knows about search_pages, by the principal it was learned
 * for: true once it answered that account, false once it refused as
 * unavailable, absent before either. The key is the account because an
 * answer is the account's own, so another account in the tab starts
 * unknown. One per tab, like the listing cache; every library mount reads
 * it. */
export const BODY_SEARCH_MEMORY = new Map();

const isText = (value) => typeof value === "string";
/** Whether `id` is a Page ID a link can carry (pagePath's rule). */
function isPageId(id) {
  try {
    pagePath(id);
    return true;
  } catch {
    return false;
  }
}

/** One section as the section draws it, or null when it can't be drawn. */
function sectionOf(section) {
  if (!section || typeof section !== "object") return null;
  const snippet = section.snippet;
  if (!snippet || !isText(snippet.text) || !snippet.text) return null;
  // search_pages' `heading_path` names the heading's ancestors; the trail a
  // match shows ends with the heading itself.
  const path = Array.isArray(section.heading_path) ? section.heading_path : [];
  return {
    anchor: isText(section.anchor) && section.anchor ? section.anchor : null,
    trail: [...path, section.heading].filter((part) => isText(part) && part.trim()),
    snippet: {
      text: snippet.text,
      marks: Array.isArray(snippet.marks)
        ? snippet.marks.filter(
            (mark) =>
              Array.isArray(mark) &&
              mark.length === 2 &&
              Number.isSafeInteger(mark[0]) &&
              Number.isSafeInteger(mark[1]),
          )
        : [],
    },
  };
}

/**
 * A search_pages answer as the machine keeps it: `{ results, partial,
 * pending }`. Only results with a section stay; a title-only match is the
 * title listing's to show. A result the library can't link is dropped. An
 * answer without a results array is null, which counts as a failure.
 */
export function bodySearchAnswer(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.results)) return null;
  const results = [];
  for (const result of raw.results) {
    if (!result || typeof result !== "object" || !isPageId(result.page_id)) continue;
    const sections = (Array.isArray(result.sections) ? result.sections : [])
      .map(sectionOf)
      .filter(Boolean)
      .slice(0, BODY_SEARCH_SECTIONS);
    if (!sections.length) continue;
    results.push({
      page_id: result.page_id,
      title: isText(result.title) ? result.title : "",
      source: result.source === "shared" ? "shared" : "owned",
      content_updated_at: isText(result.content_updated_at) ? result.content_updated_at : null,
      sections,
    });
  }
  const pending = raw.indexing?.pending;
  return {
    results,
    partial: raw.partial === true,
    pending: Number.isSafeInteger(pending) && pending > 0 ? pending : 0,
  };
}

/** What a library request asks search_pages: its query, Project and tab
 * (`access`). Null for no query, and for the shared tab in a Project, which
 * holds no shared Pages. */
export function bodySearchRequest(params) {
  if (params?.access === "shared" && params?.projectId) return null;
  const { query, projectId, access } = libraryRequest(params);
  return query ? { query, projectId, access } : null;
}

/**
 * What the library shows of the machine's `state` under tab `access`
 * (list_pages' `access`: null, "owned" or "shared"):
 * - `section`: the "In the text" section's results, filtered to `access`
 *   (the request asks the server for the tab's source; the filter keeps a
 *   server that ignores it, and a stale answer from another tab, in step),
 *   `pending`, `partial` and `stale`, or null when there is none to draw.
 *   A section with no results still draws while it has a status line.
 * - `available`: whether search_pages has answered for this account, so the
 *   library may say what search covers.
 */
export function bodySearchView(state, access = null) {
  const answer = state.name === "shown" || state.name === "searching" ? state.answer : null;
  const available =
    state.name === "shown" || state.name === "searching" || state.available === true;
  if (!answer) return { section: null, available };
  const results = access
    ? answer.results.filter((result) => result.source === access)
    : answer.results;
  const shows = results.length > 0 || answer.pending > 0 || answer.partial;
  return {
    section: shows
      ? {
          results,
          pending: answer.pending,
          partial: answer.partial,
          stale: state.name === "searching",
        }
      : null,
    available,
  };
}

export class BodySearch {
  store;
  #call;
  #memory;
  #newKey;
  #limit;
  #controllers = new Map();
  #connected = false;
  #principal;
  /** The library request last shown while connected, asked again when the
   * account becomes known. */
  #params = null;
  /**
   * - call(operation, args, { signal }): the viewer's `tool` (request.mjs).
   *   A refusal carries `status` and `code`.
   * - memory: the tab's BODY_SEARCH_MEMORY, which `remember` writes for the
   *   bound account.
   * - principal: the account the library shows, or null while unknown.
   */
  constructor(
    { call, memory = BODY_SEARCH_MEMORY, principal = null },
    { newKey = () => crypto.randomUUID(), limit = BODY_SEARCH_LIMIT } = {},
  ) {
    this.#call = call;
    this.#memory = memory;
    this.#newKey = newKey;
    this.#limit = limit;
    this.#principal = principal;
    this.store = new Store(bodySearchStart(this.#remembered()));
  }
  /** The account the section searches for. */
  get principal() {
    return this.#principal;
  }
  /** Ask while connected. Returns the disconnect, for a React effect's
   * cleanup: it aborts the request in flight and clears the section, so a
   * reply after the screen is gone never reaches the store. */
  connect() {
    this.#connected = true;
    return () => {
      this.#dispatch({ type: "reset", available: this.#remembered() });
      this.#connected = false;
      this.#params = null;
    };
  }
  snapshot() {
    return this.store.snapshot();
  }
  /** Search for the account the library shows now. Another account clears
   * the section at once, abandons the request in flight, and asks the
   * current request again for the new account. Returns whether it changed. */
  bind(principal) {
    const next = principal || null;
    if (next === this.#principal) return false;
    this.#principal = next;
    this.#dispatch({ type: "reset", available: this.#remembered() });
    if (this.#params) this.show(this.#params);
    return true;
  }
  /** Search for what library request `params` lists: its query in its
   * Project and tab. An empty query clears the section. Nothing is asked
   * until the account is known. */
  show(params) {
    if (!this.#connected) return false;
    this.#params = params;
    if (!this.#principal) return false;
    const request = bodySearchRequest(params);
    return this.#dispatch(
      request ? { type: "query", key: this.#newKey(), request } : { type: "clear" },
    );
  }
  /** What the tab knows about search_pages for the bound account. */
  #remembered() {
    return this.#principal ? (this.#memory.get(this.#principal) ?? null) : null;
  }
  #dispatch(event) {
    const result = bodySearchMachine.step(this.snapshot(), event);
    if (result.rejected) return false;
    this.store.update(() => result.state);
    for (const effect of result.effects) this.#run(effect);
    return true;
  }
  #run(effect) {
    switch (effect.type) {
      case "fetch":
        return this.#ask(effect);
      case "cancel": {
        this.#controllers.get(effect.key)?.abort();
        this.#controllers.delete(effect.key);
        return;
      }
      case "remember":
        this.#memory.set(this.#principal, effect.available);
        return;
    }
    throw new Error(`unknown effect ${effect.type}`);
  }
  #ask({ key, request }) {
    const principal = this.#principal;
    const controller = new AbortController();
    this.#controllers.set(key, controller);
    const { signal } = controller;
    let pending;
    try {
      pending = this.#call(
        "search_pages",
        {
          query: request.query,
          limit: this.#limit,
          ...(request.projectId ? { project_id: request.projectId } : {}),
          ...(request.access ? { access: request.access } : {}),
        },
        { signal },
      );
    } catch (error) {
      pending = Promise.reject(error);
    }
    Promise.resolve(pending).then(
      (raw) => {
        if (signal.aborted) return;
        this.#controllers.delete(key);
        // Another account's answer, or one that names none, is never kept.
        const answer = raw?.principal === principal ? bodySearchAnswer(raw) : null;
        this.#dispatch(answer ? { type: "answered", key, answer } : { type: "failed", key });
      },
      (error) => {
        if (signal.aborted) return;
        this.#controllers.delete(key);
        this.#dispatch({ type: refusal(error), key });
      },
    );
  }
}

/** The event a failed search_pages call settles as. */
function refusal(error) {
  if (error?.status !== 404) return "failed";
  if (error.code === SEARCH_UNAVAILABLE) return "unavailable";
  if (error.code === SEARCH_SCOPE_UNAVAILABLE) return "outOfScope";
  return "failed";
}
