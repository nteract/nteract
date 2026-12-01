// @ts-check
/**
 * One account's full-text search index, in the SQLite storage of that
 * account's Catalog Durable Object. Every function is synchronous and takes
 * the object's `ctx.storage`.
 *
 * Two table families, each with its own migration chain and version table:
 *
 * - Projection (`search_schema`): `search_pages`, `search_sections` and
 *   `search_fts`, derived from the Page hosts, which push each Page's
 *   section rows (worker/search-push.mjs) to every account that can read
 *   it. The section rows and the FTS index are the rebuildable part: a
 *   rebuild calls clearSearchText and the hosts push again. The
 *   `search_pages` fence columns and tombstones are not rebuildable (no
 *   host can regenerate a revocation it already delivered), so nothing
 *   drops `search_pages`. `search_backfill` is the backfill's per-Page
 *   backoff (worker/search-backfill.mjs) and `search_epoch` the gate label
 *   the index was last brought current under (adoptSearchEpoch); either
 *   can be cleared at any time, at the cost of more asks.
 * - Normative (`page_activity_schema`): `page_activity`, when this account's
 *   person last edited and last opened a Page. It is the only copy. No
 *   rebuild, removal or migration of the projection may clear it.
 *
 * The write fence. Each push and removal carries the Page host's
 * `acl_revision` and `lifecycle_revision`; a push also carries the host's
 * search push `revision` and the `snapshot` it names (search-push.mjs's
 * nextPushState). The host is single-threaded and none of the three
 * revisions ever decreases, so a delivery with any one lower than the
 * stored value is stale and changes nothing. At three equal revisions a
 * push must name the stored snapshot: it is the follow-up or a replay and
 * applies; a different snapshot at equal revisions is refused. A removal
 * leaves a tombstone holding only the revisions, and a tombstoned Page
 * takes a push only at a higher ACL or lifecycle revision: a replayed push
 * can't bring a removed Page back. `content_updated_at` is not part of the
 * fence; it may be null for a Page never edited since content times
 * existed, and an applied push keeps the later of the stored and pushed
 * times, since a formatting-only edit moves it without a new snapshot.
 * After a push, the Page's stored section text, heading paths included,
 * stays within SEARCH_PAGE_MAX_BYTES or the push rolls back. Section rows are keyed by
 * their section hash; a kept row keeps its id and FTS entry and takes only
 * its new ordinal.
 *
 * The index stores no Project. A Page's Project is derived in its owner's
 * Catalog from location entries; a Project search passes that Catalog's
 * Page ids for the Project as `pageIds`.
 *
 * searchIndex and mergeHits return CANDIDATES, each with a `source` saying
 * how the caller reaches it (SEARCH_HIT_SOURCES): `owned`, `shared`, or
 * `project` for a hit from another owner's index labelled by asProjectHits.
 * A row can outlive the access that put it here: a `shared` hit must be
 * confirmed with its Page host, and a `project` hit needs the caller's
 * membership of that Project confirmed, before any title, heading or
 * snippet from it is shown. This module does neither.
 *
 * Ranking. bm25 scores depend on each index's own statistics, so they only
 * order Pages within one index. A Page's text position (1 for the best text
 * match among the search's candidates) enters rankScore with two decaying
 * recency terms: when the searching person last touched the Page and when
 * its content last changed. Scores from different indexes compare, and
 * mergeHits only combines lists. Every search ranks with at most
 * SEARCH_ACTIVITY_MAX activity entries. In a person's own Catalog they come
 * from `page_activity`; a Project member's Catalog searching the Project
 * owner's index sends its own recentPageActivity in the request, and those
 * times reach the owner's Catalog object only inside that request and are
 * never stored there. Times are integer milliseconds and every date
 * calculation is in JS.
 */
import { acceptedTime, laterTime } from "./content-activity.mjs";
import { migrateObjectSchema } from "./object-sql-schema.mjs";
import {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SEARCH_SECTIONS_PER_PAGE,
  SEARCH_SORTS,
  SEARCH_TITLE_BOOST,
  SEARCH_WEIGHTS,
  SNIPPET_CLOSE,
  SNIPPET_ELLIPSIS,
  SNIPPET_OPEN,
  SNIPPET_TOKENS,
  SearchError,
  cleanText,
  ftsQuery,
} from "./search-text.mjs";
import {
  SEARCH_MAX_ROWS,
  SEARCH_PAGE_MAX_BYTES,
  SEARCH_HEADING_MAX_BYTES,
  SEARCH_PATH_HEADING_MAX_BYTES,
  SEARCH_ROW_MAX_BYTES,
} from "../model/search-sections.mjs";
import { MAX_PAGE_TITLE } from "../shared/page-title.mjs";

/**
 * @template [T=Record<string, unknown>]
 * @typedef {{ toArray(): T[], one(): T | undefined }} SqlCursor
 */

/**
 * @typedef {{ exec(query: string, ...bindings: unknown[]): SqlCursor }} Sql
 * @typedef {{ sql: Sql, transactionSync: <T>(work: () => T) => T }} SearchStorage
 *   The part of a Durable Object's `ctx.storage` the search index uses.
 *
 * @typedef {"owned" | "shared"} SearchPushSource
 * @typedef {SearchPushSource | "project"} SearchHitSource
 * @typedef {"relevance" | "recent"} SearchSort
 *
 * @typedef {{
 *   key: string,
 *   anchor: string | null,
 *   node_id: string | null,
 *   heading: string | null,
 *   heading_path: string[],
 *   text: string,
 * }} SearchPushRow
 * @typedef {{
 *   page_id: string,
 *   title: string,
 *   content_updated_at: string | null,
 *   acl_revision: number,
 *   lifecycle_revision: number,
 *   revision: number,
 *   snapshot: string,
 *   builder_version: number,
 *   truncated?: boolean,
 *   order: string[],
 *   rows: SearchPushRow[],
 * }} SearchPagePush
 * @typedef {{
 *   acl_revision: number,
 *   lifecycle_revision: number,
 *   revision: number,
 *   snapshot: string,
 *   removed: number,
 *   content_updated_at: string | null,
 * }} SearchFence
 * @typedef {{ applied: boolean, missing: string[], written: number, removed: number }} ApplyPagePushResult
 *
 * @typedef {[pageId: string, editedMs: number, openedMs: number]} ActivityTriple
 * @typedef {{ contentMs: number, editedMs: number, openedMs: number }} PageRecencyTimes
 * @typedef {string | { pageId: string, contentMs?: number | null }} IndexCandidate
 * @typedef {{ aclRevision: number, lifecycleRevision: number }} IndexFence
 * @typedef {{ attempts: number, retryMs: number, eligible: boolean }} BackfillBackoffEntry
 * @typedef {{ pages: number, sections: number, incomplete: number }} SearchIndexStats
 *
 * @typedef {{
 *   ordinal: number,
 *   anchor: string | null,
 *   node_id: string | null,
 *   heading: string | null,
 *   heading_path: string[],
 *   snippet: string | null,
 * }} SearchHitSection
 * @typedef {{
 *   page_id: string,
 *   title: string,
 *   source: SearchHitSource,
 *   content_updated_at: string | null,
 *   text_rank: number | null,
 *   score: number | null,
 *   recency_ms: number,
 *   title_match: boolean,
 *   sections: SearchHitSection[],
 *   owner?: string,
 *   project_id?: string,
 * }} SearchHit
 * @typedef {SearchHit & { source: "project", owner: string, project_id: string }} ProjectSearchHit
 *
 * @typedef {{ label: string }} SearchEpochRow
 * @typedef {{ principal: string }} SearchOwnerRow
 * @typedef {{ bytes: number }} StoredBytesRow
 * @typedef {{ id: number, heading: string }} TitleSectionRow
 * @typedef {{ id: number, hash: string, ordinal: number }} StoredSectionRow
 * @typedef {{ page_id: string, edited_ms: number, opened_ms: number }} PageActivityRow
 * @typedef {{ page_id: string }} PageIdRow
 * @typedef {{ page_id: string, acl_revision: number, lifecycle_revision: number }} PageFenceRow
 * @typedef {{ page_id: string, attempts: number, retry_ms: number, eligible: number }} BackfillBackoffRow
 * @typedef {{
 *   page_id: string,
 *   ordinal: number,
 *   anchor: string | null,
 *   node_id: string | null,
 *   heading: string,
 *   heading_path: string,
 *   snippet: string | null,
 * }} SearchSectionMatchRow
 *
 * @typedef {{
 *   page_id: string,
 *   title: string,
 *   source: SearchPushSource,
 *   content_updated_at: string | null,
 *   content_ms: number,
 *   text_rank: number,
 *   title_match: number,
 * }} MatchingPageRow
 * @typedef {{
 *   page_id: string,
 *   title: string,
 *   source: SearchPushSource,
 *   content_updated_at: string | null,
 *   content_ms: number,
 *   text_rank: null,
 *   title_match: number,
 * }} ListedPageRow
 * @typedef {MatchingPageRow | ListedPageRow} SearchCandidateRow
 *
 * @typedef {{
 *   query: string,
 *   pageIds?: string[],
 *   limit?: number,
 *   window?: number,
 *   sort?: SearchSort,
 *   source?: SearchPushSource,
 *   activity?: "own" | ActivityTriple[],
 *   now?: number,
 * }} SearchIndexOptions
 */

export const SEARCH_INDEX_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "search_index",
    statements: Object.freeze([
      // Projection: one row per Page the index has heard of, the write fence.
      // `complete` is 0 until every key of the last applied push's order has
      // a row. `removed` marks a tombstone: no sections, no title, no
      // snapshot, only the three revisions. `content_updated_at` is NULL and
      // `content_ms` 0 for a Page with no content time.
      `CREATE TABLE IF NOT EXISTS search_pages (
        page_id TEXT PRIMARY KEY,
        source TEXT CHECK (source IN ('owned', 'shared')),
        title TEXT NOT NULL DEFAULT '',
        content_updated_at TEXT,
        content_ms INTEGER NOT NULL DEFAULT 0,
        acl_revision INTEGER NOT NULL DEFAULT 0,
        lifecycle_revision INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0,
        snapshot TEXT NOT NULL DEFAULT '',
        builder_version INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0,
        complete INTEGER NOT NULL DEFAULT 0,
        removed INTEGER NOT NULL DEFAULT 0,
        indexed_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS search_pages_content ON search_pages (content_ms)`,
      // Projection: the title row at ordinal 0 (`kind = 'title'`, the title
      // in `heading`, `hash` 'title'), then the sections from ordinal 1. A
      // section's `hash` is its push key; section writes filter on `kind`,
      // so no key can meet the title row.
      `CREATE TABLE IF NOT EXISTS search_sections (
        id INTEGER PRIMARY KEY,
        page_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('title', 'section')),
        anchor TEXT,
        node_id TEXT,
        heading TEXT NOT NULL DEFAULT '',
        heading_path TEXT NOT NULL DEFAULT '[]',
        body TEXT NOT NULL DEFAULT '',
        hash TEXT NOT NULL,
        UNIQUE (page_id, ordinal)
      )`,
      `CREATE INDEX IF NOT EXISTS search_sections_hash ON search_sections (page_id, hash)`,
      // Projection: external-content FTS5 over the sections, kept in step by
      // the triggers below.
      `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        heading, body,
        content = 'search_sections', content_rowid = 'id',
        tokenize = 'porter unicode61 remove_diacritics 2', prefix = '2 3'
      )`,
      `CREATE TRIGGER IF NOT EXISTS search_sections_ai
        AFTER INSERT ON search_sections BEGIN
          INSERT INTO search_fts (rowid, heading, body)
            VALUES (new.id, new.heading, new.body);
        END`,
      `CREATE TRIGGER IF NOT EXISTS search_sections_ad
        AFTER DELETE ON search_sections BEGIN
          INSERT INTO search_fts (search_fts, rowid, heading, body)
            VALUES ('delete', old.id, old.heading, old.body);
        END`,
      `CREATE TRIGGER IF NOT EXISTS search_sections_au
        AFTER UPDATE OF heading, body ON search_sections BEGIN
          INSERT INTO search_fts (search_fts, rowid, heading, body)
            VALUES ('delete', old.id, old.heading, old.body);
          INSERT INTO search_fts (rowid, heading, body)
            VALUES (new.id, new.heading, new.body);
        END`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "search_backfill",
    statements: Object.freeze([
      // Projection bookkeeping for the Catalog's backfill
      // (worker/search-backfill.mjs): one row per Page its host was asked to
      // index and still isn't, with how many asks went unanswered and the
      // time in ms before which no pass asks again. `eligible` is 0 once the
      // host answered and there is nothing more to ask: this account is not
      // a recipient, the host cannot open the Page, or the Page is one the
      // account's entries do not list and the host still pushes to it (a
      // Project's content document). No pass asks for it again, and it is
      // not pending, until a push for it applies and drops the row.
      // Clearing it only causes another ask.
      `CREATE TABLE IF NOT EXISTS search_backfill (
        page_id TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL,
        retry_ms INTEGER NOT NULL,
        eligible INTEGER NOT NULL DEFAULT 1
      )`,
    ]),
  }),
  Object.freeze({
    version: 3,
    name: "search_epoch",
    statements: Object.freeze([
      // Projection bookkeeping: the search label
      // (worker/search-gate.mjs searchIndexEpoch) this index was last
      // brought current under, in one row (adoptSearchEpoch). Clearing it
      // causes one more ask of every indexed Page's host.
      `CREATE TABLE IF NOT EXISTS search_epoch (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        label TEXT NOT NULL
      )`,
    ]),
  }),
  Object.freeze({
    version: 4,
    name: "search_owner",
    statements: Object.freeze([
      // Projection bookkeeping: the principal owning this Catalog DO, so a
      // cold alarm wake where `ctx.id.name` is undefined still names the
      // right recipient in `/internal/search-sync` without writing Catalog KV.
      `CREATE TABLE IF NOT EXISTS search_owner (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        principal TEXT NOT NULL
      )`,
    ]),
  }),
]);

export const PAGE_ACTIVITY_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "page_activity",
    statements: Object.freeze([
      // Normative: the only record of when this account's person last edited
      // and opened each Page, in ms (0 for never), and `touched_ms`, the
      // later of the two. A row may name a Page whose text is in another
      // account's index. `purged` marks a purged Page: its times are zero and
      // stay zero.
      `CREATE TABLE IF NOT EXISTS page_activity (
        page_id TEXT PRIMARY KEY,
        edited_ms INTEGER NOT NULL DEFAULT 0,
        opened_ms INTEGER NOT NULL DEFAULT 0,
        touched_ms INTEGER NOT NULL DEFAULT 0,
        purged INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS page_activity_touched ON page_activity (touched_ms, page_id)`,
    ]),
  }),
]);

/** Apply the projection's pending migrations.
 * @param {SearchStorage} storage
 * @param {() => string} [now]
 * @returns {number}
 */
export function migrateSearchIndex(storage, now) {
  return migrateObjectSchema(storage, {
    table: "search_schema",
    migrations: SEARCH_INDEX_MIGRATIONS,
    ...(now && { now }),
  });
}

/**
 * Record that this index is brought current under the search gate's
 * `label`. When the stored label differs, or none is stored and the index
 * already has live rows (an index from before labels), every live row is
 * marked incomplete in the same transaction, so the backfill asks each
 * Page's host again and the host's push replaces the text. A label change
 * also deletes every `search_backfill` row in that transaction: a Page
 * settled or backed off under the old label is asked again too. No text is
 * deleted here. Returns true when rows were marked.
 * @param {SearchStorage} storage
 * @param {string} label
 * @returns {boolean}
 */
export function adoptSearchEpoch(storage, label) {
  if (typeof label !== "string" || !label) throw new TypeError("label is required");
  const { sql } = storage;
  return storage.transactionSync(() => {
    const [stored] = /** @type {SqlCursor<SearchEpochRow>} */ (
      sql.exec("SELECT label FROM search_epoch WHERE id = 1")
    ).toArray();
    if (stored?.label === label) return false;
    const live = sql.exec("SELECT 1 FROM search_pages WHERE removed = 0 LIMIT 1").toArray();
    const marked = Boolean(stored) || live.length > 0;
    if (marked) sql.exec("UPDATE search_pages SET complete = 0 WHERE removed = 0");
    sql.exec("DELETE FROM search_backfill");
    sql.exec(
      `INSERT INTO search_epoch (id, label) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET label = excluded.label`,
      label,
    );
    return marked;
  });
}

/** Remember the owning principal in the search SQLite tables (never touching
 * Catalog KV keys, preserving the search lane's read-only Catalog contract).
 * @param {SearchStorage} storage
 * @param {string} principal
 */
export function rememberSearchOwner(storage, principal) {
  if (typeof principal !== "string" || !principal) return;
  const { sql } = storage;
  const [stored] = /** @type {SqlCursor<SearchOwnerRow>} */ (
    sql.exec("SELECT principal FROM search_owner WHERE id = 1")
  ).toArray();
  if (stored?.principal === principal) return;
  sql.exec(
    `INSERT INTO search_owner (id, principal) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET principal = excluded.principal`,
    principal,
  );
}

/** Read the owning principal previously recorded in `search_owner`, or null.
 * @param {SearchStorage} storage
 * @returns {string | null}
 */
export function readSearchOwner(storage) {
  const [stored] = /** @type {SqlCursor<SearchOwnerRow>} */ (
    storage.sql.exec("SELECT principal FROM search_owner WHERE id = 1")
  ).toArray();
  return typeof stored?.principal === "string" && stored.principal ? stored.principal : null;
}

/** Apply the activity table's pending migrations.
 * @param {SearchStorage} storage
 * @param {() => string} [now]
 * @returns {number}
 */
export function migratePageActivity(storage, now) {
  return migrateObjectSchema(storage, {
    table: "page_activity_schema",
    migrations: PAGE_ACTIVITY_MIGRATIONS,
    ...(now && { now }),
  });
}

/** The most Pages a relevance search takes by text score alone. Pages in the
 * activity list that match are added beyond it. */
export const SEARCH_CANDIDATE_LIMIT = 500;
/** The most candidates searchIndex returns for a caller that confirms them
 * and asks for a wider `window` when the confirmation drops some
 * (search-catalog.mjs searchAccount). */
export const SEARCH_CANDIDATE_WINDOW_MAX = 4 * SEARCH_MAX_LIMIT;
/** The most activity entries a search ranks with, and the default count
 * recentPageActivity returns. */
export const SEARCH_ACTIVITY_MAX = 200;
/** rankScore's text depth: roughly how many text positions a Page touched
 * just now can climb over untouched ones. */
export const SEARCH_RANK_DEPTH = 20;
/** Recency weights. `mine` scales when the searching person last edited or
 * opened the Page, `content` when anyone last changed it; each term halves
 * after `halfLifeDays`. */
export const SEARCH_RECENCY = Object.freeze({ mine: 1, content: 0.5, halfLifeDays: 14 });
/** The sources a push may name: the recipient owns the Page, or it is
 * shared with them directly.
 * @type {readonly SearchPushSource[]}
 */
export const SEARCH_PUSH_SOURCES = Object.freeze(["owned", "shared"]);
/** The sources a caller sees on a hit: the push sources, and `project` for
 * a hit from another owner's index reached through a Project
 * (asProjectHits).
 * @type {readonly SearchHitSource[]}
 */
export const SEARCH_HIT_SOURCES = Object.freeze([...SEARCH_PUSH_SOURCES, "project"]);
export { SEARCH_SORTS };
/** The longest snapshot a push may carry. */
const SNAPSHOT_MAX_LENGTH = 128;

const DAY_MS = 24 * 60 * 60 * 1000;
const TITLE_KEY = "title";
const encoder = new TextEncoder();
/** @param {string} text @returns {number} */
const utf8 = (text) => encoder.encode(text).length;
/** @param {string} message */
const invalid = (message) => new SearchError(message, "invalid_push");
/** @type {(value: unknown) => value is string | null} */
const nullableString = (value) => value === null || typeof value === "string";
/** @type {(value: unknown) => value is number} */
const isCount = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;

/** One recency term: `weight` at age 0, half of it after the half-life. A
 * time of 0 is "never" and gives nothing; a future time counts as now.
 * @param {number} weight
 * @param {number} ms
 * @param {number} now
 * @returns {number}
 */
function recencyTerm(weight, ms, now) {
  if (!ms) return 0;
  const days = Math.max(0, now - ms) / DAY_MS;
  return weight / (1 + days / SEARCH_RECENCY.halfLifeDays);
}

/** A Page's relevance score, higher is better, from its text position (1
 * for the best text match among the candidates) and its times (all ms; 0
 * for never).
 * @param {number} textPosition
 * @param {PageRecencyTimes} times
 * @param {number} now
 * @returns {number}
 */
export function rankScore(textPosition, { contentMs, editedMs, openedMs }, now) {
  return (
    (1 +
      recencyTerm(SEARCH_RECENCY.mine, Math.max(editedMs, openedMs), now) +
      recencyTerm(SEARCH_RECENCY.content, contentMs, now)) /
    (SEARCH_RANK_DEPTH + textPosition)
  );
}

/** The time a `recent` sort orders by: the latest of the content time and
 * the searching person's edit and open times. A Page with no content time
 * and no activity gives 0 and sorts after every known time.
 * @param {PageRecencyTimes} times
 * @returns {number}
 */
export function recencyMs({ contentMs, editedMs, openedMs }) {
  return Math.max(contentMs, editedMs, openedMs);
}

/** @param {any} value */
function validateRevisions(value) {
  if (!isCount(value?.acl_revision) || !isCount(value?.lifecycle_revision))
    throw invalid("acl_revision and lifecycle_revision must be non-negative integers");
}

/**
 * @param {any} push
 * @param {unknown} source
 * @param {number} now
 */
function validatePush(push, source, now) {
  if (!SEARCH_PUSH_SOURCES.includes(/** @type {SearchPushSource} */ (source)))
    throw invalid("source must be 'owned' or 'shared'");
  if (typeof push?.page_id !== "string" || !push.page_id) throw invalid("page_id is required");
  if (typeof push.title !== "string" || push.title.length > MAX_PAGE_TITLE)
    throw invalid(`title must be a string of at most ${MAX_PAGE_TITLE} characters`);
  if (push.content_updated_at !== null && acceptedTime(push.content_updated_at, now) === null)
    throw invalid("content_updated_at must be null or an ISO time the clock allows");
  validateRevisions(push);
  if (!Number.isSafeInteger(push.revision) || push.revision < 1)
    throw invalid("revision must be a positive integer");
  if (
    typeof push.snapshot !== "string" ||
    !push.snapshot ||
    push.snapshot.length > SNAPSHOT_MAX_LENGTH
  )
    throw invalid("snapshot is required");
  if (!Number.isSafeInteger(push.builder_version) || push.builder_version < 1)
    throw invalid("builder_version must be a positive integer");
  if (!Array.isArray(push.order) || push.order.length > SEARCH_MAX_ROWS)
    throw invalid(`order must list at most ${SEARCH_MAX_ROWS} keys`);
  if (new Set(push.order).size !== push.order.length) throw invalid("order repeats a key");
  for (const key of push.order)
    if (typeof key !== "string" || !key) throw invalid("each key must be a non-empty string");
  if (!Array.isArray(push.rows) || push.rows.length > SEARCH_MAX_ROWS)
    throw invalid(`rows must hold at most ${SEARCH_MAX_ROWS} rows`);
  let total = 0;
  for (const row of push.rows) {
    if (
      typeof row?.key !== "string" ||
      typeof row.text !== "string" ||
      !nullableString(row.heading) ||
      !nullableString(row.anchor) ||
      !nullableString(row.node_id) ||
      !Array.isArray(row.heading_path) ||
      !row.heading_path.every((/** @type {unknown} */ heading) => typeof heading === "string")
    )
      throw invalid("a row has the wrong shape");
    const bytes = utf8(row.text);
    if (bytes > SEARCH_ROW_MAX_BYTES)
      throw invalid(`a row's text is over ${SEARCH_ROW_MAX_BYTES} bytes`);
    if (utf8(row.heading ?? "") > SEARCH_HEADING_MAX_BYTES)
      throw invalid(`a row's heading is over ${SEARCH_HEADING_MAX_BYTES} bytes`);
    if (
      row.heading_path.some(
        (/** @type {string} */ heading) => utf8(heading) > SEARCH_PATH_HEADING_MAX_BYTES,
      )
    )
      throw invalid(`a heading_path entry is over ${SEARCH_PATH_HEADING_MAX_BYTES} bytes`);
    total += bytes + utf8(row.heading ?? "") + utf8(JSON.stringify(row.heading_path));
  }
  if (total > SEARCH_PAGE_MAX_BYTES)
    throw invalid(`the text is over ${SEARCH_PAGE_MAX_BYTES} bytes`);
}

/** @type {(sql: Sql, pageId: string) => SearchFence | undefined} */
const fenceOf = (sql, pageId) =>
  /** @type {SqlCursor<SearchFence>} */ (
    sql.exec(
      `SELECT acl_revision, lifecycle_revision, revision, snapshot, removed, content_updated_at
      FROM search_pages WHERE page_id = ?`,
      pageId,
    )
  ).toArray()[0];

/** True when `push` may replace the `stored` fence (see the module
 * header).
 * @param {SearchFence | undefined} stored
 * @param {SearchPagePush} push
 * @returns {boolean}
 */
function pushPasses(stored, push) {
  if (!stored) return true;
  if (
    push.lifecycle_revision < stored.lifecycle_revision ||
    push.acl_revision < stored.acl_revision ||
    push.revision < stored.revision
  )
    return false;
  const newerAccess =
    push.lifecycle_revision > stored.lifecycle_revision || push.acl_revision > stored.acl_revision;
  if (stored.removed) return newerAccess;
  if (newerAccess || push.revision > stored.revision) return true;
  return push.snapshot === stored.snapshot;
}

/** The UTF-8 bytes of a Page's stored section text: headings, heading paths
 * and bodies.
 * @type {(sql: Sql, pageId: string) => number}
 */
const storedTextBytes = (sql, pageId) =>
  /** @type {StoredBytesRow} */ (
    sql
      .exec(
        `SELECT coalesce(sum(length(CAST(heading AS BLOB)) + length(CAST(heading_path AS BLOB))
          + length(CAST(body AS BLOB))), 0) AS bytes
        FROM search_sections WHERE page_id = ? AND kind = 'section'`,
        pageId,
      )
      .one()
  ).bytes;

/** Write the title row when it is absent or its text changed. Returns the
 * rows written.
 * @param {Sql} sql
 * @param {string} pageId
 * @param {string} title
 * @returns {number}
 */
function writeTitleRow(sql, pageId, title) {
  const heading = cleanText(title);
  const [row] = /** @type {SqlCursor<TitleSectionRow>} */ (
    sql.exec("SELECT id, heading FROM search_sections WHERE page_id = ? AND kind = 'title'", pageId)
  ).toArray();
  if (row?.heading === heading) return 0;
  if (row) sql.exec("UPDATE search_sections SET heading = ? WHERE id = ?", heading, row.id);
  else
    sql.exec(
      `INSERT INTO search_sections (page_id, ordinal, kind, heading, hash)
      VALUES (?, 0, 'title', ?, ?)`,
      pageId,
      heading,
      TITLE_KEY,
    );
  return 1;
}

/** Delete the section rows outside `ordinals` and give the kept ones their
 * new ordinals. Returns the keys still present and the rows removed.
 * @param {Sql} sql
 * @param {string} pageId
 * @param {Map<string, number>} ordinals
 * @returns {{ present: Set<string>, removed: number }}
 */
function keepSections(sql, pageId, ordinals) {
  const stored = /** @type {SqlCursor<StoredSectionRow>} */ (
    sql.exec(
      "SELECT id, hash, ordinal FROM search_sections WHERE page_id = ? AND kind = 'section'",
      pageId,
    )
  ).toArray();
  const gone = stored.filter((row) => !ordinals.has(row.hash)).map((row) => row.id);
  if (gone.length)
    sql.exec(
      "DELETE FROM search_sections WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(gone),
    );
  const kept = stored.filter((row) => ordinals.has(row.hash));
  if (kept.some((row) => row.ordinal !== ordinals.get(row.hash))) {
    // Kept rows step aside to negative ordinals first, so no update meets
    // another row's old ordinal.
    const moves = JSON.stringify(kept.map((row) => [row.id, ordinals.get(row.hash)]));
    sql.exec(
      "UPDATE search_sections SET ordinal = -1 - ordinal WHERE page_id = ? AND kind = 'section'",
      pageId,
    );
    sql.exec(
      `UPDATE search_sections
      SET ordinal = (SELECT value ->> 1 FROM json_each(?) WHERE value ->> 0 = search_sections.id)
      WHERE page_id = ? AND kind = 'section'`,
      moves,
      pageId,
    );
  }
  return { present: new Set(kept.map((row) => row.hash)), removed: gone.length };
}

/**
 * Apply one Page host push (see worker/search-push.mjs):
 * `{ page_id, title, content_updated_at, acl_revision, lifecycle_revision,
 * revision, snapshot, builder_version, truncated, order, rows }`, as one
 * transaction. `source` is `owned` or `shared`; `now` (ms) bounds how far
 * ahead a non-null `content_updated_at` may be. Returns `{ applied,
 * missing, written, removed }`: `applied` is false, and nothing changed,
 * when the fence refuses the push (see the module header); `missing` lists
 * the keys of `order` still without a row, which the host answers with
 * rowsForMissing. Throws SearchError `invalid_push`, and changes nothing,
 * for a malformed push, one outside the section builder's budgets, one
 * dated ahead of the clock, or one that leaves the stored text over
 * SEARCH_PAGE_MAX_BYTES.
 * @param {SearchStorage} storage
 * @param {SearchPagePush} push
 * @param {{ source: SearchPushSource, now?: number }} options
 * @returns {ApplyPagePushResult}
 */
export function applyPagePush(storage, push, { source, now = Date.now() }) {
  validatePush(push, source, now);
  const { sql } = storage;
  return storage.transactionSync(() => {
    const stored = fenceOf(sql, push.page_id);
    if (!pushPasses(stored, push)) return { applied: false, missing: [], written: 0, removed: 0 };
    const contentUpdatedAt = laterTime(stored?.content_updated_at, push.content_updated_at);
    const ordinals = new Map(push.order.map((key, index) => [key, index + 1]));
    let written = writeTitleRow(sql, push.page_id, push.title);
    const { present, removed } = keepSections(sql, push.page_id, ordinals);
    for (const row of push.rows) {
      if (!ordinals.has(row.key) || present.has(row.key)) continue;
      sql.exec(
        `INSERT INTO search_sections
          (page_id, ordinal, kind, anchor, node_id, heading, heading_path, body, hash)
        VALUES (?, ?, 'section', ?, ?, ?, ?, ?, ?)`,
        push.page_id,
        ordinals.get(row.key),
        row.anchor,
        row.node_id,
        cleanText(row.heading ?? ""),
        JSON.stringify(row.heading_path),
        cleanText(row.text),
        row.key,
      );
      present.add(row.key);
      written++;
    }
    // Throwing inside transactionSync rolls the whole push back.
    if (storedTextBytes(sql, push.page_id) > SEARCH_PAGE_MAX_BYTES)
      throw invalid(`the stored text would be over ${SEARCH_PAGE_MAX_BYTES} bytes`);
    const missing = push.order.filter((key) => !present.has(key));
    sql.exec(
      `INSERT INTO search_pages (page_id, source, title, content_updated_at, content_ms,
        acl_revision, lifecycle_revision, revision, snapshot, builder_version, truncated,
        complete, removed, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT (page_id) DO UPDATE SET
        source = excluded.source, title = excluded.title,
        content_updated_at = excluded.content_updated_at, content_ms = excluded.content_ms,
        acl_revision = excluded.acl_revision, lifecycle_revision = excluded.lifecycle_revision,
        revision = excluded.revision, snapshot = excluded.snapshot,
        builder_version = excluded.builder_version, truncated = excluded.truncated,
        complete = excluded.complete, removed = 0, indexed_at = excluded.indexed_at`,
      push.page_id,
      source,
      push.title,
      contentUpdatedAt,
      contentUpdatedAt === null ? 0 : Date.parse(contentUpdatedAt),
      push.acl_revision,
      push.lifecycle_revision,
      push.revision,
      push.snapshot,
      push.builder_version,
      push.truncated ? 1 : 0,
      missing.length ? 0 : 1,
      now,
    );
    return { applied: true, missing, written, removed };
  });
}

/**
 * Remove a Page from the index at the Page host's revisions, when access
 * ends or the Page leaves the active state. Its section rows go; its
 * `search_pages` row stays as a tombstone holding only the revisions (no
 * title, snapshot or content time), so a delayed or replayed push at those
 * revisions or lower can't bring it back, and a removed reader's Catalog
 * keeps nothing of the Page. A removal for a Page the index never held
 * writes the tombstone too.
 * Refused when either revision is lower than the stored one. Returns
 * `{ applied }`. The Page's `page_activity` row stays.
 * @param {SearchStorage} storage
 * @param {{ pageId: string, aclRevision: number, lifecycleRevision: number, now?: number }} options
 * @returns {{ applied: boolean }}
 */
export function removePage(storage, { pageId, aclRevision, lifecycleRevision, now = Date.now() }) {
  if (typeof pageId !== "string" || !pageId) throw new TypeError("pageId is required");
  validateRevisions({ acl_revision: aclRevision, lifecycle_revision: lifecycleRevision });
  const { sql } = storage;
  return storage.transactionSync(() => {
    const stored = fenceOf(sql, pageId);
    if (
      stored &&
      (aclRevision < stored.acl_revision || lifecycleRevision < stored.lifecycle_revision)
    )
      return { applied: false };
    sql.exec("DELETE FROM search_sections WHERE page_id = ?", pageId);
    sql.exec(
      `INSERT INTO search_pages (page_id, acl_revision, lifecycle_revision, removed, indexed_at)
      VALUES (?, ?, ?, 1, ?)
      ON CONFLICT (page_id) DO UPDATE SET
        acl_revision = excluded.acl_revision, lifecycle_revision = excluded.lifecycle_revision,
        source = NULL, title = '', snapshot = '', content_updated_at = NULL, content_ms = 0,
        builder_version = 0, truncated = 0, removed = 1, complete = 0,
        indexed_at = excluded.indexed_at`,
      pageId,
      aclRevision,
      lifecycleRevision,
      now,
    );
    return { applied: true };
  });
}

/** Forget this account's activity for a purged Page. The row stays as a
 * purged marker with zero times, so a late recordPageActivity can't bring
 * it back. Page ids are never reused, so the marker is permanent.
 * @param {SearchStorage} storage
 * @param {string} pageId
 */
export function forgetPageActivity(storage, pageId) {
  storage.sql.exec(
    `INSERT INTO page_activity (page_id, purged) VALUES (?, 1)
    ON CONFLICT (page_id) DO UPDATE SET edited_ms = 0, opened_ms = 0, touched_ms = 0, purged = 1`,
    pageId,
  );
}

/** Record that this account's person edited or opened a Page, at ISO
 * times; either may be omitted, and with neither nothing is written. Each
 * time must be one a writer whose clock reads `now` (ms) may store
 * (content-activity.mjs's acceptedTime), so a future time can't pin a Page
 * to the top. Each stored time only moves
 * forward, and a purged Page's marker takes nothing.
 * @param {SearchStorage} storage
 * @param {{ pageId: string, editedAt?: string, openedAt?: string, now?: number }} options
 */
export function recordPageActivity(storage, { pageId, editedAt, openedAt, now = Date.now() }) {
  if (typeof pageId !== "string" || !pageId) throw new TypeError("pageId is required");
  /**
   * @param {string | undefined} value
   * @param {string} label
   * @returns {number}
   */
  const ms = (value, label) => {
    if (value === undefined) return 0;
    if (acceptedTime(value, now) === null)
      throw new TypeError(`${label} must be an ISO time the clock allows`);
    return Date.parse(value);
  };
  const edited = ms(editedAt, "editedAt");
  const opened = ms(openedAt, "openedAt");
  if (!edited && !opened) return;
  storage.sql.exec(
    `INSERT INTO page_activity (page_id, edited_ms, opened_ms, touched_ms) VALUES (?, ?, ?, ?)
    ON CONFLICT (page_id) DO UPDATE SET
      edited_ms = max(edited_ms, excluded.edited_ms),
      opened_ms = max(opened_ms, excluded.opened_ms),
      touched_ms = max(touched_ms, excluded.touched_ms)
    WHERE page_activity.purged = 0`,
    pageId,
    edited,
    opened,
    Math.max(edited, opened),
  );
}

/**
 * This account's most recently touched Pages, newest first, as
 * `[page_id, edited_ms, opened_ms]` triples: the activity a member's Catalog
 * sends with a search of another owner's index, and the record of recently
 * touched Pages whose text is outside this index. Purged markers are left
 * out.
 * @param {SearchStorage} storage
 * @param {number} [limit]
 * @returns {ActivityTriple[]}
 */
export function recentPageActivity(storage, limit = SEARCH_ACTIVITY_MAX) {
  const rows = /** @type {SqlCursor<PageActivityRow>} */ (
    storage.sql.exec(
      `SELECT page_id, edited_ms, opened_ms FROM page_activity WHERE purged = 0
      ORDER BY touched_ms DESC, page_id DESC LIMIT ?`,
      limit,
    )
  ).toArray();
  return rows.map((row) => [row.page_id, row.edited_ms, row.opened_ms]);
}

/** The Page ids of `candidates`, in order, whose index row is missing,
 * incomplete, built before `builderVersion`, or older than the candidate's
 * content time: the Pages a backfill pass must ask their hosts for. Each
 * candidate is `{ pageId, contentMs }`, `contentMs` the content time the
 * Catalog's entry holds in ms or null when it has none, or a bare Page id,
 * which has none. A tombstoned Page is among them; its host decides whether
 * to push it. One statement, a keyed lookup per candidate.
 * @param {SearchStorage} storage
 * @param {IndexCandidate[]} candidates
 * @param {number} builderVersion
 * @returns {string[]}
 */
export function pagesToIndex(storage, candidates, builderVersion) {
  const rows = /** @type {SqlCursor<PageIdRow>} */ (
    storage.sql.exec(
      `SELECT j.value ->> '$.pageId' AS page_id FROM json_each(?) j
      WHERE NOT EXISTS (SELECT 1 FROM search_pages p
        WHERE p.page_id = j.value ->> '$.pageId' AND p.complete = 1 AND p.builder_version = ?
          AND p.content_ms >= coalesce(j.value ->> '$.contentMs', 0))
      ORDER BY j.key`,
      JSON.stringify(
        candidates.map((candidate) =>
          typeof candidate === "string"
            ? { pageId: candidate, contentMs: null }
            : { pageId: candidate.pageId, contentMs: candidate.contentMs ?? null },
        ),
      ),
      builderVersion,
    )
  ).toArray();
  return rows.map((row) => row.page_id);
}

/** The Page ids of the live rows (not tombstones) whose Page is not in
 * `listed`, in Page id order: rows the account's entries no longer list,
 * which the backfill asks their hosts about. One statement.
 * @param {SearchStorage} storage
 * @param {string[]} listed
 * @returns {string[]}
 */
export function unlistedPages(storage, listed) {
  const rows = /** @type {SqlCursor<PageIdRow>} */ (
    storage.sql.exec(
      `SELECT page_id FROM search_pages
      WHERE removed = 0 AND page_id NOT IN (SELECT value FROM json_each(?))
      ORDER BY page_id`,
      JSON.stringify(listed),
    )
  ).toArray();
  return rows.map((row) => row.page_id);
}

/** The stored fence revisions of each of `pageIds` that has a row: a Map
 * from Page id to `{ aclRevision, lifecycleRevision }`.
 * @param {SearchStorage} storage
 * @param {string[]} pageIds
 * @returns {Map<string, IndexFence>}
 */
export function indexFences(storage, pageIds) {
  const rows = /** @type {SqlCursor<PageFenceRow>} */ (
    storage.sql.exec(
      `SELECT page_id, acl_revision, lifecycle_revision FROM search_pages
      WHERE page_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(pageIds),
    )
  ).toArray();
  return new Map(
    rows.map((row) => [
      row.page_id,
      { aclRevision: row.acl_revision, lifecycleRevision: row.lifecycle_revision },
    ]),
  );
}

/**
 * Delete every row of `pageIds`, in one transaction: their sections (and so
 * their FTS entries), their `search_pages` rows, fence and tombstone
 * included, and their backfill rows. Only for a Page whose host answered
 * that it is deleted or has no record. Page ids are never reused, so no
 * later push for the Page needs the fence to refuse it; a push delayed from
 * before the deletion can write the row again, and the next sweep removes
 * it again.
 * @param {SearchStorage} storage
 * @param {string[]} pageIds
 */
export function dropIndexedPages(storage, pageIds) {
  if (!pageIds.length) return;
  const ids = JSON.stringify(pageIds);
  storage.transactionSync(() => {
    storage.sql.exec(
      "DELETE FROM search_sections WHERE page_id IN (SELECT value FROM json_each(?))",
      ids,
    );
    storage.sql.exec(
      "DELETE FROM search_pages WHERE page_id IN (SELECT value FROM json_each(?))",
      ids,
    );
    storage.sql.exec(
      "DELETE FROM search_backfill WHERE page_id IN (SELECT value FROM json_each(?))",
      ids,
    );
  });
}

/** The backfill backoff of each of `pageIds` that has a row: a Map from
 * Page id to `{ attempts, retryMs, eligible }`.
 * @param {SearchStorage} storage
 * @param {string[]} pageIds
 * @returns {Map<string, BackfillBackoffEntry>}
 */
export function backfillBackoff(storage, pageIds) {
  const rows = /** @type {SqlCursor<BackfillBackoffRow>} */ (
    storage.sql.exec(
      `SELECT page_id, attempts, retry_ms, eligible FROM search_backfill
      WHERE page_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(pageIds),
    )
  ).toArray();
  return new Map(
    rows.map((row) => [
      row.page_id,
      { attempts: row.attempts, retryMs: row.retry_ms, eligible: row.eligible === 1 },
    ]),
  );
}

/** Record that the hosts of `pageIds` answered and there is nothing more to
 * ask (`eligible = 0`, see the `search_backfill` migration): no backfill
 * pass asks for them again until a push for them applies
 * (clearBackfillBackoff).
 * @param {SearchStorage} storage
 * @param {string[]} pageIds
 */
export function markBackfillIneligible(storage, pageIds) {
  if (!pageIds.length) return;
  storage.sql.exec(
    `INSERT INTO search_backfill (page_id, attempts, retry_ms, eligible)
      SELECT value, 0, 0, 0 FROM json_each(?) WHERE true
    ON CONFLICT (page_id) DO UPDATE SET eligible = 0`,
    JSON.stringify(pageIds),
  );
}

/** Record one more unanswered ask for each of `pageIds`, in one
 * transaction: its attempts go up by one, and `retryAt(attempts)` gives the
 * time in ms before which no pass asks again, for the new attempt count.
 * @param {SearchStorage} storage
 * @param {string[]} pageIds
 * @param {(attempts: number) => number} retryAt
 */
export function raiseBackfillBackoff(storage, pageIds, retryAt) {
  if (!pageIds.length) return;
  storage.transactionSync(() => {
    const known = backfillBackoff(storage, pageIds);
    for (const pageId of pageIds) {
      const attempts = (known.get(pageId)?.attempts ?? 0) + 1;
      storage.sql.exec(
        `INSERT INTO search_backfill (page_id, attempts, retry_ms) VALUES (?, ?, ?)
        ON CONFLICT (page_id) DO UPDATE SET attempts = excluded.attempts, retry_ms = excluded.retry_ms`,
        pageId,
        attempts,
        retryAt(attempts),
      );
    }
  });
}

/** Drop the backfill backoff of `pageIds`.
 * @param {SearchStorage} storage
 * @param {string[]} pageIds
 */
export function clearBackfillBackoff(storage, pageIds) {
  if (!pageIds.length) return;
  storage.sql.exec(
    "DELETE FROM search_backfill WHERE page_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(pageIds),
  );
}

/** Row counts without tombstones: `{ pages, sections, incomplete }`,
 * sections without title rows.
 * @param {SearchStorage} storage
 * @returns {SearchIndexStats}
 */
export function indexStats(storage) {
  return /** @type {SearchIndexStats} */ (
    storage.sql
      .exec(
        `SELECT
          (SELECT count(*) FROM search_pages WHERE removed = 0) AS pages,
          (SELECT count(*) FROM search_sections WHERE kind = 'section') AS sections,
          (SELECT count(*) FROM search_pages WHERE removed = 0 AND complete = 0) AS incomplete`,
      )
      .one()
  );
}

/** @param {unknown} activity */
function validateActivity(activity) {
  if (activity === "own") return;
  if (!Array.isArray(activity) || activity.length > SEARCH_ACTIVITY_MAX)
    throw new SearchError(`activity must be "own" or at most ${SEARCH_ACTIVITY_MAX} entries`);
  const seen = new Set();
  for (const entry of activity) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 3 ||
      typeof entry[0] !== "string" ||
      !entry[0] ||
      seen.has(entry[0]) ||
      !isCount(entry[1]) ||
      !isCount(entry[2])
    )
      throw new SearchError("each activity entry must be [page_id, edited_ms, opened_ms], once");
    seen.add(entry[0]);
  }
}

/**
 * @param {{
 *   query: string,
 *   pageIds?: string[],
 *   limit: number,
 *   window?: number,
 *   sort: SearchSort,
 *   source?: SearchPushSource,
 *   activity: "own" | ActivityTriple[],
 *   now: number,
 * }} params
 * @returns {string | null}
 */
function validateSearch({ query, pageIds, limit, window, sort, source, activity, now }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT)
    throw new SearchError(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
  if (
    window !== undefined &&
    (!Number.isSafeInteger(window) || window < 1 || window > SEARCH_CANDIDATE_WINDOW_MAX)
  )
    throw new SearchError(`window must be an integer from 1 to ${SEARCH_CANDIDATE_WINDOW_MAX}`);
  if (!SEARCH_SORTS.includes(sort)) throw new SearchError("sort must be 'relevance' or 'recent'");
  validateActivity(activity);
  if (
    pageIds !== undefined &&
    (!Array.isArray(pageIds) || !pageIds.every((id) => typeof id === "string"))
  )
    throw new SearchError("pageIds must be an array of Page ids");
  if (source !== undefined && !SEARCH_PUSH_SOURCES.includes(source))
    throw new SearchError(`source must be one of ${SEARCH_PUSH_SOURCES.join(", ")}`);
  if (!Number.isFinite(now)) throw new SearchError("now must be a time in ms");
  return ftsQuery(query);
}

/** SQL conditions on `column` keeping the listed Page ids (`pageIds`, and
 * `only` when given), with their bindings. Each is a keyed lookup through
 * json_each.
 * @param {string} column
 * @param {...(string[] | undefined)} lists
 * @returns {{ where: string, bindings: string[] }}
 */
function idFilter(column, ...lists) {
  const kept = lists.filter((list) => list !== undefined);
  return {
    where: kept.map(() => ` AND ${column} IN (SELECT value FROM json_each(?))`).join(""),
    bindings: kept.map((list) => JSON.stringify(list)),
  };
}

/** The SQL condition keeping rows whose push `source` is `source`, with its
 * binding; nothing when `source` is undefined.
 * @param {SearchPushSource | undefined} source
 * @returns {{ where: string, bindings: SearchPushSource[] }}
 */
const sourceFilter = (source) =>
  source === undefined
    ? { where: "", bindings: [] }
    : { where: " AND p.source = ?", bindings: [source] };

const PAGE_COLUMNS = "p.page_id, p.title, p.source, p.content_updated_at, p.content_ms";

/** Matching Pages with their best row score, in `order`, at most `limit`
 * (-1 for all). `only` restricts them to those ids, `source` to that push
 * source.
 * @param {Sql} sql
 * @param {string} expression
 * @param {{
 *   pageIds?: string[],
 *   only?: string[],
 *   source?: SearchPushSource,
 *   order: string,
 *   limit: number,
 * }} options
 * @returns {MatchingPageRow[]}
 */
function matchingPages(sql, expression, { pageIds, only, source, order, limit }) {
  if (only?.length === 0) return [];
  const filter = idFilter("s.page_id", pageIds, only);
  const bySource = sourceFilter(source);
  return /** @type {SqlCursor<MatchingPageRow>} */ (
    sql.exec(
      `WITH hits AS MATERIALIZED (
        SELECT s.page_id, s.kind,
          bm25(search_fts, ?, ?) * CASE s.kind WHEN 'title' THEN ? ELSE 1.0 END AS score
        FROM search_fts
        JOIN search_sections s ON s.id = search_fts.rowid
        WHERE search_fts MATCH ?${filter.where}
      )
      SELECT ${PAGE_COLUMNS}, min(h.score) AS text_rank, max(h.kind = 'title') AS title_match
      FROM hits h JOIN search_pages p ON p.page_id = h.page_id
      WHERE p.removed = 0${bySource.where}
      GROUP BY h.page_id
      ORDER BY ${order}
      LIMIT ?`,
      SEARCH_WEIGHTS.heading,
      SEARCH_WEIGHTS.body,
      SEARCH_TITLE_BOOST,
      expression,
      ...filter.bindings,
      ...bySource.bindings,
      limit,
    )
  ).toArray();
}

/** Indexed Pages, newest content first, at most `limit` (-1 for all).
 * @param {Sql} sql
 * @param {{
 *   pageIds?: string[],
 *   only?: string[],
 *   source?: SearchPushSource,
 *   limit: number,
 * }} options
 * @returns {ListedPageRow[]}
 */
function listedPages(sql, { pageIds, only, source, limit }) {
  if (only?.length === 0) return [];
  const filter = idFilter("p.page_id", pageIds, only);
  const bySource = sourceFilter(source);
  return /** @type {SqlCursor<ListedPageRow>} */ (
    sql.exec(
      `SELECT ${PAGE_COLUMNS}, NULL AS text_rank, 0 AS title_match
      FROM search_pages p
      WHERE p.removed = 0${filter.where}${bySource.where}
      ORDER BY p.content_ms DESC, p.page_id
      LIMIT ?`,
      ...filter.bindings,
      ...bySource.bindings,
      limit,
    )
  ).toArray();
}

/** `parts`' rows, each Page once.
 * @template {{ page_id: string }} T
 * @param {...T[]} parts
 * @returns {T[]}
 */
function union(...parts) {
  /** @type {Map<string, T>} */
  const byPage = new Map();
  for (const row of parts.flat()) if (!byPage.has(row.page_id)) byPage.set(row.page_id, row);
  return [...byPage.values()];
}

// Equal text scores share a position (textPosition), so the newest content
// among them is the one the candidate cut keeps.
const TEXT_ORDER = "text_rank, p.content_ms DESC, h.page_id";
const NEWEST_ORDER = "p.content_ms DESC, h.page_id";
/** The text position of `rows[index]` in text order, from 1. Rows with the
 * same text score share the position of the first of them; Page id breaks
 * the tie only after recency (compareHits).
 * @param {MatchingPageRow[]} rows
 * @param {number} index
 * @returns {number}
 */
function textPosition(rows, index) {
  let first = index;
  while (first > 0 && rows[first - 1].text_rank === rows[index].text_rank) first--;
  return first + 1;
}

/**
 * @param {MatchingPageRow} a
 * @param {MatchingPageRow} b
 * @returns {number}
 */
const byText = (a, b) =>
  a.text_rank - b.text_rank || (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0);

/** Phase 2: the best `section` rows of `hits`' Pages, with snippets, added
 * to each hit's `sections`.
 * @param {Sql} sql
 * @param {string} expression
 * @param {SearchHit[]} hits
 */
function attachSections(sql, expression, hits) {
  if (!hits.length) return;
  const byPage = new Map(hits.map((hit) => [hit.page_id, hit]));
  const rows = /** @type {SqlCursor<SearchSectionMatchRow>} */ (
    sql.exec(
      `WITH hits AS MATERIALIZED (
        SELECT s.id, s.page_id, s.ordinal, s.anchor, s.node_id, s.heading, s.heading_path,
          bm25(search_fts, ?, ?) AS score
        FROM search_fts
        JOIN search_sections s ON s.id = search_fts.rowid
        WHERE search_fts MATCH ? AND s.kind = 'section'
          AND s.page_id IN (SELECT value FROM json_each(?))
      ),
      ranked AS (
        SELECT hits.*, row_number() OVER (PARTITION BY page_id ORDER BY score, ordinal) AS n
        FROM hits
      )
      SELECT r.page_id, r.ordinal, r.anchor, r.node_id, r.heading, r.heading_path,
        (SELECT snippet(search_fts, -1, ?, ?, ?, ?) FROM search_fts
          WHERE search_fts MATCH ? AND search_fts.rowid = r.id) AS snippet
      FROM ranked r WHERE r.n <= ?
      ORDER BY r.page_id, r.n`,
      SEARCH_WEIGHTS.heading,
      SEARCH_WEIGHTS.body,
      expression,
      JSON.stringify([...byPage.keys()]),
      SNIPPET_OPEN,
      SNIPPET_CLOSE,
      SNIPPET_ELLIPSIS,
      SNIPPET_TOKENS,
      expression,
      SEARCH_SECTIONS_PER_PAGE,
    )
  ).toArray();
  for (const row of rows)
    /** @type {SearchHit} */ (byPage.get(row.page_id)).sections.push({
      ordinal: row.ordinal,
      anchor: row.anchor,
      node_id: row.node_id,
      heading: row.heading || null,
      heading_path: JSON.parse(row.heading_path),
      snippet: row.snippet,
    });
}

/** Best first: under `relevance` by score (a null score last), then
 * recency_ms; under `recent` by recency_ms; then by Page id.
 * @param {SearchSort} sort
 * @returns {(a: SearchHit, b: SearchHit) => number}
 */
function compareHits(sort) {
  /** @param {SearchHit} hit */
  const scoreOf = (hit) => hit.score ?? -Infinity;
  /** @param {SearchHit} a @param {SearchHit} b */
  const byScore = (a, b) => (scoreOf(a) > scoreOf(b) ? -1 : scoreOf(a) < scoreOf(b) ? 1 : 0);
  /** @param {SearchHit} a @param {SearchHit} b */
  const byRecency = (a, b) => b.recency_ms - a.recency_ms;
  /** @param {SearchHit} a @param {SearchHit} b */
  const byId = (a, b) => (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0);
  return sort === "recent"
    ? (a, b) => byRecency(a, b) || byId(a, b)
    : (a, b) => byScore(a, b) || byRecency(a, b) || byId(a, b);
}

/**
 * Candidate Pages for `query`, best first: `[{ page_id, title, source,
 * content_updated_at, text_rank, score, recency_ms, title_match, sections
 * }]`, each section `{ ordinal, anchor, node_id, heading, heading_path,
 * snippet }`. `text_rank` is bm25's score in this index (lower is better);
 * `score` is rankScore (higher is better), null when the hits have no text
 * order; `recency_ms` is recencyMs.
 *
 * - `activity`: the searching person's activity, at most
 *   SEARCH_ACTIVITY_MAX `[page_id, edited_ms, opened_ms]` triples. `"own"`
 *   reads this account's recentPageActivity; a member's Catalog searching
 *   this index sends its own (an empty array is none).
 * - `pageIds` keeps the listed Pages. A Project search passes the Page ids
 *   the Project owner's Catalog derives from its location entries.
 * - `source`, `owned` or `shared`, keeps the Pages pushed with that source,
 *   before ranking and the limit, so a filtered search still fills its
 *   limit.
 * - `sort: 'relevance'`: the SEARCH_CANDIDATE_LIMIT best text matches plus
 *   every match in the activity list, ranked by rankScore with text
 *   positions counted over that set.
 * - `sort: 'recent'`: the `limit` matches with the newest content plus every
 *   match in the activity list, ordered by recencyMs.
 * - A query with nothing searchable: the `limit` Pages with the newest
 *   content plus the indexed Pages in the activity list, ordered by
 *   recencyMs, with no sections.
 * - `window`, when given, takes the place of `limit` as the number of
 *   candidates, up to SEARCH_CANDIDATE_WINDOW_MAX. The order does not
 *   depend on it, so a wider window extends a narrower one.
 *
 * Candidates only: see the module header.
 * @param {SearchStorage} storage
 * @param {SearchIndexOptions} options
 * @returns {SearchHit[]}
 */
export function searchIndex(
  storage,
  {
    query,
    pageIds,
    limit: requested = SEARCH_DEFAULT_LIMIT,
    window,
    sort = "relevance",
    source,
    activity = "own",
    now = Date.now(),
  },
) {
  const expression = validateSearch({
    query,
    pageIds,
    limit: requested,
    window,
    sort,
    source,
    activity,
    now,
  });
  const limit = window ?? requested;
  const { sql } = storage;
  const entries = activity === "own" ? recentPageActivity(storage) : activity;
  const touched = new Map(
    entries.map(([pageId, editedMs, openedMs]) => [pageId, { editedMs, openedMs }]),
  );
  const only = [...touched.keys()];
  /** @param {SearchCandidateRow} row @returns {PageRecencyTimes} */
  const timesOf = (row) => ({
    contentMs: row.content_ms,
    editedMs: touched.get(row.page_id)?.editedMs ?? 0,
    openedMs: touched.get(row.page_id)?.openedMs ?? 0,
  });
  /**
   * @param {SearchCandidateRow} row
   * @param {number | null} score
   * @returns {SearchHit}
   */
  const hitOf = (row, score) => ({
    page_id: row.page_id,
    title: row.title,
    source: row.source,
    content_updated_at: row.content_updated_at,
    text_rank: row.text_rank,
    score,
    recency_ms: recencyMs(timesOf(row)),
    title_match: Boolean(row.title_match),
    sections: [],
  });
  /** @type {SearchHit[]} */
  let hits;
  if (!expression) {
    hits = union(
      listedPages(sql, { pageIds, source, limit }),
      listedPages(sql, { pageIds, only, source, limit: -1 }),
    ).map((row) => hitOf(row, null));
  } else if (sort === "recent") {
    hits = union(
      matchingPages(sql, expression, { pageIds, source, order: NEWEST_ORDER, limit }),
      matchingPages(sql, expression, { pageIds, only, source, order: TEXT_ORDER, limit: -1 }),
    ).map((row) => hitOf(row, null));
  } else {
    hits = union(
      matchingPages(sql, expression, {
        pageIds,
        source,
        order: TEXT_ORDER,
        limit: SEARCH_CANDIDATE_LIMIT,
      }),
      matchingPages(sql, expression, { pageIds, only, source, order: TEXT_ORDER, limit: -1 }),
    )
      .sort(byText)
      .map((row, index, rows) =>
        hitOf(row, rankScore(textPosition(rows, index), timesOf(row), now)),
      );
  }
  hits = hits.sort(compareHits(expression ? sort : "recent")).slice(0, limit);
  if (expression) attachSections(sql, expression, hits);
  return hits;
}

/**
 * Combine hit lists from several indexes, each searched with the same
 * person's activity, into one list. Scores compare across indexes (see
 * rankScore), so this only drops a repeated Page (its better hit stays),
 * sorts as searchIndex sorts and cuts to `limit`. Pure.
 * @template {SearchHit} [T=SearchHit]
 * @param {T[][]} lists
 * @param {{ limit?: number, sort?: SearchSort }} [options]
 * @returns {T[]}
 */
export function mergeHits(lists, { limit = SEARCH_DEFAULT_LIMIT, sort = "relevance" } = {}) {
  const compare = compareHits(sort);
  /** @type {Map<string, T>} */
  const best = new Map();
  for (const hit of lists.flat()) {
    const kept = best.get(hit.page_id);
    if (!kept || compare(hit, kept) < 0) best.set(hit.page_id, hit);
  }
  return [...best.values()].sort(compare).slice(0, limit);
}

/**
 * `hits` from this owner's index, labelled for a Project member: `source:
 * "project"`, `owner`, and each Page's `project_id` from `projectOf` (Map
 * of Page id to Project id). The owner's Catalog applies it with the
 * placement it derives now from its location entries, so a hit whose Page
 * is in none of the asked Projects, one that moved out since, is dropped.
 * Pure. The member's Catalog still confirms its membership of each Project
 * before showing a hit.
 * @param {SearchHit[]} hits
 * @param {{ owner: string, projectOf: Map<string, string> }} options
 * @returns {ProjectSearchHit[]}
 */
export function asProjectHits(hits, { owner, projectOf }) {
  return hits.flatMap((hit) =>
    projectOf.has(hit.page_id)
      ? [
          {
            ...hit,
            source: /** @type {const} */ ("project"),
            owner,
            project_id: /** @type {string} */ (projectOf.get(hit.page_id)),
          },
        ]
      : [],
  );
}

/**
 * Clear the rebuildable part of the index: every section row and so every
 * FTS entry, with every live Page marked incomplete. Each `search_pages`
 * row keeps its revisions, snapshot and `removed`, and tombstones stay, so
 * no revocation is lost. A host re-pushing its current state then passes
 * the fence at the equal revision and is answered with every key missing.
 * @param {SearchStorage} storage
 */
export function clearSearchText(storage) {
  storage.transactionSync(() => {
    storage.sql.exec("DELETE FROM search_sections");
    storage.sql.exec("UPDATE search_pages SET complete = 0 WHERE removed = 0");
  });
}
