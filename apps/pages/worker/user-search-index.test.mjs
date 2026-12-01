import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { createPageData, initializePage } from "../model/page.mjs";
import { MAX_PAGE_TITLE } from "../shared/page-title.mjs";
import {
  SEARCH_BUILDER_VERSION,
  SEARCH_HEADING_MAX_BYTES,
  SEARCH_MAX_ROWS,
  SEARCH_PAGE_MAX_BYTES,
  SEARCH_PATH_HEADING_MAX_BYTES,
  SEARCH_ROW_MAX_BYTES,
  pageSearchSections,
} from "../model/search-sections.mjs";
import { SEARCH_MAX_LIMIT, SNIPPET_CLOSE, SNIPPET_OPEN, SearchError } from "./search-text.mjs";
import {
  nextPushState,
  planPush,
  pushRevisions,
  pushSnapshot,
  rowsForMissing,
} from "./search-push.mjs";
import {
  SEARCH_ACTIVITY_MAX,
  SEARCH_CANDIDATE_LIMIT,
  SEARCH_CANDIDATE_WINDOW_MAX,
  SEARCH_RANK_DEPTH,
  SEARCH_RECENCY,
  adoptSearchEpoch,
  applyPagePush,
  asProjectHits,
  backfillBackoff,
  clearBackfillBackoff,
  clearSearchText,
  dropIndexedPages,
  forgetPageActivity,
  indexFences,
  indexStats,
  markBackfillIneligible,
  mergeHits,
  migratePageActivity,
  migrateSearchIndex,
  pagesToIndex,
  raiseBackfillBackoff,
  rankScore,
  recencyMs,
  recentPageActivity,
  recordPageActivity,
  removePage,
  searchIndex,
  unlistedPages,
} from "./user-search-index.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T00:00:00.000Z");
const id = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
/** An ISO time `days` before NOW. */
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const REFUSED = { applied: false, missing: [], written: 0, removed: 0 };

function index(t) {
  const storage = sqliteObject(t);
  migrateSearchIndex(storage);
  migratePageActivity(storage);
  return storage;
}

/** The section-builder output for a real Page document, with the host's
 * revisions and a first search push state. */
async function page(t, { n, title, markdown, time = ago(30), acl = 1, lifecycle = 1 }) {
  const pageId = id(n);
  const doc = A.change(A.from(createPageData({ pageId, title })), (draft) =>
    initializePage(draft, markdown),
  );
  t.after(() => A.free(doc));
  const { sections, truncated } = await pageSearchSections(doc);
  const inputs = { pageId, title, sections, truncated };
  return {
    ...inputs,
    contentUpdatedAt: time,
    ...pushRevisions({ acl: { revision: acl }, lifecycleRevision: lifecycle }),
    state: nextPushState(null, await pushSnapshot(inputs)),
  };
}

test("among equal text scores the candidate cut keeps the newest content", async (t) => {
  const storage = index(t);
  const last = SEARCH_CANDIDATE_LIMIT + 1;
  const markdown = "identical egret text";
  await indexMany(t, storage, { from: 1, count: last - 1, markdown });
  await indexMany(t, storage, { from: last, count: 1, markdown, time: ago(0) });
  assert.deepEqual(ids(search(storage, "egret", { limit: 1 })), [id(last)]);
});

/** `inputs` after the host's content changes by `changes`, with the push
 * state the host moves to. */
async function changed(inputs, changes) {
  const next = { ...inputs, ...changes };
  return { ...next, state: nextPushState(inputs.state, await pushSnapshot(next)) };
}

const push = (storage, plan, source = "owned") =>
  applyPagePush(storage, plan, { source, now: NOW });

/** A host delivering `inputs` with what it knows, then the follow-up a
 * missing answer asks for. */
function deliver(storage, inputs, { known = new Set(), source = "owned" } = {}) {
  const first = push(storage, planPush({ ...inputs, known }), source);
  if (!first.missing.length) return { first };
  return { first, second: push(storage, rowsForMissing(inputs, first.missing), source) };
}

async function indexPage(t, storage, fields, options) {
  const inputs = await page(t, fields);
  deliver(storage, inputs, options);
  return inputs;
}

/** `count` Pages from `from` on with one real Page's sections and the
 * same content time. */
async function indexMany(t, storage, { from, count, markdown, time = ago(30) }) {
  const template = await page(t, { n: from, title: "Template", markdown, time });
  for (let n = from; n < from + count; n++)
    deliver(storage, { ...template, pageId: id(n), title: `Page ${n}` });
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
  assert.ok(hit.text_rank < 0);
  assert.equal(
    hit.score,
    rankScore(1, { contentMs: NOW - 30 * DAY, editedMs: 0, openedMs: 0 }, NOW),
  );
  assert.equal(hit.recency_ms, NOW - 30 * DAY);
  assert.equal(hit.sections[0].anchor, "launch");
  assert.equal(hit.sections[0].node_id, inputs.sections[0].node_id);
  assert.ok(hit.sections[0].snippet.includes(`${SNIPPET_OPEN}lazily${SNIPPET_CLOSE}`));
  integrity(storage);
});

test("an order-only push for an unknown Page asks for every row, and the follow-up completes it", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Blind", markdown: "# A\n\nokapi\n\n# B\n\nzebra" });
  const blind = planPush({ ...inputs, known: null });
  const first = push(storage, blind, "shared");
  assert.equal(first.applied, true);
  assert.deepEqual(first.missing, blind.order);
  assert.equal(first.written, 1);
  assert.equal(storage.rows("SELECT complete FROM search_pages")[0].complete, 0);
  const second = push(storage, rowsForMissing(inputs, first.missing), "shared");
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
  const edit = await changed(inputs, {
    sections: [alpha, edited, gamma],
    contentUpdatedAt: ago(29),
  });
  const editPush = planPush({ ...edit, known });
  assert.deepEqual(
    editPush.rows.map((row) => row.key),
    [edited.hash],
  );
  assert.deepEqual(push(storage, editPush), { applied: true, missing: [], written: 1, removed: 1 });
  const after = sectionRows(storage, id(1));
  assert.equal(after[0].id, before[0].id);
  assert.equal(after[1].id, before[1].id);
  assert.equal(after[3].id, before[3].id);
  assert.deepEqual(search(storage, "narwhal"), []);
  assert.deepEqual(ids(search(storage, "penguin")), [id(1)]);
  // Gamma moves to the front: nothing is sent or written.
  const moved = await changed(edit, {
    sections: [gamma, alpha, edited],
    contentUpdatedAt: ago(28),
  });
  const movePush = planPush({ ...moved, known: new Set(editPush.order) });
  assert.deepEqual(movePush.rows, []);
  assert.deepEqual(push(storage, movePush), {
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

test("a push with any of its three revisions lower is refused, whatever its content time", async (t) => {
  const storage = index(t);
  const first = await indexPage(t, storage, {
    n: 1,
    title: "Fence",
    markdown: "first giraffe",
    acl: 5,
    lifecycle: 3,
  });
  const current = await changed(first, { title: "Fence 2", contentUpdatedAt: ago(2) });
  assert.equal(current.state.revision, 2);
  deliver(storage, current);
  const before = storage.rows("SELECT * FROM search_sections ORDER BY id");
  const stale = [
    // The older push state, dated later.
    { ...first, contentUpdatedAt: ago(1) },
    { ...current, aclRevision: 4, contentUpdatedAt: ago(1) },
    { ...current, lifecycleRevision: 2, contentUpdatedAt: ago(1) },
  ];
  for (const inputs of stale)
    assert.deepEqual(push(storage, planPush({ ...inputs, known: new Set() })), REFUSED);
  assert.deepEqual(storage.rows("SELECT * FROM search_sections ORDER BY id"), before);
  assert.equal(storage.rows("SELECT title FROM search_pages")[0].title, "Fence 2");
});

test("at equal revisions only the stored snapshot applies: the follow-up or a replay", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Equal", markdown: "# A\n\nokapi\n\n# B\n\nzebra" });
  const first = push(storage, planPush({ ...inputs, known: null }));
  assert.equal(first.missing.length, 2);
  // Another snapshot at the same revision is refused.
  const other = { ...inputs, state: { ...inputs.state, snapshot: "f".repeat(64) } };
  assert.deepEqual(push(storage, rowsForMissing(other, first.missing)), REFUSED);
  // The follow-up with the stored snapshot applies the missing rows.
  assert.deepEqual(push(storage, rowsForMissing(inputs, first.missing)), {
    applied: true,
    missing: [],
    written: 2,
    removed: 0,
  });
  // A replay writes nothing.
  assert.deepEqual(push(storage, planPush({ ...inputs, known: new Set() })), {
    applied: true,
    missing: [],
    written: 0,
    removed: 0,
  });
});

test("a builder upgrade at the next revision replaces the rows; the older state is then refused", async (t) => {
  const storage = index(t);
  const before = await indexPage(t, storage, {
    n: 1,
    title: "Upgrade",
    markdown: "# A\n\nold rows",
  });
  const builderVersion = SEARCH_BUILDER_VERSION + 1;
  // The new builder hashes every row differently; nothing else changes.
  const sections = before.sections.map((section) => ({ ...section, hash: `${section.hash}v2` }));
  const after = { ...before, sections };
  after.state = nextPushState(before.state, await pushSnapshot({ ...after, builderVersion }));
  assert.equal(after.state.revision, 2);
  const upgrade = { ...planPush({ ...after, known: new Set() }), builder_version: builderVersion };
  assert.deepEqual(push(storage, upgrade), { applied: true, missing: [], written: 1, removed: 1 });
  assert.deepEqual(
    storage.rows("SELECT hash FROM search_sections WHERE kind = 'section'").map((row) => row.hash),
    sections.map((section) => section.hash),
  );
  assert.deepEqual(pagesToIndex(storage, [id(1)], builderVersion), []);
  assert.deepEqual(push(storage, planPush({ ...before, known: new Set() })), REFUSED);
});

test("a Page with no content time is indexed, listed last and complete", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "Undated", markdown: "undated ocelot", time: null });
  await indexPage(t, storage, { n: 2, title: "Dated", markdown: "dated ocelot", time: ago(300) });
  const [hit] = search(storage, "undated");
  assert.equal(hit.page_id, id(1));
  assert.equal(hit.content_updated_at, null);
  assert.equal(hit.recency_ms, 0);
  assert.equal(hit.score, rankScore(1, { contentMs: 0, editedMs: 0, openedMs: 0 }, NOW));
  assert.deepEqual(ids(search(storage, "")), [id(2), id(1)]);
  assert.deepEqual(ids(search(storage, "ocelot", { sort: "recent" })), [id(2), id(1)]);
  assert.deepEqual(pagesToIndex(storage, [id(1), id(2)], SEARCH_BUILDER_VERSION), []);
});

test("a push dated ahead of the clock is refused", async (t) => {
  const storage = index(t);
  const future = await page(t, {
    n: 1,
    title: "Future",
    markdown: "tomorrow",
    time: new Date(NOW + 365 * DAY).toISOString(),
  });
  const plan = planPush({ ...future, known: new Set() });
  assert.throws(
    () => push(storage, plan),
    (error) => error instanceof SearchError && error.code === "invalid_push",
  );
  assert.deepEqual(indexStats(storage), { pages: 0, sections: 0, incomplete: 0 });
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
  const renamed = await changed(inputs, { title: "Capybaras", contentUpdatedAt: ago(29) });
  const result = push(storage, planPush({ ...renamed, known: null }));
  assert.deepEqual(result, { applied: true, missing: [], written: 1, removed: 0 });
  assert.deepEqual(sectionRows(storage, id(1)), before);
  const hits = search(storage, "capybaras");
  assert.deepEqual(ids(hits), [id(1), id(2)]);
  assert.equal(hits[0].title_match, true);
  assert.deepEqual(hits[0].sections, []);
  integrity(storage);
});

test("a removal leaves a tombstone a replayed push can't pass; a higher revision can", async (t) => {
  const storage = index(t);
  const shared = await indexPage(t, storage, {
    n: 1,
    title: "Shared",
    markdown: "ephemeral axolotl",
    acl: 2,
  });
  await indexPage(t, storage, { n: 2, title: "Stays", markdown: "durable axolotl" });
  recordPageActivity(storage, { pageId: id(1), openedAt: ago(1) });
  // A removal at a lower revision is refused.
  assert.deepEqual(removePage(storage, { pageId: id(1), aclRevision: 1, lifecycleRevision: 1 }), {
    applied: false,
  });
  assert.deepEqual(removePage(storage, { pageId: id(1), aclRevision: 3, lifecycleRevision: 1 }), {
    applied: true,
  });
  assert.deepEqual(ids(search(storage, "axolotl")), [id(2)]);
  assert.deepEqual(ids(search(storage, "")), [id(2)]);
  assert.deepEqual(indexStats(storage), { pages: 1, sections: 1, incomplete: 0 });
  assert.deepEqual(pagesToIndex(storage, [id(1), id(2)], SEARCH_BUILDER_VERSION), [id(1)]);
  // The tombstone keeps the revisions and nothing of the Page.
  assert.deepEqual(
    storage.rows(
      `SELECT source, title, snapshot, content_updated_at, content_ms, builder_version, truncated,
        acl_revision, lifecycle_revision, revision, removed FROM search_pages WHERE page_id = ?`,
      id(1),
    ),
    [
      {
        source: null,
        title: "",
        snapshot: "",
        content_updated_at: null,
        content_ms: 0,
        builder_version: 0,
        truncated: 0,
        acl_revision: 3,
        lifecycle_revision: 1,
        revision: 1,
        removed: 1,
      },
    ],
  );
  // The pre-removal push, replayed, and the same revisions again stay out.
  assert.deepEqual(push(storage, planPush({ ...shared, known: new Set() })), REFUSED);
  const sameRevision = { ...shared, aclRevision: 3, contentUpdatedAt: ago(1) };
  assert.deepEqual(push(storage, planPush({ ...sameRevision, known: new Set() })), REFUSED);
  assert.deepEqual(ids(search(storage, "axolotl")), [id(2)]);
  // Shared again: the next ACL revision brings it back.
  const regranted = { ...shared, aclRevision: 4 };
  const back = push(storage, planPush({ ...regranted, known: new Set() }), "shared");
  assert.equal(back.applied, true);
  assert.deepEqual(ids(search(storage, "ephemeral")), [id(1)]);
  // Activity outlives the removal; forgetPageActivity drops it for good.
  assert.deepEqual(recentPageActivity(storage), [[id(1), 0, NOW - DAY]]);
  forgetPageActivity(storage, id(1));
  assert.deepEqual(recentPageActivity(storage), []);
  recordPageActivity(storage, { pageId: id(1), openedAt: ago(0), now: NOW });
  assert.deepEqual(recentPageActivity(storage), []);
  const listed = search(storage, "").find((hit) => hit.page_id === id(1));
  assert.equal(listed.recency_ms, NOW - 30 * DAY);
  integrity(storage);
});

test("a removal for a Page never pushed blocks a delayed first push", async (t) => {
  const storage = index(t);
  assert.deepEqual(removePage(storage, { pageId: id(1), aclRevision: 2, lifecycleRevision: 1 }), {
    applied: true,
  });
  const delayed = await page(t, { n: 1, title: "Late", markdown: "late heron", acl: 2 });
  assert.deepEqual(push(storage, planPush({ ...delayed, known: new Set() })), REFUSED);
  assert.deepEqual(search(storage, "heron"), []);
  assert.deepEqual(indexStats(storage), { pages: 0, sections: 0, incomplete: 0 });
  // A lifecycle revision past the tombstone's applies.
  const restored = { ...delayed, lifecycleRevision: 2 };
  assert.equal(push(storage, planPush({ ...restored, known: new Set() })).applied, true);
  assert.deepEqual(ids(search(storage, "heron")), [id(1)]);
});

test("pageIds restricts a search and the recency listing", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "One", markdown: "shared lemur", time: ago(1) });
  await indexPage(t, storage, { n: 2, title: "Two", markdown: "shared lemur", time: ago(5) });
  await indexPage(t, storage, { n: 3, title: "Three", markdown: "shared lemur", time: ago(10) });
  const some = [id(2), id(3), id(9)];
  assert.deepEqual(ids(search(storage, "lemur", { pageIds: some })), [id(2), id(3)]);
  assert.deepEqual(ids(search(storage, "", { pageIds: some })), [id(2), id(3)]);
  assert.deepEqual(ids(search(storage, "lemur", { pageIds: some, sort: "recent" })), [
    id(2),
    id(3),
  ]);
  assert.deepEqual(search(storage, "lemur", { pageIds: [] }), []);
  // The activity list adds no Page outside pageIds.
  recordPageActivity(storage, { pageId: id(1), openedAt: ago(0) });
  assert.deepEqual(ids(search(storage, "", { pageIds: some })), [id(2), id(3)]);
});

test("source keeps one push source before the limit, in every search shape", async (t) => {
  const storage = index(t);
  // The owned Pages match better and are newer, so without the filter they
  // fill a limit of 2.
  for (const n of [1, 2])
    await indexPage(t, storage, { n, title: "Lemur", markdown: "lemur lemur", time: ago(n) });
  for (const n of [3, 4])
    await indexPage(
      t,
      storage,
      { n, title: `Shared ${n}`, markdown: "one lemur", time: ago(n + 5) },
      { source: "shared" },
    );
  assert.deepEqual(ids(search(storage, "lemur", { limit: 2 })), [id(1), id(2)]);
  for (const sort of ["relevance", "recent"]) {
    assert.deepEqual(ids(search(storage, "lemur", { limit: 2, sort, source: "shared" })), [
      id(3),
      id(4),
    ]);
    assert.deepEqual(ids(search(storage, "lemur", { limit: 2, sort, source: "owned" })).sort(), [
      id(1),
      id(2),
    ]);
  }
  assert.deepEqual(ids(search(storage, "", { limit: 2, source: "shared" })), [id(3), id(4)]);
  // A shared Page in the activity list stays out of an owned search.
  recordPageActivity(storage, { pageId: id(4), openedAt: ago(0) });
  assert.deepEqual(ids(search(storage, "lemur", { source: "owned" })).sort(), [id(1), id(2)]);
  assert.deepEqual(ids(search(storage, "", { source: "owned" })).sort(), [id(1), id(2)]);
  assert.throws(() => search(storage, "lemur", { source: "project" }), SearchError);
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

  // An empty query lists by recency: the touched Pages, then content time.
  const listed = search(storage, "  ");
  assert.deepEqual(ids(listed), [id(3), id(2), id(1)]);
  assert.equal(listed[0].text_rank, null);
  assert.equal(listed[0].score, null);
  assert.deepEqual(listed[0].sections, []);
  assert.equal(listed[0].recency_ms, NOW - DAY);
  assert.deepEqual(ids(search(storage, "", { activity: [] })), [id(1), id(2), id(3)]);
  assert.deepEqual(ids(search(storage, "", { limit: 2 })), [id(3), id(2)]);
});

test("sort recent orders matches by time over text score", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, {
    n: 1,
    title: "Strong",
    markdown: "# Tapir\n\ntapir tapir tapir",
    time: ago(30),
  });
  await indexPage(t, storage, {
    n: 2,
    title: "Weak",
    markdown: "one tapir among many other words in a longer body of text",
    time: ago(29),
  });
  assert.deepEqual(ids(search(storage, "tapir")), [id(1), id(2)]);
  const recent = search(storage, "tapir", { sort: "recent" });
  assert.deepEqual(ids(recent), [id(2), id(1)]);
  assert.equal(recent[0].score, null);
  assert.ok(recent[0].sections.length);
  assert.throws(() => search(storage, "tapir", { sort: "newest" }), SearchError);
  assert.throws(() => search(storage, "tapir", { limit: 0 }), SearchError);
});

test("rankScore and recencyMs edge cases", () => {
  const never = { contentMs: 0, editedMs: 0, openedMs: 0 };
  assert.equal(rankScore(1, never, NOW), 1 / (SEARCH_RANK_DEPTH + 1));
  // Content changed now, never touched: only the content term.
  assert.equal(
    rankScore(1, { ...never, contentMs: NOW }, NOW),
    (1 + SEARCH_RECENCY.content) / (SEARCH_RANK_DEPTH + 1),
  );
  // A future time counts as age 0.
  assert.equal(
    rankScore(3, { contentMs: NOW + DAY, editedMs: NOW + DAY, openedMs: 0 }, NOW),
    (1 + SEARCH_RECENCY.mine + SEARCH_RECENCY.content) / (SEARCH_RANK_DEPTH + 3),
  );
  // Each term halves after the half-life; mine is the later of edit and open.
  const halfLife = NOW - SEARCH_RECENCY.halfLifeDays * DAY;
  assert.equal(
    rankScore(1, { contentMs: 0, editedMs: 1, openedMs: halfLife }, NOW),
    (1 + SEARCH_RECENCY.mine / 2) / (SEARCH_RANK_DEPTH + 1),
  );
  // A Page touched now climbs about SEARCH_RANK_DEPTH positions.
  assert.ok(
    rankScore(SEARCH_RANK_DEPTH, { ...never, openedMs: NOW }, NOW) > rankScore(1, never, NOW),
  );
  assert.ok(
    rankScore(SEARCH_RANK_DEPTH * 2 + 2, { ...never, openedMs: NOW }, NOW) <
      rankScore(1, never, NOW),
  );
  assert.equal(recencyMs({ contentMs: 5, editedMs: 9, openedMs: 7 }), 9);
  assert.equal(recencyMs({ contentMs: 10, editedMs: 9, openedMs: 7 }), 10);
  assert.equal(recencyMs(never), 0);
});

test("a caller's activity ranks another owner's index the way it ranks their own", async (t) => {
  const owner = index(t);
  await indexPage(t, owner, { n: 1, title: "A", markdown: "# Ibis\n\nibis ibis", time: ago(2) });
  for (const n of [2, 3, 4])
    await indexPage(t, owner, {
      n,
      title: `B${n}`,
      markdown: "an ibis among many other words here",
      time: ago(20 + n),
    });
  recordPageActivity(owner, { pageId: id(3), openedAt: ago(0) });
  const caller = index(t);
  recordPageActivity(caller, { pageId: id(4), openedAt: new Date(NOW - 3_600_000).toISOString() });
  const activity = recentPageActivity(caller);
  assert.deepEqual(activity, [[id(4), 0, NOW - 3_600_000]]);
  // Without the caller's activity Page 4 is outside the cut; with it, it
  // climbs from text position 4 to the top. The owner's own activity on
  // Page 3 never enters.
  const options = { limit: 2 };
  assert.deepEqual(ids(search(owner, "ibis", { ...options, activity: [] })), [id(1), id(2)]);
  const lifted = search(owner, "ibis", { ...options, activity });
  assert.deepEqual(ids(lifted), [id(4), id(1)]);
  assert.equal(lifted[0].recency_ms, NOW - 3_600_000);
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

test("a 200-entry activity list gives the hits the relevant entry alone gives", async (t) => {
  const storage = index(t);
  for (const n of [1, 2, 3])
    await indexPage(t, storage, { n, title: `P${n}`, markdown: "the same pelican text" });
  const relevant = [id(2), 0, NOW - DAY];
  const noise = Array.from({ length: SEARCH_ACTIVITY_MAX - 1 }, (_, i) => [
    id(1000 + i),
    NOW - i,
    0,
  ]);
  for (const query of ["pelican", ""])
    for (const sort of ["relevance", "recent"])
      assert.deepEqual(
        search(storage, query, { sort, activity: [...noise, relevant] }),
        search(storage, query, { sort, activity: [relevant] }),
        `${query} ${sort}`,
      );
});

test("sort recent with a limit of 1 returns the Page opened last, whatever its id", async (t) => {
  const storage = index(t);
  const count = SEARCH_CANDIDATE_LIMIT + 1;
  await indexMany(t, storage, { from: 1, count, markdown: "identical bison text" });
  for (const opened of [count, 1, 250]) {
    recordPageActivity(storage, {
      pageId: id(opened),
      openedAt: new Date(NOW - 1000 + opened).toISOString(),
    });
    assert.deepEqual(ids(search(storage, "bison", { sort: "recent", limit: 1 })), [id(opened)]);
    assert.deepEqual(ids(search(storage, "", { limit: 1 })), [id(opened)]);
    forgetPageActivity(storage, id(opened));
  }
});

test("a weak match past the text cutoff returns when it is in the activity list", async (t) => {
  const storage = index(t);
  // SEARCH_CANDIDATE_LIMIT strong matches with newer content, then one weak
  // match with the oldest content.
  await indexMany(t, storage, {
    from: 1,
    count: SEARCH_CANDIDATE_LIMIT,
    markdown: "# Wombat\n\nwombat wombat",
    time: ago(10),
  });
  await indexPage(t, storage, {
    n: 9000,
    title: "Weak",
    markdown: "a single wombat among a great many other ordinary words in a long sentence",
    time: ago(90),
  });
  const weak = id(9000);
  assert.ok(!ids(search(storage, "wombat", { limit: 50, activity: [] })).includes(weak));
  recordPageActivity(storage, { pageId: weak, openedAt: ago(0) });
  // No text cutoff applies to a recent sort; it comes first.
  assert.deepEqual(ids(search(storage, "wombat", { sort: "recent", limit: 1 })), [weak]);
  assert.deepEqual(ids(search(storage, "wombat", { sort: "recent", limit: 1, activity: [] })), [
    id(1),
  ]);
});

test("mergeHits: each index's first hit leads, and a small index's title match isn't buried", async (t) => {
  // A small index where the term is in every Page, so bm25 scores it near 0.
  const small = index(t);
  await indexPage(t, small, { n: 1, title: "Quokka", markdown: "notes", time: ago(5) });
  await indexPage(t, small, { n: 2, title: "Other", markdown: "a quokka here", time: ago(5) });
  const large = index(t);
  for (let n = 10; n < 40; n++)
    await indexPage(t, large, {
      n,
      title: `L${n}`,
      markdown: n % 3 ? "unrelated words" : `${"quokka ".repeat(1 + (n % 4))}and more`,
      time: ago(5),
    });
  const smallHits = search(small, "quokka", { activity: [] });
  const largeHits = search(large, "quokka", { activity: [] });
  assert.ok(smallHits[0].text_rank > -0.001, `${smallHits[0].text_rank}`);
  assert.equal(smallHits[0].page_id, id(1));
  const merged = mergeHits([smallHits, largeHits]);
  assert.deepEqual(
    new Set(ids(merged.slice(0, 2))),
    new Set([smallHits[0].page_id, largeHits[0].page_id]),
  );
  assert.equal(merged.length, smallHits.length + largeHits.length);
});

test("mergeHits keeps a repeated Page's better hit, sorts and cuts", () => {
  const hit = (n, score, days = 30) => ({
    page_id: id(n),
    title: `P${n}`,
    source: "owned",
    content_updated_at: ago(days),
    text_rank: score === null ? null : -1,
    score,
    recency_ms: NOW - days * DAY,
    title_match: false,
    sections: [],
  });
  const own = [hit(1, 0.3), hit(5, 0.01, 1)];
  const foreign = [hit(2, 0.2), hit(3, 0.25), { ...hit(1, 0.1), source: "shared" }];
  const merged = mergeHits([own, foreign]);
  assert.deepEqual(ids(merged), [id(1), id(3), id(2), id(5)]);
  assert.equal(merged[0].score, 0.3);
  assert.deepEqual(ids(mergeHits([own, foreign], { limit: 1 })), [id(1)]);
  assert.deepEqual(ids(mergeHits([own, foreign], { sort: "recent" })), [
    id(5),
    id(1),
    id(2),
    id(3),
  ]);
  // Recency listings merge by time.
  assert.deepEqual(ids(mergeHits([[hit(1, null, 10)], [hit(2, null, 5), hit(3, null, 20)]])), [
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
  assert.equal(storage.rows("SELECT touched_ms FROM page_activity")[0].touched_ms, NOW);
  assert.throws(
    () => recordPageActivity(storage, { pageId: id(1), openedAt: "yesterday" }),
    TypeError,
  );
  // A time ahead of the clock is refused and changes nothing.
  assert.throws(
    () =>
      recordPageActivity(storage, {
        pageId: id(1),
        openedAt: new Date(NOW + 365 * DAY).toISOString(),
        now: NOW,
      }),
    TypeError,
  );
  assert.deepEqual(recentPageActivity(storage), [[id(1), NOW - 2 * DAY, NOW]]);
});

test("pagesToIndex returns absent, incomplete and old-version Pages", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "Done", markdown: "complete" });
  const partial = await page(t, { n: 2, title: "Partial", markdown: "incomplete" });
  push(storage, planPush({ ...partial, known: null }), "shared");
  const all = [id(3), id(2), id(1)];
  assert.deepEqual(pagesToIndex(storage, all, SEARCH_BUILDER_VERSION), [id(3), id(2)]);
  assert.deepEqual(pagesToIndex(storage, all, SEARCH_BUILDER_VERSION + 1), all);
  assert.deepEqual(indexStats(storage), { pages: 2, sections: 1, incomplete: 1 });
});

test("pagesToIndex asks for a complete row older than the entry's content time", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "Edited", markdown: "words", time: ago(5) });
  const at = (days) => Date.parse(ago(days));
  const asked = (contentMs) =>
    pagesToIndex(storage, [{ pageId: id(1), contentMs }], SEARCH_BUILDER_VERSION);
  // The entry moved on while the gate was off, or the push was lost.
  assert.deepEqual(asked(at(1)), [id(1)]);
  // Equal or older, or no content time at all: the row is current.
  assert.deepEqual(asked(at(5)), []);
  assert.deepEqual(asked(at(9)), []);
  assert.deepEqual(asked(null), []);
  // A bare id has no content time.
  assert.deepEqual(pagesToIndex(storage, [id(1)], SEARCH_BUILDER_VERSION), []);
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
    [{ ...base, acl_revision: -1 }, "owned"],
    [{ ...base, lifecycle_revision: 1.5 }, "owned"],
    [{ ...base, revision: 0 }, "owned"],
    [{ ...base, content_updated_at: undefined }, "owned"],
    [{ ...base, snapshot: "" }, "owned"],
    [{ ...base, snapshot: "s".repeat(129) }, "owned"],
    [base, "public"],
  ];
  assert.ok(33 * SEARCH_ROW_MAX_BYTES > SEARCH_PAGE_MAX_BYTES);
  for (const [bad, source] of cases)
    assert.throws(
      () => push(storage, bad, source),
      (error) => error instanceof SearchError && error.code === "invalid_push",
    );
  assert.deepEqual(indexStats(storage), { pages: 0, sections: 0, incomplete: 0 });
  // At the bounds, a push applies: 32 rows whose text and "[]" path fill
  // the budget exactly.
  const atBounds = {
    ...base,
    order: keys(32),
    rows: keys(32).map((key) => row(key, "x".repeat(SEARCH_ROW_MAX_BYTES - 2))),
  };
  assert.equal(push(storage, atBounds).written, 33);
});

test("a title or a heading over its bound is refused", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Bounds", markdown: "# A\n\nfine" });
  const base = planPush({ ...inputs, known: new Set() });
  const refused = (plan) =>
    assert.throws(
      () => push(storage, plan),
      (error) => error instanceof SearchError && error.code === "invalid_push",
    );
  refused({ ...base, title: "t".repeat(MAX_PAGE_TITLE + 1) });
  refused({
    ...base,
    rows: base.rows.map((row) => ({ ...row, heading: "h".repeat(SEARCH_HEADING_MAX_BYTES + 1) })),
  });
  assert.equal(indexStats(storage).pages, 0);
  assert.equal(push(storage, { ...base, title: "t".repeat(MAX_PAGE_TITLE) }).applied, true);
});

test("a follow-up that would take the stored text over the Page budget rolls back", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Budget", markdown: "fine" });
  const keys = Array.from({ length: 33 }, (_, i) => `k${i}`);
  const row = (key) => ({
    key,
    anchor: null,
    node_id: null,
    heading: null,
    heading_path: [],
    // With its "[]" path, each row is 1/32 of the Page budget.
    text: "x".repeat(SEARCH_ROW_MAX_BYTES - 2),
  });
  const base = { ...planPush({ ...inputs, known: null }), order: keys };
  const first = push(storage, { ...base, rows: keys.slice(0, 32).map(row) });
  assert.deepEqual(first.missing, [keys[32]]);
  const before = storage.rows("SELECT * FROM search_sections ORDER BY id");
  const pageRow = storage.rows("SELECT * FROM search_pages");
  assert.throws(
    () => push(storage, { ...base, rows: [row(keys[32])] }),
    (error) => error instanceof SearchError && error.code === "invalid_push",
  );
  assert.deepEqual(storage.rows("SELECT * FROM search_sections ORDER BY id"), before);
  assert.deepEqual(storage.rows("SELECT * FROM search_pages"), pageRow);
  integrity(storage);
});

test("asProjectHits labels the owner's hits in the asked Projects and drops the rest", () => {
  const hits = [
    { page_id: id(1), source: "owned", score: 0.1 },
    { page_id: id(2), source: "owned", score: 0.05 },
  ];
  // Page 2 moved out of the Project: the owner's placement no longer has it.
  const projectOf = new Map([[id(1), "project-a"]]);
  assert.deepEqual(asProjectHits(hits, { owner: "user:a", projectOf }), [
    { page_id: id(1), source: "project", owner: "user:a", project_id: "project-a", score: 0.1 },
  ]);
  assert.equal(hits[0].source, "owned");
});

test("a first push from fresh Page metadata, with no revisions yet, applies", async (t) => {
  const storage = index(t);
  const inputs = {
    ...(await page(t, { n: 1, title: "Fresh", markdown: "fresh kiwi" })),
    ...pushRevisions({ owner: "user:o" }),
  };
  assert.equal(inputs.aclRevision, 0);
  assert.equal(inputs.lifecycleRevision, 0);
  assert.equal(push(storage, planPush({ ...inputs, known: new Set() })).applied, true);
  assert.deepEqual(ids(search(storage, "kiwi")), [id(1)]);
});

test("a replay at the same revision keeps the later content time", async (t) => {
  const storage = index(t);
  const inputs = await indexPage(t, storage, {
    n: 1,
    title: "Times",
    markdown: "fixed text",
    time: ago(5),
  });
  const contentTime = () =>
    storage.rows("SELECT content_updated_at FROM search_pages")[0].content_updated_at;
  // A formatting-only edit: a later time, the same snapshot and revision.
  assert.equal(
    push(storage, planPush({ ...inputs, contentUpdatedAt: ago(1), known: null })).applied,
    true,
  );
  assert.equal(contentTime(), ago(1));
  // The earlier delivery, replayed, applies but can't move the time back.
  assert.equal(push(storage, planPush({ ...inputs, known: null })).applied, true);
  assert.equal(contentTime(), ago(1));
  assert.equal(search(storage, "fixed")[0].recency_ms, NOW - DAY);
});

test("an unchanged snapshot at a higher revision applies with no rows and keeps the later time", async (t) => {
  const storage = index(t);
  const inputs = await indexPage(t, storage, {
    n: 1,
    title: "Times",
    markdown: "fixed text",
    time: ago(5),
  });
  // The host's content time moved without a new snapshot: the next revision.
  const later = { ...inputs, contentUpdatedAt: ago(1) };
  later.state = nextPushState(inputs.state, inputs.state.snapshot, ago(1));
  assert.equal(later.state.revision, inputs.state.revision + 1);
  // The host knows every key the index holds.
  const plan = planPush({ ...later, known: new Set(planPush({ ...inputs, known: null }).order) });
  assert.equal(plan.rows.length, 0);
  assert.deepEqual(push(storage, plan), { applied: true, missing: [], written: 0, removed: 0 });
  const [row] = storage.rows("SELECT revision, content_ms, complete FROM search_pages");
  assert.deepEqual(row, { revision: later.state.revision, content_ms: NOW - DAY, complete: 1 });
});

test("clearSearchText keeps tombstones: a delayed pre-removal push stays out", async (t) => {
  const storage = index(t);
  const shared = await indexPage(
    t,
    storage,
    { n: 1, title: "Gone", markdown: "revoked tapir" },
    { source: "shared" },
  );
  assert.equal(
    removePage(storage, { pageId: id(1), aclRevision: 2, lifecycleRevision: 1 }).applied,
    true,
  );
  clearSearchText(storage);
  assert.deepEqual(push(storage, planPush({ ...shared, known: new Set() }), "shared"), REFUSED);
  assert.deepEqual(search(storage, "tapir"), []);
});

test("clearSearchText empties the text; a same-revision push refills it", async (t) => {
  const storage = index(t);
  const inputs = await indexPage(t, storage, {
    n: 1,
    title: "Refill",
    markdown: "# A\n\nrefilled emu\n\n# B\n\nmore",
  });
  recordPageActivity(storage, { pageId: id(1), openedAt: ago(1) });
  clearSearchText(storage);
  assert.deepEqual(search(storage, "emu"), []);
  assert.deepEqual(indexStats(storage), { pages: 1, sections: 0, incomplete: 1 });
  assert.deepEqual(pagesToIndex(storage, [id(1)], SEARCH_BUILDER_VERSION), [id(1)]);
  // The host, not knowing what the index lost, sends its current state.
  const first = push(
    storage,
    planPush({ ...inputs, known: new Set(planPush({ ...inputs, known: null }).order) }),
  );
  assert.equal(first.applied, true);
  assert.deepEqual(first.missing, planPush({ ...inputs, known: null }).order);
  assert.equal(push(storage, rowsForMissing(inputs, first.missing)).written, 2);
  assert.deepEqual(ids(search(storage, "emu")), [id(1)]);
  assert.deepEqual(recentPageActivity(storage), [[id(1), 0, NOW - DAY]]);
  integrity(storage);
});

test("heading paths count toward the Page budget and each entry is bounded", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Paths", markdown: "fine" });
  const base = planPush({ ...inputs, known: null });
  const row = (key, heading_path, text = "x") => ({
    key,
    anchor: null,
    node_id: null,
    heading: "Sub",
    heading_path,
    text,
  });
  const refused = (bad) =>
    assert.throws(
      () => push(storage, bad),
      (error) => error instanceof SearchError && error.code === "invalid_push",
    );
  // One entry over the bound.
  refused({
    ...base,
    order: ["a"],
    rows: [row("a", ["p".repeat(SEARCH_PATH_HEADING_MAX_BYTES + 1)])],
  });
  // Paths at the bound that take the push total over the Page budget.
  const path = Array.from({ length: 8 }, () => "p".repeat(SEARCH_PATH_HEADING_MAX_BYTES));
  const keys = Array.from({ length: 120 }, (_, i) => `k${i}`);
  const text = "x".repeat(200);
  assert.ok(120 * (text.length + JSON.stringify(path).length) > SEARCH_PAGE_MAX_BYTES);
  assert.ok(120 * text.length < SEARCH_PAGE_MAX_BYTES);
  refused({ ...base, order: keys, rows: keys.map((key) => row(key, path, text)) });
  // The same total reached across a push and its follow-up rolls back too.
  const first = push(storage, {
    ...base,
    order: keys,
    rows: keys.slice(0, 60).map((key) => row(key, path, text)),
  });
  assert.equal(first.missing.length, 60);
  refused({ ...base, order: keys, rows: keys.slice(60).map((key) => row(key, path, text)) });
  assert.equal(indexStats(storage).sections, 60);
});

test("Pages with the same text score share a text position; recency then decides", async (t) => {
  const storage = index(t);
  const count = 101;
  await indexMany(t, storage, { from: 1, count, markdown: "identical heron text" });
  recordPageActivity(storage, { pageId: id(count), openedAt: ago(0), now: NOW });
  const hits = search(storage, "heron", { limit: 20 });
  assert.equal(hits[0].page_id, id(count));
  assert.ok(hits[0].score > hits[1].score);
  // The untouched rest tie on score and fall back to Page id.
  assert.equal(hits[1].score, hits[19].score);
  assert.deepEqual(ids(hits.slice(1, 4)), [id(1), id(2), id(3)]);
});

test("a Page the builder truncates at its budget is accepted whole", async (t) => {
  const storage = index(t);
  const markdown = Array.from(
    { length: 60 },
    (_, i) => `# Part ${i}\n\n## Detail ${i}\n\n${`budget${i} `.repeat(700)}`,
  ).join("\n\n");
  const inputs = await page(t, { n: 1, title: "Huge", markdown });
  assert.equal(inputs.truncated, true);
  const result = push(storage, planPush({ ...inputs, known: new Set() }));
  assert.equal(result.applied, true);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(ids(search(storage, "budget0")), [id(1)]);
});

test("recordPageActivity with neither time writes nothing", (t) => {
  const storage = index(t);
  recordPageActivity(storage, { pageId: id(1) });
  assert.deepEqual(storage.rows("SELECT * FROM page_activity"), []);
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
  assert.equal(migrateSearchIndex(storage), 4);
  assert.equal(migratePageActivity(storage), 1);
  recordPageActivity(storage, { pageId: id(1), editedAt: ago(1) });
  // Dropping the activity chain's version table reruns only its idempotent
  // statements; the projection's chain is untouched.
  storage.sql.exec("DROP TABLE page_activity_schema");
  assert.equal(migratePageActivity(storage), 1);
  assert.equal(migrateSearchIndex(storage), 4);
  assert.deepEqual(recentPageActivity(storage), [[id(1), NOW - DAY, 0]]);
  assert.deepEqual(storage.rows("SELECT version, name FROM search_schema"), [
    { version: 1, name: "search_index" },
    { version: 2, name: "search_backfill" },
    { version: 3, name: "search_epoch" },
    { version: 4, name: "search_owner" },
  ]);
});

test("the backfill backoff counts unanswered asks per Page and clears on request", (t) => {
  const storage = index(t);
  const retryAt = (attempts) => NOW + attempts * 1000;
  assert.deepEqual(backfillBackoff(storage, [id(1)]), new Map());
  raiseBackfillBackoff(storage, [id(1), id(2)], retryAt);
  raiseBackfillBackoff(storage, [id(1)], retryAt);
  assert.deepEqual(
    backfillBackoff(storage, [id(1), id(2), id(3)]),
    new Map([
      [id(1), { attempts: 2, retryMs: NOW + 2000, eligible: true }],
      [id(2), { attempts: 1, retryMs: NOW + 1000, eligible: true }],
    ]),
  );
  clearBackfillBackoff(storage, [id(1), id(3)]);
  assert.deepEqual([...backfillBackoff(storage, [id(1), id(2)]).keys()], [id(2)]);
  // An empty list writes nothing.
  raiseBackfillBackoff(storage, [], retryAt);
  clearBackfillBackoff(storage, []);
  markBackfillIneligible(storage, []);
  assert.equal(storage.rows("SELECT count(*) AS n FROM search_backfill")[0].n, 1);
});

test("a Page marked ineligible keeps its row until a clear drops it", (t) => {
  const storage = index(t);
  raiseBackfillBackoff(storage, [id(1)], () => NOW + 1000);
  markBackfillIneligible(storage, [id(1), id(2)]);
  assert.deepEqual(
    backfillBackoff(storage, [id(1), id(2)]),
    new Map([
      [id(1), { attempts: 1, retryMs: NOW + 1000, eligible: false }],
      [id(2), { attempts: 0, retryMs: 0, eligible: false }],
    ]),
  );
  clearBackfillBackoff(storage, [id(2)]);
  assert.deepEqual([...backfillBackoff(storage, [id(1), id(2)]).keys()], [id(1)]);
});

test("a window widens the candidates past SEARCH_MAX_LIMIT, up to its own cap", async (t) => {
  const storage = index(t);
  const count = SEARCH_MAX_LIMIT + 5;
  await indexMany(t, storage, { from: 1, count, markdown: "egret everywhere" });
  assert.equal(search(storage, "egret", { limit: 1, window: count }).length, count);
  assert.equal(search(storage, "egret", { limit: 1 }).length, 1);
  assert.equal(search(storage, "", { limit: 1, window: count }).length, count);
  assert.throws(() => search(storage, "egret", { limit: SEARCH_MAX_LIMIT + 1 }), SearchError);
  assert.throws(
    () => search(storage, "egret", { limit: 1, window: SEARCH_CANDIDATE_WINDOW_MAX + 1 }),
    SearchError,
  );
  // A wider window extends a narrower one.
  const narrow = ids(search(storage, "egret", { limit: 1, window: 10 }));
  assert.deepEqual(ids(search(storage, "egret", { limit: 1, window: 40 })).slice(0, 10), narrow);
});

test("adoptSearchEpoch marks live rows incomplete once per new label, and keeps tombstones", async (t) => {
  const storage = index(t);
  // A new index with no rows only stores the label.
  assert.equal(adoptSearchEpoch(storage, "1"), false);
  await indexPage(t, storage, { n: 1, title: "One", markdown: "kestrel" });
  await indexPage(t, storage, { n: 2, title: "Two", markdown: "kestrel" });
  removePage(storage, { pageId: id(2), aclRevision: 2, lifecycleRevision: 1, now: NOW });
  assert.equal(adoptSearchEpoch(storage, "1"), false);
  assert.deepEqual(pagesToIndex(storage, [id(1)], SEARCH_BUILDER_VERSION), []);
  // Settled and backed-off Pages: the same label keeps them, a new one
  // clears them, so every Page is asked again.
  markBackfillIneligible(storage, [id(1)]);
  raiseBackfillBackoff(storage, [id(2)], () => NOW + 1000);
  assert.equal(adoptSearchEpoch(storage, "1"), false);
  assert.equal(storage.rows("SELECT count(*) AS n FROM search_backfill")[0].n, 2);
  assert.equal(adoptSearchEpoch(storage, "2"), true);
  assert.deepEqual(storage.rows("SELECT * FROM search_backfill"), []);
  assert.deepEqual(
    storage.rows("SELECT page_id, complete, removed FROM search_pages ORDER BY page_id"),
    [
      { page_id: id(1), complete: 0, removed: 0 },
      { page_id: id(2), complete: 0, removed: 1 },
    ],
  );
  // The text stays; the next push replaces it.
  assert.deepEqual(ids(search(storage, "kestrel")), [id(1)]);
  assert.deepEqual(pagesToIndex(storage, [id(1)], SEARCH_BUILDER_VERSION), [id(1)]);
  assert.equal(adoptSearchEpoch(storage, "2"), false);
  // An index from before labels, with rows, is marked once too.
  const older = index(t);
  await indexPage(t, older, { n: 3, title: "Three", markdown: "kestrel" });
  older.sql.exec("DELETE FROM search_epoch");
  assert.equal(adoptSearchEpoch(older, "2"), true);
  assert.deepEqual(older.rows("SELECT complete FROM search_pages"), [{ complete: 0 }]);
});

test("unlistedPages names live rows outside the list; dropIndexedPages deletes every row of a Page", async (t) => {
  const storage = index(t);
  for (const n of [1, 2, 3]) await indexPage(t, storage, { n, title: `P${n}`, markdown: "plover" });
  removePage(storage, { pageId: id(3), aclRevision: 2, lifecycleRevision: 1, now: NOW });
  assert.deepEqual(unlistedPages(storage, [id(1)]), [id(2)]);
  assert.deepEqual(unlistedPages(storage, []), [id(1), id(2)]);
  assert.deepEqual(
    indexFences(storage, [id(2), id(3), id(9)]),
    new Map([
      [id(2), { aclRevision: 1, lifecycleRevision: 1 }],
      [id(3), { aclRevision: 2, lifecycleRevision: 1 }],
    ]),
  );
  raiseBackfillBackoff(storage, [id(1), id(2)], () => NOW);
  dropIndexedPages(storage, [id(2), id(3)]);
  for (const table of ["search_pages", "search_sections", "search_backfill"])
    assert.deepEqual(
      storage.rows(`SELECT DISTINCT page_id FROM ${table} ORDER BY page_id`),
      [{ page_id: id(1) }],
      table,
    );
  integrity(storage);
  assert.deepEqual(ids(search(storage, "plover")), [id(1)]);
  dropIndexedPages(storage, []);
});
