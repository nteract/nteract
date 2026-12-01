import assert from "node:assert/strict";
import { test } from "node:test";
import { tools } from "../mcp.mjs";
import { proposeAccessUpdate } from "./access.mjs";
import { SqlStorage } from "./catalog-fixture.mjs";
import { CATALOG_LANE_HEADER, INBOX_LANE } from "./catalog-lanes.mjs";
import { world } from "./projects-fixture.mjs";
import { applyInboxPush, migrateCommentInbox } from "./user-comment-inbox.mjs";

// The comment inbox's person-facing operations through the public gateway:
// real Catalogs over SQLite, and real Page hosts answering the shared-Page
// check. The rows are applied to each inbox as a host's push would apply
// them; comment-inbox-host.test.mjs covers the push itself.

const OTHER = "user:fixture:other";
const person = (principal) => ({ principal, displayName: "Person", driver: "Browser" });
const thread = (thread_id, message_id, author) => ({
  thread_id,
  status: "open",
  quote: "",
  opening: "Opening",
  message_count: 1,
  participating: true,
  actors: [author],
  last: { message_id, created_at: "2026-11-30T12:00:00.000Z", author, preview: "Preview" },
});

/** A world whose Catalogs keep inboxes. `push(principal, pageId, threads,
 * source)` applies one Page's rows to `principal`'s inbox at the next push
 * revision; `share(pageId, principal, role)` sets a direct role. */
async function inboxWorld(t) {
  const w = await world(t, { storage: () => new SqlStorage(t) });
  delete w.env.PAGES_COMMENT_INBOX;
  let revision = 0;
  const push = (principal, pageId, threads, source = "owned") => {
    const storage = w.catalogStorage(principal);
    migrateCommentInbox(storage);
    return applyInboxPush(
      storage,
      {
        page_id: pageId,
        title: "Plan",
        acl_revision: 1,
        lifecycle_revision: 1,
        revision: ++revision,
        truncated: false,
        threads,
      },
      { source },
    );
  };
  const create = async (title = "Plan") => {
    const created = await w.createPage({ title, markdown: "We ship on Friday." });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await w.settle();
    return created.body.page_id;
  };
  const share = async (pageId, principal, role) => {
    const host = w.page(pageId);
    const owner = { principal: w.owner, canWrite: true, expiresAt: Date.now() + 60_000 };
    const acl = proposeAccessUpdate(host.metadata, owner, {
      principal,
      role,
      expected_revision: host.metadata.acl?.revision ?? 0,
    }).acl;
    host.metadata = { ...host.metadata, acl };
    await host.ctx.storage.put("host/document", host.metadata);
  };
  const list = (who, args) => w.call(who, "list_comment_inbox", args);
  const mark = (who, args) => w.call(who, "mark_comment_inbox_read", args);
  const ids = (answer) => answer.body.threads.map((row) => row.thread_id);
  return { w, push, create, share, list, mark, ids };
}

test("an owner lists its own rows without asking any Page host", async (t) => {
  const { w, push, create, list, ids } = await inboxWorld(t);
  const pageId = await create();
  push(w.owner, pageId, [thread("a", "m1", person(OTHER)), thread("b", "m2", person(w.owner))]);
  w.faults.set(pageId, "before");
  const answer = await list("owner");
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(ids(answer), ["a"], "the default view is unread");
  assert.equal(w.faults.get(pageId), "before", "no request reached the Page host");
  assert.equal(answer.body.partial, false);
  assert.equal(answer.body.next_before, null);
  assert.equal(answer.body.principal, w.owner);
  assert.deepEqual(answer.body.unread, { total: 1, shared: 0, pages: { [pageId]: 1 } });
  const [row] = answer.body.threads;
  assert.equal(row.page_id, pageId);
  assert.equal(row.source, "owned");
  assert.equal(row.unread, true);
  assert.equal(row.last.message_id, "m1");
  assert.deepEqual(ids(await list("owner", { view: "open" })), ["a", "b"]);
});

test("a shared row is listed only while the Page host admits the account", async (t) => {
  const { w, push, create, share, list, ids } = await inboxWorld(t);
  const open = await create("Open to the member");
  const closed = await create("Closed to the member");
  await share(open, w.member, "commenter");
  // The member wrote on both Pages once; its access to the second lapsed,
  // and the host kept pushing.
  push(w.member, open, [thread("kept", "m1", person(OTHER))], "shared");
  push(w.member, closed, [thread("lapsed", "m2", person(OTHER))], "shared");

  const answer = await list("member");
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(ids(answer), ["kept"]);
  assert.equal(answer.body.partial, false);
  assert.deepEqual(
    answer.body.unread,
    { total: 2, shared: 2, pages: { [open]: 1, [closed]: 1 } },
    "the count makes no access check and says which part is shared",
  );

  await share(open, w.member, null);
  assert.deepEqual(ids(await list("member")), [], "a revoked member sees nothing of the row");
});

test("a Page host that does not answer leaves its rows out and says partial", async (t) => {
  const { w, push, create, share, list, ids } = await inboxWorld(t);
  const up = await create("Up");
  const down = await create("Down");
  for (const pageId of [up, down]) await share(pageId, w.member, "viewer");
  push(w.member, up, [thread("up", "m1", person(OTHER))], "shared");
  push(w.member, down, [thread("down", "m2", person(OTHER))], "shared");
  w.faults.set(down, "before");
  const answer = await list("member");
  assert.deepEqual(ids(answer), ["up"]);
  assert.equal(answer.body.partial, true);
  const again = await list("member");
  assert.deepEqual(ids(again), ["down", "up"], "newest arrival first, once the host answers");
  assert.equal(again.body.partial, false);
});

test("pages follow next_before even when the check leaves a page empty", async (t) => {
  const { w, push, create, share, list, ids } = await inboxWorld(t);
  const open = await create("Open");
  const closed = await create("Closed");
  await share(open, w.member, "viewer");
  push(w.member, open, [thread("old", "m1", person(OTHER))], "shared");
  push(w.member, closed, [thread("hidden", "m2", person(OTHER))], "shared");
  const first = await list("member", { limit: 1 });
  assert.deepEqual(ids(first), [], "the newest row is on a Page the member cannot open");
  assert.equal(typeof first.body.next_before, "number");
  const second = await list("member", { limit: 1, before: first.body.next_before });
  assert.deepEqual(ids(second), ["old"]);
  assert.equal(second.body.next_before, null);
  assert.deepEqual(ids(await list("member", { after: first.body.cursor })), []);
});

test("a mark reads a thread, and mark-all reads what the listing showed", async (t) => {
  const { w, push, create, list, mark, ids } = await inboxWorld(t);
  const pageId = await create();
  push(w.owner, pageId, [thread("a", "m1", person(OTHER)), thread("b", "m2", person(OTHER))]);
  // The inbox holds the Page, so the mark asks no host.
  w.faults.set(pageId, "before");
  const marked = await mark("owner", {
    page_id: pageId,
    marks: [{ thread_id: "a", message_id: "m1" }],
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  assert.deepEqual(marked.body.unread, { total: 1, shared: 0, pages: { [pageId]: 1 } });
  assert.equal(w.faults.get(pageId), "before");
  const listing = await list("owner");
  assert.deepEqual(ids(listing), ["b"]);
  const all = await mark("owner", { through: listing.body.cursor });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(all.body.unread, { total: 0, shared: 0, pages: {} });
});

test("a mark ahead of the push needs a Page the account can open", async (t) => {
  const { w, push, create, share, list, mark, ids } = await inboxWorld(t);
  const pageId = await create();
  const marks = [{ thread_id: "a", message_id: "m1" }];
  // The member's view of the Page showed the thread before any push arrived.
  await share(pageId, w.member, "commenter");
  const ahead = await mark("member", { page_id: pageId, marks });
  assert.equal(ahead.status, 200, JSON.stringify(ahead.body));
  push(w.member, pageId, [thread("a", "m1", person(OTHER))], "shared");
  assert.deepEqual(ids(await list("member")), [], "the mark held until its push");

  const stranger = await mark("stranger", { page_id: pageId, marks });
  assert.equal(stranger.status, 404, JSON.stringify(stranger.body));
  assert.equal(stranger.body.code, "page_not_found");
  const unknown = await mark("owner", { page_id: crypto.randomUUID(), marks });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));

  const other = await create("Other");
  w.faults.set(other, "before");
  const unavailable = await mark("owner", { page_id: other, marks });
  assert.equal(unavailable.status, 503, JSON.stringify(unavailable.body));
  assert.equal(unavailable.body.code, "page_unavailable");
  const retried = await mark("owner", { page_id: other, marks });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
});

test("malformed calls are refused before anything is asked or written", async (t) => {
  const { w, create, list, mark } = await inboxWorld(t);
  const pageId = await create();
  w.faults.set(pageId, "before");
  for (const [call, args, code] of [
    [list, { view: "everything" }, "invalid_comment_inbox"],
    [list, { limit: 0 }, "invalid_comment_inbox"],
    [list, { query: "x" }, "invalid_arguments"],
    [mark, {}, "invalid_comment_inbox"],
    [mark, { page_id: pageId, marks: [] }, "invalid_comment_inbox"],
    [mark, { page_id: pageId, marks: [{ thread_id: "a" }] }, "invalid_comment_inbox"],
    [mark, { through: -1 }, "invalid_comment_inbox"],
    [mark, { through: 1, page_id: pageId }, "invalid_comment_inbox"],
  ]) {
    const refused = await call("owner", args);
    assert.equal(refused.status, 400, JSON.stringify([args, refused.body]));
    assert.equal(refused.body.code, code, JSON.stringify(args));
  }
  assert.equal(w.faults.get(pageId), "before", "no refusal reached the Page host");
});

test("a read-only key lists and cannot mark", async (t) => {
  const { w, push, create, list, mark, ids } = await inboxWorld(t);
  const pageId = await create();
  push(w.owner, pageId, [thread("a", "m1", person(OTHER))]);
  assert.deepEqual(ids(await list("reader")), ["a"]);
  const refused = await mark("reader", {
    page_id: pageId,
    marks: [{ thread_id: "a", message_id: "m1" }],
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.deepEqual(ids(await list("owner")), ["a"]);
});

test("with the inbox off both operations are unknown", async (t) => {
  const { w, list, mark } = await inboxWorld(t);
  w.env.PAGES_COMMENT_INBOX = "false";
  for (const answer of [await list("owner"), await mark("owner", { through: 0 })]) {
    assert.equal(answer.status, 404, JSON.stringify(answer.body));
    assert.equal(answer.body.code, "comment_inbox_unavailable");
  }
});

test("the inbox operations are /api/tools only: no MCP tool describes them", async (t) => {
  const { w } = await inboxWorld(t);
  for (const name of ["list_comment_inbox", "mark_comment_inbox_read"]) {
    assert.equal(
      tools.some((tool) => tool.name === name),
      false,
    );
    const viaMcp = await w.mcp("owner", name, {});
    assert.equal(viaMcp.isError, true);
    assert.equal(viaMcp.body.code, "unknown_tool");
  }
});

test("the Catalog's inbox lane takes only the inbox's operations", async (t) => {
  const { w } = await inboxWorld(t);
  const send = (operation) =>
    w.catalog(w.owner).fetch(
      new Request("https://pages.internal/internal/catalog", {
        method: "POST",
        headers: {
          authorization: `Bearer ${w.token("owner")}`,
          [CATALOG_LANE_HEADER]: INBOX_LANE,
        },
        body: JSON.stringify({ operation, arguments: {} }),
      }),
    );
  assert.equal((await send("list_pages")).status, 400);
  assert.equal((await send("list_comment_inbox")).status, 200);
});
