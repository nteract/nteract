import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage } from "./page.ts";
import { SHAPES, pageWithSpans } from "../test/address-inputs.mjs";
import { listItemsInBlock } from "./list-items.ts";
import { projectReadContent } from "./read-content.ts";
import { projectReadChanges } from "./read-changes.ts";
import { guardPassageEdits } from "./passage-edits.ts";
import { guardCommentIntent } from "./comment-guard.ts";

const PAGE_ID = "33333333-3333-4333-8333-333333333333";

function makePage(markdown, actor = "aa".repeat(16)) {
  const base = A.from(createPageData({ pageId: PAGE_ID, title: "Lists" }), { actor });
  return A.change(base, (draft) => initializePage(draft, markdown));
}

function edit(doc, operations, actor) {
  let result;
  const next = A.change(A.clone(doc, actor ? { actor } : undefined), (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, result };
}

function editTarget(doc, baseHeads, operations) {
  const guarded = guardPassageEdits(doc, baseHeads, operations);
  return edit(doc, guarded.operations);
}

function listInfo(doc, kind) {
  const read = projectReadContent(doc);
  const entry = read.outline.find((e) => e.type === kind);
  assert.ok(entry, `list of kind ${kind} should exist`);
  return {
    listId: entry.node_id,
    itemIds: entry.items.map((item) => item.node_id),
    entry,
    markdown: read.blocks.map((b) => b.markdown).join("\n\n"),
  };
}

const SAMPLE_LISTS = [
  "- Open item one",
  "- Open item two",
  "- Open item three",
  "",
  "1. Step one",
  "2. Step two",
  "",
  "- [ ] Ship PR 1",
  "- [ ] Ship PR 1b",
  "- [x] Ship PR 2",
  "",
  "Trailing paragraph.",
].join("\n");

test("list items between unknown blocks keep their outline indices and inner cursors", () => {
  const { doc, id } = pageWithSpans([
    ...SHAPES["unknown-block-last-with-text"],
    ...SHAPES["adjacent-list-kinds"],
    ...SHAPES["unknown-block-last-with-text"],
  ]);
  const { items, byList } = listItemsInBlock(doc, id);
  assert.deepEqual([...byList.keys()], [2, 3, 4]);
  const cursor = (at) => A.getCursor(doc, ["blocks", id, "richText"], at);
  assert.deepEqual(
    items.map((item) => [item.listIndex, item.listKind, item.id]),
    [
      [2, "bullet-list", cursor(8)],
      [3, "ordered-list", cursor(11)],
      [4, "task-list", cursor(14)],
    ],
  );
});

test("read_page and read_page_changes expose stable item node_ids distinct from list node_id", () => {
  const doc = makePage(SAMPLE_LISTS);
  const bullet = listInfo(doc, "bullet-list");
  const ordered = listInfo(doc, "ordered-list");
  const task = listInfo(doc, "task-list");

  assert.equal(bullet.itemIds.length, 3);
  assert.equal(ordered.itemIds.length, 2);
  assert.equal(task.itemIds.length, 3);
  assert.equal(
    new Set([bullet.listId, ...bullet.itemIds]).size,
    4,
    "bullet list id and all item ids are distinct (including item 0)",
  );
  assert.equal(new Set([ordered.listId, ...ordered.itemIds]).size, 3);
  assert.equal(new Set([task.listId, ...task.itemIds]).size, 4);

  // Reading by list_id returns items alongside markdown.
  const byNode = projectReadContent(doc, { node_ids: [task.listId] });
  assert.deepEqual(
    byNode.nodes[0].items.map((i) => i.node_id),
    task.itemIds,
  );

  // An item id reads that item alone; the outline carries its list.
  const byItem = projectReadContent(doc, { node_ids: [task.itemIds[2], bullet.itemIds[0]] });
  assert.deepEqual(byItem.nodes, [
    {
      node_id: bullet.itemIds[0],
      block: bullet.entry.block,
      type: "list-item",
      heading_path: [],
      list: bullet.listId,
      index: 0,
      markdown: "- Open item one",
    },
    {
      node_id: task.itemIds[2],
      block: bullet.entry.block,
      type: "list-item",
      heading_path: [],
      list: task.listId,
      index: 2,
      markdown: "- [x] Ship PR 2",
      checked: true,
    },
  ]);
  assert.deepEqual(
    byItem.outline.map((e) => e.node_id),
    [bullet.listId, task.listId],
  );

  // read_page_changes includes items on changed list nodes.
  const baseHeads = A.getHeads(doc);
  const { doc: after } = edit(doc, [
    { op: "set_node", node_id: task.itemIds[0], attrs: { checked: true } },
  ]);
  const delta = projectReadChanges(after, { since_heads: baseHeads });
  assert.equal(delta.changes.length, 1);
  assert.deepEqual(
    delta.changes[0].items.map((i) => i.node_id),
    task.itemIds,
  );
});

test("item-scoped replace_match, format_match, and direct set_node checked toggle preserve item & list ids", () => {
  const doc = makePage(SAMPLE_LISTS);
  const bullet = listInfo(doc, "bullet-list");
  const task = listInfo(doc, "task-list");

  // "Open" appears in all 3 bullet items; scoping to itemIds[1] makes it unique without occurrence.
  const { doc: next } = edit(doc, [
    { op: "replace_match", node_id: bullet.itemIds[1], match_text: "Open", replacement: "Done" },
    { op: "format_match", node_id: bullet.itemIds[2], match_text: "Open", add: { strong: true } },
    { op: "set_node", node_id: task.itemIds[0], attrs: { checked: true } },
    { op: "set_node", node_id: task.itemIds[2], attrs: { checked: false } },
  ]);

  const bulletAfter = listInfo(next, "bullet-list");
  const taskAfter = listInfo(next, "task-list");
  assert.equal(bulletAfter.listId, bullet.listId);
  assert.deepEqual(bulletAfter.itemIds, bullet.itemIds);
  assert.equal(taskAfter.listId, task.listId);
  assert.deepEqual(taskAfter.itemIds, task.itemIds);
  assert.match(bulletAfter.markdown, /- Open item one\n- Done item two\n- \*\*Open\*\* item three/);
  assert.match(taskAfter.markdown, /- \[x\] Ship PR 1\n- \[ \] Ship PR 1b\n- \[ \] Ship PR 2/);

  // Non-task list item refuses attrs.checked with node_type_mismatch.
  assert.throws(
    () => edit(doc, [{ op: "set_node", node_id: bullet.itemIds[0], attrs: { checked: true } }]),
    (e) => e.editReason === "node_type_mismatch",
  );
});

test("insert_markdown after item_id appends inside the list without nodes_would_join and rejects wrong kind", () => {
  const doc = makePage(SAMPLE_LISTS);
  const bullet = listInfo(doc, "bullet-list");
  const ordered = listInfo(doc, "ordered-list");
  const task = listInfo(doc, "task-list");

  const { doc: next, result } = edit(doc, [
    { op: "insert_markdown", after_node_id: bullet.itemIds[0], markdown: "- Inserted middle" },
    {
      op: "insert_markdown",
      after_node_id: ordered.itemIds[1],
      markdown: "1. Step three\n2. Step four",
    },
    { op: "insert_markdown", after_node_id: task.itemIds[2], markdown: "- [ ] Ship PR 3" },
  ]);

  const bulletAfter = listInfo(next, "bullet-list");
  const orderedAfter = listInfo(next, "ordered-list");
  const taskAfter = listInfo(next, "task-list");
  assert.equal(bulletAfter.listId, bullet.listId);
  assert.equal(bulletAfter.itemIds.length, 4);
  assert.equal(bulletAfter.itemIds[0], bullet.itemIds[0]);
  assert.deepEqual(result.edits[0].nodes, [bulletAfter.itemIds[1]]);
  assert.equal(bulletAfter.itemIds[2], bullet.itemIds[1]);
  assert.equal(orderedAfter.itemIds.length, 4);
  assert.deepEqual(result.edits[1].nodes, [orderedAfter.itemIds[2], orderedAfter.itemIds[3]]);
  assert.equal(taskAfter.itemIds.length, 4);
  assert.deepEqual(result.edits[2].nodes, [taskAfter.itemIds[3]]);
  assert.match(bulletAfter.markdown, /- Open item one\n- Inserted middle\n- Open item two/);
  assert.match(taskAfter.markdown, /- \[x\] Ship PR 2\n- \[ \] Ship PR 3/);

  // Inserting after listId (top-level) still inserts AFTER the list (paragraph works).
  const { doc: afterList } = edit(next, [
    { op: "insert_markdown", after_node_id: bullet.listId, markdown: "Paragraph below bullets." },
  ]);
  assert.match(
    listInfo(afterList, "bullet-list").markdown,
    /- Open item three\n\nParagraph below bullets\./,
  );

  // Refuses mismatched list kind or non-list Markdown.
  for (const bad of ["Plain paragraph", "1. Wrong kind", "- [ ] Wrong kind", "- a\n\nPara"]) {
    assert.throws(
      () => edit(doc, [{ op: "insert_markdown", after_node_id: bullet.itemIds[0], markdown: bad }]),
      (e) => e.editReason === "field_invalid",
    );
  }
});

test("delete_node removes list items in place (preserving item 1 id when item 0 is deleted) and refuses bad ranges", () => {
  const doc = makePage(SAMPLE_LISTS);
  const bullet = listInfo(doc, "bullet-list");
  const ordered = listInfo(doc, "ordered-list");

  // Delete item 0: item 1 becomes item 0 AND keeps its exact item_id!
  const { doc: delFirst, result } = edit(doc, [{ op: "delete_node", node_id: bullet.itemIds[0] }]);
  assert.equal(result.edits[0].type, "list-item");
  const bulletAfter = listInfo(delFirst, "bullet-list");
  assert.deepEqual(bulletAfter.itemIds, [bullet.itemIds[1], bullet.itemIds[2]]);
  assert.doesNotMatch(bulletAfter.markdown, /Open item one/);

  // Delete contiguous range of all remaining items removes the whole list cleanly.
  const { doc: delAll, result: allRes } = edit(delFirst, [
    {
      op: "delete_node",
      node_id: bulletAfter.itemIds[0],
      through_node_id: bulletAfter.itemIds[1],
    },
  ]);
  assert.equal(allRes.edits[0].deleted, 2);
  assert.equal(
    projectReadContent(delAll).outline.filter((e) => e.type === "bullet-list").length,
    0,
  );

  // Refusals: cross-list, reversed, and mixed with top-level node.
  for (const op of [
    { op: "delete_node", node_id: bullet.itemIds[2], through_node_id: bullet.itemIds[0] },
    { op: "delete_node", node_id: bullet.itemIds[0], through_node_id: ordered.itemIds[0] },
    { op: "delete_node", node_id: bullet.itemIds[0], through_node_id: bullet.listId },
    { op: "delete_node", node_id: bullet.listId, through_node_id: bullet.itemIds[0] },
  ]) {
    assert.throws(() => edit(doc, [op]), { status: 400, code: "invalid_delete" });
  }
});

test("item ids are refused with wrong_address_kind by non-item ops and comments", () => {
  const doc = makePage(SAMPLE_LISTS);
  const bullet = listInfo(doc, "bullet-list");

  for (const op of [
    { op: "replace_nodes", node_id: bullet.itemIds[0], markdown: "- x" },
    { op: "move_nodes", node_id: bullet.itemIds[0], after_node_id: bullet.itemIds[1] },
    { op: "set_image", node_id: bullet.itemIds[0], alt: "x" },
    { op: "insert_image", after_node_id: bullet.itemIds[0], asset_id: "a".repeat(64), alt: "" },
    { op: "insert_node", after_node_id: bullet.itemIds[0], type: "view", attrs: { view_id: "v1" } },
  ]) {
    assert.throws(() => edit(doc, [op]), { status: 400, code: "wrong_address_kind" });
  }

  assert.throws(
    () =>
      guardCommentIntent(
        doc,
        "manage_page_comment",
        { action: "add", node_id: bullet.itemIds[0], body: "hi", selected_text: "Open" },
        A.getHeads(doc),
      ),
    { status: 400, code: "wrong_address_kind" },
  );
});

test("conflict_scope target: concurrent list item inserts, adjacent deletes, edits, and task toggles", () => {
  const base = makePage(SAMPLE_LISTS);
  const baseHeads = A.getHeads(base);
  const bullet = listInfo(base, "bullet-list");
  const task = listInfo(base, "task-list");

  // 1. Insert item + delete adjacent item vs stale edit to surviving item -> lands.
  const delMiddle = edit(base, [{ op: "delete_node", node_id: bullet.itemIds[1] }]).doc;
  const editedFirst = editTarget(delMiddle, baseHeads, [
    { op: "replace_match", node_id: bullet.itemIds[0], match_text: "Open", replacement: "Done" },
  ]).doc;
  assert.match(listInfo(editedFirst, "bullet-list").markdown, /- Done item one\n- Open item three/);

  const inserted = edit(base, [
    { op: "insert_markdown", after_node_id: bullet.itemIds[2], markdown: "- Item four" },
  ]).doc;
  const editedAfterIns = editTarget(inserted, baseHeads, [
    { op: "replace_match", node_id: bullet.itemIds[1], match_text: "Open", replacement: "Done" },
  ]).doc;
  assert.match(
    listInfo(editedAfterIns, "bullet-list").markdown,
    /- Done item two\n- Open item three\n- Item four/,
  );

  // 2. Deleting an item conflicts with a stale edit to that same item.
  const delFirst = edit(base, [{ op: "delete_node", node_id: bullet.itemIds[0] }]).doc;
  assert.throws(
    () =>
      editTarget(delFirst, baseHeads, [
        {
          op: "replace_match",
          node_id: bullet.itemIds[0],
          match_text: "Open",
          replacement: "Done",
        },
      ]),
    (e) =>
      e.status === 409 &&
      e.code === "edit_conflict" &&
      e.details?.conflicts?.[0]?.reason === "target_structure_changed",
  );

  // 3. Two agents toggling different task items concurrently both land!
  const toggledA = edit(base, [
    { op: "set_node", node_id: task.itemIds[0], attrs: { checked: true } },
  ]).doc;
  const toggledBoth = editTarget(toggledA, baseHeads, [
    { op: "set_node", node_id: task.itemIds[1], attrs: { checked: true } },
  ]).doc;
  assert.match(
    listInfo(toggledBoth, "task-list").markdown,
    /- \[x\] Ship PR 1\n- \[x\] Ship PR 1b\n- \[x\] Ship PR 2/,
  );

  // 4. Deleting a task item conflicts with a stale toggle on that task item.
  const delTask = edit(base, [{ op: "delete_node", node_id: task.itemIds[1] }]).doc;
  assert.throws(
    () =>
      editTarget(delTask, baseHeads, [
        { op: "set_node", node_id: task.itemIds[1], attrs: { checked: true } },
      ]),
    (e) =>
      e.status === 409 &&
      e.code === "edit_conflict" &&
      e.details?.conflicts?.[0]?.reason === "target_structure_changed",
  );
});

test("deleting every item of a sole list keeps a marked empty paragraph, and refuses joining flanking lists", () => {
  const sole = makePage("- Only one");
  const soleList = listInfo(sole, "bullet-list");
  const { doc: emptied } = edit(sole, [{ op: "delete_node", node_id: soleList.itemIds[0] }]);
  const readEmpty = projectReadContent(emptied);
  assert.equal(readEmpty.outline.length, 1);
  assert.equal(readEmpty.outline[0].type, "paragraph");
  assert.ok(readEmpty.outline[0].node_id, "sole emptied block keeps a marked paragraph node_id");

  const sandwiched = makePage("- Top\n\n- [ ] Middle\n\n- Bottom");
  const middle = listInfo(sandwiched, "task-list");
  assert.throws(() => edit(sandwiched, [{ op: "delete_node", node_id: middle.itemIds[0] }]), {
    status: 400,
    code: "nodes_would_join",
  });
});

test("nested-list-first items get valid item node_ids and can be inserted via insert_markdown", () => {
  const doc = makePage("- Parent\n- - Nested first");
  const bullet = listInfo(doc, "bullet-list");
  assert.equal(bullet.itemIds.length, 2);
  assert.ok(
    bullet.itemIds[0] && bullet.itemIds[1],
    "nested-list-first item gets a non-null node_id",
  );

  const { doc: next, result } = edit(doc, [
    { op: "insert_markdown", after_node_id: bullet.itemIds[0], markdown: "- - Inserted nested" },
  ]);
  const after = listInfo(next, "bullet-list");
  assert.equal(after.itemIds.length, 3);
  assert.deepEqual(result.edits[0].nodes, [after.itemIds[1]]);
  assert.ok(after.itemIds[1], "inserted nested-list-first item has non-null node_id");
});

test("losing the first list item's outer marker never lets the old item id alias the whole list", () => {
  const doc = makePage("- one\n- two\n- three\n\nTail");
  const before = listInfo(doc, "bullet-list");
  const oldFirstItemId = before.itemIds[0];
  const key = Object.keys(doc.blocks)[0];

  // Remove only the first item's outer `unordered-list-item` marker (1 char at offset 0).
  const damaged = A.change(A.clone(doc), (draft) => {
    A.splice(draft, ["blocks", key, "richText"], 0, 1);
  });

  // The list gets no top-level id while its first item lacks an outer marker,
  // so oldFirstItemId still resolves solely as item 0 — never as the whole list.
  const read = projectReadContent(damaged);
  const listEntry = read.outline.find((e) => e.type === "bullet-list");
  assert.equal(listEntry.node_id, null);
  assert.equal(listEntry.items[0].node_id, oldFirstItemId);
  const [readAlone] = projectReadContent(damaged, { node_ids: [oldFirstItemId] }).nodes;
  assert.equal(readAlone.list, null);
  assert.equal(readAlone.markdown, "- one");

  // delete_node with oldFirstItemId removes only item 0, preserving two and three.
  const { doc: afterDelete } = edit(damaged, [{ op: "delete_node", node_id: oldFirstItemId }]);
  const mdAfterDelete = projectReadContent(afterDelete)
    .blocks.map((b) => b.markdown)
    .join("\n\n");
  assert.doesNotMatch(mdAfterDelete, /- one/);
  assert.match(mdAfterDelete, /- two\n- three/);
  assert.match(mdAfterDelete, /Tail/);

  // replace_match with oldFirstItemId stays scoped to item 0 and cannot match "two".
  assert.throws(
    () =>
      edit(damaged, [
        { op: "replace_match", node_id: oldFirstItemId, match_text: "two", replacement: "TWO" },
      ]),
    (e) => e.editReason === "match_zero",
  );

  // insert_markdown after oldFirstItemId inserts inside the list after item 0.
  const { doc: afterInsert } = edit(damaged, [
    { op: "insert_markdown", after_node_id: oldFirstItemId, markdown: "- inserted" },
  ]);
  assert.match(
    projectReadContent(afterInsert)
      .blocks.map((b) => b.markdown)
      .join("\n\n"),
    /- one\n- inserted\n- two\n- three/,
  );
});

test("an item read alone writes back unchanged with insert_markdown after it, nested items too", () => {
  const doc = makePage(
    [
      "## Plan",
      "",
      "- Parent with **bold**",
      "  - nested one",
      "  - nested two",
      "",
      "  continued paragraph",
      "- Second",
      "",
      "3. Third step",
      "4. Fourth step",
      "",
      "- [ ] Open task",
      "- [x] Closed task",
    ].join("\n"),
  );
  for (const kind of ["bullet-list", "ordered-list", "task-list"]) {
    const list = listInfo(doc, kind);
    for (const [index, id] of list.itemIds.entries()) {
      const [item] = projectReadContent(doc, { node_ids: [id] }).nodes;
      assert.equal(item.type, "list-item");
      assert.equal(item.list, list.listId);
      assert.equal(item.index, index);
      assert.deepEqual(item.heading_path, ["Plan"]);
      const { doc: next, result } = edit(doc, [
        { op: "insert_markdown", after_node_id: id, markdown: item.markdown },
      ]);
      const [fresh] = result.edits[0].nodes;
      const [copy] = projectReadContent(next, { node_ids: [fresh] }).nodes;
      assert.deepEqual(
        { ...copy, node_id: id, index },
        item,
        `${kind} item ${index} reads back as written`,
      );
      assert.equal(listInfo(next, kind).itemIds.length, list.itemIds.length + 1);
    }
  }
  const bullet = listInfo(doc, "bullet-list");
  const [parent] = projectReadContent(doc, { node_ids: [bullet.itemIds[0]] }).nodes;
  assert.equal(
    parent.markdown,
    "- Parent with **bold**\n\n  - nested one\n  - nested two\n\n  continued paragraph",
  );
  const task = listInfo(doc, "task-list");
  assert.deepEqual(
    projectReadContent(doc, { node_ids: task.itemIds }).nodes.map((n) => n.checked),
    [false, true],
  );
  // An ordered item reads as item 1: Pages numbers every ordered list from 1.
  const ordered = listInfo(doc, "ordered-list");
  assert.equal(
    projectReadContent(doc, { node_ids: [ordered.itemIds[1]] }).nodes[0].markdown,
    "1. Fourth step",
  );
});

test("a list with no id of its own, alone in its block, still reads its items", () => {
  const doc = makePage("- one\n- two\n- three");
  const before = listInfo(doc, "bullet-list");
  const key = Object.keys(doc.blocks)[0];
  // Remove only the first item's outer marker: the list loses its own id.
  const damaged = A.change(A.clone(doc), (draft) => {
    A.splice(draft, ["blocks", key, "richText"], 0, 1);
  });
  const entry = projectReadContent(damaged).outline.find((e) => e.type === "bullet-list");
  assert.equal(entry.node_id, null);
  assert.deepEqual(
    entry.items.map((item) => item.node_id),
    before.itemIds,
  );
  const [item] = projectReadContent(damaged, { node_ids: [before.itemIds[1]] }).nodes;
  assert.equal(item.type, "list-item");
  assert.equal(item.list, null);
  assert.equal(item.index, 1);
  assert.equal(item.markdown, "- two");
});
