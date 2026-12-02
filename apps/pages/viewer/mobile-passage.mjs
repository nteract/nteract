// @ts-check
import { Decoration } from "wordgard/editor";
import { selectedEmbedLabel } from "../model/comments.mjs";
import { captureCommentDraft } from "./comment-draft.mjs";
import { wordgardCommentSelection } from "./wordgard-collaboration.mjs";

/**
 * @typedef {{ anchor: number; head: number }} MobileSelectionPositions
 * @typedef {import("./wordgard-collaboration.mjs").ProjectionMap} ProjectionPositionMap
 * @typedef {{
 *   contentDOM: Element;
 *   posAtDOM: (node: Node, offset: number) => number;
 *   state: import("wordgard/state").GardState;
 * }} MobilePassageEditorLike
 * @typedef {{ doc?: import("../types/pages.d.ts").PageDoc | null }} MobilePassageReplicaLike
 * @typedef {{ draft: import("./comment-draft.mjs").CommentDraft; quote: string }} CapturedMobilePassage
 * @typedef {{
 *   editor: MobilePassageEditorLike;
 *   commentable: (selection: MobileSelectionPositions | null | undefined) => boolean;
 *   capture: (range: MobileSelectionPositions) => CapturedMobilePassage | null;
 * }} MobilePassageEntry
 */

// Only installed while choosing a paragraph. Wordgard owns these attributes,
// so they follow the paragraph when a collaborator changes the document.
const target = Decoration.Point.attributes({
  "data-comment-paragraph": "",
  role: "button",
  tabindex: "0",
});
export const paragraphTargets = Decoration.Point.source.of(({ doc }) => {
  /** @type {[typeof target, number][]} */
  const points = [];
  doc.iterate((node, pos) => {
    if (!node.isPlot || !node.isTextblock) return;
    if (node.textContent().replaceAll("\ufffc", "").trim()) points.push([target, pos]);
    return false;
  });
  return Decoration.Point.set(points);
});

const MAX_COMMENT_OCCURRENCE = 10000;

/**
 * @param {readonly number[] | null | undefined} mapping
 * @param {number} position
 * @returns {number | null}
 */
const mapped = (mapping, position) => {
  const value = mapping?.[position];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

/** @type {WeakMap<Element, MobilePassageEntry>} */
const passages = new WeakMap();

/**
 * @param {MobilePassageEditorLike} editor
 * @param {MobilePassageReplicaLike} replica
 * @param {string} id
 * @param {() => ProjectionPositionMap | null | undefined} getMap
 * @returns {() => boolean}
 */
export function registerMobilePassages(editor, replica, id, getMap) {
  /**
   * @param {MobileSelectionPositions | null | undefined} selection
   * @returns {boolean}
   */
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
    if (
      !text.replaceAll("\ufffc", "").trim() &&
      !(replica.doc && selectedEmbedLabel(replica.doc, id, from, to))
    )
      return false;
    let occurrence = 0;
    let index = -1;
    while ((index = source.indexOf(text, index + 1)) >= 0 && index <= from) {
      if (++occurrence > MAX_COMMENT_OCCURRENCE) return false;
    }
    return occurrence >= 1;
  };
  /**
   * @param {MobileSelectionPositions} range
   * @returns {CapturedMobilePassage | null}
   */
  const capture = (range) => {
    const selected = wordgardCommentSelection(replica, id, editor, getMap(), range);
    if (!selected || !replica.doc) return null;
    return {
      draft: captureCommentDraft(replica.doc, id, selected),
      quote: selected.label ?? selected.text.replaceAll("\ufffc", "\n"),
    };
  };
  passages.set(editor.contentDOM, { editor, commentable, capture });
  return () => passages.delete(editor.contentDOM);
}

/**
 * @param {Element | null | undefined} article
 * @returns {{
 *   passage: MobilePassageEntry;
 *   range: Range;
 *   positions: MobileSelectionPositions;
 * } | null}
 */
function resolveMobileTarget(article) {
  const selection = article?.ownerDocument.getSelection();
  if (!article || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  const startElement = start.nodeType === 1 ? /** @type {Element} */ (start) : start.parentElement;
  const content = startElement?.closest("wg-content");
  if (!content) return null;
  const passage = passages.get(content);
  if (!passage || !article.contains(content) || !content.contains(range.endContainer)) return null;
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
/**
 * @param {Element | null | undefined} article
 * @returns {{ range: Range } | null}
 */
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
/**
 * @param {Element | null | undefined} article
 * @returns {(CapturedMobilePassage & { range: Range }) | null}
 */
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
