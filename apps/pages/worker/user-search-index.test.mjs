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
  SEARCH_CANDIDATE_LIMIT,
  SEARCH_RANK_DEPTH,
  SEARCH_RECENCY,
  applyPagePush,
  forgetPageActivity,
  indexStats,
  mergeHits,
  migratePageActivity,
  migrateSearchIndex,
  pagesToIndex,
  rankScore,
  recencyMs,
  recentPageActivity,
  recordPageActivity,
  removePage,
  searchIndex,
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
 * revisions. */
async function page(t, { n, title, markdown, time = ago(30), acl = 1, lifecycle = 1 }) {
  const pageId = id(n);
  const doc = A.change(A.from(createPageData({ pageId, title })), (draft) =>
    initializePage(draft, markdown),
  );
  t.after(() => A.free(doc));
  const { sections, truncated } = await pageSearchSections(doc);
  return {
    pageId,
    title,
    sections,
    truncated,
    contentUpdatedAt: time,
    aclRevision: acl,
    lifecycleRevision: lifecycle,
  };
}

const push = (storage, plan, source = "owned") =>
  applyPagePush(storage, plan, { source, now: NOW });

/** A host delivering `inputs` with what it knows, then the follow-up a
 * missing answer asks for. */
async function deliver(storage, inputs, { known = new Set(), source = "owned" } = {}) {
  const first = push(storage, await planPush({ ...inputs, known }), source);
  if (!first.missing.length) return { first };
  return { first, second: push(storage, await rowsForMissing(inputs, first.missing), source) };
}

async function indexPage(t, storage, fields, options) {
  const inputs = await page(t, fields);
  await deliver(storage, inputs, options);
  return inputs;
}

/** `count` Pages from `from` on with one real Page's sections and the
 * same content time. */
async function indexMany(t, storage, { from, count, markdown, time = ago(30) }) {
  const template = await page(t, { n: from, title: "Template", markdown, time });
  for (let n = from; n < from + count; n++)
    await deliver(storage, { ...template, pageId: id(n), title: `Page ${n}` });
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
  const { first, second } = await deliver(storage, inputs);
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
  const blind = await planPush({ ...inputs, known: null });
  const first = push(storage, blind, "shared");
  assert.equal(first.applied, true);
  assert.deepEqual(first.missing, blind.order);
  assert.equal(first.written, 1);
  assert.equal(storage.rows("SELECT complete FROM search_pages")[0].complete, 0);
  const second = push(storage, await rowsForMissing(inputs, first.missing), "shared");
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
  const { first } = await deliver(storage, inputs);
  const known = new Set((await planPush({ ...inputs, known: null })).order);
  const before = sectionRows(storage, id(1));
  // Beta's text changes.
  const [alpha, beta, gamma] = inputs.sections;
  const edited = { ...beta, text: "beta penguin", hash: "e".repeat(64) };
  const edit = { ...inputs, sections: [alpha, edited, gamma], contentUpdatedAt: ago(29) };
  const editPush = await planPush({ ...edit, known });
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
  const moved = { ...edit, sections: [gamma, alpha, edited], contentUpdatedAt: ago(28) };
  const movePush = await planPush({ ...moved, known: new Set(editPush.order) });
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

test("a push with any of its three fence values lower is refused and changes nothing", async (t) => {
  const storage = index(t);
  const current = await indexPage(t, storage, {
    n: 1,
    title: "Fence",
    markdown: "current giraffe",
    time: ago(2),
    acl: 5,
    lifecycle: 3,
  });
  const before = storage.rows("SELECT * FROM search_sections ORDER BY id");
  const stale = [
    { time: ago(3), acl: 5, lifecycle: 3 },
    // A newer content time does not outweigh an older revision.
    { time: ago(1), acl: 4, lifecycle: 3 },
    { time: ago(1), acl: 5, lifecycle: 2 },
  ];
  for (const fields of stale) {
    const older = await page(t, { n: 1, title: "Old", markdown: "stale okapi", ...fields });
    assert.deepEqual(push(storage, await planPush({ ...older, known: new Set() })), REFUSED);
  }
  assert.deepEqual(storage.rows("SELECT * FROM search_sections ORDER BY id"), before);
  assert.deepEqual(search(storage, "okapi"), []);
  // The same push again is a replay and applies, writing nothing.
  assert.deepEqual(push(storage, await planPush({ ...current, known: new Set() })), {
    applied: true,
    missing: [],
    written: 0,
    removed: 0,
  });
});

test("two snapshots at one content time converge whichever arrives last", async (t) => {
  const first = await page(t, { n: 1, title: "One", markdown: "first lynx", time: ago(1) });
  const other = await page(t, { n: 1, title: "Two", markdown: "second puma", time: ago(1) });
  const plans = [
    await planPush({ ...first, known: new Set() }),
    await planPush({ ...other, known: new Set() }),
  ];
  assert.notEqual(plans[0].snapshot, plans[1].snapshot);
  const winner = plans[0].snapshot > plans[1].snapshot ? plans[0] : plans[1];
  const state = (storage) => ({
    page: storage.rows("SELECT title, snapshot FROM search_pages"),
    sections: storage.rows(
      "SELECT ordinal, kind, heading, body, hash FROM search_sections ORDER BY ordinal",
    ),
  });
  const states = [];
  for (const order of [plans, [...plans].reverse()]) {
    const storage = index(t);
    const results = order.map((plan) => push(storage, plan));
    assert.equal(results[1].applied, order[1] === winner);
    states.push(state(storage));
  }
  assert.deepEqual(states[0], states[1]);
  assert.equal(states[0].page[0].snapshot, winner.snapshot);
});

test("a push dated ahead of the clock is refused", async (t) => {
  const storage = index(t);
  const future = await page(t, {
    n: 1,
    title: "Future",
    markdown: "tomorrow",
    time: new Date(NOW + 365 * DAY).toISOString(),
  });
  const plan = await planPush({ ...future, known: new Set() });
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
  const renamed = { ...inputs, title: "Capybaras", contentUpdatedAt: ago(29) };
  const result = push(storage, await planPush({ ...renamed, known: null }));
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
  // The pre-removal push, replayed, and the same revisions again stay out.
  assert.deepEqual(push(storage, await planPush({ ...shared, known: new Set() })), REFUSED);
  const sameRevision = { ...shared, aclRevision: 3, contentUpdatedAt: ago(1) };
  assert.deepEqual(push(storage, await planPush({ ...sameRevision, known: new Set() })), REFUSED);
  assert.deepEqual(ids(search(storage, "axolotl")), [id(2)]);
  // Shared again: the next ACL revision brings it back.
  const regranted = { ...shared, aclRevision: 4 };
  const back = push(storage, await planPush({ ...regranted, known: new Set() }), "shared");
  assert.equal(back.applied, true);
  assert.deepEqual(ids(search(storage, "ephemeral")), [id(1)]);
  // Activity outlives the removal; forgetPageActivity drops it.
  assert.deepEqual(recentPageActivity(storage), [[id(1), 0, NOW - DAY]]);
  forgetPageActivity(storage, id(1));
  assert.deepEqual(recentPageActivity(storage), []);
  integrity(storage);
});

test("a removal for a Page never pushed blocks a delayed first push", async (t) => {
  const storage = index(t);
  assert.deepEqual(removePage(storage, { pageId: id(1), aclRevision: 2, lifecycleRevision: 1 }), {
    applied: true,
  });
  const delayed = await page(t, { n: 1, title: "Late", markdown: "late heron", acl: 2 });
  assert.deepEqual(push(storage, await planPush({ ...delayed, known: new Set() })), REFUSED);
  assert.deepEqual(search(storage, "heron"), []);
  assert.deepEqual(indexStats(storage), { pages: 0, sections: 0, incomplete: 0 });
  // A lifecycle revision past the tombstone's applies.
  const restored = { ...delayed, lifecycleRevision: 2 };
  assert.equal(push(storage, await planPush({ ...restored, known: new Set() })).applied, true);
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
});

test("pagesToIndex returns absent, incomplete and old-version Pages", async (t) => {
  const storage = index(t);
  await indexPage(t, storage, { n: 1, title: "Done", markdown: "complete" });
  const partial = await page(t, { n: 2, title: "Partial", markdown: "incomplete" });
  push(storage, await planPush({ ...partial, known: null }), "shared");
  const all = [id(3), id(2), id(1)];
  assert.deepEqual(pagesToIndex(storage, all, SEARCH_BUILDER_VERSION), [id(3), id(2)]);
  assert.deepEqual(pagesToIndex(storage, all, SEARCH_BUILDER_VERSION + 1), all);
  assert.deepEqual(indexStats(storage), { pages: 2, sections: 1, incomplete: 1 });
});

test("every invalid_push bound", async (t) => {
  const storage = index(t);
  const inputs = await page(t, { n: 1, title: "Bounds", markdown: "# A\n\nfine" });
  const base = await planPush({ ...inputs, known: new Set() });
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
  // At the bounds, a push applies.
  const atBounds = {
    ...base,
    order: keys(32),
    rows: keys(32).map((key) => row(key, "x".repeat(SEARCH_ROW_MAX_BYTES))),
  };
  assert.equal(push(storage, atBounds).written, 33);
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
