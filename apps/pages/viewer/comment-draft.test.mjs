import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  createPageData,
  initializePage,
  applyPageOperation,
  orderedBlockIds,
} from "../model/page.mjs";
import { projectComments } from "../model/comments.mjs";
import { blockAddress } from "../model/addresses.mjs";
import { comment as addComment, newCommentsDoc } from "../model/comments-test-support.mjs";
import { captureCommentDraft, resolveCommentDraft, sendCommentDraft } from "./comment-draft.mjs";

function page(markdown = "echo first / echo last") {
  const doc = A.from(createPageData({ pageId: "draft_fixture", title: "Draft fixture" }));
  return A.change(doc, (d) => initializePage(d, markdown));
}
const identity = { principal: "account:one", displayName: "Kyle Kelley", driver: "Browser" };
const path = (id) => ["blocks", id, "richText"];

test("drafts keep their passage through concurrent duplicate text insertions", () => {
  const original = page(),
    id = orderedBlockIds(original)[0],
    draft = captureCommentDraft(original, id, { text: "echo", occurrence: 2 }),
    start = original.blocks[id].richText.indexOf("echo");
  const left = A.change(A.clone(original), (d) => A.splice(d, path(id), start, 0, "echo left / "));
  const right = A.change(A.clone(original), (d) =>
    A.splice(d, path(id), start, 0, "echo right / "),
  );
  let merged = A.merge(left, right);
  const input = resolveCommentDraft(merged, draft);
  assert.deepEqual(input, { block_id: id, selected_text: "echo", occurrence: 4 });
  const { comments } = addComment(
    merged,
    newCommentsDoc(),
    { ...input, body: "This original echo" },
    identity,
  );
  const comment = projectComments(merged, comments)[0];
  assert.deepEqual(
    comment.target,
    { ...draft.target, quote: "echo" },
    "submission anchors the original characters",
  );
  assert.equal(
    comment.selectionContext.start.offsetUtf16,
    merged.blocks[id].richText.lastIndexOf("echo"),
  );
});

test("a draft belongs to its captured block after another block becomes the editing target", () => {
  let doc = page("same passage");
  const first = orderedBlockIds(doc)[0];
  doc = A.change(doc, (d) =>
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "insert_markdown",
            markdown: "same passage",
            after_node_id: blockAddress(d, first),
          },
        ],
      },
    }),
  );
  const second = orderedBlockIds(doc)[1],
    draft = captureCommentDraft(doc, first, { text: "same passage", occurrence: 1 });
  doc = A.change(doc, (d) => {
    A.splice(d, path(second), d.blocks[second].richText.length, 0, " edited elsewhere");
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "move_block",
            node_id: blockAddress(d, first),
            after_node_id: blockAddress(d, second),
          },
        ],
      },
    });
  });
  assert.deepEqual(resolveCommentDraft(doc, draft), {
    block_id: first,
    selected_text: "same passage",
    occurrence: 1,
  });
});

test("deleted selected endpoints cannot reattach a draft to an identical later passage", () => {
  for (const endpoint of ["first", "last", "whole"]) {
    let doc = page("chosen / chosen");
    const id = orderedBlockIds(doc)[0],
      draft = captureCommentDraft(doc, id, { text: "chosen", occurrence: 1 }),
      start = doc.blocks[id].richText.indexOf("chosen");
    doc = A.change(doc, (d) =>
      A.splice(
        d,
        path(id),
        start + (endpoint === "last" ? 5 : 0),
        endpoint === "whole" ? 6 : 1,
        "",
      ),
    );
    assert.match(doc.blocks[id].richText, /chosen$/);
    assert.throws(
      () => resolveCommentDraft(doc, draft),
      /Selected passage was removed or replaced/,
      endpoint,
    );
  }
});

test("deleting and recreating the same selected text does not revive its draft anchors", () => {
  let doc = page("before chosen after");
  const id = orderedBlockIds(doc)[0],
    draft = captureCommentDraft(doc, id, { text: "chosen", occurrence: 1 }),
    start = doc.blocks[id].richText.indexOf("chosen");
  doc = A.change(doc, (d) => A.splice(d, path(id), start, 6, "chosen"));
  assert.throws(() => resolveCommentDraft(doc, draft), /Selected passage was removed or replaced/);
});

test("drafts reject replaced text objects even when the visible text is unchanged", () => {
  let doc = page();
  const id = orderedBlockIds(doc)[0],
    draft = captureCommentDraft(doc, id, { text: "echo", occurrence: 2 }),
    source = doc.blocks[id].richText;
  doc = A.change(doc, (d) => {
    delete d.blocks[id].richText;
    d.blocks[id].richText = source;
  });
  assert.throws(() => resolveCommentDraft(doc, draft), /Selected passage was removed or replaced/);
});

test("block-only and selection drafts reject removed or replaced blocks", () => {
  for (const selection of [null, { text: "echo", occurrence: 1 }]) {
    const doc = page(),
      id = orderedBlockIds(doc)[0],
      draft = captureCommentDraft(doc, id, selection);
    const deleted = A.change(A.clone(doc), (d) => {
      delete d.blocks[id];
    });
    assert.throws(() => resolveCommentDraft(deleted, draft), /Comment block was removed/);
    const replaced = A.change(A.clone(doc), (d) => {
      d.blocks[id] = { position: d.blocks[id].position, richText: d.blocks[id].richText };
    });
    assert.throws(() => resolveCommentDraft(replaced, draft), /Comment block was replaced/);
  }
});

test("block-only drafts remain block comments when the block content changes", () => {
  let doc = page();
  const id = orderedBlockIds(doc)[0],
    draft = captureCommentDraft(doc, id, null);
  doc = A.change(doc, (d) => A.updateText(d, path(id), "Completely different content"));
  assert.deepEqual(resolveCommentDraft(doc, draft), { block_id: id });
});

test("a surviving Unicode passage includes edits inside its anchors and submits raw paragraph markers", () => {
  let doc = page("Before 🌊 passage\n\nafter 🌊");
  const id = orderedBlockIds(doc)[0],
    source = doc.blocks[id].richText,
    selected = source.slice(source.indexOf("🌊"), source.lastIndexOf("🌊") + 2),
    draft = captureCommentDraft(doc, id, { text: selected, occurrence: 1 });
  doc = A.change(doc, (d) => A.splice(d, path(id), source.indexOf("passage"), 0, "living "));
  const input = resolveCommentDraft(doc, draft);
  assert.equal(input.selected_text, selected.replace("passage", "living passage"));
  assert.ok(
    input.selected_text.includes("\ufffc"),
    "semantic comment input uses the raw text object",
  );
  const { comments } = addComment(
    doc,
    newCommentsDoc(),
    { ...input, body: "Across paragraphs" },
    identity,
  );
  assert.equal(projectComments(doc, comments)[0].selectionContext.status, "attached");
  assert.deepEqual(projectComments(doc, comments)[0].target, {
    ...draft.target,
    quote: "🌊 living passage\nafter 🌊",
  });
});

test("capture rejects a stale passage rather than creating a block-only comment", () => {
  const doc = page(),
    id = orderedBlockIds(doc)[0];
  assert.throws(
    () => captureCommentDraft(doc, id, { text: "missing", occurrence: 1 }),
    /Selected passage was removed or replaced/,
  );
  assert.throws(
    () => captureCommentDraft(doc, id, { text: "echo", occurrence: 3 }),
    /Selected passage was removed or replaced/,
  );
  assert.throws(() => captureCommentDraft(doc, "missing", null), /Comment block was removed/);
});

/** A session whose comments document sits beside its Page, as PageSession's. */
function fakeSession(doc) {
  const calls = [];
  return {
    doc,
    commentsDoc: newCommentsDoc(),
    get commentThreads() {
      return this.commentsDoc.threads;
    },
    calls,
    comment(input, spans) {
      calls.push({ input, spans });
      this.commentsDoc = addComment(this.doc, this.commentsDoc, input, identity).comments;
      return Promise.resolve();
    },
  };
}

test("sending a draft adds one thread anchored to the captured characters", async () => {
  const doc = page("echo first / echo last"),
    id = orderedBlockIds(doc)[0],
    draft = captureCommentDraft(doc, id, { text: "echo", occurrence: 2 });
  const session = fakeSession(doc);
  // A peer inserts another copy ahead of the passage before the send.
  const start = doc.blocks[id].richText.indexOf("echo");
  session.doc = A.change(session.doc, (d) => A.splice(d, path(id), start, 0, "echo zero / "));
  const threadId = await sendCommentDraft(session, draft, "Look at this one");
  assert.deepEqual(session.calls, [
    {
      input: {
        block_id: id,
        selected_text: "echo",
        occurrence: 3,
        action: "add",
        body: "Look at this one",
        body_format: "plain",
      },
      spans: undefined,
    },
  ]);
  const [thread] = projectComments(session.doc, session.commentsDoc);
  assert.equal(thread.id, threadId);
  assert.deepEqual(thread.target, { ...draft.target, quote: "echo" });
  assert.equal(thread.selectionContext.text, "echo");
  assert.equal(
    thread.selectionContext.start.offsetUtf16,
    session.doc.blocks[id].richText.lastIndexOf("echo"),
  );
});

test("sending a rich draft passes its spans and no Markdown", async () => {
  const doc = page("rich passage"),
    id = orderedBlockIds(doc)[0],
    draft = captureCommentDraft(doc, id, { text: "passage", occurrence: 1 });
  // This session records the call without writing, so no thread id appears.
  const session = {
    doc,
    calls: [],
    comment(input, spans) {
      this.calls.push({ input, spans });
      return Promise.resolve();
    },
  };
  const spans = [{ type: "text", value: "Bold", marks: { strong: true } }];
  assert.equal(await sendCommentDraft(session, draft, { text: "Bold", spans }), null);
  assert.equal(session.calls[0].input.body, undefined);
  assert.equal(session.calls[0].input.body_format, undefined);
  assert.equal(session.calls[0].spans, spans);
  await assert.rejects(
    sendCommentDraft(session, draft, { text: " ", spans: [{ type: "text", value: " " }] }),
    /Write a comment first/,
  );
});

test("a draft whose passage was removed is not sent", async () => {
  let doc = page("going away");
  const id = orderedBlockIds(doc)[0],
    draft = captureCommentDraft(doc, id, { text: "away", occurrence: 1 });
  const start = doc.blocks[id].richText.indexOf("away");
  doc = A.change(doc, (d) => A.splice(d, path(id), start, 4));
  const session = fakeSession(doc);
  await assert.rejects(sendCommentDraft(session, draft, "Too late"), /select it again/);
  await assert.rejects(sendCommentDraft(session, draft, "  "), /Write a comment first/);
  assert.deepEqual(session.calls, []);
});
