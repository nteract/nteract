// Draws each live table node (model/wordgard-doc.ts PagesLiveTable) as its
// grid. The node is an atomic leaf that stores only the table's id; the rows
// are the table's own document (table-replicas.ts), which the grid
// (LiveTable.tsx) reads and writes. Selecting the node and pressing Backspace
// removes it from the text; the table stays on the Page.
//
// The grid ships with the editor: its own chunk would split the code it
// shares into more files than _headers can name (scripts/viewer-chunks.mjs).
// It mounts, and holds the table's document, when the table comes near the
// viewport, under dataframeLifecycle's rules.
import { Decoration, KeyBinding, Widget } from "wordgard/editor";
import { Elt } from "wordgard/doc";
import { GardSelection } from "wordgard/state";
import type { Observable } from "rxjs";
import { PagesLiveTable } from "../model/wordgard-doc.ts";
import type { TableOp } from "../model/table-doc.ts";
import { readLiveTableNode } from "../shared/live-tables.ts";
import { mount, type LiveTableHost, type LiveTableMountOptions } from "./LiveTable.tsx";
import type { TableProjection } from "./table-replicas.ts";
import { applyWideAttribute, createWideToggle, widePreference } from "./wide-blocks.ts";
import {
  dataframeLifecycle,
  type DataframeLifecycleHandle,
  type ViewportObserve,
} from "./wordgard-dataframes.ts";
import { reportRendererUnavailable } from "./wordgard-widgets.ts";
import { diagramButton } from "./diagram-icons.ts";
import { liveTableLink, liveTableView, openLiveTable } from "./live-table-view.ts";

type Editor = import("wordgard/editor").Wordgard;

/** What the tables need of the Page session (session.ts PageSession). */
export type LiveTableSession = {
  tables: { hold(tableId: string): Observable<TableProjection> };
  changeTable(tableId: string, ops: readonly TableOp[]): unknown;
  canWrite: boolean;
  subscribe(listener: () => void): () => void;
};
type LiveTableValue = {
  tableId: string;
  pageId: string | null;
  eager: boolean;
  session: LiveTableSession | null;
  /** Whether a table here opens on its own, and has a link to that. */
  opens: boolean;
};

/** Whether `event` passed through an element matching `selector`. It reads the
 * event's path, not its target's parents: the grid redraws as it handles a
 * click, which can take the target out of the document. */
const through = (event: Event, selector: string): boolean =>
  event.composedPath().some((node) => node instanceof Element && node.matches(selector));

/** What inside the node's frame belongs to the grid. The rest of the title
 * row and the frame's edges select the node. */
const GRID = ".live-table-canvas, .wordgard-diagram-actions, .live-table-menu";
export const liveTableEventReachesEditor = (event: Event): boolean => !through(event, GRID);

/** Tables to read and not write, as on a render page. */
export const readOnlyTables = (tables: LiveTableSession["tables"]): LiveTableSession => ({
  tables,
  changeTable: () => {
    throw Error("This Page is read only");
  },
  canWrite: false,
  subscribe: () => () => {},
});

/** The Page session as one table's host. The document is held only once the
 * grid mounts, so a table no one scrolls to costs no lookup. */
export function liveTableHost(session: LiveTableSession, tableId: string): LiveTableHost {
  return {
    table$: session.tables.hold(tableId),
    change: (ops) => session.changeTable(tableId, ops),
    canWrite: () => session.canWrite,
    subscribe: (listener) => session.subscribe(listener),
  };
}

const wideKey = (tableId: string) => `live-table:${tableId}`;
/** The element the Page's wide layout sizes: the block in the text column,
 * which wraps the widget (`Elt.mk` below). */
const wideBlock = (dom: Element) => dom.closest(".wordgard-live-table-node");

function liveTableFrame(tableId: string, pageId: string | null) {
  const dom = document.createElement("section");
  dom.className = "wordgard-widget wordgard-live-table";
  dom.dataset.tableId = tableId;
  dom.setAttribute("aria-roledescription", "live table");
  const header = dom.appendChild(document.createElement("div"));
  header.className = "wordgard-dataframe-header";
  const caption = header.appendChild(document.createElement("div"));
  caption.className = "wordgard-dataframe-title";
  const setTitle = (title: string) => {
    dom.setAttribute("aria-label", title || "Table");
    caption.textContent = title || "Table";
    caption.classList.toggle("is-untitled", !title);
  };
  setTitle("");
  const actions = header.appendChild(document.createElement("div"));
  actions.className = "wordgard-diagram-actions";
  // React owns this element's children, and the wide toggle sits beside it.
  const controls = actions.appendChild(document.createElement("div"));
  controls.className = "live-table-controls";
  actions.append(
    createWideToggle({
      target: () => wideBlock(dom),
      pageId,
      blockKey: wideKey(tableId),
      defaultWide: false,
      noun: "table",
    }).button,
  );
  const body = dom.appendChild(document.createElement("div"));
  body.className = "wordgard-dataframe-body";
  const canvas = body.appendChild(document.createElement("div"));
  canvas.className = "live-table-canvas";
  const status = body.appendChild(document.createElement("p"));
  const announce = dom.appendChild(document.createElement("p"));
  announce.className = "sr-only";
  announce.setAttribute("role", "status");
  return { dom, canvas, status, announce, controls, setTitle };
}

/** Reports every table near the viewport at once. */
const alwaysNear: ViewportObserve = (_element, onChange) => {
  onChange(true);
  return () => {};
};

const mounted: WeakMap<Node, DataframeLifecycleHandle> = new WeakMap();

const liveTable: Widget.Type<LiveTableValue> = Widget.define({
  eq: (a, b) =>
    a.tableId === b.tableId &&
    a.pageId === b.pageId &&
    a.eager === b.eager &&
    a.opens === b.opens &&
    a.session === b.session,
  render({ tableId, pageId, eager, session, opens }, editor) {
    const { controls, setTitle, ...frame } = liveTableFrame(tableId, pageId);
    const onOpen = () => session && openLiveTable(session, tableId);
    if (opens) {
      const button = diagramButton(
        "Open table",
        "maximize",
        "live-table-open",
        frame.dom.ownerDocument,
      );
      button.onclick = onOpen;
      controls.parentElement!.append(button);
    }
    leaveGridOnEscape(editor, frame.dom);
    selectOnTap(editor, frame.dom);
    mounted.set(
      frame.dom,
      dataframeLifecycle<LiveTableMountOptions>({
        ...frame,
        load: async () => ({
          mount: (canvas) =>
            mount(canvas, {
              tableId,
              host: session && liveTableHost(session, tableId),
              controls,
              setTitle,
              ...(opens && { onOpen, link: () => liveTableLink(location.href, tableId) }),
            }),
        }),
        attrs: { tableId, host: null, controls, setTitle },
        onUnavailable: reportRendererUnavailable,
        ...(eager && { observe: alwaysNear }),
      }),
    );
    return frame.dom;
  },
  connect({ tableId, pageId }, dom) {
    // The toggle was made before the widget had a wrapper to mark.
    if (dom instanceof Element)
      applyWideAttribute(wideBlock(dom), widePreference(pageId, wideKey(tableId), false));
    mounted.get(dom)?.connect();
  },
  disconnect(_value, dom) {
    mounted.get(dom)?.disconnect();
  },
  propagateEvent: liveTableEventReachesEditor,
});

/**
 * Editor config that draws every live table node. Without a `session` the
 * table says it isn't on this Page. `opens` lets a table fill the window by
 * its own address (live-table-view.ts), as a Page editor does. `eager` mounts each grid at once rather
 * than near the viewport. An editor without this config draws the node's own
 * inert figure, as a card does.
 */
export function wordgardLiveTables({
  pageId = null,
  session = null,
  eager = false,
  opens = false,
}: {
  pageId?: string | null;
  session?: LiveTableSession | null;
  eager?: boolean;
  opens?: boolean;
} = {}) {
  return [
    ...(opens && session
      ? [liveTableView(session, (tableId) => liveTableHost(session, tableId))]
      : []),
    Decoration.Tag.shape(
      PagesLiveTable,
      // The wrapper takes selection attributes, so the grid keeps its place
      // in the DOM, and its focus, when the node is selected.
      (tag) =>
        Elt.mk("div", { class: "wordgard-live-table-node" }, [
          liveTable.of({
            tableId: readLiveTableNode(tag.param)?.table_id ?? "",
            pageId,
            eager,
            session,
            opens: opens && !!session,
          }),
        ]),
      { atom: true },
    ),
    KeyBinding.of({ key: "Enter", run: enterGrid }),
    KeyBinding.of({ key: "Escape", run: deselect }),
  ];
}

const selected = (editor: Editor): GardSelection.Node | null => {
  const { selection } = editor.state;
  return selection instanceof GardSelection.Node && selection.node.type === PagesLiveTable
    ? selection
    : null;
};

/** Enter on a selected table moves focus into its grid. */
function enterGrid(editor: Editor): boolean {
  const selection = selected(editor);
  if (!selection) return false;
  const dom = editor.nodeDOM(selection.from) as Element | null;
  dom?.querySelector?.<HTMLElement>(".live-table td[tabindex='0']")?.focus();
  return true;
}

/** Escape on a selected table puts the caret after it. */
function deselect(editor: Editor): boolean {
  const selection = selected(editor);
  if (!selection) return false;
  editor.dispatch({
    selection: (cx) =>
      selection.nextNormalCursor(cx, true) ?? GardSelection.near(cx, selection.from, -1),
  });
  return true;
}

function selectNode(editor: Editor, frame: HTMLElement, userEvent?: string) {
  const block = editor.nodeFromDOM(frame);
  if (!block || block.node.type !== PagesLiveTable) return false;
  editor.focus();
  editor.dispatch({
    selection: GardSelection.node(block.pos, block.node),
    ...(userEvent && { userEvent }),
  });
  return true;
}

/** An Escape the grid didn't take selects the table in the editor. */
function leaveGridOnEscape(editor: Editor, frame: HTMLElement) {
  frame.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (!through(event, ".live-table-canvas") || through(event, ".live-table-menu")) return;
    if (selectNode(editor, frame)) event.preventDefault();
  });
}

/** A tap on the title row selects the table, as a mouse press does
 * (wordgard-dataframes.ts selectOnTap). */
function selectOnTap(editor: Editor, frame: HTMLElement) {
  frame.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || through(event, GRID)) return;
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    const current = selected(editor);
    if (current && editor.nodeFromDOM(frame)?.pos === current.from) return;
    selectNode(editor, frame, "select.pointer");
  });
}
