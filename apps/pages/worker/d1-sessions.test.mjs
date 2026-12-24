// Which D1 copy answers each read, against a primary and a replica that holds
// still until a test calls `replicate()`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replicatedD1, sqliteD1 } from "../test/sqlite-d1.mjs";
import { at, catalogFixture, id, owner } from "./catalog-fixture.mjs";
import {
  forgetIndexBookmark,
  indexReader,
  keepIndexBookmark,
  markPagesForIndex,
  markSpaceIndexDirty,
  migrateCatalogIndex,
  reconcileSpaceIndex,
  spaceIndexSource,
} from "./catalog-index.ts";
import { migrateSchema } from "./d1-schema.ts";
import { bookmarkOf, openSession, readReplica, timeQuery } from "./d1-sessions.ts";
import { migrateQuotaRules, resolvePageQuota } from "./page-quota.ts";
import { migratePageTags } from "./page-tags-store.ts";
import { invitedProjects } from "./project-invitations.ts";
import { Storage } from "./projects-fixture.mjs";
import { NO_TIMING, createTiming } from "./server-timing.ts";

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
