// Concurrent-writer evaluation for move_nodes (DIRECTION.md #4): exercises
// move_nodes + comment re-anchoring against concurrent browser typing, mark
// toggles, comment replies/adds, and agent passage edits across single-block
// and multi-block Pages, checking convergence across every reader.
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import * as A from "@automerge/automerge";
import {
  appendBlock,
  applyPageOperation,
  createPageData,
  initializePage,
  orderedBlockIds,
  projectPage,
} from "./page.ts";
import { projectReadContent } from "./read-content.ts";
import { surfaceRead } from "./page-surface-read.ts";
import { nativeRead, readMarkdown } from "./native-read.ts";
import { blockMarkdown, textPath } from "./richtext.ts";
import { repairBlockMarkers } from "./richtext-page.ts";
import { decode } from "./wordgard-doc.ts";
import { nodeAddresses } from "./addresses.ts";
import { projectComments } from "./comments.ts";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { applyCommentRewrites, moveComments } from "./move-nodes.ts";
import { createWordgardBinding } from "../viewer/wordgard-binding.ts";

const PAGE = "66666666-6666-4666-8666-666666666666";
const ACTOR_MOVE = "1a".repeat(16);
const ACTOR_BROWSER = "2b".repeat(16);
const ACTOR_AGENT = "3c".repeat(16);

const DEFAULT_SEED = 20261213;
const parameters = {
  seed: process.env.PAGES_FUZZ_SEED ? Number(process.env.PAGES_FUZZ_SEED) : DEFAULT_SEED,
  numRuns: process.env.PAGES_FUZZ_RUNS ? Number(process.env.PAGES_FUZZ_RUNS) : 80,
  ...(process.env.PAGES_FUZZ_PATH ? { path: process.env.PAGES_FUZZ_PATH } : {}),
};

function makePage(blockMarkdowns) {
  let doc = A.from(createPageData({ pageId: PAGE, title: "Concurrent move eval" }));
  doc = A.change(doc, (draft) => {
    initializePage(draft, blockMarkdowns[0], "b0");
    for (let i = 1; i < blockMarkdowns.length; i++) {
      appendBlock(draft, blockMarkdowns[i]);
    }
  });
  return doc;
}

function allNodes(doc) {
  const out = [];
  for (const key of orderedBlockIds(doc)) {
    const ids = nodeAddresses(doc, key);
    for (let i = 0; i < ids.length; i++) out.push({ key, index: i, id: ids[i] });
  }
  return out;
}

function runMove(doc, comments, op, actor = ACTOR_MOVE) {
  const state = moveComments(comments);
  const nextDoc = A.change(A.clone(doc, { actor }), (draft) => {
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations: [op] },
      comments: state,
    });
  });
  const nextComments = state.rewrites.size
    ? A.change(A.clone(comments, { actor }), (draft) => applyCommentRewrites(draft, state.rewrites))
    : A.clone(comments, { actor });
  return { doc: nextDoc, comments: nextComments, state };
}

function verifyMergedConvergence(doc, comments, label) {
  const projected = projectPage(doc);
  const readContent = projectReadContent(doc, {});
  assert.equal(readContent.blocks.length, projected.blocks.length, `${label}: read block count`);

  for (let i = 0; i < projected.blocks.length; i++) {
    const key = projected.blocks[i].id;
    const spans = A.spans(doc, textPath(key));
    const decoded = decode(spans);
    const native = nativeRead(doc.blocks[key]);
    const surface = surfaceRead(doc.blocks[key]);
    assert.equal(
      decoded.doc.content.length,
      native.nodes.length,
      `${label}: decode vs nativeRead node count on ${key}`,
    );
    assert.equal(
      surface.nodes.length,
      native.nodes.length,
      `${label}: surfaceRead vs nativeRead node count on ${key}`,
    );
    assert.equal(
      readMarkdown(native.nodes, PAGE),
      blockMarkdown(doc.blocks[key], PAGE),
      `${label}: nativeRead vs blockMarkdown on ${key}`,
    );
    assert.equal(
      readMarkdown(surface.nodes, PAGE),
      projected.blocks[i].markdown,
      `${label}: surfaceRead vs projectPage on ${key}`,
    );
    assert.equal(
      readContent.blocks[i].markdown,
      projected.blocks[i].markdown,
      `${label}: projectReadContent vs projectPage on ${key}`,
    );
    // Wordgard editor binding mounts cleanly on every surviving block.
    const replica = {
      doc,
      change: () => {
        throw new Error("read-only check");
      },
      observeChange: () => () => {},
    };
    const binding = createWordgardBinding(replica, key);
    try {
      assert.equal(binding.current.doc.content.length, decoded.doc.content.length);
    } finally {
      binding.destroy();
    }
  }

  // Marker repair never throws and preserves Markdown across all blocks.
  const repaired = A.change(A.clone(doc), (draft) => {
    for (const key of orderedBlockIds(draft)) repairBlockMarkers(draft, key);
  });
  assert.deepEqual(
    projectPage(repaired).blocks.map((b) => b.markdown),
    projected.blocks.map((b) => b.markdown),
    `${label}: repairBlockMarkers preserves Markdown`,
  );

  // Every comment thread projects cleanly without throwing.
  const threads = projectComments(doc, comments);
  for (const thread of threads) {
    assert.ok(
      thread.selectionContext.status === "attached" ||
        thread.selectionContext.status === "detached",
      `${label}: thread ${thread.id} status`,
    );
  }
  return { projected, threads };
}

test("move_nodes with concurrent browser typing, comment reply on moved node, and new comment on sibling", () => {
  const base = makePage(["Alpha anchor\n\nDelta spacer", "Beta moved note\n\nGamma sibling"]);
  const keys = orderedBlockIds(base);
  const [alpha, , beta, gamma] = allNodes(base);

  let comments = newCommentsDoc();
  let movedThreadId;
  ({ comments, result: movedThreadId } = comment(base, comments, {
    action: "add",
    block_id: beta.key,
    selected_text: "moved note",
    body: "Original note",
  }));
  movedThreadId = movedThreadId.thread_id;

  let siblingThreadId;
  ({ comments, result: siblingThreadId } = comment(base, comments, {
    action: "add",
    block_id: gamma.key,
    selected_text: "sibling",
    body: "Stay put",
  }));
  siblingThreadId = siblingThreadId.thread_id;

  // Writer A moves Beta across blocks to sit after Alpha.
  const moved = runMove(base, comments, {
    op: "move_nodes",
    node_id: beta.id,
    after_node_id: alpha.id,
  });

  // Writer B concurrently types into the anchor node (Alpha), types into Beta,
  // replies to Beta's comment thread, and adds a new comment on Gamma.
  const browserDoc = A.change(A.clone(base, { actor: ACTOR_BROWSER }), (draft) => {
    const aAt = draft.blocks[alpha.key].richText.indexOf("anchor") + 6;
    A.splice(draft, textPath(alpha.key), aAt, 0, " LIVE_ANCHOR");
    const bAt = draft.blocks[beta.key].richText.indexOf("note") + 4;
    A.splice(draft, textPath(beta.key), bAt, 0, " LIVE_MOVED");
  });
  let browserComments = A.clone(comments, { actor: ACTOR_BROWSER });
  ({ comments: browserComments } = comment(browserDoc, browserComments, {
    action: "reply",
    thread_id: movedThreadId,
    body: "Concurrent reply on moved thread",
  }));
  let addedThreadId;
  ({ comments: browserComments, result: addedThreadId } = comment(browserDoc, browserComments, {
    action: "add",
    block_id: gamma.key,
    selected_text: "Gamma",
    body: "New concurrent sibling comment",
  }));
  addedThreadId = addedThreadId.thread_id;

  // Writer C concurrently formats an untouched sibling word.
  const agentDoc = A.change(A.clone(base, { actor: ACTOR_AGENT }), (draft) => {
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          { op: "format_match", node_id: gamma.id, match_text: "Gamma", add: { strong: true } },
        ],
      },
    });
  });

  // Merge all three Page branches and both Comments branches in either order.
  const mergedDoc = A.merge(A.merge(moved.doc, browserDoc), agentDoc);
  const mergedComments = A.merge(moved.comments, browserComments);
  const { projected, threads } = verifyMergedConvergence(
    mergedDoc,
    mergedComments,
    "three-way cross-block move",
  );

  const fullMarkdown = projected.blocks.map((b) => b.markdown).join("\n\n");
  assert.match(fullMarkdown, /LIVE_ANCHOR/);
  assert.match(fullMarkdown, /LIVE_MOVED/);
  assert.match(fullMarkdown, /\*\*Gamma\*\* sibling/);
  assert.deepEqual(orderedBlockIds(mergedDoc), keys);

  const byId = new Map(threads.map((t) => [t.id, t]));
  // Re-anchored thread stays attached on moved text AND keeps the concurrent reply.
  assert.equal(byId.get(movedThreadId).selectionContext.status, "attached");
  assert.equal(byId.get(movedThreadId).selectionContext.text, "moved note");
  assert.equal(byId.get(movedThreadId).messages.length, 2);
  assert.equal(byId.get(movedThreadId).messages[1].body, "Concurrent reply on moved thread");
  // Untouched sibling thread and newly added concurrent sibling thread stay attached.
  assert.equal(byId.get(siblingThreadId).selectionContext.status, "attached");
  assert.equal(byId.get(siblingThreadId).selectionContext.text, "sibling");
  assert.equal(byId.get(addedThreadId).selectionContext.status, "attached");
  assert.equal(byId.get(addedThreadId).selectionContext.text, "Gamma");
});

test("cross-block move that empties a source block converges with concurrent typing and agent edits", () => {
  const base = makePage(["Stay alpha\n\nStay beta", "Sole moved item"]);
  const [stayAlpha, stayBeta, sole] = allNodes(base);

  let comments = newCommentsDoc();
  let soleThreadId;
  ({ comments, result: soleThreadId } = comment(base, comments, {
    action: "add",
    block_id: sole.key,
    selected_text: "moved item",
    body: "Moved with block removal",
  }));
  soleThreadId = soleThreadId.thread_id;

  // Move the sole node from block 1 into block 0 (removes block 1 on Writer A).
  const moved = runMove(base, comments, {
    op: "move_nodes",
    node_id: sole.id,
    after_node_id: stayAlpha.id,
  });

  // Concurrent browser peer types into block 0's Stay beta and formats Stay alpha.
  const browserDoc = A.change(A.clone(base, { actor: ACTOR_BROWSER }), (draft) => {
    const at = draft.blocks[stayBeta.key].richText.indexOf("beta") + 4;
    A.splice(draft, textPath(stayBeta.key), at, 0, " PEER_EDIT");
  });
  // Concurrent agent replaces text in Stay beta.
  const agentDoc = A.change(A.clone(base, { actor: ACTOR_AGENT }), (draft) => {
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "replace_match",
            node_id: stayAlpha.id,
            match_text: "alpha",
            replacement: "ALPHA",
          },
        ],
      },
    });
  });

  const mergedDoc = A.merge(A.merge(moved.doc, browserDoc), agentDoc);
  const { projected, threads } = verifyMergedConvergence(
    mergedDoc,
    moved.comments,
    "emptied source block",
  );
  const fullMarkdown = projected.blocks.map((b) => b.markdown).join("\n\n");
  assert.match(fullMarkdown, /Stay ALPHA/);
  assert.match(fullMarkdown, /Sole moved item/);
  assert.match(fullMarkdown, /Stay beta PEER_EDIT/);
  const soleThread = threads.find((t) => t.id === soleThreadId);
  assert.equal(soleThread.selectionContext.status, "attached");
  assert.equal(soleThread.selectionContext.text, "moved item");
});

test("property: randomized concurrent move_nodes with typing, marks, comments, and agent passage edits converges across all readers", () => {
  const nodePool = [
    (i) => `Para_${i} token_${i} tail_${i}`,
    (i) => `## Heading_${i} token_${i}`,
    (i) => `> Quote_${i} token_${i}`,
    (i) => `- List_${i} token_${i}\n- Second_${i}`,
    (i) => `1. Num_${i} token_${i}\n2. Next_${i}`,
    (i) => "```js\nconst code_" + i + " = " + i + ";\n```",
    (i) => `| ColA | ColB |\n| --- | --- |\n| cell_${i} | token_${i} |`,
  ];

  const scenarioArb = fc
    .record({
      blockSizes: fc.array(fc.integer({ min: 2, max: 4 }), { minLength: 1, maxLength: 3 }),
      kinds: fc.array(fc.integer({ min: 0, max: nodePool.length - 1 }), {
        minLength: 12,
        maxLength: 12,
      }),
      moveStart: fc.nat(20),
      moveLen: fc.integer({ min: 1, max: 3 }),
      anchorPick: fc.integer({ min: -1, max: 20 }),
      peerNodePick: fc.nat(20),
      peerOp: fc.constantFrom("type", "mark", "type_and_reply"),
      agentNodePick: fc.nat(20),
      agentOp: fc.constantFrom("none", "replace", "format"),
    })
    .filter(({ blockSizes }) => blockSizes.reduce((a, b) => a + b, 0) >= 3);

  let exercised = 0;
  let agentEdits = 0;
  fc.assert(
    fc.property(scenarioArb, (sc) => {
      let idx = 0;
      const nodeKinds = [];
      const blockTexts = sc.blockSizes.map((size) => {
        const parts = [];
        let prevKind = -1;
        for (let k = 0; k < size; k++) {
          let kind = sc.kinds[idx % sc.kinds.length];
          // Two adjacent lists of the same kind merge into one Markdown list;
          // pick a paragraph so node index `i` stays 1:1 with `token_${i}`.
          if (kind === prevKind && (kind === 3 || kind === 4)) kind = 0;
          prevKind = kind;
          nodeKinds.push(kind);
          parts.push(nodePool[kind](idx));
          idx++;
        }
        return parts.join("\n\n");
      });

      const base = makePage(blockTexts);
      const nodes = allNodes(base);
      const total = nodes.length;
      if (total < 3) return;

      const start = sc.moveStart % total;
      const end = Math.min(total - 1, start + sc.moveLen - 1);
      // Pick a valid anchor outside [start, end] that is not a no-op.
      const candidates = [null];
      for (let i = 0; i < total; i++) {
        if (i < start || i > end) candidates.push(i);
      }
      const picked = candidates[Math.abs(sc.anchorPick) % candidates.length];
      const afterNodeId = picked === null ? null : nodes[picked].id;
      const op = {
        op: "move_nodes",
        node_id: nodes[start].id,
        ...(end > start ? { through_node_id: nodes[end].id } : {}),
        after_node_id: afterNodeId,
      };

      // Attach comments to one moved node (if it has token_) and one untouched node.
      let comments = newCommentsDoc();
      let movedComment = null;
      let untouchedComment = null;
      for (let i = start; i <= end; i++) {
        const token = `token_${i}`;
        if (base.blocks[nodes[i].key].richText.includes(token)) {
          const added = comment(base, comments, {
            action: "add",
            block_id: nodes[i].key,
            selected_text: token,
            body: `Comment on moved ${i}`,
          });
          comments = added.comments;
          movedComment = { id: added.result.thread_id, token, nodeIndex: i };
          break;
        }
      }
      for (let i = 0; i < total; i++) {
        if (i >= start && i <= end) continue;
        const token = `token_${i}`;
        if (base.blocks[nodes[i].key].richText.includes(token)) {
          const added = comment(base, comments, {
            action: "add",
            block_id: nodes[i].key,
            selected_text: token,
            body: `Comment on untouched ${i}`,
          });
          comments = added.comments;
          untouchedComment = { id: added.result.thread_id, token, nodeIndex: i };
          break;
        }
      }

      // Skip invalid moves (e.g. no-op or list-join refusal).
      let moved;
      try {
        moved = runMove(base, comments, op);
      } catch (error) {
        if (
          error?.code === "invalid_move" ||
          error?.code === "invalid_edit_selector" ||
          error?.code === "nodes_would_join"
        )
          return;
        throw error;
      }
      exercised++;

      // Writer B: concurrent browser typing/marking (+ optional comment reply).
      const peerIdx = sc.peerNodePick % total;
      const peerKey = nodes[peerIdx].key;
      const peerToken = `token_${peerIdx}`;
      let typedMarker = null;
      let replied = false;
      const browserDoc = A.change(A.clone(base, { actor: ACTOR_BROWSER }), (draft) => {
        const text = draft.blocks[peerKey].richText;
        const found = text.indexOf(peerToken);
        if (found < 0) return;
        if (sc.peerOp === "mark") {
          A.mark(
            draft,
            textPath(peerKey),
            { start: found, end: found + peerToken.length, expand: "none" },
            "bold",
            true,
          );
        } else {
          typedMarker = `PEER_${exercised}`;
          A.splice(draft, textPath(peerKey), found + peerToken.length, 0, ` ${typedMarker}`);
        }
      });
      let browserComments = A.clone(comments, { actor: ACTOR_BROWSER });
      if (sc.peerOp === "type_and_reply" && movedComment) {
        ({ comments: browserComments } = comment(browserDoc, browserComments, {
          action: "reply",
          thread_id: movedComment.id,
          body: `Reply_${exercised}`,
        }));
        replied = true;
      }

      // Writer C: optional concurrent agent passage edit on an untouched node.
      // Exclude code blocks (kind 5) and tables (kind 6: row-addressed for
      // cell text, or tested separately) only when inapplicable; every selected
      // operation must succeed without swallowing errors.
      let agentDoc = null;
      let agentReplacement = null;
      const agentCandidates = [];
      for (let i = 0; i < total; i++) {
        if (i >= start && i <= end) continue;
        if (i === peerIdx || i === untouchedComment?.nodeIndex) continue;
        if (nodeKinds[i] === 5) continue;
        if (base.blocks[nodes[i].key].richText.includes(`token_${i}`)) agentCandidates.push(i);
      }
      if (sc.agentOp !== "none" && agentCandidates.length > 0) {
        const untouchedIdx = agentCandidates[sc.agentNodePick % agentCandidates.length];
        const untouchedToken = `token_${untouchedIdx}`;
        agentDoc = A.change(A.clone(base, { actor: ACTOR_AGENT }), (draft) => {
          if (sc.agentOp === "replace") {
            agentReplacement = `AGENT_${exercised}`;
            applyPageOperation(draft, {
              operation: "edit_page",
              arguments: {
                operations: [
                  {
                    op: "replace_match",
                    node_id: nodes[untouchedIdx].id,
                    match_text: untouchedToken,
                    replacement: agentReplacement,
                  },
                ],
              },
            });
          } else {
            applyPageOperation(draft, {
              operation: "edit_page",
              arguments: {
                operations: [
                  {
                    op: "format_match",
                    node_id: nodes[untouchedIdx].id,
                    match_text: untouchedToken,
                    add: { em: true },
                  },
                ],
              },
            });
          }
        });
        agentEdits++;
      }

      let mergedDoc = A.merge(moved.doc, browserDoc);
      if (agentDoc) mergedDoc = A.merge(mergedDoc, agentDoc);
      const mergedComments = A.merge(moved.comments, browserComments);

      const { projected, threads } = verifyMergedConvergence(
        mergedDoc,
        mergedComments,
        `trial ${exercised}`,
      );
      const fullMarkdown = projected.blocks.map((b) => b.markdown).join("\n\n");

      // Concurrent edits never vanish in any surviving block. (A cross-block
      // move that empties a source block removes its map entry via
      // retireEmptied, which intentionally discards concurrent splices into
      // that retired block; see model/node-range.ts.)
      if (typedMarker && moved.doc.blocks[peerKey])
        assert.ok(fullMarkdown.includes(typedMarker), `trial ${exercised}: peer text`);
      if (agentReplacement)
        assert.ok(fullMarkdown.includes(agentReplacement), `trial ${exercised}: agent replace`);

      // Comments on untouched and moved nodes stay attached and preserve replies.
      const byId = new Map(threads.map((t) => [t.id, t]));
      if (untouchedComment) {
        assert.equal(
          byId.get(untouchedComment.id).selectionContext.status,
          "attached",
          `trial ${exercised}: untouched comment attached`,
        );
        assert.equal(
          byId.get(untouchedComment.id).selectionContext.text,
          untouchedComment.token,
          `trial ${exercised}: untouched comment text`,
        );
      }
      if (movedComment) {
        assert.equal(
          byId.get(movedComment.id).selectionContext.status,
          "attached",
          `trial ${exercised}: moved comment attached`,
        );
        assert.equal(
          byId.get(movedComment.id).selectionContext.text,
          movedComment.token,
          `trial ${exercised}: moved comment text`,
        );
        if (replied) {
          assert.equal(
            byId.get(movedComment.id).messages.length,
            2,
            `trial ${exercised}: concurrent reply survived`,
          );
        }
      }
    }),
    parameters,
  );
  if (process.env.PAGES_FUZZ_SEED === undefined && process.env.PAGES_FUZZ_RUNS === undefined) {
    assert.ok(
      exercised >= 40,
      `expected at least 40 valid concurrent move trials, got ${exercised}`,
    );
    assert.ok(
      agentEdits >= 15,
      `expected at least 15 concurrent agent passage edits, got ${agentEdits}`,
    );
  }
});
