// Runs of top-level nodes that reach more than one storage block
// (model/node-range.ts): delete_node, replace_nodes and move_nodes with
// node_id in one block and through_node_id in another.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  appendBlock,
  applyPageOperation,
  createPageData,
  initializePage,
  orderedBlockIds,
} from "./page.ts";
import { blockMarkdown } from "./richtext.ts";
import { nodeAddresses } from "./addresses.ts";
import { projectComments } from "./comments.ts";
import { projectReadComments } from "./read-comments.ts";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { applyCommentRewrites, moveComments } from "./move-nodes.ts";
import { markedNode, writeTargets } from "./agent-presence.ts";

const PAGE = "77777777-7777-4777-8777-777777777777";

/** A Page with one block per argument, in order. */
function page(...blocks) {
  return A.change(A.from(createPageData({ pageId: PAGE, title: "Plan" })), (draft) => {
    initializePage(draft, blocks[0], "b0");
    for (const [i, markdown] of blocks.slice(1).entries())
      appendBlock(draft, markdown, `b${i + 1}`);
  });
}
/** The Page as an agent reads it: each block's Markdown in order, and every
 * top-level node id in order. */
const read = (doc) => ({
  blocks: orderedBlockIds(doc).map((key) => blockMarkdown(doc.blocks[key], PAGE)),
  ids: orderedBlockIds(doc).flatMap((key) => nodeAddresses(doc, key)),
});
const ids = (doc) => read(doc).ids;

function edit(doc, operations, comments = newCommentsDoc()) {
  let result;
  let targets;
  const trace = [];
  const state = moveComments(comments);
  const next = A.change(A.clone(doc), (draft) => {
    result = applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations },
      comments: state,
      trace,
    });
    targets = writeTargets(draft, trace);
  });
  const nextComments = state.rewrites.size
    ? A.change(comments, (draft) => applyCommentRewrites(draft, state.rewrites))
    : comments;
  return { doc: next, comments: nextComments, result, detached: state.detached, targets };
}
const refused = (doc, operations, code, pattern) =>
  assert.throws(
    () => edit(doc, operations),
    (error) => error.code === code && (!pattern || pattern.test(error.message)),
    JSON.stringify(operations),
  );
/** No refusal names storage: an agent can't see a block. */
const blockFree = (doc, operations) =>
  assert.throws(
    () => edit(doc, operations),
    (error) => !/\bblocks?\b/i.test(error.message),
    JSON.stringify(operations),
  );

// A1 A2 | B1 | C1 C2 | D1
const four = () => page("A1\n\nA2", "B1", "C1\n\nC2", "D1");

test("delete_node deletes a run that starts in one block and ends in another", () => {
  const doc = four();
  const [a1, a2, , c1, c2, d1] = ids(doc);
  const {
    doc: after,
    result,
    targets,
  } = edit(doc, [{ op: "delete_node", node_id: a2, through_node_id: c1 }]);
  // The block the run emptied is gone; no empty paragraph stands in for it.
  assert.deepEqual(read(after), { blocks: ["A1", "C2", "D1"], ids: [a1, c2, d1] });
  assert.deepEqual(result.edits[0], {
    op: "delete_node",
    node_id: a2,
    through_node_id: c1,
    deleted: 3,
    type: "paragraph",
  });
  // Presence names the node that followed the run.
  assert.equal(markedNode(after, targets[0]), c2);
});

test("delete_node removes whole blocks at either end of a run, and keeps one block for an emptied Page", () => {
  const doc = four();
  const [a1, a2, b1, c1, c2, d1] = ids(doc);
  // B whole, C whole: the run opens a block and closes one.
  const middle = edit(doc, [{ op: "delete_node", node_id: b1, through_node_id: c2 }]);
  assert.deepEqual(read(middle.doc), { blocks: ["A1\n\nA2", "D1"], ids: [a1, a2, d1] });
  assert.equal(markedNode(middle.doc, middle.targets[0]), d1);
  // Through the Page's last node: presence names the node before the run.
  const tail = edit(doc, [{ op: "delete_node", node_id: c1, through_node_id: d1 }]);
  assert.deepEqual(read(tail.doc), { blocks: ["A1\n\nA2", "B1"], ids: [a1, a2, b1] });
  assert.equal(markedNode(tail.doc, tail.targets[0]), b1);
  // Every node of the Page: one block stays, with one empty paragraph.
  const all = edit(doc, [{ op: "delete_node", node_id: a1, through_node_id: d1 }]);
  assert.deepEqual(read(all.doc).blocks, [""]);
  assert.equal(all.result.edits[0].deleted, 6);
  const [left] = ids(all.doc);
  assert.equal(typeof left, "string");
  assert.ok(![a1, a2, b1, c1, c2, d1].includes(left));
});

test("a run across blocks is refused when it ends before it starts, in the Page's order", () => {
  const doc = four();
  const [a1, , b1, c1] = ids(doc);
  for (const [op, code, extra] of [
    ["delete_node", "invalid_delete", {}],
    ["replace_nodes", "invalid_replace", { markdown: "X" }],
    ["move_nodes", "invalid_move", { after_node_id: null }],
  ]) {
    refused(
      doc,
      [{ op, node_id: c1, through_node_id: b1, ...extra }],
      code,
      /through_node_id at or after node_id in the Page/,
    );
    blockFree(doc, [{ op, node_id: c1, through_node_id: a1, ...extra }]);
  }
});

test("replace_nodes writes the new nodes where a cross-block run started", () => {
  const doc = four();
  const [a1, a2, , c1, c2, d1] = ids(doc);
  const { doc: after, result } = edit(doc, [
    { op: "replace_nodes", node_id: a2, through_node_id: c1, markdown: "## X\n\nY" },
  ]);
  assert.deepEqual(read(after).blocks, ["A1\n\n## X\n\nY", "C2", "D1"]);
  const [, x, y] = ids(after);
  assert.deepEqual(ids(after), [a1, x, y, c2, d1]);
  assert.deepEqual(result.edits[0], {
    op: "replace_nodes",
    node_id: a2,
    through_node_id: c1,
    nodes: [x, y],
  });
  // A whole block at each end.
  const whole = edit(doc, [
    { op: "replace_nodes", node_id: a1, through_node_id: d1, markdown: "Only" },
  ]);
  assert.deepEqual(read(whole.doc).blocks, ["Only"]);
});

test("replace_nodes across blocks keeps comments outside the run and refuses a node with no Markdown form anywhere in it", () => {
  const doc = four();
  const [, a2, , c1] = ids(doc);
  let comments = newCommentsDoc();
  for (const [block_id, selected_text] of [
    ["b0", "A1"],
    ["b2", "C2"],
    ["b1", "B1"],
  ])
    ({ comments } = comment(doc, comments, { action: "add", block_id, selected_text, body: "N" }));
  const { doc: after } = edit(doc, [
    { op: "replace_nodes", node_id: a2, through_node_id: c1, markdown: "X" },
  ]);
  // The thread on the run's own text detaches; its neighbours stay.
  assert.deepEqual(
    projectComments(after, comments).map(({ selectionContext }) => selectionContext.status),
    ["attached", "attached", "detached"],
  );

  // A rule has a Markdown form; a dataframe has none. One in a later block
  // of the run refuses the whole replacement, and nothing is written.
  const framed = A.change(four(), (draft) => {
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "insert_node",
            after_node_id: nodeAddresses(draft, "b1")[0],
            type: "dataframe",
            attrs: { asset_id: "e".repeat(64), title: "T" },
          },
        ],
      },
    });
  });
  const [, fa2, , , fc1] = ids(framed);
  refused(
    framed,
    [{ op: "replace_nodes", node_id: fa2, through_node_id: fc1, markdown: "X" }],
    "markdownless_node",
    /dataframe/,
  );
});

test("move_nodes moves a run that reaches several blocks into the anchor's block", () => {
  const doc = four();
  const [a1, a2, , c1, c2, d1] = ids(doc);
  let comments = newCommentsDoc();
  ({ comments } = comment(doc, comments, {
    action: "add",
    block_id: "b0",
    selected_text: "A2",
    body: "Inside the first segment",
  }));
  ({ comments } = comment(doc, comments, {
    action: "add",
    block_id: "b2",
    selected_text: "C1",
    body: "Inside the last segment",
  }));
  ({ comments } = comment(doc, comments, {
    action: "add",
    block_id: "b1",
    body: "On the whole emptied block",
  }));
  const moved = edit(
    doc,
    [{ op: "move_nodes", node_id: a2, through_node_id: c1, after_node_id: d1 }],
    comments,
  );
  assert.deepEqual(read(moved.doc).blocks, ["A1", "C2", "D1\n\nA2\n\nB1\n\nC1"]);
  const after = ids(moved.doc);
  assert.deepEqual([after[0], after[1], after[2]], [a1, c2, d1]);
  assert.deepEqual(moved.result.edits[0], {
    op: "move_nodes",
    nodes: after.slice(3),
    comments_moved: 2,
  });
  assert.deepEqual(moved.detached, []);
  assert.deepEqual(
    projectComments(moved.doc, moved.comments).map(({ selectionContext: { status, text } }) => [
      status,
      text,
    ]),
    [
      ["attached", "A2"],
      ["attached", "C1"],
      ["attached", "B1"],
    ],
  );
});

test("move_nodes lands a cross-block run after a node of its own last block, or at the start of the Page", () => {
  const doc = four();
  const [a1, a2, b1, c1, c2, d1] = ids(doc);
  // The anchor follows the run in the run's last block.
  const down = edit(doc, [
    { op: "move_nodes", node_id: a2, through_node_id: c1, after_node_id: c2 },
  ]);
  assert.deepEqual(read(down.doc).blocks, ["A1", "C2\n\nA2\n\nB1\n\nC1", "D1"]);
  assert.equal(ids(down.doc)[1], c2);
  // The anchor precedes the run in the run's first block.
  const up = edit(doc, [{ op: "move_nodes", node_id: b1, through_node_id: d1, after_node_id: a1 }]);
  assert.deepEqual(read(up.doc).blocks, ["A1\n\nB1\n\nC1\n\nC2\n\nD1\n\nA2"]);
  assert.deepEqual([ids(up.doc)[0], ids(up.doc).at(-1)], [a1, a2]);
  const start = edit(doc, [
    { op: "move_nodes", node_id: b1, through_node_id: c1, after_node_id: null },
  ]);
  assert.deepEqual(read(start.doc).blocks, ["B1\n\nC1\n\nA1\n\nA2", "C2", "D1"]);

  // An anchor inside the run, in a block the run takes whole or in part.
  for (const anchor of [b1, c1, a2])
    refused(
      doc,
      [{ op: "move_nodes", node_id: a2, through_node_id: c1, after_node_id: anchor }],
      "invalid_move",
      /inside the range/,
    );
  // The run already follows its anchor, though they sit in different blocks.
  refused(
    doc,
    [{ op: "move_nodes", node_id: b1, through_node_id: c1, after_node_id: a2 }],
    "invalid_move",
    /nothing to move/,
  );
  refused(
    doc,
    [{ op: "move_nodes", node_id: a1, through_node_id: c1, after_node_id: null }],
    "invalid_move",
    /nothing to move/,
  );
});

test("move_nodes refuses a run whose blocks end and open with lists of one kind", () => {
  const doc = page("Intro", "- a", "- b", "Outro");
  const [, a, b, outro] = ids(doc);
  // The two lists read as two nodes; one block would hold them as one.
  refused(
    doc,
    [{ op: "move_nodes", node_id: a, through_node_id: b, after_node_id: outro }],
    "nodes_would_join",
    /two lists of the same kind/,
  );
  blockFree(doc, [{ op: "move_nodes", node_id: a, through_node_id: b, after_node_id: outro }]);
  // Each moves alone.
  const { doc: after } = edit(doc, [{ op: "move_nodes", node_id: a, after_node_id: outro }]);
  assert.deepEqual(read(after).blocks, ["Intro", "- b", "Outro\n\n- a"]);
});

test("a later operation in the batch names nodes around a cross-block run that an earlier one removed", () => {
  const doc = four();
  const [a1, a2, , c1, c2, d1] = ids(doc);
  const { doc: after } = edit(doc, [
    { op: "delete_node", node_id: a2, through_node_id: c1 },
    { op: "insert_markdown", after_node_id: a1, markdown: "After A1" },
    { op: "replace_nodes", node_id: c2, through_node_id: d1, markdown: "End" },
  ]);
  assert.deepEqual(read(after).blocks, ["A1\n\nAfter A1", "End"]);
  // A node the run removed is gone for the rest of the batch.
  refused(
    doc,
    [
      { op: "delete_node", node_id: a2, through_node_id: c1 },
      { op: "delete_node", node_id: c1 },
    ],
    "node_not_found",
  );
});

test("a person's typing in a node of a run across blocks merges without bringing the block back", () => {
  const doc = four();
  const [, a2, b1, c1] = ids(doc);
  const peer = A.change(A.clone(doc), (draft) => {
    A.splice(draft, ["blocks", "b1", "richText"], 2, 0, " typed");
    A.splice(draft, ["blocks", "b2", "richText"], 2, 0, " typed");
  });
  const { doc: after } = edit(doc, [{ op: "delete_node", node_id: a2, through_node_id: c1 }]);
  const merged = A.merge(after, peer);
  // What was typed into the removed block goes with it. What was typed
  // into a node of a block that stays lands at the run's old place there.
  assert.deepEqual(orderedBlockIds(merged), ["b0", "b2", "b3"]);
  assert.equal(blockMarkdown(merged.blocks.b0, PAGE), "A1");
  assert.match(blockMarkdown(merged.blocks.b2, PAGE), /typed/);
  assert.ok(!ids(merged).includes(b1));
});

test("read_page_changes reports a run across blocks node by node, removed blocks included", async () => {
  const { projectReadChanges } = await import("./read-changes.ts");
  const doc = four();
  const [a1, a2, b1, c1, c2, d1] = ids(doc);
  const since = { since_heads: A.getHeads(doc) };
  const deleted = edit(doc, [{ op: "delete_node", node_id: a2, through_node_id: c1 }]).doc;
  assert.deepEqual(
    projectReadChanges(deleted, since).changes.map((change) => [
      change.change,
      change.node_id,
      change.before_node_id,
    ]),
    [
      ["deleted", a2, b1],
      ["deleted", b1, c1],
      ["deleted", c1, c2],
    ],
  );
  const moved = edit(doc, [
    { op: "move_nodes", node_id: a2, through_node_id: c1, after_node_id: d1 },
  ]).doc;
  const changes = projectReadChanges(moved, since).changes;
  assert.deepEqual(
    changes.filter((change) => change.change === "deleted").map((change) => change.node_id),
    [a2, b1, c1],
  );
  assert.deepEqual(
    changes.filter((change) => change.change !== "deleted").map((change) => change.node_id),
    ids(moved).slice(3),
  );
  assert.ok(!changes.some((change) => [a1, c2, d1].includes(change.node_id)));
});

test("move_nodes with a null anchor lands a cross-block run before the Page's first node, in its own first block", () => {
  const doc = four();
  const [a1, a2, , c1, c2, d1] = ids(doc);
  const { doc: after } = edit(doc, [
    { op: "move_nodes", node_id: a2, through_node_id: c1, after_node_id: null },
  ]);
  assert.deepEqual(read(after).blocks, ["A2\n\nB1\n\nC1\n\nA1", "C2", "D1"]);
  assert.deepEqual(ids(after).slice(3), [a1, c2, d1]);
});

test("a whole-block comment on a block a deleted or replaced run removes reads as detached", () => {
  const doc = four();
  const [, a2, , c1] = ids(doc);
  const { comments } = comment(doc, newCommentsDoc(), {
    action: "add",
    block_id: "b1",
    body: "On the whole block",
  });
  for (const op of [
    { op: "delete_node", node_id: a2, through_node_id: c1 },
    { op: "replace_nodes", node_id: a2, through_node_id: c1, markdown: "X" },
  ]) {
    const { doc: after } = edit(doc, [op]);
    const [thread] = projectReadComments(after, { state: "open" }, comments);
    assert.equal(thread.node_id, null, op.op);
    assert.deepEqual(thread.selectionContext, { status: "detached" }, op.op);
  }
});

test("read_page_changes reports a replaced run across blocks as its nodes deleted and the new ones inserted", async () => {
  const { projectReadChanges } = await import("./read-changes.ts");
  const doc = four();
  const [a1, a2, b1, c1, c2, d1] = ids(doc);
  const { doc: after, result } = edit(doc, [
    { op: "replace_nodes", node_id: a2, through_node_id: c1, markdown: "X\n\nY" },
  ]);
  const { changes } = projectReadChanges(after, { since_heads: A.getHeads(doc) });
  assert.deepEqual(
    changes.filter((change) => change.change === "deleted").map((change) => change.node_id),
    [a2, b1, c1],
  );
  assert.deepEqual(
    changes.filter((change) => change.change !== "deleted").map((change) => change.node_id),
    result.edits[0].nodes,
  );
  assert.ok(!changes.some((change) => [a1, c2, d1].includes(change.node_id)));
});

test("a run that reaches content this build can't place is refused whole", () => {
  const S = (value) => new A.ImmutableString(value);
  const base = page("A1", "| a | b |\n| --- | --- |\n| After | 2 |", "C1");
  const doc = A.change(base, (draft) =>
    A.splitBlock(
      draft,
      ["blocks", "b1", "richText"],
      draft.blocks.b1.richText.indexOf("After") + 2,
      {
        type: S("future-chart"),
        parents: [S("table"), S("table-row"), S("table-cell")],
        attrs: {},
        isEmbed: false,
      },
    ),
  );
  const a1 = nodeAddresses(doc, "b0")[0];
  const c1 = nodeAddresses(doc, "b2")[0];
  for (const op of [
    { op: "delete_node", node_id: a1, through_node_id: c1 },
    { op: "replace_nodes", node_id: a1, through_node_id: c1, markdown: "X" },
    { op: "move_nodes", node_id: a1, through_node_id: c1, after_node_id: null },
  ]) {
    refused(doc, [op], "node_not_found", /reads differently from how it's stored/);
    blockFree(doc, [op]);
  }
});
