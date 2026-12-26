/**
 * Draws each live table node (model/wordgard-doc.ts PagesLiveTable) as its
 * table, and inserts a new one. The node stores the table's id and how this
 * Page shows it; the rows are the table's own object's (table-replicas.ts).
 * Selecting the node and pressing Backspace removes it from the Page; the table
 * stays.
 *
 * The renderer (live-table.tsx) is part of the editor chunk, since nearly all it
 * imports already is and a chunk of its own would split that code into many.
 * It mounts near the viewport, under dataframeLifecycle's rules. An unconfirmed
 * edit lives with the session, not the widget, so redrawing or scrolling away
 * doesn't lose it.
 */
import { ChangeSet, Elt } from "wordgard/doc";
import { Decoration, Widget } from "wordgard/editor";
import { GardSelection } from "wordgard/state";
import { PagesLiveTable } from "../model/wordgard-doc.ts";
import { readTableNode, type TableView } from "../shared/tables.ts";
import * as renderer from "./live-table.tsx";
import { Store, type ReadableStore } from "./store.ts";
import { createTable } from "./table-client.ts";
import type { TableReplicas } from "./table-replicas.ts";
import { dataframeLifecycle } from "./wordgard-dataframes.ts";
import type { DataframeLifecycleHandle } from "./wordgard-dataframes.ts";
import { reportRendererUnavailable } from "./wordgard-widgets.ts";

type Tables = Pick<TableReplicas, "hold" | "pageId">;
type LiveTableValue = {
  tableId: string;
  view: TableView;
  pageId: string;
  tables: Tables | null;
  editable$: ReadableStore<boolean>;
};

const sameView = (a: TableView, b: TableView) =>
  a.sort === b.sort && a.find === b.find && a.layout === b.layout;

/** Store how this Page shows the table in its node, for everyone. */
function saveView(editor: import("wordgard/editor").Wordgard, dom: HTMLElement, view: TableView) {
  if (!editor.editable || editor.state.readOnly) return;
  const at = editor.posAtDOM(dom);
  let found: { from: number; to: number; attrs: Record<string, unknown> } | undefined;
  editor.state.doc.iterate(
    Math.max(0, at - 1),
    Math.min(editor.state.doc.length, at + 1),
    (node, from) => {
      if (node.type === PagesLiveTable && !found)
        found = {
          from,
          to: from + node.length,
          attrs: (node as import("wordgard/doc").Leaf).param as Record<string, unknown>,
        };
    },
  );
  if (!found) return;
  const { sort: _sort, find: _find, layout: _layout, ...kept } = found.attrs;
  editor.dispatch({
    changes: ChangeSet.create(editor.state.doc, {
      from: found.from,
      to: found.to,
      insert: [PagesLiveTable.of({ ...kept, ...view } as Parameters<typeof PagesLiveTable.of>[0])],
    }),
    userEvent: "input.table",
  });
}

const READ_ONLY = new Store(false);
const lifecycles = new WeakMap<Node, DataframeLifecycleHandle>();

const liveTable: Widget.Type<LiveTableValue> = Widget.define({
  eq: (a, b) =>
    a.tableId === b.tableId &&
    a.pageId === b.pageId &&
    a.tables === b.tables &&
    sameView(a.view, b.view),
  render({ tableId, view, pageId, tables, editable$ }, editor) {
    const dom = document.createElement("section");
    dom.className = "wordgard-widget wordgard-live-table";
    dom.dataset.tableId = tableId;
    dom.contentEditable = "false";
    const canvas = dom.appendChild(document.createElement("div"));
    canvas.className = "wordgard-live-table-canvas";
    const status = dom.appendChild(document.createElement("p"));
    status.className = "live-table-status";
    const announce = dom.appendChild(document.createElement("p"));
    announce.className = "sr-only";
    announce.setAttribute("role", "status");
    lifecycles.set(
      dom,
      dataframeLifecycle({
        dom,
        canvas,
        status,
        announce,
        attrs: {
          held: tables?.hold(tableId) ?? null,
          pageId,
          tableId,
          editable$,
          view,
          onSaveView: (next: TableView) => saveView(editor, dom, next),
        },
        load: async () => renderer,
        onUnavailable: reportRendererUnavailable,
      }),
    );
    return dom;
  },
  connect(_value, dom) {
    lifecycles.get(dom)?.connect();
  },
  disconnect(_value, dom) {
    lifecycles.get(dom)?.disconnect();
  },
  // The table's own controls and editors take every event inside it.
  propagateEvent: (event) =>
    !(event.target as { closest?: (selector: string) => Element | null } | null)?.closest?.(
      ".wordgard-live-table-canvas",
    ),
});

/** Editor config that draws every live table node. Without `tables` each says
 * it isn't on this Page. */
export function wordgardLiveTables({
  pageId,
  tables = null,
  editable$ = READ_ONLY,
}: {
  pageId: string;
  tables?: Tables | null;
  /** Whether this person may edit now. An open table follows it. */
  editable$?: ReadableStore<boolean>;
}) {
  return [
    Decoration.Tag.shape(
      PagesLiveTable,
      (tag) => {
        const { table_id: tableId = "", ...view } = readTableNode(tag.param) ?? {};
        return Elt.mk("div", { class: "wordgard-live-table-node" }, [
          liveTable.of({ tableId, view, pageId, tables, editable$ }),
        ]);
      },
      { atom: true },
    ),
  ];
}

/** The create each Page session has sent and not placed: its nonce, so the next
 * insert asks for the same table before a new one. */
const unplaced = new WeakMap<Tables, string[]>();
const CREATE_TRIES = 3;

/**
 * Make a table, then place it at the selection. The object is made first, so a
 * node never names a table that failed to save. A create whose answer was lost
 * is sent again under its nonce, and finds the table the first one made.
 */
export async function insertLiveTable(
  editor: import("wordgard/editor").Wordgard,
  tables: Tables | null | undefined,
  create: typeof createTable = createTable,
): Promise<void> {
  if (!editor.editable || editor.state.selection instanceof GardSelection.Node) return;
  if (!tables?.pageId) throw Error("This Page can't hold live tables.");
  const waiting = unplaced.get(tables) ?? [];
  unplaced.set(tables, waiting);
  const nonce = waiting.pop() ?? crypto.randomUUID();
  let made: { table_id: string } | undefined;
  for (let tries = 1; !made; tries++)
    try {
      made = await create(tables.pageId, nonce, {
        title: "Untitled table",
        columns: [
          { column_id: "name", name: "Name", type: "text" },
          { column_id: "status", name: "Status", type: "tag" },
          { column_id: "notes", name: "Notes", type: "markdown" },
        ],
        upsert_rows: [{ row_id: "row_1" }, { row_id: "row_2" }, { row_id: "row_3" }],
      });
    } catch (error) {
      const { status } = error as { status?: number };
      if (tries >= CREATE_TRIES || !(status === undefined || status === 429 || status >= 500)) {
        waiting.push(nonce);
        throw error;
      }
      await new Promise((done) => setTimeout(done, 500 * 2 ** tries));
    }
  if (!editor.dom.isConnected || !editor.editable) waiting.push(nonce);
  if (!editor.dom.isConnected) return;
  if (!editor.editable) throw Error("You can't edit this Page now, so the table wasn't placed.");
  const { from, to } = editor.state.selection;
  editor.dispatch({
    changes: ChangeSet.create(editor.state.doc, {
      from,
      to,
      fit: [PagesLiveTable.of({ table_id: made.table_id })],
    }),
    scrollIntoView: true,
    userEvent: "insert.table",
  });
}
