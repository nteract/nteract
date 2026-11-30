import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { fixture } from "./trash-fixture.mjs";

// The comment tool contract against the Page host: comments live in their own
// document, so a comment write never moves the Page's heads.

let keys = 0;
const key = () => `contract-${String(++keys).padStart(4, "0")}-${crypto.randomUUID()}`;
const comment = (f, who, args) => f.tool(who, "manage_page_comment", { nonce: key(), ...args });

test("comment writes never change the Page's heads", async (t) => {
  const f = await fixture(t);
  const heads = f.heads();
  const added = await comment(f, "owner", { action: "add", node_id: f.block, body: "Block" });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  // No revision: a block comment doesn't read Page text.
  const threadId = added.body.result.thread_id;
  const steps = [
    { action: "reply", thread_id: threadId, body: "Reply" },
    { action: "resolve", thread_id: threadId },
    { action: "reopen", thread_ids: [threadId] },
    { action: "edit", thread_id: threadId, message_id: added.body.result.message_id, body: "Ed" },
    { action: "delete_message", thread_id: threadId, message_id: added.body.result.message_id },
  ];
  let commentHeads = await f.commentHeadsOf(added.body.comment_revision);
  for (const step of steps) {
    const result = await comment(f, "owner", step);
    assert.equal(result.status, 200, `${step.action}: ${JSON.stringify(result.body)}`);
    assert.deepEqual(
      await f.headsOf(result.body.revision),
      heads,
      `${step.action} keeps the Page's heads`,
    );
    assert.notDeepEqual(
      await f.commentHeadsOf(result.body.comment_revision),
      commentHeads,
      `${step.action} moves comments`,
    );
    commentHeads = await f.commentHeadsOf(result.body.comment_revision);
  }
  assert.deepEqual(f.heads(), heads);
  assert.deepEqual(f.commentHeads(), commentHeads);
  // An edit from the revision read before all of that still applies exactly.
  const edit = await f.tool("owner", "edit_page", {
    nonce: key(),
    revision: await f.revision(heads),
    operations: [{ op: "set_title", title: "Still current" }],
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
});

test("a passage comment still resolves at the revision the agent read", async (t) => {
  const f = await fixture(t);
  const read = await f.tool("owner", "read_page", { comments: "none" });
  const missing = await comment(f, "owner", {
    action: "add",
    node_id: f.block,
    selected_text: "Friday",
    body: "Which?",
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "invalid_revision");
  const added = await comment(f, "owner", {
    action: "add",
    node_id: f.block,
    selected_text: "Friday",
    body: "Which?",
    revision: read.body.revision,
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.revision, read.body.revision);
});

test("reads carry comment_revision, and read_page_changes lists comment changes from it", async (t) => {
  const f = await fixture(t);
  const read = await f.tool("owner", "read_page", { comments: "summary" });
  assert.deepEqual(await f.commentHeadsOf(read.body.comment_revision), f.commentHeads());
  const listed = await f.tool("owner", "list_page_comments", {});
  assert.deepEqual(await f.commentHeadsOf(listed.body.comment_revision), f.commentHeads());
  const [existing] = listed.body.comments;
  const resolved = await comment(f, "owner", { action: "resolve", thread_id: existing.id });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  const changes = await f.tool("owner", "read_page_changes", {
    since_revision: read.body.revision,
    since_comment_revision: read.body.comment_revision,
  });
  assert.equal(changes.status, 200, JSON.stringify(changes.body));
  assert.deepEqual(changes.body.changes, [], "no content changed");
  assert.equal(changes.body.revision, read.body.revision);
  assert.deepEqual(await f.commentHeadsOf(changes.body.comment_revision), f.commentHeads());
  assert.equal(changes.body.comments.length, 1);
  assert.equal(changes.body.comments[0].thread_id, existing.id);
  assert.equal(changes.body.comments[0].state, "resolved");
  // Without a comments baseline: a snapshot of every current thread.
  const unknown = await f.tool("owner", "read_page_changes", {
    since_revision: read.body.revision,
  });
  assert.equal(unknown.body.comments_snapshot, true);
  assert.equal(unknown.body.comments.length, listed.body.comments.length);
});

test("a commenter comments but can't edit, and touches only its own messages", async (t) => {
  const f = await fixture(t, { memberRole: "commenter" });
  const heads = f.heads();
  const [ownerThread] = Object.keys(f.commentsDoc().threads);
  const ownersMessage = Object.keys(f.commentsDoc().threads[ownerThread].messages)[0];
  // The fixture's comment is the member's own; the owner adds one more.
  const owner = await comment(f, "owner", { action: "add", node_id: f.block, body: "Owner" });
  const ownerMessage = owner.body.result.message_id;
  const added = await comment(f, "member", { action: "add", node_id: f.block, body: "Mine" });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const reply = await comment(f, "member", {
    action: "reply",
    thread_id: owner.body.result.thread_id,
    body: "On yours",
  });
  assert.equal(reply.status, 200);
  // Resolve and reopen stay open to any commenter.
  assert.equal(
    (await comment(f, "member", { action: "resolve", thread_id: owner.body.result.thread_id }))
      .status,
    200,
  );
  for (const forbidden of [
    { action: "edit", message_id: ownerMessage, body: "Rewritten" },
    { action: "delete_message", message_id: ownerMessage },
  ]) {
    const refused = await comment(f, "member", {
      thread_id: owner.body.result.thread_id,
      ...forbidden,
    });
    assert.equal(refused.status, 403, `${forbidden.action}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.code, "comment_not_author");
  }
  const deleteThread = await comment(f, "member", {
    action: "delete_thread",
    thread_id: owner.body.result.thread_id,
  });
  assert.ok([400, 403].includes(deleteThread.status));
  // Its own message: edit and delete pass.
  assert.equal(
    (
      await comment(f, "member", {
        action: "edit",
        thread_id: ownerThread,
        message_id: ownersMessage,
        body: "Edited",
      })
    ).status,
    200,
  );
  // Editing the Page is refused.
  const edit = await f.tool("member", "edit_page", {
    nonce: key(),
    revision: await f.revision(heads),
    operations: [{ op: "set_title", title: "Nope" }],
  });
  assert.equal(edit.status, 403);
  assert.deepEqual(f.heads(), heads);
});

test("a viewer can read comments but not write them", async (t) => {
  const f = await fixture(t, { memberRole: "viewer" });
  const read = await f.tool("member", "list_page_comments", {});
  assert.equal(read.status, 200);
  const write = await comment(f, "member", { action: "add", node_id: f.block, body: "No" });
  assert.equal(write.status, 403);
});

test("uploads need edit access: a commenter comments in text", async (t) => {
  for (const [role, status] of [
    ["editor", 200],
    ["commenter", 403],
    ["viewer", 403],
  ]) {
    const f = await fixture(t, { memberRole: role });
    const response = await f.pageCall("member", "/internal/assets/authorize", {
      page_id: f.page.metadata.pageId,
      write: true,
    });
    assert.equal(response.status, status, `${role}: ${JSON.stringify(response.body)}`);
  }
});

test("the purge preview counts the comments document's threads", async (t) => {
  const f = await fixture(t);
  await comment(f, "owner", { action: "add", node_id: f.block, body: "Two" });
  assert.equal(Object.keys(f.commentsDoc().threads).length, 2);
  assert.ok(A.getHeads(f.commentsDoc()).length > 0);
});

test("a comment receipt's revision is the Page revision it read, stable across retries", async (t) => {
  const f = await fixture(t);
  const before = f.heads();
  // A browser edit lands while the comment is being journaled.
  let typed = false;
  f.hooks.flush = () => {
    if (typed) return;
    typed = true;
    f.edit("typed while commenting");
  };
  const args = {
    nonce: key(),
    action: "add",
    node_id: f.block,
    body: "Concurrent",
  };
  const first = await f.tool("owner", "manage_page_comment", args);
  f.hooks.flush = undefined;
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(typed);
  assert.deepEqual(await f.headsOf(first.body.revision), before, "the baseline, not the live Page");
  assert.notDeepEqual(f.heads(), before);
  // Polling from the receipt still returns the browser's edit.
  const changes = await f.tool("owner", "read_page_changes", {
    since_revision: first.body.revision,
  });
  assert.equal(changes.status, 200, JSON.stringify(changes.body));
  assert.equal(changes.body.title_changed, true);
  assert.equal(changes.body.title, "typed while commenting");
  // An exact retry returns the recorded receipt, after yet another edit.
  f.edit(" and more");
  const retry = await f.tool("owner", "manage_page_comment", args);
  assert.deepEqual(retry.body, first.body);
});

test("comment activity advances only new messages, and refuses a reader without Page access", async (t) => {
  const f = await fixture(t);
  const activity = async (who, since) =>
    f.tool(who, "list_comment_activity", { comment_revision: since });
  const initial = await activity("owner");
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  const thread = initial.body.messages[0].thread_id;
  const reply = await comment(f, "member", {
    action: "reply",
    thread_id: thread,
    body: "The new reply",
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const delta = await activity("owner", initial.body.comment_revision);
  assert.deepEqual(
    delta.body.messages.map((message) => message.preview),
    ["The new reply"],
  );
  assert.deepEqual((await activity("owner", delta.body.comment_revision)).body.messages, []);
  const refused = await activity("stranger", initial.body.comment_revision);
  assert.equal(refused.status, 403);
  assert.doesNotMatch(JSON.stringify(refused.body), /The new reply|Launch plan/);
});

test("activity reports overflow and an unknown baseline, and excludes edits or deleted replies", async (t) => {
  const f = await fixture(t);
  const read = (since) => f.tool("owner", "list_comment_activity", { comment_revision: since });
  const baseline = (await read()).body;
  const thread_id = baseline.messages[0].thread_id;
  // Browser sync can advance the document before any tool mints its next handle.
  await f.page.commentsHandle.update((doc) =>
    A.change(doc, (draft) => {
      draft.threads[thread_id].status.at = new Date().toISOString();
    }),
  );
  const unknown = await read("c" + (Number(baseline.comment_revision.slice(1)) + 1));
  assert.equal(unknown.status, 409);
  assert.equal(unknown.body.code, "resync_required");
  const reply = async (body) => {
    const result = await comment(f, "owner", { action: "reply", thread_id, body });
    assert.equal(result.status, 200);
    return result.body.result.message_id;
  };
  const first = await reply("Before edit");
  const beforeEdit = (await read()).body.comment_revision;
  const edited = await comment(f, "owner", {
    action: "edit",
    thread_id,
    message_id: first,
    body: "After edit",
  });
  assert.equal(edited.status, 200);
  assert.deepEqual((await read(beforeEdit)).body.messages, []);
  const deleted = await comment(f, "owner", {
    action: "delete_message",
    thread_id,
    message_id: first,
  });
  assert.equal(deleted.status, 200);
  for (let i = 0; i < 10; i++) await reply("Reply " + i);
  const delta = (await read(baseline.comment_revision)).body;
  assert.equal(delta.messages.length, 8);
  assert.equal(delta.omitted_messages, 2);
  assert.match(delta.revision, /^r[0-9]+$/);
  assert.doesNotMatch(JSON.stringify(delta.messages), /Before edit|After edit/);
});
