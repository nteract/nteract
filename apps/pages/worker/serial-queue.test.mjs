import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { Catalog, Page } from "./index.ts";
import { serialQueue, serialQueueBounds } from "./serial-queue.ts";
import { Space } from "./spaces.ts";

const turns = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
const never = () => new Promise(() => {});

/** An object state whose abort records its reason and throws, as celld does. */
function objectState(extra = {}) {
  const aborts = [];
  return {
    aborts,
    abort(reason) {
      aborts.push(reason);
      throw new Error(reason);
    },
    ...extra,
  };
}

function quietLogs(t) {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args));
  return logged;
}

test("requests run one at a time in arrival order", async () => {
  const ctx = objectState();
  const queue = serialQueue(ctx, "test-queue");
  const order = [];
  let release;
  const first = queue(async () => {
    order.push("first:start");
    await new Promise((resolve) => (release = resolve));
    order.push("first:end");
    return 1;
  });
  const second = queue(async () => (order.push("second"), 2));
  await turns();
  assert.deepEqual(order, ["first:start"]);
  release();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(order, ["first:start", "first:end", "second"]);
  assert.equal(ctx.aborts.length, 0);
});

test("a failed request does not stop the next one", async () => {
  const queue = serialQueue(objectState(), "test-queue");
  await assert.rejects(
    queue(async () => {
      throw Error("boom");
    }),
    /boom/,
  );
  assert.equal(await queue(async () => "next"), "next");
});

test("a request that never settles resets the object at the bound", async (t) => {
  const logged = quietLogs(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const ctx = objectState();
  const queue = serialQueue(ctx, "test-queue");
  queue(never);
  await turns();
  t.mock.timers.tick(serialQueueBounds.runMs - 1);
  assert.equal(ctx.aborts.length, 0);
  t.mock.timers.tick(1);
  assert.equal(ctx.aborts.length, 1);
  assert.match(ctx.aborts[0], /Try again/);
  const [, entry] = logged.at(-1);
  assert.equal(entry.stage, "test-queue");
  assert.equal(entry.status, 503);
  assert.equal(entry.reason, "request_timeout");
});

test("an arriving request resets a stuck object even when the stuck request's timer is gone", async (t) => {
  quietLogs(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const ctx = objectState();
  const queue = serialQueue(ctx, "test-queue");
  queue(never);
  await turns();
  // Model a lost timer: move the clock without firing scheduled callbacks.
  t.mock.timers.setTime(Date.now() + serialQueueBounds.runMs);
  assert.equal(ctx.aborts.length, 0);
  assert.throws(() => queue(async () => "late"), /Try again/);
  assert.equal(ctx.aborts.length, 1);
});

test("a request that settles before the bound never resets the object", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const ctx = objectState();
  const queue = serialQueue(ctx, "test-queue");
  let release;
  const slow = queue(() => new Promise((resolve) => (release = resolve)));
  await turns();
  t.mock.timers.tick(serialQueueBounds.runMs - 1);
  release("done");
  assert.equal(await slow, "done");
  t.mock.timers.tick(serialQueueBounds.runMs * 2);
  assert.equal(await queue(async () => "next"), "next");
  assert.equal(ctx.aborts.length, 0);
});

test("the bound counts from when a request starts, not when it queues", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const ctx = objectState();
  const queue = serialQueue(ctx, "test-queue");
  let release;
  queue(() => new Promise((resolve) => (release = resolve)));
  const second = queue(() => new Promise((resolve) => setTimeout(() => resolve("second"), 10)));
  await turns();
  t.mock.timers.tick(serialQueueBounds.runMs - 10);
  release();
  await turns();
  t.mock.timers.tick(10);
  assert.equal(await second, "second");
  assert.equal(ctx.aborts.length, 0);
});

test("a Catalog stuck on a Page fetch resets, and listings queued behind it do not run", async (t) => {
  quietLogs(t);
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const values = new Map();
  const storage = {
    get: async (key) => structuredClone(values.get(key)),
    put: async (key, value) => {
      const entries = typeof key === "object" ? key : { [key]: value };
      for (const [name, entry] of Object.entries(entries)) values.set(name, structuredClone(entry));
    },
    delete: async (key) => void values.delete(key),
    list: async ({ prefix = "" } = {}) =>
      new Map([...values].filter(([key]) => key.startsWith(prefix))),
    sync: async () => {},
  };
  const ctx = objectState({ id: { name: `user:anaconda-fixture:${auth.subject}` }, storage });
  const pageFetch = Promise.withResolvers();
  const catalog = new Catalog(ctx, {
    ...auth.env,
    PAGES: {
      getByName: () => ({
        fetch() {
          pageFetch.resolve();
          return never();
        },
      }),
    },
  });
  const token = auth.apiKey();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const request = (operation, args) =>
    new Request("https://pages.invalid/internal/catalog", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ operation, arguments: args }),
    });
  const create = catalog.fetch(request("create_page", { title: "Stuck", nonce: "stuck-create" }));
  await Promise.race([
    pageFetch.promise,
    create.then((response) =>
      assert.fail(`create returned HTTP ${response.status} before the Page fetch`),
    ),
  ]);
  const queued = Promise.withResolvers();
  const queue = catalog.queue;
  t.mock.method(catalog, "queue", (work) => {
    const result = queue(work);
    queued.resolve();
    return result;
  });
  let listed = false;
  const listing = catalog.fetch(request("list_pages", {})).then(() => (listed = true));
  await Promise.race([queued.promise, listing]);
  t.mock.timers.tick(serialQueueBounds.runMs);
  assert.equal(ctx.aborts.length, 1);
  await turns();
  assert.equal(listed, false, "the reset instance answers no queued request");
});

test("a title projection stranded on a reset Catalog is sent again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pageId = "44444444-4444-4444-8444-444444444444";
  const sent = [];
  let answer = never;
  const jobs = [];
  const page = Object.assign(Object.create(Page.prototype), {
    env: {
      CATALOGS: {
        getByName: (principal) => ({
          fetch: (request) => (sent.push(principal), answer(request)),
        }),
      },
    },
    // Storage succeeds independently of Catalog delivery.
    ctx: {
      waitUntil: (promise) => jobs.push(promise),
      storage: { put: async () => {}, delete: async () => true },
    },
    metadata: { pageId, owner: "user:owner", deleted: false, acl: { revision: 0, members: {} } },
    handle: { doc: () => ({ title: "Renamed" }) },
  });
  page.cacheTitle();
  assert.deepEqual(sent, ["user:owner"]);
  page.cacheTitle();
  assert.deepEqual(sent, ["user:owner"], "a pending projection is not repeated");
  t.mock.timers.tick(serialQueueBounds.projectionMs);
  await Promise.all(jobs);
  assert.equal(page.titleProjection.delivery.name, "needed", "the timed-out delivery is retried");
  answer = async () => Response.json({ ok: true });
  page.cacheTitle();
  await Promise.all(jobs);
  assert.deepEqual(sent, ["user:owner", "user:owner"]);
  assert.equal(page.titleProjection.delivery.name, "delivered");
});

test("a Space queue resets the same way", async (t) => {
  quietLogs(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const ctx = objectState();
  const space = new Space(ctx, {});
  t.mock.method(space, "run", never);
  space.fetch(new Request("https://pages.internal/internal/space/read"));
  await turns();
  t.mock.timers.tick(serialQueueBounds.runMs);
  assert.equal(ctx.aborts.length, 1);
});

test("an old failed A delivery cannot invalidate a newer delivered A after B", async () => {
  let title = "A",
    release;
  const held = new Promise((resolve) => (release = resolve));
  const jobs = [],
    sent = [];
  const page = Object.assign(Object.create(Page.prototype), {
    ctx: {
      waitUntil: (job) => jobs.push(job),
      storage: { put: async () => {}, delete: async () => {} },
    },
    metadata: { pageId: "test-page", owner: "user:owner", acl: { members: {} } },
    handle: { doc: () => ({ title }) },
    env: {
      CATALOGS: {
        getByName: () => ({
          fetch: () => {
            sent.push(title);
            return sent.length === 1 ? held : Promise.resolve(new Response(null));
          },
        }),
      },
    },
  });
  page.cacheTitle();
  title = "B";
  page.cacheTitle();
  title = "A";
  page.cacheTitle();
  release(new Response(null, { status: 503 }));
  while (jobs.length) await Promise.all(jobs.splice(0));
  assert.equal(page.titleProjection.name, "settled");
  page.cacheTitle();
  assert.deepEqual(sent, ["A", "B", "A"]);
});
