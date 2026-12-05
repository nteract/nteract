import assert from "node:assert/strict";
import { test } from "node:test";
import { SqliteD1 } from "../test/sqlite-d1.mjs";
import { catalogIndexDatabase, catalogIndexTimeouts } from "./catalog-index.ts";
import { Catalog, Page } from "./index.ts";
import { holdUntilSettled } from "./request-hold.ts";
import { serialQueue } from "./serial-queue.ts";
import { plainStub } from "./plain-stub.mjs";
import { PagesSecretsError } from "./sts-secrets.ts";

const turns = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** "settled" once `promise` settles, or "pending" after a few turns. */
const state = (promise) =>
  Promise.race([promise.then(() => "settled"), turns().then(() => "pending")]);
/** A deferred promise: settle it with `resolve` or `reject`. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
/** Object state that records every waitUntil promise. */
const holding = () => {
  const held = [];
  return { held, ctx: { waitUntil: (promise) => held.push(promise) } };
};
/** Fail the test on an unhandled rejection raised while `body` runs. */
async function noUnhandledRejection(t, body) {
  const unhandled = [];
  const record = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  t.after(() => process.off("unhandledRejection", record));
  await body();
  await turns();
  assert.deepEqual(unhandled, []);
}

test("a hold never rejects and leaves the caller's rejection to the caller", async (t) => {
  await noUnhandledRejection(t, async () => {
    const { held, ctx } = holding();
    const work = Promise.reject(Error("boom"));
    holdUntilSettled(ctx, work);
    await assert.rejects(work, /boom/);
    assert.equal(await state(held[0]), "settled");
    // Partial objects without a ctx hold nothing.
    holdUntilSettled(undefined, Promise.resolve());
  });
});

test("each queued request holds its object request until its work settles", async () => {
  const { held, ctx } = holding();
  const queue = serialQueue(ctx, "q");
  const first = deferred();
  const running = queue(() => first.promise);
  const failing = queue(async () => {
    throw Error("boom");
  });
  // Registered when queued, while the caller's request is still live.
  assert.equal(held.length, 2);
  assert.deepEqual(await Promise.all(held.map(state)), ["pending", "pending"]);
  first.resolve("first");
  assert.equal(await running, "first");
  await assert.rejects(failing, /boom/);
  assert.deepEqual(await Promise.all(held.map(state)), ["settled", "settled"]);
});

/** A partial Page whose `run` answers when the test says so. */
function page() {
  const { held, ctx } = holding();
  const runs = [];
  const value = Object.assign(Object.create(Page.prototype), {
    plain: plainStub(),
    ctx,
    env: {},
    tail: Promise.resolve(),
    run: () => {
      const run = deferred();
      runs.push(run);
      return run.promise;
    },
  });
  return { page: value, held, runs };
}

test("a Page holds each queued HTTP request until it settles", async () => {
  const { page: host, held, runs } = page();
  const response = host.fetch(new Request("https://pages.test/internal/tool", { method: "POST" }));
  assert.equal(held.length, 1);
  await turns();
  assert.equal(await state(held[0]), "pending");
  runs[0].resolve("answered");
  assert.equal(await response, "answered");
  assert.equal(await state(held[0]), "settled");
});

for (const [path, method] of [
  ["/api/saved", "POST"],
  ["/api/sync", "GET"],
]) {
  test(`a Page holds ${path}, which bypasses its queue, until it settles`, async (t) => {
    await noUnhandledRejection(t, async () => {
      const { page: host, held, runs } = page();
      const response = host.fetch(new Request(`https://pages.test${path}`, { method }));
      assert.equal(runs.length, 1, "runs at once, outside the queue");
      assert.equal(held.length, 1, "held in the same step");
      assert.equal(await state(held[0]), "pending");
      runs[0].reject(Error("disconnected"));
      await assert.rejects(response, /disconnected/);
      assert.equal(await state(held[0]), "settled");
    });
  });
}

test("queued Pages requests hold their own broker reads and time out in the same window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctx, held } = holding();
  const bundle = deferred();
  const host = new Page(
    { ...ctx, storage: { get: async () => undefined }, blockConcurrencyWhile: (fn) => fn() },
    { STS: { getBundle: () => bundle.promise } },
  );
  const request = () => new Request("https://pages.test/internal/tool", { method: "POST" });
  const responses = [host.fetch(request()), host.fetch(request())];
  const refused = Promise.all(
    responses.map((response) => assert.rejects(response, PagesSecretsError)),
  );
  assert.equal(held.length, 2, "both requests are held before awaiting STS");
  assert.deepEqual(await Promise.all(held.map(state)), ["pending", "pending"]);
  t.mock.timers.tick(5000);
  assert.equal(await state(refused), "settled", "both requests refuse within one timeout");
  assert.deepEqual(await Promise.all(held.map(state)), ["settled", "settled"]);
});

test("a request queued past bundle expiry uses the rotated keyring", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { ctx } = holding();
  const entered = deferred();
  const release = deferred();
  let active = "k1";
  const host = new Page(
    { ...ctx, storage: { get: async () => undefined }, blockConcurrencyWhile: (fn) => fn() },
    {
      STS: {
        async getBundle() {
          return {
            status: "ok",
            stale: false,
            secrets: {
              PAGES_KILO_EXCHANGE_SECRET: {
                value: "kilo-exchange-secret-0123456789-abcdef",
              },
              PAGES_SLACK_BOT_TOKEN: { value: "bot-fixture-token" },
              PAGES_SLACK_SIGNING_SECRET: { value: "signing-fixture-secret" },
              NOTEBOOK_CLOUD_APP_SESSION_KEYS: {
                value: JSON.stringify({
                  active,
                  keys: { [active]: (active === "k1" ? "A" : "B").repeat(64) },
                }),
              },
            },
          };
        },
      },
    },
  );
  t.mock.method(host, "linkPreviewResponse", async () => {
    const { active: kid } = JSON.parse(host.env.NOTEBOOK_CLOUD_APP_SESSION_KEYS);
    if (kid === "k1") {
      entered.resolve();
      await release.promise;
    }
    return new Response(kid);
  });
  const request = () => new Request("https://pages.test/internal/link-preview", { method: "POST" });
  const first = host.fetch(request());
  await Promise.race([
    entered.promise,
    first.then(() => assert.fail("first request did not enter")),
  ]);
  const queued = host.fetch(request());
  assert.equal(await state(queued), "pending");
  active = "k2";
  t.mock.timers.tick(5 * 60 * 1000);
  release.resolve();
  assert.equal(await (await first).text(), "k1");
  assert.equal(await (await queued).text(), "k2");
});

test("a Catalog holds a shared lifecycle read after its caller stops waiting", async () => {
  const { held, ctx } = holding();
  const read = deferred();
  const catalog = Object.assign(Object.create(Catalog.prototype), {
    ctx,
    readLifecycle: () => read.promise,
  });
  await assert.rejects(catalog.pageLifecycle("page-a", 1), /timed out/);
  assert.equal(held.length, 1);
  assert.equal(await state(held[0]), "pending", "the read outlives the caller");
  read.resolve({ state: "active" });
  assert.equal(await state(held[0]), "settled");
  assert.equal(catalog.lifecycleReads.size, 0);
});

test("the catalog index migration needs its caller's ctx", () => {
  assert.throws(() => catalogIndexDatabase({ DB: {} }), TypeError);
});

test("a Page holds the index migration it starts past its reporting deadline", async (t) => {
  const db = new SqliteD1(":memory:");
  t.after(() => db.sqlite.close());
  const migration = deferred();
  db.holdNext = migration.promise; // The first migration batch is in flight.
  const write = catalogIndexTimeouts.write;
  catalogIndexTimeouts.write = 5;
  t.after(() => (catalogIndexTimeouts.write = write));
  const { held, ctx } = holding();
  const stored = new Map();
  ctx.storage = {
    put: async (key, value) => void stored.set(key, value),
    delete: async (key) => void stored.delete(key),
    sync: async () => {},
  };
  const pageId = "55555555-5555-4555-8555-555555555555";
  const host = Object.assign(Object.create(Page.prototype), {
    plain: plainStub(),
    ctx,
    env: { DB: db, PAGES_CATALOG_INDEX: "1" },
    metadata: { pageId, owner: "user:owner", deleted: false, acl: { revision: 0, members: {} } },
  });
  const report = () => host.reportIndex({ title: "Plan", observedAt: new Date().toISOString() });
  await assert.rejects(report(), /timed out/);
  assert.equal(stored.get("host/index/report-pending"), true, "the report is repeated later");
  assert.equal(held.length, 1, "the migration is held on the Page's request");
  assert.equal(await state(held[0]), "pending", "the migration outlives the report");
  migration.resolve();
  assert.equal(await state(held[0]), "settled");
  catalogIndexTimeouts.write = write;
  await report();
  assert.deepEqual(db.rows("SELECT page_id, title FROM pages_catalog_pages"), [
    { page_id: pageId, title: "Plan" },
  ]);
});
