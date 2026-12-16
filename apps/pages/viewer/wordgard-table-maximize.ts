// Keep the table inside its Wordgard editing host. A view's popover would
// separate the cells from the editor's focus, caret and formatting controls.
import { Wordgard } from "wordgard/editor";
import { GardSelection, GardState, Transaction } from "wordgard/state";
import { Table } from "wordgard/types";
import { diagramButton } from "./diagram-icons.ts";
import { openExpandedHistory, type ExpandedHistoryHandle } from "./expanded-history.ts";

const setExpanded = Transaction.Annotation.define<number | null>();

function insideTable(selection: GardSelection, pos: number, length: number) {
  return selection.from > pos && selection.to < pos + length;
}

// Track the opening table marker, not its index or mutable header text.
// Leaving the table (including Select All) must expose the new selection.
export const expandedTable = GardState.Field.define<number | null>({
  create: () => null,
  update(previous, tr) {
    const requested = tr.annotation(setExpanded);
    const pos =
      requested !== undefined
        ? requested
        : previous === null
          ? null
          : tr.changes.mapPos(previous, 1, "after");
    if (pos === null) return null;
    const table = tr.newDoc.nodeAt(pos);
    if (table?.type !== Table.type) return null;
    return insideTable(tr.newSelection, pos, table.length) ? pos : null;
  },
});

export function closeExpandedTable(editor: Wordgard) {
  if (editor.state.field(expandedTable) === null) return;
  editor.dispatch({ annotations: setExpanded.of(null) });
}

export function tableMaximizeButton(editor: Wordgard, expanded: boolean) {
  const button = diagramButton(
    expanded ? "Close expanded table" : "Maximize table",
    expanded ? "close" : "maximize",
    "pages-table-maximize",
    editor.dom.ownerDocument,
  );
  button.setAttribute("aria-expanded", String(expanded));
  button.onmousedown = (event) => event.preventDefault();
  button.onclick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    const table = editor.nodeFromDOM(button);
    if (table?.node.type !== Table.type) return;
    const { pos, node } = table;
    const reading =
      !editor.editable ||
      (!editor.hasFocus &&
        button.ownerDocument.defaultView?.matchMedia?.("(pointer: coarse)").matches);
    if (expanded) {
      closeExpandedTable(editor);
    } else {
      const inside = insideTable(editor.state.selection, pos, node.length);
      editor.dispatch({
        annotations: setExpanded.of(pos),
        selection: inside ? editor.state.selection : GardSelection.cursor(pos + 3),
        scrollIntoView: true,
      });
    }
    // A touch reader can inspect the table before bringing up the keyboard.
    if (reading) {
      editor.flush();
      editor
        .nodeDOM(pos)
        ?.querySelector<HTMLButtonElement>(".pages-table-maximize")
        ?.focus({ preventScroll: true });
    } else editor.focus();
  };
  return button;
}

// Only Page editors install this extension. Comments, cards and static
// renders share tablePresentation but have no full-screen interaction.
export const tableMaximization = [
  expandedTable,
  Wordgard.Plugin.define((editor) => {
    const doc = editor.dom.ownerDocument;
    let history: ExpandedHistoryHandle | undefined;
    const close = () => closeExpandedTable(editor);
    // Tabbing out to the Page must never leave keyboard focus behind
    // the table. Formatting tools and their portaled menus stay usable.
    const onFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target === editor.contentDOM) return;
      if (target.closest(".app") && !target.closest("[data-table-expanded], .status-stack"))
        close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      close();
      editor.focus();
    };
    const leave = (unmounting = false) => {
      doc.removeEventListener("focusin", onFocus);
      editor.dom.removeEventListener("keydown", escape);
      history?.close({ unmounting });
      history = undefined;
    };
    return {
      update({ startState, state }) {
        const wasOpen = startState.field(expandedTable) !== null;
        const open = state.field(expandedTable) !== null;
        if (wasOpen === open) return;
        if (!open) return leave();
        history = openExpandedHistory({ win: doc.defaultView, onClose: close });
        doc.addEventListener("focusin", onFocus);
        editor.dom.addEventListener("keydown", escape);
      },
      disconnect() {
        leave(true);
      },
    };
  }),
];
