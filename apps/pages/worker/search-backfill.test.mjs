import assert from "node:assert/strict";
import { test } from "node:test";
import { runTable } from "../shared/machine-test.ts";
import { SEARCH_BUILDER_VERSION } from "../model/search-sections.ts";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { CATALOG_LANE_HEADER, SEARCH_LANE } from "./catalog-lanes.ts";
import { at, catalogFixture, id, owner } from "./catalog-fixture.mjs";
import { retryDelay } from "./content-activity.ts";
import {
  SEARCH_BACKFILL_BACKOFF,
  SEARCH_BACKFILL_PAUSE_MS,
  SearchBackfill,
  backfillPageDelay,
  backfillPass,
  searchBackfillBounds,
  searchBackfillMachine,
} from "./search-backfill.ts";
import { applyPagePush, migrateSearchIndex } from "./user-search-index.ts";

const unknown = { name: "unknown" };
const complete = { name: "complete" };
const scheduled = { name: "scheduled", at: 5_000, attempt: 2 };
const running = { name: "running", attempt: 1, changed: false };
const runningChanged = { ...running, changed: true };
const arm = (at) => [{ type: "arm", at }];
const rejected = (state, reason) => ({ state, effects: [], rejected: reason });

test("search backfill machine: every state and event", async () => {
  await runTable(searchBackfillMachine, [
    {
      case: "due",
      state: unknown,
      event: { type: "noticed", now: 1_000, due: 2, retryAt: 9_000 },
      expect: { state: { name: "scheduled", at: 1_000, attempt: 0 }, effects: arm(1_000) },
    },
    {
      case: "waiting",
      state: unknown,
      event: { type: "noticed", now: 1_000, due: 0, retryAt: 9_000 },
      expect: { state: { name: "scheduled", at: 9_000, attempt: 0 }, effects: arm(9_000) },
    },
    {
      case: "nothing",
      state: unknown,
      event: { type: "noticed", now: 1_000, due: 0, retryAt: null },
      expect: { state: complete, effects: [] },
    },
    {
      label: "an alarm on a freshly loaded object runs a pass",
      state: unknown,
      event: { type: "alarm", now: 1_000 },
      expect: {
        state: { name: "running", attempt: 0, changed: false },
        effects: [{ type: "pass" }],
      },
    },
    {
      case: "sooner",
      state: scheduled,
      event: { type: "noticed", now: 1_000, due: 1, retryAt: null },
      expect: { state: { name: "scheduled", at: 1_000, attempt: 2 }, effects: arm(1_000) },
    },
    {
      case: "not-sooner",
      state: scheduled,
      event: { type: "noticed", now: 1_000, due: 0, retryAt: 7_000 },
      expect: rejected(scheduled, "the alarm is already armed as soon"),
    },
    {
      state: scheduled,
      event: { type: "alarm", now: 5_000 },
      expect: {
        state: { name: "running", attempt: 2, changed: false },
        effects: [{ type: "pass" }],
      },
    },
    {
      case: "current",
      label: "arming failed: the next search compares again",
      state: scheduled,
      event: { type: "unarmed", at: scheduled.at },
      expect: { state: unknown, effects: [] },
    },
    {
      case: "stale",
      label: "a stale failed arm does not clobber a newer scheduled alarm",
      state: scheduled,
      event: { type: "unarmed", at: scheduled.at + 1_000 },
      expect: rejected(scheduled, "the failed arm no longer owns the scheduled state"),
    },
    ...[unknown, running, complete].map((state) => ({
      state,
      event: { type: "unarmed", at: 5_000 },
      expect: rejected(state, "the failed arm no longer owns the scheduled state"),
    })),
    {
      state: running,
      event: { type: "noticed", now: 1_000, due: 3, retryAt: null },
      expect: rejected(running, "a pass is running; its outcome schedules the next"),
    },
    {
      state: running,
      event: { type: "alarm", now: 1_000 },
      expect: rejected(running, "a pass is already running"),
    },
    {
      case: "more",
      state: running,
      event: { type: "passed", now: 1_000, remaining: 4, retryAt: 9_000 },
      expect: {
        state: { name: "scheduled", at: 1_000 + SEARCH_BACKFILL_PAUSE_MS, attempt: 0 },
        effects: arm(1_000 + SEARCH_BACKFILL_PAUSE_MS),
      },
    },
    {
      case: "waiting",
      state: running,
      event: { type: "passed", now: 1_000, remaining: 0, retryAt: 9_000 },
      expect: { state: { name: "scheduled", at: 9_000, attempt: 0 }, effects: arm(9_000) },
    },
    {
      case: "done",
      state: running,
      event: { type: "passed", now: 1_000, remaining: 0, retryAt: null },
      expect: { state: complete, effects: [] },
    },
    {
      case: "changed",
      label: "entries changed during the pass: the next search compares again",
      state: runningChanged,
      event: { type: "passed", now: 1_000, remaining: 0, retryAt: null },
      expect: { state: unknown, effects: [] },
    },
    {
      case: "waiting",
      label: "a changed pass with Pages left schedules as any other",
      state: runningChanged,
      event: { type: "passed", now: 1_000, remaining: 0, retryAt: 9_000 },
      expect: { state: { name: "scheduled", at: 9_000, attempt: 0 }, effects: arm(9_000) },
    },
    {
      case: "first",
      label: "a change during a pass marks it",
      state: running,
      event: { type: "changed" },
      expect: { state: runningChanged, effects: [] },
    },
    {
      case: "again",
      state: runningChanged,
      event: { type: "changed" },
      expect: rejected(runningChanged, "the pass is already marked"),
    },
    {
      state: running,
      event: { type: "failed", now: 1_000 },
      expect: {
        state: { name: "scheduled", at: 1_000 + retryDelay(2), attempt: 2 },
        effects: arm(1_000 + retryDelay(2)),
      },
    },
    {
      case: "due",
      state: complete,
      event: { type: "noticed", now: 1_000, due: 1, retryAt: null },
      expect: { state: { name: "scheduled", at: 1_000, attempt: 0 }, effects: arm(1_000) },
    },
    {
      case: "waiting",
      state: complete,
      event: { type: "noticed", now: 1_000, due: 0, retryAt: 3_000 },
      expect: { state: { name: "scheduled", at: 3_000, attempt: 0 }, effects: arm(3_000) },
    },
    {
      case: "nothing",
      state: complete,
      event: { type: "noticed", now: 1_000, due: 0, retryAt: null },
      expect: rejected(complete, "nothing is left to ask"),
    },
    {
      state: complete,
      event: { type: "alarm", now: 1_000 },
      expect: rejected(complete, "nothing is left to ask"),
    },
    {
      label: "a changed entry makes a complete backfill compare again",
      state: complete,
      event: { type: "changed" },
      expect: { state: unknown, effects: [] },
    },
    ...[unknown, scheduled].map((state) => ({
      state,
      event: { type: "changed" },
      expect: rejected(state, "the next pass or search compares the entries"),
    })),
  ]);
});

test("backfillPageDelay doubles from the base and stops at one day", () => {
  assert.equal(backfillPageDelay(1), SEARCH_BACKFILL_BACKOFF.baseMs);
  assert.equal(backfillPageDelay(2), SEARCH_BACKFILL_BACKOFF.baseMs * 2);
  assert.equal(backfillPageDelay(40), SEARCH_BACKFILL_BACKOFF.maxMs);
  assert.equal(SEARCH_BACKFILL_BACKOFF.maxMs, 24 * 60 * 60 * 1000);
});

const within = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

/** One section for Page `n`, complete. */
const plan = (n, text) => ({
  page_id: id(n),
  title: `Page ${n}`,
  content_updated_at: at(n),
  acl_revision: 1,
  lifecycle_revision: 1,
  revision: 1,
  snapshot: "snapshot-1",
  builder_version: SEARCH_BUILDER_VERSION,
  truncated: false,
  order: ["k1"],
  rows: [{ key: "k1", anchor: null, node_id: null, heading: null, heading_path: [], text }],
});

test("the alarm asks Page hosts to sync; a Page that stays missing backs off until its backoff ends", async (t) => {
  const f = await catalogFixture(t, { sql: true });
  const catalog = f.catalog(owner);
  const storage = catalog.ctx.storage;
  const token = f.auth.apiKey();
  for (const n of [1, 2, 3])
    await storage.put(`page/${id(n)}`, {
      page_id: id(n),
      title: `Page ${n}`,
      created_at: at(0),
      updated_at: at(n),
    });
  await storage.put(`shared/${id(4)}`, { page_id: id(4), title: "Shared", shared: true });
  // A trashed Page is not listable, so nothing asks its host.
  await storage.put(`trash/${id(5)}`, { page_id: id(5), title: "Trashed" });

  const asked = [];
  // Page 3's host answers and never indexes until `ready`.
  let ready = false;
  for (const n of [1, 2, 3, 4, 5])
    f.pages.set(id(n), {
      async fetch(request) {
        // The shared Page's check, with the caller's credentials.
        if (new URL(request.url).pathname === "/internal/catalog")
          return Response.json({ page_id: id(n), title: "Shared", state: "active" });
        assert.equal(new URL(request.url).pathname, "/internal/search-sync");
        assert.equal(request.headers.has("authorization"), false);
        // The Catalog names itself, so the host pushes to it whatever it
        // believes this index holds.
        assert.deepEqual(await request.json(), { recipient: owner });
        asked.push(n);
        if (n === 3 && !ready) return Response.json({ outcome: "failed" });
        // The host pushes into the Catalog's search lane while the pass
        // waits on this answer.
        const pushed = await catalog.fetch(
          new Request("https://pages.internal/internal/search-push", {
            method: "POST",
            body: JSON.stringify({ source: n === 4 ? "shared" : "owned", push: plan(n, "egret") }),
          }),
        );
        assert.equal(pushed.status, 200);
        return Response.json({ outcome: "synced" });
      },
    });
  const search = async () => {
    const response = await catalog.fetch(
      new Request("https://pages.invalid/internal/catalog", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, [CATALOG_LANE_HEADER]: SEARCH_LANE },
        body: JSON.stringify({ operation: "search_pages", arguments: { query: "egret" } }),
      }),
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  // Nothing asks a host before a search notices the backfill.
  assert.equal(storage.alarmAt, null);
  const before = Date.now();
  const first = await search();
  assert.deepEqual(first.indexing, { pending: 4 });
  assert.deepEqual(first.results, []);
  assert.ok(storage.alarmAt >= before && storage.alarmAt <= Date.now(), "armed for now");
  assert.deepEqual(asked, []);

  await within(catalog.alarm(), 2000, "the pass waited on a push into its own Catalog");
  assert.deepEqual(asked.sort(), [1, 2, 3, 4]);
  const [backoff] = storage.rows("SELECT * FROM search_backfill");
  assert.equal(backoff.page_id, id(3));
  assert.equal(backoff.attempts, 1);
  const firstWait = backoff.retry_ms - Date.now();
  assert.ok(firstWait > 0 && firstWait <= SEARCH_BACKFILL_BACKOFF.baseMs);
  // Nothing is due, so the alarm waits for Page 3's backoff.
  assert.deepEqual(catalog.searchBackfill.state, {
    name: "scheduled",
    at: backoff.retry_ms,
    attempt: 0,
  });
  assert.equal(storage.alarmAt, backoff.retry_ms);
  const second = await search();
  assert.deepEqual(second.indexing, { pending: 1 });
  assert.deepEqual(second.results.map((result) => result.page_id).sort(), [id(1), id(2), id(4)]);

  // Before its backoff ends, a pass asks nobody.
  asked.length = 0;
  await catalog.alarm();
  assert.deepEqual(asked, []);

  // Once it ends, Page 3 is asked again and waits twice as long.
  storage.sqlite.sql.exec("UPDATE search_backfill SET retry_ms = 0");
  await catalog.alarm();
  assert.deepEqual(asked, [3]);
  const [raised] = storage.rows("SELECT * FROM search_backfill");
  assert.equal(raised.attempts, 2);
  assert.ok(raised.retry_ms - Date.now() > SEARCH_BACKFILL_BACKOFF.baseMs);

  // A host that indexes clears its backoff, and the backfill completes.
  ready = true;
  storage.sqlite.sql.exec("UPDATE search_backfill SET retry_ms = 0");
  await catalog.alarm();
  assert.deepEqual(storage.rows("SELECT * FROM search_backfill"), []);
  assert.deepEqual(catalog.searchBackfill.state, { name: "complete" });
  const last = await search();
  assert.equal(last.indexing, null);
  assert.equal(last.partial, false);
  assert.equal(last.results.length, 4);
});

test("a pass asks at most one batch, and a backlog arms the next pass after a pause", async (t) => {
  const f = await catalogFixture(t, { sql: true });
  const catalog = f.catalog(owner);
  const storage = catalog.ctx.storage;
  const count = searchBackfillBounds.batch + 5;
  let inFlight = 0;
  let most = 0;
  for (let n = 1; n <= count; n++) {
    await storage.put(`page/${id(n)}`, { page_id: id(n), title: `Page ${n}` });
    f.pages.set(id(n), {
      async fetch() {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        await catalog.fetch(
          new Request("https://pages.internal/internal/search-push", {
            method: "POST",
            body: JSON.stringify({ source: "owned", push: plan(n, "text") }),
          }),
        );
        inFlight--;
        return Response.json({ outcome: "synced" });
      },
    });
  }
  const start = Date.now();
  await catalog.alarm();
  assert.equal(most, searchBackfillBounds.concurrency);
  assert.equal(
    storage.rows("SELECT count(*) AS n FROM search_pages")[0].n,
    searchBackfillBounds.batch,
  );
  assert.equal(catalog.searchBackfill.state.name, "scheduled");
  assert.ok(storage.alarmAt >= start + SEARCH_BACKFILL_PAUSE_MS);
  await catalog.alarm();
  assert.equal(storage.rows("SELECT count(*) AS n FROM search_pages")[0].n, count);
  assert.deepEqual(catalog.searchBackfill.state, { name: "complete" });
});

test("with the gate off the alarm does nothing", async (t) => {
  const f = await catalogFixture(t, { sql: true });
  f.env.PAGES_SEARCH_INDEX = "false";
  f.env.PAGES_MCP_EVENTS = "false";
  const catalog = f.catalog(owner);
  await catalog.ctx.storage.put(`page/${id(1)}`, { page_id: id(1), title: "Plan" });
  await catalog.alarm();
  assert.equal(catalog.ctx.storage.executed, 0);
  assert.equal(catalog.ctx.storage.alarmAt, null);
});

/** A Catalog with search on, its owner's search, and Page hosts whose
 * `/internal/search-sync` runs `answer(n, request)`. */
async function backfillWorld(t) {
  const f = await catalogFixture(t, { sql: true });
  const catalog = f.catalog(owner);
  const storage = catalog.ctx.storage;
  const token = f.auth.apiKey();
  const asked = [];
  const host = (n, answer) =>
    f.pages.set(id(n), {
      async fetch(request) {
        if (new URL(request.url).pathname === "/internal/catalog")
          return Response.json({ page_id: id(n), title: "Shared", state: "active" });
        asked.push(n);
        return answer(request);
      },
    });
  const push = async (n, { source = "owned", time = at(n) } = {}) => {
    const response = await catalog.fetch(
      new Request("https://pages.internal/internal/search-push", {
        method: "POST",
        body: JSON.stringify({ source, push: { ...plan(n, "egret"), content_updated_at: time } }),
      }),
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const search = async () => {
    const response = await catalog.fetch(
      new Request("https://pages.invalid/internal/catalog", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, [CATALOG_LANE_HEADER]: SEARCH_LANE },
        body: JSON.stringify({ operation: "search_pages", arguments: { query: "egret" } }),
      }),
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  return { f, catalog, storage, asked, host, push, search };
}

test("a Page whose host declines this account stops counting and is not asked again", async (t) => {
  const w = await backfillWorld(t);
  // A link-audience reader's entry: the host's title projection made it,
  // and this account is not a recipient.
  await w.storage.put(`shared/${id(1)}`, { page_id: id(1), title: "Linked", shared: true });
  // A Page whose host cannot open its documents.
  await w.storage.put(`page/${id(2)}`, { page_id: id(2), title: "Unopened" });
  await w.storage.put(`page/${id(3)}`, { page_id: id(3), title: "Fine" });
  w.host(1, () => Response.json({ outcome: "synced", recipient: false }));
  w.host(2, () => Response.json({ outcome: "unavailable", recipient: false }));
  w.host(3, async () => {
    await w.push(3);
    return Response.json({ outcome: "synced", recipient: true });
  });

  assert.deepEqual((await w.search()).indexing, { pending: 3 });
  await w.catalog.alarm();
  assert.deepEqual(w.asked.sort(), [1, 2, 3]);
  assert.deepEqual(
    w.storage.rows("SELECT page_id, attempts, eligible FROM search_backfill ORDER BY page_id"),
    [
      { page_id: id(1), attempts: 0, eligible: 0 },
      { page_id: id(2), attempts: 0, eligible: 0 },
    ],
  );
  assert.deepEqual(w.catalog.searchBackfill.state, { name: "complete" });

  // Compared again, neither counts and nothing is asked.
  w.asked.length = 0;
  w.catalog.searchBackfill.changed();
  const again = await w.search();
  assert.equal(again.indexing, null);
  assert.deepEqual(w.catalog.searchBackfill.state, { name: "complete" });
  await w.catalog.alarm();
  assert.deepEqual(w.asked, []);

  // A direct grant later: the host's push applies and the Page is ordinary
  // again.
  assert.equal((await w.push(1, { source: "shared" })).applied, true);
  assert.deepEqual(
    w.storage.rows("SELECT page_id FROM search_backfill").map((row) => row.page_id),
    [id(2)],
  );
});

test("a host that does not answer keeps the backoff path", async (t) => {
  const w = await backfillWorld(t);
  await w.storage.put(`page/${id(1)}`, { page_id: id(1), title: "Down" });
  w.host(1, () => Response.json({ error: "busy" }, { status: 503 }));
  assert.deepEqual((await w.search()).indexing, { pending: 1 });
  await w.catalog.alarm();
  assert.deepEqual(w.storage.rows("SELECT page_id, attempts, eligible FROM search_backfill"), [
    { page_id: id(1), attempts: 1, eligible: 1 },
  ]);
  assert.deepEqual((await w.search()).indexing, { pending: 1 });
});

test("a complete row older than its entry's content time is asked for; equal or newer is not", async (t) => {
  const w = await backfillWorld(t);
  // Page 1's entry moved on while the gate was off; Page 2's matches.
  await w.storage.put(`page/${id(1)}`, {
    page_id: id(1),
    title: "Edited",
    content_updated_at: at(9),
  });
  await w.storage.put(`page/${id(2)}`, {
    page_id: id(2),
    title: "Same",
    content_updated_at: at(2),
  });
  await w.storage.put(`shared/${id(3)}`, {
    page_id: id(3),
    title: "Shared",
    shared: true,
    content_updated_at: at(1),
  });
  await w.push(1, { time: at(1) });
  await w.push(2, { time: at(2) });
  await w.push(3, { source: "shared", time: at(5) });
  w.host(1, async () => {
    await w.push(1, { time: at(9) });
    return Response.json({ outcome: "synced", recipient: true });
  });
  assert.deepEqual((await w.search()).indexing, { pending: 1 });
  await w.catalog.alarm();
  assert.deepEqual(w.asked, [1]);
  assert.equal(
    w.storage.rows("SELECT content_ms FROM search_pages WHERE page_id = ?", id(1))[0].content_ms,
    Date.parse(at(9)),
  );
  assert.deepEqual(w.catalog.searchBackfill.state, { name: "complete" });
});

test("an entry written while a pass waits on a host makes the next search compare again", async (t) => {
  const w = await backfillWorld(t);
  await w.storage.put(`page/${id(1)}`, { page_id: id(1), title: "First" });
  let release;
  const paused = new Promise((resolve) => (release = resolve));
  let reached;
  const asked = new Promise((resolve) => (reached = resolve));
  w.host(1, async () => {
    reached();
    await paused;
    await w.push(1);
    return Response.json({ outcome: "synced", recipient: true, state: "active" });
  });
  assert.deepEqual((await w.search()).indexing, { pending: 1 });
  const pass = w.catalog.alarm();
  await asked;
  // A Page created while the pass waits: the pass compared without it.
  await w.catalog.storage.put(`page/${id(2)}`, { page_id: id(2), title: "Second" });
  assert.equal(w.catalog.searchBackfill.state.changed, true);
  release();
  await pass;
  assert.deepEqual(w.catalog.searchBackfill.state, { name: "unknown" });
  const next = await w.search();
  assert.deepEqual(next.indexing, { pending: 1 });
  assert.equal(w.catalog.searchBackfill.state.name, "scheduled");
});

test("the sweep asks about rows the entries do not list and settles each by its host's answer", async (t) => {
  const w = await backfillWorld(t);
  // Rows with no entry: pushed earlier, when the account still listed them.
  for (const n of [1, 2, 3, 4, 5, 6, 7]) await w.push(n, { source: n === 3 ? "owned" : "shared" });
  // 1: purged. 2: alive, access gone. 3: a Project content document (synced).
  // 4: does not answer. 5: access gone, but a new grant's push lands while
  // the pass waits. 6: recipient still true, but sync failed (backs off, not
  // settled). 7: recipient still true, and the host cannot open the Page
  // (settled, as a listed Page is).
  w.host(1, () => Response.json({ outcome: "unavailable", recipient: false, state: "deleted" }));
  w.host(2, () => Response.json({ outcome: "synced", recipient: false, state: "active" }));
  w.host(3, () => Response.json({ outcome: "synced", recipient: true, state: "active" }));
  w.host(4, () => Response.json({ error: "busy" }, { status: 503 }));
  w.host(5, async () => {
    await w.catalog.fetch(
      new Request("https://pages.internal/internal/search-push", {
        method: "POST",
        body: JSON.stringify({
          source: "shared",
          push: { ...plan(5, "egret"), acl_revision: 2, revision: 2, snapshot: "snapshot-2" },
        }),
      }),
    );
    return Response.json({ outcome: "synced", recipient: false, state: "active" });
  });
  w.host(6, () => Response.json({ outcome: "failed", recipient: true, state: "active" }));
  w.host(7, () => Response.json({ outcome: "unavailable", recipient: true, state: "active" }));

  assert.deepEqual((await w.search()).indexing, { pending: 7 });
  await w.catalog.alarm();
  assert.deepEqual(w.asked.sort(), [1, 2, 3, 4, 5, 6, 7]);
  const rows = Object.fromEntries(
    w.storage
      .rows("SELECT page_id, removed, acl_revision FROM search_pages")
      .map((row) => [row.page_id, row]),
  );
  assert.equal(rows[id(1)], undefined, "a deleted Page loses every row");
  assert.equal(
    w.storage.rows("SELECT count(*) AS n FROM search_sections WHERE page_id = ?", id(1))[0].n,
    0,
  );
  assert.deepEqual(rows[id(2)], { page_id: id(2), removed: 1, acl_revision: 1 });
  assert.equal(rows[id(3)].removed, 0, "the content document keeps its text");
  assert.equal(rows[id(4)].removed, 0);
  assert.deepEqual(rows[id(5)], { page_id: id(5), removed: 0, acl_revision: 2 });
  assert.equal(rows[id(6)].removed, 0);
  assert.equal(rows[id(7)].removed, 0, "a row its host cannot open keeps its text");
  assert.deepEqual(
    w.storage.rows("SELECT page_id, attempts, eligible FROM search_backfill ORDER BY page_id"),
    [
      { page_id: id(3), attempts: 0, eligible: 0 },
      { page_id: id(4), attempts: 1, eligible: 1 },
      { page_id: id(6), attempts: 1, eligible: 1 },
      { page_id: id(7), attempts: 0, eligible: 0 },
    ],
  );
  // Pages 4, 5, and 6 are still unlisted and not settled, so they remain pending;
  // the two settled rows and the answered Pages are not.
  w.catalog.searchBackfill.changed();
  assert.deepEqual((await w.search()).indexing, { pending: 3 });
});

test("serialized setAlarm prevents stale overwrites, skips superseded targets, and fences late failures", async () => {
  const arms = [];
  const applied = [];
  const errors = [];
  let now = 10_000;
  const backfill = new SearchBackfill({
    now: () => now,
    arm: (at) =>
      new Promise((resolve, reject) => {
        arms.push({
          at,
          resolve: () => {
            applied.push(at);
            resolve();
          },
          reject,
        });
      }),
    pass: async () => ({ remaining: 0, retryAt: null }),
    onError: (error) => errors.push(error),
  });

  // First notice starts arm(20_000); while it is in flight, 15_000 and then
  // 10_000 supersede it. Only 10_000 runs after 20_000 finishes, so storage
  // never ends on 20_000 and intermediate 15_000 is skipped.
  const first = backfill.notice({ due: 0, retryAt: 20_000 });
  await Promise.resolve();
  const middle = backfill.notice({ due: 0, retryAt: 15_000 });
  const third = backfill.notice({ due: 1, retryAt: null });
  assert.equal(arms.length, 1);
  assert.equal(arms[0].at, 20_000);
  arms[0].reject(new Error("stale arm failed"));
  await first;
  await middle;
  await Promise.resolve();
  assert.equal(arms.length, 2, "superseded 15_000 was skipped");
  assert.equal(arms[1].at, 10_000);
  arms[1].resolve();
  await third;
  assert.deepEqual(applied, [10_000]);
  assert.deepEqual(backfill.state, { name: "scheduled", at: 10_000, attempt: 0 });
  assert.equal(errors.length, 1);

  // Even when a slower earlier arm succeeds, the newer sooner arm runs after it
  // so storage finishes on the sooner deadline.
  now = 12_000;
  const slow = backfill.notice({ due: 0, retryAt: 9_000 });
  await Promise.resolve();
  const sooner = backfill.notice({ due: 0, retryAt: 8_000 });
  assert.equal(arms.length, 3);
  arms[2].resolve();
  await slow;
  await Promise.resolve();
  assert.equal(arms.length, 4);
  assert.equal(arms[3].at, 8_000);
  arms[3].resolve();
  await sooner;
  assert.deepEqual(applied, [10_000, 9_000, 8_000]);

  // If alarm() runs while a new arm is in flight and that arm later rejects,
  // unarmed is cleanly rejected instead of throwing MachineError.
  now = 15_000;
  const during = backfill.notice({ due: 0, retryAt: 7_000 });
  await Promise.resolve();
  const ran = backfill.alarm();
  await ran;
  assert.deepEqual(backfill.state, { name: "complete" });
  arms[4].reject(new Error("late arm failed"));
  await during;
  assert.deepEqual(backfill.state, { name: "complete" });
  assert.equal(errors.length, 2);
});

test("backfillPass clears instead of settling an unlisted Page that became listed mid-pass", async (t) => {
  const storage = sqliteObject(t);
  migrateSearchIndex(storage);
  const makePush = (n, title) => ({
    page_id: id(n),
    lifecycle_revision: 1,
    acl_revision: 1,
    revision: 1,
    builder_version: SEARCH_BUILDER_VERSION,
    title,
    content_updated_at: at(n),
    snapshot: `snap-${n}`,
    order: [],
    rows: [],
  });
  const nowMs = Date.parse(at(10));
  applyPagePush(storage, makePush(1, "Newly restored page"), { source: "owned", now: nowMs });
  applyPagePush(storage, makePush(2, "Project content doc"), { source: "owned", now: nowMs });
  applyPagePush(storage, makePush(3, "Unopened unlisted doc"), { source: "owned", now: nowMs });
  applyPagePush(storage, makePush(4, "Transient isListed error"), { source: "owned", now: nowMs });

  let listedNow = new Set();
  await backfillPass({
    storage,
    candidates: [],
    ask: async (pageId) => {
      // Simulate Page 1 being restored/listed while the sweep was in flight.
      if (pageId === id(1)) listedNow.add(id(1));
      if (pageId === id(3)) return { outcome: "unavailable", recipient: true, state: "active" };
      return { outcome: "synced", recipient: true, state: "active" };
    },
    isListed: (pageId) => {
      if (pageId === id(4)) throw new Error("transient storage read error");
      return listedNow.has(pageId);
    },
    now: () => nowMs + 1_000,
  });

  // Page 1 became listed mid-pass -> cleared; Page 2 (Project content doc) and
  // Page 3 (unopened format) -> settled at eligible = 0; Page 4 (isListed threw)
  // -> isolated to per-Page backoff without aborting the rest of the batch.
  assert.deepEqual(
    storage.rows("SELECT page_id, attempts, eligible FROM search_backfill ORDER BY page_id"),
    [
      { page_id: id(2), attempts: 0, eligible: 0 },
      { page_id: id(3), attempts: 0, eligible: 0 },
      { page_id: id(4), attempts: 1, eligible: 1 },
    ],
  );
});
