// One live table on its own, over the whole window. `?table=<table_id>` on a
// Page's or Project's address opens it, and so does a table's Open button.
//
// It draws a second grid from the table's own document (table-replicas.ts), so
// it needs no place in the text: a link still works for a table someone took
// out of the Page, and one to a table that never existed says so. Access is the
// Page session's, as for the grid in the text.
//
// Browser history is openExpandedHistory's, as for a maximized view: Back
// closes it, and closing one a link opened leaves the reader on the Page.
import { Wordgard } from "wordgard/editor";
import { readFocusParam, readPageRoute, focusUrl } from "../shared/routes.ts";
import {
  openExpandedHistory,
  watchFocusHistory,
  type ExpandedHistoryHandle,
} from "./expanded-history.ts";
import { mount, type LiveTableHost } from "./LiveTable.tsx";

/** The address of table `tableId` in the document `href` shows. */
export function liveTableLink(href: string, tableId: string): string {
  const url = new URL(focusUrl(href, { kind: "table", id: tableId }), href);
  url.hash = "";
  for (const param of [...url.searchParams.keys()])
    if (param !== "table") url.searchParams.delete(param);
  return url.href;
}

type Shown = {
  tableId: string;
  dom: HTMLElement;
  history: ExpandedHistoryHandle;
  end: () => void;
};

/** What stays usable over an open table: messages about saving, and dialogs
 * the app opens above it. */
const OUTSIDE = ".status-stack, dialog, [popover], [role='dialog']";
/** A table's own Open button, where it stands in the text. */
const OPEN_BUTTON = ".live-table-open";
/** Table `tableId` where it stands in the text, if it does. */
const inText = (doc: Document, tableId: string) =>
  doc.querySelector<HTMLElement>(`.wordgard-live-table[data-table-id="${CSS.escape(tableId)}"]`);

type TableView = {
  open(tableId: string): void;
  /** Editors of the Page that hold the view. */
  editors: number;
  close(): void;
};
/** The view of each open Page, by its session. A Page draws one editor for each
 * of its blocks, and they share one view. */
const views = new WeakMap<object, TableView & { follow(): void }>();

/** Show table `tableId` on its own. Only an open Page can. */
export const openLiveTable = (session: object, tableId: string): void =>
  views.get(session)?.open(tableId);

/** Gives the Page `session` its table view while one of its editors is up. */
export function liveTableView(session: object, hostOf: (tableId: string) => LiveTableHost) {
  return Wordgard.Plugin.define((editor) => ({
    connect() {
      let view = views.get(session);
      if (!view) {
        views.set(session, (view = tableView(editor.dom.ownerDocument, hostOf)));
        view.editors++;
        view.follow();
      } else view.editors++;
    },
    disconnect() {
      const view = views.get(session);
      if (!view || --view.editors) return;
      views.delete(session);
      view.close();
    },
  }));
}

function tableView(
  doc: Document,
  hostOf: (tableId: string) => LiveTableHost,
): TableView & { follow(): void } {
  const win = doc.defaultView;
  let shown: Shown | null = null;

  const close = ({ unmounting = false } = {}) => {
    const was = shown;
    if (!was) return;
    shown = null;
    was.history.close({ unmounting });
    was.end();
  };

  const open = (tableId: string, fromUrl: boolean) => {
    if (shown?.tableId === tableId) return;
    close({ unmounting: true });
    const opener = doc.activeElement;
    const dom = doc.createElement("section");
    dom.className = "live-table-view";
    dom.tabIndex = -1;
    dom.setAttribute("role", "dialog");
    dom.setAttribute("aria-modal", "true");
    const bar = dom.appendChild(doc.createElement("header"));
    bar.className = "live-table-view-bar";
    const back = bar.appendChild(doc.createElement("button"));
    back.type = "button";
    back.className = "live-table-view-back";
    back.textContent =
      win && readPageRoute(win.location.href).kind === "project"
        ? "Back to Project"
        : "Back to Page";
    back.onclick = () => close();
    const title = bar.appendChild(doc.createElement("div"));
    title.className = "live-table-view-title";
    const controls = bar.appendChild(doc.createElement("div"));
    controls.className = "live-table-controls";
    const canvas = dom.appendChild(doc.createElement("div"));
    canvas.className = "live-table-canvas";
    const setTitle = (text: string) => {
      title.textContent = text || "Table";
      dom.setAttribute("aria-label", text || "Table");
    };
    setTitle("");

    // The grid takes the Escapes that are its own: an open cell, a menu, the
    // search field.
    dom.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if ((event.target as Element).closest?.("[popover]")) return;
      event.preventDefault();
      close();
    });
    const keepFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || dom.contains(target) || target.closest(OUTSIDE)) return;
      dom.focus({ preventScroll: true });
    };

    doc.body.append(dom);
    const grid = mount(canvas, {
      tableId,
      host: hostOf(tableId),
      controls,
      setTitle,
      link: () => liveTableLink(win?.location.href ?? "", tableId),
    });
    doc.addEventListener("focusin", keepFocus);
    dom.focus({ preventScroll: true });
    shown = {
      tableId,
      dom,
      history: openExpandedHistory({
        focus: { kind: "table", id: tableId },
        fromUrl,
        onClose: () => close(),
        win,
      }),
      end: () => {
        doc.removeEventListener("focusin", keepFocus);
        // Writes a cell still open.
        grid.destroy();
        dom.remove();
        const node = inText(doc, tableId);
        if (fromUrl) node?.scrollIntoView({ block: "center" });
        // The menu item that opened it is gone with its menu.
        const target =
          opener instanceof HTMLElement && opener !== doc.body && opener.isConnected
            ? opener
            : node?.querySelector<HTMLElement>(OPEN_BUTTON);
        target?.focus({ preventScroll: true });
      },
    };
  };

  const follow = () => {
    const focus = win && readFocusParam(win.location.href);
    if (focus?.kind === "table") open(focus.id, true);
  };

  const stopWatching = watchFocusHistory(doc.body, follow);
  return {
    editors: 0,
    follow,
    open: (tableId) => open(tableId, false),
    close() {
      stopWatching();
      close({ unmounting: true });
    },
  };
}
