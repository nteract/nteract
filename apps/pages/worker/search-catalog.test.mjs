import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./index.ts";
import { CATALOG_LANE_HEADER, SEARCH_LANE } from "./catalog-lanes.ts";
import { at, catalogFixture, id, member, owner, viewerAcl } from "./catalog-fixture.mjs";
import { MEMBER_FORMATS } from "../model/document-types.ts";
import { SEARCH_BUILDER_VERSION } from "../model/search-sections.ts";
import { SEARCH_MAX_LIMIT } from "./search-text.ts";
import { parseSearchArguments, searchAccount } from "./search-catalog.ts";
import { SEARCH_CANDIDATE_WINDOW_MAX } from "./user-search-index.ts";

const PROJECT = "prj_00000000-0000-4000-8000-000000000001";
const OTHER_PROJECT = "prj_00000000-0000-4000-8000-000000000002";

/** A Catalog with SQLite storage and search on, the default, or off with
 * `gate: false`. */
async function searchWorld(t, { gate = true } = {}) {
  const f = await catalogFixture(t, { sql: true });
  if (!gate) f.env.PAGES_SEARCH_INDEX = "false";
  const tokens = { [owner]: f.auth.apiKey(), [member]: f.auth.apiKey({ userId: "member" }) };
  /** A host-to-host request to `principal`'s Catalog. */
  const host = async (principal, path, body, headers = {}) => {
    const response = await f.catalog(principal).fetch(
      new Request(`https://pages.internal${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  const push = (principal, source, plan) =>
    host(principal, "/internal/search-push", { source, push: plan });
  /** search_pages in the search lane, as the gateway forwards it. */
  const search = async (principal, args = {}) => {
    const response = await f.catalog(principal).fetch(
      new Request("https://pages.invalid/internal/catalog", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens[principal]}`,
          [CATALOG_LANE_HEADER]: SEARCH_LANE,
        },
        body: JSON.stringify({ operation: "search_pages", arguments: args }),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  /** A Page host whose record names `formats` (this build's by default),
   * owned by the fixture's owner and readable under `acl`. */
  const served = (pageId, title, acl, formats = MEMBER_FORMATS) => {
    const page = f.addPage(pageId, title, acl);
    page.metadata.documentFormats = { ...formats };
    return page;
  };
  /** An owned Page: its Catalog entry and its host. */
  const own = async (n, title, fields = {}) => {
    served(id(n), title);
    await f.catalog(owner).ctx.storage.put(`page/${id(n)}`, {
      page_id: id(n),
      title,
      created_at: at(0),
      updated_at: at(n),
      ...fields,
    });
  };
  return { ...f, tokens, host, push, search, own, served };
}

/** A complete push of one section for Page `n`. */
const plan = (n, { title = `Page ${n}`, text, revision = 1, time = at(n) } = {}) => ({
  page_id: id(n),
  title,
  content_updated_at: time,
  acl_revision: 1,
  lifecycle_revision: 1,
  revision,
  snapshot: `snapshot-${revision}`,
  builder_version: SEARCH_BUILDER_VERSION,
  truncated: false,
  order: ["k1"],
  rows: [
    {
      key: "k1",
      anchor: "intro",
      node_id: "node-1",
      heading: "Intro",
      heading_path: ["Intro"],
      text,
    },
  ],
});

const ids = (answer) => answer.body.results.map((result) => result.page_id);

test("with the gate off the search routes are unknown and no SQL runs", async (t) => {
  const w = await searchWorld(t, { gate: false });
  w.env.PAGES_MCP_EVENTS = "false";
  await w.own(1, "Plan");
  assert.equal((await w.push(owner, "owned", plan(1, { text: "egret" }))).status, 404);
  const removed = await w.host(owner, "/internal/search-remove", {
    page_id: id(1),
    acl_revision: 1,
    lifecycle_revision: 1,
  });
  assert.equal(removed.status, 404);
  const searched = await w.search(owner, { query: "egret" });
  assert.equal(searched.status, 404);
  assert.equal(searched.body.code, "search_unavailable");
  await w.catalog(owner).alarm();
  const storage = w.catalog(owner).ctx.storage;
  assert.equal(storage.executed, 0);
  assert.equal(storage.alarmAt, null);
});

test("search routes are host only", async (t) => {
  const w = await searchWorld(t);
  const refused = await w.host(
    owner,
    "/internal/search-push",
    { source: "owned", push: plan(1, { text: "egret" }) },
    { authorization: `Bearer ${w.tokens[owner]}` },
  );
  assert.equal(refused.status, 403);
  const cookie = await w.host(
    owner,
    "/internal/search-remove",
    { page_id: id(1), acl_revision: 1, lifecycle_revision: 1 },
    { cookie: "session=x" },
  );
  assert.equal(cookie.status, 403);
});

test("a pushed owned Page is found with marked snippets, and never once its entry leaves", async (t) => {
  const w = await searchWorld(t);
  await w.own(1, "Plan");
  await w.own(2, "Notes");
  const first = await w.push(owner, "owned", plan(1, { text: "the lazy egret sleeps" }));
  assert.deepEqual(first, { status: 200, body: { applied: true, missing: [] } });
  await w.push(owner, "owned", plan(2, { text: "an egret flies" }));

  const found = await w.search(owner, { query: "egret", sort: "recent" });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(ids(found), [id(2), id(1)]);
  assert.equal(found.body.partial, false);
  assert.equal(found.body.limit, 20);
  assert.equal(found.body.sort, "recent");
  assert.equal(found.body.principal, owner);
  const [, plan1] = found.body.results;
  // The title is the Catalog entry's, not the pushed one.
  assert.equal(plan1.title, "Plan");
  assert.equal(plan1.source, "owned");
  assert.equal(plan1.content_updated_at, at(1));
  assert.deepEqual(plan1.sections, [
    {
      anchor: "intro",
      node_id: "node-1",
      heading: "Intro",
      heading_path: ["Intro"],
      snippet: { text: "the lazy egret sleeps", marks: [[9, 14]] },
    },
  ]);
  for (const key of ["score", "text_rank", "recency_ms", "title_match", "ordinal"])
    assert.equal(JSON.stringify(found.body).includes(`"${key}"`), false, key);

  // Trashed, gone, or pending: the index still holds the rows, but the
  // Catalog's entry decides.
  const storage = w.catalog(owner).ctx.storage;
  const entry = await storage.get(`page/${id(1)}`);
  await storage.delete(`page/${id(1)}`);
  await storage.put(`trash/${id(1)}`, entry);
  await storage.delete(`page/${id(2)}`);
  assert.deepEqual(ids(await w.search(owner, { query: "egret" })), []);
  await storage.put(`page/${id(2)}`, { page_id: id(2), title: "Notes", pending: true });
  assert.deepEqual(ids(await w.search(owner, { query: "egret" })), []);
});

test("an empty or absent query lists by newest content", async (t) => {
  const w = await searchWorld(t);
  for (const n of [1, 2, 3]) {
    await w.own(n, `Page ${n}`);
    await w.push(owner, "owned", plan(n, { text: `text ${n}` }));
  }
  const listed = await w.search(owner);
  assert.equal(listed.status, 200);
  assert.deepEqual(ids(listed), [id(3), id(2), id(1)]);
  assert.deepEqual(listed.body.results[0].sections, []);
  assert.deepEqual(ids(await w.search(owner, { query: "  ", limit: 2 })), [id(3), id(2)]);
});

test("a stale push is not applied; a malformed one is refused with its code", async (t) => {
  const w = await searchWorld(t);
  await w.own(1, "Plan");
  await w.push(owner, "owned", plan(1, { text: "newer heron", revision: 2 }));
  const stale = await w.push(owner, "owned", plan(1, { text: "older egret", revision: 1 }));
  assert.deepEqual(stale, { status: 200, body: { applied: false, missing: [] } });
  assert.deepEqual(ids(await w.search(owner, { query: "egret" })), []);
  assert.deepEqual(ids(await w.search(owner, { query: "heron" })), [id(1)]);

  const badSource = await w.push(owner, "project", plan(1, { text: "x", revision: 3 }));
  assert.equal(badSource.status, 400);
  assert.equal(badSource.body.code, "invalid_push");
  const noPush = await w.host(owner, "/internal/search-push", { source: "owned" });
  assert.equal(noPush.status, 400);
  assert.equal(noPush.body.code, "invalid_push");
  const badRows = await w.push(owner, "owned", { ...plan(1, { text: "x", revision: 3 }), rows: 7 });
  assert.equal(badRows.status, 400);
  assert.equal(badRows.body.code, "invalid_push");
  const badRemoval = await w.host(owner, "/internal/search-remove", { acl_revision: 1 });
  assert.equal(badRemoval.status, 400);
  assert.equal(badRemoval.body.code, "invalid_push");
});

test("a removal hides the Page; an older removal is not applied", async (t) => {
  const w = await searchWorld(t);
  await w.own(1, "Plan");
  await w.push(owner, "owned", plan(1, { text: "egret" }));
  const removed = await w.host(owner, "/internal/search-remove", {
    page_id: id(1),
    acl_revision: 2,
    lifecycle_revision: 1,
  });
  assert.deepEqual(removed, { status: 200, body: { applied: true } });
  assert.deepEqual(ids(await w.search(owner, { query: "egret" })), []);
  const older = await w.host(owner, "/internal/search-remove", {
    page_id: id(1),
    acl_revision: 1,
    lifecycle_revision: 1,
  });
  assert.deepEqual(older, { status: 200, body: { applied: false } });
});

test("a shared hit shows only after its host's check: dropped when denied, partial when unavailable", async (t) => {
  const w = await searchWorld(t);
  w.served(id(200), "Shared plan", viewerAcl);
  w.served(id(201), "Revoked", {
    revision: 2,
    members: { [member]: { role: "none", generation: 2 } },
  });
  const flaky = w.served(id(202), "Flaky", viewerAcl);
  for (const n of [200, 201, 202])
    await w.push(member, "shared", plan(n, { title: "Pushed title", text: "shared egret" }));

  flaky.fetch = async () => Response.json({ error: "busy" }, { status: 503 });
  const first = await w.search(member, { query: "egret" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(ids(first), [id(200)]);
  assert.equal(first.body.results[0].title, "Shared plan");
  assert.equal(first.body.results[0].source, "shared");
  // Its content time is the check's too, and this host has none: the pushed
  // row's time is never shown for a shared Page.
  assert.equal(first.body.results[0].content_updated_at, null);
  assert.equal(first.body.partial, true);

  flaky.fetch = flaky.run.bind(flaky);
  const second = await w.search(member, { query: "egret" });
  assert.deepEqual(ids(second).sort(), [id(200), id(202)]);
  assert.equal(second.body.partial, false);
});

test("a search of one's own Pages wakes no Page host", async (t) => {
  const w = await searchWorld(t);
  for (const n of [1, 2, 3]) {
    await w.own(n, `Plan ${n}`);
    await w.push(owner, "owned", plan(n, { text: "owned egret" }));
  }
  const hosts = w.env.PAGES.getByName;
  const woken = [];
  w.env.PAGES.getByName = (pageId) => {
    woken.push(pageId);
    return hosts(pageId);
  };
  const found = await w.search(owner, { query: "egret" });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(ids(found).sort(), [id(1), id(2), id(3)]);
  assert.deepEqual(woken, []);
});

test("a shared hit shows no text for a Page whose record names a format this build does not open", async (t) => {
  const w = await searchWorld(t);
  const unopened = { "pages.page": 99, "pages.comments": 1 };
  // Owned: the Catalog's entry decides, without the host. The owner still
  // sees the snippet; opening the Page shows the refusal.
  await w.own(1, "Owned plan");
  w.pages.get(id(1)).metadata.documentFormats = unopened;
  await w.own(2, "Readable plan");
  await w.push(owner, "owned", plan(1, { text: "owned egret" }));
  await w.push(owner, "owned", plan(2, { text: "owned egret" }));
  // Shared: the member may open the record, but not its documents.
  w.served(id(200), "Shared plan", viewerAcl, unopened);
  await w.push(member, "shared", plan(200, { text: "shared egret" }));

  const read = await w.pages.get(id(200)).fetch(
    new Request("https://pages.invalid/internal/tool", {
      method: "POST",
      headers: { authorization: `Bearer ${w.tokens[member]}` },
      body: JSON.stringify({ operation: "read_page", arguments: { page_id: id(200) } }),
    }),
  );
  assert.equal(read.status >= 400, true, "read_page refuses the Page's body");
  await read.body?.cancel();

  const owned = await w.search(owner, { query: "egret" });
  assert.equal(owned.status, 200, JSON.stringify(owned.body));
  assert.deepEqual(ids(owned).sort(), [id(1), id(2)]);
  assert.equal(owned.body.partial, false);
  const shared = await w.search(member, { query: "egret" });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.deepEqual(ids(shared), []);
  assert.equal(shared.body.partial, false);
});

test("the shared-Page check marks unopened documents while search or the comment inbox is on", async (t) => {
  const unopened = { "pages.page": 99, "pages.comments": 1 };
  for (const [gate, inbox, marked] of [
    [false, "false", false],
    [true, "false", true],
    // The comment inbox returns a shared Page's stored text too.
    [false, "true", true],
  ]) {
    const w = await searchWorld(t, { gate });
    w.env.PAGES_COMMENT_INBOX = inbox;
    const page = w.served(id(200), "Shared plan", viewerAcl, unopened);
    const response = await page.fetch(
      new Request("https://pages.invalid/internal/catalog", {
        headers: { authorization: `Bearer ${w.tokens[member]}` },
      }),
    );
    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.equal(answer.documents_unopened, marked ? true : undefined, `${gate} ${inbox}`);
  }
});

test("a search compares entries with the index only until the backfill is complete", async (t) => {
  const w = await searchWorld(t);
  await w.own(1, "Plan");
  await w.push(owner, "owned", plan(1, { text: "egret" }));
  const catalog = w.catalog(owner);
  const storage = catalog.ctx.storage;
  let sharedLists = 0;
  const list = storage.list.bind(storage);
  storage.list = (options) => {
    if (options?.prefix === "shared/") sharedLists++;
    return list(options);
  };

  const first = await w.search(owner, { query: "egret" });
  assert.equal(first.body.indexing, null);
  assert.equal(catalog.searchBackfill.state.name, "complete");
  assert.equal(sharedLists, 1);

  const second = await w.search(owner, { query: "egret" });
  assert.deepEqual(ids(second), [id(1)]);
  assert.equal(second.body.indexing, null);
  assert.equal(sharedLists, 1);
});

test("a complete backfill compares again once an entry changes", async (t) => {
  const w = await searchWorld(t);
  await w.own(1, "Plan");
  await w.push(owner, "owned", plan(1, { text: "egret" }));
  const catalog = w.catalog(owner);
  const storage = catalog.ctx.storage;
  assert.equal((await w.search(owner, { query: "egret" })).body.indexing, null);
  assert.equal(catalog.searchBackfill.state.name, "complete");
  assert.equal(storage.alarmAt, null);
  // A Page created since, whose first push never arrived.
  await catalog.storage.put(`page/${id(2)}`, { page_id: id(2), title: "New", created_at: at(0) });
  assert.equal(catalog.searchBackfill.state.name, "unknown");
  const before = Date.now();
  const next = await w.search(owner, { query: "egret" });
  assert.deepEqual(next.body.indexing, { pending: 1 });
  assert.ok(storage.alarmAt >= before, "armed for the new Page");
  // A write elsewhere changes nothing.
  const g = await searchWorld(t);
  await g.own(1, "Plan");
  await g.push(owner, "owned", plan(1, { text: "egret" }));
  await g.search(owner, { query: "egret" });
  await g.catalog(owner).storage.put("space/x", { space_id: "x" });
  assert.equal(g.catalog(owner).searchBackfill.state.name, "complete");
});

test("with the gate off a write never creates the backfill", async (t) => {
  const w = await searchWorld(t, { gate: false });
  const catalog = w.catalog(owner);
  await catalog.storage.put(`page/${id(1)}`, { page_id: id(1), title: "Plan" });
  assert.equal(catalog.backfill, undefined);
  assert.equal(catalog.ctx.storage.executed, 0);
});

test("project_id keeps an owned Project's Pages and refuses any other Project", async (t) => {
  const w = await searchWorld(t);
  const storage = w.catalog(owner).ctx.storage;
  await storage.put(`space/${PROJECT}`, { space_id: PROJECT, title: "Launch" });
  await w.own(1, "In the Project", { parent_id: null, space_id: PROJECT });
  await w.own(2, "Nested", { parent_id: id(1) });
  await w.own(3, "Your items", { parent_id: null });
  for (const n of [1, 2, 3]) await w.push(owner, "owned", plan(n, { text: "launch egret" }));

  const scoped = await w.search(owner, { query: "egret", space_id: PROJECT });
  assert.equal(scoped.status, 200, JSON.stringify(scoped.body));
  assert.deepEqual(ids(scoped).sort(), [id(1), id(2)]);
  assert.equal((await w.search(owner, { query: "egret" })).body.results.length, 3);

  for (const spaceId of [OTHER_PROJECT]) {
    const refused = await w.search(owner, { query: "egret", space_id: spaceId });
    assert.equal(refused.status, 404);
    assert.equal(refused.body.code, "search_scope_unavailable");
  }
  await storage.put(`space/${OTHER_PROJECT}`, { space_id: OTHER_PROJECT, pending: true });
  const pending = await w.search(owner, { query: "egret", space_id: OTHER_PROJECT });
  assert.equal(pending.body.code, "search_scope_unavailable");
  // A Project this account only reads is not its to search here.
  const memberAnswer = await w.search(member, { query: "egret", space_id: PROJECT });
  assert.equal(memberAnswer.status, 404);
  assert.equal(memberAnswer.body.code, "search_scope_unavailable");
});

test("the gateway maps project_id and sends search_pages to the caller's search lane", async (t) => {
  const w = await searchWorld(t);
  const storage = w.catalog(owner).ctx.storage;
  await storage.put(`space/${PROJECT}`, { space_id: PROJECT, title: "Launch" });
  await w.own(1, "In the Project", { parent_id: null, space_id: PROJECT });
  await w.own(2, "Your items", { parent_id: null });
  for (const n of [1, 2]) await w.push(owner, "owned", plan(n, { text: "launch egret" }));
  const call = async (args) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: {
          authorization: `Bearer ${w.tokens[owner]}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation: "search_pages", arguments: args }),
      }),
      w.env,
    );
    return { status: response.status, body: await response.json() };
  };
  const scoped = await call({ query: "egret", project_id: PROJECT });
  assert.equal(scoped.status, 200, JSON.stringify(scoped.body));
  assert.deepEqual(ids(scoped), [id(1)]);
  const refused = await call({ query: "egret", project: PROJECT });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, "invalid_arguments");
  const badLimit = await call({ query: "egret", limit: SEARCH_MAX_LIMIT + 1 });
  assert.equal(badLimit.status, 400);
  const longQuery = await call({ query: "x".repeat(500) });
  assert.equal(longQuery.status, 400);
  assert.equal(longQuery.body.code, "invalid_search");
});

test("an over-fetched hit replaces one the confirmation drops", async (t) => {
  const w = await searchWorld(t);
  await w.own(1, "Egret");
  await w.own(2, "Other");
  await w.push(owner, "owned", plan(1, { title: "Egret", text: "egret egret" }));
  await w.push(owner, "owned", plan(2, { title: "Other", text: "one egret" }));
  assert.deepEqual(ids(await w.search(owner, { query: "egret", limit: 1 })), [id(1)]);
  await w.catalog(owner).ctx.storage.delete(`page/${id(1)}`);
  assert.deepEqual(ids(await w.search(owner, { query: "egret", limit: 1 })), [id(2)]);
});

test("a search keeps asking for candidates while confirmations drop the better ones", async (t) => {
  const w = await searchWorld(t);
  // Page 1 is a Project's content document: its owner's index holds it, the
  // location scan lists no Page. Page 2's entry is gone. Page 3 matches less.
  await w.own(1, "Launch", { project_content: PROJECT });
  await w.own(3, "Lower");
  await w.push(owner, "owned", plan(1, { title: "Egret", text: "egret egret egret" }));
  await w.push(owner, "owned", plan(2, { title: "Egret", text: "egret egret" }));
  await w.push(owner, "owned", plan(3, { title: "Other", text: "one egret" }));
  const found = await w.search(owner, { query: "egret", limit: 1 });
  assert.deepEqual(ids(found), [id(3)]);
  assert.equal(found.body.partial, false);
});

/** A fake index holding `count` candidates, newest first. */
const fakeIndex = (count) => {
  const hits = Array.from({ length: count }, (_, index) => id(index + 1));
  return {
    sql: {
      exec: (_query, ...bindings) => ({
        toArray: () =>
          hits.slice(0, bindings.at(-1)).map((pageId, index) => ({
            page_id: pageId,
            title: "t",
            source: "owned",
            content_updated_at: null,
            content_ms: 1_000_000 - index,
            text_rank: null,
            title_match: 0,
          })),
      }),
    },
  };
};
const allAtOnce = async (items, _limit, fn) => Promise.all(items.map((item) => fn(item)));

test("searchAccount widens its window up to the cap, checking each candidate once", async () => {
  const asked = [];
  const answer = await searchAccount({
    storage: fakeIndex(SEARCH_CANDIDATE_WINDOW_MAX + 50),
    query: "",
    limit: 1,
    sort: "recent",
    confirm: async (hit) => {
      asked.push(hit.page_id);
      return { status: "denied" };
    },
    map: allAtOnce,
    concurrency: 4,
  });
  assert.deepEqual(answer.results, []);
  assert.equal(asked.length, SEARCH_CANDIDATE_WINDOW_MAX, "the cap stops the loop");
  assert.equal(new Set(asked).size, asked.length, "no candidate is checked twice");
  // The index held more than the cap let it check: the answer says so.
  assert.equal(answer.partial, true);
});

test("searchAccount is not partial when the index runs out below the cap", async () => {
  const answer = await searchAccount({
    storage: fakeIndex(SEARCH_CANDIDATE_WINDOW_MAX - 1),
    query: "",
    limit: 1,
    sort: "recent",
    confirm: async () => ({ status: "denied" }),
    map: allAtOnce,
    concurrency: 4,
  });
  assert.deepEqual(answer.results, []);
  assert.equal(answer.partial, false);
});

test("searchAccount stops when the index runs out, and still reports an unanswered host", async () => {
  const asked = [];
  const answer = await searchAccount({
    storage: fakeIndex(5),
    query: "",
    limit: 2,
    sort: "recent",
    confirm: async (hit) => {
      asked.push(hit.page_id);
      if (hit.page_id === id(1)) return { status: "unavailable" };
      return hit.page_id === id(5) ? { status: "ok", title: "found" } : { status: "denied" };
    },
    map: allAtOnce,
    concurrency: 4,
  });
  assert.deepEqual(
    answer.results.map((result) => result.page_id),
    [id(5)],
  );
  assert.equal(answer.partial, true);
  assert.equal(asked.length, 5);
});

test("searchAccount confirms in rank order and stops at the limit", async () => {
  const asked = [];
  const hits = Array.from({ length: 6 }, (_, index) => id(index + 1));
  const storage = {
    sql: {
      exec: () => ({
        toArray: () =>
          hits.map((pageId, index) => ({
            page_id: pageId,
            title: "t",
            source: "owned",
            content_updated_at: null,
            content_ms: 100 - index,
            text_rank: null,
            title_match: 0,
          })),
      }),
    },
  };
  const answer = await searchAccount({
    storage,
    query: "",
    limit: 3,
    sort: "recent",
    confirm: async (hit) => {
      asked.push(hit.page_id);
      return hit.page_id === id(2) ? { status: "denied" } : { status: "ok", title: hit.page_id };
    },
    map: async (items, _limit, fn) => Promise.all(items.map((item) => fn(item))),
    concurrency: 4,
  });
  assert.deepEqual(
    answer.results.map((result) => result.page_id),
    [id(1), id(3), id(4)],
  );
  assert.equal(asked.length, 6, "the index was asked for twice the limit");
  assert.equal(answer.partial, false);

  // An unavailable candidate ranked below `limit` confirmed higher-ranked hits
  // must not mark the top-limit answer partial.
  const belowLimit = await searchAccount({
    storage,
    query: "",
    limit: 2,
    sort: "recent",
    confirm: async (hit) => {
      if (hit.page_id === id(4)) return { status: "unavailable" };
      return { status: "ok", title: `Page ${hit.page_id}`, contentUpdatedAt: at(1) };
    },
    map: async (items, _limit, fn) => Promise.all(items.map((item) => fn(item))),
    concurrency: 4,
  });
  assert.deepEqual(
    belowLimit.results.map((result) => result.page_id),
    [id(1), id(2)],
  );
  assert.equal(belowLimit.partial, false);
});

test("parseSearchArguments defaults and refusals", () => {
  assert.deepEqual(parseSearchArguments({}), {
    query: "",
    limit: 20,
    sort: "relevance",
    spaceId: null,
    source: undefined,
  });
  assert.deepEqual(parseSearchArguments({ query: null, limit: null, sort: null, access: null }), {
    query: "",
    limit: 20,
    sort: "relevance",
    spaceId: null,
    source: undefined,
  });
  assert.equal(parseSearchArguments({ access: "shared" }).source, "shared");
  assert.equal(parseSearchArguments({ access: "owned", space_id: PROJECT }).source, "owned");
  for (const args of [
    { query: 7 },
    { limit: 0 },
    { limit: 1.5 },
    { sort: "title" },
    { access: "project" },
    { access: 1 },
    { access: "shared", space_id: PROJECT },
  ])
    assert.throws(() => parseSearchArguments(args), { code: "invalid_arguments" });
});

test("access keeps owned or shared hits before the limit", async (t) => {
  const w = await searchWorld(t);
  await w.own(1, "Owned plan");
  await w.own(2, "Owned notes");
  await w.push(owner, "owned", plan(1, { text: "egret egret egret" }));
  await w.push(owner, "owned", plan(2, { text: "egret egret" }));
  // The owner's index also holds a Page the member shared with them.
  const friend = w.served(id(300), "From a friend", {
    revision: 1,
    members: { [owner]: { role: "viewer", generation: 1 } },
  });
  friend.metadata.owner = member;
  await w.push(owner, "shared", plan(300, { text: "one egret", time: at(0) }));
  assert.deepEqual(ids(await w.search(owner, { query: "egret", limit: 1 })), [id(1)]);
  const shared = await w.search(owner, { query: "egret", limit: 1, access: "shared" });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.deepEqual(ids(shared), [id(300)]);
  const owned = await w.search(owner, { query: "egret", access: "owned" });
  assert.deepEqual(ids(owned).sort(), [id(1), id(2)]);
  const refused = await w.search(owner, { query: "egret", access: "shared", space_id: PROJECT });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, "invalid_arguments");
});
