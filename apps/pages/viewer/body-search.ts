// Interprets body-search-machine.ts for the Pages library: search_pages
// asked beside the title search, and what the "In the text" section shows.
//
// This module loads with the body-search chunk (body-search-chunk.ts) on
// the library's first listed query. From then on BodySearchLoader hands
// `show` every request the library's listing lists (the listing's own
// debounce, so both searches run in step), and the library reads the store.
// One request is in flight at a time. Once search is known to exist, a newer
// one aborts it through its AbortSignal; before that, the newer one waits
// (the machine's `checking` state). An answer for a superseded key never
// reaches the store.
//
// BodySearch is bound to the account the library shows (`bind`), as the
// card loader is (page-cards.ts). It asks nothing without one, and an
// answer whose `principal` names anyone else, or no one, counts as a
// failure: none of its text reaches the store. Another account starts over
// from that account's memory.
//
// A deployment without body search answers search_unavailable once; the tab
// remembers it for the account (BODY_SEARCH_MEMORY, body-search-loader.ts)
// and never asks for it again, so the library looks and requests exactly as
// it does without this module. Any other failure shows nothing: the title
// search is the primary result.
import { bodySearchMachine, bodySearchStart } from "./body-search-machine.ts";
import { BODY_SEARCH_MEMORY } from "./body-search-loader.ts";
import { Store } from "./store.ts";
import { NO_PROJECT, hasSearchableChar, libraryRequest, pagePath } from "../shared/routes.ts";

export type LibraryAccess = import("../shared/routes.ts").LibraryAccess;
export type LibraryViewInput = import("../shared/routes.ts").LibraryViewInput;
export type BodySearchRequest = import("./body-search-machine.ts").BodySearchRequest;
export type BodySearchState = import("./body-search-machine.ts").BodySearchState;
export type BodySearchEvent = import("./body-search-machine.ts").BodySearchEvent;
export type BodySearchEffect = import("./body-search-machine.ts").BodySearchEffect;
export type BodySearchAnswer = import("./body-search-machine.ts").BodySearchAnswer;
export type BodySearchSectionMatch = {
  anchor: string | null;
  trail: string[];
  snippet: { text: string; marks: [number, number][] };
};
export type BodySearchResult = {
  page_id: string;
  title: string;
  source: "owned" | "shared";
  content_updated_at: string | null;
  sections: BodySearchSectionMatch[];
};
export type ParsedBodySearchAnswer = {
  results: BodySearchResult[];
  partial: boolean;
  pending: number;
};
export type BodySearchView = {
  section: {
    results: import("./body-search-machine.ts").BodySearchResultItem[];
    pending: number;
    partial: boolean;
    stale: boolean;
  } | null;
  available: boolean;
};
export type BodySearchCaller = (
  operation: string,
  args?: Record<string, unknown>,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

/** Results one library search asks for. */
export const BODY_SEARCH_LIMIT = 10;
/** Sections a result shows, search_pages' own most. */
export const BODY_SEARCH_SECTIONS = 3;
/** search_pages' code when the deployment has no body search. */
export const SEARCH_UNAVAILABLE = "search_unavailable";
/** search_pages' code for a Project the caller doesn't own. */
export const SEARCH_SCOPE_UNAVAILABLE = "search_scope_unavailable";

const isText = (value: unknown): value is string => typeof value === "string";
/**
 * Whether `id` is a Page ID a link can carry (pagePath's rule).
 */
function isPageId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  try {
    pagePath(id);
    return true;
  } catch {
    return false;
  }
}

/**
 * One section as the section draws it, or null when it can't be drawn.
 */
function sectionOf(section: unknown): BodySearchSectionMatch | null {
  if (!section || typeof section !== "object") return null;
  const record = section as Record<string, unknown>;
  const rawSnippet =
    record.snippet && typeof record.snippet === "object"
      ? (record.snippet as Record<string, unknown>)
      : null;
  if (!rawSnippet || !isText(rawSnippet.text) || !rawSnippet.text) return null;
  // search_pages' `heading_path` names the heading's ancestors; the trail a
  // match shows ends with the heading itself.
  const path = Array.isArray(record.heading_path) ? record.heading_path : [];
  const trail = [...path, record.heading].filter(
    (part): part is string => isText(part) && Boolean(part.trim()),
  );
  const marks = Array.isArray(rawSnippet.marks)
    ? rawSnippet.marks.filter(
        (mark): mark is [number, number] =>
          Array.isArray(mark) &&
          mark.length === 2 &&
          typeof mark[0] === "number" &&
          typeof mark[1] === "number" &&
          Number.isSafeInteger(mark[0]) &&
          Number.isSafeInteger(mark[1]),
      )
    : [];
  return {
    anchor: isText(record.anchor) && record.anchor ? record.anchor : null,
    trail,
    snippet: {
      text: rawSnippet.text,
      marks,
    },
  };
}

/**
 * A search_pages answer as the machine keeps it: `{ results, partial,
 * pending }`. Only results with a section stay; a title-only match is the
 * title listing's to show. A result the library can't link is dropped. An
 * answer without a results array is null, which counts as a failure.
 */
export function bodySearchAnswer(raw: unknown): ParsedBodySearchAnswer | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.results)) return null;

  const results: BodySearchResult[] = [];
  for (const item of record.results) {
    if (!item || typeof item !== "object") continue;
    const result = item as Record<string, unknown>;
    if (!isPageId(result.page_id)) continue;
    const sections = (Array.isArray(result.sections) ? result.sections : [])
      .map(sectionOf)
      .filter((s): s is BodySearchSectionMatch => Boolean(s))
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
  const indexing =
    record.indexing && typeof record.indexing === "object"
      ? (record.indexing as Record<string, unknown>)
      : null;
  const pending = indexing?.pending;
  return {
    results,
    partial: record.partial === true,
    pending:
      typeof pending === "number" && Number.isSafeInteger(pending) && pending > 0 ? pending : 0,
  };
}

/**
 * What a library request asks search_pages: its query, Project and tab
 * (`access`). Null for no query, and for the shared tab in a Project, which
 * holds no shared Pages.
 */
export function bodySearchRequest(
  params: LibraryViewInput | null | undefined,
): BodySearchRequest | null {
  if (params?.access === "shared" && params?.projectId) return null;
  const { query, projectId, access } = libraryRequest(params);
  return query && hasSearchableChar(query) ? { query, projectId, access } : null;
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
 *   library can identify a completed body search.
 */
export function bodySearchView(
  state: BodySearchState,
  access: LibraryAccess = null,
): BodySearchView {
  const answer = state.name === "shown" || state.name === "searching" ? state.answer : null;
  const available =
    state.name === "shown" ||
    state.name === "searching" ||
    ((state.name === "off" || state.name === "idle") && state.available === true);
  if (!answer) return { section: null, available };
  const results = access
    ? answer.results.filter(
        (result: import("./body-search-machine.ts").BodySearchResultItem) =>
          result.source === access,
      )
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
  store: Store<BodySearchState>;

  #call: BodySearchCaller;

  #memory: Map<string, boolean>;

  #newKey: () => string;

  #limit: number;

  #controllers: Map<string, AbortController> = new Map();
  #connected = false;

  #principal: string | null;
  /**
   * The library request last shown while connected, asked again when the
   *  account becomes known.
   */
  #params: LibraryViewInput | null = null;
  /**
   * - call(operation, args, { signal }): the viewer's `tool` (request.ts).
   *   A refusal carries `status` and `code`.
   * - memory: the tab's BODY_SEARCH_MEMORY, which `remember` writes for the
   *   bound account.
   * - principal: the account the library shows, or null while unknown.
   */
  constructor(
    {
      call,
      memory = BODY_SEARCH_MEMORY,
      principal = null,
    }: {
      call: BodySearchCaller;
      memory?: Map<string, boolean>;
      principal?: string | null;
    },
    {
      newKey = () => crypto.randomUUID(),
      limit = BODY_SEARCH_LIMIT,
    }: { newKey?: () => string; limit?: number } = {},
  ) {
    this.#call = call;
    this.#memory = memory;
    this.#newKey = newKey;
    this.#limit = limit;
    this.#principal = principal;
    this.store = new Store(bodySearchStart(this.#remembered()));
  }
  /**
   * The account the section searches for.
   */
  get principal(): string | null {
    return this.#principal;
  }
  /**
   * Ask while connected. Returns the disconnect, for a React effect's
   *  cleanup: it aborts the request in flight and clears the section, so a
   *  reply after the screen is gone never reaches the store.
   */
  connect(): () => void {
    this.#connected = true;
    return () => {
      this.#dispatch({ type: "reset", available: this.#remembered() });
      this.#connected = false;
      this.#params = null;
    };
  }

  snapshot(): BodySearchState {
    return this.store.snapshot();
  }
  /**
   * Search for the account the library shows now. Another account clears
   *  the section at once, abandons the request in flight, and asks the
   *  current request again for the new account. Returns whether it changed.
   */
  bind(principal: string | null | undefined): boolean {
    const next = principal || null;
    if (next === this.#principal) return false;
    this.#principal = next;
    this.#dispatch({ type: "reset", available: this.#remembered() });
    if (this.#params) this.show(this.#params);
    return true;
  }
  /**
   * Search for what library request `params` lists: its query in its
   *  Project and tab. An empty query clears the section. Nothing is asked
   *  until the account is known.
   */
  show(params: LibraryViewInput | null): boolean {
    if (!this.#connected) return false;
    this.#params = params;
    if (!this.#principal) return false;
    const request = bodySearchRequest(params);
    return this.#dispatch(
      request ? { type: "query", key: this.#newKey(), request } : { type: "clear" },
    );
  }
  /**
   * What the tab knows about search_pages for the bound account.
   */
  #remembered(): boolean | null {
    return this.#principal ? (this.#memory.get(this.#principal) ?? null) : null;
  }

  #dispatch(event: BodySearchEvent) {
    const result = bodySearchMachine.step(this.snapshot(), event);
    if (result.rejected) return false;
    this.store.update(() => result.state);
    for (const effect of result.effects) this.#run(effect);
    return true;
  }

  #run(effect: BodySearchEffect) {
    switch (effect.type) {
      case "fetch":
        return this.#ask(effect);
      case "cancel": {
        this.#controllers.get(effect.key)?.abort();
        this.#controllers.delete(effect.key);
        return;
      }
      case "remember":
        if (this.#principal) this.#memory.set(this.#principal, effect.available);
        return;
    }
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }

  #ask({ key, request }: Extract<BodySearchEffect, { type: "fetch" }>) {
    const principal = this.#principal;
    const controller = new AbortController();
    this.#controllers.set(key, controller);
    const { signal } = controller;

    let pending: Promise<unknown>;
    try {
      pending = this.#call(
        "search_pages",
        {
          query: request.query,
          limit: this.#limit,
          // search_pages takes no NO_PROJECT: that view searches every owned
          // Page's text.
          ...(request.projectId && request.projectId !== NO_PROJECT
            ? { project_id: request.projectId }
            : {}),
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
        const record =
          raw !== null && typeof raw === "object" ? (raw as { principal?: unknown }) : null;
        // Another account's answer, or one that names none, is never kept.
        const answer = record?.principal === principal ? bodySearchAnswer(raw) : null;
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

/**
 * The event a failed search_pages call settles as.
 */
function refusal(error: unknown): "failed" | "unavailable" | "outOfScope" {
  const err =
    error !== null && typeof error === "object"
      ? (error as { status?: unknown; code?: unknown })
      : null;
  if (err?.status !== 404) return "failed";
  if (err.code === SEARCH_UNAVAILABLE) return "unavailable";
  if (err.code === SEARCH_SCOPE_UNAVAILABLE) return "outOfScope";
  return "failed";
}
