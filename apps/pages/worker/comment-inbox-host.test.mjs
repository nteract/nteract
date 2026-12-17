import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { COMMENT_INBOX_PUSH_KEY } from "./comment-inbox-push.ts";
import { commentsDocumentId } from "./comments-store.ts";
import { Page } from "./index.ts";
import { pumpAfterSyncFrame } from "./page-hibernation.ts";
import { treeOf } from "./plain-sync.ts";
import { Storage } from "./trash-fixture.mjs";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";
import {
  applyInboxPush,
  applyInboxRemoval,
  listInbox,
  markInboxRead,
  migrateCommentInbox,
} from "./user-comment-inbox.ts";

// The comment inbox push on a real Page host: real tool, sharing and
// lifecycle paths, in-memory host storage, and a Catalog namespace whose
// inbox routes apply what they receive to a real inbox per principal.

const pageId = "66666666-6666-4666-8666-666666666666";
const COMMENTER = "user:anaconda-fixture:commenter";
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

/** A Page host and its readers' inboxes. `gate: true` leaves
 * PAGES_COMMENT_INBOX unset, so the inbox is on as by default; `gate: false`
 * sets it to `false`. Search is off, so only inbox calls reach the
 * Catalogs. */
async function host(t, { gate }) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const storage = new Storage();
  const calls = [];
  const held = [];
  const inboxes = new Map();
  /** Principals whose Catalog answers 503. */
  const down = new Set();
  const inboxOf = (principal) => {
    if (!inboxes.has(principal)) {
      const inbox = sqliteObject(t);
      migrateCommentInbox(inbox);
      inboxes.set(principal, inbox);
    }
    return inboxes.get(principal);
  };
  /** A Catalog's answer to a host call: its inbox routes apply to the
   * principal's inbox, every other route answers ok. */
  const answer = (principal, path, body) => {
    if (path === "/internal/comment-inbox-push")
      return Response.json(applyInboxPush(inboxOf(principal), body.push, { source: body.source }));
    if (path === "/internal/comment-inbox-remove")
      return Response.json(applyInboxRemoval(inboxOf(principal), body));
    return Response.json({ ok: true });
  };
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    DB: sqliteD1(t).open(),
    PAGES_SEARCH_INDEX: "false",
    ...(!gate && { PAGES_COMMENT_INBOX: "false" }),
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
      page.commentInbox?.stop();
      await page.plain?.close();
    }
  });
  const page = new Page(contextFor(storage, held), env);
  pages.push(page);
  await page.ready;
  await page.documentReady();
  const tokens = { owner: auth.apiKey(), commenter: auth.apiKey({ userId: "commenter" }) };
  const call = async (path, body, token = tokens.owner) => {
    const response = await page.fetch(requestFor(token, path, body));
    return { status: response.status, body: await response.json() };
  };
  const tool = (operation, args, token) =>
    call("/internal/tool", { operation, arguments: { page_id: pageId, ...args } }, token);
  // Everything the host holds on its requests.
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) {
      await Promise.all(held.splice(0));
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  let nonces = 0;
  /** One manage_page_comment call as `who`, settled. */
  const comment = async (who, args) => {
    const response = await tool(
      "manage_page_comment",
      { nonce: `comment-inbox-host-${++nonces}`, ...args },
      tokens[who],
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    await settle();
    return response.body.result;
  };
  const inboxCalls = () => calls.filter(({ path }) => path.startsWith("/internal/comment-inbox-"));
  /** `principal`'s inbox rows for the Page in `view`. */
  const listed = (principal, view = "open") =>
    listInbox(inboxOf(principal), { principal, view }).threads.filter(
      (row) => row.page_id === pageId,
    );
  const create = async () => {
    const response = await call("/internal/create", {
      page_id: pageId,
      title: "Launch plan",
      markdown: "We ship on Friday.",
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    await settle();
  };
  const firstBlock = async () =>
    (await tool("read_page", { comments: "none" })).body.outline.entries[0].node_id;
  const setRole = async (role, nonce) => {
    // The owner shares from the browser; their API key can't.
    const session = await browserSession(env, `user:anaconda-fixture:${auth.subject}`, {
      origin: "https://pages.invalid",
    });
    const shared = requestFor("", "/internal/access", {
      action: "set_role",
      principal: COMMENTER,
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
  return {
    page,
    storage,
    calls,
    down,
    inboxCalls,
    inboxOf,
    listed,
    create,
    firstBlock,
    setRole,
    comment,
    tool,
    call,
    settle,
  };
}

test("with the gate off the host calls no inbox route and stores no inbox record", async (t) => {
  const h = await host(t, { gate: false });
  await h.create();
  await h.comment("owner", { action: "add", node_id: await h.firstBlock(), body: "Unseen" });
  assert.equal(h.page.commentInbox, null);
  assert.deepEqual(h.inboxCalls(), []);
  assert.equal(h.storage.values.has(COMMENT_INBOX_PUSH_KEY), false);
});

test("with the gate on, comments, replies, resolves, Trash and restore reach the inboxes", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const owner = h.page.metadata.owner;
  const added = await h.comment("owner", {
    action: "add",
    node_id: await h.firstBlock(),
    body: "Is Friday right?",
  });
  const [row] = h.listed(owner);
  assert.equal(row.thread_id, added.thread_id);
  assert.equal(row.title, "Launch plan");
  assert.equal(row.source, "owned");
  // The tool call names the ChatGPT driver: the owner's agent wrote it.
  assert.equal(row.unread, true, "a comment from the owner's own agent");

  await h.setRole("commenter", "comment-inbox-host-share");
  const reply = await h.comment("commenter", {
    action: "reply",
    thread_id: added.thread_id,
    body: "Monday, I think.",
  });
  const [ownerRow] = h.listed(owner);
  const [commenterRow] = h.listed(COMMENTER);
  assert.equal(ownerRow.thread_id, added.thread_id);
  assert.equal(ownerRow.last.message_id, reply.message_id);
  assert.equal(ownerRow.unread, true, "someone else spoke last");
  assert.equal(commenterRow.thread_id, added.thread_id);
  assert.equal(commenterRow.source, "shared");
  assert.equal(commenterRow.unread, true, "the commenter's agent spoke last");
  const record = await h.storage.get(COMMENT_INBOX_PUSH_KEY);
  assert.deepEqual(record.held, { [owner]: record.revision, [COMMENTER]: record.revision });

  await h.comment("owner", { action: "resolve", thread_id: added.thread_id });
  const [resolved] = h.listed(owner, "resolved");
  assert.equal(resolved.thread_id, added.thread_id);
  assert.equal(resolved.activity_seq, ownerRow.activity_seq, "a resolve does not move the row");
  assert.deepEqual(h.listed(owner, "open"), []);

  // The owner reads the reply before the Page goes to Trash.
  markInboxRead(h.inboxOf(owner), {
    pageId,
    marks: [{ thread_id: added.thread_id, message_id: reply.message_id }],
  });
  const read = await h.tool("read_page", { comments: "none" });
  const trashed = await h.call("/internal/trash", {
    page_id: pageId,
    revision: read.body.revision,
    nonce: "comment-inbox-host-trash",
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  await h.settle();
  for (const principal of [owner, COMMENTER])
    assert.deepEqual(h.listed(principal, "resolved"), [], principal);
  assert.deepEqual((await h.storage.get(COMMENT_INBOX_PUSH_KEY)).held, {});

  const restored = await h.call("/internal/restore", {
    page_id: pageId,
    nonce: "comment-inbox-host-restore",
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  await h.settle();
  for (const principal of [owner, COMMENTER])
    assert.deepEqual(
      h.listed(principal, "resolved").map((row) => row.thread_id),
      [added.thread_id],
      principal,
    );
  assert.equal(h.listed(owner, "resolved")[0].unread, false, "the read mark outlived Trash");
  assert.deepEqual(h.listed(owner, "unread"), []);
});

test("a new title reaches the rows, and a body edit asks for no inbox pass", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const owner = h.page.metadata.owner;
  await h.comment("owner", {
    action: "add",
    node_id: await h.firstBlock(),
    body: "Is Friday right?",
  });
  assert.equal(h.listed(owner)[0].title, "Launch plan");
  let requests = 0;
  const request = h.page.commentInbox.request.bind(h.page.commentInbox);
  h.page.commentInbox.request = () => {
    requests++;
    request();
  };
  const edit = async (nonce, operations) => {
    const read = await h.tool("read_page", { comments: "none" });
    const response = await h.tool("edit_page", { revision: read.body.revision, nonce, operations });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  };
  // The first content change after a quiet window flushes in its request.
  const calls = h.inboxCalls().length;
  await edit("comment-inbox-host-title", [{ op: "set_title", title: "Launch plan, revised" }]);
  await h.settle();
  assert.equal(h.page.contentActivity.pending, false, "the edit's request ran the flush");
  assert.equal(requests, 1);
  assert.equal(h.inboxCalls().length, calls + 1);
  assert.equal(h.listed(owner)[0].title, "Launch plan, revised");

  // A body edit in the same window flushes at the window's end, a minute
  // on. The test runs that flush's report itself and does not wait.
  await edit("comment-inbox-host-body", [
    {
      op: "replace_match",
      node_id: await h.firstBlock(),
      match_text: "Friday",
      replacement: "Monday",
    },
  ]);
  await h.page.contentActivity.report(new Date().toISOString());
  assert.equal(requests, 1, "the body is not part of a row");
  assert.equal(h.inboxCalls().length, calls + 1);
});

test("a comments frame's handler starts the pass only once the frame is applied", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const { page } = h;
  const owner = page.metadata.owner;
  const added = await h.comment("owner", {
    action: "add",
    node_id: await h.firstBlock(),
    body: "Is Friday right?",
  });
  const comments = commentsDocumentId(page.commentsUuid);
  const frame = { t: "sync", doc: treeOf(comments) };
  // The frame's admission, held open past everything else its handler does.
  let admit;
  const admitted = new Promise((resolve) => {
    admit = resolve;
  });
  const settled = page.plain.settled.bind(page.plain);
  page.plain.settled = async (id) => {
    await admitted;
    return settled(id);
  };
  let pumps = 0;
  const pump = page.commentInbox.pump.bind(page.commentInbox);
  page.commentInbox.pump = () => {
    pumps++;
    pump();
  };

  await pumpAfterSyncFrame(page, { t: "sync", doc: "another-document" });
  await pumpAfterSyncFrame(page, { t: "eph", doc: frame.doc });
  await pumpAfterSyncFrame(page, undefined);
  assert.equal(pumps, 0, "only a comments sync frame waits and pumps");

  const calls = h.inboxCalls().length;
  const handled = pumpAfterSyncFrame(page, frame);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pumps, 0, "the frame is not applied yet");
  // The frame's change is applied on the sync host's queue, under no
  // request: its listener only asks for a pass.
  await page.commentsHandle.change((draft) => {
    draft.threads[added.thread_id].status = { value: "resolved", at: new Date().toISOString() };
  });
  await h.settle();
  assert.equal(pumps, 0);
  assert.equal(h.inboxCalls().length, calls, "nothing has started the pass");
  admit();
  await handled;
  assert.equal(pumps, 1);
  await h.settle();
  assert.equal(h.inboxCalls().length, calls + 1, "the handler's pump started the pass");
  assert.equal(h.listed(owner, "resolved")[0].thread_id, added.thread_id);
});

test("a purge repeats until every inbox that holds the Page has removed it", async (t) => {
  const h = await host(t, { gate: true });
  await h.create();
  const owner = h.page.metadata.owner;
  await h.setRole("commenter", "comment-inbox-host-purge-share");
  const added = await h.comment("commenter", {
    action: "add",
    node_id: await h.firstBlock(),
    body: "Gone soon",
  });
  markInboxRead(h.inboxOf(COMMENTER), {
    pageId,
    marks: [{ thread_id: added.thread_id, message_id: added.message_id }],
  });
  // The commenter's Catalog is down when the Page goes to Trash.
  h.down.add(COMMENTER);
  const read = await h.tool("read_page", { comments: "none" });
  const trashed = await h.call("/internal/trash", {
    page_id: pageId,
    revision: read.body.revision,
    nonce: "comment-inbox-host-purge-trash",
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  await h.settle();
  assert.deepEqual(h.listed(owner), []);
  assert.equal(h.listed(COMMENTER).length, 1);
  assert.deepEqual((await h.storage.get(COMMENT_INBOX_PUSH_KEY)).held, { [COMMENTER]: 0 });

  const preview = await h.call("/internal/purge", { page_id: pageId, action: "preview" });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const confirm = () =>
    h.call("/internal/purge", {
      page_id: pageId,
      action: "confirm",
      preview_token: preview.body.preview_token,
      nonce: "comment-inbox-host-purge",
    });
  const failed = await confirm();
  assert.ok(failed.status >= 500, JSON.stringify(failed));
  assert.equal(h.page.commentInbox.state.name, "stopped");
  assert.deepEqual((await h.storage.get(COMMENT_INBOX_PUSH_KEY)).held, { [COMMENTER]: 0 });

  h.down.delete(COMMENTER);
  const retried = await confirm();
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  const [removal] = h
    .inboxCalls()
    .filter(({ principal, body }) => principal === COMMENTER && body.purged);
  assert.equal(removal.path, "/internal/comment-inbox-remove");
  assert.deepEqual(h.listed(COMMENTER), []);
  assert.deepEqual(
    h.inboxOf(COMMENTER).rows("SELECT * FROM comment_inbox_reads WHERE page_id = ?", pageId),
    [],
    "a purge drops the read marks",
  );
  assert.equal(h.storage.values.has(COMMENT_INBOX_PUSH_KEY), false);
});
