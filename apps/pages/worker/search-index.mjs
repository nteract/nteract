/**
 * D1 full-text index of Page body text, for search.
 *
 * Provenance. The `pages_catalog_search_*` tables are a projection. Each
 * Page host Durable Object holds the normative Page document; these rows are
 * derived from it by model/search-sections.mjs and can be cleared and rebuilt
 * from the Page hosts at any time. Nothing here is the only copy of a fact,
 * and no code may treat a row as proof that a Page holds some text or that a
 * principal may read it. The tables keep their own migration chain and
 * version table (`pages_catalog_search_schema`), apart from the catalog
 * index's, so this schema can be dropped and recreated on its own.
 *
 * Tables:
 *
 * - `pages_catalog_search_pages`: one row per indexed Page, the write fence.
 *   A write applies only when its `content_updated_at` is at least the
 *   stored one, so a late flush can't replace newer text.
 * - `pages_catalog_search_sections`: one row per search row. The Page's
 *   title is ordinal 0 (`kind = 'title'`, the title in `heading`); the
 *   sections follow from ordinal 1 (`kind = 'section'`). `hash` is the
 *   section's own hash, so a write keeps an unchanged row, even one that
 *   moved, and touches only rows whose content changed.
 * - `pages_catalog_search_fts`: an external-content FTS5 table over
 *   `heading` and `body`, kept in step with the sections by triggers. Its
 *   tokenizer is `porter unicode61 remove_diacritics 2` with 2- and
 *   3-character prefix indexes.
 *
 * searchPages returns CANDIDATES. It joins the caller's own
 * `pages_catalog_access` rows, which are themselves a projection, so a row
 * can outlive the access it records. A caller must have each Page's host
 * confirm the principal's access before it returns any title, heading or
 * snippet from here. This module does not do that check.
 *
 * Every write is one D1 batch and stays inside D1's limits: each statement
 * binds fewer than 100 parameters, and multi-row writes bind JSON chunks of
 * at most SEARCH_WRITE_CHUNK_BYTES, well under the 100 KB statement and
 * 2 MB string limits.
 */
import { migrateSchema } from "./d1-schema.mjs";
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

export const SEARCH_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "search_sections",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_catalog_search_pages (
        page_id TEXT PRIMARY KEY,
        content_updated_at TEXT NOT NULL,
        builder_version INTEGER NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pages_catalog_search_sections (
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
      `CREATE INDEX IF NOT EXISTS pages_catalog_search_sections_hash
        ON pages_catalog_search_sections (page_id, hash)`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS pages_catalog_search_fts USING fts5(
        heading, body,
        content = 'pages_catalog_search_sections', content_rowid = 'id',
        tokenize = 'porter unicode61 remove_diacritics 2', prefix = '2 3'
      )`,
      `CREATE TRIGGER IF NOT EXISTS pages_catalog_search_sections_ai
        AFTER INSERT ON pages_catalog_search_sections BEGIN
          INSERT INTO pages_catalog_search_fts (rowid, heading, body)
            VALUES (new.id, new.heading, new.body);
        END`,
      `CREATE TRIGGER IF NOT EXISTS pages_catalog_search_sections_ad
        AFTER DELETE ON pages_catalog_search_sections BEGIN
          INSERT INTO pages_catalog_search_fts (pages_catalog_search_fts, rowid, heading, body)
            VALUES ('delete', old.id, old.heading, old.body);
        END`,
      `CREATE TRIGGER IF NOT EXISTS pages_catalog_search_sections_au
        AFTER UPDATE OF heading, body ON pages_catalog_search_sections BEGIN
          INSERT INTO pages_catalog_search_fts (pages_catalog_search_fts, rowid, heading, body)
            VALUES ('delete', old.id, old.heading, old.body);
          INSERT INTO pages_catalog_search_fts (rowid, heading, body)
            VALUES (new.id, new.heading, new.body);
        END`,
    ]),
  }),
]);

/** Apply this schema's pending migrations. */
export function migrateSearchIndex(db, now) {
  return migrateSchema(db, {
    table: "pages_catalog_search_schema",
    migrations: SEARCH_MIGRATIONS,
    ...(now && { now }),
  });
}

/** The most UTF-8 bytes of JSON one write statement binds. */
export const SEARCH_WRITE_CHUNK_BYTES = 48 * 1024;
const encoder = new TextEncoder();
const utf8 = (text) => encoder.encode(text).length;
/** `items` as JSON arrays of at most `maxBytes` UTF-8 bytes each. An item
 * larger than that goes alone in its own chunk. */
export function jsonChunks(items, maxBytes = SEARCH_WRITE_CHUNK_BYTES) {
  const chunks = [];
  let current = [];
  let size = 2;
  for (const item of items) {
    const bytes = utf8(JSON.stringify(item)) + 1;
    if (current.length && size + bytes > maxBytes) {
      chunks.push(JSON.stringify(current));
      current = [];
      size = 2;
    }
    current.push(item);
    size += bytes;
  }
  if (current.length) chunks.push(JSON.stringify(current));
  return chunks;
}

/**
 * Write one Page's search rows as one D1 batch:
 * `{ pageId, title, sections, contentUpdatedAt, truncated }`, where
 * `sections` is model/search-sections.mjs's output and `contentUpdatedAt`
 * the Page host's content time as an ISO string. Returns
 * `{ applied, written, removed }`; `applied` is false when the index already
 * holds a newer content time, and then nothing changed.
 *
 * The batch's first statement moves the fence; each later one runs only
 * while the fence holds exactly this write's content time, so a newer write
 * that commits first leaves this one inert. Rows whose hash the index holds
 * keep their id and FTS entry and only take their new ordinal.
 */
export async function writePageSearch(
  db,
  {
    pageId,
    title,
    sections,
    contentUpdatedAt,
    truncated = false,
    builderVersion = 1,
    now = new Date().toISOString(),
  },
) {
  if (typeof pageId !== "string" || !pageId) throw new TypeError("pageId is required");
  if (typeof contentUpdatedAt !== "string" || !contentUpdatedAt)
    throw new TypeError("contentUpdatedAt is required");
  const seen = new Set();
  const rows = [
    {
      ordinal: 0,
      kind: "title",
      anchor: null,
      node_id: null,
      heading: cleanText(title),
      heading_path: "[]",
      body: "",
    },
    ...sections.map((section) => ({
      ordinal: section.ordinal + 1,
      kind: "section",
      anchor: section.anchor ?? null,
      node_id: section.node_id ?? null,
      heading: cleanText(section.heading ?? ""),
      heading_path: JSON.stringify(section.heading_path ?? []),
      body: cleanText(section.text),
      hash: section.hash,
    })),
  ].map((row) => {
    // The title row's hash is its text; a repeated hash names its ordinal
    // too, so every row's key is unique within the Page.
    let hash = row.kind === "title" ? `title:${row.heading}` : row.hash;
    if (seen.has(hash)) hash = `${hash}:${row.ordinal}`;
    seen.add(hash);
    return { ...row, hash };
  });
  const order = JSON.stringify(rows.map(({ hash, ordinal }) => [hash, ordinal]));
  const fenced = `EXISTS (SELECT 1 FROM pages_catalog_search_pages
    WHERE page_id = ?1 AND content_updated_at = ?2)`;
  const statements = [
    db
      .prepare(
        `INSERT INTO pages_catalog_search_pages
          (page_id, content_updated_at, builder_version, truncated, indexed_at)
        VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT (page_id) DO UPDATE SET
          content_updated_at = excluded.content_updated_at,
          builder_version = excluded.builder_version,
          truncated = excluded.truncated,
          indexed_at = excluded.indexed_at
        WHERE excluded.content_updated_at >= pages_catalog_search_pages.content_updated_at`,
      )
      .bind(pageId, contentUpdatedAt, builderVersion, truncated ? 1 : 0, now),
    db
      .prepare(
        `DELETE FROM pages_catalog_search_sections
        WHERE page_id = ?1 AND ${fenced}
          AND hash NOT IN (SELECT value ->> 0 FROM json_each(?3))`,
      )
      .bind(pageId, contentUpdatedAt, order),
    // Kept rows step aside to negative ordinals, then take their new ones,
    // so no update meets another row's old ordinal.
    db
      .prepare(
        `UPDATE pages_catalog_search_sections SET ordinal = -1 - ordinal
        WHERE page_id = ?1 AND ${fenced} AND ordinal >= 0`,
      )
      .bind(pageId, contentUpdatedAt),
    db
      .prepare(
        `UPDATE pages_catalog_search_sections
        SET ordinal = (SELECT value ->> 1 FROM json_each(?3) WHERE value ->> 0 = hash)
        WHERE page_id = ?1 AND ${fenced}`,
      )
      .bind(pageId, contentUpdatedAt, order),
    ...jsonChunks(rows).map((chunk) =>
      db
        .prepare(
          `INSERT INTO pages_catalog_search_sections
            (page_id, ordinal, kind, anchor, node_id, heading, heading_path, body, hash)
          SELECT ?1, j.value ->> 'ordinal', j.value ->> 'kind', j.value ->> 'anchor',
            j.value ->> 'node_id', j.value ->> 'heading', j.value ->> 'heading_path',
            j.value ->> 'body', j.value ->> 'hash'
          FROM json_each(?3) j
          WHERE ${fenced} AND NOT EXISTS (SELECT 1 FROM pages_catalog_search_sections s
            WHERE s.page_id = ?1 AND s.hash = j.value ->> 'hash')`,
        )
        .bind(pageId, contentUpdatedAt, chunk),
    ),
  ];
  const results = await db.batch(statements);
  const applied = (results[0]?.meta?.changes ?? 0) > 0;
  const written = results.slice(4).reduce((sum, result) => sum + (result?.meta?.changes ?? 0), 0);
  return { applied, written, removed: results[1]?.meta?.changes ?? 0 };
}

/** Remove a Page's search rows and its fence, in one batch. */
export async function removePageSearch(db, pageId) {
  await db.batch([
    db.prepare("DELETE FROM pages_catalog_search_sections WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM pages_catalog_search_pages WHERE page_id = ?").bind(pageId),
  ]);
}

/**
 * Candidate Pages for `query` that `principal` has an access row for, best
 * first: `[{ page_id, rank, title_match, sections }]`, where each section is
 * `{ ordinal, anchor, node_id, heading, heading_path, snippet }`. `rank` is
 * bm25's score (lower is better). Snippets mark matches with SNIPPET_OPEN
 * and SNIPPET_CLOSE.
 *
 * `audiences` are the link audience keys the principal holds now; a
 * `domain_opened` row counts only for one of them, as in the listing query.
 *
 * These are candidates only. See the module header: the caller confirms
 * access with each Page's host before showing anything from a result.
 */
export async function searchPages(
  db,
  { principal, query, limit = SEARCH_DEFAULT_LIMIT, audiences = [] },
) {
  if (typeof principal !== "string" || !principal) throw new TypeError("principal is required");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT)
    throw new SearchError(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
  const expression = ftsQuery(query);
  if (!expression) return [];
  // bm25 scores every matching row the principal can read; snippets, the
  // costly part, are cut only for the rows returned.
  const { results } = await db
    .prepare(
      `WITH hits AS MATERIALIZED (
        SELECT s.id, s.page_id, s.ordinal, s.kind, s.anchor, s.node_id, s.heading,
          s.heading_path,
          bm25(pages_catalog_search_fts, ?5, ?6)
            * CASE s.kind WHEN 'title' THEN ?7 ELSE 1.0 END AS rank
        FROM pages_catalog_search_fts
        JOIN pages_catalog_search_sections s ON s.id = pages_catalog_search_fts.rowid
        JOIN pages_catalog_access a ON a.page_id = s.page_id AND a.principal = ?1
        JOIN pages_catalog_pages p ON p.page_id = s.page_id
        WHERE pages_catalog_search_fts MATCH ?2
          AND p.state = 'active' AND p.kind = 'page'
          AND (a.source != 'domain_opened' OR a.domain IN (SELECT value FROM json_each(?3)))
      ),
      top AS (
        SELECT page_id, min(rank) AS best, max(kind = 'title') AS title_match
        FROM hits GROUP BY page_id ORDER BY best, page_id LIMIT ?4
      ),
      ranked AS (
        SELECT hits.*, row_number() OVER (PARTITION BY page_id ORDER BY rank, ordinal) AS n
        FROM hits WHERE kind = 'section'
      )
      SELECT top.page_id, top.best, top.title_match, r.ordinal, r.anchor, r.node_id,
        r.heading, r.heading_path,
        (SELECT snippet(pages_catalog_search_fts, -1, ?8, ?9, ?10, ?11)
          FROM pages_catalog_search_fts
          WHERE pages_catalog_search_fts MATCH ?2 AND pages_catalog_search_fts.rowid = r.id)
          AS snippet
      FROM top LEFT JOIN ranked r ON r.page_id = top.page_id AND r.n <= ?12
      ORDER BY top.best, top.page_id, r.n`,
    )
    .bind(
      principal,
      expression,
      JSON.stringify(audiences),
      limit,
      SEARCH_WEIGHTS.heading,
      SEARCH_WEIGHTS.body,
      SEARCH_TITLE_BOOST,
      SNIPPET_OPEN,
      SNIPPET_CLOSE,
      SNIPPET_ELLIPSIS,
      SNIPPET_TOKENS,
      SEARCH_SECTIONS_PER_PAGE,
    )
    .all();
  const pages = [];
  for (const row of results) {
    let page = pages.at(-1);
    if (page?.page_id !== row.page_id) {
      page = { page_id: row.page_id, rank: row.best, title_match: !!row.title_match, sections: [] };
      pages.push(page);
    }
    if (row.ordinal === null || row.ordinal === undefined) continue;
    page.sections.push({
      ordinal: row.ordinal,
      anchor: row.anchor,
      node_id: row.node_id,
      heading: row.heading || null,
      heading_path: JSON.parse(row.heading_path),
      snippet: row.snippet,
    });
  }
  return pages;
}
