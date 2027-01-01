import assert from "node:assert/strict";
import { test } from "node:test";
import { tools } from "../mcp.ts";
import { proposeAccessUpdate } from "./access.ts";
import { SqlStorage } from "./catalog-fixture.mjs";
import { CATALOG_LANE_HEADER, INBOX_LANE } from "./catalog-lanes.ts";
import { world } from "./projects-fixture.mjs";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { readInbox } from "./comment-inbox-read.ts";
import { applyInboxPush, markInboxRead, migrateCommentInbox } from "./user-comment-inbox.ts";

// The comment inbox's person-facing operations through the public gateway:
// real Catalogs over SQLite, and real Page hosts answering the shared-Page
// check. The rows are applied to each inbox as a host's push would apply
// them; comment-inbox-host.test.mjs covers the push itself.

const OTHER = "user:fixture:other";
const person = (principal) => ({ principal, displayName: "Person", driver: "Browser" });
const thread = (thread_id, message_id, author, extra = {}) => ({
  thread_id,
  status: "open",
  quote: "",
  opening: "Opening",
  message_count: 1,
  participating: true,
  actors: [author],
  last: { message_id, created_at: "2026-11-30T12:00:00.000Z", author, preview: "Preview" },
  ...extra,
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
  assert.deepEqual(answer.body.unread, { total: 1, shared: 0, waiting: 1, pages: { [pageId]: 1 } });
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
    { total: 2, shared: 2, waiting: 2, pages: { [open]: 1 } },
    "the sums make no access check; a Page is named only once its host confirms",
  );

  await share(open, w.member, null);
  const revoked = await list("member");
  assert.deepEqual(ids(revoked), [], "a revoked member sees nothing of the row");
  assert.deepEqual(revoked.body.unread, { total: 2, shared: 2, waiting: 2, pages: {} });
});

test("a shared row on a Page in Trash is left out", async (t) => {
  const { w, push, create, share, list, ids } = await inboxWorld(t);
  const pageId = await create();
  await share(pageId, w.member, "viewer");
  push(w.member, pageId, [thread("a", "m1", person(OTHER))], "shared");
  assert.deepEqual(ids(await list("member")), ["a"]);
  const trashed = await w.call("owner", "delete_page", { page_id: pageId, nonce: w.key() });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  await w.settle();
  // The removal that follows a move to Trash has not reached this inbox.
  assert.deepEqual(push(w.member, pageId, [thread("a", "m1", person(OTHER))], "shared"), {
    applied: true,
  });
  const answer = await list("member");
  assert.deepEqual(ids(answer), []);
  assert.equal(answer.body.partial, false, "a Page in Trash is denied, not unavailable");
  assert.deepEqual(answer.body.unread.pages, {});
});

test("a shared Page whose documents this build does not open lists no row", async (t) => {
  const { w, push, create, share, list, ids } = await inboxWorld(t);
  const pageId = await create();
  await share(pageId, w.member, "viewer");
  push(w.member, pageId, [thread("a", "m1", person(OTHER))], "shared");
  assert.deepEqual(ids(await list("member")), ["a"]);
  // read_page refuses this Page's body to everyone, so its stored quotes
  // and previews are returned to no member either.
  const host = w.page(pageId);
  host.metadata = { ...host.metadata, documentFormats: { "pages.page": 99, "pages.comments": 1 } };
  await host.ctx.storage.put("host/document", host.metadata);
  const answer = await list("member");
  assert.deepEqual(ids(answer), []);
  assert.equal(answer.body.partial, false);
  assert.deepEqual(answer.body.unread.pages, {});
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
  assert.deepEqual(answer.body.unread, { total: 2, shared: 2, waiting: 2, pages: { [up]: 1 } });
  // The partial answer's cursor is already past the row it left out, so a
  // reader that kept it would never be shown that row.
  assert.deepEqual(ids(await list("member", { after: answer.body.cursor })), []);
  const again = await list("member");
  assert.deepEqual(ids(again), ["down", "up"], "the same call again, once the host answers");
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
  assert.deepEqual(marked.body, {
    held: true,
    unread: { total: 1, shared: 0, waiting: 1, pages: { [pageId]: 1 } },
  });
  assert.equal(w.faults.get(pageId), "before");
  const listing = await list("owner");
  assert.deepEqual(ids(listing), ["b"]);
  const all = await mark("owner", { through: listing.body.cursor });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(all.body, { unread: { total: 0, shared: 0, waiting: 0, pages: {} } });
  const ahead = await mark("owner", { through: listing.body.cursor + 1 });
  assert.equal(ahead.status, 400, "a cursor no listing returned");
  assert.equal(ahead.body.code, "invalid_comment_inbox");
});

test("waiting counts the threads the account takes part in, and its mark-all reads only those", async (t) => {
  const { w, push, create, list, mark, ids } = await inboxWorld(t);
  const pageId = await create();
  push(w.owner, pageId, [
    thread("joined", "m1", person(OTHER)),
    thread("owned-only", "m2", person(OTHER), { participating: false }),
  ]);
  const waiting = await list("owner", { view: "waiting" });
  assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
  assert.deepEqual(ids(waiting), ["joined"], "the waiting view lists what waiting counts");
  assert.deepEqual(waiting.body.unread, {
    total: 2,
    shared: 0,
    waiting: 1,
    pages: { [pageId]: 2 },
  });
  const all = await mark("owner", { through: waiting.body.cursor, view: "waiting" });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  const left = { total: 1, shared: 0, waiting: 0, pages: { [pageId]: 1 } };
  assert.deepEqual(all.body, { unread: left });
  assert.deepEqual(
    ids(await list("owner")),
    ["owned-only"],
    "the thread never joined stays unread",
  );
  const rest = await mark("owner", { through: waiting.body.cursor, view: "unread" });
  assert.deepEqual(rest.body.unread, { total: 0, shared: 0, waiting: 0, pages: {} });
});

test("a mark is kept only for a Page the inbox holds, and asks no Page host", async (t) => {
  const { w, push, create, share, list, mark, ids } = await inboxWorld(t);
  const pageId = await create();
  const marks = [{ thread_id: "a", message_id: "m1" }];
  await share(pageId, w.member, "commenter");
  w.faults.set(pageId, "before");
  const kept = () =>
    w.catalogStorage(w.member).sql.exec("SELECT count(*) AS n FROM comment_inbox_reads").one().n;
  // The member's view of the Page showed the thread before the Page's first
  // push reached this inbox. Nothing would remove a mark kept now if the
  // Page were deleted, so none is kept, and the answer says so.
  await list("member");
  const ahead = await mark("member", { page_id: pageId, marks });
  assert.equal(ahead.status, 200, JSON.stringify(ahead.body));
  assert.equal(ahead.body.held, false);
  assert.deepEqual(ahead.body.unread, { total: 0, shared: 0, waiting: 0, pages: {} });
  assert.equal(kept(), 0);
  push(w.member, pageId, [thread("a", "m1", person(OTHER))], "shared");
  const again = await mark("member", { page_id: pageId, marks });
  assert.equal(again.body.held, true);
  assert.deepEqual(
    again.body.unread,
    { total: 0, shared: 0, waiting: 0, pages: {} },
    "a mark names only the account's own Pages in its counts",
  );
  assert.equal(w.faults.get(pageId), "before", "no mark reached the Page host");
  w.faults.delete(pageId);
  assert.deepEqual(ids(await list("member")), []);

  const project = await mark("owner", { page_id: `prj_${crypto.randomUUID()}`, marks });
  assert.equal(project.status, 400, JSON.stringify(project.body));
  assert.equal(project.body.code, "project_id_as_page_id");
  const invalid = await mark("owner", { page_id: "not-a-page", marks });
  assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  assert.equal(invalid.body.code, "invalid_page_id");
});

test("a mark that names another account is refused before anything is written", async (t) => {
  const { w, push, create, list, mark, ids } = await inboxWorld(t);
  const pageId = await create();
  push(w.owner, pageId, [thread("a", "m1", person(OTHER)), thread("b", "m2", person(OTHER))]);
  const marks = [{ thread_id: "a", message_id: "m1" }];
  const listing = await list("owner");
  for (const args of [
    { page_id: pageId, marks, expected_principal: OTHER },
    { through: listing.body.cursor, expected_principal: OTHER },
  ]) {
    const refused = await mark("owner", args);
    assert.equal(refused.status, 403, JSON.stringify([args, refused.body]));
    assert.equal(refused.body.code, "inbox_other_account");
    assert.deepEqual(ids(await list("owner")), ["a", "b"], "nothing was marked");
  }
  // The signed-in account's own name, or none, marks as before.
  const own = await mark("owner", { page_id: pageId, marks, expected_principal: w.owner });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.deepEqual(ids(await list("owner")), ["b"]);
  const all = await mark("owner", { through: (await list("owner")).body.cursor });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(ids(await list("owner")), []);
});

test("a listing's rows and counts are one reading of the inbox", async (t) => {
  const storage = sqliteObject(t);
  migrateCommentInbox(storage);
  const PAGE = "00000001-0000-4000-8000-000000000000";
  applyInboxPush(
    storage,
    {
      page_id: PAGE,
      title: "Plan",
      acl_revision: 1,
      lifecycle_revision: 1,
      revision: 1,
      truncated: false,
      threads: [thread("a", "m1", person(OTHER))],
    },
    { source: "shared" },
  );
  // Another tab marks the thread read while the Page host is being asked.
  const confirm = async () => {
    markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id: "m1" }] });
    return /** @type {const} */ ("ok");
  };
  const answer = await readInbox({
    storage,
    principal: "user:fixture:me",
    args: {},
    confirm,
    map: (items, _limit, task) => Promise.all(items.map(task)),
    concurrency: 1,
  });
  assert.deepEqual(
    answer.threads.map((row) => [row.thread_id, row.unread]),
    [["a", true]],
  );
  assert.deepEqual(answer.unread, { total: 1, shared: 1, waiting: 1, pages: { [PAGE]: 1 } });
});

test("malformed calls are refused before anything is asked or written", async (t) => {
  const { w, create, list, mark } = await inboxWorld(t);
  const pageId = await create();
  const marks = [{ thread_id: "a", message_id: "m1" }];
  w.faults.set(pageId, "before");
  for (const [call, args, code] of [
    [list, { view: "everything" }, "invalid_comment_inbox"],
    [list, { limit: 0 }, "invalid_comment_inbox"],
    [list, { query: "x" }, "invalid_arguments"],
    [mark, {}, "invalid_comment_inbox"],
    [mark, { page_id: pageId, marks: [] }, "invalid_comment_inbox"],
    [mark, { page_id: pageId, marks: [{ thread_id: "a" }] }, "invalid_comment_inbox"],
    [mark, { through: -1 }, "invalid_comment_inbox"],
    [mark, { through: 1 }, "invalid_comment_inbox"],
    [mark, { through: 1, page_id: pageId }, "invalid_comment_inbox"],
    [mark, { through: 0, view: "open" }, "invalid_comment_inbox"],
    [mark, { through: 0, view: null }, "invalid_comment_inbox"],
    [mark, { through: 0, view: "" }, "invalid_comment_inbox"],
    [mark, { page_id: pageId, marks, view: null }, "invalid_comment_inbox"],
    [mark, { page_id: pageId, marks, view: "waiting" }, "invalid_comment_inbox"],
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

test("with the inbox off both operations are unknown, and so is the agent's queue", async (t) => {
  const { w, create, list, mark } = await inboxWorld(t);
  const pageId = await create();
  w.env.PAGES_COMMENT_INBOX = "false";
  for (const answer of [await list("owner"), await mark("owner", { through: 0 })]) {
    assert.equal(answer.status, 404, JSON.stringify(answer.body));
    assert.equal(answer.body.code, "comment_inbox_unavailable");
  }
  const queue = await w.mcp("owner", "list_page_comments", {});
  assert.equal(queue.isError, true, JSON.stringify(queue.body));
  assert.deepEqual(queue.body, {
    error: "The comment inbox is not available",
    code: "comment_inbox_unavailable",
  });
  // One Page's threads do not need the inbox.
  const one = await w.mcp("owner", "list_page_comments", { page_id: pageId });
  assert.equal(one.isError, false, JSON.stringify(one.body));
  assert.equal(one.body.page_id, pageId);
  assert.ok(one.body.comments);
});

test("MCP reads the inbox only as list_page_comments without a Page", async (t) => {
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
  // The queue form takes no view, so no other view reaches MCP.
  const viewed = await w.mcp("owner", "list_page_comments", { view: "unread" });
  assert.equal(viewed.body.code, "invalid_arguments");
  // /api/tools keeps the queue's arguments to the inbox read.
  const paged = await w.call("owner", "list_page_comments", {
    page_id: crypto.randomUUID(),
    limit: 5,
  });
  assert.equal(paged.status, 400, JSON.stringify(paged.body));
  assert.equal(paged.body.code, "invalid_arguments");
});

test("list_page_comments without a Page is the agent's queue: open threads a person spoke in last", async (t) => {
  const { w, push, create, list, ids } = await inboxWorld(t);
  const pageId = await create();
  const agent = {
    principal: w.owner,
    displayName: "Person",
    driver: "Claude Code",
    agent: { name: "Claude" },
  };
  push(w.owner, pageId, [
    thread("asked", "m1", person(OTHER)),
    thread("own", "m2", person(w.owner)),
    thread("answered", "m3", agent, { actors: [person(OTHER), agent] }),
    thread("closed", "m4", person(OTHER), { status: "resolved" }),
  ]);
  w.faults.set(pageId, "before");
  const unread = ids(await list("owner"));
  const queue = await w.mcp("reader", "list_page_comments", {});
  assert.equal(queue.isError, false, JSON.stringify(queue.body));
  assert.equal(w.faults.get(pageId), "before", "an owned row asks no Page host");
  assert.deepEqual(
    queue.body.threads.map((row) => row.thread_id),
    ["asked", "own"],
    "a person's last word waits on an agent, whoever the person is",
  );
  const [row] = queue.body.threads;
  assert.deepEqual(Object.keys(row).sort(), [
    "activity_seq",
    "actors",
    "last",
    "message_count",
    "opening",
    "page_id",
    "quote",
    "status",
    "thread_id",
    "title",
    "url",
  ]);
  assert.equal(row.url, `https://pages.invalid/p/${pageId}/Plan?thread=asked`);
  assert.deepEqual(Object.keys(queue.body).sort(), ["cursor", "next_before", "partial", "threads"]);
  // The read keeps no marks: the person's own inbox is as it was.
  assert.deepEqual(ids(await list("owner")), unread);
  assert.equal(unread.includes("asked"), true);

  // An agent's reply takes the thread out; a new word from a person puts
  // one in, and `after` returns only that.
  push(w.owner, pageId, [
    thread("asked", "m5", agent, { actors: [person(OTHER), agent] }),
    thread("own", "m2", person(w.owner)),
    thread("answered", "m6", person(OTHER), { actors: [person(OTHER), agent] }),
    thread("closed", "m4", person(OTHER), { status: "resolved" }),
  ]);
  const since = await w.mcp("owner", "list_page_comments", { after: queue.body.cursor });
  assert.deepEqual(
    since.body.threads.map((row) => row.thread_id),
    ["answered"],
  );
  assert.deepEqual(
    since.body.threads[0].actors.map((actor) => actor.driver),
    ["Browser", "Claude Code"],
    "actors name the agent already in the thread",
  );
  const whole = await w.mcp("owner", "list_page_comments", {});
  assert.deepEqual(
    whole.body.threads.map((row) => row.thread_id),
    ["answered", "own"],
    "the agent's reply took `asked` out",
  );
  const paged = await w.mcp("owner", "list_page_comments", { limit: 1 });
  assert.deepEqual(
    paged.body.threads.map((row) => row.thread_id),
    ["answered"],
  );
  const next = await w.mcp("owner", "list_page_comments", {
    limit: 1,
    before: paged.body.next_before,
  });
  assert.deepEqual(
    next.body.threads.map((row) => row.thread_id),
    ["own"],
  );
  assert.equal(next.body.next_before, null);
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

test("list_page_comments queue filters by mention and agent over MCP", async (t) => {
  const { w, push, create } = await inboxWorld(t);
  const pageId = await create("Mentions");
  const owner = person(w.owner);
  const laptop = {
    principal: w.owner,
    displayName: "Owner",
    driver: "API",
    agent: { name: "Laptop" },
  };
  push(w.owner, pageId, [
    thread("t-mention", "m-1", owner, {
      opening: "@laptop check this",
      last: {
        message_id: "m-1",
        created_at: "2026-12-31T12:00:00.000Z",
        author: owner,
        preview: "@laptop check this",
        mentions: ["laptop"],
      },
    }),
    thread("t-bound", "m-2", owner, {
      opening: "Start",
      message_count: 2,
      actors: [owner, laptop],
      last: {
        message_id: "m-2",
        created_at: "2026-12-31T12:01:00.000Z",
        author: owner,
        preview: "Follow-up",
      },
    }),
    thread("t-other", "m-3", owner, {
      opening: "Unrelated",
      last: {
        message_id: "m-3",
        created_at: "2026-12-31T12:02:00.000Z",
        author: owner,
        preview: "Unrelated",
      },
    }),
  ]);

  const byMention = await w.mcp("owner", "list_page_comments", { mention: "@laptop" });
  assert.equal(byMention.isError, false);
  assert.deepEqual(
    byMention.body.threads.map((row) => row.thread_id),
    ["t-mention"],
  );
  assert.deepEqual(byMention.body.threads[0].last.mentions, ["laptop"]);

  const byAgent = await w.mcp("owner", "list_page_comments", { agent: "laptop" });
  assert.equal(byAgent.isError, false);
  assert.deepEqual(byAgent.body.threads.map((row) => row.thread_id).sort(), [
    "t-bound",
    "t-mention",
  ]);

  const onPage = await w.mcp("owner", "list_page_comments", {
    page_id: pageId,
    after: 0,
    mention: "laptop",
  });
  assert.equal(onPage.isError, false);
  assert.deepEqual(
    onPage.body.threads.map((row) => row.thread_id),
    ["t-mention"],
  );

  const refused = await w.mcp("owner", "list_page_comments", {
    mention: "laptop",
    agent: "laptop",
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.body.code, "invalid_comment_inbox");
});
