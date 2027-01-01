// One address for agents: every block, node and image an agent reads or
// names is `node_id`, the id of the Automerge op that made it. No tool
// schema, result or refusal carries a block's key or an older address name,
// across a scripted MCP session through the whole host.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import worker from "./index.ts";
import { tools } from "../mcp.ts";
import { fixture, pageId } from "./trash-fixture.mjs";
import { ADDRESS_PATTERN } from "../model/addresses.ts";
import { appendBlock } from "../model/page.ts";

const OLD_KEYS = new Set([
  "block",
  "block_count",
  "removed_block",
  "block_id",
  "after_block_id",
  "block_ids",
  "node_index",
  "node_range",
  "image_id",
  "before_node_index",
  "blockId",
]);
// The only keys that carry an address, and what each holds.
const ADDRESS_KEYS = new Set(["node_id", "after_node_id", "before_node_id", "image"]);
const ADDRESS_LISTS = new Set(["node_ids", "nodes"]);

/** Every key under `value`, with its path, depth first. */
function* keys(value, path = []) {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* keys(item, [...path, index]);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    yield [key, item, [...path, key]];
    yield* keys(item, [...path, key]);
  }
}

/** Assert `value` (a schema, result or refusal) names nothing by an old key
 * or a block's key, and that every address key holds an id. */
function assertAgentShape(value, keysOfBlocks, label) {
  const text = JSON.stringify(value);
  for (const key of keysOfBlocks) assert.ok(!text.includes(key), `${label} names block key ${key}`);
  for (const [key, item, path] of keys(value)) {
    assert.ok(!OLD_KEYS.has(key), `${label} has ${path.join(".")}`);
    if (ADDRESS_KEYS.has(key) && typeof item === "string")
      assert.match(item, ADDRESS_PATTERN, `${label} ${path.join(".")}`);
    if (ADDRESS_LISTS.has(key) && Array.isArray(item) && item.every((id) => typeof id !== "object"))
      for (const id of item)
        if (id !== null) assert.match(id, ADDRESS_PATTERN, `${label} ${path.join(".")}`);
  }
}

test("no tool schema takes or describes an old address name", () => {
  const forbidden = /\b(block_id|after_block_id|block_ids|node_index|node_range|image_id)\b/;
  for (const tool of tools) {
    for (const [key, , path] of keys(tool.inputSchema))
      assert.ok(!OLD_KEYS.has(key), `${tool.name} ${path.join(".")}`);
    assert.doesNotMatch(JSON.stringify(tool), forbidden, tool.name);
  }
});

const origin = "https://pages.invalid";
let nonces = 0;
const nonce = () => `address-${String(++nonces).padStart(4, "0")}-${crypto.randomUUID()}`;

test("a scripted session names everything by node_id, and nothing by a block's key or object id", async (t) => {
  const f = await fixture(t, { env: { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin } });
  await f.page.handle.update((current) =>
    A.change(current, (draft) => {
      appendBlock(draft, "Second storage block.");
    }),
  );
  const doc = f.page.handle.doc();
  const blockKeys = Object.keys(doc.blocks);
  const blockObjectIds = blockKeys.map((key) => A.getObjectId(doc.blocks[key]));
  const seen = [];
  let id = 0;
  const call = async (name, args, { ok = true, record = true } = {}) => {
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
    if (record) seen.push([name, result.structuredContent]);
    return result.structuredContent;
  };
  const apiTool = async (operation, args) => {
    const response = await worker.fetch(
      new Request(`${origin}/api/tools`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${f.tokens.owner}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation, arguments: { page_id: pageId, ...args } }),
      }),
      f.env,
    );
    const body = await response.json();
    assert.equal(response.status, 200, `${operation}: ${JSON.stringify(body)}`);
    seen.push([operation, body]);
    return body;
  };

  let read = await call("read_page", { comments: "all" });
  assert.equal(read.blocks, undefined);
  assert.equal(read.projection, "annotated");
  const { outline } = await call("read_page", { include_content: false });
  assert.equal(outline.block_count, undefined);
  assert.equal(outline.entries[0].block, undefined);
  const [paragraph, secondBlockParagraph] = outline.entries.map((entry) => entry.node_id);
  assert.equal(read.comments[0].node_id, paragraph);
  assert.match(paragraph, ADDRESS_PATTERN);

  // Inserts teach their ids; the next request uses them with no read.
  const inserted = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [
      {
        op: "insert_markdown",
        markdown: "## Plan\n\nShip it on Friday.\n\n- Check item",
        after_node_id: paragraph,
      },
      { op: "replace_match", node_id: paragraph, match_text: "Friday", replacement: "Monday" },
    ],
  });
  const [added, replaced] = inserted.result.edits;
  assert.deepEqual(Object.keys(added).sort(), ["nodes", "op"]);
  assert.deepEqual(replaced, { op: "replace_match", node_id: paragraph, matched: 1 });
  await call("edit_page", {
    revision: inserted.revision,
    nonce: nonce(),
    operations: [
      {
        op: "set_node",
        node_id: added.nodes[1],
        match_text: "Ship",
        type: "heading",
        attrs: { level: 3 },
      },
      { op: "move_nodes", node_id: added.nodes[0], after_node_id: added.nodes[1] },
    ],
  });
  read = await call("read_page", {
    node_ids: [added.nodes[1], added.nodes[2], secondBlockParagraph],
  });
  assert.deepEqual(
    read.nodes.map((node) => [node.node_id, node.type]),
    [
      [added.nodes[1], "heading"],
      [added.nodes[2], "bullet-list"],
      [secondBlockParagraph, "paragraph"],
    ],
  );
  const itemId = read.nodes[1].items[0].node_id;
  assert.equal(read.blocks, undefined);

  // Refusals name ids too, and block object ids are not accepted anywhere.
  const wrongKind = await call(
    "edit_page",
    {
      revision: read.revision,
      nonce: nonce(),
      operations: [{ op: "move_nodes", node_id: itemId, after_node_id: added.nodes[1] }],
    },
    { ok: false },
  );
  assert.equal(wrongKind.code, "wrong_address_kind");
  const missingBlockEdit = await call(
    "edit_page",
    {
      revision: read.revision,
      nonce: nonce(),
      operations: [{ op: "delete_node", node_id: blockObjectIds[0] }],
    },
    { ok: false, record: false },
  );
  assert.equal(missingBlockEdit.code, "node_not_found");
  const missingBlockRead = await call(
    "read_page",
    { node_ids: [blockObjectIds[0]] },
    { ok: false, record: false },
  );
  assert.equal(missingBlockRead.code, "read_target_not_found");
  const badComment = await call(
    "manage_page_comment",
    {
      nonce: nonce(),
      action: "add",
      node_id: blockObjectIds[0],
      selected_text: "Second",
      revision: read.revision,
      body: "On an internal block id",
    },
    { ok: false, record: false },
  );
  assert.equal(badComment.code, "node_not_found");
  // The node was retyped after the revision this edit names.
  const conflict = await call(
    "edit_page",
    {
      revision: inserted.revision,
      nonce: nonce(),
      conflict_scope: "target",
      operations: [
        { op: "replace_match", node_id: added.nodes[1], match_text: "Ship", replacement: "Send" },
      ],
    },
    { ok: false },
  );
  assert.equal(conflict.code, "edit_conflict");
  assert.equal(conflict.conflicts[0].node_id, added.nodes[1]);

  // Comments, presence and progress name nodes by their node_id.
  const comment = await call("manage_page_comment", {
    nonce: nonce(),
    action: "add",
    node_id: added.nodes[1],
    selected_text: "Ship",
    revision: read.revision,
    body: "On a node's text",
  });
  const listed = await call("list_page_comments", { node_id: added.nodes[1] });
  assert.deepEqual(
    listed.comments.map((thread) => [thread.id, thread.node_id]),
    [[comment.result.thread_id, added.nodes[1]]],
  );
  assert.deepEqual(Object.keys(listed.comments[0].selectionContext.start), ["offsetUtf16"]);
  const progress = await apiTool("report_page_progress", {
    message: "Reviewing the plan",
    revision: read.revision,
    targets: [{ node_id: added.nodes[1], match_text: "Ship" }],
  });
  assert.equal(progress.targets[0].node_id, added.nodes[1]);
  const presence = await apiTool("read_page_presence", {});
  assert.equal(presence.progress[0].targets[0].node_id, added.nodes[1]);
  await call("read_page_changes", { since_revision: inserted.revision, comments: "all" });
  const withPresence = await call("read_page", {});
  assert.equal(withPresence.presence.progress[0].targets[0].node_id, added.nodes[1]);

  assert.ok(blockKeys.length >= 2);
  for (const [name, body] of seen) assertAgentShape(body, [...blockKeys, ...blockObjectIds], name);
});
