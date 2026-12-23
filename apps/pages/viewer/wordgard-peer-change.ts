// Shows a peer's change in the editor without moving the person's caret.
//
// Wordgard reads the browser's selection on its next frame, unless a
// transaction since the last frame set one: then it writes that one to the
// browser. A peer's change that sets the selection would undo a caret move the
// frame hasn't read yet, so it sets one only where it has to.
import { projectChanges } from "./wordgard-projection.ts";
import { remoteEditorPosition } from "./wordgard-binding.ts";
import { GardSelection } from "wordgard/state";

type Editor = import("wordgard/editor").Wordgard;
type Transaction = import("wordgard/state").Transaction;
type TransactionSpec = import("wordgard/state").Transaction.Spec;
type BindingChangeEvent = import("./wordgard-binding.ts").BindingChangeEvent;

// The part of Wordgard's flush() that reads the selection. It has no public
// form, and flush() itself also draws: here the binding is already past the
// change and the editor isn't, so decorations and presence would mix the two.
type SelectionReader = {
  observer: { readSelectionRange(): boolean; pollSelection(): void };
  viewState: { pending: readonly Transaction[] };
};

/**
 * Bring the editor's selection up to the browser's, as flush() would. One the
 * editor set and hasn't drawn wins. A composition is left alone: Wordgard reads
 * the browser's selection on every frame of it.
 */
function readSelection(editor: Editor) {
  const { observer, viewState } = editor as unknown as SelectionReader;
  try {
    if (editor.composing || viewState.pending.some((tr) => tr.selection)) return;
    observer.readSelectionRange();
    observer.pollSelection();
  } catch {
    /* The peer's text must still land; the caret stays where it was drawn. */
  }
}

/**
 * Dispatch the binding's `event` for the text at `path`. The caret follows
 * native Automerge cursors where they and Wordgard's mapping disagree.
 */
export function dispatchPeerChange(
  editor: Editor,
  event: BindingChangeEvent,
  path: readonly string[],
  spec: Pick<TransactionSpec, "effects" | "annotations"> = {},
) {
  // Wordgard maps a selected node (an image, a dataframe, a rule) and selected
  // table cells. Rebuilding one as a text range would lose what is selected.
  const native = () =>
    editor.state.selection instanceof GardSelection.Text &&
    !!event.nativeBefore &&
    !!event.nativeAfter &&
    !event.changes.empty;
  if (native()) readSelection(editor);
  const change: TransactionSpec = {
    ...spec,
    // The binding's change set starts from its previous tree; reuse it when
    // the editor shows that same tree.
    changes:
      editor.state.doc === event.before.doc
        ? event.changes
        : projectChanges(editor.state.doc, event.after.doc),
  };
  const mapped = editor.state.update(change);
  if (native()) {
    const { anchor, head, marks } = editor.state.selection as GardSelection.Text;
    const caret = anchor === head;
    let selection: GardSelection | null = null;
    try {
      const a = remoteEditorPosition(event, path, anchor, { caret }),
        h = caret ? a : remoteEditorPosition(event, path, head);
      selection = GardSelection.Text.create({
        anchor: GardSelection.near(mapped.state, a).anchor,
        head: GardSelection.near(mapped.state, h).head,
        marks,
      });
    } catch {
      /* Wordgard's mapping stands. */
    }
    if (selection && !selection.eqPos(mapped.newSelection)) {
      editor.dispatch({ ...change, selection });
      return;
    }
  }
  editor.dispatch(mapped);
}
