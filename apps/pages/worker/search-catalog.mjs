// @ts-check
/**
 * Body-text search in an account's own Catalog: the search routes' logic,
 * outside the Catalog class. The index is user-search-index.mjs, in the
 * Catalog object's SQLite; every function that takes `storage` takes that
 * raw `ctx.storage`.
 *
 * Writes. `/internal/search-push` and `/internal/search-remove` come from
 * Page hosts (search-push.mjs) and apply one push or removal each, as one
 * synchronous transaction (applySearchPush, applySearchRemoval).
 *
 * Reads. `search_pages` asks the index for candidates and shows only the
 * ones the caller can still reach (searchAccount):
 *
 * - An `owned` hit needs this Catalog's own active entry for the Page; its
 *   title and content time are that entry's. It wakes no Page object, so an
 *   owned Page whose documents this build does not open still shows its
 *   snippet to its owner; opening it shows the refusal.
 * - A `shared` hit needs the Page host's check with the caller's own
 *   credentials (the Catalog's verifyShared) to find the Page active, with
 *   documents the host opens: a shared Page whose body read_page refuses
 *   shows no snippet. Its title and content time are the checked ones,
 *   never the index row's, as a listing takes them. A refusal drops it; a
 *   check that does not answer drops it and marks the answer `partial`.
 *
 * A search asks the index for twice its limit, at most SEARCH_MAX_LIMIT, so
 * the next candidate in rank order can replace a dropped one. While fewer
 * than `limit` are confirmed and the index filled the window it was asked
 * for, it asks again for twice as many, up to SEARCH_CANDIDATE_WINDOW_MAX,
 * and confirms only the candidates not yet checked. A full window at the cap
 * with fewer than `limit` confirmed marks the answer `partial`, as an
 * unanswered check does. Nothing here writes a Catalog key or prunes an
 * entry: the `search` lane (catalog-lanes.mjs) reads them only. A push that
 * applies drops its Page's backfill row (search_backfill), which is search
 * bookkeeping, not a Catalog key.
 *
 * A search for a Project passes the Page ids the Catalog derives from its
 * location entries (projectPageIds); the index stores no Project.
 */
import { HttpError } from "./auth.mjs";
import { projectOf } from "./catalog-location.mjs";
import {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SearchError,
  snippetMarks,
} from "./search-text.mjs";
import {
  SEARCH_CANDIDATE_WINDOW_MAX,
  SEARCH_PUSH_SOURCES,
  SEARCH_SORTS,
  applyPagePush,
  clearBackfillBackoff,
  removePage,
  searchIndex,
} from "./user-search-index.mjs";

/**
 * @typedef {import("./user-search-index.mjs").SearchStorage} SearchStorage
 * @typedef {import("./user-search-index.mjs").SearchHit} SearchHit
 * @typedef {import("./user-search-index.mjs").SearchPushSource} SearchPushSource
 * @typedef {import("./user-search-index.mjs").SearchSort} SearchSort
 * @typedef {import("./user-search-index.mjs").SearchPagePush} SearchPagePush
 * @typedef {import("../model/location.mjs").LocationEntry} LocationEntry
 * @typedef {{ status: "ok"; title: string; contentUpdatedAt?: string | null }
 *   | { status: "denied" }
 *   | { status: "unavailable" }} SearchConfirmResult
 * @typedef {{
 *   page_id: string;
 *   title: string;
 *   source: SearchHit["source"];
 *   content_updated_at: string | null;
 *   sections: Array<{
 *     anchor: string | null;
 *     node_id: string | null;
 *     heading: string | null;
 *     heading_path: string[];
 *     snippet: { text: string; marks: [number, number][] };
 *   }>;
 * }} SearchResultItem
 */

/** search_pages while the search gate (search-gate.mjs) is off. */
export const searchUnavailable = () =>
  new HttpError(404, "Search is not available", "search_unavailable");

/** search_pages for a Project this account does not own: the same answer
 * whether or not the Project exists. */
export const searchScopeUnavailable = () =>
  new HttpError(404, "Project not found", "search_scope_unavailable");

/** The codes the search routes answer that errorResponse does not carry
 * (auth.mjs CLIENT_ERROR_CODES). */
const SEARCH_REFUSAL_CODES = Object.freeze(["search_unavailable", "search_scope_unavailable"]);

/** A search refusal as its JSON response, with its code: a SearchError
 * (400), or an HttpError with a code in SEARCH_REFUSAL_CODES. Null for any
 * other error, which errorResponse answers.
 * @param {unknown} error
 * @returns {Response | null}
 */
export function searchRefusal(error) {
  if (error instanceof SearchError)
    return Response.json({ error: error.message, code: error.code }, { status: 400 });
  if (
    error instanceof HttpError &&
    typeof error.code === "string" &&
    SEARCH_REFUSAL_CODES.includes(error.code)
  )
    return Response.json({ error: error.message, code: error.code }, { status: error.status });
  return null;
}

/**
 * @param {string} message
 * @returns {HttpError}
 */
const invalidArgument = (message) => new HttpError(400, message, "invalid_arguments");

/** search_pages' arguments, in the Catalog's names: `{ query, limit, sort,
 * spaceId, source }`. An absent or null `query` is the empty query, which
 * lists by newest content; `space_id` is the public `project_id`
 * (project-api.mjs). `access` (`owned` or `shared`) becomes `source`, the
 * index's filter, or undefined without one. A Project's Pages are its
 * owner's, so `access: "shared"` with a Project is refused.
 * @param {Record<string, unknown>} args
 * @returns {{
 *   query: string;
 *   limit: number;
 *   sort: SearchSort;
 *   spaceId: string | null;
 *   source: SearchPushSource | undefined;
 * }}
 */
export function parseSearchArguments(args) {
  const query = args.query ?? "";
  if (typeof query !== "string") throw invalidArgument("query must be a string");
  const limit = args.limit ?? SEARCH_DEFAULT_LIMIT;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SEARCH_MAX_LIMIT
  )
    throw invalidArgument(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
  const sort = args.sort ?? "relevance";
  if (typeof sort !== "string" || !SEARCH_SORTS.includes(/** @type {SearchSort} */ (sort)))
    throw invalidArgument(`sort must be one of ${SEARCH_SORTS.join(", ")}`);
  const access = args.access ?? undefined;
  if (
    access !== undefined &&
    (typeof access !== "string" ||
      !SEARCH_PUSH_SOURCES.includes(/** @type {SearchPushSource} */ (access)))
  )
    throw invalidArgument(`access must be one of ${SEARCH_PUSH_SOURCES.join(", ")}`);
  const spaceId = typeof args.space_id === "string" ? args.space_id : null;
  if (access === "shared" && spaceId !== null)
    throw invalidArgument("access shared doesn't combine with project_id");
  return {
    query,
    limit,
    sort: /** @type {SearchSort} */ (sort),
    spaceId,
    source: /** @type {SearchPushSource | undefined} */ (access),
  };
}

/** The Page ids of this account's active Pages in Project `spaceId`, from
 * its location entries.
 * @param {Map<string, LocationEntry>} entries
 * @param {string} spaceId
 * @returns {string[]}
 */
export const projectPageIds = (entries, spaceId) =>
  [...entries.values()]
    .filter((entry) => entry.state === "active" && projectOf(entries, entry.page_id) === spaceId)
    .map((entry) => entry.page_id);

/** This account's active owned Page ids, from its location entries.
 * @param {Map<string, LocationEntry>} entries
 * @returns {string[]}
 */
export const activePageIds = (entries) =>
  [...entries.values()].filter((entry) => entry.state === "active").map((entry) => entry.page_id);

/** One result as search_pages answers it. `title` and `contentUpdatedAt`
 * are the confirmed ones. The gateway adds each result's `url`
 * (project-api.mjs withBrowserLinks), as it does for a listed Page.
 * @param {SearchHit} hit
 * @param {{ title: string; contentUpdatedAt?: string | null }} confirmed
 * @returns {SearchResultItem}
 */
export function searchResult(hit, { title, contentUpdatedAt }) {
  return {
    page_id: hit.page_id,
    title,
    source: hit.source,
    content_updated_at: contentUpdatedAt ?? null,
    sections: hit.sections.map((section) => ({
      anchor: section.anchor,
      node_id: section.node_id,
      heading: section.heading,
      heading_path: section.heading_path,
      snippet: snippetMarks(section.snippet),
    })),
  };
}

/**
 * search_pages' results: `{ results, partial }`. `partial` is true when a
 * shared Page's host did not answer its check, or when the candidate cap
 * (SEARCH_CANDIDATE_WINDOW_MAX) was reached before `limit` results were
 * confirmed and the index held more: a better match may be missing either
 * way. `confirm(hit)` answers
 * `{ status: "ok", title, contentUpdatedAt }`, `{ status: "denied" }` or `{ status:
 * "unavailable" }` for one candidate; the checks run `concurrency` at a time
 * through `map` (boundedMap). Candidates come in widening windows (see the
 * module header), each candidate checked once. Results keep the index's
 * rank order. Throws SearchError for a query the index refuses.
 * @param {{
 *   storage: SearchStorage;
 *   query: string;
 *   limit: number;
 *   sort: SearchSort;
 *   source?: SearchPushSource;
 *   pageIds?: readonly string[] | null;
 *   confirm: (hit: SearchHit) => Promise<SearchConfirmResult> | SearchConfirmResult;
 *   map: <T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R> | R) => Promise<R[]>;
 *   concurrency: number;
 *   now?: number;
 * }} input
 * @returns {Promise<{ results: SearchResultItem[]; partial: boolean }>}
 */
export async function searchAccount({
  storage,
  query,
  limit,
  sort,
  source,
  pageIds,
  confirm,
  map,
  concurrency,
  now = Date.now(),
}) {
  /** @type {Map<string, SearchConfirmResult>} */
  const checks = new Map();
  /** @type {SearchHit[]} */
  let hits;
  // Whether the cap stopped the widening while the index had more.
  let capped = false;
  for (let window = Math.min(SEARCH_MAX_LIMIT, limit * 2); ; ) {
    hits = searchIndex(storage, {
      query,
      pageIds: pageIds ? [...pageIds] : undefined,
      limit,
      window,
      sort,
      source,
      activity: [],
      now,
    });
    const fresh = hits.filter((hit) => !checks.has(hit.page_id));
    const answers = await map(fresh, concurrency, confirm);
    for (const [index, hit] of fresh.entries()) checks.set(hit.page_id, answers[index]);
    const confirmed = hits.filter((hit) => checks.get(hit.page_id)?.status === "ok").length;
    if (confirmed >= limit || hits.length < window) break;
    if (window >= SEARCH_CANDIDATE_WINDOW_MAX) {
      capped = true;
      break;
    }
    window = Math.min(SEARCH_CANDIDATE_WINDOW_MAX, window * 2);
  }
  /** @type {SearchResultItem[]} */
  const results = [];
  let partial = capped;
  for (const hit of hits) {
    if (results.length === limit) break;
    const check = checks.get(hit.page_id);
    if (!check) continue;
    if (check.status === "unavailable") {
      partial = true;
      continue;
    }
    if (check.status !== "ok") continue;
    results.push(
      searchResult(hit, {
        title: check.title,
        contentUpdatedAt: check.contentUpdatedAt,
      }),
    );
  }
  return { results, partial };
}

/**
 * @param {string} message
 * @returns {SearchError}
 */
const invalidPush = (message) => new SearchError(message, "invalid_push");
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** `/internal/search-push`: `{ source, push }`, `push` as planPush builds it.
 * Answers `{ applied, missing }`; an applied push drops the Page's backfill
 * row. Throws SearchError `invalid_push`.
 * @param {SearchStorage} storage
 * @param {unknown} body
 * @param {number} [now]
 * @returns {{ applied: boolean; missing: string[] }}
 */
export function applySearchPush(storage, body, now = Date.now()) {
  if (
    !isRecord(body) ||
    typeof body.source !== "string" ||
    !SEARCH_PUSH_SOURCES.includes(/** @type {SearchPushSource} */ (body.source))
  )
    throw invalidPush(`source must be one of ${SEARCH_PUSH_SOURCES.join(", ")}`);
  if (!isRecord(body.push)) throw invalidPush("push is required");
  const source = /** @type {SearchPushSource} */ (body.source);
  const push = /** @type {SearchPagePush} */ (/** @type {unknown} */ (body.push));
  const { applied, missing } = applyPagePush(storage, push, { source, now });
  // The Page reached this index from its host, so the backfill treats it
  // as any other Page again (search-backfill.mjs).
  if (applied) clearBackfillBackoff(storage, [push.page_id]);
  return { applied, missing };
}

/** `/internal/search-remove`: `{ page_id, acl_revision, lifecycle_revision }`.
 * Answers `{ applied }`; throws SearchError `invalid_push`.
 * @param {SearchStorage} storage
 * @param {unknown} body
 * @param {number} [now]
 */
export function applySearchRemoval(storage, body, now = Date.now()) {
  if (!isRecord(body) || typeof body.page_id !== "string" || !body.page_id)
    throw invalidPush("page_id is required");
  return removePage(storage, {
    pageId: body.page_id,
    aclRevision: /** @type {number} */ (body.acl_revision),
    lifecycleRevision: /** @type {number} */ (body.lifecycle_revision),
    now,
  });
}
