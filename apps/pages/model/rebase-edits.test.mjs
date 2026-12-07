import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { createPageData, initializePage, orderedBlockIds, applyPageOperation } from "./page.ts";
import { textPath, updateSpansExactly } from "./richtext-format.ts";
import { updateSpansConfig } from "./marks.ts";
import { blockAddress, nodeAddresses } from "./addresses.ts";
import { footnoteDefinitions } from "./footnotes.ts";
import { listItemsInBlock } from "./list-items.ts";
import { tableRowsInBlock } from "./table-rows.ts";
import { projectReadContent } from "./read-content.ts";
import { rebaseEdits } from "./rebase-edits.ts";

const MARKDOWN = [
  "First passage.",
  "Keep **target** unchanged.",
  "- one\n- two",
  "| A | B |\n| --- | --- |\n| 1 | 2 |",
  "Last passage.",
].join("\n\n");

function fixture(markdown = MARKDOWN) {
  let doc = A.from(createPageData({ pageId: "rebase_test", title: "Rebase" }));
  doc = A.change(doc, (draft) => initializePage(draft, markdown));
  const key = orderedBlockIds(doc)[0];
  return {
    doc,
    key,
    block: blockAddress(doc, key),
    nodes: nodeAddresses(doc, key),
    items: listItemsInBlock(doc, key).items.map((item) => item.id),
    rows: tableRowsInBlock(doc, key).rows.map((row) => row.id),
    heads: A.getHeads(doc),
  };
}
/** `doc` after `operations`, as page scope applies them at a current revision. */
const write = (doc, operations) =>
  A.change(A.clone(doc), (draft) => {
    applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
const insert = (markdown, extra = {}) => ({ op: "insert_markdown", markdown, ...extra });
const replace = (node_id, match_text, replacement) => ({
  op: "replace_match",
  node_id,
  match_text,
  replacement,
});
/** The Page's Markdown, one string per top-level node. */
const lines = (doc) =>
  projectReadContent(doc)
    .blocks.flatMap((block) => block.markdown.split("\n\n"))
    .filter(Boolean);
/** `current` after the batch rebaseEdits admits past `heads`. */
function rebased(current, heads, operations) {
  const plan = rebaseEdits(current, heads, operations);
  assert.ok(plan, "the batch is admitted");
  assert.deepEqual(plan.operations, operations);
  assert.equal(plan.rebased, true);
  assert.deepEqual(plan.base_heads, heads);
  assert.deepEqual(plan.current_heads, A.getHeads(current));
  return write(current, plan.operations);
}
function conflicts(current, heads, operations, node_id, reason) {
  assert.throws(
    () => rebaseEdits(current, heads, operations),
    (error) => {
      assert.equal(error.status, 409, error.message);
      assert.equal(error.code, "edit_conflict");
      assert.deepEqual(error.details.conflicts, [{ node_id, reason }]);
      assert.deepEqual(error.details.current_heads, A.getHeads(current));
      return true;
    },
  );
}

test("an insert at the Page's start or end applies past any change", () => {
  const { doc, nodes, heads } = fixture();
  const moved = write(doc, [
    { op: "delete_node", node_id: nodes[1] },
    replace(nodes[0], "First", "Opening"),
  ]);
  const after = rebased(moved, heads, [
    insert("Appended."),
    insert("Led.", { after_node_id: null }),
  ]);
  const read = lines(after);
  assert.equal(read[0], "Led.");
  assert.equal(read[1], "Opening passage.");
  assert.equal(read.at(-1), "Appended.");
});

test("an insert after a node applies while the node stands, whatever changed in it", () => {
  const { doc, block, nodes, items, rows, heads } = fixture();
  const moved = write(doc, [
    replace(nodes[1], "target", "goal"),
    insert("Theirs.", { after_node_id: nodes[1] }),
    insert("- between", { after_node_id: items[0] }),
    replace(rows[1], "1", "one"),
  ]);
  const after = rebased(moved, heads, [
    insert("Mine.", { after_node_id: nodes[1] }),
    insert("- three", { after_node_id: items[1] }),
    insert("| 3 | 4 |", { after_node_id: rows[1] }),
    insert("Own block.", { after_node_id: block }),
  ]);
  const read = lines(after);
  // Directly after the node it names, ahead of what another writer put there.
  assert.deepEqual(read.slice(1, 4), ["Keep **goal** unchanged.", "Mine.", "Theirs."]);
  assert.equal(read[4], "- one\n- between\n- two\n- three");
  assert.match(read[5], /\| one \| 2 \|\n\| 3 \| 4 \|$/);
  assert.equal(read.at(-1), "Own block.");
  assert.equal(orderedBlockIds(after).length, 2);
});

test("an insert after a node deleted since the read refuses edit_conflict", () => {
  const { doc, nodes, items, rows, heads } = fixture();
  for (const [id, operation] of [
    [nodes[1], insert("After the paragraph.")],
    [items[1], insert("- three")],
    [rows[1], insert("| 3 | 4 |")],
    [nodes[1], { op: "insert_image", asset_id: "a".repeat(32), alt: "Chart" }],
  ]) {
    const moved = write(doc, [{ op: "delete_node", node_id: id }]);
    conflicts(moved, heads, [{ ...operation, after_node_id: id }], id, "anchor_deleted");
  }
});

test("an insert after a node that became another kind of thing refuses edit_conflict", () => {
  const { doc, key, nodes, heads } = fixture("First.\n\nSecond.\n\nLast.");
  const path = textPath(key);
  // Another writer wraps "Second." into a list item. Its paragraph marker
  // lives on as the item's, so the id that named a top-level node names a
  // list item.
  const moved = A.change(A.clone(doc), (draft) => {
    A.splitBlock(draft, path, "First.".length + 1, {
      type: "unordered-list-item",
      parents: [],
      attrs: {},
      isEmbed: false,
    });
    let marker = 0;
    updateSpansExactly(
      draft,
      path,
      A.spans(draft, path).map((span) =>
        span.type === "block" && marker++ === 2
          ? { ...span, value: { ...span.value, parents: ["unordered-list-item"] } }
          : span,
      ),
      updateSpansConfig,
    );
  });
  assert.deepEqual(
    listItemsInBlock(moved, key).items.map((item) => item.id),
    [nodes[1]],
  );
  // insert_markdown takes a list item too, and would write items after it.
  conflicts(
    moved,
    heads,
    [insert("After second.", { after_node_id: nodes[1] })],
    nodes[1],
    "anchor_structure_changed",
  );
  // insert_node takes no list item at all.
  conflicts(
    moved,
    heads,
    [{ op: "insert_node", type: "dataframe", after_node_id: nodes[1] }],
    nodes[1],
    "anchor_structure_changed",
  );
});

test("an insert after an item of a list that changed kind refuses edit_conflict", () => {
  const { doc, key, items, heads } = fixture("- one\n- two");
  const path = textPath(key);
  // Another writer turns the bullet list into an ordered one in place. Each
  // item's paragraph marker lives on, so the ids still name list items.
  const retyped = (value) =>
    String(value.type) === "unordered-list-item"
      ? { ...value, type: "ordered-list-item" }
      : { ...value, parents: value.parents.map(() => "ordered-list-item") };
  const moved = A.change(A.clone(doc), (draft) => {
    updateSpansExactly(
      draft,
      path,
      A.spans(draft, path).map((span) =>
        span.type === "block" ? { ...span, value: retyped(span.value) } : span,
      ),
      updateSpansConfig,
    );
  });
  const list = listItemsInBlock(moved, key);
  assert.deepEqual(
    list.items.map((item) => [item.id, item.listKind]),
    items.map((id) => [id, "ordered-list"]),
  );
  // Bullet items no longer fit the list, and the caller can't know that.
  conflicts(
    moved,
    heads,
    [insert("- three", { after_node_id: items[1] })],
    items[1],
    "anchor_structure_changed",
  );
});

test("an insert after an id no read at that revision gave is left to page scope", () => {
  const { doc, key, nodes, items, heads } = fixture();
  const moved = write(doc, [insert("Later.", { after_node_id: nodes[0] })]);
  const later = nodeAddresses(moved, key)[1];
  assert.ok(!nodes.includes(later));
  for (const operation of [
    // Made after the base revision.
    insert("After later.", { after_node_id: later }),
    insert("Malformed.", { after_node_id: "nope" }),
    insert("Not a string.", { after_node_id: 7 }),
    insert("No such node.", { after_node_id: "999@" + "ab".repeat(16) }),
    // An image goes after a block or a top-level node, never a list item.
    { op: "insert_image", asset_id: "a".repeat(32), alt: "Chart", after_node_id: items[0] },
  ])
    assert.equal(rebaseEdits(moved, heads, [operation]), null, JSON.stringify(operation));
  // One undecided insert leaves the whole batch undecided.
  assert.equal(
    rebaseEdits(moved, heads, [insert("Fine."), insert("After later.", { after_node_id: later })]),
    null,
  );
});

test("passage operations and inserts share a batch in any order", () => {
  const { doc, block, nodes, heads } = fixture();
  const moved = write(doc, [replace(nodes[0], "First", "Opening")]);
  const after = rebased(moved, heads, [
    insert("Before the target.", { after_node_id: nodes[0] }),
    replace(nodes[1], "target", "result"),
    insert("Appended."),
    { op: "format_match", node_id: nodes[4], match_text: "Last", add: { em: true } },
  ]);
  const read = lines(after);
  assert.deepEqual(read.slice(0, 3), [
    "Opening passage.",
    "Before the target.",
    "Keep **result** unchanged.",
  ]);
  assert.deepEqual(read.slice(-2), ["*Last* passage.", "Appended."]);

  // An earlier insert whose text matches as well makes the passage operation
  // ambiguous in its block, as it does at a current revision. The operation
  // refuses; it never moves to the new text.
  const ambiguous = [
    insert("A second target.", { after_node_id: nodes[0] }),
    replace(block, "target", "result"),
  ];
  assert.ok(rebaseEdits(moved, heads, ambiguous));
  for (const current of [doc, moved])
    assert.throws(
      () => write(current, ambiguous),
      (error) => error.editReason === "match_many",
    );
});

test("an edge insert leaves a blank block alone when a later operation names a node in it", () => {
  let doc = A.from(createPageData({ pageId: "rebase_blank", title: "Blank" }));
  doc = A.change(doc, (draft) => initializePage(draft, ""));
  const key = orderedBlockIds(doc)[0];
  // A blank block: one paragraph that holds only spaces.
  doc = A.change(doc, (draft) => A.splice(draft, textPath(key), 1, 0, "   "));
  const [paragraph] = nodeAddresses(doc, key);
  const heads = A.getHeads(doc);
  const moved = write(doc, [{ op: "set_title", title: "Renamed" }]);
  // Alone, the insert takes the place of the blank paragraph, id included.
  const alone = rebased(moved, heads, [insert("alpha   omega")]);
  assert.deepEqual(orderedBlockIds(alone), [key]);
  assert.deepEqual(nodeAddresses(alone, key), [paragraph]);
  // Ahead of an operation on that paragraph it goes to a block of its own,
  // so the operation edits the spaces the guard proved, never the new text.
  const batch = [insert("alpha   omega"), replace(paragraph, "   ", "kept")];
  for (const current of [doc, moved]) {
    const after = current === doc ? write(doc, batch) : rebased(moved, heads, batch);
    assert.deepEqual(lines(after), ["kept", "alpha   omega"]);
    assert.equal(orderedBlockIds(after).length, 2);
    assert.deepEqual(nodeAddresses(after, key), [paragraph]);
  }
});

test("Markdown that rewrites a footnote the Page holds is left to page scope", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const fresh = "22222222-2222-4222-8222-222222222222";
  const base = write(fixture().doc, [insert(`Noted.[^${id}]\n\n[^${id}]: Initial note.`)]);
  const heads = A.getHeads(base);
  const moved = write(base, [{ op: "set_footnote", note_id: id, markdown: "Their revision." }]);
  const body = (doc, note_id) => footnoteDefinitions(doc, [note_id])[0].markdown;
  assert.equal(body(moved, id), "Their revision.");
  for (const markdown of [
    `Again.[^${id}]\n\n[^${id}]: Mine.`,
    `[^${id}]: Mine.`,
    `Indented.\n\n   [^${id}]: Mine.`,
    `Windows line ends.\r\n\r\n[^${id}]: Mine.\r\n`,
  ])
    assert.equal(rebaseEdits(moved, heads, [insert(markdown)]), null, JSON.stringify(markdown));
  // One such insert leaves the whole batch undecided.
  assert.equal(
    rebaseEdits(moved, heads, [
      insert("Fine."),
      insert(`[^${id}]: Mine.`, { after_node_id: null }),
    ]),
    null,
  );
  // A reference rewrites nothing. Neither does a definition under a label of
  // the caller's own, or under an id the Page holds no note for: both make a
  // new note.
  const after = rebased(moved, heads, [
    insert(`Cited again.[^${id}]`),
    insert("Labelled.[^mine]\n\n[^mine]: A new note."),
    insert(`Named.[^${fresh}]\n\n[^${fresh}]: Another new note.`),
  ]);
  assert.equal(body(after, id), "Their revision.");
  assert.equal(body(after, fresh), "Another new note.");
});

test("a changed passage refuses a batch that also inserts", () => {
  const { doc, nodes, heads } = fixture();
  const moved = write(doc, [replace(nodes[1], "target", "goal")]);
  conflicts(
    moved,
    heads,
    [insert("Appended."), replace(nodes[1], "target", "result")],
    nodes[1],
    "target_text_changed",
  );
});

test("a batch the rebase can't decide is left to page scope", () => {
  const { doc, nodes, heads } = fixture();
  const moved = write(doc, [replace(nodes[0], "First", "Opening")]);
  const appended = insert("Appended.");
  for (const operations of [
    [appended, { op: "delete_node", node_id: nodes[4] }],
    [appended, { op: "set_title", title: "Renamed" }],
    [appended, { op: "replace_nodes", node_id: nodes[4], markdown: "Rewritten." }],
    [appended, { op: "move_nodes", node_id: nodes[4], after_node_id: null }],
    // The passage guard decides neither of these (rebasePassageEdits).
    [
      appended,
      { op: "format_match", node_id: nodes[4], match_text: "s", all: true, add: { em: true } },
    ],
    [appended, replace(nodes[4], "absent", "present")],
    // A passage operation that matches what an earlier insert wrote.
    [insert("Fresh text.", { after_node_id: nodes[4] }), replace(nodes[4], "Fresh", "New")],
    [],
    [appended, null],
    [appended, [appended]],
    Array.from({ length: 101 }, () => appended),
    "insert_markdown",
  ])
    assert.equal(rebaseEdits(moved, heads, operations), null, JSON.stringify(operations));
  // A revision this document doesn't hold, or heads no read gave.
  for (const base of [["f".repeat(64)], [...heads, ...heads], [], "heads", [7]])
    assert.equal(rebaseEdits(moved, base, [appended]), null, JSON.stringify(base));
  // The same batches apply at the revision they read.
  assert.ok(rebaseEdits(moved, heads, [appended]));
});
