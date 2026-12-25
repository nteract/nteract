import { Plot } from "wordgard/doc";
import { GardSelection } from "wordgard/state";
import { DisplayMath } from "../model/math-nodes.ts";
import { editorFor } from "./editor-focus.ts";
import {
  CodeBlock,
  PagesDataframe,
  PagesLiveTable,
  PagesImage,
  Paragraph,
  Table,
  PagesUnknownBlock,
} from "./wordgard-model.ts";

export type WGNode = import("wordgard/doc").Node;
export type WGDoc = import("wordgard/doc").Plot.Doc;
export type GardState = import("wordgard/state").GardState;
export type TransactionSpec = import("wordgard/state").Transaction.Spec;
export type Wordgard = import("wordgard/editor").Wordgard;
export type FinalBlock = { node: WGNode; from: number; to: number };
export type LeaveBlockTarget = {
  state: GardState;
  moveVertically?: Wordgard["moveVertically"];
};
export type CrossBlockDirection = "up" | "down" | "left" | "right";
export type CrossBlockEditorLike = {
  state: GardState;
  composing?: boolean;
  contentDOM?: HTMLElement | null;
  moveVertically?: Wordgard["moveVertically"];
  dispatch: Wordgard["dispatch"];
  focus: Wordgard["focus"];
};
export type ClickBelowTarget = {
  state: GardState;
  contentDOM?: Element | null;
  dispatch: Wordgard["dispatch"];
  focus: Wordgard["focus"];
};

// A caret can't type its way out of some final nodes: Enter adds a line in a
// code block, moves between table cells, and a dataframe, an unknown block
// or an image is selected whole. When one of these ends a Page block, ArrowDown on its
// last line, Mod-Enter, or a click below it adds a real empty paragraph after
// it and puts the caret there. "Continue writing" below the last Page block
// adds the same paragraph at the block's end (continueAtEnd). That's an
// ordinary edit, so it merges like any Enter, and opening a Page still writes
// nothing.

/**
 * The final top-level node when the caret can't leave it by typing: a code
 * block, table, dataframe or unknown block, or a paragraph that
 * ends in an image.
 */
export function finalBlock(doc: WGDoc): FinalBlock | null {
  const node = doc.content.at(-1);
  if (!node) return null;
  const blocked =
    node.type === CodeBlock.type ||
    node.type === DisplayMath.type ||
    node.type === Table.type ||
    node.type === PagesUnknownBlock ||
    node.type === PagesDataframe ||
    node.type === PagesLiveTable ||
    (node.type === Paragraph.type && node.isPlot && node.content.at(-1)?.type === PagesImage);
  return blocked ? { node, from: doc.length - node.length, to: doc.length } : null;
}

const addLine = (end: number): TransactionSpec => ({
  changes: { from: end, to: end, insert: [Paragraph, Plot.End] },
  selection: GardSelection.cursor(end + 1),
  scrollIntoView: true,
  userEvent: "split.textblock",
});

/**
 * "Continue writing" in this block: the caret in an empty paragraph at its
 * end. When the last top-level node is already an empty paragraph, or the
 * block is `blank` (nothing a reader would see), this only moves the caret
 * there; otherwise it adds one empty paragraph after the last node. False in
 * a read-only editor.
 */
export function continueAtEnd(
  state: GardState,
  { blank = false }: { blank?: boolean } = {},
): false | TransactionSpec {
  if (state.readOnly) return false;
  const { doc } = state;
  const last = doc.content.at(-1);
  if (last?.type === Paragraph.type && last.isPlot && (blank || !last.content.length))
    return {
      selection: GardSelection.cursor(doc.length - 1),
      scrollIntoView: true,
      userEvent: "select",
    };
  return addLine(doc.length);
}

/**
 * Whether the caret sits in an empty paragraph that ends the block, where
 * continueAtEnd puts it.
 */
export function atContinuation(state: GardState): boolean {
  const last = state.doc.content.at(-1);
  const { selection } = state;
  return (
    selection instanceof GardSelection.Text &&
    selection.empty &&
    last?.type === Paragraph.type &&
    selection.head === state.doc.length - 1
  );
}

function inFinal(state: GardState, final: FinalBlock | null): final is FinalBlock {
  return !!final && state.selection.from >= final.from;
}

/**
 * ArrowDown. Only when vertical motion has nowhere left to go in the final
 * node: the last line of a code block or of a paragraph holding images, the
 * last table row, or a selected unknown block. Otherwise ArrowDown moves as
 * usual. A selected image moves down from its own end, like Wordgard's
 * moveByLine, so an image on an earlier line reaches the lines below it.
 */
export function leaveFinalBlock(target: LeaveBlockTarget): false | TransactionSpec {
  const { state } = target;
  const final = finalBlock(state.doc);
  if (state.readOnly || !inFinal(state, final)) return false;
  const { selection } = state;
  const text = selection instanceof GardSelection.Text;
  if (text && !selection.empty) return false;
  const start = text ? selection : GardSelection.cursor(selection.to);
  if (start.head < final.to && belowInside(target, start, final)) return false;
  return addLine(final.to);
}

/**
 * Whether moving down from `start` lands somewhere else inside `final`.
 */
function belowInside(
  target: LeaveBlockTarget,
  start: GardSelection.Text,
  final: FinalBlock,
): boolean {
  const moved = target.moveVertically?.(start, true, undefined, true);
  if (!moved) return false;
  if (moved instanceof GardSelection.Node) return moved.from >= start.head && moved.from < final.to;
  return (
    moved.head !== start.head &&
    moved.head < final.to &&
    target.state.doc.resolve(moved.head).parent.node.inlineContent
  );
}

/**
 * Mod-Enter. In any code block, put the caret on the line after it: the next
 * paragraph when it's empty, otherwise a new empty paragraph. In a final table,
 * image paragraph or unknown block, add a paragraph after it.
 */
export function exitBlock(target: { state: GardState }): false | TransactionSpec {
  const { state } = target;
  if (state.readOnly) return false;
  const block = state.selection.empty ? state.sel.head.textblockParent : null;
  if (
    (block?.node.type === CodeBlock.type || block?.node.type === DisplayMath.type) &&
    block.parent
  ) {
    const next = block.nextSibling;
    if (next?.type === Paragraph.type && next.isPlot && !next.content.length)
      return {
        selection: GardSelection.cursor(block.after + 1),
        scrollIntoView: true,
        userEvent: "select",
      };
    if (!state.doc.schema.canContain(block.parent.node.type, Paragraph.type)) return false;
    return addLine(block.after);
  }
  const final = finalBlock(state.doc);
  return inFinal(state, final) ? addLine(final.to) : false;
}

/**
 * A click in the empty space below the last node of a Page block.
 */
export function clickBelowFinalBlock(target: ClickBelowTarget, event: MouseEvent): boolean {
  const { state } = target;
  if (state.readOnly || event.button !== 0 || event.defaultPrevented) return false;
  const final = finalBlock(state.doc);
  const last = target.contentDOM?.lastElementChild;
  if (!final || !last || event.clientY <= last.getBoundingClientRect().bottom) return false;
  event.preventDefault();
  target.dispatch(addLine(final.to));
  target.focus();
  return true;
}

/**
 * The next (`step = 1`) or previous (`step = -1`) mounted, focusable block
 * editor in the same Page article, skipping non-editor notice blocks.
 */
export function adjacentBlockEditor(
  contentDOM: Element | null | undefined,
  step: -1 | 1,
): Wordgard | null {
  let section = contentDOM?.closest?.(".page-block[data-block-id]") ?? null;
  while (section) {
    section = step > 0 ? section.nextElementSibling : section.previousElementSibling;
    if (!section?.matches?.(".page-block[data-block-id]")) continue;
    const candidate = editorFor(section.querySelector("wg-content"));
    if (!candidate) continue;
    if (candidate.state.readOnly && (candidate.contentDOM?.tabIndex ?? -1) < 0) continue;
    return candidate;
  }
  return null;
}

/**
 * Step focus and selection across an internal Page block boundary on arrow
 * keys when the caret (or selected edge leaf node) has nowhere further to move
 * inside the current block. Returns false when motion stays inside this block
 * or no adjacent focusable block exists, so Wordgard's own motion or
 * `leaveFinalBlock` handles it.
 */
export function stepAcrossBlock(
  target: CrossBlockEditorLike,
  direction: CrossBlockDirection,
  adjacent: (step: -1 | 1) => CrossBlockEditorLike | null | undefined,
): boolean {
  if (target.composing) return false;
  const { state } = target;
  const { selection } = state;
  const isText = selection instanceof GardSelection.Text;
  const isNode = selection instanceof GardSelection.Node;
  if (isText) {
    if (!selection.empty) return false;
  } else if (!isNode) {
    return false;
  }
  const forward = direction === "down" || direction === "right";
  const vertical = direction === "up" || direction === "down";
  if (vertical) {
    const start = isText
      ? selection
      : GardSelection.cursor(forward ? selection.to : selection.from);
    const moved = target.moveVertically?.(start, forward, undefined, true);
    if (moved) {
      const movedInside =
        moved instanceof GardSelection.Node
          ? forward
            ? moved.to > selection.to
            : moved.from < selection.from
          : forward
            ? moved.head > start.head
            : moved.head < start.head;
      if (movedInside) return false;
    }
  } else {
    const edge = GardSelection.near(state, forward ? state.doc.length : 0, forward ? -1 : 1);
    const atEdge = forward ? selection.to >= edge.to : selection.from <= edge.from;
    if (!atEdge) return false;
  }
  const next = adjacent(forward ? 1 : -1);
  if (!next) return false;
  if (next.state.readOnly && (next.contentDOM?.tabIndex ?? -1) < 0) return false;
  const landing = GardSelection.near(
    next.state,
    forward ? 0 : next.state.doc.length,
    forward ? 1 : -1,
  );
  next.dispatch({ selection: landing, scrollIntoView: true, userEvent: "select" });
  next.focus();
  return true;
}
