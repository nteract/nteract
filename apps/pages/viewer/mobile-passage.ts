import { CellSelection } from "wordgard/table";
import { GardSelection } from "wordgard/state";
import { Decoration } from "wordgard/editor";
import { selectedEmbedLabel } from "../model/comments.ts";
import { captureCommentDraft } from "./comment-draft.ts";
import { wordgardCommentSelection } from "./wordgard-collaboration.ts";

export type MobileSelectionPositions = { anchor: number; head: number };
export type ProjectionPositionMap = import("./wordgard-collaboration.ts").ProjectionMap;
export type MobilePassageEditorLike = {
  contentDOM: Element;
  posAtDOM: (node: Node, offset: number) => number;
  state: import("wordgard/state").GardState;
};
export type MobilePassageReplicaLike = { doc?: import("../types/pages.d.ts").PageDoc | null };
export type CapturedMobilePassage = {
  draft: import("./comment-draft.ts").CommentDraft;
  quote: string;
};
export type MobilePassageEntry = {
  editor: MobilePassageEditorLike;
  commentable: (selection: MobileSelectionPositions | null | undefined) => boolean;
  capture: (range: MobileSelectionPositions) => CapturedMobilePassage | null;
};

// Only installed while choosing a paragraph. Wordgard owns these attributes,
// so they follow the paragraph when a collaborator changes the document.
const target = Decoration.Point.attributes({
  "data-comment-paragraph": "",
  role: "button",
  tabindex: "0",
});
export const paragraphTargets = Decoration.Point.source.of(({ doc }) => {
  const points: [typeof target, number][] = [];
  doc.iterate((node, pos) => {
    if (!node.isPlot || !node.isTextblock) return;
    if (node.textContent().replaceAll("\ufffc", "").trim()) points.push([target, pos]);
    return false;
  });
  return Decoration.Point.set(points);
});

const MAX_COMMENT_OCCURRENCE = 10000;

const mapped = (mapping: readonly number[] | null | undefined, position: number): number | null => {
  const value = mapping?.[position];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

const passages: WeakMap<Element, MobilePassageEntry> = new WeakMap();

export function registerMobilePassages(
  editor: MobilePassageEditorLike,
  replica: MobilePassageReplicaLike,
  id: string,
  getMap: () => ProjectionPositionMap | null | undefined,
): () => boolean {
  const cellRange = (range: MobileSelectionPositions) => {
    const normalized =
      editor.state?.doc &&
      CellSelection.normalize(GardSelection.range(range.anchor, range.head), editor.state.doc);
    return normalized instanceof CellSelection ? normalized : null;
  };
  const commentable = (selection: MobileSelectionPositions | null | undefined): boolean => {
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
    // A range across empty cells still has two addressable cell markers.
    if (cellRange(selection)) return true;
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

  const capture = (range: MobileSelectionPositions): CapturedMobilePassage | null => {
    const selected = wordgardCommentSelection(
      replica,
      id,
      editor,
      getMap(),
      cellRange(range) ?? range,
    );
    if (!selected || !replica.doc) return null;
    return {
      draft: captureCommentDraft(replica.doc, id, selected),
      quote: selected.label ?? selected.text.replaceAll("\ufffc", "\n"),
    };
  };
  passages.set(editor.contentDOM, { editor, commentable, capture });
  return () => passages.delete(editor.contentDOM);
}

function resolveMobileTarget(article: Element | null | undefined): {
  passage: MobilePassageEntry;
  range: Range;
  positions: MobileSelectionPositions;
} | null {
  const selection = article?.ownerDocument.getSelection();
  if (!article || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  const startElement = start.nodeType === 1 ? (start as Element) : start.parentElement;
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

export function selectedMobileRange(article: Element | null | undefined): { range: Range } | null {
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

export function selectedMobilePassage(
  article: Element | null | undefined,
): (CapturedMobilePassage & { range: Range }) | null {
  const target = resolveMobileTarget(article);
  if (!target) return null;
  try {
    const captured = target.passage.capture(target.positions);
    return captured && { ...captured, range: target.range };
  } catch {
    return null;
  }
}
