import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { comment, newCommentsDoc } from "../model/comments-test-support.mjs";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.mjs";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { retryDelay } from "./content-activity.mjs";
import { COMMENT_INBOX_PUSH_KEY, inboxThreads } from "./comment-inbox-push.mjs";
import {
  CommentInboxWriter,
  commentInboxBounds,
  commentInboxWriterMachine,
  removeDeletedInboxPage,
} from "./comment-inbox-writer.mjs";
import { SearchCallRefused } from "./search-push-writer.mjs";
import {
  applyInboxPush,
  applyInboxRemoval,
  listInbox,
  markInboxRead,
  migrateCommentInbox,
} from "./user-comment-inbox.mjs";

const NOW = Date.parse("2026-11-30T00:00:00.000Z");
const pageId = "00000006-0000-4000-8000-000000000000";
const OWNER = "user:fixture:owner";
const GUEST = "user:fixture:guest";
const owner = { principal: OWNER, displayName: "Olive Owner", driver: "Browser" };
const guest = { principal: GUEST, displayName: "Gus Guest", driver: "Browser" };

test("the comment inbox writer runs the push writer machine under its own name", () => {
  assert.equal(commentInboxWriterMachine.name, "comment-inbox-writer");
  assert.deepEqual(commentInboxWriterMachine.initial, { name: "unread" });
  assert.deepEqual(commentInboxBounds, { concurrency: 4, timeoutMs: 10_000 });
});

/** Page metadata at ACL `revision`, trashed or not. */
function metadataFor({ revision = 1, lifecycleRevision = 0, trashed = false, members = {} } = {}) {
  return {
    pageId,
    owner: OWNER,
    acl: { revision, members },
    lifecycleRevision,
    ...(trashed && { deleted: true, trash: { at: "2026-11-30T00:00:00.000Z" } }),
  };
}

/** A comments document on a one-block Page, and a clock that moves one
 * minute per message so a thread's messages keep the order they were
 * written in. */
function conversation(t) {
  const page = A.change(A.from(createPageData({ pageId, title: "Plan" })), (draft) =>
    initializePage(draft),
  );
  t.after(() => A.free(page));
  const block_id = orderedBlockIds(page)[0];
  let comments = newCommentsDoc();
  let minute = 0;
  const write = (input, identity) => {
    const { comments: next, result } = comment(page, comments, input, identity);
    comments = next;
    if (input.action === undefined || input.action === "reply") {
      const at = new Date(Date.UTC(2026, 10, 30, 12, minute++)).toISOString();
      comments = A.change(comments, (draft) => {
        draft.threads[result.thread_id].messages[result.message_id].createdAt = at;
      });
    }
    return result;
  };
  return {
    get doc() {
      return comments;
    },
    start: (body, identity) => write({ block_id, body }, identity),
    reply: (thread_id, body, identity) => write({ action: "reply", thread_id, body }, identity),
    act: (input, identity) => write(input, identity),
  };
}

/** A writer over a Map storage, with a real inbox per recipient. */
function harness(t, { comments, metadata = metadataFor() }) {
  const values = new Map();
  const holds = [];
  const errors = [];
  const calls = [];
  const inboxes = new Map();
  const state = { comments, metadata, now: NOW, title: "Plan", fail: new Set(), builds: 0 };
  const inboxOf = (principal) => {
    if (!inboxes.has(principal)) {
      const storage = sqliteObject(t);
      migrateCommentInbox(storage);
      inboxes.set(principal, storage);
    }
    return inboxes.get(principal);
  };
  const storage = {
    syncs: 0,
    get: async (key) => structuredClone(values.get(key)),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => void values.delete(key),
    sync: async () => void storage.syncs++,
  };
  const send = async (principal, path, body) => {
    calls.push({
      principal,
      path,
      body,
      stored: structuredClone(values.get(COMMENT_INBOX_PUSH_KEY)),
    });
    await state.before?.(principal, path, body);
    if (state.fail.has(principal)) throw Error(`${principal} is unavailable`);
    const inbox = inboxOf(principal);
    return path === "/internal/comment-inbox-push"
      ? applyInboxPush(inbox, body.push, { source: body.source, now: state.now })
      : applyInboxRemoval(inbox, body, { now: state.now });
  };
  const writer = new CommentInboxWriter({
    storage,
    build: async () => {
      state.builds++;
      const doc = state.comments?.doc;
      if (!doc) return null;
      return { title: state.title, threads: inboxThreads(doc), heads: A.getHeads(doc) };
    },
    metadata: () => state.metadata,
    heads: () => (state.comments?.doc ? A.getHeads(state.comments.doc) : null),
    send,
    hold: (work) => holds.push(work),
    onError: (error) => errors.push(error),
    now: () => state.now,
  });
  const settle = async () => {
    while (holds.length) await Promise.all(holds.splice(0));
  };
  const pass = async () => {
    const outcome = writer.sync();
    await settle();
    return outcome;
  };
  /** The thread ids `principal`'s inbox lists for the Page, newest first. */
  const listed = (principal) =>
    listInbox(inboxOf(principal), { principal, view: "open" }).threads.map((row) => row.thread_id);
  return {
    writer,
    send,
    state,
    values,
    storage,
    holds,
    errors,
    calls,
    settle,
    pass,
    listed,
    inbox: inboxOf,
    record: () => values.get(COMMENT_INBOX_PUSH_KEY),
    pushes: () => calls.filter((call) => call.path === "/internal/comment-inbox-push"),
    removals: () => calls.filter((call) => call.path === "/internal/comment-inbox-remove"),
  };
}

test("a first pass pushes to the owner and each participant and records what they hold", async (t) => {
  const c = conversation(t);
  const mine = c.start("Owner only", owner);
  const theirs = c.start("Guest wrote here", guest);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  assert.deepEqual(h.writer.state, { name: "queued", attempt: 0 }, "no record: a pass is pending");
  assert.equal(h.calls.length, 0, "restoring starts nothing");
  assert.equal(await h.pass(), "synced");
  const pushes = h.pushes();
  assert.deepEqual(pushes.map((call) => [call.principal, call.body.source]).sort(), [
    [GUEST, "shared"],
    [OWNER, "owned"],
  ]);
  for (const call of pushes)
    assert.deepEqual(call.stored.held, { [OWNER]: 0, [GUEST]: 0 }, "durable before calls left");
  assert.equal(h.storage.syncs, 1);
  const [toOwner] = pushes.filter((call) => call.principal === OWNER);
  assert.deepEqual(
    toOwner.body.push.threads.map((row) => row.thread_id),
    [theirs.thread_id, mine.thread_id],
    "the owner's push holds every thread",
  );
  assert.equal(toOwner.body.push.revision, 1);
  assert.equal(toOwner.body.push.acl_revision, 1);
  assert.equal(toOwner.body.push.title, "Plan");
  const [toGuest] = pushes.filter((call) => call.principal === GUEST);
  assert.deepEqual(
    toGuest.body.push.threads.map((row) => row.thread_id),
    [theirs.thread_id],
    "a participant's holds only theirs",
  );
  assert.deepEqual(h.listed(OWNER), [theirs.thread_id, mine.thread_id]);
  assert.deepEqual(h.listed(GUEST), [theirs.thread_id]);
  const record = h.record();
  assert.deepEqual(record.held, { [OWNER]: 1, [GUEST]: 1 });
  assert.deepEqual(record.heads, A.getHeads(c.doc));
  assert.equal(record.contentUpdatedAt, null);
  assert.deepEqual(h.writer.state, { name: "idle" });
  // Unchanged rows send nothing.
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, 2);
});

test("a failed delivery leaves its principal at 0 and the retry delivers it", async (t) => {
  const c = conversation(t);
  const thread = c.start("Guest asks", guest);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  h.state.fail.add(GUEST);
  assert.equal(await h.pass(), "failed");
  assert.match(h.errors[0].message, /unavailable/);
  assert.deepEqual(h.writer.state, {
    name: "waiting",
    attempt: 1,
    retryAt: NOW + retryDelay(1),
  });
  assert.deepEqual(h.record().held, { [OWNER]: 1, [GUEST]: 0 });
  const before = h.calls.length;
  h.writer.pump();
  await h.settle();
  assert.equal(h.calls.length, before, "a pump before retryAt starts nothing");
  h.state.fail.clear();
  h.state.now = NOW + retryDelay(1);
  h.writer.pump();
  await h.settle();
  assert.deepEqual(h.writer.state, { name: "idle" });
  assert.deepEqual(h.record().held, { [OWNER]: 1, [GUEST]: 1 });
  assert.deepEqual(h.listed(GUEST), [thread.thread_id]);
  assert.equal(
    h.calls.filter((call) => call.principal === OWNER).length,
    1,
    "the owner was not pushed again",
  );
});

test("a participant who deletes their only message gets a removal at the higher revision", async (t) => {
  const c = conversation(t);
  const thread = c.start("Owner's thread", owner);
  const reply = c.reply(thread.thread_id, "Guest was here", guest);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  await h.pass();
  assert.deepEqual(h.listed(GUEST), [thread.thread_id]);
  c.act({ action: "delete_message", thread_id: thread.thread_id, ...reply }, guest);
  assert.equal(await h.pass(), "synced");
  const [removal] = h.removals();
  assert.equal(removal.principal, GUEST);
  assert.deepEqual(removal.body, {
    page_id: pageId,
    acl_revision: 1,
    lifecycle_revision: 0,
    revision: 2,
  });
  assert.deepEqual(h.listed(GUEST), []);
  assert.deepEqual(h.record().held, { [OWNER]: 2 });
  // Commenting again raises the push revision past the tombstone.
  c.reply(thread.thread_id, "Back again", guest);
  assert.equal(await h.pass(), "synced");
  assert.deepEqual(h.listed(GUEST), [thread.thread_id]);
  assert.deepEqual(h.record().held, { [OWNER]: 3, [GUEST]: 3 });
});

test("an active Page with no open comments document sends and stores nothing", async (t) => {
  const h = harness(t, { comments: null });
  await h.writer.restore();
  assert.deepEqual(h.writer.state, { name: "idle" }, "nothing is pending");
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, 0);
  assert.equal(h.record(), undefined);
  // An existing record is left as it is, removals included.
  h.values.set(COMMENT_INBOX_PUSH_KEY, {
    revision: 2,
    snapshot: "s",
    contentUpdatedAt: null,
    heads: [],
    held: { [OWNER]: 2, [GUEST]: 2 },
  });
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.record().held, { [OWNER]: 2, [GUEST]: 2 });
});

test("a trashed Page sends removals to everyone in held without building", async (t) => {
  const c = conversation(t);
  const thread = c.start("Guest asks", guest);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  await h.pass();
  const builds = h.state.builds;
  h.state.metadata = metadataFor({ lifecycleRevision: 1, trashed: true });
  assert.equal(await h.pass(), "synced");
  assert.equal(h.state.builds, builds, "nothing was built");
  assert.deepEqual(
    h
      .removals()
      .map((call) => call.principal)
      .sort(),
    [GUEST, OWNER],
  );
  for (const call of h.removals())
    assert.deepEqual(call.body, {
      page_id: pageId,
      acl_revision: 1,
      lifecycle_revision: 1,
      revision: 1,
    });
  assert.deepEqual(h.record().held, {});
  assert.deepEqual(h.listed(OWNER), []);
  // A restore pushes the rows back over the tombstone.
  h.state.metadata = metadataFor({ lifecycleRevision: 2 });
  assert.equal(await h.pass(), "synced");
  assert.deepEqual(h.listed(OWNER), [thread.thread_id]);
  assert.deepEqual(h.listed(GUEST), [thread.thread_id]);
  assert.deepEqual(h.record().held, { [OWNER]: 1, [GUEST]: 1 });
});

test("a purge reaches the inboxes that answered Trash, and drops their read marks", async (t) => {
  const c = conversation(t);
  const thread = c.start("Guest asks", guest);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  await h.pass();
  assert.deepEqual(h.record().reached, [GUEST, OWNER].sort());
  markInboxRead(h.inbox(OWNER), {
    pageId,
    marks: [{ thread_id: thread.thread_id, message_id: thread.message_id }],
  });
  h.state.metadata = metadataFor({ lifecycleRevision: 1, trashed: true });
  await h.pass();
  assert.deepEqual(h.record().held, {}, "both Catalogs answered the Trash removal");
  assert.deepEqual(h.record().reached, [GUEST, OWNER].sort(), "and may still hold read marks");
  const marks = () =>
    h.inbox(OWNER).sql.exec("SELECT count(*) AS n FROM comment_inbox_reads").one().n;
  assert.equal(marks(), 1);
  h.calls.length = 0;
  await removeDeletedInboxPage({
    storage: h.storage,
    metadata: { ...metadataFor({ lifecycleRevision: 2, trashed: true }), purged: true },
    send: h.send,
  });
  assert.deepEqual(h.calls.map((call) => [call.principal, call.body.purged]).sort(), [
    [GUEST, true],
    [OWNER, true],
  ]);
  assert.equal(marks(), 0);
  assert.equal(h.values.has(COMMENT_INBOX_PUSH_KEY), false);
});

test("a Page with no thread reaches no Catalog, and its last thread's deletion removes it", async (t) => {
  const c = conversation(t);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  assert.equal(h.writer.state.name, "idle");
  assert.equal(await h.pass(), "synced");
  assert.deepEqual(h.calls, []);
  assert.equal(h.record(), undefined);
  const thread = c.start("The only thread", owner);
  await h.pass();
  assert.deepEqual(h.listed(OWNER), [thread.thread_id]);
  c.act({ action: "delete_message", ...thread }, owner);
  await h.pass();
  assert.deepEqual(
    h.removals().map((call) => call.principal),
    [OWNER],
  );
  assert.deepEqual(h.listed(OWNER), []);
  assert.deepEqual(h.record().held, {});
});

test("a serving request starts the pass a change asks for", async (t) => {
  const c = conversation(t);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  let hangUp;
  const served = h.writer.serve(new Promise((resolve) => (hangUp = resolve)));
  await h.settle();
  assert.deepEqual(h.calls, []);
  assert.equal(h.record(), undefined, "a Page nobody has commented on writes no record");
  // The change listener can only ask: no request pumps after it.
  c.start("Written over the socket", guest);
  h.writer.request();
  await new Promise((resolve) => setImmediate(resolve));
  await h.settle();
  assert.deepEqual(
    h
      .pushes()
      .map((call) => call.principal)
      .sort(),
    [GUEST, OWNER],
  );
  hangUp();
  await served;
  h.writer.request();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.writer.state.name, "queued", "nothing pumps once the socket is gone");
  h.writer.stop();
  await h.writer.serve(new Promise(() => {}));
});

test("a stop mid-pass stores nothing more and answers stopped", async (t) => {
  const c = conversation(t);
  c.start("Guest asks", guest);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  let entered;
  const reached = new Promise((resolve) => (entered = resolve));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  h.state.before = () => {
    entered();
    return gate;
  };
  const outcome = h.writer.sync();
  await reached;
  const ahead = h.record();
  assert.deepEqual(ahead.held, { [OWNER]: 0, [GUEST]: 0 });
  h.writer.stop();
  assert.equal(await outcome, "stopped");
  release();
  await h.settle();
  assert.deepEqual(h.record(), ahead, "no outcome stored after the stop");
  assert.deepEqual(h.writer.state, { name: "stopped" });
  assert.equal(h.errors.length, 0);
  h.writer.request();
  h.writer.pump();
  assert.equal(h.holds.length, 0, "a stopped writer starts nothing");
});

test("a restarted host queues a pass for a change, a new title, or a removal still owed", async (t) => {
  const c = conversation(t);
  const thread = c.start("Guest asks", guest);
  const h = harness(t, { comments: c });
  await h.writer.restore();
  await h.pass();
  const next = (setup = () => {}) => {
    const g = harness(t, { comments: c });
    for (const [key, value] of h.values) g.values.set(key, value);
    setup(g);
    return g;
  };
  const same = next();
  await same.writer.restore();
  assert.deepEqual(same.writer.state, { name: "idle" });
  const retitled = next((g) => (g.state.title = "Plan B"));
  await retitled.writer.restore();
  assert.deepEqual(retitled.writer.state, { name: "queued", attempt: 0 });
  const unopened = next((g) => (g.state.comments = null));
  await unopened.writer.restore();
  assert.deepEqual(
    unopened.writer.state,
    { name: "idle" },
    "no comments document: nothing to compare",
  );
  const trashed = next((g) => (g.state.metadata = metadataFor({ trashed: true })));
  await trashed.writer.restore();
  assert.deepEqual(trashed.writer.state, { name: "queued", attempt: 0 });
  c.reply(thread.thread_id, "Owner answers", owner);
  const replied = next();
  await replied.writer.restore();
  assert.deepEqual(replied.writer.state, { name: "queued", attempt: 0 });
});

test("a malformed record fails every pass rather than restarting its revision", async (t) => {
  const c = conversation(t);
  c.start("Owner only", owner);
  const h = harness(t, { comments: c });
  h.values.set(COMMENT_INBOX_PUSH_KEY, { revision: "seven" });
  await h.writer.restore();
  assert.deepEqual(h.writer.state, { name: "queued", attempt: 0 });
  assert.equal(await h.pass(), "failed");
  assert.equal(h.calls.length, 0);
  assert.ok(
    h.errors.every((error) => /comment inbox push record is malformed/.test(error.message)),
  );
});

test("removeDeletedInboxPage keeps a principal whose Catalog did not answer and drops the record once all have", async () => {
  const values = new Map([
    [
      COMMENT_INBOX_PUSH_KEY,
      {
        revision: 4,
        snapshot: "s",
        contentUpdatedAt: null,
        heads: [],
        held: { [OWNER]: 4, [GUEST]: 0, "user:r": 4, "user:q": 3 },
        reached: [OWNER, "user:trashed"],
      },
    ],
  ]);
  const storage = {
    get: async (key) => structuredClone(values.get(key)),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => void values.delete(key),
  };
  const metadata = { ...metadataFor({ revision: 5, lifecycleRevision: 7 }), purged: true };
  const sent = [];
  let down = new Set([GUEST, "user:q"]);
  const send = async (principal, path, body) => {
    sent.push({ principal, path, body });
    if (principal === "user:r") throw new SearchCallRefused(400);
    if (principal === "user:q" && down.has(principal)) throw new SearchCallRefused(404);
    if (down.has(principal)) throw Error("Comment inbox push timed out");
    // No inbox answers a purge this way, so it confirms nothing.
    if (principal === "user:trashed" && down.size) return { applied: false };
    return { applied: true };
  };
  const logged = [];
  await assert.rejects(
    removeDeletedInboxPage({ storage, metadata, send, onError: (error) => logged.push(error) }),
    /3 comment inboxes/,
  );
  assert.equal(logged.length, 1, "the 400 is logged");
  assert.deepEqual(sent[0], {
    principal: OWNER,
    path: "/internal/comment-inbox-remove",
    body: { page_id: pageId, acl_revision: 5, lifecycle_revision: 7, revision: 4, purged: true },
  });
  assert.ok(
    sent.some((call) => call.principal === "user:trashed"),
    "a principal only in reached gets the purge too",
  );
  assert.deepEqual(values.get(COMMENT_INBOX_PUSH_KEY).held, { [GUEST]: 0, "user:q": 3 });
  assert.deepEqual(
    values.get(COMMENT_INBOX_PUSH_KEY).reached,
    ["user:trashed"],
    "a 200 that did not apply keeps its principal",
  );
  sent.length = 0;
  down = new Set();
  await removeDeletedInboxPage({ storage, metadata, send });
  assert.deepEqual(
    sent.map((call) => call.principal).sort(),
    [GUEST, "user:q", "user:trashed"].sort(),
  );
  assert.equal(values.has(COMMENT_INBOX_PUSH_KEY), false);
  sent.length = 0;
  await removeDeletedInboxPage({ storage, metadata, send });
  assert.deepEqual(sent, [], "no record: nothing to send");
});
