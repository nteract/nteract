import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { createPageData, initializePage } from "../model/page.mjs";
import { pageSearchSections } from "../model/search-sections.mjs";
import { migrateCatalogIndex } from "./catalog-index.mjs";
import {
  SEARCH_QUERY_MAX_LENGTH,
  SNIPPET_CLOSE,
  SNIPPET_OPEN,
  SearchError,
  ftsQuery,
  jsonChunks,
  migrateSearchIndex,
  removePageSearch,
  searchPages,
  writePageSearch,
} from "./search-index.mjs";

const owner = "user:test:owner";
const reader = "user:test:reader";
const stranger = "user:test:stranger";
const id = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const at = (n) => new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString();

async function database(t) {
  const db = sqliteD1(t).open();
  await migrateCatalogIndex(db);
  await migrateSearchIndex(db);
  return db;
}

/** A catalog row for the Page, access rows for `principals`, and its search
 * rows from real Markdown. */
async function indexPage(
  db,
  t,
  { n, title, markdown, principals = [owner], state = "active", time = at(n) },
) {
  const pageId = id(n);
  db.sqlite
    .prepare(
      `INSERT INTO pages_catalog_pages (page_id, owner, title, title_search, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (page_id) DO UPDATE SET state = excluded.state`,
    )
    .run(pageId, owner, title, title.toLowerCase(), state, at(0), at(0));
  for (const principal of principals)
    db.sqlite
      .prepare(
        `INSERT OR IGNORE INTO pages_catalog_access (page_id, principal, role, source, updated_at)
        VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        pageId,
        principal,
        principal === owner ? "owner" : "viewer",
        principal === owner ? "owner" : "member",
        at(0),
      );
  return write(db, t, { pageId, title, markdown, time });
}

async function write(db, t, { pageId, title, markdown, time }) {
  const doc = A.change(A.from(createPageData({ pageId, title })), (draft) =>
    initializePage(draft, markdown),
  );
  t.after(() => A.free(doc));
  const { sections, truncated } = await pageSearchSections(doc);
  return writePageSearch(db, { pageId, title, sections, contentUpdatedAt: time, truncated });
}

const search = (db, query, principal = owner, options = {}) =>
  searchPages(db, { principal, query, ...options });
const ids = (results) => results.map((page) => page.page_id);
const ftsRows = (db, term) =>
  db.rows(
    "SELECT rowid FROM pages_catalog_search_fts WHERE pages_catalog_search_fts MATCH ?",
    `"${term}"`,
  ).length;

test("a heading match outranks a body match, and a title match outranks both", async (t) => {
  const db = await database(t);
  await indexPage(db, t, {
    n: 1,
    title: "Notes",
    markdown: "# Intro\n\nWe talk about kernels here.",
  });
  await indexPage(db, t, { n: 2, title: "Guide", markdown: "# Kernels\n\nHow they start." });
  await indexPage(db, t, { n: 3, title: "Kernels", markdown: "Nothing else." });
  const results = await search(db, "kernels");
  assert.deepEqual(ids(results), [id(3), id(2), id(1)]);
  assert.equal(results[0].title_match, true);
  // A title-only match carries no sections.
  assert.deepEqual(results[0].sections, []);
  const [heading] = results[1].sections;
  assert.equal(heading.anchor, "kernels");
  assert.equal(heading.heading, "Kernels");
  assert.ok(heading.snippet.includes(`${SNIPPET_OPEN}Kernels${SNIPPET_CLOSE}`), heading.snippet);
  assert.equal(results[2].sections[0].anchor, "intro");
  assert.ok(results[2].sections[0].snippet.includes(`${SNIPPET_OPEN}kernels${SNIPPET_CLOSE}`));
});

test("sections carry read_page's anchors and node ids, at most three per Page", async (t) => {
  const db = await database(t);
  const markdown = Array.from({ length: 5 }, (_, i) => `## Part ${i}\n\nshared widget ${i}`).join(
    "\n\n",
  );
  await indexPage(db, t, { n: 1, title: "Parts", markdown });
  const [page] = await search(db, "widget");
  assert.equal(page.sections.length, 3);
  for (const section of page.sections) {
    assert.match(section.anchor, /^part-\d$/);
    assert.equal(typeof section.node_id, "string");
  }
});

test("phrases, prefixes and stems match", async (t) => {
  const db = await database(t);
  await indexPage(db, t, {
    n: 1,
    title: "Install",
    markdown: "Run the installer before searching the catalog index.",
  });
  await indexPage(db, t, {
    n: 2,
    title: "Other",
    markdown: "The index runs before the installer.",
  });
  assert.deepEqual(ids(await search(db, '"run the installer"')), [id(1)]);
  assert.deepEqual(ids(await search(db, "catal")).sort(), [id(1)]);
  // No prefix once the query ends in a space.
  assert.deepEqual(ids(await search(db, "catal ")), []);
  // Porter: "searches" and "searched" stem like "searching".
  assert.deepEqual(ids(await search(db, "searches")), [id(1)]);
  assert.deepEqual(ids(await search(db, "searched")), [id(1)]);
  assert.deepEqual(ids(await search(db, "index installer")).sort(), [id(1), id(2)]);
});

test("only Pages the principal has a row for, and only active ones", async (t) => {
  const db = await database(t);
  await indexPage(db, t, { n: 1, title: "Shared", markdown: "zebra", principals: [owner, reader] });
  await indexPage(db, t, { n: 2, title: "Private", markdown: "zebra" });
  await indexPage(db, t, { n: 3, title: "Trashed", markdown: "zebra", state: "trashed" });
  assert.deepEqual(ids(await search(db, "zebra")).sort(), [id(1), id(2)]);
  assert.deepEqual(ids(await search(db, "zebra", reader)), [id(1)]);
  assert.deepEqual(await search(db, "zebra", stranger), []);
});

test("a domain reader's row counts only under a current audience", async (t) => {
  const db = await database(t);
  await indexPage(db, t, { n: 1, title: "Company", markdown: "quarterly zebra" });
  db.sqlite
    .prepare(
      `INSERT INTO pages_catalog_access (page_id, principal, role, source, domain, updated_at)
      VALUES (?, ?, 'viewer', 'domain_opened', 'example.com', ?)`,
    )
    .run(id(1), reader, at(0));
  assert.deepEqual(await search(db, "zebra", reader), []);
  assert.deepEqual(ids(await search(db, "zebra", reader, { audiences: ["example.com"] })), [id(1)]);
});

test("an older write is refused and leaves the newer text", async (t) => {
  const db = await database(t);
  const pageId = id(1);
  await indexPage(db, t, { n: 1, title: "Fence", markdown: "newer giraffe", time: at(100) });
  const late = await write(db, t, {
    pageId,
    title: "Fence",
    markdown: "older okapi",
    time: at(50),
  });
  assert.equal(late.applied, false);
  assert.equal(late.written, 0);
  assert.deepEqual(ids(await search(db, "giraffe")), [pageId]);
  assert.deepEqual(await search(db, "okapi"), []);
  const same = await write(db, t, {
    pageId,
    title: "Fence",
    markdown: "newer giraffe",
    time: at(100),
  });
  assert.equal(same.applied, true);
});

test("a rewrite removes words and keeps unchanged sections", async (t) => {
  const db = await database(t);
  const pageId = id(1);
  const doc = A.change(A.from(createPageData({ pageId, title: "Edits" })), (draft) =>
    initializePage(draft, "# Keep\n\nstable walrus\n\n# Change\n\ntransient narwhal"),
  );
  t.after(() => A.free(doc));
  await indexPage(db, t, { n: 1, title: "Edits", markdown: "placeholder" });
  const first = await pageSearchSections(doc);
  await writePageSearch(db, {
    pageId,
    title: "Edits",
    sections: first.sections,
    contentUpdatedAt: at(10),
  });
  const before = db.rows(
    "SELECT id, ordinal, hash FROM pages_catalog_search_sections WHERE page_id = ? ORDER BY ordinal",
    pageId,
  );
  assert.equal(before.length, 3);
  // Replace the second section, add one in front: "Keep" moves and is kept.
  const second = {
    sections: [
      {
        ...first.sections[0],
        ordinal: 0,
        hash: "f".repeat(64),
        anchor: "new",
        heading: "New",
        text: "fresh",
      },
      { ...first.sections[0], ordinal: 1 },
      { ...first.sections[1], ordinal: 2, text: "replacement penguin", hash: "e".repeat(64) },
    ],
  };
  const result = await writePageSearch(db, {
    pageId,
    title: "Edits",
    sections: second.sections,
    contentUpdatedAt: at(20),
  });
  assert.equal(result.applied, true);
  assert.equal(result.removed, 1);
  assert.equal(result.written, 2);
  const after = db.rows(
    "SELECT id, ordinal, hash, anchor FROM pages_catalog_search_sections WHERE page_id = ? ORDER BY ordinal",
    pageId,
  );
  assert.deepEqual(
    after.map((row) => [row.ordinal, row.anchor]),
    [
      [0, null],
      [1, "new"],
      [2, "keep"],
      [3, "change"],
    ],
  );
  // The kept row is the same row: same id, new ordinal.
  assert.equal(after[2].id, before[1].id);
  assert.equal(after[0].id, before[0].id);
  assert.deepEqual(await search(db, "narwhal"), []);
  assert.equal(ftsRows(db, "narwhal"), 0);
  assert.deepEqual(ids(await search(db, "penguin")), [pageId]);
  assert.deepEqual(ids(await search(db, "walrus")), [pageId]);
  db.sqlite.exec(
    "INSERT INTO pages_catalog_search_fts (pages_catalog_search_fts, rank) VALUES ('integrity-check', 1)",
  );
});

test("removePageSearch clears the rows and their FTS entries", async (t) => {
  const db = await database(t);
  await indexPage(db, t, { n: 1, title: "Gone", markdown: "ephemeral axolotl" });
  await indexPage(db, t, { n: 2, title: "Stays", markdown: "durable axolotl" });
  await removePageSearch(db, id(1));
  assert.deepEqual(ids(await search(db, "axolotl")), [id(2)]);
  assert.equal(ftsRows(db, "ephemeral"), 0);
  assert.deepEqual(
    db.rows("SELECT * FROM pages_catalog_search_pages WHERE page_id = ?", id(1)),
    [],
  );
});

test("hostile queries never reach FTS5 as syntax", async (t) => {
  const db = await database(t);
  await indexPage(db, t, {
    n: 1,
    title: "Ops",
    markdown: "near and or not the heading column with stars and carets",
  });
  const hostile = [
    "AND",
    "OR",
    "NOT",
    "a OR b",
    "NOT heading",
    "NEAR(a b, 2)",
    "NEAR",
    "*",
    "**",
    "star*",
    "*star",
    "heading:column",
    "heading : column",
    "{heading body}: column",
    "^heading",
    "^",
    "(",
    ")",
    "(a OR b",
    "a) AND (b",
    '"',
    '"""',
    '"unbalanced',
    'one "two',
    '"a" OR "b"',
    "-column",
    "+column",
    "a - b",
    "col1:x OR col2:y",
    "\u0000\u0002",
    "'; DROP TABLE pages_catalog_search_sections; --",
    "😀",
    "a".repeat(SEARCH_QUERY_MAX_LENGTH),
  ];
  for (const query of hostile) {
    const expression = ftsQuery(query);
    assert.ok(
      expression === null || /^("([^"]|"")*"\*? ?)+$/u.test(expression),
      `${query} → ${expression}`,
    );
    await assert.doesNotReject(search(db, query), query);
  }
  // Operators are words, not syntax.
  assert.deepEqual(ids(await search(db, "near and or not")), [id(1)]);
  assert.deepEqual(ids(await search(db, "heading:column")), [id(1)]);
  // "NOT" is the word "not", which the Page holds, not an exclusion.
  assert.deepEqual(ids(await search(db, "NOT heading")), [id(1)]);
  assert.equal(db.rows("SELECT count(*) AS n FROM pages_catalog_search_sections")[0].n, 2);
});

test("empty, blank and over-long queries", async (t) => {
  const db = await database(t);
  await indexPage(db, t, { n: 1, title: "Anything", markdown: "words" });
  for (const query of ["", "   ", '""', "* ( ) :"]) assert.deepEqual(await search(db, query), []);
  await assert.rejects(search(db, "a".repeat(SEARCH_QUERY_MAX_LENGTH + 1)), SearchError);
  await assert.rejects(search(db, "words", owner, { limit: 0 }), SearchError);
  await assert.rejects(search(db, 7), SearchError);
});

test("ftsQuery quotes terms and makes only a trailing word a prefix", () => {
  assert.equal(ftsQuery("alpha beta"), '"alpha" "beta"*');
  assert.equal(ftsQuery("alpha beta "), '"alpha" "beta"');
  assert.equal(ftsQuery('"exact phrase" tail'), '"exact phrase" "tail"*');
  assert.equal(ftsQuery('tail "exact phrase"'), '"tail" "exact phrase"');
  assert.equal(ftsQuery("a"), '"a"');
  assert.equal(ftsQuery('say "hi'), '"say" "hi"*');
  assert.equal(ftsQuery("content_updated_at"), '"content_updated_at"*');
  assert.equal(ftsQuery("x".repeat(3) + ' "'), '"xxx"');
});

test("large Pages write in chunks inside D1's statement limits", async (t) => {
  const db = await database(t);
  const markdown = Array.from(
    { length: 30 },
    (_, i) => `## Section ${i}\n\n${`filler${i} `.repeat(400)}`,
  ).join("\n\n");
  const result = await indexPage(db, t, { n: 1, title: "Big", markdown });
  assert.equal(result.applied, true);
  // The title row and 30 sections, across more than one insert statement.
  assert.equal(result.written, 31);
  assert.deepEqual(ids(await search(db, "filler29")), [id(1)]);
  const chunks = jsonChunks(
    Array.from({ length: 30 }, () => ({ body: "x".repeat(8000) })),
    48 * 1024,
  );
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(Buffer.byteLength(chunk) <= 48 * 1024);
});
