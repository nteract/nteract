import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";
import { resolveCommentDraft } from "./comment-draft.mjs";
import { registerMobilePassages, selectedMobilePassage } from "./mobile-passage.mjs";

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
  selection.setBaseAndExtent(text, 1, text, 2);
  assert.equal(selectedMobilePassage(article), null, "whitespace");
  selection.setBaseAndExtent(text, 0, other.firstChild, 3);
  assert.equal(selectedMobilePassage(article), null, "cross-block");
  const label = article.firstElementChild.appendChild(
    article.ownerDocument.createTextNode("widget caption"),
  );
  selection.setBaseAndExtent(label, 0, label, 6);
  assert.equal(selectedMobilePassage(article), null, "widget text maps to a single position");
});

test("capture beyond the supported occurrence limit does not offer a broken action", () => {
  const { selection, text, article } = fixture("a".repeat(10001));
  selection.setBaseAndExtent(text, 10000, text, 10001);
  assert.equal(selectedMobilePassage(article), null);
});
