// Whose Catalog background work may call (catalog-recipients.ts): a share with
// someone who has never used Pages waits in D1, makes no Catalog for them, and
// is all there the first time they look.
import assert from "node:assert/strict";
import { test } from "node:test";
import { at, catalogFixture, id, member, owner, viewerAcl } from "./catalog-fixture.mjs";
import { catalogIndexTimeouts, recordEmptyAccount } from "./catalog-index.ts";
import {
  deliverProjectHint,
  forgetPlacedAccounts,
  openCatalog,
  placeCatalog,
  placedAccounts,
} from "./catalog-recipients.ts";
import { world } from "./projects-fixture.mjs";
import { serialQueueBounds } from "./serial-queue.ts";
import { replicatedD1, SqliteD1 } from "../test/sqlite-d1.mjs";

const ids = ({ body }) => body.pages.map((page) => page.page_id);
const OPEN = "https://pages.internal/internal/open";

/** Records each request to a Catalog as `[principal, path]`, from now on. */
function watchCatalogs(t, env) {
  const calls = [];
  const real = env.CATALOGS.getByName.bind(env.CATALOGS);
  t.mock.method(env.CATALOGS, "getByName", (principal) => ({
    fetch: (request) => {
      calls.push([principal, new URL(request.url).pathname]);
      return real(principal).fetch(request);
    },
  }));
  return { calls, to: (principal) => calls.filter(([called]) => called === principal) };
}

const holds = (db) =>
  db.rows("SELECT principal, space_id, opened FROM pages_project_holds ORDER BY space_id");

const setRole = (w, project_id, role, expected_revision) =>
  w.call("owner", "manage_project_access", {
    project_id,
    action: "set_role",
    principal: w.member,
    role,
    expected_revision,
    nonce: w.key(),
  });

test("Pages shared with a newcomer make no Catalog, and their first listing shows them all", async (t) => {
  const f = await catalogFixture(t);
  const { storage } = f.catalog(member).ctx;
  const watched = watchCatalogs(t, f.env);
  // More than one reconcile pass checks, so D1 can't serve the first listing.
  const pages = Array.from({ length: 18 }, (_, n) => id(n + 1));
  for (const pageId of pages) f.addPage(pageId, `Shared ${pageId}`, viewerAcl).cacheTitle();
  await f.settle();
  assert.deepEqual(watched.to(member), []);
  assert.ok(watched.to(owner).length >= pages.length, "the owner's Catalog is told");

  const first = await f.list(member, { limit: 50 });
  assert.equal(first.source, "catalog");
  assert.deepEqual(ids(first).sort(), pages);

  // From here on, hosts deliver to them.
  const late = id(40);
  f.addPage(late, "Late", viewerAcl).cacheTitle();
  await f.settle();
  assert.ok(watched.to(member).length > 0);
  assert.equal((await storage.get(`shared/${late}`)).title, "Late");
});

test("a revoked or trashed share isn't copied into a newcomer's Catalog", async (t) => {
  const f = await catalogFixture(t);
  for (const n of [1, 2, 3]) f.addPage(id(n), `Shared ${n}`, viewerAcl).cacheTitle();
  await f.settle();
  await f.db.prepare("DELETE FROM pages_catalog_access WHERE page_id = ?").bind(id(2)).run();
  await f.db
    .prepare("UPDATE pages_catalog_pages SET state = 'trashed' WHERE page_id = ?")
    .bind(id(3))
    .run();
  const { storage } = f.catalog(member).ctx;
  await placeCatalog(f.env, storage, member);
  assert.deepEqual([...(await storage.list({ prefix: "shared/" })).keys()], [`shared/${id(1)}`]);
});

test("placement keeps an entry its Page host delivered", async (t) => {
  const f = await catalogFixture(t);
  f.addPage(id(1), "Reported", viewerAcl).cacheTitle();
  await f.settle();
  const { storage } = f.catalog(member).ctx;
  const delivered = { page_id: id(1), title: "Newer", updated_at: at(9), shared: true };
  await storage.put(`shared/${id(1)}`, delivered);
  await placeCatalog(f.env, storage, member);
  assert.deepEqual(await storage.get(`shared/${id(1)}`), delivered);
});

test("a newcomer who arrives before the Page's report lands is told after it", async (t) => {
  const f = await catalogFixture(t);
  const page = f.addPage(id(1), "Shared", viewerAcl);
  const report = page.reportIndex.bind(page);
  page.reportIndex = async (details) => {
    // The host has already decided the member has no Catalog.
    await placedAccounts(f.env, [member]);
    await placeCatalog(f.env, f.catalog(member).ctx.storage, member);
    return report(details);
  };
  page.cacheTitle();
  await f.settle();
  assert.equal((await f.catalog(member).ctx.storage.get(`shared/${id(1)}`)).title, "Shared");
});

test("a late delivery to a Catalog that never answers ends", async (t) => {
  const { projectionMs } = serialQueueBounds;
  t.after(() => (serialQueueBounds.projectionMs = projectionMs));
  serialQueueBounds.projectionMs = 20;
  const f = await catalogFixture(t);
  t.mock.method(console, "error", () => {});
  const real = f.env.CATALOGS.getByName.bind(f.env.CATALOGS);
  t.mock.method(f.env.CATALOGS, "getByName", (principal) =>
    principal === member ? { fetch: () => new Promise(() => {}) } : real(principal),
  );
  const page = f.addPage(id(1), "Shared", viewerAcl);
  page.reportIndex = async () => {
    throw new Error("D1 is out");
  };
  page.cacheTitle();
  await f.settle();
});

test("a share D1 didn't take goes to the Catalog after all", async (t) => {
  const f = await catalogFixture(t);
  const watched = watchCatalogs(t, f.env);
  t.mock.method(console, "error", () => {});
  const page = f.addPage(id(1), "Shared", viewerAcl);
  page.reportIndex = async () => {
    throw new Error("D1 is out");
  };
  page.cacheTitle();
  await f.settle();
  assert.deepEqual(watched.to(member), [[member, "/internal/projection"]]);
});

test("without the index, or when D1 can't say, hosts deliver to everyone", async (t) => {
  const off = await catalogFixture(t, { index: null });
  assert.deepEqual([...(await placedAccounts(off.env, [owner, member]))], [owner, member]);

  const f = await catalogFixture(t);
  t.mock.method(console, "error", () => {});
  assert.deepEqual([...(await placedAccounts(f.env, [owner, member]))], []);
  t.mock.method(f.db, "prepare", () => {
    throw new Error("D1 is out");
  });
  assert.deepEqual([...(await placedAccounts(f.env, [owner, member]))], [owner, member]);
});

test("an account that has listed before this build is placed", async (t) => {
  const f = await catalogFixture(t);
  const { migrateCatalogIndex } = await import("./catalog-index.ts");
  await migrateCatalogIndex(f.db);
  await f.db
    .prepare("INSERT INTO pages_catalog_accounts (principal, epoch, synced_at) VALUES (?, ?, ?)")
    .bind(member, "1", at(1))
    .run();
  assert.deepEqual([...(await placedAccounts(f.env, [owner, member]))], [member]);
});

test("a Project shared with a newcomer waits in D1 until they list Projects", async (t) => {
  const w = await world(t);
  const watched = watchCatalogs(t, w.env);
  const { project_id } = await w.createProject("Launch");
  assert.equal((await setRole(w, project_id, "viewer", 0)).status, 200);
  await w.settle();
  assert.deepEqual(watched.to(w.member), []);
  assert.deepEqual(
    holds(w.db).map((row) => ({ ...row })),
    [{ principal: w.member, space_id: project_id, opened: 0 }],
  );

  const listed = await w.call("member", "list_projects", {});
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(
    listed.body.projects.map((project) => project.project_id),
    [project_id],
  );
  assert.deepEqual(holds(w.db), []);
});

test("a Project taken back before the newcomer arrives leaves nothing", async (t) => {
  const w = await world(t);
  const { project_id } = await w.createProject("Launch");
  assert.equal((await setRole(w, project_id, "viewer", 0)).status, 200);
  assert.equal((await setRole(w, project_id, null, 1)).status, 200);
  assert.deepEqual(holds(w.db), []);
});

test("a Project hint is never lost between a hold and an arrival", async (t) => {
  // The member arrives after each D1 call of the delivery in turn.
  for (let arrival = 1; arrival <= 4; arrival++) {
    const w = await world(t);
    await placedAccounts(w.env, [w.member]);
    const storage = w.catalogStorage(w.member);
    let calls = 0;
    const after = async (result) => {
      if (++calls === arrival) await placeCatalog(w.env, storage, w.member);
      return result;
    };
    const { prepare, batch } = w.db;
    w.env.DB = Object.create(w.db, {
      batch: { value: async (statements) => after(await batch.call(w.db, statements)) },
      prepare: {
        value: (sql) => {
          const statement = prepare.call(w.db, sql);
          const bind = statement.bind.bind(statement);
          statement.bind = (...values) => {
            const bound = bind(...values);
            const all = bound.all.bind(bound);
            bound.all = async () => after(await all());
            return bound;
          };
          return statement;
        },
      },
    });
    const space_id = `prj_${crypto.randomUUID()}`;
    assert.equal(
      await deliverProjectHint(w.env, w.member, { space_id, owner: w.owner }),
      true,
      `arrival after call ${arrival}`,
    );
    await placeCatalog(w.env, storage, w.member);
    assert.equal(
      (await storage.get(`project-discovery/${space_id}`))?.space_id,
      space_id,
      `arrival after call ${arrival}`,
    );
  }
});

test("a hold that can't be written goes to the Catalog", async (t) => {
  const w = await world(t);
  t.mock.method(console, "error", () => {});
  await placedAccounts(w.env, [w.member]);
  t.mock.method(w.db, "batch", async () => {
    throw new Error("D1 is out");
  });
  const space_id = `prj_${crypto.randomUUID()}`;
  assert.equal(await deliverProjectHint(w.env, w.member, { space_id, owner: w.owner }), true);
  assert.equal(
    (await w.catalogStorage(w.member).get(`project-discovery/${space_id}`)).space_id,
    space_id,
  );
});

test("a failed placement is tried again, and a finished one costs D1 nothing", async (t) => {
  const f = await catalogFixture(t);
  f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
  await f.settle();
  const { storage } = f.catalog(member).ctx;
  t.mock.method(console, "error", () => {});
  const down = t.mock.method(f.db, "batch", async () => {
    throw new Error("D1 is out");
  });
  await placeCatalog(f.env, storage, member);
  assert.equal(await storage.get("host/placed"), undefined);
  down.mock.restore();
  await placeCatalog(f.env, storage, member);
  assert.equal(await storage.get("host/placed"), true);
  assert.ok(await storage.get(`shared/${id(1)}`));
  const batch = t.mock.method(f.db, "batch");
  await placeCatalog(f.env, storage, member);
  assert.equal(batch.mock.callCount(), 0);
});

test("the open route creates the Catalog and is for hosts only", async (t) => {
  const f = await catalogFixture(t);
  await openCatalog(f.env, member);
  forgetPlacedAccounts(f.db);
  assert.deepEqual([...(await placedAccounts(f.env, [owner, member]))], [member]);
  for (const headers of [{ authorization: "Bearer x" }, { cookie: "a=b" }]) {
    const refused = await f.catalog(owner).fetch(new Request(OPEN, { method: "POST", headers }));
    assert.equal(refused.status, 403);
  }
  assert.deepEqual([...(await placedAccounts(f.env, [owner]))], []);
});

/** Accounts whose index D1 has brought up to date. */
const synced = (db) =>
  db.rows("SELECT principal FROM pages_catalog_accounts").map((row) => row.principal);

test("signing in brings an empty account's index up to date before its first Home", async (t) => {
  const f = await catalogFixture(t);
  await openCatalog(f.env, member);
  assert.deepEqual(synced(f.db), [member]);
  const batch = t.mock.method(f.db, "batch");
  const { source, body } = await f.list(member);
  assert.equal(source, "index");
  assert.deepEqual(body.pages, []);
  const spaces = await f.ask(member, "list_spaces");
  assert.equal(spaces.status, 200);
  assert.deepEqual((await spaces.json()).spaces, []);
  assert.equal(batch.mock.callCount(), 0, "neither listing has anything left to write");
});

/** A binding this isolate has never used, on `f`'s database, with its schemas in
 * place. Each time D1 goes from idle to busy counts as one trip. */
async function newIsolate(t, f) {
  await openCatalog(f.env, "warm-up");
  await f.ask(member, "list_spaces");
  const db = Object.assign(new SqliteD1(":memory:"), { sqlite: f.db.sqlite });
  const seen = { trips: 0, busy: 0 };
  const timed =
    (call) =>
    async (...args) => {
      if (!seen.busy++) seen.trips++;
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await call(...args);
      } finally {
        seen.busy--;
      }
    };
  const wrap = (statement) => ({
    ...statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: timed(statement.first),
    all: timed(statement.all),
    run: timed(statement.run),
  });
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => wrap(prepare(sql));
  db.batch = timed(db.batch.bind(db));
  f.env.DB = db;
  return seen;
}

test("a new account's Catalog is ready after three D1 trips", async (t) => {
  const f = await catalogFixture(t);
  const seen = await newIsolate(t, f);
  await openCatalog(f.env, "newcomer");
  assert.equal(seen.trips, 3, "its schemas, its placement and its empty index");
  assert.ok(synced(f.db).includes("newcomer"));
  await openCatalog(f.env, "another");
  assert.equal(seen.trips, 5, "this isolate has checked the schemas");
});

test("an account that D1 still lists a Page for gets a full pass at sign-in", async (t) => {
  const f = await catalogFixture(t);
  f.addPage(id(1), "Gone from the Catalog", viewerAcl).cacheTitle();
  await f.settle();
  const { storage } = f.catalog(owner).ctx;
  for (const key of (await storage.list()).keys()) await storage.delete(key);
  const owned = () =>
    f.db.rows("SELECT page_id FROM pages_catalog_access WHERE principal = ?", owner);
  assert.equal(owned().length, 1);
  await openCatalog(f.env, owner);
  assert.deepEqual(owned(), [], "the pass dropped the row no entry backs");
  assert.deepEqual(synced(f.db), [owner]);
});

test("a change recorded before sign-in is left for a full pass", async (t) => {
  const f = await catalogFixture(t);
  const { storage } = f.catalog(member).ctx;
  const args = { db: f.db, storage, principal: member, epoch: "1" };
  await f.arrive(member);
  for (const [key, value] of [
    ["host/index/dirty", "a change"],
    ["host/index/spaces-dirty", "a change"],
    [`host/index/page/${id(1)}`, "a mark"],
    ["space/prj_00000000-0000-4000-8000-000000000001", {}],
  ]) {
    await storage.put(key, value);
    assert.equal(await recordEmptyAccount(args), false, key);
    assert.deepEqual(synced(f.db), [], key);
    await storage.delete(key);
  }
  assert.equal(await recordEmptyAccount(args), true);
});

test("a Page shared after sign-in prepared the index is on the first Home", async (t) => {
  const f = await catalogFixture(t);
  await openCatalog(f.env, member);
  f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
  await f.settle();
  assert.deepEqual(ids(await f.list(member)), [id(1)]);
});

test("that Page is there even while a read replica lags behind the share", async (t) => {
  const db = replicatedD1(t);
  const f = await catalogFixture(t, { db });
  await openCatalog(f.env, member);
  db.replicate();
  f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
  await f.settle();
  assert.deepEqual(ids(await f.list(member)), [id(1)]);
});

test("a listing with nothing new reads the index sign-in prepared from a replica", async (t) => {
  const db = replicatedD1(t);
  const f = await catalogFixture(t, { db });
  await openCatalog(f.env, member);
  db.replicate();
  db.served.length = 0;
  assert.equal((await f.list(member)).source, "index");
  assert.deepEqual([...new Set(db.served)], ["replica"]);
});

test("signing in leaves the index of an account with Pages to its own listing", async (t) => {
  const f = await catalogFixture(t);
  f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
  await f.settle();
  await openCatalog(f.env, member);
  await f.catalog(owner).ctx.storage.put(`page/${id(2)}`, {
    page_id: id(2),
    title: "Owned",
    created_at: at(1),
    updated_at: at(1),
  });
  await openCatalog(f.env, owner);
  assert.deepEqual(synced(f.db), []);
  assert.deepEqual(ids(await f.list(member)), [id(1)]);
});

test("when sign-in can't prepare the index, the first Home still answers", async (t) => {
  const f = await catalogFixture(t);
  await f.arrive(member);
  const logged = t.mock.method(console, "error", () => {});
  const down = t.mock.method(f.db, "batch", async () => {
    throw new Error("D1 is out");
  });
  await openCatalog(f.env, member);
  assert.ok(logged.mock.callCount() > 0);
  down.mock.restore();
  assert.deepEqual((await f.list(member)).body.pages, []);
  assert.deepEqual(synced(f.db), [member]);
});

test("a Projects listing with nothing to repair doesn't hold the queue", async (t) => {
  const f = await catalogFixture(t);
  await openCatalog(f.env, member);
  const { storage } = f.catalog(member).ctx;
  await storage.put("space/prj_00000000-0000-4000-8000-000000000001", {
    space_id: "prj_00000000-0000-4000-8000-000000000001",
    title: "Kept",
    created_at: at(1),
    updated_at: at(1),
  });
  // It stops where it reads its hints, which is past the queue.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const list = storage.list.bind(storage);
  t.mock.method(storage, "list", async (options) => {
    if (options?.prefix === "project-discovery/") await held;
    return list(options);
  });
  const projects = f.ask(member, "list_spaces");
  assert.deepEqual((await f.list(member)).body.pages, []);
  release();
  const response = await projects;
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await response.json()).spaces.map((space) => space.title),
    ["Kept"],
  );
});

test("a Projects listing that has rows to repair does it in the queue", async (t) => {
  const f = await catalogFixture(t);
  await openCatalog(f.env, member);
  const { storage } = f.catalog(member).ctx;
  await storage.put("host/index/spaces-dirty", "a change");
  const order = [];
  const batch = f.db.batch.bind(f.db);
  t.mock.method(f.db, "batch", async (statements) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push("repaired");
    return batch(statements);
  });
  const projects = f.ask(member, "list_spaces");
  await f.list(member);
  order.push("Pages listed");
  assert.equal((await projects).status, 200);
  assert.deepEqual(order, ["repaired", "Pages listed"]);
  assert.equal(await storage.get("host/index/spaces-dirty"), undefined);
});

test("search and comment pushes wait for a newcomer's Catalog", async (t) => {
  const f = await catalogFixture(t);
  const watched = watchCatalogs(t, f.env);
  const page = f.addPage(id(1), "Shared", viewerAcl);
  const push = (send, path) => page[send](member, path, {});
  assert.deepEqual(await push("searchSend", "/internal/search-push"), { applied: true });
  assert.deepEqual(await push("inboxSend", "/internal/comment-inbox-push"), { applied: false });
  assert.deepEqual(await push("inboxSend", "/internal/comment-inbox-remove"), { applied: true });
  assert.deepEqual(watched.calls, []);
});

const LANES = [
  ["search", "search_pages", { query: "anything" }],
  ["cards", "page_cards", { page_ids: [id(1)] }],
  ["inbox", "list_comment_inbox", {}],
];

for (const [lane, operation, args] of LANES)
  test(`a first request in the ${lane} lane takes what waited`, async (t) => {
    const f = await catalogFixture(t, { sql: true });
    f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
    await f.settle();
    const response = await f.ask(member, operation, args, lane);
    assert.equal(response.status, 200, await response.text());
    assert.ok(await f.catalog(member).ctx.storage.get(`shared/${id(1)}`));
    assert.deepEqual([...(await placedAccounts(f.env, [member]))], [member]);
  });

test("a search doesn't wait for a busy queue to place its account", async (t) => {
  const f = await catalogFixture(t, { sql: true });
  f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
  await f.settle();
  t.mock.method(console, "error", () => {});
  const write = catalogIndexTimeouts.write;
  catalogIndexTimeouts.write = 20;
  t.after(() => (catalogIndexTimeouts.write = write));
  const catalog = f.catalog(member);
  let free;
  const busy = catalog.queue(() => new Promise((resolve) => (free = resolve)));
  const response = await f.ask(member, "search_pages", { query: "anything" }, "search");
  assert.equal(response.status, 200, await response.text());
  assert.equal(await catalog.ctx.storage.get("host/placed"), undefined);
  catalogIndexTimeouts.write = write;
  free();
  await busy;
  await f.settle();
  assert.equal(await catalog.ctx.storage.get("host/placed"), true);
  assert.ok(await catalog.ctx.storage.get(`shared/${id(1)}`));
});

test("while D1 is out, requests try placement once per retry delay", async (t) => {
  const f = await catalogFixture(t, { sql: true });
  f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
  await f.settle();
  t.mock.method(console, "error", () => {});
  const batch = f.db.batch.bind(f.db);
  let out = true;
  let tries = 0;
  t.mock.method(f.db, "batch", (statements) => {
    if (!out) return batch(statements);
    tries++;
    return new Promise(() => {});
  });
  const { write } = catalogIndexTimeouts;
  catalogIndexTimeouts.write = 20;
  t.after(() => (catalogIndexTimeouts.write = write));
  const search = async () => {
    const response = await f.ask(member, "search_pages", { query: "anything" }, "search");
    assert.equal(response.status, 200, await response.text());
  };
  await Promise.all([search(), search(), search()]);
  await f.settle();
  await search();
  assert.equal(tries, 1);
  out = false;
  catalogIndexTimeouts.write = write;
  f.catalog(member).placeAfter = Date.now();
  await search();
  assert.ok(await f.catalog(member).ctx.storage.get(`shared/${id(1)}`));
});

test("placement gives up on a schema check that hangs", async (t) => {
  const f = await catalogFixture(t);
  t.mock.method(console, "error", () => {});
  const { read } = catalogIndexTimeouts;
  catalogIndexTimeouts.read = 20;
  t.after(() => (catalogIndexTimeouts.read = read));
  t.mock.method(f.db, "prepare", () => ({
    bind() {
      return this;
    },
    all: () => new Promise(() => {}),
    first: () => new Promise(() => {}),
    run: () => new Promise(() => {}),
  }));
  t.mock.method(f.db, "batch", () => new Promise(() => {}));
  const { storage } = f.catalog(member).ctx;
  const started = Date.now();
  assert.equal(await placeCatalog(f.env, storage, member), false);
  assert.ok(Date.now() - started < 2000);
});

test("a listing right after a sign-in whose placement failed tries again", async (t) => {
  const f = await catalogFixture(t);
  f.addPage(id(1), "Shared", viewerAcl).cacheTitle();
  await f.settle();
  t.mock.method(console, "error", () => {});
  const down = t.mock.method(f.db, "batch", async () => {
    throw new Error("D1 is out");
  });
  await openCatalog(f.env, member);
  down.mock.restore();
  assert.deepEqual(ids(await f.list(member)), [id(1)]);
});

test("a search still answers when its Catalog's queue refuses placement", async (t) => {
  const f = await catalogFixture(t, { sql: true });
  const logged = t.mock.method(console, "error", () => {});
  t.mock.method(f.catalog(member), "queue", () => {
    throw new Error("The queue was reset");
  });
  const response = await f.ask(member, "search_pages", { query: "anything" }, "search");
  assert.equal(response.status, 200, await response.text());
  assert.equal(logged.mock.callCount(), 1);
});
