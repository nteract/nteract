import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { SEARCH_PUSH_KEY } from "./search-push.ts";
import { Page } from "./index.ts";
import { Storage } from "./trash-fixture.mjs";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";
import { pageState } from "./authz.ts";
import {
  applyPagePush,
  clearSearchText,
  migrateSearchIndex,
  removePage,
} from "./user-search-index.ts";

// Search push on a real Page host: real tool, sharing and lifecycle paths,
// in-memory host storage, and a Catalog namespace whose search routes apply
// what they receive to a real index per principal.

const pageId = "55555555-5555-4555-8555-555555555555";
const VIEWER = "user:anaconda-fixture:viewer";
const requestFor = (token, path, body) =>
  new Request(`https://pages.invalid${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "x-pages-driver": "ChatGPT" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const contextFor = (storage, held) => ({
  id: { name: pageId },
  storage,
  blockConcurrencyWhile: (fn) => fn(),
  waitUntil: (work) => held.push(work),
});

/** A Page host and its readers' indexes. `gate: true` leaves
 * PAGES_SEARCH_INDEX unset, so search is on as by default; `gate: false`
 * sets it to `false`. */
async function host(t, { gate }) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const storage = new Storage();
  const calls = [];
  const held = [];
  const indexes = new Map();
  /** Principals whose Catalog answers 503. */
  const down = new Set();
  const indexOf = (principal) => {
    if (!indexes.has(principal)) {
      const index = sqliteObject(t);
      migrateSearchIndex(index);
      indexes.set(principal, index);
    }
    return indexes.get(principal);
  };
  /** A Catalog's answer to a host call: its search routes apply to the
   * principal's index, every other route answers ok. */
  const answer = (principal, path, body) => {
    if (path === "/internal/search-push")
      return Response.json(applyPagePush(indexOf(principal), body.push, { source: body.source }));
    if (path === "/internal/search-remove")
      return Response.json(
        removePage(indexOf(principal), {
          pageId: body.page_id,
          aclRevision: body.acl_revision,
          lifecycleRevision: body.lifecycle_revision,
        }),
      );
    return Response.json({ ok: true });
  };
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    DB: sqliteD1(t).open(),
    ...(!gate && { PAGES_SEARCH_INDEX: "false" }),
    CATALOGS: {
      getByName: (principal) => ({
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          const body = await request.json();
          calls.push({ principal, path, body });
          if (down.has(principal)) return Response.json({ error: "busy" }, { status: 503 });
          return answer(principal, path, body);
        },
      }),
    },
  };
  const pages = [];
  t.after(async () => {
    for (const page of pages) {
      page.contentActivity?.stop();
      page.searchPush?.stop();
      await page.plain?.close();
    }
  });
  const page = new Page(contextFor(storage, held), env);
  pages.push(page);
  await page.ready;
  await page.documentReady();
  const owner = auth.apiKey();
  const call = async (path, body, token = owner) => {
    const response = await page.fetch(requestFor(token, path, body));
    return { status: response.status, body: await response.json() };
  };
  const tool = (operation, args) =>
    call("/internal/tool", { operation, arguments: { page_id: pageId, ...args } });
  // Everything the host holds on its requests.
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) {
      await Promise.all(held.splice(0));
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const searchCalls = () => calls.filter(({ path }) => path.startsWith("/internal/search-"));
  /** What `principal`'s index holds for the Page: its section text, or
   * `removed`, or undefined. */
  const indexed = (principal) => {
    const index = indexOf(principal);
    const [row] = index.rows("SELECT removed FROM search_pages WHERE page_id = ?", pageId);
    if (!row) return undefined;
    if (row.removed) return "removed";
    return index
      .rows(
        "SELECT body FROM search_sections WHERE page_id = ? AND kind = 'section' ORDER BY ordinal",
        pageId,
      )
      .map((section) => section.body);
  };
  const create = async () => {
    const response = await call("/internal/create", {
      page_id: pageId,
      title: "Launch plan",
      markdown: "We ship on Friday.",
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    await settle();
  };
  const editText = async (nonce) => {
    const read = await tool("read_page", { comments: "none" });
    const edit = await tool("edit_page", {
      revision: read.body.revision,
      nonce,
      operations: [
        {
          op: "replace_match",
          node_id: read.body.outline.entries[0].node_id,
          match_text: "Friday",
          replacement: "Monday",
        },
      ],
    });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    await settle();
  };
  const setRole = async (role, nonce) => {
    // The owner shares from the browser; their API key can't.
    const session = await browserSession(env, `user:anaconda-fixture:${auth.subject}`, {
      origin: "https://pages.invalid",
    });
    const shared = requestFor("", "/internal/access", {
      action: "set_role",
      principal: VIEWER,
      role,
      expected_revision: page.metadata.acl?.revision ?? 0,
      nonce,
    });
    shared.headers.delete("authorization");
    for (const [name, value] of Object.entries(session)) shared.headers.set(name, value);
    const response = await page.fetch(shared);
    assert.equal(response.status, 200, await response.clone().text());
    await settle();
  };
  const hostSync = (headers = {}, body) =>
    page.fetch(
      new Request("https://pages.internal/internal/search-sync", {
        method: "POST",
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
  const trash = async () => {
    const read = await tool("read_page", { comments: "none" });
    const trashed = await call("/internal/trash", {
      page_id: pageId,
      revision: read.body.revision,
      nonce: "search-push-host-trash",
    });
    assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
    await settle();
  };
  return {
    page,
    storage,
    calls,
    searchCalls,
    indexed,
    create,
    editText,
    setRole,
    tool,
    call,
    settle,
    hostSync,
    trash,
    down,
    indexOf,
  };
}

test("with the gate off the host calls no search route and stores no search record", async (t) => {
  const h = await host(t, { gate: false });
  await h.create();
  await h.editText("search-push-host-off-edit");
  await h.setRole("viewer", "search-push-host-off-share");
  assert.equal(h.page.searchPush, null);
  assert.deepEqual(h.searchCalls(), []);
  assert.equal(await h.storage.get(SEARCH_PUSH_KEY), undefined);
  assert.equal(h.storage.values.has(SEARCH_PUSH_KEY), false);
  assert.equal((await h.hostSync()).status, 404);
});

test("with the gate on, edits, shares, revocations, Trash and restore reach the indexes", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const owner = h.page.metadata.owner;
  // The creation's own request ran the first pass.
  assert.deepEqual(h.indexed(owner), ["We ship on Friday."]);

  await h.editText("search-push-host-edit");
  assert.deepEqual(h.indexed(owner), ["We ship on Monday."]);
  const record = await h.storage.get(SEARCH_PUSH_KEY);
  assert.deepEqual(record.held, { [owner]: record.revision });

  await h.setRole("viewer", "search-push-host-share");
  const shared = h.searchCalls().filter(({ principal }) => principal === VIEWER);
  assert.equal(shared[0].path, "/internal/search-push");
  assert.equal(shared[0].body.source, "shared");
  assert.deepEqual(h.indexed(VIEWER), ["We ship on Monday."]);

  const before = h.searchCalls().length;
  await h.setRole(null, "search-push-host-revoke");
  const [removal] = h.searchCalls().slice(before);
  assert.equal(removal.principal, VIEWER);
  assert.equal(removal.path, "/internal/search-remove");
  assert.equal(removal.body.acl_revision, h.page.metadata.acl.revision);
  assert.equal(h.indexed(VIEWER), "removed");
  assert.deepEqual(Object.keys((await h.storage.get(SEARCH_PUSH_KEY)).held), [owner]);

  const read = await h.tool("read_page", { comments: "none" });
  const trashed = await h.call("/internal/trash", {
    page_id: pageId,
    revision: read.body.revision,
    nonce: "search-push-host-trash",
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  await h.settle();
  assert.equal(h.indexed(owner), "removed");
  assert.deepEqual((await h.storage.get(SEARCH_PUSH_KEY)).held, {});

  const restored = await h.call("/internal/restore", {
    page_id: pageId,
    nonce: "search-push-host-restore",
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  await h.settle();
  assert.deepEqual(h.indexed(owner), ["We ship on Monday."]);
});

test("/internal/search-sync answers the pass outcome and whether the asker is a recipient", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const owner = h.page.metadata.owner;
  const synced = await h.hostSync();
  assert.equal(synced.status, 200);
  assert.deepEqual(await synced.json(), { outcome: "synced", recipient: false, state: "active" });
  // The owner's Catalog lost its rows; it names itself and gets them back.
  clearSearchText(h.indexOf(owner));
  const before = h.searchCalls().length;
  const asked = await h.hostSync({}, { recipient: owner });
  assert.deepEqual(await asked.json(), { outcome: "synced", recipient: true, state: "active" });
  assert.equal(h.searchCalls().length > before, true);
  assert.deepEqual(h.indexed(owner), ["We ship on Friday."]);
  // A Catalog that is not a recipient is told so and gets nothing.
  const stranger = await h.hostSync({}, { recipient: VIEWER });
  assert.deepEqual(await stranger.json(), {
    outcome: "synced",
    recipient: false,
    state: "active",
  });
  assert.equal(
    h.searchCalls().some(({ principal }) => principal === VIEWER),
    false,
  );
  assert.equal((await h.hostSync({}, { recipient: 7 })).status, 400);
  for (const headers of [{ authorization: "Bearer token" }, { cookie: "session=1" }]) {
    const refused = await h.hostSync(headers);
    assert.equal(refused.status, 403);
  }
});

test("a purge stops the writer; the record stays for the removals", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  assert.ok(await h.storage.get(SEARCH_PUSH_KEY));
  await h.page.applyLifecycle([{ type: "closePolicy" }, { type: "deleteDocument" }], {});
  assert.equal(h.page.searchPush.state.name, "stopped");
  assert.ok(await h.storage.get(SEARCH_PUSH_KEY));
  const synced = await h.hostSync();
  assert.deepEqual(await synced.json(), { outcome: "stopped", recipient: false, state: "active" });
});

test("a purge repeats until every reader's index has removed the Page", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const owner = h.page.metadata.owner;
  await h.setRole("viewer", "search-push-host-purge-share");
  assert.deepEqual(h.indexed(VIEWER), ["We ship on Friday."]);
  // The viewer's Catalog is down when the Page goes to Trash.
  h.down.add(VIEWER);
  await h.trash();
  assert.equal(h.indexed(owner), "removed");
  assert.deepEqual(h.indexed(VIEWER), ["We ship on Friday."]);
  assert.deepEqual((await h.storage.get(SEARCH_PUSH_KEY)).held, { [VIEWER]: 0 });

  const preview = await h.call("/internal/purge", { page_id: pageId, action: "preview" });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const confirm = () =>
    h.call("/internal/purge", {
      page_id: pageId,
      action: "confirm",
      preview_token: preview.body.preview_token,
      nonce: "search-push-host-purge",
    });
  const failed = await confirm();
  assert.ok(failed.status >= 500, JSON.stringify(failed));
  assert.deepEqual(h.indexed(VIEWER), ["We ship on Friday."]);
  assert.deepEqual((await h.storage.get(SEARCH_PUSH_KEY)).held, { [VIEWER]: 0 });

  h.down.delete(VIEWER);
  const retried = await confirm();
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(pageState(h.page.metadata), "deleted");
  assert.equal(h.indexed(VIEWER), "removed");
  const [row] = h
    .indexOf(VIEWER)
    .rows("SELECT lifecycle_revision FROM search_pages WHERE page_id = ?", pageId);
  assert.equal(row.lifecycle_revision, h.page.metadata.lifecycleRevision);
  assert.equal(await h.storage.get(SEARCH_PUSH_KEY), undefined);
});

test("a deleted Page answers from its record and sends the removals its record still names", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  await h.setRole("viewer", "search-push-host-deleted-share");
  assert.deepEqual(h.indexed(VIEWER), ["We ship on Friday."]);
  // The gate was off when the Page was purged: no removal left the host,
  // and its record still names both readers.
  // A host that booted with the gate off has no writer.
  h.page.env.PAGES_SEARCH_INDEX = "false";
  h.page.searchPush.stop();
  h.page.searchPush = null;
  await h.trash();
  const preview = await h.call("/internal/purge", { page_id: pageId, action: "preview" });
  const purged = await h.call("/internal/purge", {
    page_id: pageId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "search-push-host-deleted-purge",
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  await h.settle();
  assert.equal(pageState(h.page.metadata), "deleted");
  assert.deepEqual(h.indexed(VIEWER), ["We ship on Friday."]);
  assert.ok(await h.storage.get(SEARCH_PUSH_KEY));

  delete h.page.env.PAGES_SEARCH_INDEX;
  // The viewer's Catalog is down at first: the answer still comes, and the
  // record keeps the viewer for the next ask.
  h.down.add(VIEWER);
  const first = await h.hostSync({}, { recipient: VIEWER });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    outcome: "unavailable",
    recipient: false,
    state: "deleted",
  });
  assert.deepEqual(Object.keys((await h.storage.get(SEARCH_PUSH_KEY)).held), [VIEWER]);
  h.down.delete(VIEWER);
  // A new object over the same storage, as after an eviction, answers from
  // the record without booting.
  const fresh = new Page(contextFor(h.storage, []), h.page.env);
  t.after(() => fresh.plain?.close());
  await fresh.ready;
  const second = await fresh.fetch(
    new Request("https://pages.internal/internal/search-sync", {
      method: "POST",
      body: JSON.stringify({ recipient: VIEWER }),
    }),
  );
  assert.deepEqual(await second.json(), {
    outcome: "unavailable",
    recipient: false,
    state: "deleted",
  });
  assert.equal(fresh.startup.name, "metadata");
  assert.equal(h.indexed(VIEWER), "removed");
  assert.equal(await h.storage.get(SEARCH_PUSH_KEY), undefined);
});

test("a host with no writer still says whether the asker is a recipient", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const owner = h.page.metadata.owner;
  h.page.searchPush.stop();
  h.page.searchPush = null;
  const asked = await h.hostSync({}, { recipient: owner });
  assert.deepEqual(await asked.json(), {
    outcome: "unavailable",
    recipient: true,
    state: "active",
  });
  const stranger = await h.hostSync({}, { recipient: VIEWER });
  assert.deepEqual(await stranger.json(), {
    outcome: "unavailable",
    recipient: false,
    state: "active",
  });
});
