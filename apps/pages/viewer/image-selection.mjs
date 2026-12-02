// @ts-check
import { GardSelection } from "wordgard/state";
import { PagesDataframe, PagesImage, PagesView } from "./wordgard-model.mjs";

// Clicks, touch, and keyboard navigation all use Wordgard's node selection.
// A text range containing an image still has text-formatting controls.
/**
 * @param {import("wordgard/state").GardState} state
 * @returns {GardSelection.Node | null}
 */
export function selectedImage(state) {
  const selection = state.selection;
  return selection instanceof GardSelection.Node && selection.node.type === PagesImage
    ? selection
    : null;
}

/** A node selection of an atomic embed: an image, dataframe or chart. The editor
 * labels the toolbar for these. Text controls stay hidden, and a remote edit
 * maps the selection through Wordgard's change set, for any node selection
 * (WordgardEditor.jsx), not only these.
 * @param {import("wordgard/state").GardState} state
 * @returns {GardSelection.Node | null}
 */
export function selectedAtom(state) {
  const selection = state.selection;
  return selection instanceof GardSelection.Node &&
    (selection.node.type === PagesImage ||
      selection.node.type === PagesDataframe ||
      selection.node.type === PagesView)
    ? selection
    : null;
}

/**
 * Each Page block is its own editor. When focus moves into another block's
 * editor, a selected image or dataframe here is deselected (the caret goes
 * just after it), so at most one object on the Page is selected and Cmd-X
 * never acts on one you left behind. Focus moving inside this editor (into a
 * table's grid) or out to a toolbar, a dialog or another window keeps it.
 * @param {import("wordgard/editor").Wordgard} editor
 * @param {FocusEvent} event
 * @returns {boolean}
 */
export function collapseAtomOnLeave(editor, event) {
  const next = /** @type {Element | null} */ (event.relatedTarget);
  if (!next?.closest || editor.dom.contains(next) || !next.closest("wg-content")) return false;
  const selection = selectedAtom(editor.state);
  if (!selection) return false;
  editor.dispatch({
    selection: (cx) =>
      selection.nextNormalCursor(cx, true) ?? GardSelection.near(cx, selection.from, -1),
  });
  return true;
}
