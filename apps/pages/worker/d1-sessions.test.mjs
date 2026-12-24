// Which D1 copy answers each read, against a primary and a replica that holds
// still until a test calls `replicate()`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReplicatedD1, replicatedD1, sqliteD1 } from "../test/sqlite-d1.mjs";
import { at, catalogFixture, id, owner } from "./catalog-fixture.mjs";
import {
  forgetIndexBookmark,
  indexReader,
  indexSource,
  keepIndexBookmark,
  markPagesForIndex,
  markSpaceIndexDirty,
  reportContentActivity,
  migrateCatalogIndex,
  positionOf,
  reconcileSpaceIndex,
  spaceIndexSource,
} from "./catalog-index.ts";
import { migrateSchema } from "./d1-schema.ts";
import { bookmarkOf, openSession, readReplica, timeQuery } from "./d1-sessions.ts";
import { migrateQuotaRules, pageQuotaBounds, resolvePageQuota } from "./page-quota.ts";
import { migratePageTags } from "./page-tags-store.ts";
import { invitedProjects } from "./project-invitations.ts";
import { Storage } from "./projects-fixture.mjs";
import { NO_TIMING, createTiming } from "./server-timing.ts";
import { homeComparisonBounds } from "./catalog-home.ts";

// These listings test D1. catalog-home.test.mjs tests Home's own answer.
homeComparisonBounds.enabled = false;

const BOOKMARK = "host/index/bookmark";
/** What `work` was served by, and its result. */
async function served(db, work) {
  db.served.length = 0;
  const result = await work();
  return { result, by: [...db.served] };
}

test("a binding without sessions answers every read itself", async (t) => {
  const db = sqliteD1(t).open();
  assert.equal(openSession(db, "first-primary"), db);
  assert.equal(bookmarkOf(db), null);
  let calls = 0;
  await assert.rejects(
    readReplica(db, async (from) => {
      assert.equal(from, db);
      calls++;
      throw new Error("no");
    }),
    /no/,
  );
  assert.equal(calls, 1, "there is no other copy to ask");
  const storage = new Storage();
  await keepIndexBookmark(storage, db, "1");
  assert.equal(await storage.get(BOOKMARK), undefined);
});

test("a replica that fails sends the read to the primary, and a real failure still throws", async (t) => {
  const db = replicatedD1(t);
  db.primary.sqlite.exec("CREATE TABLE notes (id INTEGER)");
  db.version++;
  db.replicate();
  const count = (from) => from.prepare("SELECT count(*) AS n FROM notes").first();
  assert.deepEqual((await served(db, () => readReplica(db, count))).by, ["replica"]);
  db.replicaMode = "fail";
  const failed = await served(db, () => readReplica(db, count));
  assert.deepEqual(failed.by, ["replica", "primary"]);
  assert.equal(failed.result.n, 0);
  db.primary.mode = "fail";
  await assert.rejects(readReplica(db, count), /injected D1 outage/);
});

const MIGRATIONS = [
  { version: 1, name: "notes", statements: ["CREATE TABLE notes (id INTEGER PRIMARY KEY)"] },
  { version: 2, name: "body", statements: ["ALTER TABLE notes ADD COLUMN body TEXT"] },
];

test("a replica may say a schema is current, and only the primary may say it isn't", async (t) => {
  const db = replicatedD1(t);
  const migrate = (migrations) => migrateSchema(db, { table: "notes_schema", migrations });
  assert.equal(await migrate(MIGRATIONS.slice(0, 1)), 1);
  db.replicate();
  assert.equal(await migrate(MIGRATIONS), 2);

  // The replica still shows version 1: nothing may run twice.
  const behind = await served(db, () => migrate(MIGRATIONS));
  assert.equal(behind.result, 2);
  assert.deepEqual(behind.by, ["replica", "primary"]);
  assert.equal(db.rows("SELECT * FROM notes_schema").length, 2);

  db.replicate();
  const current = await served(db, () => migrate(MIGRATIONS));
  assert.equal(current.result, 2);
  assert.deepEqual(current.by, ["replica"]);
});

const invitee = {
  principal: "user:anaconda:one",
  namespace: "user:anaconda",
  verifiedEmail: "one@example.com",
};
const invite = (db, project) =>
  db
    .prepare("INSERT INTO pages_project_invitations VALUES (?, ?, ?, ?, ?)")
    .bind(project, "invite-1", invitee.verifiedEmail, invitee.namespace, Date.now() + 60_000)
    .run();

test("invitations come from a replica, late but never lost", async (t) => {
  const db = replicatedD1(t);
  db.primary.sqlite.exec("CREATE TABLE unrelated (id INTEGER)");
  db.version++;
  db.replicate();
  // The primary creates the table; the replica doesn't have it yet.
  const first = await served(db, () => invitedProjects({ DB: db }, invitee));
  assert.deepEqual(first.result, []);
  assert.deepEqual(first.by.slice(-2), ["replica", "primary"]);

  db.replicate();
  await invite(db, "prj_1");
  const lagging = await served(db, () => invitedProjects({ DB: db }, invitee));
  assert.deepEqual(lagging, { result: [], by: ["replica"] });
  db.replicate();
  assert.deepEqual(await invitedProjects({ DB: db }, invitee), ["prj_1"]);
});

test("quota rules come from a replica, and a failing one never lifts a limit", async (t) => {
  const db = replicatedD1(t);
  await migrateQuotaRules(db);
  await db
    .prepare("INSERT INTO pages_quota_rules VALUES ('principal', ?, 3, NULL, 1)")
    .bind(owner)
    .run();
  db.replicate();
  const resolve = (DB) => resolvePageQuota({ DB }, { principal: owner });
  const near = await served(db, () => resolve(db));
  assert.equal(near.result.limit, 3);
  assert.deepEqual(near.by, ["replica", "replica"], "the version, then the rules");

  // Another binding over the same database, so nothing is cached.
  const again = Object.assign(Object.create(null), {
    prepare: (sql) => db.prepare(sql),
    batch: (statements) => db.batch(statements),
    withSession: (start) => db.withSession(start),
  });
  db.replicaMode = "fail";
  assert.equal((await resolve(again)).limit, 3);
});

test("a stale refresh holds an old quota rule for one more period, and no longer", async (t) => {
  const db = replicatedD1(t);
  await migrateQuotaRules(db);
  const pause = (limit) =>
    db
      .prepare("INSERT OR REPLACE INTO pages_quota_rules VALUES ('principal', ?, ?, NULL, ?)")
      .bind(owner, limit, limit === 3 ? 1 : 2)
      .run();
  await pause(3);
  db.replicate();
  const limit = async (now) =>
    (await resolvePageQuota({ DB: db }, { principal: owner }, now)).limit;
  const start = 1_000_000;
  const { rulesMs } = pageQuotaBounds;
  assert.equal(await limit(start), 3);
  await pause(0);
  // The snapshot expires while the replica still has the old rule.
  assert.equal(await limit(start + rulesMs), 3);
  db.replicate();
  assert.equal(await limit(start + 2 * rulesMs - 1), 3);
  assert.equal(await limit(start + 2 * rulesMs), 0);
});

const entry = (n) => ({ page_id: id(n), title: `Own ${n}`, created_at: at(n), updated_at: at(n) });
/** An account whose index is ready and replicated, holding Pages 1 to 3. */
async function library(t) {
  const db = replicatedD1(t);
  const f = await catalogFixture(t, { db });
  const catalog = f.catalog(owner);
  for (const n of [1, 2, 3]) await catalog.storage.put(`page/${id(n)}`, entry(n));
  await f.untilReady(owner);
  db.replicate();
  /** Page `n`, written as the Catalog writes a creation: marked, stored, then
   * indexed after the response. */
  const create = async (n) => {
    const marks = await markPagesForIndex(f.env, catalog.storage, [id(n)]);
    await catalog.storage.put(`page/${id(n)}`, entry(n));
    return async () => {
      catalog.indexInBackground(owner, [{ entry: entry(n), state: "active" }], marks);
      while ((await catalog.storage.list({ prefix: "host/index/page/" })).size)
        await new Promise((resolve) => setTimeout(resolve, 1));
    };
  };
  const list = (args = {}) => served(db, () => f.list(owner, args));
  const ids = ({ result }) => result.body.pages.map((page) => page.page_id).sort();
  return { db, f, catalog, storage: catalog.storage, create, list, ids };
}

test("a listing with nothing to repair reads only the replica", async (t) => {
  const { list, ids } = await library(t);
  const listed = await list();
  assert.equal(listed.result.source, "index");
  assert.deepEqual(ids(listed), [id(1), id(2), id(3)]);
  assert.ok(listed.by.length >= 2);
  assert.deepEqual([...new Set(listed.by)], ["replica"]);
});

test("a new Page lists at once while the replica lacks it, then from the replica", async (t) => {
  const { db, create, list, ids } = await library(t);
  const index = await create(4);
  // Its row hasn't landed: the Catalog entries answer.
  await index();
  const all = [id(1), id(2), id(3), id(4)];
  const lagging = await list();
  assert.equal(lagging.result.source, "index");
  assert.deepEqual(ids(lagging), all);
  assert.ok(!lagging.by.includes("replica"), "the replica is behind the saved bookmark");
  db.replicate();
  const caughtUp = await list();
  assert.deepEqual(ids(caughtUp), all);
  assert.deepEqual([...new Set(caughtUp.by)], ["replica"]);
});

test("a listing that settles a mark itself lists the Page", async (t) => {
  const { create, list, ids } = await library(t);
  await create(4); // The background write never runs.
  const listed = await list();
  assert.deepEqual(ids(listed), [id(1), id(2), id(3), id(4)]);
  const next = await list();
  assert.equal(next.result.source, "index");
  assert.deepEqual(ids(next), [id(1), id(2), id(3), id(4)]);
});

test("a creation that settles while a listing checks the index is still listed", async (t) => {
  const { db, f, create, ids } = await library(t);
  const index = await create(4);
  const { withSession } = db;
  t.after(() => delete db.withSession);
  let landed;
  // Right after the listing's first read, the creation lands and clears its
  // mark, so the listing finds the index ready.
  db.withSession = function (start) {
    const session = withSession.call(this, start);
    const wrap = (statement) => ({
      ...statement,
      bind: (...values) => wrap(statement.bind(...values)),
      all: async () => {
        const result = await statement.all();
        if (!landed && statement.sql.includes("pages_catalog_accounts")) {
          landed = true;
          await index();
        }
        return result;
      },
    });
    return { ...session, prepare: (sql) => wrap(session.prepare(sql)) };
  };
  const listed = await f.list(owner);
  assert.equal(landed, true);
  assert.equal(listed.source, "index");
  assert.deepEqual(ids({ result: listed }), [id(1), id(2), id(3), id(4)]);
});

/** Page 1 becomes the newest while the replica still orders 3, 2, 1. */
async function editedLibrary(t) {
  const l = await library(t);
  await reportContentActivity(l.f.env, {}, { pageId: id(1), contentUpdatedAt: at(10) });
  return l;
}

test("a bookmark that forces the primary needs no second candidate query", async (t) => {
  const { create, list } = await library(t);
  const index = await create(4);
  await index();
  const { result, by } = await list({ limit: 2 });
  assert.equal(result.source, "index");
  assert.ok(result.body.next_cursor);
  assert.deepEqual(by, ["primary", "primary"], "account marker, then one candidate query");
});

test("without serving metadata only the binding itself proves a full batch came from the primary", async (t) => {
  const { db } = await library(t);
  const binding = db.primary;
  const query = { principal: owner };
  const before = binding.calls;
  const rows = await indexSource(binding, query).next(null, 2);
  assert.equal(rows.length, 2);
  assert.equal(binding.calls - before, 1);

  const { result, by } = await served(db, () =>
    indexSource(db, query, NO_TIMING, binding).next(null, 2),
  );
  assert.deepEqual(result, rows);
  assert.deepEqual(by, ["primary"]);
  assert.equal(binding.calls - before, 3, "unidentified session, then the binding");
});

test("a scan that restarted on the primary stays there for its next batch", async (t) => {
  const { db, storage } = await editedLibrary(t);
  const reader = await indexReader(db, storage, "1");
  const source = indexSource(db, { principal: owner }, NO_TIMING, reader);
  const pageIds = (rows) => rows.map((row) => row.page_id);
  const first = await served(db, () => source.next(null, 2));
  assert.deepEqual(first.by, ["replica", "primary"], "a full batch from the replica is reread");
  assert.deepEqual(pageIds(first.result), [id(1), id(3)]);
  // The replica still puts Page 1 last, so its next batch would repeat it.
  const after = positionOf("activity", first.result.at(-1));
  const next = await served(db, () => source.next(after, 2));
  assert.deepEqual(next.by, ["primary"]);
  assert.deepEqual(pageIds(next.result), [id(2)]);
});

test("a walk never goes back to an older order", async (t) => {
  const { db, f } = await editedLibrary(t);
  // The first page comes from the primary and the rest could use the replica.
  const { withSession } = ReplicatedD1.prototype;
  db.withSession = () => withSession.call(db, "first-primary");
  const walked = await f.walk(owner, { limit: 1 }, (request) => {
    if (request === 1) db.withSession = withSession;
  });
  assert.deepEqual(walked.seen, [id(1), id(3), id(2)]);
});

test("a walk loses no Page when the replica catches up partway", async (t) => {
  const { db, f } = await editedLibrary(t);
  const walked = await f.walk(owner, { limit: 1 }, (request) => {
    if (request === 1) db.replicate();
  });
  assert.deepEqual(walked.seen, [id(1), id(3), id(2)]);
});

for (const sort of ["activity", "created", "title"])
  test(`a ${sort} walk of several pages reads its rows from the primary`, async (t) => {
    const { db, f } = await library(t);
    const requests = [];
    const walked = await f.walk(owner, { limit: 2, sort }, () => {
      requests.push(db.served.length);
    });
    assert.deepEqual(walked.sources, ["index", "index"]);
    assert.equal(new Set(walked.seen).size, 3);
    assert.ok(db.served.slice(requests[1]).includes("primary"), "the next page too");
  });

test("a listing that fits in one page keeps to the replica, whatever its order", async (t) => {
  const { list, ids } = await editedLibrary(t);
  const listed = await list({ limit: 3 });
  assert.deepEqual(ids(listed), [id(1), id(2), id(3)]);
  assert.equal(listed.result.body.next_cursor, null);
  assert.deepEqual([...new Set(listed.by)], ["replica"]);
});

test("after a build without bookmarks has written, a new epoch label keeps its Pages listed", async (t) => {
  const { db, f, create, list, ids } = await library(t);
  // An older build indexes a creation: the mark clears and no bookmark is saved.
  const { withSession } = ReplicatedD1.prototype;
  db.withSession = undefined;
  await (
    await create(4)
  )();
  db.withSession = withSession;
  f.env.PAGES_CATALOG_INDEX = "2";
  const all = [id(1), id(2), id(3), id(4)];
  for (let listing = 0; listing < 3; listing++) assert.deepEqual(ids(await list()), all);
  assert.equal((await list()).result.source, "index");
});

test("an account indexed before bookmarks reads the primary once, then the replica", async (t) => {
  const { storage, list } = await library(t);
  await storage.delete(BOOKMARK);
  const first = await list();
  assert.equal(first.result.source, "index");
  assert.equal(first.by[0], "primary");
  assert.deepEqual([...new Set((await list()).by)], ["replica"]);
});

test("a bookmark D1 can't reach costs one Catalog listing, not every listing", async (t) => {
  const { storage, list, ids } = await library(t);
  await storage.put(BOOKMARK, { epoch: "1", bookmark: "99999999" });
  const failed = await list();
  assert.equal(failed.result.source, "catalog");
  assert.deepEqual(ids(failed), [id(1), id(2), id(3)]);
  const next = await list();
  assert.equal(next.result.source, "index");
  assert.equal(next.by[0], "primary");
});

test("a bookmark from another epoch is not used", async (t) => {
  const { storage, db } = await library(t);
  assert.equal((await storage.get(BOOKMARK)).epoch, "1");
  const reader = await indexReader(db, storage, "2");
  const { by } = await served(db, () => reader.prepare("SELECT 1 AS n").first());
  assert.deepEqual(by, ["primary"]);
});

test("a tag filter reads the primary, since tags carry no bookmark", async (t) => {
  const { db, list, ids } = await library(t);
  await migratePageTags(db);
  db.replicate();
  await db
    .prepare("INSERT INTO page_tags (page_id, tag, added_by, added_at) VALUES (?, ?, ?, ?)")
    .bind(id(2), "plan", owner, at(9))
    .run();
  const listed = await list({ tags: "plan" });
  assert.equal(listed.result.source, "index");
  assert.deepEqual(ids(listed), [id(2)]);
});

const session = (bookmark) => ({ getBookmark: () => bookmark });
test("the newest bookmark is the one stored, whatever order the saves finish in", async () => {
  for (const order of [
    ["1", "3", "2"],
    ["3", "1", "2"],
    ["2", "1", "3"],
  ]) {
    const storage = new Storage();
    await Promise.all(order.map((bookmark) => keepIndexBookmark(storage, session(bookmark), "1")));
    assert.deepEqual(await storage.get(BOOKMARK), { epoch: "1", bookmark: "3" }, order.join());
  }
});

test("nothing older than a failed bookmark is saved", async () => {
  const storage = new Storage();
  await keepIndexBookmark(storage, session("5"), "1");
  await forgetIndexBookmark(storage);
  assert.equal(await storage.get(BOOKMARK), undefined);
  // This session saw D1 before the write that 5 covers.
  await keepIndexBookmark(storage, session("4"), "1");
  assert.equal(await storage.get(BOOKMARK), undefined);
  await keepIndexBookmark(storage, session("5"), "1");
  assert.deepEqual(await storage.get(BOOKMARK), { epoch: "1", bookmark: "5" });
});

test("a new Project is a candidate while the replica lacks its row", async (t) => {
  const db = replicatedD1(t);
  await migrateCatalogIndex(db);
  db.replicate();
  const storage = new Storage();
  const space_id = `prj_${id(1)}`;
  await storage.put(`space/${space_id}`, { space_id, title: "Launch", created_at: at(1) });
  await markSpaceIndexDirty(storage);
  await reconcileSpaceIndex({ db, storage, principal: owner, epoch: "1" });
  const list = async () =>
    spaceIndexSource(await indexReader(db, storage, "1"), { principal: owner }).next(null, 10);
  const lagging = await served(db, list);
  assert.deepEqual(
    lagging.result.map((row) => row.page_id),
    [space_id],
  );
  assert.deepEqual(lagging.by, ["primary"]);
  db.replicate();
  const caughtUp = await served(db, list);
  assert.equal(caughtUp.result.length, 1);
  assert.deepEqual(caughtUp.by, ["replica"]);
});

test("a query is timed under the copy and region that answered it", async () => {
  const timing = createTiming();
  const answer = (meta) => timeQuery(timing, async () => ({ results: [], meta }));
  await answer({ served_by_primary: true, served_by_region: "ENAM" });
  await answer({ served_by_primary: false, served_by_region: "WEUR" });
  await answer({ served_by_primary: false, served_by_region: "WEUR" });
  await answer({ served_by_primary: false, served_by_region: "not a region; x=1" });
  await answer({}); // celld and local Workers don't say.
  await answer(undefined);
  await assert.rejects(
    timeQuery(timing, async () => {
      throw new Error("down");
    }),
    /down/,
  );
  assert.deepEqual(
    timing.entries().map(({ name, n }) => [name, n]),
    [
      ["d1_primary_enam", 1],
      ["d1_replica_weur", 2],
      ["d1_replica", 1],
    ],
  );
  assert.deepEqual(await timeQuery(NO_TIMING, async () => ({ results: [1] })), { results: [1] });
});
