// Keep the table inside its Wordgard editing host. A view's popover would
// separate the cells from the editor's focus, caret and formatting controls.
import { Wordgard } from "wordgard/editor";
import { GardSelection, GardState, Transaction } from "wordgard/state";
import { Table } from "wordgard/types";
import { diagramButton } from "./diagram-icons.ts";
import {
  EXPANDED_STATE_KEY,
  openExpandedHistory,
  type ExpandedHistoryHandle,
} from "./expanded-history.ts";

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

// Read a point inside the visible part of the table before its width and
// row heights change. A pinned header is not the reader's place in the body.
function visiblePosition(editor: Wordgard, scroll: Element, fallback: number) {
  const box = scroll.getBoundingClientRect();
  const top = Math.max(box.top, 0);
  const bottom = Math.min(box.bottom, scroll.ownerDocument.defaultView!.innerHeight);
  if (bottom <= top) return fallback;
  const cell = scroll.ownerDocument
    .elementFromPoint(box.left + box.width / 2, (top + bottom) / 2)
    ?.closest("td, th");
  if (!cell || !scroll.contains(cell)) return fallback;
  const hit = editor.nodeFromDOM(cell);
  return hit ? hit.pos + 1 : fallback;
}

export function closeExpandedTable(editor: Wordgard) {
  if (editor.state.field(expandedTable) === null) return;
  // The inline table can be thousands of pixels taller than the overlay.
  // Return to the active cell, or the visible text if the reader scrolled
  // away from the caret. Never move the selection just to restore scroll.
  const scroll = editor.contentDOM.querySelector("[data-table-expanded] > .pages-table-scroll");
  let target = editor.state.selection.head;
  if (scroll?.scrollTop) {
    const box = scroll.getBoundingClientRect();
    const caret = editor.coordsAtPos(target);
    const header = scroll.querySelector('[data-table-header="true"]');
    const top = Math.max(box.top, header?.getBoundingClientRect().bottom ?? 0);
    if (!caret || caret.top < top || caret.bottom > box.bottom)
      target = visiblePosition(editor, scroll, target);
  }
  editor.dispatch({
    annotations: setExpanded.of(null),
    effects: Wordgard.scrollIntoView(target, { y: scroll?.scrollTop ? "center" : "nearest" }),
  });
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
      const scroll = button.closest(".pages-table-block")?.querySelector(".pages-table-scroll");
      let selection = inside ? editor.state.selection : GardSelection.cursor(pos + 3);
      if (scroll && selection.empty && scroll.getBoundingClientRect().top < 0) {
        const caret = inside && editor.coordsAtPos(selection.head);
        if (!caret || caret.top < 0 || caret.bottom > scroll.ownerDocument.defaultView!.innerHeight)
          selection = GardSelection.cursor(visiblePosition(editor, scroll, selection.head));
      }
      editor.dispatch({
        annotations: setExpanded.of(pos),
        selection,
        effects: Wordgard.scrollIntoView(selection.head, { y: "center" }),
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
    const win = doc.defaultView;
    const restoreScrollMode = () => {
      if (win?.history.scrollRestoration === "manual") win.history.scrollRestoration = "auto";
    };
    // Tabbing out to the Page must never leave keyboard focus behind
    // the table. Formatting tools and their portaled menus stay usable, and
    // so does a footnote opened from a cell: its popup takes focus but sits
    // in the top layer, over the table.
    const onFocus = (event: FocusEvent) => {
      const target = event.target;
      // Chromium focuses the scroller when selecting read-only cell text.
      if (
        !(target instanceof Element) ||
        target === editor.contentDOM ||
        target === editor.scrollDOM
      )
        return;
      if (
        target.closest(".app") &&
        !target.closest("[data-table-expanded], .status-stack, .page-footnote-popup")
      )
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
        // The entry below the overlay belongs to the editor on return.
        // Neither the browser nor HeadingScroll should move the reader
        // back to the old row after Wordgard has revealed the new one.
        const automatic = win?.history.scrollRestoration === "auto";
        if (automatic) win.history.scrollRestoration = "manual";
        history = openExpandedHistory({ win, onClose: close });
        if (automatic) {
          win.history.scrollRestoration = "auto";
          if (win.history.state?.[EXPANDED_STATE_KEY])
            win.addEventListener("popstate", restoreScrollMode, { once: true });
        }
        doc.addEventListener("focusin", onFocus);
        editor.dom.addEventListener("keydown", escape);
      },
      disconnect() {
        win?.removeEventListener("popstate", restoreScrollMode);
        leave(true);
      },
    };
  }),
];
