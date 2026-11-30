import { Decoration } from "wordgard/editor";
import { selectedEmbedLabel } from "../model/comments.mjs";
import { captureCommentDraft } from "./comment-draft.mjs";
import { wordgardCommentSelection } from "./wordgard-collaboration.mjs";

// Only installed while choosing a paragraph. Wordgard owns these attributes,
// so they follow the paragraph when a collaborator changes the document.
const target = Decoration.Point.attributes({
  "data-comment-paragraph": "",
  role: "button",
  tabindex: "0",
});
export const paragraphTargets = Decoration.Point.source.of(({ doc }) => {
  const points = [];
  doc.iterate((node, pos) => {
    if (!node.isTextblock) return;
    if (node.textContent().replaceAll("\ufffc", "").trim()) points.push([target, pos]);
    return false;
  });
  return Decoration.Point.set(points);
});

const MAX_COMMENT_OCCURRENCE = 10000;

const mapped = (mapping, position) => {
  const value = mapping?.[position];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};

const passages = new WeakMap();
export function registerMobilePassages(editor, replica, id, getMap) {
  const commentable = (selection) => {
    const source = replica.doc?.blocks?.[id]?.richText;
    if (typeof source !== "string" || !selection) return false;
    const wgToAm = getMap()?.wgToAm;
    const anchor = mapped(wgToAm, selection.anchor);
    const head = mapped(wgToAm, selection.head);
    if (anchor === null || head === null || anchor > source.length || head > source.length)
      return false;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    if (from === to) return false;
    const text = source.slice(from, to);
    if (!text.replaceAll("\ufffc", "").trim() && !selectedEmbedLabel(replica.doc, id, from, to))
      return false;
    let occurrence = 0;
    let index = -1;
    while ((index = source.indexOf(text, index + 1)) >= 0 && index <= from) {
      if (++occurrence > MAX_COMMENT_OCCURRENCE) return false;
    }
    return occurrence >= 1;
  };
  const capture = (range) => {
    const selected = wordgardCommentSelection(replica, id, editor, getMap(), range);
    return (
      selected && {
        draft: captureCommentDraft(replica.doc, id, selected),
        quote: selected.label ?? selected.text.replaceAll("\ufffc", "\n"),
      }
    );
  };
  passages.set(editor.contentDOM, { editor, commentable, capture });
  return () => passages.delete(editor.contentDOM);
}

function resolveMobileTarget(article) {
  const selection = article?.ownerDocument.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  const content = (start.nodeType === 1 ? start : start.parentElement)?.closest("wg-content");
  if (!passages.has(content) || !article.contains(content) || !content.contains(range.endContainer))
    return null;
  const passage = passages.get(content);
  // A native selection can outlive the block or select text inside a widget
  // that has no corresponding range in the Page.
  try {
    return {
      passage,
      range,
      positions: {
        anchor: passage.editor.posAtDOM(range.startContainer, range.startOffset),
        head: passage.editor.posAtDOM(range.endContainer, range.endOffset),
      },
    };
  } catch {
    return null;
  }
}

// Validate a native selection for positioning the floating Comment button
// without capturing Automerge cursors, enforcing the same occurrence cap as
// captureCommentDraft.
export function selectedMobileRange(article) {
  const target = resolveMobileTarget(article);
  if (!target) return null;
  try {
    return target.passage.commentable(target.positions) ? { range: target.range } : null;
  } catch {
    return null;
  }
}

// Read Safari's native range before the Comment button takes focus. A
// read-only Wordgard doesn't have to be focused or own this selection.
export function selectedMobilePassage(article) {
  const target = resolveMobileTarget(article);
  if (!target) return null;
  try {
    const captured = target.passage.capture(target.positions);
    return captured && { ...captured, range: target.range };
  } catch {
    return null;
  }
}
