// Two peers apply generated targeted agent edits to clones of one stored
// tree, then merge. Targets come from each peer's own read of its document.
// Replay a failure with --test-name-pattern plus PAGES_FUZZ_SEED and
// PAGES_FUZZ_PATH.
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { Leaf, Mark } from "wordgard/doc";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.ts";
import { projectReadContent } from "./read-content.ts";
import { blockMarkdown, parseAgentMarkdown, textPath } from "./richtext.ts";
import { updateSpansConfig } from "./marks.ts";
import { stampSpans } from "./schema-features.ts";
import { textSegments } from "./replace-match.ts";
import { blockAddresses, nodeIndexAt } from "./node-addresses.ts";
import { nodeAddresses } from "./addresses.ts";
import { projectComments } from "./comments.ts";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { decode, encode, Paragraph, schema } from "../viewer/wordgard-model.ts";
import { PAGE_ID, pageTreeArbitrary, toWordgardTree } from "../test/random-page-tree.mjs";
import { fuzzDepth, fuzzParameters as parameters } from "../test/fuzz-parameters.mjs";
import { plainSpans } from "../test/plain-spans.mjs";
import { freeing } from "../test/free-docs.mjs";

// The protected paragraph shares no word with generated trees, and no edit
// targets it, so its comment must stay attached through any merge.
const PROTECTED = "Protected passage";
const ACTORS = ["0a".repeat(16), "0b".repeat(16)];

const BASE_DOC = A.change(
  A.from(createPageData({ pageId: PAGE_ID, title: "Concurrent" })),
  (draft) => initializePage(draft),
);
const BASE_BLOCK_ID = orderedBlockIds(BASE_DOC)[0];

function pageWith(tree) {
  const id = BASE_BLOCK_ID;
  const spans = encode(tree);
  const doc = A.change(A.clone(BASE_DOC), (draft) => {
    draft.blocks[id].richText = "";
    A.updateSpans(draft, textPath(id), spans, updateSpansConfig);
    stampSpans(draft, spans);
  });
  return { doc, id };
}
const withProtected = (description) =>
  schema.doc([
    ...toWordgardTree(description).content,
    Paragraph.create([Leaf.text(PROTECTED, Mark.none)]),
  ]);

/** The one-based occurrence replace_match counts for `text` at `offset` within
 * `nodeSegments`: matches in node order across text segments, overlapping ones included. */
function occurrence(nodeSegments, text, offset) {
  let count = 0;
  for (const segment of nodeSegments)
    for (let i = segment.text.indexOf(text); i >= 0; i = segment.text.indexOf(text, i + 1)) {
      if (segment.offset + i > offset) return count;
      count++;
    }
  return count;
}
/** Every word of visible text outside the protected paragraph, with its
 * enclosing node_id and occurrence within that node. */
function words(doc, id) {
  const segments = textSegments(doc.blocks[id]);
  const addresses = blockAddresses(A.spans(doc, textPath(id)));
  const ids = nodeAddresses(doc, id);
  const byNode = new Map();
  const tagged = [];
  for (const segment of segments) {
    if (segment.text.includes(PROTECTED)) continue;
    const index = nodeIndexAt(addresses, segment.offset);
    const nodeId = index >= 0 ? (ids[index] ?? null) : null;
    if (!nodeId) continue;
    if (!byNode.has(nodeId)) byNode.set(nodeId, []);
    byNode.get(nodeId).push(segment);
    tagged.push({ segment, nodeId });
  }
  const out = [];
  for (const { segment, nodeId } of tagged) {
    const nodeSegments = byNode.get(nodeId);
    let at = 0;
    for (const word of segment.text.split(" ")) {
      if (word)
        out.push({
          word,
          nodeId,
          code: segment.code,
          segment,
          occurrence: occurrence(nodeSegments, word, segment.offset + at),
        });
      at += word.length + 1;
    }
  }
  return out;
}

const REPLACEMENTS = ["X", "", "two words", "über 😀"];
const FORMATS = [
  { add: { strong: true } },
  { remove: ["strong"] },
  { add: { em: true } },
  { add: { highlight: "green" } },
  { remove: ["highlight", "link"] },
];
const NODES = [
  { type: "heading", attrs: { level: 2 } },
  { type: "paragraph" },
  { type: "heading", attrs: { level: 5 } },
];
const intent = fc.record({
  kind: fc.constantFrom("replace_match", "format_match", "set_node", "delete_node"),
  pick: fc.nat(),
  variant: fc.nat(),
});
const intents = fc.array(intent, { minLength: 1, maxLength: 3 });

/** The operation an intent names in `doc`, or null when it has no target. */
function resolve(doc, id, { kind, pick, variant }) {
  if (kind === "delete_node") {
    const outline = projectReadContent(doc, { include_content: false }).outline;
    // The last node is the protected paragraph.
    const ids = outline.slice(0, -1).flatMap((entry) => (entry.node_id ? [entry.node_id] : []));
    if (!ids.length) return null;
    return { operation: "edit_page", op: { op: kind, node_id: ids[pick % ids.length] } };
  }
  const targets = words(doc, id).filter((word) => kind === "replace_match" || !word.code);
  if (!targets.length) return null;
  const { word, nodeId, occurrence } = targets[pick % targets.length];
  const op = { op: kind, node_id: nodeId, match_text: word, occurrence };
  if (kind === "replace_match") op.replacement = REPLACEMENTS[variant % REPLACEMENTS.length];
  if (kind === "format_match") Object.assign(op, FORMATS[variant % FORMATS.length]);
  if (kind === "set_node") Object.assign(op, NODES[variant % NODES.length]);
  return { operation: "edit_page", op };
}

// Refusals an agent can get for a valid target: a retype the node holding
// the match doesn't allow, and a delete that would join its neighbours.
const refused = (error) =>
  error.code === "nodes_would_join" || /applies to .+; match_text is in /.test(error.message);
/** Apply each resolvable intent in its own change. Returns the peer's document
 * and the operations it applied. */
function edit(doc, id, list) {
  const applied = [];
  for (const entry of list) {
    const next = resolve(doc, id, entry);
    if (!next) continue;
    // A delete_node intent names its node; the others match within their node.
    const op = next.op;
    try {
      doc = A.change(doc, (draft) =>
        applyPageOperation(draft, { operation: next.operation, arguments: { operations: [op] } }),
      );
      applied.push(op);
    } catch (error) {
      if (!refused(error)) throw error;
    }
  }
  return { doc, applied };
}

const detached = (doc, comments, thread) =>
  projectComments(doc, comments).find((entry) => entry.id === thread).selectionContext.status ===
  "detached";
const deletes = (applied) =>
  applied.some((op) => op.op === "delete_node" || op.op === "replace_match");

test("concurrent targeted edits converge, read, and keep comment anchors", () => {
  fc.assert(
    fc.property(
      pageTreeArbitrary({ maxDepth: fuzzDepth }),
      intents,
      intents,
      fc.nat(),
      (description, first, second, anchorPick) =>
        freeing((keep) => {
          const { doc, id } = pageWith(withProtected(description));
          keep(doc);
          let { comments, result } = comment(doc, newCommentsDoc(), {
            action: "add",
            block_id: id,
            selected_text: PROTECTED,
            body: "Protected",
          });
          const threads = { protected: result.thread_id };
          const anchors = words(doc, id).filter((word) => !word.code);
          if (anchors.length) {
            const { word, occurrence } = anchors[anchorPick % anchors.length];
            ({ comments, result } = comment(doc, comments, {
              action: "add",
              block_id: id,
              selected_text: word,
              occurrence,
              body: "Generated",
            }));
            threads.generated = result.thread_id;
          }
          keep(comments);
          const a = edit(A.clone(doc, { actor: ACTORS[0] }), id, first);
          const b = edit(A.clone(doc, { actor: ACTORS[1] }), id, second);
          keep(a.doc);
          keep(b.doc);
          const ab = keep(A.merge(A.clone(a.doc), b.doc));
          const ba = keep(A.merge(A.clone(b.doc), a.doc));
          assert.deepEqual(A.getHeads(ab).toSorted(), A.getHeads(ba).toSorted());
          const abSpans = A.spans(ab, textPath(id));
          const spans = plainSpans(abSpans);
          assert.deepEqual(plainSpans(A.spans(ba, textPath(id))), spans);
          const label = () => JSON.stringify({ a: a.applied, b: b.applied, spans });
          if (decode(abSpans).lossy !== false) assert.fail(label());
          assert.equal(typeof blockMarkdown(ab.blocks[id], PAGE_ID), "string");
          const outline = projectReadContent(ab, { include_content: false }).outline;
          const ids = outline.flatMap((entry) => (entry.node_id ? [entry.node_id] : []));
          if (new Set(ids).size !== ids.length) assert.fail(label());
          const abComments = projectComments(ab, comments);
          const kept = abComments.find((entry) => entry.id === threads.protected).selectionContext;
          if (kept.status !== "attached" || kept.text !== PROTECTED) assert.fail(label());
          if (threads.generated) {
            // A merge detaches an anchor only when one peer's own edit did, and
            // a peer detaches one only by deleting text.
            const aDetached = detached(a.doc, comments, threads.generated);
            const bDetached = detached(b.doc, comments, threads.generated);
            if (aDetached && !deletes(a.applied)) assert.fail(label());
            if (bDetached && !deletes(b.applied)) assert.fail(label());
            const abDetached =
              abComments.find((entry) => entry.id === threads.generated).selectionContext.status ===
              "detached";
            if (abDetached && !aDetached && !bDetached) assert.fail(label());
          }
        }),
    ),
    parameters,
  );
});

test("an edit in another paragraph preserves a peer's unmark and the comment anchor", () => {
  freeing((keep) => {
    const { doc, id } = pageWith(parseAgentMarkdown("**ab*cd***\n\nProtected passage"));
    keep(doc);
    const { comments } = comment(doc, newCommentsDoc(), {
      action: "add",
      block_id: id,
      selected_text: "ab",
      body: "Keep this anchor",
    });
    keep(comments);
    const [firstNode, protectedNode] = nodeAddresses(doc, id);
    const edited = keep(
      A.change(A.clone(doc, { actor: ACTORS[0] }), (draft) =>
        applyPageOperation(draft, {
          operation: "edit_page",
          arguments: {
            operations: [
              {
                op: "replace_match",
                node_id: protectedNode,
                match_text: "passage",
                replacement: "paragraph",
              },
            ],
          },
        }),
      ),
    );
    const peer = keep(
      A.change(A.clone(doc, { actor: ACTORS[1] }), (draft) =>
        applyPageOperation(draft, {
          operation: "edit_page",
          arguments: {
            operations: [
              {
                op: "format_match",
                node_id: firstNode,
                match_text: "ab",
                remove: ["strong"],
              },
            ],
          },
        }),
      ),
    );
    for (const merged of [
      keep(A.merge(A.clone(edited), peer)),
      keep(A.merge(A.clone(peer), edited)),
    ]) {
      assert.equal(
        blockMarkdown(merged.blocks[id]),
        blockMarkdown(peer.blocks[id]).replace("passage", "paragraph"),
      );
      assert.deepEqual(projectComments(merged, comments), projectComments(peer, comments));
      assert.deepEqual(projectComments(merged, comments), projectComments(doc, comments));
      assert.equal(
        A.getObjectId(merged.blocks[id], "richText"),
        A.getObjectId(doc.blocks[id], "richText"),
      );
      assert.equal(A.getCursor(merged, textPath(id), 0), A.getCursor(doc, textPath(id), 0));
    }
  });
});
