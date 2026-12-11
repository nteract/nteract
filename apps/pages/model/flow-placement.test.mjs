// Inserts with no node anchor write into the Page's first or last block, so
// a Page an agent builds in pieces stays one flow (model/flow-placement.ts).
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
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { MAX_PASSAGE_BLOCK_LENGTH } from "./replace-match.ts";
import { MAX_FLOW_BLOCK_LENGTH } from "./flow-placement.ts";

const PAGE = "66666666-6666-4666-8666-666666666666";
const KEY = "main";
const ASSET = "a".repeat(64);

const page = (markdown) =>
  A.change(A.from(createPageData({ pageId: PAGE, title: "Flow" })), (draft) =>
    initializePage(draft, markdown, KEY),
  );
function edit(doc, operations) {
  let result;
  const next = A.change(A.clone(doc), (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, result };
}
const all = (doc) =>
  orderedBlockIds(doc)
    .map((key) => blockMarkdown(doc.blocks[key], PAGE))
    .join("\n\n");

test("an omitted after_node_id appends after the last node, in the last block", () => {
  const doc = page("Alpha\n\nBeta");
  const before = nodeAddresses(doc, KEY);
  const { doc: after, result } = edit(doc, [{ op: "insert_markdown", markdown: "Gamma\n\nDelta" }]);
  assert.deepEqual(orderedBlockIds(after), [KEY]);
  assert.equal(all(after), "Alpha\n\nBeta\n\nGamma\n\nDelta");
  const [entry] = result.edits;
  assert.equal(entry.node_id, undefined);
  assert.deepEqual(nodeAddresses(after, KEY), [...before, ...entry.nodes]);
});

test("a null after_node_id writes before the first node, in the first block", () => {
  const doc = page("Alpha\n\nBeta");
  const before = nodeAddresses(doc, KEY);
  const { doc: after, result } = edit(doc, [
    { op: "insert_markdown", markdown: "# Title", after_node_id: null },
  ]);
  assert.deepEqual(orderedBlockIds(after), [KEY]);
  assert.equal(all(after), "# Title\n\nAlpha\n\nBeta");
  assert.deepEqual(nodeAddresses(after, KEY), [...result.edits[0].nodes, ...before]);
});

test("a Page built in pieces by appends is one block", () => {
  let doc = page("Intro");
  for (const markdown of ["## One", "Body one.", "## Two", "- a\n- b", "Closing."])
    ({ doc } = edit(doc, [{ op: "insert_markdown", markdown }]));
  doc = edit(doc, [{ op: "insert_image", asset_id: ASSET, alt: "Chart" }]).doc;
  doc = edit(doc, [{ op: "insert_node", type: "dataframe", attrs: { asset_id: ASSET } }]).doc;
  assert.deepEqual(orderedBlockIds(doc), [KEY]);
  assert.equal(nodeAddresses(doc, KEY).length, 8);
});

test("appends in one batch land in order", () => {
  const doc = page("Start");
  const { doc: after } = edit(doc, [
    { op: "insert_markdown", markdown: "One" },
    { op: "insert_markdown", markdown: "Two" },
    { op: "insert_markdown", markdown: "Three", after_node_id: null },
  ]);
  assert.equal(all(after), "Three\n\nStart\n\nOne\n\nTwo");
  assert.deepEqual(orderedBlockIds(after), [KEY]);
});

test("a new Page's blank block takes the first insert in place of its empty paragraph", () => {
  const doc = page("");
  const { doc: after, result } = edit(doc, [{ op: "insert_markdown", markdown: "First words." }]);
  assert.deepEqual(orderedBlockIds(after), [KEY]);
  assert.equal(all(after), "First words.");
  assert.deepEqual(result.edits[0].nodes, nodeAddresses(after, KEY));
});

test("naming an empty Page's lone starter paragraph as after_node_id replaces it in place", () => {
  const doc = page("");
  const [starter] = nodeAddresses(doc, KEY);

  const md = edit(doc, [
    { op: "insert_markdown", after_node_id: starter, markdown: "# Heading\n\nBody." },
  ]);
  assert.deepEqual(orderedBlockIds(md.doc), [KEY]);
  assert.equal(all(md.doc), "# Heading\n\nBody.");
  assert.equal(nodeAddresses(md.doc, KEY).length, 2);
  assert.deepEqual(md.result.edits[0].nodes, nodeAddresses(md.doc, KEY));

  const img = edit(doc, [
    { op: "insert_image", after_node_id: starter, asset_id: ASSET, alt: "Hero" },
  ]);
  assert.deepEqual(orderedBlockIds(img.doc), [KEY]);
  assert.equal(nodeAddresses(img.doc, KEY).length, 1);

  const df = edit(doc, [
    { op: "insert_node", after_node_id: starter, type: "dataframe", attrs: { asset_id: ASSET } },
  ]);
  assert.deepEqual(orderedBlockIds(df.doc), [KEY]);
  assert.equal(nodeAddresses(df.doc, KEY).length, 1);

  // If a later operation in the same batch also names the starter node, keep
  // it alive so that later operation still resolves its anchor.
  const two = edit(doc, [
    { op: "insert_markdown", after_node_id: starter, markdown: "One." },
    { op: "insert_markdown", after_node_id: starter, markdown: "Two." },
  ]);
  assert.deepEqual(orderedBlockIds(two.doc), [KEY]);
  assert.equal(all(two.doc), "Two.\n\nOne.");
});

test("a large first insert onto an empty Page still replaces its blank starter paragraph", () => {
  const doc = page("");
  const large = "a".repeat(MAX_PASSAGE_BLOCK_LENGTH + 16);
  const { doc: after, result } = edit(doc, [{ op: "insert_markdown", markdown: large }]);
  assert.deepEqual(orderedBlockIds(after), [KEY]);
  assert.equal(nodeAddresses(after, KEY).length, 1);
  assert.equal(all(after), large);
  assert.deepEqual(result.edits[0].nodes, nodeAddresses(after, KEY));
});

test("comments on the last block stay attached through an append", () => {
  const doc = page("Alpha line.\n\nBeta line.");
  const { comments } = comment(doc, newCommentsDoc(), {
    action: "add",
    block_id: KEY,
    selected_text: "Beta line",
    body: "Note",
  });
  const { doc: after } = edit(doc, [{ op: "insert_markdown", markdown: "Gamma." }]);
  const [thread] = projectComments(after, comments);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "Beta line");
});

test("a block's Automerge object id is refused as an anchor", () => {
  const doc = page("Alpha");
  assert.throws(
    () =>
      edit(doc, [
        {
          op: "insert_markdown",
          markdown: "Own block",
          after_node_id: A.getObjectId(doc.blocks[KEY]),
        },
      ]),
    (error) => error.code === "node_not_found",
  );
});

test("content that would join a list at the edge goes in a new block instead", () => {
  const doc = page("Intro\n\n- one\n- two");
  const { doc: after, result } = edit(doc, [{ op: "insert_markdown", markdown: "- three" }]);
  const keys = orderedBlockIds(after);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], KEY);
  assert.ok(result.edits[0].nodes.length > 0);
  assert.equal(blockMarkdown(after.blocks[KEY], PAGE), "Intro\n\n- one\n- two");
  // A list of another kind joins nothing and goes in place.
  const ordered = edit(doc, [{ op: "insert_markdown", markdown: "1. first" }]).doc;
  assert.deepEqual(orderedBlockIds(ordered), [KEY]);
});

test("a last block too long to search with a passage operation is left as it is", () => {
  const long = "x".repeat(MAX_PASSAGE_BLOCK_LENGTH - 5);
  const doc = page(long);
  const { doc: after, result } = edit(doc, [{ op: "insert_markdown", markdown: "Tail." }]);
  assert.equal(orderedBlockIds(after).length, 2);
  assert.ok(result.edits[0].nodes.length > 0);
});

test("appending past MAX_FLOW_BLOCK_LENGTH starts a new block and preserves existing anchors", () => {
  const doc = page(`Anchor phrase. ${"a".repeat(MAX_FLOW_BLOCK_LENGTH - 25)}`);
  const beforeIds = nodeAddresses(doc, KEY);
  const { comments } = comment(doc, newCommentsDoc(), {
    action: "add",
    block_id: KEY,
    selected_text: "Anchor phrase",
    body: "Anchored",
  });
  const { doc: after, result } = edit(doc, [
    { op: "insert_markdown", markdown: "New section in a fresh block." },
  ]);
  const keys = orderedBlockIds(after);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], KEY);
  assert.deepEqual(nodeAddresses(after, KEY), beforeIds);
  assert.deepEqual(result.edits[0].nodes, nodeAddresses(after, keys[1]));
  const [thread] = projectComments(after, comments);
  assert.equal(thread.selectionContext.status, "attached");
});

test("with no blocks, a batch's appends make one new block and fill it", () => {
  const doc = A.change(page("Old"), (draft) => {
    delete draft.blocks[KEY];
  });
  const { doc: after } = edit(doc, [
    { op: "insert_markdown", markdown: "One" },
    { op: "insert_markdown", markdown: "Two" },
  ]);
  const keys = orderedBlockIds(after);
  assert.equal(keys.length, 1);
  assert.equal(all(after), "One\n\nTwo");
});

test("an append stays out of a block a later operation inserts after", () => {
  // The Page holds two blocks: KEY, then `last`.
  const doc = A.change(page("First"), (draft) => {
    appendBlock(draft, "> Quote");
  });
  const last = orderedBlockIds(doc).at(-1);
  const [quote] = nodeAddresses(doc, last);
  // A later insert after the last block's node goes after it, then the append.
  const after = edit(doc, [
    { op: "insert_markdown", markdown: "Appended" },
    { op: "insert_markdown", markdown: "After the node", after_node_id: quote },
  ]).doc;
  assert.equal(all(after), "First\n\n> Quote\n\nAfter the node\n\nAppended");
});

test("multiple node edits in a batch keep flow appends in the same block", () => {
  const doc = page("Alpha");
  const id = nodeAddresses(doc, KEY)[0];
  const { doc: after } = edit(doc, [
    { op: "replace_match", node_id: id, match_text: "Alpha", replacement: "Beta" },
    { op: "insert_markdown", after_node_id: null, markdown: "Before" },
    { op: "replace_match", node_id: id, match_text: "Beta", replacement: "Gamma" },
    { op: "insert_markdown", markdown: "After" },
  ]);
  const keys = orderedBlockIds(after);
  assert.deepEqual(keys, [KEY]);
  assert.equal(blockMarkdown(after.blocks[KEY], PAGE), "Before\n\nGamma\n\nAfter");
});

test("an agent's first append and a person's first keystrokes in a blank Page both survive", () => {
  const doc = page("");
  const person = A.change(A.clone(doc, { actor: "0e".repeat(16) }), (draft) => {
    A.splice(draft, ["blocks", KEY, "richText"], draft.blocks[KEY].richText.length, 0, "Typed");
  });
  const { doc: agent } = edit(doc, [{ op: "insert_markdown", markdown: "Agent text." }]);
  const merged = all(A.merge(agent, person));
  assert.match(merged, /Typed/);
  assert.match(merged, /Agent text\./);
});

test("an append and a person typing at the end of the last paragraph both survive", () => {
  const doc = page("Alpha\n\nBeta");
  const person = A.change(A.clone(doc, { actor: "0e".repeat(16) }), (draft) => {
    A.splice(draft, ["blocks", KEY, "richText"], draft.blocks[KEY].richText.length, 0, " typed");
  });
  const { doc: agent } = edit(doc, [{ op: "insert_markdown", markdown: "Gamma" }]);
  const merged = A.merge(agent, person);
  assert.match(all(merged), /typed/);
  assert.match(all(merged), /Gamma/);
  assert.deepEqual(orderedBlockIds(merged), [KEY]);
});
