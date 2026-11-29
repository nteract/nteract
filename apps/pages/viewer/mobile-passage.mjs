import { Decoration } from "wordgard/editor";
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

const passages = new WeakMap();
export function registerMobilePassages(editor, replica, id, getMap) {
  const capture = (range) => {
    const selected = wordgardCommentSelection(replica, id, editor, getMap(), range);
    return (
      selected && {
        draft: captureCommentDraft(replica.doc, id, selected),
        quote: selected.label ?? selected.text.replaceAll("\ufffc", "\n"),
      }
    );
  };
  passages.set(editor.contentDOM, { editor, capture });
  return () => passages.delete(editor.contentDOM);
}

// Read Safari's native range before the Comment button takes focus. A
// read-only Wordgard doesn't have to be focused or own this selection.
export function selectedMobilePassage(article) {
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
    const captured = passage.capture({
      anchor: passage.editor.posAtDOM(range.startContainer, range.startOffset),
      head: passage.editor.posAtDOM(range.endContainer, range.endOffset),
    });
    return captured && { ...captured, range };
  } catch {
    return null;
  }
}
