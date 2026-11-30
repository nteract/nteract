/**
 * One account's full-text search index, in the SQLite storage of that
 * account's Catalog Durable Object. Every function is synchronous and takes
 * the object's `ctx.storage`.
 *
 * Two table families, each with its own migration chain and version table:
 *
 * - Projection (`search_schema`): `search_pages`, `search_sections` and
 *   `search_fts`. Derived from the Page hosts, which push each Page's
 *   section rows (worker/search-push.mjs) to every account that can read
 *   it. Any of it can be dropped and rebuilt by asking the Page hosts to
 *   push again; nothing here is the only copy of a fact.
 * - Normative (`page_activity_schema`): `page_activity`, when this account's
 *   person last edited and last opened a Page. It is the only copy. No
 *   rebuild, removal or migration of the projection may clear it.
 *
 * A push is fenced by the Page host's content time: a push older than the
 * stored one changes nothing, so a late flush can't replace newer text.
 * Section rows are keyed by their section hash; a kept row keeps its id and
 * FTS entry and takes only its new ordinal.
 *
 * searchIndex and mergeHits return CANDIDATES. A row can outlive the access
 * that put it here: a `shared` hit must be confirmed with its Page host
 * before any title, heading or snippet from it is shown, and a Project hit
 * from another owner's index needs the caller's Project membership
 * confirmed. This module does neither.
 *
 * Ranking is the text score (bm25, lower is better) scaled up by recency:
 * when the searching person last touched the Page and when its content last
 * changed. boostedRank is that one definition; SQL only orders by text.
 * Times are integer milliseconds and every date calculation is in JS.
 *
 * Every index ranks with the searching person's activity. In their own
 * Catalog that is the `page_activity` table. A Project member's Catalog
 * searching the Project owner's index sends its own recent activity
 * (recentPageActivity) in the search request; those times reach the owner's
 * Catalog object only inside that request and are never stored there. Lists
 * from several indexes are then ranked alike, and mergeHits only combines
 * them.
 */
import { validTime } from "./content-activity.mjs";
import { migrateObjectSchema } from "./object-sql-schema.mjs";
import {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SEARCH_SECTIONS_PER_PAGE,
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
  SEARCH_ROW_MAX_BYTES,
} from "../model/search-sections.mjs";

export const SEARCH_INDEX_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "search_index",
    statements: Object.freeze([
      // Projection: one row per indexed Page, the write fence. `complete` is
      // 0 until every key of the last applied push's order has a row.
      `CREATE TABLE IF NOT EXISTS search_pages (
        page_id TEXT PRIMARY KEY,
        source TEXT NOT NULL CHECK (source IN ('owned', 'shared')),
        project_id TEXT,
        title TEXT NOT NULL,
        content_updated_at TEXT NOT NULL,
        content_ms INTEGER NOT NULL,
        builder_version INTEGER NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        complete INTEGER NOT NULL DEFAULT 0,
        indexed_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS search_pages_project ON search_pages (project_id)`,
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
]);

export const PAGE_ACTIVITY_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "page_activity",
    statements: Object.freeze([
      // Normative: the only record of when this account's person last edited
      // and opened each Page, in ms (0 for never). A row may name a Page whose
      // text is in another account's index.
      `CREATE TABLE IF NOT EXISTS page_activity (
        page_id TEXT PRIMARY KEY,
        edited_ms INTEGER NOT NULL DEFAULT 0,
        opened_ms INTEGER NOT NULL DEFAULT 0
      )`,
    ]),
  }),
]);

/** Apply the projection's pending migrations. */
export function migrateSearchIndex(storage, now) {
  return migrateObjectSchema(storage, {
    table: "search_schema",
    migrations: SEARCH_INDEX_MIGRATIONS,
    ...(now && { now }),
  });
}

/** Apply the activity table's pending migrations. */
export function migratePageActivity(storage, now) {
  return migrateObjectSchema(storage, {
    table: "page_activity_schema",
    migrations: PAGE_ACTIVITY_MIGRATIONS,
    ...(now && { now }),
  });
}

/** The most Pages phase 1 of a search keeps, by text score, before recency
 * reorders them. A Page whose text ranks below this cut is not returned even
 * when recency would lift it. */
export const SEARCH_CANDIDATE_LIMIT = 500;
/** The most activity entries a search request carries, and the default
 * count recentPageActivity returns. */
export const SEARCH_ACTIVITY_MAX = 200;
/** Recency weights. `mine` scales when this account's person last edited or
 * opened the Page, `content` when anyone last changed it; each term halves
 * after `halfLifeDays`. */
export const SEARCH_RECENCY = Object.freeze({ mine: 1, content: 0.5, halfLifeDays: 14 });
export const SEARCH_SOURCES = Object.freeze(["owned", "shared"]);
export const SEARCH_SORTS = Object.freeze(["relevance", "recent"]);

const DAY_MS = 24 * 60 * 60 * 1000;
const TITLE_KEY = "title";
const encoder = new TextEncoder();
const utf8 = (text) => encoder.encode(text).length;
const invalid = (message) => new SearchError(message, "invalid_push");
const nullableString = (value) => value === null || typeof value === "string";

/** One recency term: `weight` at age 0, half of it after the half-life. A
 * time of 0 is "never" and gives nothing; a future time counts as now. */
function recencyTerm(weight, ms, now) {
  if (!ms) return 0;
  const days = Math.max(0, now - ms) / DAY_MS;
  return weight / (1 + days / SEARCH_RECENCY.halfLifeDays);
}

/** A Page's rank from its text score and times (all ms; 0 for never).
 * bm25 scores are negative, so the larger multiplier ranks higher. */
export function boostedRank(textRank, { contentMs, editedMs, openedMs }, now) {
  return (
    textRank *
    (1 +
      recencyTerm(SEARCH_RECENCY.mine, Math.max(editedMs, openedMs), now) +
      recencyTerm(SEARCH_RECENCY.content, contentMs, now))
  );
}

/** The time a `recent` sort orders by: the latest of the content time and
 * the searching person's edit and open times. */
export function recencyMs({ contentMs, editedMs, openedMs }) {
  return Math.max(contentMs, editedMs, openedMs);
}

function validatePush(push, source) {
  if (!SEARCH_SOURCES.includes(source)) throw invalid("source must be 'owned' or 'shared'");
  if (typeof push?.page_id !== "string" || !push.page_id) throw invalid("page_id is required");
  if (typeof push.title !== "string") throw invalid("title must be a string");
  if (!validTime(push.content_updated_at)) throw invalid("content_updated_at must be an ISO time");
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
      !row.heading_path.every((heading) => typeof heading === "string")
    )
      throw invalid("a row has the wrong shape");
    const bytes = utf8(row.text);
    if (bytes > SEARCH_ROW_MAX_BYTES)
      throw invalid(`a row's text is over ${SEARCH_ROW_MAX_BYTES} bytes`);
    total += bytes + utf8(row.heading ?? "");
  }
  if (total > SEARCH_PAGE_MAX_BYTES)
    throw invalid(`the text is over ${SEARCH_PAGE_MAX_BYTES} bytes`);
}

/** Write the title row when it is absent or its text changed. Returns the
 * rows written. */
function writeTitleRow(sql, pageId, title) {
  const heading = cleanText(title);
  const [row] = sql
    .exec("SELECT id, heading FROM search_sections WHERE page_id = ? AND kind = 'title'", pageId)
    .toArray();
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
 * new ordinals. Returns the keys still present and the rows removed. */
function keepSections(sql, pageId, ordinals) {
  const stored = sql
    .exec(
      "SELECT id, hash, ordinal FROM search_sections WHERE page_id = ? AND kind = 'section'",
      pageId,
    )
    .toArray();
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
 * `{ page_id, title, content_updated_at, builder_version, truncated, order,
 * rows }`, as one transaction. `source` is `owned` or `shared`;
 * `projectId` sets the Page's Project, null clears it, and undefined keeps
 * the stored one. Returns `{ applied, missing, written, removed }`:
 * `applied` is false, and nothing changed, when the index holds a later
 * content time; `missing` lists the keys of `order` still without a row,
 * which the host answers with rowsForMissing. Throws SearchError
 * `invalid_push` for a push outside the section builder's budgets.
 */
export function applyPagePush(storage, push, { source, projectId, now = Date.now() }) {
  validatePush(push, source);
  const { sql } = storage;
  return storage.transactionSync(() => {
    const [stored] = sql
      .exec(
        "SELECT content_updated_at, project_id FROM search_pages WHERE page_id = ?",
        push.page_id,
      )
      .toArray();
    if (stored && stored.content_updated_at > push.content_updated_at)
      return { applied: false, missing: [], written: 0, removed: 0 };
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
    const missing = push.order.filter((key) => !present.has(key));
    sql.exec(
      `INSERT INTO search_pages (page_id, source, project_id, title, content_updated_at,
        content_ms, builder_version, truncated, complete, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (page_id) DO UPDATE SET
        source = excluded.source, project_id = excluded.project_id, title = excluded.title,
        content_updated_at = excluded.content_updated_at, content_ms = excluded.content_ms,
        builder_version = excluded.builder_version, truncated = excluded.truncated,
        complete = excluded.complete, indexed_at = excluded.indexed_at`,
      push.page_id,
      source,
      projectId === undefined ? (stored?.project_id ?? null) : projectId,
      push.title,
      push.content_updated_at,
      Date.parse(push.content_updated_at),
      push.builder_version,
      push.truncated ? 1 : 0,
      missing.length ? 0 : 1,
      now,
    );
    return { applied: true, missing, written, removed };
  });
}

/** Drop a Page's index rows. Its `page_activity` row stays. */
export function removePage(storage, pageId) {
  storage.transactionSync(() => {
    storage.sql.exec("DELETE FROM search_sections WHERE page_id = ?", pageId);
    storage.sql.exec("DELETE FROM search_pages WHERE page_id = ?", pageId);
  });
}

/** Drop this account's activity for a purged Page. */
export function forgetPageActivity(storage, pageId) {
  storage.sql.exec("DELETE FROM page_activity WHERE page_id = ?", pageId);
}

/**
 * Set or clear (null) the Project of an indexed Page. Returns whether the
 * index holds the Page. A Page's Project is derived from the owner's
 * Catalog location entries by walking parents to the root, so a move must
 * set it on every Page in the moved subtree.
 */
export function setPageProject(storage, pageId, projectId) {
  return (
    storage.sql.exec("UPDATE search_pages SET project_id = ? WHERE page_id = ?", projectId, pageId)
      .rowsWritten > 0
  );
}

/** Record that this account's person edited or opened a Page, at ISO
 * times; either may be omitted. Each stored time only moves forward. */
export function recordPageActivity(storage, { pageId, editedAt, openedAt }) {
  if (typeof pageId !== "string" || !pageId) throw new TypeError("pageId is required");
  const ms = (value, label) => {
    if (value === undefined) return 0;
    if (!validTime(value)) throw new TypeError(`${label} must be an ISO time`);
    return Date.parse(value);
  };
  storage.sql.exec(
    `INSERT INTO page_activity (page_id, edited_ms, opened_ms) VALUES (?, ?, ?)
    ON CONFLICT (page_id) DO UPDATE SET
      edited_ms = max(edited_ms, excluded.edited_ms),
      opened_ms = max(opened_ms, excluded.opened_ms)`,
    pageId,
    ms(editedAt, "editedAt"),
    ms(openedAt, "openedAt"),
  );
}

/**
 * This account's most recently touched Pages, newest first, as
 * `[page_id, edited_ms, opened_ms]` triples: the activity a member's Catalog
 * sends with a search of another owner's index, and the record of recently
 * touched Pages whose text is outside this index.
 */
export function recentPageActivity(storage, limit = SEARCH_ACTIVITY_MAX) {
  return storage.sql
    .exec(
      `SELECT page_id, edited_ms, opened_ms FROM page_activity
      ORDER BY max(edited_ms, opened_ms) DESC, page_id LIMIT ?`,
      limit,
    )
    .toArray()
    .map((row) => [row.page_id, row.edited_ms, row.opened_ms]);
}

/** The ids from `pageIds`, in order, that have no complete row built at
 * `builderVersion`: the Pages a backfill pass must ask their hosts for. */
export function pagesToIndex(storage, pageIds, builderVersion) {
  return storage.sql
    .exec(
      `SELECT j.value AS page_id FROM json_each(?) j
      WHERE NOT EXISTS (SELECT 1 FROM search_pages p
        WHERE p.page_id = j.value AND p.complete = 1 AND p.builder_version = ?)
      ORDER BY j.key`,
      JSON.stringify(pageIds),
      builderVersion,
    )
    .toArray()
    .map((row) => row.page_id);
}

/** Row counts: `{ pages, sections, incomplete }`, sections without title
 * rows. */
export function indexStats(storage) {
  return storage.sql
    .exec(
      `SELECT
        (SELECT count(*) FROM search_pages) AS pages,
        (SELECT count(*) FROM search_sections WHERE kind = 'section') AS sections,
        (SELECT count(*) FROM search_pages WHERE complete = 0) AS incomplete`,
    )
    .one();
}

/** SQL conditions on `search_pages p` for the optional filters, with their
 * bindings. */
function pageFilter({ projectId, pageIds }) {
  const where = [];
  const bindings = [];
  if (projectId !== undefined) {
    where.push("p.project_id = ?");
    bindings.push(projectId);
  }
  if (pageIds !== undefined) {
    where.push("p.page_id IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(pageIds));
  }
  return { where: where.length ? `AND ${where.join(" AND ")}` : "", bindings };
}

/** The activity relation a search joins as `a`: this account's table for
 * `"own"`, otherwise the caller's triples bound through json_each. */
function activityRelation(activity) {
  if (activity === "own") return { relation: "page_activity", bindings: [] };
  return {
    relation: `(SELECT value ->> 0 AS page_id, value ->> 1 AS edited_ms, value ->> 2 AS opened_ms
      FROM json_each(?))`,
    bindings: [JSON.stringify(activity)],
  };
}

const isTime = (value) => Number.isSafeInteger(value) && value >= 0;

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
      !isTime(entry[1]) ||
      !isTime(entry[2])
    )
      throw new SearchError("each activity entry must be [page_id, edited_ms, opened_ms], once");
    seen.add(entry[0]);
  }
}

const timesOf = (row) => ({
  contentMs: row.content_ms,
  editedMs: row.edited_ms,
  openedMs: row.opened_ms,
});

const hitOf = (row, text_rank, rank) => ({
  page_id: row.page_id,
  title: row.title,
  source: row.source,
  project_id: row.project_id,
  content_updated_at: row.content_updated_at,
  text_rank,
  rank,
  recency_ms: recencyMs(timesOf(row)),
  title_match: Boolean(row.title_match),
  sections: [],
});

/** Best first: by rank under `relevance` (a null rank last), by recency_ms
 * under `recent`, then by Page id. */
function compareHits(sort) {
  const rankOf = (hit) => hit.rank ?? Infinity;
  const byRank = (a, b) => (rankOf(a) < rankOf(b) ? -1 : rankOf(a) > rankOf(b) ? 1 : 0);
  const byRecency = (a, b) => b.recency_ms - a.recency_ms;
  const byId = (a, b) => (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0);
  return sort === "recent"
    ? (a, b) => byRecency(a, b) || byRank(a, b) || byId(a, b)
    : (a, b) => byRank(a, b) || byRecency(a, b) || byId(a, b);
}

function validateSearch({ query, projectId, pageIds, limit, sort, activity, now }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT)
    throw new SearchError(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
  if (!SEARCH_SORTS.includes(sort)) throw new SearchError("sort must be 'relevance' or 'recent'");
  validateActivity(activity);
  if (projectId !== undefined && typeof projectId !== "string")
    throw new SearchError("projectId must be a string");
  if (
    pageIds !== undefined &&
    (!Array.isArray(pageIds) || !pageIds.every((id) => typeof id === "string"))
  )
    throw new SearchError("pageIds must be an array of Page ids");
  if (!Number.isFinite(now)) throw new SearchError("now must be a time in ms");
  return ftsQuery(query);
}

const PAGE_COLUMNS = `p.page_id, p.title, p.source, p.project_id, p.content_updated_at,
  p.content_ms, coalesce(a.edited_ms, 0) AS edited_ms, coalesce(a.opened_ms, 0) AS opened_ms`;

/** Phase 1: each matching Page's best row score, best first, capped at
 * SEARCH_CANDIDATE_LIMIT. */
function matchingPages(sql, expression, filter, activity) {
  return sql
    .exec(
      `WITH hits AS MATERIALIZED (
        SELECT s.page_id, s.kind,
          bm25(search_fts, ?, ?) * CASE s.kind WHEN 'title' THEN ? ELSE 1.0 END AS score
        FROM search_fts
        JOIN search_sections s ON s.id = search_fts.rowid
        JOIN search_pages p ON p.page_id = s.page_id
        WHERE search_fts MATCH ? ${filter.where}
      )
      SELECT ${PAGE_COLUMNS}, min(h.score) AS text_rank, max(h.kind = 'title') AS title_match
      FROM hits h
      JOIN search_pages p ON p.page_id = h.page_id
      LEFT JOIN ${activity.relation} a ON a.page_id = h.page_id
      GROUP BY h.page_id
      ORDER BY text_rank, h.page_id
      LIMIT ?`,
      SEARCH_WEIGHTS.heading,
      SEARCH_WEIGHTS.body,
      SEARCH_TITLE_BOOST,
      expression,
      ...filter.bindings,
      ...activity.bindings,
      SEARCH_CANDIDATE_LIMIT,
    )
    .toArray();
}

/** The `limit` most recent Pages the filters allow, for a query with
 * nothing to match. The ORDER BY states recencyMs's rule in SQL: the latest
 * of the content, edit and open times, then the Page id. */
function listedPages(sql, filter, activity, limit) {
  return sql
    .exec(
      `SELECT ${PAGE_COLUMNS}, 0 AS title_match
      FROM search_pages p LEFT JOIN ${activity.relation} a ON a.page_id = p.page_id
      WHERE 1 ${filter.where}
      ORDER BY max(p.content_ms, coalesce(a.edited_ms, 0), coalesce(a.opened_ms, 0)) DESC,
        p.page_id
      LIMIT ?`,
      ...activity.bindings,
      ...filter.bindings,
      limit,
    )
    .toArray();
}

/** Phase 2: the best `section` rows of `hits`' Pages, with snippets, added
 * to each hit's `sections`. */
function attachSections(sql, expression, hits) {
  if (!hits.length) return;
  const byPage = new Map(hits.map((hit) => [hit.page_id, hit]));
  const rows = sql
    .exec(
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
    .toArray();
  for (const row of rows)
    byPage.get(row.page_id).sections.push({
      ordinal: row.ordinal,
      anchor: row.anchor,
      node_id: row.node_id,
      heading: row.heading || null,
      heading_path: JSON.parse(row.heading_path),
      snippet: row.snippet,
    });
}

/**
 * Candidate Pages for `query`, best first: `[{ page_id, title, source,
 * project_id, content_updated_at, text_rank, rank, recency_ms, title_match,
 * sections }]`, each section `{ ordinal, anchor, node_id, heading,
 * heading_path, snippet }`.
 *
 * - `sort`: `relevance` orders by boostedRank, `recent` by recency_ms
 *   (recencyMs).
 * - `activity`: the searching person's activity. `"own"` reads this
 *   account's page_activity; a member's Catalog searching this index sends
 *   its own recentPageActivity triples instead (an empty array is none).
 * - `projectId` keeps one Project's Pages; `pageIds` keeps the listed ones.
 * - A query with nothing searchable lists the most recent Pages, with null
 *   ranks and no sections.
 *
 * Candidates only: see the module header.
 */
export function searchIndex(
  storage,
  {
    query,
    projectId,
    pageIds,
    limit = SEARCH_DEFAULT_LIMIT,
    sort = "relevance",
    activity = "own",
    now = Date.now(),
  },
) {
  const expression = validateSearch({ query, projectId, pageIds, limit, sort, activity, now });
  const { sql } = storage;
  const filter = pageFilter({ projectId, pageIds });
  const relation = activityRelation(activity);
  if (!expression)
    return listedPages(sql, filter, relation, limit).map((row) => hitOf(row, null, null));
  const hits = matchingPages(sql, expression, filter, relation)
    .map((row) => hitOf(row, row.text_rank, boostedRank(row.text_rank, timesOf(row), now)))
    .sort(compareHits(sort))
    .slice(0, limit);
  attachSections(sql, expression, hits);
  return hits;
}

/**
 * Combine hit lists from several indexes, each searched with the same
 * person's activity, into one list. Every list was ranked by the same
 * formula, so this only drops a repeated Page (its better hit stays), sorts
 * as searchIndex sorts and cuts to `limit`. Pure.
 */
export function mergeHits(lists, { limit = SEARCH_DEFAULT_LIMIT, sort = "relevance" } = {}) {
  const compare = compareHits(sort);
  const best = new Map();
  for (const hit of lists.flat()) {
    const kept = best.get(hit.page_id);
    if (!kept || compare(hit, kept) < 0) best.set(hit.page_id, hit);
  }
  return [...best.values()].sort(compare).slice(0, limit);
}
