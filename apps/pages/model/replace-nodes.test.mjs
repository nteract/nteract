// replace_nodes: replace one top-level node or a run of them in one block with
// Markdown, keeping untouched neighbours, their node_ids and comment anchors.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.mjs";
import { blockMarkdown, textPath } from "./richtext.mjs";
import { blockAddress, nodeAddresses } from "./addresses.mjs";
import { projectComments } from "./comments.mjs";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";

const PAGE = "66666666-6666-4666-8666-666666666666";
const KEY = "main";
const ASSET = "e".repeat(64);
const S = (value) => new A.ImmutableString(value);

const page = (markdown) =>
  A.change(A.from(createPageData({ pageId: PAGE, title: "Plan" })), (draft) =>
    initializePage(draft, markdown, KEY),
  );

function edit(doc, operations) {
  let result;
  const next = A.change(A.clone(doc), (draft) => {
    result = applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations },
    });
  });
  return { doc: next, result };
}

const markdown = (doc, key = KEY) => blockMarkdown(doc.blocks[key], PAGE);
const ids = (doc, key = KEY) => nodeAddresses(doc, key);
const refused = (doc, operations, code, pattern) =>
  assert.throws(
    () => edit(doc, operations),
    (error) => error.code === code && (!pattern || pattern.test(error.message)),
    JSON.stringify(operations),
  );

function withComments(doc, ...selections) {
  let comments = newCommentsDoc();
  for (const selected_text of selections)
    ({ comments } = comment(doc, comments, {
      action: "add",
      block_id: KEY,
      selected_text,
      body: "Note",
    }));
  return comments;
}

const contexts = (doc, comments) =>
  projectComments(doc, comments).map(({ selectionContext: { status, text } }) => ({
    status,
    text,
  }));

test("replace_nodes rewrites a single node and preserves neighbour ids and comments", () => {
  const doc = page("Alpha **bold**.\n\nBeta line.\n\nGamma line.");
  const comments = withComments(doc, "Alpha", "Gamma");
  const [alpha, beta, gamma] = ids(doc);
  const { doc: after, result } = edit(doc, [
    { op: "replace_nodes", node_id: beta, markdown: "## Section\n\n- one\n- two" },
  ]);
  assert.equal(markdown(after), "Alpha **bold**.\n\n## Section\n\n- one\n- two\n\nGamma line.");
  const now = ids(after);
  assert.equal(now.length, 4);
  assert.equal(now[0], alpha);
  assert.equal(now[3], gamma);
  assert.ok(!now.includes(beta));
  assert.deepEqual(result.edits, [
    {
      op: "replace_nodes",
      node_id: beta,
      block: blockAddress(doc, KEY),
      nodes: [now[1], now[2]],
    },
  ]);
  assert.deepEqual(contexts(after, comments), [
    { status: "attached", text: "Alpha" },
    { status: "attached", text: "Gamma" },
  ]);
});

test("replace_nodes rewrites a multi-node range, including first, last, and all nodes", () => {
  const doc = page("Alpha\n\nBeta\n\nGamma\n\nDelta");
  const [alpha, beta, gamma, delta] = ids(doc);

  // Middle range -> fewer nodes.
  const mid = edit(doc, [
    { op: "replace_nodes", node_id: beta, through_node_id: gamma, markdown: "> Quoted" },
  ]);
  assert.equal(markdown(mid.doc), "Alpha\n\n> Quoted\n\nDelta");
  const midIds = ids(mid.doc);
  assert.equal(midIds[0], alpha);
  assert.equal(midIds[2], delta);
  assert.deepEqual(mid.result.edits, [
    {
      op: "replace_nodes",
      node_id: beta,
      through_node_id: gamma,
      block: blockAddress(doc, KEY),
      nodes: [midIds[1]],
    },
  ]);

  // First node.
  const first = edit(doc, [{ op: "replace_nodes", node_id: alpha, markdown: "# Title" }]);
  assert.equal(markdown(first.doc), "# Title\n\nBeta\n\nGamma\n\nDelta");
  assert.deepEqual(ids(first.doc).slice(1), [beta, gamma, delta]);

  // Last node.
  const last = edit(doc, [{ op: "replace_nodes", node_id: delta, markdown: "Omega *end*" }]);
  assert.equal(markdown(last.doc), "Alpha\n\nBeta\n\nGamma\n\nOmega *end*");
  assert.deepEqual(ids(last.doc).slice(0, 3), [alpha, beta, gamma]);

  // All nodes in the block.
  const all = edit(doc, [
    { op: "replace_nodes", node_id: alpha, through_node_id: delta, markdown: "Fresh\n\nStart" },
  ]);
  assert.equal(markdown(all.doc), "Fresh\n\nStart");
  const allIds = ids(all.doc);
  assert.equal(allIds.length, 2);
  assert.ok(allIds.every((id) => ![alpha, beta, gamma, delta].includes(id)));
  assert.deepEqual(all.result.edits[0].nodes, allIds);
});

test("replace_nodes does not inherit marks from the preceding node", () => {
  const doc = page("**All bold**\n\nMiddle\n\n*All italic*");
  const [first, middle, last] = ids(doc);
  const { doc: after } = edit(doc, [
    { op: "replace_nodes", node_id: middle, markdown: "Plain text" },
  ]);
  assert.equal(markdown(after), "**All bold**\n\nPlain text\n\n*All italic*");
  assert.equal(ids(after)[0], first);
  assert.equal(ids(after)[2], last);
});

test("replace_nodes refuses markdownless nodes (dataframe, view, unknown)", () => {
  // Dataframe.
  let doc = page("Intro\n\nTail");
  doc = edit(doc, [
    {
      op: "insert_node",
      node: { type: "dataframe", attrs: { asset_id: ASSET, title: "T" } },
      after_node_id: ids(doc)[0],
    },
  ]).doc;
  const [, dfId, tailId] = ids(doc);
  refused(
    doc,
    [{ op: "replace_nodes", node_id: dfId, markdown: "Replaced" }],
    "markdownless_node",
    /dataframe.*delete_node/,
  );
  refused(
    doc,
    [{ op: "replace_nodes", node_id: dfId, through_node_id: tailId, markdown: "Replaced" }],
    "markdownless_node",
    /dataframe.*delete_node/,
  );

  // View.
  let viewDoc = page("Intro\n\nTail");
  viewDoc = edit(viewDoc, [
    {
      op: "insert_node",
      node: { type: "view", attrs: { view_id: "chart-1" } },
      after_node_id: ids(viewDoc)[0],
    },
  ]).doc;
  const [, viewId] = ids(viewDoc);
  refused(
    viewDoc,
    [{ op: "replace_nodes", node_id: viewId, markdown: "Replaced" }],
    "markdownless_node",
    /view.*delete_node/,
  );

  // Unknown node with no text (not lossy) refuses with markdownless_node.
  const withUnknown = A.change(page("Before\n\nAfter"), (draft) =>
    A.splitBlock(draft, textPath(KEY), draft.blocks[KEY].richText.indexOf("After") - 1, {
      type: S("future-widget"),
      parents: [],
      attrs: {},
      isEmbed: false,
    }),
  );
  const [, unknownId] = ids(withUnknown);
  refused(
    withUnknown,
    [{ op: "replace_nodes", node_id: unknownId, markdown: "Replaced" }],
    "markdownless_node",
    /future-widget.*delete_node/,
  );

  // Unknown node with text (lossy && newer) refuses with newer_content even on another node in the block.
  const withNewer = A.change(page("Before\n\nAfter"), (draft) => {
    const end = draft.blocks[KEY].richText.length;
    A.splitBlock(draft, textPath(KEY), end, {
      type: S("future-chart"),
      parents: [],
      attrs: {},
      isEmbed: false,
    });
    A.splice(draft, textPath(KEY), end + 1, 0, "series");
  });
  const [beforeId] = ids(withNewer);
  refused(
    withNewer,
    [{ op: "replace_nodes", node_id: beforeId, markdown: "Replaced" }],
    "newer_content",
    /newer version of Pages/,
  );
});

test("replace_nodes refuses when new nodes would join an adjacent list", () => {
  const doc = page("- a\n\nMiddle\n\n- b");
  const [, middle] = ids(doc);
  refused(
    doc,
    [{ op: "replace_nodes", node_id: middle, markdown: "- x" }],
    "nodes_would_join",
    /bullet-list/,
  );
  // Including the adjacent list in the range succeeds.
  const [list1, , list2] = ids(doc);
  const { doc: after } = edit(doc, [
    { op: "replace_nodes", node_id: list1, through_node_id: list2, markdown: "- a\n- x\n- b" },
  ]);
  assert.equal(markdown(after), "- a\n- x\n- b");
});

test("replace_nodes refuses cross-block, reversed, empty, and non-node addresses", () => {
  const base = page("First\n\nSecond");
  const twoBlocks = edit(base, [
    { op: "insert_markdown", markdown: "Other", after_node_id: blockAddress(base, KEY) },
  ]).doc;
  const otherKey = orderedBlockIds(twoBlocks)[1];
  const [first, second] = ids(twoBlocks, KEY);
  const [other] = ids(twoBlocks, otherKey);

  refused(
    twoBlocks,
    [{ op: "replace_nodes", node_id: first, through_node_id: other, markdown: "X" }],
    "invalid_replace",
    /different blocks/,
  );
  refused(
    twoBlocks,
    [{ op: "replace_nodes", node_id: second, through_node_id: first, markdown: "X" }],
    "invalid_replace",
    /at or after node_id/,
  );
  for (const empty of ["", "   \n\t  "])
    refused(
      base,
      [{ op: "replace_nodes", node_id: first, markdown: empty }],
      "invalid_replace",
      /delete_node/,
    );
  assert.throws(
    () => edit(base, [{ op: "replace_nodes", node_id: first }]),
    /requires a markdown string/,
  );
  refused(
    base,
    [{ op: "replace_nodes", node_id: blockAddress(base, KEY), markdown: "X" }],
    "wrong_address_kind",
  );
});

test("replace_nodes batches with other operations and reports ordered list warnings", () => {
  const doc = page("Alpha\n\nBeta\n\nGamma");
  const [alpha, beta, gamma] = ids(doc);
  const { doc: after, result } = edit(doc, [
    { op: "replace_nodes", node_id: beta, markdown: "3. Third\n4. Fourth" },
    { op: "replace_match", node_id: alpha, match_text: "Alpha", replacement: "Opening" },
    { op: "delete_node", node_id: gamma },
  ]);
  assert.equal(markdown(after), "Opening\n\n1. Third\n2. Fourth");
  assert.equal(ids(after)[0], alpha);
  assert.equal(result.edits[0].warnings?.[0]?.code, "list_numbers_reset");
  assert.equal(result.edits[1].op, "replace_match");
  assert.equal(result.edits[2].op, "delete_node");
});

test("replace_nodes merges cleanly with a peer editing another node", () => {
  const doc = page("Alpha words\n\nBeta words\n\nGamma words");
  const [alpha, beta, gamma] = ids(doc);
  const replaced = edit(A.clone(doc, { actor: "01".repeat(16) }), [
    { op: "replace_nodes", node_id: beta, markdown: "## New Beta\n\nDetails" },
  ]).doc;
  const peer = edit(A.clone(doc, { actor: "02".repeat(16) }), [
    { op: "replace_match", node_id: gamma, match_text: "Gamma", replacement: "Final" },
  ]).doc;
  const merged = A.merge(A.clone(replaced), peer);
  assert.equal(markdown(merged), "Alpha words\n\n## New Beta\n\nDetails\n\nFinal words");
  const now = ids(merged);
  assert.equal(now[0], alpha);
  assert.equal(now.at(-1), gamma);
});

test("replace_nodes refuses aside, unknown inline embed, and foreign dataframe markers", () => {
  // Aside node (has no Markdown form).
  const withAside = A.change(page("Lead\n\nTail"), (draft) => {
    const at = draft.blocks[KEY].richText.length;
    A.splitBlock(draft, textPath(KEY), at, {
      type: new A.RawString("aside"),
      parents: [],
      attrs: {},
    });
    A.splice(draft, textPath(KEY), at + 1, 0, "Side note");
  });
  const asideId = ids(withAside).at(-1);
  refused(
    withAside,
    [{ op: "replace_nodes", node_id: asideId, markdown: "Plain" }],
    "markdownless_node",
    /aside/,
  );

  // Unknown inline embed inside a paragraph (reads as unknown-inline).
  const withInline = A.change(page("Before"), (draft) => {
    const at = draft.blocks[KEY].richText.length;
    A.splitBlock(draft, textPath(KEY), at, {
      type: new A.RawString("future_chip"),
      parents: [],
      attrs: {},
      isEmbed: true,
    });
  });
  const [inlineParaId] = ids(withInline);
  refused(
    withInline,
    [{ op: "replace_nodes", node_id: inlineParaId, markdown: "Plain" }],
    "markdownless_node",
    /unknown-inline|future_chip/,
  );

  // Foreign-page dataframe marker (projects as a plain notice paragraph).
  const withForeignDf = A.change(page("Lead"), (draft) => {
    const at = draft.blocks[KEY].richText.length;
    A.splitBlock(draft, textPath(KEY), at, {
      type: new A.RawString("dataframe"),
      parents: [],
      attrs: { src: `/api/pages/other-page/assets/${"b".repeat(64)}`, title: "Foreign" },
    });
  });
  const foreignId = ids(withForeignDf).at(-1);
  refused(
    withForeignDf,
    [{ op: "replace_nodes", node_id: foreignId, markdown: "Plain" }],
    "markdownless_node",
    /dataframe/,
  );
});
