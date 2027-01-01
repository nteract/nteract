// move_nodes through the whole host: a run of nodes moved over MCP, with the
// comment threads on the moved text re-anchored in the comments document.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge/slim";
import worker from "./index.ts";
import { fixture, pageId } from "./trash-fixture.mjs";

const origin = "https://pages.invalid";
let nonces = 0;
const nonce = () => `move-${String(++nonces).padStart(4, "0")}-${crypto.randomUUID()}`;

async function session(t) {
  const f = await fixture(t, { env: { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin } });
  let id = 0;
  const call = async (name, args, { ok = true } = {}) => {
    const response = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${f.tokens.owner}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: { page_id: pageId, ...args } },
        }),
      }),
      f.env,
    );
    assert.equal(response.status, 200, name);
    const { result } = await response.json();
    assert.equal(!result.isError, ok, `${name}: ${JSON.stringify(result.structuredContent)}`);
    return result.structuredContent;
  };
  return { f, call };
}

test("a section move keeps its comments attached; a retry replays the receipt", async (t) => {
  const { call } = await session(t);
  const read = await call("read_page", { include_content: false });
  const [entry] = read.outline.entries;
  const written = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [
      {
        op: "replace_nodes",
        node_id: entry.node_id,
        markdown: "## One\n\nFirst body.\n\n## Two\n\nSecond body.",
      },
    ],
  });
  const [one, firstBody, two, secondBody] = written.result.edits[0].nodes;
  const commented = await call("manage_page_comment", {
    nonce: nonce(),
    action: "add",
    node_id: secondBody,
    selected_text: "Second body",
    revision: written.revision,
    body: "Check this",
  });
  const request = {
    revision: written.revision,
    nonce: nonce(),
    operations: [
      { op: "move_nodes", node_id: two, through_node_id: secondBody, after_node_id: null },
    ],
  };
  const moved = await call("edit_page", request);
  const [edit] = moved.result.edits;
  assert.equal(edit.op, "move_nodes");
  assert.equal(edit.block, undefined);
  assert.equal(edit.nodes.length, 2);
  assert.equal(edit.comments_moved, 1);
  assert.deepEqual(moved.comments, {
    reanchored: [commented.result.thread_id],
    detached: [],
  });
  assert.match(moved.comment_revision, /^c\d+$/);

  const after = await call("read_page", { projection: "markdown" });
  assert.equal(after.blocks[0].markdown, "## Two\n\nSecond body.\n\n## One\n\nFirst body.");
  const { outline } = await call("read_page", { include_content: false });
  assert.deepEqual(
    outline.entries.map((entry) => entry.node_id),
    [...edit.nodes, one, firstBody],
  );
  const listed = await call("list_page_comments", {});
  const thread = listed.comments.find((entry) => entry.id === commented.result.thread_id);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "Second body");

  // An exact retry returns the first receipt, comment fields included, and
  // writes nothing again.
  const retried = await call("edit_page", request);
  assert.deepEqual(retried, moved);
  assert.equal(moved.result.reanchor, undefined);
  const again = await call("read_page", { projection: "markdown" });
  assert.equal(again.blocks[0].markdown, after.blocks[0].markdown);
});

test("a move and a comment call may carry the same nonce", async (t) => {
  // Lanes keep one account's writes of different kinds apart. The move's own
  // write to the comments document must not take the comment lane's key.
  const { call } = await session(t);
  const read = await call("read_page", { include_content: false });
  const [entry] = read.outline.entries;
  const written = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [
      {
        op: "replace_nodes",
        node_id: entry.node_id,
        markdown: "Alpha\n\nBeta note\n\nGamma",
      },
    ],
  });
  const [, beta, gamma] = written.result.edits[0].nodes;
  const shared = nonce();
  const commented = await call("manage_page_comment", {
    nonce: shared,
    action: "add",
    node_id: beta,
    selected_text: "note",
    revision: written.revision,
    body: "Keep",
  });
  const request = {
    revision: written.revision,
    nonce: shared,
    operations: [{ op: "move_nodes", node_id: beta, after_node_id: gamma }],
  };
  const moved = await call("edit_page", request);
  assert.deepEqual(moved.comments, { reanchored: [commented.result.thread_id], detached: [] });
  assert.deepEqual(await call("edit_page", request), moved);
  assert.equal(
    (await call("read_page", { projection: "markdown" })).blocks[0].markdown,
    "Alpha\n\nGamma\n\nBeta note",
  );
  const listed = await call("list_page_comments", {});
  const thread = listed.comments.find((entry) => entry.id === commented.result.thread_id);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "note");
  // The other order: a comment call under a nonce a move already used.
  const second = nonce();
  const [movedBeta] = moved.result.edits[0].nodes;
  const [alpha] = written.result.edits[0].nodes;
  await call("edit_page", {
    revision: moved.revision,
    nonce: second,
    operations: [{ op: "move_nodes", node_id: movedBeta, after_node_id: alpha }],
  });
  const replied = await call("manage_page_comment", {
    nonce: second,
    action: "reply",
    thread_id: commented.result.thread_id,
    body: "Still here",
  });
  assert.equal(replied.result.thread_id, commented.result.thread_id);
});

test("move_nodes needs the current revision and refuses target scope", async (t) => {
  const { call } = await session(t);
  const read = await call("read_page", { include_content: false });
  const written = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [
      { op: "replace_nodes", node_id: read.outline.entries[0].node_id, markdown: "A\n\nB" },
    ],
  });
  const [a, b] = written.result.edits[0].nodes;
  const stale = await call(
    "edit_page",
    {
      revision: read.revision,
      nonce: nonce(),
      operations: [{ op: "move_nodes", node_id: b, after_node_id: null }],
    },
    { ok: false },
  );
  assert.equal(stale.code, "stale_revision");
  const scoped = await call(
    "edit_page",
    {
      revision: written.revision,
      nonce: nonce(),
      conflict_scope: "target",
      operations: [{ op: "move_nodes", node_id: b, after_node_id: null }],
    },
    { ok: false },
  );
  assert.equal(scoped.code, "invalid_edit_selector");
  // A move that changes nothing has its own code, outside the catch-all.
  const noop = await call(
    "edit_page",
    {
      revision: written.revision,
      nonce: nonce(),
      operations: [{ op: "move_nodes", node_id: b, after_node_id: a }],
    },
    { ok: false },
  );
  assert.equal(noop.code, "invalid_move");
  // A move refusal names its operation, as the other edit refusals do.
  assert.equal(noop.edit_index, 0);
  assert.equal(noop.op, "move_nodes");
});

async function interruptMove(t) {
  const { f, call } = await session(t);
  const read = await call("read_page", { include_content: false });
  const [entry] = read.outline.entries;
  const written = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [
      {
        op: "replace_nodes",
        node_id: entry.node_id,
        markdown: "Alpha\n\nBeta note\n\nGamma",
      },
    ],
  });
  const [, beta, gamma] = written.result.edits[0].nodes;
  const commented = await call("manage_page_comment", {
    nonce: nonce(),
    action: "add",
    node_id: beta,
    selected_text: "note",
    revision: written.revision,
    body: "Keep",
  });
  // The Page edit lands; the comments write fails once, as a restart between
  // the two writes would leave it.
  const update = f.page.commentsHandle.update.bind(f.page.commentsHandle);
  let failures = 1;
  f.page.commentsHandle.update = (...args) => {
    if (failures-- > 0) throw new Error("comments write interrupted");
    return update(...args);
  };
  const request = {
    revision: written.revision,
    nonce: nonce(),
    operations: [{ op: "move_nodes", node_id: beta, after_node_id: gamma }],
  };
  await call("edit_page", request, { ok: false });
  return { f, call, request, commented };
}

test("a retry after the comments write failed re-anchors the threads", async (t) => {
  const { call, request, commented } = await interruptMove(t);
  const detached = await call("list_page_comments", {});
  const before = detached.comments.find((entry) => entry.id === commented.result.thread_id);
  assert.equal(before.selectionContext.status, "detached");
  const retried = await call("edit_page", request);
  assert.deepEqual(retried.comments.reanchored, [commented.result.thread_id]);
  assert.match(retried.comment_revision, /^c\d+$/);
  const listed = await call("list_page_comments", {});
  const thread = listed.comments.find((entry) => entry.id === commented.result.thread_id);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "note");
  const page = await call("read_page", { projection: "markdown" });
  assert.equal(page.blocks[0].markdown, "Alpha\n\nGamma\n\nBeta note");
});

test("a restart after the comments write failed recovers both the move and its comment anchors without a retry", async (t) => {
  const { f, call, request, commented } = await interruptMove(t);
  await f.crashRestart();

  const page = await call("read_page", { projection: "markdown" });
  assert.equal(page.blocks[0].markdown, "Alpha\n\nGamma\n\nBeta note");
  const listed = await call("list_page_comments", {});
  const thread = listed.comments.find((row) => row.id === commented.result.thread_id);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "note");

  // The single journal entry is now complete with no retained change bytes,
  // and a late caller retry still replays its receipt.
  const key = await f.receiptKey(request.nonce, undefined, "page");
  const stored = await f.storage.get(key);
  assert.equal(stored.pending, false);
  assert.equal(stored.changes, undefined);
  assert.equal(stored.companion.changes, undefined);
  const replayed = await call("edit_page", request);
  assert.deepEqual(replayed.comments.reanchored, [commented.result.thread_id]);
  assert.match(replayed.comment_revision, /^c\d+$/);
});

test("a retry finishes a pre-upgrade move and keeps its internal rewrite plan private", async (t) => {
  const { f, call, request, commented } = await interruptMove(t);
  const key = await f.receiptKey(request.nonce, undefined, "page");
  const entry = await f.storage.get(key);
  const id = commented.result.thread_id;

  // Reconstruct the old journal at the point where the Page has committed
  // but the reanchor lane has not yet started. Take the real moved cursor
  // from a disposable copy without updating the live comments document.
  const [after] = A.applyChanges(A.clone(f.page.commentsHandle.doc()), entry.companion.changes);
  try {
    entry.receipt.result.reanchor = {
      rewrites: [[id, JSON.parse(JSON.stringify(after.threads[id].target))]],
      detached: [],
    };
  } finally {
    A.free(after);
  }
  await f.page.flush();
  delete entry.changes;
  delete entry.companion;
  delete entry.receipt.comments;
  delete entry.receipt.comment_revision;
  entry.pending = false;
  await f.storage.put(key, entry);
  await f.storage.sync();
  await f.crashRestart();

  const retried = await call("edit_page", request);
  assert.equal(retried.result.reanchor, undefined);
  assert.deepEqual(retried.comments, { reanchored: [id], detached: [] });
  assert.match(retried.comment_revision, /^c\d+$/);
  const listed = await call("list_page_comments", {});
  assert.equal(listed.comments.find((c) => c.id === id).selectionContext.status, "attached");
  assert.deepEqual(await call("edit_page", request), retried);
});
