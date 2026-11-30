import assert from "node:assert/strict";
import fc from "fast-check";
import { fuzzParameters } from "../test/fuzz-parameters.mjs";
import test from "node:test";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";
import { resolveCommentDraft } from "./comment-draft.mjs";
import {
  registerMobilePassages,
  selectedMobilePassage,
  selectedMobileRange,
} from "./mobile-passage.mjs";

function fixture(source) {
  const dom = new JSDOM("<article><wg-content></wg-content><wg-content></wg-content></article>");
  const article = dom.window.document.querySelector("article");
  const [contentDOM, other] = article.children;
  contentDOM.textContent = source;
  other.textContent = "another block";
  const text = contentDOM.firstChild;
  const selection = dom.window.getSelection();
  const replica = { doc: A.from({ blocks: { block: { richText: source } } }) };
  const wgToAm = Array.from({ length: source.length + 1 }, (_, pos) => pos);
  const editor = { contentDOM, posAtDOM: (node, offset) => (node === text ? offset : 0) };
  const forget = registerMobilePassages(editor, replica, "block", () => ({ wgToAm }));
  return { selection, text, article, other, forget, replica };
}

test("a backwards phone selection captures the chosen occurrence in its original block", () => {
  const { selection, text, article, replica, forget } = fixture("echo echo");
  selection.setBaseAndExtent(text, 9, text, 5);
  const { quote, draft } = selectedMobilePassage(article);
  assert.equal(quote, "echo");
  assert.deepEqual(resolveCommentDraft(replica.doc, draft), {
    block_id: "block",
    selected_text: "echo",
    occurrence: 2,
  });
  forget();
  assert.equal(selectedMobilePassage(article), null);
});

test("only native ranges that can anchor a comment offer the selection action", () => {
  const { selection, text, article, other } = fixture("a b");
  selection.setBaseAndExtent(text, 1, text, 1);
  assert.equal(selectedMobileRange(article), null, "collapsed");
  assert.equal(selectedMobilePassage(article), null, "collapsed");
  selection.setBaseAndExtent(text, 1, text, 2);
  assert.equal(selectedMobileRange(article), null, "whitespace");
  assert.equal(selectedMobilePassage(article), null, "whitespace");
  selection.setBaseAndExtent(text, 0, other.firstChild, 3);
  assert.equal(selectedMobileRange(article), null, "cross-block");
  assert.equal(selectedMobilePassage(article), null, "cross-block");
  const label = article.firstElementChild.appendChild(
    article.ownerDocument.createTextNode("widget caption"),
  );
  selection.setBaseAndExtent(label, 0, label, 6);
  assert.equal(selectedMobileRange(article), null, "widget text maps to a single position");
  assert.equal(selectedMobilePassage(article), null, "widget text maps to a single position");
});

test("selectedMobileRange returns the native Range without calling Automerge cursor capture", () => {
  const dom = new JSDOM("<article><wg-content></wg-content><wg-content></wg-content></article>");
  try {
    const article = dom.window.document.querySelector("article");
    const [contentDOM, other] = article.children;
    const source = "echo echo";
    contentDOM.textContent = source;
    other.textContent = "another block";
    const text = contentDOM.firstChild;
    const selection = dom.window.getSelection();
    // Plain object (not an Automerge doc): A.getObjectId / A.getCursor would throw.
    const replica = { doc: { blocks: { block: { richText: source } } } };
    const wgToAm = Array.from({ length: source.length + 1 }, (_, pos) => pos);
    const editor = { contentDOM, posAtDOM: (node, offset) => (node === text ? offset : 0) };
    const forget = registerMobilePassages(editor, replica, "block", () => ({ wgToAm }));
    selection.setBaseAndExtent(text, 5, text, 9);
    const result = selectedMobileRange(article);
    assert.ok(result?.range instanceof dom.window.Range);
    assert.equal(result.range.toString(), "echo");
    assert.equal(
      selectedMobilePassage(article),
      null,
      "full capture fails without Automerge object ids",
    );
    forget();
    assert.equal(selectedMobileRange(article), null);
  } finally {
    dom.window.close();
  }
});

test("capture beyond the supported occurrence limit does not offer a broken action", () => {
  const { selection, text, article } = fixture("a".repeat(10001));
  selection.setBaseAndExtent(text, 10000, text, 10001);
  assert.equal(selectedMobileRange(article), null);
  assert.equal(selectedMobilePassage(article), null);
  selection.setBaseAndExtent(text, 9999, text, 10000);
  assert.ok(selectedMobileRange(article));
  assert.ok(selectedMobilePassage(article));
});

test("a native selection follows the same occurrence through edits or refuses a removed endpoint", () => {
  const text = fc
    .array(fc.constantFrom("a", "b", " ", "\t", "😀", "e\u0301", "ש", "👩‍💻"), {
      maxLength: 5,
    })
    .map((parts) => parts.join(""));
  fc.assert(
    fc.property(
      text,
      text,
      text,
      fc.boolean(),
      fc.boolean(),
      (before, quote, after, backwards, removeHead) => {
        // Repeating the same surrounding text makes a text-only lookup ambiguous.
        const copy = before + quote + after;
        const source = copy.repeat(3) + ".";
        const start = copy.length + before.length;
        const end = start + quote.length;
        const { article, selection, text: node, replica } = fixture(source);
        let doc = replica.doc;
        try {
          selection.setBaseAndExtent(node, backwards ? end : start, node, backwards ? start : end);
          const passage = selectedMobilePassage(article);
          if (!quote.trim()) {
            assert.equal(passage, null);
            return;
          }
          assert.equal(passage.quote, quote);
          const checkAnchor = (expectedOffset) => {
            const resolved = resolveCommentDraft(doc, passage.draft);
            assert.equal(resolved.block_id, "block");
            assert.equal(resolved.selected_text, quote);
            // Count all matches including overlapping occurrences, independently of the editor map.
            const matches = Array.from(
              { length: doc.blocks.block.richText.length },
              (_, i) => i,
            ).filter((i) => doc.blocks.block.richText.startsWith(quote, i));
            assert.equal(matches[resolved.occurrence - 1], expectedOffset);
          };
          checkAnchor(start);
          const path = ["blocks", "block", "richText"];
          doc = A.change(doc, (d) => A.splice(d, path, 0, 0, copy));
          checkAnchor(start + copy.length);
          // Replace an endpoint with identical text. The string and all its
          // occurrences survive, but this draft's captured character is gone.
          const chars = Array.from(quote);
          const endpoint = removeHead ? chars.at(-1) : chars[0];
          const where = copy.length + (removeHead ? end - endpoint.length : start);
          doc = A.change(doc, (d) => A.splice(d, path, where, endpoint.length, endpoint));
          assert.throws(() => resolveCommentDraft(doc, passage.draft), /removed or replaced/);
        } finally {
          article.ownerDocument.defaultView.close();
          A.free(doc);
        }
      },
    ),
    fuzzParameters,
  );
});
