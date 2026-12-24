import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  createPageData,
  initializePage,
  orderedBlockIds,
  projectPage,
  applyPageOperation,
} from "./page.ts";
import { projectComments } from "./comments.ts";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { textPath, richDoc } from "./richtext.ts";
import { guardPassageEdits, rebasePassageEdits } from "./passage-edits.ts";
import { nodeAddresses } from "./addresses.ts";
import { projectReadContent } from "./read-content.ts";
import { SHAPES, pageWithSpans } from "../test/address-inputs.mjs";

function fixture(markdown = "First passage.\n\nKeep **target** unchanged.\n\nLast passage.") {
  let doc = A.from(createPageData({ pageId: "passage_test", title: "Passages" }));
  doc = A.change(doc, (draft) => initializePage(draft, markdown));
  const id = orderedBlockIds(doc)[0];
  return {
    doc,
    id,
    nodes: nodeAddresses(doc, id),
    heads: A.getHeads(doc),
  };
}
const op = (node_id, extra = {}) => ({
  op: "replace_match",
  node_id,
  match_text: "target",
  replacement: "result",
  ...extra,
});
function edit(current, baseHeads, operations) {
  const plan = guardPassageEdits(current, baseHeads, operations);
  const after = A.change(A.clone(current), (draft) =>
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations: plan.operations },
    }),
  );
  return { after, plan };
}
function rejects(current, heads, operations, reason) {
  const bytes = A.save(current),
    oldHeads = A.getHeads(current);
  assert.throws(
    () => guardPassageEdits(current, heads, operations),
    (error) => {
      assert.equal(error.status, 409, error.message);
      assert.equal(error.code, "edit_conflict");
      assert.equal(error.details.conflicts.length, 1);
      if (reason) assert.equal(error.details.conflicts[0].reason, reason);
      return true;
    },
  );
  assert.deepEqual(A.save(current), bytes);
  assert.deepEqual(A.getHeads(current), oldHeads);
}
function paragraph() {
  return { type: new A.ImmutableString("paragraph"), parents: [], attrs: {}, isEmbed: false };
}

test("a node's id scopes repeated text at the same revision without whole-block replacement", () => {
  const { doc, id, nodes, heads } = fixture("apple\n\n## apple\n\napple");
  const object = A.getObjectId(doc.blocks[id], "richText");
  const { after, plan } = edit(doc, heads, [
    op(nodes[2], { match_text: "apple", replacement: "pear" }),
  ]);
  assert.equal(plan.rebased, false);
  assert.equal(projectPage(after).blocks[0].markdown, "apple\n\n## apple\n\npear");
  assert.equal(A.getObjectId(after.blocks[id], "richText"), object);
  assert.equal(projectPage(doc).blocks[0].markdown, "apple\n\n## apple\n\napple");
});

test("node-scoped matching supports list/table/code nodes but never crosses native segments", () => {
  const { doc, id, nodes, heads } = fixture(
    "apple\n\n- apple\n- other\n\n| Name |\n| --- |\n| apple |\n\n```text\napple\n```",
  );
  for (const index of [1, 2, 3]) {
    const { after } = edit(doc, heads, [
      op(nodes[index], { match_text: "apple", replacement: "pear" }),
    ]);
    assert.equal(
      richDoc(after.blocks[id])
        .content[index].textContent({ blockSeparator: "", leafText: "" })
        .includes("pear"),
      true,
    );
    assert.equal(
      richDoc(after.blocks[id]).content[0].textContent({ blockSeparator: "", leafText: "" }),
      "apple",
    );
  }
  assert.throws(
    () => edit(doc, heads, [op(nodes[1], { match_text: "appleother" })]),
    /found 0 matches/,
  );
});

test("unrelated edits in the same rich block preserve both contributions, marks and comment anchors", () => {
  let { doc, id, nodes } = fixture();
  const { comments } = comment(
    doc,
    newCommentsDoc(),
    { action: "add", block_id: id, selected_text: "Last passage.", body: "Keep this" },
    { principal: "human", displayName: "Human", driver: "Browser" },
  );
  const heads = A.getHeads(doc),
    path = textPath(id);
  const current = A.change(A.clone(doc), (draft) => {
    A.splice(draft, path, draft.blocks[id].richText.indexOf("First"), 0, "New ");
    A.splice(draft, path, draft.blocks[id].richText.indexOf("Last"), 0, "Still ");
  });
  const { after, plan } = edit(current, heads, [op(nodes[1])]);
  assert.equal(plan.rebased, true);
  assert.match(projectPage(after).blocks[0].markdown, /New First passage/);
  assert.match(projectPage(after).blocks[0].markdown, /\*\*result\*\*/);
  assert.match(projectPage(after).blocks[0].markdown, /Still Last passage/);
  assert.equal(projectComments(after, comments)[0].selectionContext.text, "Last passage.");
  assert.equal(projectComments(after, comments)[0].selectionContext.status, "attached");
});

test("native cursors map a scoped node past an inserted paragraph without selecting duplicate text", () => {
  const { doc, id, nodes, heads } = fixture("apple\n\napple");
  // A new first paragraph, as the editor writes one: its own marker and
  // text before the old first paragraph's marker.
  const current = A.change(A.clone(doc), (draft) => {
    A.splitBlock(draft, textPath(id), 0, paragraph());
    A.splice(draft, textPath(id), 1, 0, "apple");
  });
  const { after, plan } = edit(current, heads, [
    op(nodes[1], { match_text: "apple", replacement: "pear" }),
  ]);
  assert.equal(plan.operations[0].node_id, nodes[1]);
  assert.equal(projectPage(after).blocks[0].markdown, "apple\n\napple\n\npear");
});

test("node matching retains uniqueness inside its node while duplicates in other nodes succeed", () => {
  const { doc, id, nodes, heads } = fixture("target\n\nOther.");
  const otherDup = A.change(A.clone(doc), (draft) =>
    A.splice(draft, textPath(id), draft.blocks[id].richText.length, 0, " target"),
  );
  const { after } = edit(otherDup, heads, [op(nodes[0])]);
  assert.equal(projectPage(after).blocks[0].markdown, "result\n\nOther. target");
  const sameNodeDup = A.change(A.clone(doc), (draft) =>
    A.splice(draft, textPath(id), draft.blocks[id].richText.indexOf("target") + 6, 0, " target"),
  );
  rejects(sameNodeDup, heads, [op(nodes[0])], "target_no_longer_unique");
});

test("Unicode targets and shifts use UTF-16 coordinates without splitting emoji", () => {
  const { doc, id, nodes, heads } = fixture("🌞 Before 🌊 target 🪴 after.");
  const current = A.change(A.clone(doc), (draft) =>
    A.splice(draft, textPath(id), draft.blocks[id].richText.indexOf("Before"), 0, "🌱 "),
  );
  const { after } = edit(current, heads, [
    op(nodes[0], { match_text: "🌊 target 🪴", replacement: "🌳 garden" }),
  ]);
  assert.equal(projectPage(after).blocks[0].markdown, "🌞 🌱 Before 🌳 garden after.");
});

test("text changes, interior identical replacement and restored text identity all conflict", () => {
  const { doc, id, nodes, heads } = fixture("Keep target here.");
  const start = doc.blocks[id].richText.indexOf("target");
  for (const [at, count, value] of [
    [start + 2, 1, "R"],
    [start + 2, 1, "r"],
    [start, 6, "target"],
    [start + 3, 0, "new"],
  ]) {
    const current = A.change(A.clone(doc), (draft) =>
      A.splice(draft, textPath(id), at, count, value),
    );
    rejects(current, heads, [op(nodes[0])], "target_text_changed");
  }
  let current = A.change(A.clone(doc), (draft) => A.splice(draft, textPath(id), start, 6, "other"));
  current = A.change(current, (draft) => A.splice(draft, textPath(id), start, 5, "target"));
  rejects(current, heads, [op(nodes[0])], "target_text_changed");
});

test("remaining target mark/link changes conflict; unrelated and toggled-back formatting do not", () => {
  const { doc, id, nodes, heads } = fixture("Before target after.");
  const start = doc.blocks[id].richText.indexOf("target"),
    path = textPath(id);
  const marked = A.change(A.clone(doc), (draft) =>
    A.mark(draft, path, { start, end: start + 6 }, "strong", true),
  );
  rejects(marked, heads, [op(nodes[0])], "target_formatting_changed");
  const restored = A.change(marked, (draft) =>
    A.unmark(draft, path, { start, end: start + 6 }, "strong"),
  );
  assert.equal(
    projectPage(edit(restored, heads, [op(nodes[0])]).after).blocks[0].markdown,
    "Before result after.",
  );
  const other = A.change(A.clone(doc), (draft) =>
    A.mark(draft, path, { start: 1, end: 7 }, "em", true),
  );
  assert.match(projectPage(edit(other, heads, [op(nodes[0])]).after).blocks[0].markdown, /result/);
});

test("paragraph type conversion, embeds and deleted boundaries conflict with target structure", () => {
  const { doc, id, nodes, heads } = fixture("Keep target here.\n\nOther.");
  const converted = A.change(A.clone(doc), (draft) =>
    A.updateBlock(draft, textPath(id), 0, {
      ...paragraph(),
      type: new A.ImmutableString("heading"),
      attrs: { level: 2 },
    }),
  );
  rejects(converted, heads, [op(nodes[0])], "target_structure_changed");
  const split = A.change(A.clone(doc), (draft) =>
    A.splitBlock(draft, textPath(id), draft.blocks[id].richText.indexOf("here"), paragraph()),
  );
  rejects(split, heads, [op(nodes[0])], "target_structure_changed");
});

test("deleted or replaced historical blocks and text objects conflict instead of resolving latest paths", () => {
  const { doc, id, nodes, heads } = fixture();
  for (const mutation of [
    (draft) => delete draft.blocks[id],
    (draft) => {
      draft.blocks[id] = JSON.parse(JSON.stringify(draft.blocks[id]));
    },
    (draft) => {
      draft.blocks[id].richText = String(draft.blocks[id].richText);
    },
  ]) {
    const current = A.change(A.clone(doc), mutation);
    rejects(current, heads, [op(nodes[1])], "text_object_changed");
  }
});

test("disjoint batches work sequentially and overlapping or retargeting batches fail atomically", () => {
  const { doc, nodes, heads } = fixture("Keep first and second.");
  const { after } = edit(doc, heads, [
    op(nodes[0], { match_text: "first", replacement: "longer first result" }),
    op(nodes[0], { match_text: "second", replacement: "last" }),
  ]);
  assert.equal(projectPage(after).blocks[0].markdown, "Keep longer first result and last.");
  rejects(
    doc,
    heads,
    [
      op(nodes[0], { match_text: "first and", replacement: "X" }),
      op(nodes[0], { match_text: "and second", replacement: "Y" }),
    ],
    "overlapping_batch_targets",
  );
  const f = fixture("first apple; second apple");
  rejects(
    f.doc,
    f.heads,
    [
      op(f.nodes[0], { match_text: "first apple; second", replacement: "second apple; first" }),
      op(f.nodes[0], { match_text: "apple", replacement: "pear", context_before: "second" }),
    ],
    "batch_changes_target_resolution",
  );
  // Creating a duplicate match in the same node (and across nodes in the same
  // block) is caught by the in-memory dry run without cloning the document.
  const multi = fixture("Alpha one\n\nBeta two\n\nGamma three");
  const planned = guardPassageEdits(multi.doc, multi.heads, [
    op(multi.nodes[0], { match_text: "Alpha", replacement: "Longer Alpha" }),
    fmt(multi.nodes[1], { match_text: "Beta" }),
    op(multi.nodes[2], { match_text: "Gamma", replacement: "Delta" }),
  ]);
  assert.equal(planned.operations.length, 3);
  rejects(
    multi.doc,
    multi.heads,
    [
      op(multi.nodes[0], { match_text: "Alpha", replacement: "one" }),
      op(multi.nodes[0], { match_text: "one", replacement: "two" }),
    ],
    "batch_changes_target_resolution",
  );
});

test("unknown revisions require resync and malformed selectors cannot invoke a broad fallback", () => {
  const { doc, id, nodes, heads } = fixture();
  assert.throws(
    () => guardPassageEdits(doc, ["0".repeat(64)], [op(nodes[1])]),
    (error) => error.status === 409 && error.code === "resync_required",
  );
  for (const bad of [
    [],
    [...heads, ...heads],
    ["bad"],
    Array.from({ length: 129 }, (_, i) => i.toString(16).padStart(64, "0")),
  ])
    assert.throws(
      () => guardPassageEdits(doc, bad, [op(nodes[1])]),
      (error) => error.status === 400 && error.code === "invalid_edit_selector",
    );
  for (const operations of [
    [],
    [{ op: "set_title", title: "No" }],
    [op(nodes[1], { node_index: 0 })],
    [{ ...op(nodes[1]), block_id: id }],
    [op(null)],
    [op("not an id")],
    [op(nodes[1], { match_text: "\ud800" })],
    [op(nodes[1], { replacement: undefined })],
  ])
    assert.throws(
      () => guardPassageEdits(doc, heads, operations),
      (error) => error.status === 400 && error.code === "invalid_edit_selector",
    );
});

const fmt = (node_id, extra = {}) => ({
  op: "format_match",
  node_id,
  match_text: "target",
  add: { highlight: "green" },
  ...extra,
});
const spansOf = (doc, id) =>
  A.spans(doc.blocks[id], ["richText"])
    .filter((span) => span.type === "text")
    .map((span) => [span.value, span.marks ?? {}]);

test("relative color in target scope follows shifted text and rejects a concurrent recolor", () => {
  const { doc, id, nodes, heads } = fixture(
    'Before <span data-text-color="green">target</span> after',
  );
  const soften = fmt(nodes[0], { add: { variant: "light" } });
  const { after } = edit(doc, heads, [
    op(nodes[0], { match_text: "Before", replacement: "Well before" }),
    soften,
  ]);
  assert.deepEqual(spansOf(after, id), [
    ["Well before ", {}],
    ["target", { color: "light-green" }],
    [" after", {}],
  ]);
  const { after: changed } = edit(doc, heads, [fmt(nodes[0], { add: { color: "blue" } })]);
  rejects(changed, heads, [soften], "target_formatting_changed");
});

test("format_match accepts an older read when its target is unchanged", () => {
  const { doc, id, nodes, heads } = fixture();
  // Someone types elsewhere in the same block after the agent read.
  const moved = A.change(doc, (d) => A.splice(d, ["blocks", id, "richText"], 0, 0, "Edited: "));
  const { after, plan } = edit(moved, heads, [
    fmt(nodes[1]),
    op(nodes[2], { match_text: "Last", replacement: "Final" }),
  ]);
  assert.equal(plan.rebased, true);
  const spans = spansOf(after, id);
  assert.ok(
    spans.some(([text, marks]) => text === "target" && marks.highlight === "green" && marks.strong),
  );
  assert.match(spans.map(([text]) => text).join(""), /^Edited: First passage\..*Final passage\.$/s);
});

test("format_match conflicts when its target text or formatting changed since the read", () => {
  const { doc, id, nodes, heads } = fixture();
  const path = ["blocks", id, "richText"];
  const start = doc.blocks[id].richText.indexOf("target");
  const retyped = A.change(doc, (d) => A.splice(d, path, start, 6, "target"));
  rejects(retyped, heads, [fmt(nodes[1])], "target_text_changed");
  const restyled = A.change(A.clone(doc), (d) =>
    A.mark(d, path, { start, end: start + 6, expand: "both" }, "em", true),
  );
  rejects(restyled, heads, [fmt(nodes[1])], "target_formatting_changed");
});

test("invalid format_match input and code text are the caller's error, not a conflict", () => {
  const { doc, nodes, heads } = fixture();
  for (const bad of [
    { add: { underline: true } },
    { add: { highlight: "teal" } },
    { add: undefined },
  ])
    assert.throws(
      () => guardPassageEdits(doc, heads, [fmt(nodes[1], bad)]),
      (error) => error.status === 400 && error.code === "invalid_edit_selector",
    );
  const code = fixture("```python\ntarget = 1\n```");
  assert.throws(
    () => guardPassageEdits(code.doc, code.heads, [fmt(code.nodes[0])]),
    (error) => error.status === 400 && /code block/.test(error.message),
  );
});

test("a node before unmarked text takes a target-scoped edit at the revision read", () => {
  // A code block with an image after it, as a merge leaves it: the image
  // opens a paragraph of unmarked text, which the write marks.
  const { doc } = pageWithSpans(SHAPES["image-after-code"]);
  const [code] = projectReadContent(doc, { include_content: false }).outline;
  assert.equal(code.type, "code-block");
  const heads = A.getHeads(doc);
  const { after, plan } = edit(doc, heads, [
    { op: "replace_match", node_id: code.node_id, match_text: "x", replacement: "z" },
  ]);
  assert.equal(plan.rebased, false);
  assert.deepEqual(plan.operations[0].node_id, code.node_id);
  assert.match(projectReadContent(after, { node_ids: [code.node_id] }).nodes[0].markdown, /\nz\n/);
  // The live document changed only through the real change.
  assert.deepEqual(A.getHeads(doc), heads);
});

test("a batch with no scope rebases past a stale revision only on unchanged passages", () => {
  const { doc, id, nodes, heads } = fixture();
  // A peer edits another paragraph: the passage is the one the caller read.
  const elsewhere = A.change(A.clone(doc), (draft) =>
    A.splice(draft, textPath(id), draft.blocks[id].richText.indexOf("First"), 5, "Opening"),
  );
  const plan = rebasePassageEdits(elsewhere, heads, [op(nodes[1])]);
  assert.equal(plan.rebased, true);
  assert.deepEqual(plan.operations, [op(nodes[1])]);
  // A peer edits the passage: the caller hears which node to read again.
  const changed = A.change(A.clone(doc), (draft) =>
    A.splice(draft, textPath(id), draft.blocks[id].richText.indexOf("target"), 6, "goal"),
  );
  assert.throws(
    () => rebasePassageEdits(changed, heads, [op(nodes[1])]),
    (error) =>
      error.status === 409 &&
      error.code === "edit_conflict" &&
      error.details.conflicts[0].reason === "target_text_changed",
  );
  // A dataframe is set by its node id alone, which names no passage.
  const framed = A.change(
    A.from(createPageData({ pageId: "33333333-3333-4333-8333-333333333333" })),
    (draft) => {
      initializePage(draft, "Intro");
      applyPageOperation(draft, {
        operation: "edit_page",
        arguments: {
          operations: [
            { op: "insert_node", type: "dataframe", attrs: { asset_id: "b".repeat(64) } },
          ],
        },
      });
    },
  );
  const dataframe = projectReadContent(framed, { include_content: false }).outline.find(
    (node) => node.type === "dataframe",
  );
  assert.ok(dataframe);
  const set = { op: "set_node", node_id: dataframe.node_id, attrs: { title: "Renamed" } };
  const reframed = A.change(A.clone(framed), (draft) => {
    draft.title = "Peer title";
  });
  // Page scope takes it at the revision read.
  A.change(A.clone(reframed), (draft) =>
    applyPageOperation(draft, { operation: "edit_page", arguments: { operations: [set] } }),
  );
  // Nothing the guard can't decide becomes a refusal of its own: null leaves
  // the caller its exact-revision answer.
  for (const [current, base, operations] of [
    [elsewhere, heads, [{ op: "set_title", title: "No" }]],
    [elsewhere, heads, [op(nodes[1]), { op: "insert_markdown", markdown: "More." }]],
    [elsewhere, heads, [fmt(nodes[1], { all: true })]],
    [elsewhere, heads, [op(nodes[1], { match_text: "absent" })]],
    [elsewhere, heads, [op(nodes[1]), fmt(nodes[1], { match_text: "result" })]],
    [elsewhere, heads, [op(nodes[1]), fmt(nodes[1])]],
    // The first operation moves the text the second one's context names.
    [
      elsewhere,
      heads,
      [
        op(nodes[1], { match_text: "Keep target", replacement: "Hold target" }),
        op(nodes[1], {
          match_text: "unchanged",
          replacement: "as is",
          context_before: "Keep target ",
        }),
      ],
    ],
    [elsewhere, ["0".repeat(64)], [op(nodes[1])]],
    [elsewhere, ["bad"], [op(nodes[1])]],
    [reframed, A.getHeads(framed), [set]],
  ])
    assert.equal(rebasePassageEdits(current, base, operations), null, JSON.stringify(operations));
});
