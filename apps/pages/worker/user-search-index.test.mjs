import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { createPageData, initializePage } from "../model/page.mjs";
import {
  SEARCH_BUILDER_VERSION,
  SEARCH_MAX_ROWS,
  SEARCH_PAGE_MAX_BYTES,
  SEARCH_ROW_MAX_BYTES,
  pageSearchSections,
} from "../model/search-sections.mjs";
import { SNIPPET_CLOSE, SNIPPET_OPEN, SearchError } from "./search-text.mjs";
import { planPush, rowsForMissing } from "./search-push.mjs";
import {
  SEARCH_ACTIVITY_MAX,
  SEARCH_RECENCY,
  applyPagePush,
  boostedRank,
  forgetPageActivity,
  indexStats,
  mergeHits,
  migratePageActivity,
  migrateSearchIndex,
  pagesToIndex,
  recentPageActivity,
  recencyMs,
  recordPageActivity,
  removePage,
  searchIndex,
  setPageProject,
} from "./user-search-index.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T00:00:00.000Z");
const id = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
/** An ISO time `days` before NOW. */
const ago = (days) => new Date(NOW - days * DAY).toISOString();

function index(t) {
  const storage = sqliteObject(t);
  migrateSearchIndex(storage);
  migratePageActivity(storage);
  return storage;
}

/** The section-builder output for a real Page document. */
async function page(t, { n, title, markdown, time = ago(30) }) {
  const pageId = id(n);
  const doc = A.change(A.from(createPageData({ pageId, title })), (draft) =>
    initializePage(draft, markdown),
  );
  t.after(() => A.free(doc));
  const { sections, truncated } = await pageSearchSections(doc);
  return { pageId, title, sections, truncated, contentUpdatedAt: time };
}

/** A host delivering `inputs` with what it knows, then the follow-up a
 * missing answer asks for. */
function deliver(storage, inputs, { known = new Set(), source = "owned", projectId } = {}) {
  const options = { source, projectId, now: NOW };
  const first = applyPagePush(storage, planPush({ ...inputs, known }), options);
  if (!first.missing.length) return { first };
  return { first, second: applyPagePush(storage, rowsForMissing(inputs, first.missing), options) };
}

async function indexPage(t, storage, fields, options) {
  const inputs = await page(t, fields);
  deliver(storage, inputs, options);
  return inputs;
}

const search = (storage, query, options = {}) =>
  searchIndex(storage, { query, now: NOW, ...options });
const ids = (hits) => hits.map((hit) => hit.page_id);
const sectionRows = (storage, pageId) =>
  storage.rows(
    "SELECT id, ordinal, kind, hash FROM search_sections WHERE page_id = ? ORDER BY ordinal",
    pageId,
  );
const integrity = (storage) =>
  storage.sql.exec("INSERT INTO search_fts (search_fts, rank) VALUES ('integrity-check', 1)");

test("a full push is complete and searchable, with marked snippets", async (t) => {
  const storage = index(t);
  const inputs = await page(t, {
    n: 1,
    title: "Kernels",
    markdown: "# Launch\n\nThe kernel launches lazily.\n\n# Stop\n\nIdle kernels stop.",
  });
  const { first, second } = deliver(storage, inputs);
  assert.equal(second, undefined);
  assert.deepEqual(first, { applied: true, missing: [], written: 3, removed: 0 });
  assert.deepEqual(indexStats(storage), { pages: 1, sections: 2, incomplete: 0 });
  const [hit] = search(storage, "lazily");
  assert.equal(hit.page_id, id(1));
  assert.equal(hit.title, "Kernels");
  assert.equal(hit.source, "owned");
  assert.equal(hit.content_updated_at, inputs.contentUpdatedAt);
  assert.equal(hit.title_match, false);
  assert.ok(hit.text_rank < 0 && hit.rank < hit.text_rank);
  assert.equal(hit.sections[0].anchor, "launch");
  assert.equal(hit.sections[0].node_id, inputs.sections[0].node_id);
  assert.ok(hit.sections[0].snippet.includes(`${SNIPPET_OPEN}lazily${SNIPPET_CLOSE}`));
  integrity(storage);
});

test("an order-only push for an unknown Page asks for every row, and the follow-up completes it", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Blind", markdown: "# A\n\nokapi\n\n# B\n\nzebra" });
  const options = { source: "shared", now: NOW };
  const first = applyPagePush(storage, planPush({ ...inputs, known: null }), options);
  assert.equal(first.applied, true);
  assert.deepEqual(first.missing, planPush({ ...inputs, known: null }).order);
  assert.equal(first.written, 1);
  assert.equal(storage.rows("SELECT complete FROM search_pages")[0].complete, 0);
  const second = applyPagePush(storage, rowsForMissing(inputs, first.missing), options);
  assert.deepEqual(second, { applied: true, missing: [], written: 2, removed: 0 });
  assert.deepEqual(indexStats(storage), { pages: 1, sections: 2, incomplete: 0 });
  assert.deepEqual(ids(search(storage, "okapi")), [id(1)]);
});

test("an edit sends and writes one row; unchanged and moved rows keep their ids", async (t) => {
  const storage = index(t);
  const inputs = await page(t, {
    n: 1,
    title: "Edits",
    markdown: "# Alpha\n\nalpha walrus\n\n# Beta\n\nbeta narwhal\n\n# Gamma\n\ngamma heron",
  });
  const { first } = deliver(storage, inputs);
  const known = new Set(planPush({ ...inputs, known: null }).order);
  const before = sectionRows(storage, id(1));
  // Beta's text changes.
  const [alpha, beta, gamma] = inputs.sections;
  const edited = { ...beta, text: "beta penguin", hash: "e".repeat(64) };
  const edit = { ...inputs, sections: [alpha, edited, gamma], contentUpdatedAt: ago(29) };
  const push = planPush({ ...edit, known });
  assert.deepEqual(
    push.rows.map((row) => row.key),
    [edited.hash],
  );
  assert.deepEqual(applyPagePush(storage, push, { source: "owned", now: NOW }), {
    applied: true,
    missing: [],
    written: 1,
    removed: 1,
  });
  const after = sectionRows(storage, id(1));
  assert.equal(after[0].id, before[0].id);
  assert.equal(after[1].id, before[1].id);
  assert.equal(after[3].id, before[3].id);
  assert.deepEqual(search(storage, "narwhal"), []);
  assert.deepEqual(ids(search(storage, "penguin")), [id(1)]);
  // Gamma moves to the front: nothing is sent or written.
  const moved = { ...edit, sections: [gamma, alpha, edited], contentUpdatedAt: ago(28) };
  const movePush = planPush({ ...moved, known: new Set(push.order) });
  assert.deepEqual(movePush.rows, []);
  assert.deepEqual(applyPagePush(storage, movePush, { source: "owned", now: NOW }), {
    applied: true,
    missing: [],
    written: 0,
    removed: 0,
  });
  const final = sectionRows(storage, id(1));
  assert.deepEqual(
    final.map((row) => [row.ordinal, row.hash]),
    [
      [0, "title"],
      [1, gamma.hash],
      [2, alpha.hash],
      [3, edited.hash],
    ],
  );
  assert.equal(final[1].id, after[3].id);
  assert.equal(first.written, 4);
  integrity(storage);
});

test("an older push is refused and changes nothing; an equal-time push applies", async (t) => {
  const storage = index(t);
  const newer = await indexPage(t, storage, {
    n: 1,
    title: "Fence",
    markdown: "newer giraffe",
    time: ago(1),
  });
  const older = await page(t, { n: 1, title: "Old", markdown: "older okapi", time: ago(2) });
  const before = storage.rows("SELECT * FROM search_sections ORDER BY id");
  assert.deepEqual(
    applyPagePush(storage, planPush({ ...older, known: new Set() }), {
      source: "owned",
      projectId: "p",
      now: NOW,
    }),
    { applied: false, missing: [], written: 0, removed: 0 },
  );
  assert.deepEqual(storage.rows("SELECT * FROM search_sections ORDER BY id"), before);
  assert.equal(storage.rows("SELECT project_id FROM search_pages")[0].project_id, null);
  assert.deepEqual(search(storage, "okapi"), []);
  const same = applyPagePush(storage, planPush({ ...newer, known: new Set() }), {
    source: "owned",
    now: NOW,
  });
  assert.deepEqual(same, { applied: true, missing: [], written: 0, removed: 0 });
});

test("a title change rewrites only the title row, and a title match outranks a body match", async (t) => {
  const storage = index(t);
  const inputs = await indexPage(t, storage, {
    n: 1,
    title: "Notes",
    markdown: "# Intro\n\nplain words",
  });
  await indexPage(t, storage, { n: 2, title: "Other", markdown: "about capybaras here" });
  const before = sectionRows(storage, id(1));
  const renamed = { ...inputs, title: "Capybaras", contentUpdatedAt: ago(29) };
  const result = applyPagePush(storage, planPush({ ...renamed, known: null }), {
    source: "owned",
    now: NOW,
  });
  assert.deepEqual(result, { applied: true, missing: [], written: 1, removed: 0 });
  assert.deepEqual(sectionRows(storage, id(1)), before);
  assert.equal(
    storage.rows("SELECT title FROM search_pages WHERE page_id = ?", id(1))[0].title,
    "Capybaras",
  );
  const hits = search(storage, "capybaras");
  assert.deepEqual(ids(hits), [id(1), id(2)]);
  assert.equal(hits[0].title_match, true);
  assert.deepEqual(hits[0].sections, []);
  integrity(storage);
});

test("removePage leaves activity; forgetPageActivity removes it", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "Gone", markdown: "ephemeral axolotl" });
  await indexPage(t, storage, { n: 2, title: "Stays", markdown: "durable axolotl" });
  recordPageActivity(storage, { pageId: id(1), openedAt: ago(1) });
  removePage(storage, id(1));
  assert.deepEqual(ids(search(storage, "axolotl")), [id(2)]);
  assert.deepEqual(indexStats(storage), { pages: 1, sections: 1, incomplete: 0 });
  assert.deepEqual(recentPageActivity(storage), [[id(1), 0, NOW - DAY]]);
  forgetPageActivity(storage, id(1));
  assert.deepEqual(recentPageActivity(storage), []);
  integrity(storage);
});

test("projectId and pageIds restrict a search and the recency listing", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "One", markdown: "shared lemur" }, { projectId: "p" });
  await indexPage(t, storage, { n: 2, title: "Two", markdown: "shared lemur", time: ago(5) });
  await indexPage(t, storage, { n: 3, title: "Three", markdown: "shared lemur", time: ago(10) });
  assert.deepEqual(ids(search(storage, "lemur", { projectId: "p" })), [id(1)]);
  assert.deepEqual(ids(search(storage, "", { projectId: "p" })), [id(1)]);
  // A push without projectId keeps the stored Project.
  await indexPage(t, storage, { n: 1, title: "One", markdown: "shared lemur", time: ago(4) });
  assert.deepEqual(ids(search(storage, "lemur", { projectId: "p" })), [id(1)]);
  assert.equal(setPageProject(storage, id(3), "p"), true);
  assert.equal(setPageProject(storage, id(9), "p"), false);
  assert.deepEqual(ids(search(storage, "lemur", { projectId: "p" })), [id(1), id(3)]);
  assert.equal(setPageProject(storage, id(1), null), true);
  assert.deepEqual(ids(search(storage, "lemur", { projectId: "p" })), [id(3)]);

  const some = [id(2), id(3), id(9)];
  assert.deepEqual(ids(search(storage, "lemur", { pageIds: some })), [id(2), id(3)]);
  assert.deepEqual(ids(search(storage, "", { pageIds: some })), [id(2), id(3)]);
  assert.deepEqual(ids(search(storage, "lemur", { pageIds: some, projectId: "p" })), [id(3)]);
  assert.deepEqual(search(storage, "lemur", { pageIds: [] }), []);
});

test("recency: what this person touched ranks first; an empty activity ignores it", async (t) => {
  const storage = index(t);
  for (const n of [1, 2, 3])
    await indexPage(t, storage, { n, title: `Same ${n}`, markdown: "identical marmot text" });
  recordPageActivity(storage, { pageId: id(3), editedAt: ago(1) });
  recordPageActivity(storage, { pageId: id(2), openedAt: ago(20) });
  const mine = search(storage, "marmot");
  assert.deepEqual(ids(mine), [id(3), id(2), id(1)]);
  assert.equal(mine[0].text_rank, mine[2].text_rank);
  const plain = search(storage, "marmot", { activity: [] });
  assert.deepEqual(ids(plain), [id(1), id(2), id(3)]);
  assert.equal(plain[0].rank, plain[2].rank);

  // An empty query lists by recency: the touched Pages, then content time.
  const listed = search(storage, "  ");
  assert.deepEqual(ids(listed), [id(3), id(2), id(1)]);
  assert.equal(listed[0].text_rank, null);
  assert.equal(listed[0].rank, null);
  assert.deepEqual(listed[0].sections, []);
  assert.equal(listed[0].recency_ms, NOW - DAY);
  assert.deepEqual(ids(search(storage, "", { activity: [] })), [id(1), id(2), id(3)]);
  // The listing is cut in SQL.
  assert.deepEqual(ids(search(storage, "", { limit: 2 })), [id(3), id(2)]);
});

test("sort recent orders matches by time over text score", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, {
    n: 1,
    title: "Strong",
    markdown: "# Tapir\n\ntapir tapir tapir",
    time: ago(60),
  });
  await indexPage(t, storage, {
    n: 2,
    title: "Weak",
    markdown: "one tapir among many other words in a longer body of text",
    time: ago(1),
  });
  assert.deepEqual(ids(search(storage, "tapir")), [id(1), id(2)]);
  assert.deepEqual(ids(search(storage, "tapir", { sort: "recent" })), [id(2), id(1)]);
  assert.throws(() => search(storage, "tapir", { sort: "newest" }), SearchError);
  assert.throws(() => search(storage, "tapir", { limit: 0 }), SearchError);
});

test("boostedRank and recencyMs edge cases", () => {
  const never = { contentMs: 0, editedMs: 0, openedMs: 0 };
  assert.equal(boostedRank(-2, never, NOW), -2);
  // Content changed now, never touched: only the content term.
  assert.equal(
    boostedRank(-2, { ...never, contentMs: NOW }, NOW),
    -2 * (1 + SEARCH_RECENCY.content),
  );
  // A future time counts as age 0.
  assert.equal(
    boostedRank(-2, { contentMs: NOW + DAY, editedMs: NOW + DAY, openedMs: 0 }, NOW),
    -2 * (1 + SEARCH_RECENCY.mine + SEARCH_RECENCY.content),
  );
  // Each term halves after the half-life; mine is the later of edit and open.
  const halfLife = NOW - SEARCH_RECENCY.halfLifeDays * DAY;
  assert.equal(
    boostedRank(-1, { contentMs: 0, editedMs: 1, openedMs: halfLife }, NOW),
    -(1 + SEARCH_RECENCY.mine / 2),
  );
  const times = { contentMs: 5, editedMs: 9, openedMs: 7 };
  assert.equal(recencyMs(times), 9);
  assert.equal(recencyMs({ ...times, contentMs: 10 }), 10);
  assert.equal(recencyMs(never), 0);
});

test("a caller's activity ranks another owner's index the way it ranks their own", async (t) => {
  const owner = index(t);
  // Page 1's text matches best and its content is newest; the caller
  // opened Page 4 an hour ago.
  await indexPage(
    t,
    owner,
    { n: 1, title: "A", markdown: "# Ibis\n\nibis ibis", time: ago(2) },
    { projectId: "p" },
  );
  for (const n of [2, 3, 4])
    await indexPage(
      t,
      owner,
      { n, title: `B${n}`, markdown: "an ibis among many other words here", time: ago(20 + n) },
      { projectId: "p" },
    );
  recordPageActivity(owner, { pageId: id(3), openedAt: ago(0) });
  const caller = index(t);
  recordPageActivity(caller, { pageId: id(4), openedAt: new Date(NOW - 3_600_000).toISOString() });
  const activity = recentPageActivity(caller);
  assert.deepEqual(activity, [[id(4), 0, NOW - 3_600_000]]);

  // Without the caller's activity Page 4 is outside the cut; with it, it
  // passes Pages 2 and 3, whose text scores the same. The owner's own
  // activity on Page 3 never enters.
  const options = { projectId: "p", limit: 2 };
  assert.deepEqual(ids(search(owner, "ibis", { ...options, activity: [] })), [id(1), id(2)]);
  const lifted = search(owner, "ibis", { ...options, activity });
  assert.deepEqual(ids(lifted), [id(1), id(4)]);
  assert.equal(lifted[1].text_rank, search(owner, "ibis", { activity: [] })[1].text_rank);
  assert.equal(lifted[1].recency_ms, NOW - 3_600_000);
  assert.deepEqual(ids(search(owner, "", { ...options, activity: [] })), [id(1), id(2)]);
  assert.deepEqual(ids(search(owner, "", { ...options, activity })), [id(4), id(1)]);
});

test("activity bounds: own or at most SEARCH_ACTIVITY_MAX unique triples", (t) => {
  const storage = index(t);
  const triples = (n) => Array.from({ length: n }, (_, i) => [id(i), 0, NOW]);
  assert.doesNotThrow(() => search(storage, "x", { activity: triples(SEARCH_ACTIVITY_MAX) }));
  for (const activity of [
    triples(SEARCH_ACTIVITY_MAX + 1),
    "theirs",
    [{ page_id: id(1) }],
    [[id(1), 0]],
    [["", 0, 0]],
    [[id(1), -1, 0]],
    [[id(1), 0, 1.5]],
    [[id(1), 0, "1"]],
    [
      [id(1), 0, 0],
      [id(1), 0, 1],
    ],
  ])
    assert.throws(() => search(storage, "x", { activity }), SearchError, JSON.stringify(activity));
  for (let n = 0; n < SEARCH_ACTIVITY_MAX + 5; n++)
    recordPageActivity(storage, { pageId: id(n), openedAt: ago(n) });
  const recent = recentPageActivity(storage);
  assert.equal(recent.length, SEARCH_ACTIVITY_MAX);
  assert.deepEqual(recent[0], [id(0), 0, NOW]);
  assert.deepEqual(
    recentPageActivity(storage, 2).map(([pageId]) => pageId),
    [id(0), id(1)],
  );
});

test("mergeHits keeps a repeated Page's better hit, sorts and cuts", () => {
  const hit = (n, rank, days = 30) => ({
    page_id: id(n),
    title: `P${n}`,
    source: "owned",
    project_id: "p",
    content_updated_at: ago(days),
    text_rank: rank,
    rank,
    recency_ms: NOW - days * DAY,
    title_match: false,
    sections: [],
  });
  const own = [hit(1, -3), hit(5, -1, 1)];
  const foreign = [hit(2, -2), hit(3, -2.5), { ...hit(1, -1), source: "shared" }];
  const merged = mergeHits([own, foreign]);
  assert.deepEqual(ids(merged), [id(1), id(3), id(2), id(5)]);
  assert.equal(merged[0].rank, -3);
  assert.deepEqual(ids(mergeHits([own, foreign], { limit: 1 })), [id(1)]);
  assert.deepEqual(ids(mergeHits([own, foreign], { sort: "recent" })), [
    id(5),
    id(1),
    id(3),
    id(2),
  ]);
  // Recency listings merge by time.
  const listed = (n, days) => ({ ...hit(n, null, days) });
  assert.deepEqual(ids(mergeHits([[listed(1, 10)], [listed(2, 5), listed(3, 20)]])), [
    id(2),
    id(1),
    id(3),
  ]);
});

test("activity times only move forward", (t) => {
  const storage = index(t);
  recordPageActivity(storage, { pageId: id(1), editedAt: ago(2), openedAt: ago(1) });
  recordPageActivity(storage, { pageId: id(1), editedAt: ago(5), openedAt: ago(0) });
  recordPageActivity(storage, { pageId: id(1) });
  assert.deepEqual(recentPageActivity(storage), [[id(1), NOW - 2 * DAY, NOW]]);
  assert.throws(
    () => recordPageActivity(storage, { pageId: id(1), openedAt: "yesterday" }),
    TypeError,
  );
});

test("pagesToIndex returns absent, incomplete and old-version Pages", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "Done", markdown: "complete" });
  const partial = await page(t, { n: 2, title: "Partial", markdown: "incomplete" });
  applyPagePush(storage, planPush({ ...partial, known: null }), { source: "shared", now: NOW });
  const all = [id(3), id(2), id(1)];
  assert.deepEqual(pagesToIndex(storage, all, SEARCH_BUILDER_VERSION), [id(3), id(2)]);
  assert.deepEqual(pagesToIndex(storage, all, SEARCH_BUILDER_VERSION + 1), all);
  assert.deepEqual(indexStats(storage), { pages: 2, sections: 1, incomplete: 1 });
});

test("every invalid_push bound", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Bounds", markdown: "# A\n\nfine" });
  const base = planPush({ ...inputs, known: new Set() });
  const row = (key, text) => ({
    key,
    anchor: null,
    node_id: null,
    heading: null,
    heading_path: [],
    text,
  });
  const keys = (n) => Array.from({ length: n }, (_, i) => `k${i}`);
  const cases = [
    [{ ...base, order: keys(SEARCH_MAX_ROWS + 1) }, "owned"],
    [{ ...base, order: ["a"], rows: [row("a", "x".repeat(SEARCH_ROW_MAX_BYTES + 1))] }, "owned"],
    [
      {
        ...base,
        order: keys(33),
        rows: keys(33).map((key) => row(key, "x".repeat(SEARCH_ROW_MAX_BYTES))),
      },
      "owned",
    ],
    [{ ...base, content_updated_at: "2026-11-01" }, "owned"],
    [{ ...base, content_updated_at: "not a time" }, "owned"],
    [{ ...base, order: ["a", "a"] }, "owned"],
    [{ ...base, rows: [{ ...base.rows[0], heading_path: "A" }] }, "owned"],
    [base, "public"],
  ];
  assert.ok(33 * SEARCH_ROW_MAX_BYTES > SEARCH_PAGE_MAX_BYTES);
  for (const [push, source] of cases)
    assert.throws(
      () => applyPagePush(storage, push, { source, now: NOW }),
      (error) => error instanceof SearchError && error.code === "invalid_push",
    );
  assert.deepEqual(indexStats(storage), { pages: 0, sections: 0, incomplete: 0 });
  // At the bounds, a push applies.
  const atBounds = {
    ...base,
    order: keys(32),
    rows: keys(32).map((key) => row(key, "x".repeat(SEARCH_ROW_MAX_BYTES))),
  };
  assert.equal(applyPagePush(storage, atBounds, { source: "owned", now: NOW }).written, 33);
});

test("FTS operators in a query are plain words", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, {
    n: 1,
    title: "Ops",
    markdown: "near and or not the heading column with stars",
  });
  for (const query of [
    "AND",
    "a OR b",
    "NOT heading",
    "NEAR(a b, 2)",
    "*",
    "heading:column",
    "(",
    '"',
    "^x",
    "-column",
  ])
    assert.doesNotThrow(() => search(storage, query), query);
  assert.deepEqual(ids(search(storage, "near and or not")), [id(1)]);
  assert.deepEqual(ids(search(storage, "heading:column")), [id(1)]);
  assert.deepEqual(ids(search(storage, "NOT heading")), [id(1)]);
  assert.deepEqual(search(storage, "zebra OR heading"), []);
});

test("migrations are idempotent and the two chains are independent", async (t) => {
  const storage = index(t);
  assert.equal(migrateSearchIndex(storage), 1);
  assert.equal(migratePageActivity(storage), 1);
  await indexPage(t, storage, { n: 1, title: "Rebuilt", markdown: "quokka" });
  recordPageActivity(storage, { pageId: id(1), editedAt: ago(1) });
  // Dropping the projection and its version table, as a rebuild does,
  // leaves the activity table and its chain.
  for (const statement of [
    "DROP TABLE search_fts",
    "DROP TABLE search_sections",
    "DROP TABLE search_pages",
    "DROP TABLE search_schema",
  ])
    storage.sql.exec(statement);
  assert.equal(migratePageActivity(storage), 1);
  assert.equal(migrateSearchIndex(storage), 1);
  assert.deepEqual(search(storage, "quokka"), []);
  assert.deepEqual(recentPageActivity(storage), [[id(1), NOW - DAY, 0]]);
  await indexPage(t, storage, { n: 1, title: "Rebuilt", markdown: "quokka" });
  assert.deepEqual(ids(search(storage, "quokka")), [id(1)]);
});
