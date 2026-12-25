import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { SqlStorage } from "./catalog-fixture.mjs";
import { DEFAULT_SEARCH_INDEX_EPOCH } from "./search-gate.ts";
import { Page } from "./index.ts";
import { DocumentPolicy } from "./policy.ts";
import { plainStub } from "./plain-stub.mjs";
import { Storage, immutableHeaders, world } from "./projects-fixture.mjs";
import { SEARCH_PUSH_KEY } from "./search-push.ts";
import { clearSearchText } from "./user-search-index.ts";

// Body-text search end to end in one process: real Page hosts push to real
// Catalogs (SQLite behind each Catalog's storage), and search_pages goes
// through the public gateway. Nothing between the two sides is stubbed.

/**
 * The Projects world with SQL Catalogs, and Page hosts whose document handle
 * emits `change` with patches, as the repository's DocHandle does, so content
 * activity (and the search push beside each flush) runs on edits.
 * `setGate(on)` sets PAGES_SEARCH_INDEX for every object at once: `true`
 * unsets it (search on, the default), a string is that label, and `false`
 * is `false` (search off).
 */
async function searchWorld(t, { gate = true, newcomer = false } = {}) {
  const w = await world(t, { storage: () => new SqlStorage(t), search: true });
  if (!newcomer) await w.arrive("member");
  const setGate = (on) => {
    if (on === true) delete w.env.PAGES_SEARCH_INDEX;
    else w.env.PAGES_SEARCH_INDEX = on === false ? "false" : on;
  };
  setGate(gate);
  const docs = new Map();
  /** A Page host over `storage`, loading its document from `docs`. */
  const host = (pageId, storage) => {
    const listeners = new Set();
    const handle = {
      doc: () => docs.get(pageId),
      async update(fn) {
        const before = docs.get(pageId);
        const heads = before && A.getHeads(before);
        const after = fn(before);
        docs.set(pageId, after);
        if (!heads) return;
        const patches = A.diff(after, heads, A.getHeads(after));
        if (patches.length) for (const listener of Array.from(listeners)) listener({ patches });
      },
      broadcast() {},
      on(type, listener) {
        if (type === "change") listeners.add(listener);
      },
      off(type, listener) {
        if (type === "change") listeners.delete(listener);
      },
    };
    const page = Object.assign(Object.create(Page.prototype), {
      env: w.env,
      ready: Promise.resolve(),
      tail: Promise.resolve(),
      ctx: { id: { name: pageId }, storage, waitUntil: (promise) => w.jobs.push(promise) },
      wires: new Set(),
      serverSenderId: "server-sender",
      repo: {
        async import(bytes) {
          docs.set(pageId, A.load(bytes));
          return handle;
        },
        async find() {
          return handle;
        },
        async flush() {},
        async delete() {},
      },
    });
    page.plain = plainStub(page.repo);
    page.policy = new DocumentPolicy({
      metadata: (identity) => page.enforcedMetadata(identity),
      projectUnavailable: (identity) => page.projectUnavailable(identity),
    });
    w.pages.set(pageId, page);
    return page;
  };
  w.env.PAGES = {
    getByName: (pageId) => ({
      fetch: async (request) =>
        immutableHeaders(await (w.pages.get(pageId) ?? host(pageId, new Storage())).fetch(request)),
    }),
  };
  t.after(() => {
    for (const page of w.pages.values()) stopHost(page);
  });
  /** A new Page object over the same durable storage and document, as after
   * an eviction or a deploy, booted from its stored record. */
  const restart = async (pageId) => {
    const old = w.pages.get(pageId);
    stopHost(old);
    const page = host(pageId, old.ctx.storage);
    page.metadata = await old.ctx.storage.get("host/document");
    await page.loadDocument();
    return page;
  };
  const create = async (title, markdown) => {
    const created = await w.createPage({ title, markdown });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await w.settle();
    return created.body;
  };
  const edit = async (pageId, operations) => {
    const read = await w.call("owner", "read_page", { page_id: pageId, comments: "none" });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const edited = await w.call("owner", "edit_page", {
      page_id: pageId,
      revision: read.body.revision,
      nonce: w.key(),
      operations,
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    await w.settle();
    return edited.body;
  };
  const aclRevision = new Map();
  const setRole = async (pageId, role) => {
    const result = await w.call("owner", "manage_page_access", {
      page_id: pageId,
      action: "set_role",
      principal: w.member,
      role,
      expected_revision: aclRevision.get(pageId) ?? 0,
      nonce: w.key(),
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    aclRevision.set(pageId, w.pages.get(pageId).metadata.acl.revision);
    await w.settle();
  };
  const search = async (who, args) => {
    const answer = await w.call(who, "search_pages", args);
    await w.settle();
    return answer;
  };
  const found = async (who, query) => {
    const answer = await search(who, { query });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body.results.map((result) => result.page_id);
  };
  /** What `principal`'s index holds for a Page: `removed`, `indexed`, or
   * undefined when it has no row or no index yet. */
  const indexed = (principal, pageId) => {
    const storage = w.catalogStorage(principal);
    const [table] = storage.rows(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'search_pages'",
    );
    if (!table) return undefined;
    const [row] = storage.rows("SELECT removed FROM search_pages WHERE page_id = ?", pageId);
    if (!row) return undefined;
    return row.removed ? "removed" : "indexed";
  };
  /** Run `principal`'s Catalog alarm while it is armed, as the runtime
   * would, at most `most` times. Returns how many ran. */
  const backfill = async (principal, most = 5) => {
    const catalog = w.catalog(principal);
    const storage = w.catalogStorage(principal);
    let passes = 0;
    while (storage.alarmAt !== null && passes < most) {
      storage.alarmAt = null;
      passes++;
      await catalog.alarm();
      await w.settle();
    }
    return passes;
  };
  /** `principal`'s section rows for a Page, title row included. */
  const sectionCount = (principal, pageId) =>
    w
      .catalogStorage(principal)
      .rows("SELECT count(*) AS n FROM search_sections WHERE page_id = ?", pageId)[0].n;
  /** Every `/internal/search-sync` a Catalog sends, as `[pageId, recipient]`. */
  const syncs = [];
  const hosts = w.env.PAGES;
  w.env.PAGES = {
    getByName: (pageId) => ({
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/internal/search-sync")
          syncs.push([pageId, (await request.clone().json()).recipient]);
        return hosts.getByName(pageId).fetch(request);
      },
    }),
  };
  const purge = async (pageId) => {
    const trashed = await w.call("owner", "delete_page", { page_id: pageId, nonce: w.key() });
    assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
    const preview = await w.call("owner", "purge_page", { page_id: pageId, action: "preview" });
    const purged = await w.call("owner", "purge_page", {
      page_id: pageId,
      action: "confirm",
      preview_token: preview.body.preview_token,
      nonce: w.key(),
    });
    assert.equal(purged.status, 200, JSON.stringify(purged.body));
    await w.settle();
  };
  return {
    ...w,
    setGate,
    restart,
    create,
    edit,
    setRole,
    search,
    found,
    indexed,
    backfill,
    sectionCount,
    syncs,
    purge,
  };
}

function stopHost(page) {
  page.contentActivity?.stop();
  page.pageCard?.stop();
  page.searchPush?.stop();
}

test("with PAGES_SEARCH_INDEX unset, a new Page is indexed and search_pages finds it", async (t) => {
  const w = await searchWorld(t);
  assert.equal("PAGES_SEARCH_INDEX" in w.env, false);
  const { page_id: pageId } = await w.create("Default ledger", "The dunlin feeds at the tideline.");
  assert.equal(w.indexed(w.owner, pageId), "indexed");
  const answer = await w.search("owner", { query: "dunlin" });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    answer.body.results.map((result) => [result.page_id, result.source]),
    [[pageId, "owned"]],
  );
  assert.equal(answer.body.indexing, null);
  // The Catalog's index is current under the default label.
  assert.deepEqual(w.catalogStorage(w.owner).rows("SELECT label FROM search_epoch"), [
    { label: DEFAULT_SEARCH_INDEX_EPOCH },
  ]);
});

test("a Page shared before someone's first visit is found once they search", async (t) => {
  const w = await searchWorld(t, { newcomer: true });
  const { page_id: pageId } = await w.create("Theta ledger", "The sanderling runs.");
  await w.setRole(pageId, "viewer");
  // The first request is a listing, as Home's is. The search it leads to finds
  // the Page unindexed and asks its host, whose record says it was pushed.
  assert.equal((await w.call("member", "list_pages", {})).body.pages[0]?.page_id, pageId);
  await w.search("member", { query: "sanderling" });
  await w.backfill(w.member);
  assert.deepEqual(await w.found("member", "sanderling"), [pageId]);
});

test("an account that only ever searches finds a Page shared with it later", async (t) => {
  const w = await searchWorld(t, { newcomer: true });
  assert.deepEqual(await w.found("member", "turnstone"), []);
  const { page_id: pageId } = await w.create("Iota ledger", "The turnstone flips a shell.");
  await w.setRole(pageId, "viewer");
  assert.deepEqual(await w.found("member", "turnstone"), [pageId]);
});

test("an owner finds a Page by body and title; sharing, revoking, Trash and restore move it", async (t) => {
  const w = await searchWorld(t);
  const { page_id: pageId } = await w.create(
    "Quarterly zephyr review",
    "Opening notes.\n\n## Field notes\n\nThe heron nested by the reservoir.",
  );
  await w.edit(pageId, [{ op: "insert_markdown", markdown: "A kingfisher dove twice." }]);

  const body = await w.search("owner", { query: "kingfisher" });
  assert.equal(body.status, 200, JSON.stringify(body.body));
  assert.equal(body.body.indexing, null);
  const [hit] = body.body.results;
  assert.equal(hit?.page_id, pageId, JSON.stringify(body.body));
  assert.equal(hit.source, "owned");
  // The same search over /mcp, where the tool is listed with search on.
  const overMcp = await w.mcp("owner", "search_pages", { query: "kingfisher" });
  assert.equal(overMcp.isError, false, JSON.stringify(overMcp.body));
  assert.equal(overMcp.body.results[0]?.page_id, pageId);
  assert.match(overMcp.body.results[0].url, new RegExp(`/p/${pageId}`));
  assert.equal(hit.title, "Quarterly zephyr review");
  const section = hit.sections.find((candidate) =>
    candidate.snippet.text.toLowerCase().includes("kingfisher"),
  );
  assert.ok(section, JSON.stringify(hit.sections));
  const { text, marks } = section.snippet;
  assert.ok(marks.length > 0, JSON.stringify(section));
  assert.ok(
    marks.some(([from, to]) => text.slice(from, to).toLowerCase() === "kingfisher"),
    JSON.stringify(section.snippet),
  );
  // The paragraph sits under its heading, and the anchor is that heading's.
  assert.equal(section.heading, "Field notes");
  const read = await w.call("owner", "read_page", { page_id: pageId, include_content: false });
  const heading = read.body.outline.entries.find((entry) => entry.heading === "Field notes");
  assert.ok(heading?.anchor, JSON.stringify(read.body.outline));
  assert.equal(section.anchor, heading.anchor);

  assert.deepEqual(await w.found("owner", "zephyr"), [pageId]);
  // The member has nothing yet.
  assert.deepEqual(await w.found("member", "kingfisher"), []);
  assert.equal(w.indexed(w.member, pageId), undefined);

  await w.setRole(pageId, "viewer");
  assert.equal(w.indexed(w.member, pageId), "indexed");
  const shared = await w.search("member", { query: "heron" });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.deepEqual(
    shared.body.results.map((result) => [result.page_id, result.source]),
    [[pageId, "shared"]],
  );

  await w.setRole(pageId, null);
  // The host's removal reached the member's index, not only the host check.
  assert.equal(w.indexed(w.member, pageId), "removed");
  assert.deepEqual(await w.found("member", "heron"), []);
  assert.deepEqual(await w.found("owner", "heron"), [pageId]);

  const trashed = await w.call("owner", "delete_page", { page_id: pageId, nonce: w.key() });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  await w.settle();
  assert.equal(w.indexed(w.owner, pageId), "removed");
  assert.deepEqual(await w.found("owner", "kingfisher"), []);

  const restored = await w.call("owner", "restore_page", { page_id: pageId, nonce: w.key() });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  await w.settle();
  assert.equal(w.indexed(w.owner, pageId), "indexed");
  assert.deepEqual(await w.found("owner", "kingfisher"), [pageId]);
});

test("Pages made with the gate off reach the index through the backfill once it is on", async (t) => {
  const w = await searchWorld(t, { gate: false });
  const first = await w.create("Alpha ledger", "The osprey circles the bay.");
  const second = await w.create("Beta ledger", "The osprey dives at noon.");
  const pageIds = [first.page_id, second.page_id];

  // A deploy turns the gate on: every object restarts under it.
  w.setGate(true);
  for (const pageId of pageIds) await w.restart(pageId);
  const catalog = w.catalog(w.owner);
  const storage = w.catalogStorage(w.owner);
  for (const pageId of pageIds) assert.equal(w.indexed(w.owner, pageId), undefined, pageId);
  assert.equal(storage.alarmAt, null);

  const before = await w.search("owner", { query: "osprey" });
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual(before.body.results, []);
  assert.deepEqual(before.body.indexing, { pending: 2 });
  assert.ok(storage.alarmAt !== null, "the search armed the backfill alarm");

  // Fire the alarm while it is armed, as the runtime would. One pass asks
  // both hosts, and the backfill then has nothing left to arm for.
  let passes = 0;
  while (storage.alarmAt !== null && passes < 5) {
    storage.alarmAt = null;
    passes++;
    await catalog.alarm();
    await w.settle();
  }
  assert.equal(passes, 1);
  assert.equal(storage.alarmAt, null);
  assert.equal(catalog.searchBackfill.state.name, "complete");
  for (const pageId of pageIds) assert.equal(w.indexed(w.owner, pageId), "indexed", pageId);
  const after = await w.search("owner", { query: "osprey" });
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.deepEqual(after.body.results.map((result) => result.page_id).sort(), [...pageIds].sort());
  assert.equal(after.body.indexing, null);
});

test("a Catalog that cleared its text gets it back in one backfill pass", async (t) => {
  const w = await searchWorld(t);
  const { page_id: pageId } = await w.create("Delta ledger", "The curlew calls at dusk.");
  const catalog = w.catalog(w.owner);
  const storage = w.catalogStorage(w.owner);
  // A rebuild clears the text; the host's record still says it is current.
  clearSearchText(storage);
  const before = await w.search("owner", { query: "curlew" });
  assert.deepEqual(before.body.results, []);
  assert.deepEqual(before.body.indexing, { pending: 1 });
  storage.alarmAt = null;
  await catalog.alarm();
  await w.settle();
  assert.equal(catalog.searchBackfill.state.name, "complete");
  assert.deepEqual(storage.rows("SELECT * FROM search_backfill"), []);
  assert.deepEqual(await w.found("owner", "curlew"), [pageId]);
});

test("with the gate off no host keeps a push record, no Catalog runs SQL, and search is refused", async (t) => {
  const w = await searchWorld(t, { gate: false });
  w.env.PAGES_MCP_EVENTS = "false";
  const { page_id: pageId } = await w.create("Gamma ledger", "The plover runs.");
  await w.edit(pageId, [{ op: "insert_markdown", markdown: "A plover again." }]);
  await w.setRole(pageId, "viewer");
  await w.setRole(pageId, null);
  const trashed = await w.call("owner", "delete_page", { page_id: pageId, nonce: w.key() });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  const restored = await w.call("owner", "restore_page", { page_id: pageId, nonce: w.key() });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  await w.settle();

  for (const who of ["owner", "member"]) {
    const refused = await w.search(who, { query: "plover" });
    assert.equal(refused.status, 404, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "search_unavailable");
  }
  // Over /mcp the tool is not listed, so a call names no tool.
  const unlisted = await w.mcp("owner", "search_pages", { query: "plover" });
  assert.equal(unlisted.isError, true);
  assert.equal(unlisted.body.code, "unknown_tool");
  for (const [id, page] of w.pages) {
    assert.equal(page.searchPush ?? null, null, id);
    assert.equal(page.ctx.storage.values.has(SEARCH_PUSH_KEY), false, id);
  }
  for (const principal of [w.owner, w.member]) {
    const storage = w.catalogStorage(principal);
    assert.equal(storage.executed, 0, principal);
    assert.equal(storage.alarmAt, null, principal);
  }
});

test("a new gate label marks every row incomplete once, and the backfill restores them", async (t) => {
  const w = await searchWorld(t);
  const { page_id: pageId } = await w.create("Epsilon ledger", "The godwit wades.");
  const storage = w.catalogStorage(w.owner);
  assert.deepEqual(await w.found("owner", "godwit"), [pageId]);
  assert.equal(w.catalog(w.owner).searchBackfill.state.name, "complete");

  w.setGate("2");
  const first = await w.search("owner", { query: "godwit" });
  // The text stays while the host is asked again.
  assert.deepEqual(
    first.body.results.map((result) => result.page_id),
    [pageId],
  );
  assert.deepEqual(first.body.indexing, { pending: 1 });
  assert.deepEqual(storage.rows("SELECT complete FROM search_pages"), [{ complete: 0 }]);
  assert.equal(await w.backfill(w.owner), 1);
  assert.deepEqual(storage.rows("SELECT complete FROM search_pages"), [{ complete: 1 }]);
  assert.deepEqual(storage.rows("SELECT label FROM search_epoch"), [{ label: "2" }]);
  // Under the same label nothing is marked again.
  const again = await w.search("owner", { query: "godwit" });
  assert.equal(again.body.indexing, null);
  assert.deepEqual(storage.rows("SELECT complete FROM search_pages"), [{ complete: 1 }]);
});

test("a Page purged while the gate was off leaves no text in any reader's index", async (t) => {
  const w = await searchWorld(t);
  const { page_id: pageId } = await w.create("Zeta ledger", "The avocet sweeps the mud.");
  await w.setRole(pageId, "viewer");
  assert.ok(w.sectionCount(w.owner, pageId) > 0);
  assert.ok(w.sectionCount(w.member, pageId) > 0);

  // A deploy turns the gate off; the host restarts without a writer, and
  // the purge sends no removal.
  w.setGate(false);
  await w.restart(pageId);
  await w.purge(pageId);
  assert.ok(w.sectionCount(w.member, pageId) > 0, "the member still holds the text");
  assert.ok(await w.pages.get(pageId).ctx.storage.get(SEARCH_PUSH_KEY));

  // Search comes back under a new label: both accounts search, and their
  // backfills ask the Page's host.
  w.setGate("2");
  for (const who of ["owner", "member"]) {
    const answer = await w.search(who, { query: "avocet" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.results, []);
  }
  await w.backfill(w.owner);
  await w.backfill(w.member);
  // The owner's entries no longer list the Page: its sweep asked anyway.
  assert.ok(w.syncs.some(([id, recipient]) => id === pageId && recipient === w.owner));
  for (const principal of [w.owner, w.member]) {
    assert.equal(w.sectionCount(principal, pageId), 0, principal);
    const [row] = w
      .catalogStorage(principal)
      .rows("SELECT removed FROM search_pages WHERE page_id = ?", pageId);
    assert.ok(!row || row.removed === 1, principal);
  }
  assert.equal(await w.pages.get(pageId).ctx.storage.get(SEARCH_PUSH_KEY), undefined);
  for (const who of ["owner", "member"])
    assert.equal((await w.search(who, { query: "avocet" })).body.indexing, null, who);
});

test("a Page edited while the gate was off is current in a direct reader's index after its backfill", async (t) => {
  const w = await searchWorld(t);
  const { page_id: pageId } = await w.create("Eta ledger", "The dunlin feeds.");
  await w.setRole(pageId, "viewer");
  assert.deepEqual(await w.found("member", "dunlin"), [pageId]);

  w.setGate(false);
  await w.restart(pageId);
  await w.edit(pageId, [{ op: "insert_markdown", markdown: "A whimbrel lands." }]);
  // A deploy turns the gate back on under a new label. The member's entry
  // has no newer content time, so only the label tells its index to ask.
  w.setGate("2");
  await w.restart(pageId);
  const before = await w.search("member", { query: "whimbrel" });
  assert.deepEqual(before.body.results, []);
  assert.deepEqual(before.body.indexing, { pending: 1 });
  await w.backfill(w.member);
  assert.deepEqual(await w.found("member", "whimbrel"), [pageId]);
});

test("a Project's content document is asked about once and then left alone", async (t) => {
  const w = await searchWorld(t);
  const project = await w.createProject("Launch", "Kickoff with the sanderling crew.");
  await w.settle();
  const contentId = project.document_id;
  assert.equal(w.indexed(w.owner, contentId), "indexed");

  const first = await w.search("owner", { query: "sanderling" });
  assert.deepEqual(first.body.indexing, { pending: 1 });
  await w.backfill(w.owner);
  const asked = () => w.syncs.filter(([pageId]) => pageId === contentId).length;
  assert.equal(asked(), 1);
  assert.equal(w.indexed(w.owner, contentId), "indexed");
  assert.equal(w.catalog(w.owner).searchBackfill.state.name, "complete");

  // The entries change and the backfill compares again: nothing to ask.
  await w.create("Theta ledger", "Unrelated text.");
  assert.equal((await w.search("owner", { query: "sanderling" })).body.indexing, null);
  await w.backfill(w.owner);
  assert.equal(asked(), 1);
});

test("a settled Page is asked again under a new label: an edit to a Project's content made with the gate off arrives", async (t) => {
  const w = await searchWorld(t);
  const project = await w.createProject("Launch", "Kickoff with the sanderling crew.");
  await w.settle();
  const contentId = project.document_id;
  assert.equal((await w.search("owner", { query: "sanderling" })).body.indexing.pending, 1);
  await w.backfill(w.owner);
  const asked = () => w.syncs.filter(([pageId]) => pageId === contentId).length;
  assert.equal(asked(), 1);
  const settled = () =>
    w
      .catalogStorage(w.owner)
      .rows("SELECT eligible FROM search_backfill WHERE page_id = ?", contentId);
  assert.deepEqual(settled(), [{ eligible: 0 }]);

  // With the gate off, the Project's content changes; nothing is pushed.
  w.setGate(false);
  await w.restart(contentId);
  const read = await w.call("owner", "read_page", {
    project_id: project.project_id,
    comments: "none",
  });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const edited = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: read.body.revision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "A turnstone joins the crew." }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await w.settle();
  const turnstone = () =>
    w
      .catalogStorage(w.owner)
      .rows(
        "SELECT count(*) AS n FROM search_sections WHERE page_id = ? AND body LIKE '%turnstone%'",
        contentId,
      )[0].n;
  assert.equal(turnstone(), 0);

  // Back on under a new label: the settled content document is asked again,
  // brought current, and settled again.
  w.setGate("2");
  await w.restart(contentId);
  assert.equal((await w.search("owner", { query: "turnstone" })).body.indexing.pending, 1);
  await w.backfill(w.owner);
  assert.equal(asked(), 2);
  assert.ok(turnstone() > 0);
  assert.deepEqual(settled(), [{ eligible: 0 }]);
});

test("a cold Catalog alarm with ctx.id.name undefined still indexes using its persisted principal", async (t) => {
  const w = await searchWorld(t, { gate: false });
  // Create a Page while search is off so it needs backfill once search turns on.
  const { page_id: pageId } = await w.create("Cold alarm notes", "Curlew nesting along the ridge.");
  w.setGate("1");
  await w.restart(pageId);

  // First search remembers the owner's principal in DO storage and arms the alarm.
  const first = await w.search("owner", { query: "curlew" });
  assert.deepEqual(first.body.indexing, { pending: 1 });

  // Simulate a cold DO alarm wake where Cloudflare leaves `ctx.id.name` undefined.
  const catalog = w.catalog(w.owner);
  const originalName = catalog.ctx.id.name;
  catalog.ctx.id = { ...catalog.ctx.id, name: undefined };
  catalog.searchPrincipal = undefined;
  try {
    await catalog.alarm();
  } finally {
    catalog.ctx.id = { ...catalog.ctx.id, name: originalName };
  }

  assert.equal(w.indexed(w.owner, pageId), "indexed");
  assert.deepEqual(
    w
      .catalogStorage(w.owner)
      .rows("SELECT eligible FROM search_backfill WHERE page_id = ?", pageId),
    [],
    "Page must be indexed rather than marked eligible = 0",
  );
  const after = await w.search("owner", { query: "curlew" });
  assert.deepEqual(
    after.body.results.map((r) => r.page_id),
    [pageId],
  );
});

test("a cold Catalog alarm with no known principal backs off the pass without poisoning per-Page attempts", async (t) => {
  const w = await searchWorld(t, { gate: false });
  const { page_id: pageId } = await w.create("Unknown principal notes", "Avocet roost at dusk.");
  w.setGate("1");
  await w.restart(pageId);

  const first = await w.search("owner", { query: "avocet" });
  assert.deepEqual(first.body.indexing, { pending: 1 });

  // Wipe both ctx.id.name and search_owner: the pass must fail once at the
  // machine level instead of sending `{}` or adding per-Page backoff rows.
  const catalog = w.catalog(w.owner);
  const originalName = catalog.ctx.id.name;
  catalog.ctx.id = { ...catalog.ctx.id, name: undefined };
  catalog.searchPrincipal = undefined;
  w.catalogStorage(w.owner).sql.exec("DELETE FROM search_owner");
  try {
    await catalog.alarm();
  } finally {
    catalog.ctx.id = { ...catalog.ctx.id, name: originalName };
  }

  assert.equal(catalog.searchBackfill.state.name, "scheduled");
  assert.equal(catalog.searchBackfill.state.attempt, 1);
  assert.deepEqual(
    w
      .catalogStorage(w.owner)
      .rows("SELECT page_id, attempts, eligible FROM search_backfill WHERE page_id = ?", pageId),
    [],
    "unknown principal must not poison per-Page backoff or mark Pages ineligible",
  );
});

test("an owned Page restored during an unlisted backfill sweep is recognized as listed and not settled", async (t) => {
  const w = await searchWorld(t);
  const { page_id: pageId } = await w.create("Mid-pass restore", "Sandpiper along the marsh.");
  // Leave the row indexed while temporarily hiding its Catalog `page/` entry
  // before the sweep starts, then restore the `page/` entry while `askSearchSync`
  // is in flight (real `page/` entries carry no `state` field).
  const catalog = w.catalog(w.owner);
  const entry = await catalog.storage.get(`page/${pageId}`);
  assert.equal(entry.state, undefined, "real Catalog page/ entries have no state field");
  await catalog.storage.delete(`page/${pageId}`);
  const originalAsk = catalog.askSearchSync.bind(catalog);
  catalog.askSearchSync = async (id, recipient) => {
    if (id === pageId) await catalog.storage.put(`page/${pageId}`, entry);
    return originalAsk(id, recipient);
  };
  try {
    const first = await w.search("owner", { query: "sandpiper" });
    assert.deepEqual(first.body.indexing, { pending: 1 });
    await catalog.alarm();
  } finally {
    catalog.askSearchSync = originalAsk;
  }

  assert.deepEqual(
    w
      .catalogStorage(w.owner)
      .rows("SELECT page_id, eligible FROM search_backfill WHERE page_id = ?", pageId),
    [],
    "restored owned Page must be cleared rather than marked eligible = 0",
  );
});
