// Home's listing from the account's own Catalog entries (catalog-home.ts):
// when they may answer, what they never claim, and how a share the Catalog
// missed gets in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { at, catalogFixture, id, member, owner, viewerAcl } from "./catalog-fixture.mjs";
import {
  comparisonDue,
  homeComparisonBounds,
  homeState,
  homeTransition,
  isHomeListing,
} from "./catalog-home.ts";
import { parseListArguments, reportPageIndex } from "./catalog-index.ts";

const COMPARED = "host/index/home-compared";
const HOME = { limit: 50 };
const testCtx = {};
const ids = ({ body }) => body.pages.map((page) => page.page_id);

function bounds(t, changed) {
  const saved = { ...homeComparisonBounds };
  t.after(() => Object.assign(homeComparisonBounds, saved));
  Object.assign(homeComparisonBounds, changed);
}

/** Counts D1 calls from now on. */
function countD1(t, db) {
  const count = { calls: 0 };
  for (const method of ["prepare", "batch"]) {
    const real = db[method].bind(db);
    t.mock.method(db, method, (...args) => (count.calls++, real(...args)));
  }
  return count;
}

const own = (f, n, extra = {}) =>
  f.catalog(owner).ctx.storage.put(`page/${id(n)}`, {
    page_id: id(n),
    title: `Owned ${n}`,
    created_at: at(n),
    updated_at: at(n),
    ...extra,
  });

/** A Page shared with `member` whose host reached D1, and with `entry` the
 * member's Catalog too. */
async function share(f, n, { entry = true, acl = viewerAcl } = {}) {
  const page = f.addPage(id(n), `Shared ${n}`, acl);
  await reportPageIndex(f.env, testCtx, {
    metadata: page.metadata,
    title: `Shared ${n}`,
    observedAt: at(n),
  });
  if (entry)
    await f.catalog(member).ctx.storage.put(`shared/${id(n)}`, {
      page_id: id(n),
      title: `Shared ${n}`,
      created_at: at(n),
      updated_at: at(n),
      shared: true,
    });
  return page;
}

/** List Home until a comparison has succeeded. */
async function proven(f, principal) {
  for (let listing = 0; listing < 20; listing++) {
    await f.list(principal, HOME);
    await f.settle();
    if (await f.catalog(principal).ctx.storage.get(COMPARED)) return;
  }
  throw new Error("no comparison succeeded");
}

test("every state and event has one outcome", () => {
  const unproven = { name: "unproven" };
  const before = { name: "proven", at: 1 };
  const cases = [
    [unproven, { type: "complete", at: 5 }, { name: "proven", at: 5 }],
    [unproven, { type: "too_many" }, unproven],
    [unproven, { type: "unavailable" }, unproven],
    [before, { type: "complete", at: 5 }, { name: "proven", at: 5 }],
    [before, { type: "too_many" }, unproven],
    [before, { type: "unavailable" }, before],
  ];
  for (const [state, event, expected] of cases)
    assert.deepEqual(homeTransition(state, event), expected, `${state.name}/${event.type}`);

  assert.deepEqual(homeState({ epoch: "1", at: 5 }, "1"), { name: "proven", at: 5 });
  for (const stored of [undefined, null, "x", { epoch: "2", at: 5 }, { epoch: "1", at: "5" }])
    assert.deepEqual(homeState(stored, "1"), unproven);

  const { everyMs } = homeComparisonBounds;
  assert.equal(comparisonDue(unproven, 0), true);
  assert.equal(comparisonDue(before, everyMs), false);
  assert.equal(comparisonDue(before, 1 + everyMs), true);
  // A stored time far ahead of this clock never stops comparisons.
  assert.equal(comparisonDue({ name: "proven", at: everyMs * 10 }, 0), true);
  // An attempt spaces the next one, whatever it found.
  assert.equal(comparisonDue(unproven, everyMs, 1), false);
  assert.equal(comparisonDue(unproven, 1 + everyMs, 1), true);
  assert.equal(comparisonDue(before, 1 + everyMs, 2), false);
});

test("only the plain first page is Home's listing", () => {
  const home = (args) => isHomeListing(parseListArguments(args));
  assert.equal(home({}), true);
  assert.equal(home({ limit: 50 }), true);
  for (const args of [
    { query: "a" },
    { cursor: "c" },
    { in_trash: true },
    { access: "owned" },
    { access: "shared" },
    { sort: "title" },
    { sort: "created" },
    { space_id: "none" },
    { tags: "a" },
  ])
    assert.equal(home(args), false, JSON.stringify(args));
});

test("once compared, Home lists from the Catalog without waiting on D1", async (t) => {
  const f = await catalogFixture(t);
  await own(f, 1);
  await own(f, 3);
  await proven(f, owner);

  const d1 = countD1(t, f.db);
  const listed = await f.list(owner, HOME);
  assert.equal(listed.source, "catalog");
  assert.deepEqual(ids(listed), [id(3), id(1)]);
  assert.equal(listed.body.next_cursor, null);
  assert.equal(d1.calls, 0);

  // A D1 outage changes nothing for Home.
  f.db.mode = "fail";
  await f.catalog(owner).ctx.storage.put(COMPARED, { epoch: "1", at: 0 });
  assert.deepEqual(ids(await f.list(owner, HOME)), [id(3), id(1)]);
  await f.settle();
  assert.deepEqual(ids(await f.list(owner, HOME)), [id(3), id(1)]);
});

test("the answer never waits for the comparison it starts", async (t) => {
  bounds(t, { everyMs: 0 });
  const f = await catalogFixture(t);
  await own(f, 1);
  await proven(f, owner);
  // D1 never answers, and its deadlines are seconds away.
  f.db.mode = "hang";
  let timer;
  const listed = await Promise.race([
    f.list(owner, HOME),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("the listing waited on D1")), 1000);
    }),
  ]).finally(() => clearTimeout(timer));
  assert.equal(listed.source, "catalog");
  assert.deepEqual(ids(listed), [id(1)]);
  f.db.mode = "ok";
});

test("a D1 outage costs one comparison a minute, not one per listing", async (t) => {
  const f = await catalogFixture(t);
  await own(f, 1);
  await proven(f, owner);
  bounds(t, { everyMs: 0 });
  await f.catalog(owner).ctx.storage.put(COMPARED, { epoch: "1", at: 0 });
  f.db.mode = "fail";
  await f.list(owner, HOME);
  await f.settle();
  bounds(t, { everyMs: 60_000 });
  const d1 = countD1(t, f.db);
  for (let listing = 0; listing < 3; listing++) {
    assert.deepEqual(ids(await f.list(owner, HOME)), [id(1)]);
    await f.settle();
  }
  assert.equal(d1.calls, 0);
});

test("a share that reached D1 but not the Catalog lists from the next Home on", async (t) => {
  bounds(t, { everyMs: 0 });
  const f = await catalogFixture(t);
  await share(f, 1);
  await proven(f, member);
  await share(f, 2, { entry: false });

  assert.deepEqual(ids(await f.list(member, HOME)), [id(1)]);
  await f.settle();
  const next = await f.list(member, HOME);
  assert.equal(next.source, "catalog");
  assert.deepEqual(ids(next), [id(2), id(1)]);
  const entry = await f.catalog(member).ctx.storage.get(`shared/${id(2)}`);
  assert.equal(entry.title, "Shared 2");
  assert.equal(entry.shared, true);
});

test("a Catalog with nothing to show asks D1 and never answers empty itself", async (t) => {
  const f = await catalogFixture(t);
  await proven(f, member);
  // The first share this account ever gets misses its Catalog.
  await share(f, 1, { entry: false });
  const listed = await f.list(member, HOME);
  assert.equal(listed.source, "index");
  assert.deepEqual(ids(listed), [id(1)]);

  // Nor when every entry it has turns out to be gone.
  const g = await catalogFixture(t);
  const first = await share(g, 1);
  await proven(g, member);
  await share(g, 2, { entry: false });
  first.metadata = { ...first.metadata, acl: { revision: 2, members: {} } };
  assert.deepEqual(ids(await g.list(member, HOME)), [id(2)]);
});

test("a revoked Page is never listed or adopted", async (t) => {
  bounds(t, { everyMs: 0 });
  const f = await catalogFixture(t);
  await share(f, 1);
  const kept = await share(f, 2);
  await proven(f, member);
  kept.metadata = { ...kept.metadata, acl: { revision: 2, members: {} } };
  assert.deepEqual(ids(await f.list(member, HOME)), [id(1)]);

  // D1 still names this one; its host refuses it.
  const stale = await share(f, 3, { entry: false });
  stale.metadata = { ...stale.metadata, acl: { revision: 2, members: {} } };
  await f.list(member, HOME);
  await f.settle();
  assert.equal(await f.catalog(member).ctx.storage.get(`shared/${id(3)}`), undefined);
  assert.deepEqual(
    f.db.rows(
      "SELECT page_id FROM pages_catalog_access WHERE page_id = ? AND principal = ?",
      id(3),
      member,
    ),
    [],
    "the refused row is gone from D1 too",
  );
  assert.deepEqual(ids(await f.list(member, HOME)), [id(1)]);
});

test("a refusal that a restore has overtaken leaves the restored row", async (t) => {
  bounds(t, { everyMs: 0 });
  const f = await catalogFixture(t);
  await share(f, 1);
  await proven(f, member);
  const page = await share(f, 2, { entry: false });
  const row = () =>
    f.db.rows(
      "SELECT updated_at FROM pages_catalog_access WHERE page_id = ? AND principal = ?",
      id(2),
      member,
    );
  // The host refuses, then restores the Page at the same ACL revision and
  // reports it before the comparison drops the row it read.
  const active = page.metadata;
  const real = page.fetch;
  let refusals = 0;
  page.fetch = async (request) => {
    page.metadata = { ...active, acl: { ...active.acl, members: {} } };
    const refused = await real(request);
    page.metadata = active;
    refusals++;
    await reportPageIndex(f.env, testCtx, {
      metadata: active,
      title: "Shared 2",
      observedAt: at(9),
    });
    return refused;
  };
  await f.list(member, HOME);
  await f.settle();
  assert.equal(refusals, 1);
  assert.deepEqual(
    row().map((found) => found.updated_at),
    [at(9)],
  );
  page.fetch = real;
  await f.list(member, HOME);
  await f.settle();
  assert.deepEqual(ids(await f.list(member, HOME)), [2, 1].map(id));
});

test("a list longer than one page comes from D1, with a cursor that continues there", async (t) => {
  const f = await catalogFixture(t);
  for (let n = 1; n <= 5; n++) await own(f, n);
  await proven(f, owner);
  assert.equal((await f.list(owner, { limit: 5 })).source, "catalog");
  const walked = await f.walk(owner, { limit: 4 });
  assert.deepEqual(walked.sources, ["index", "index"]);
  assert.deepEqual(walked.seen, [5, 4, 3, 2, 1].map(id));
});

test("more shared Pages than one comparison reads leave Home on D1", async (t) => {
  bounds(t, { sharedRows: 2 });
  const f = await catalogFixture(t);
  for (let n = 1; n <= 3; n++) await share(f, n);
  await f.untilReady(member);
  for (let listing = 0; listing < 3; listing++) {
    assert.equal((await f.list(member, HOME)).source, "index");
    await f.settle();
  }
  assert.equal(await f.catalog(member).ctx.storage.get(COMPARED), undefined);
});

test("a Page host that doesn't answer leaves the last comparison standing", async (t) => {
  bounds(t, { everyMs: 0 });
  const f = await catalogFixture(t);
  await share(f, 1);
  await proven(f, member);
  const storage = f.catalog(member).ctx.storage;
  const before = await storage.get(COMPARED);
  const silent = await share(f, 2, { entry: false });
  const answer = silent.fetch;
  silent.fetch = async () => new Response(null, { status: 503 });
  await f.list(member, HOME);
  await f.settle();
  assert.deepEqual(await storage.get(COMPARED), before);
  silent.fetch = answer;
  await f.list(member, HOME);
  await f.settle();
  assert.ok(await storage.get(`shared/${id(2)}`));
});

test("a new index label is compared again before the Catalog answers", async (t) => {
  const f = await catalogFixture(t);
  await share(f, 1);
  await proven(f, member);
  assert.equal((await f.list(member, HOME)).source, "catalog");
  await share(f, 2, { entry: false });
  f.env.PAGES_CATALOG_INDEX = "2";
  await f.untilReady(member);
  assert.deepEqual(ids(await f.list(member, HOME)), [id(2), id(1)]);
});

test("rows come back in the order of the times they show", async (t) => {
  const f = await catalogFixture(t);
  const first = await share(f, 1);
  await share(f, 2);
  await proven(f, member);
  // An edit the member's own entry never heard about.
  first.contentActivity = { value: at(900), pump() {} };
  const listed = await f.list(member, HOME);
  assert.equal(listed.source, "catalog");
  assert.equal(listed.body.pages[0].content_updated_at, at(900));
  assert.deepEqual(ids(listed), [id(1), id(2)]);
});
