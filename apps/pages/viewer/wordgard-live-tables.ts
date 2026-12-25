/**
 * Draws each live table node (model/wordgard-doc.ts PagesLiveTable) as its
 * table, and inserts a new one. The node stores only the table's id; the rows
 * are a host-written document (table-replicas.ts). Selecting the node and
 * pressing Backspace removes it from the Page; the table's document stays.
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
import { readTableNode } from "../shared/tables.ts";
import * as renderer from "./live-table.tsx";
import { Store, type ReadableStore } from "./store.ts";
import type { TableReplicas } from "./table-replicas.ts";
import { dataframeLifecycle } from "./wordgard-dataframes.ts";
import type { DataframeLifecycleHandle } from "./wordgard-dataframes.ts";
import { reportRendererUnavailable } from "./wordgard-widgets.ts";

type Tables = Pick<TableReplicas, "hold">;
type LiveTableValue = {
  tableId: string;
  pageId: string;
  tables: Tables | null;
  editable$: ReadableStore<boolean>;
};

const READ_ONLY = new Store(false);
const lifecycles = new WeakMap<Node, DataframeLifecycleHandle>();

const liveTable: Widget.Type<LiveTableValue> = Widget.define({
  eq: (a, b) => a.tableId === b.tableId && a.pageId === b.pageId && a.tables === b.tables,
  render({ tableId, pageId, tables, editable$ }) {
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
        attrs: { held: tables?.hold(tableId) ?? null, pageId, tableId, editable$ },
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
      (tag) =>
        Elt.mk("div", { class: "wordgard-live-table-node" }, [
          liveTable.of({
            tableId: readTableNode(tag.param)?.table_id ?? "",
            pageId,
            tables,
            editable$,
          }),
        ]),
      { atom: true },
    ),
  ];
}

/** The table each Page session has asked for and not placed yet. A Page holds
 * few tables, so trying again asks for the same one. */
const unplaced = new WeakMap<Tables, string>();
const CREATE_TRIES = 3;

/**
 * Create a table on the host, then place it at the selection. The host makes
 * the document first, so a node never names a table that failed to save.
 * Creating is idempotent, so a create whose answer was lost is sent again.
 */
export async function insertLiveTable(
  editor: import("wordgard/editor").Wordgard,
  tables: Tables | null | undefined,
): Promise<void> {
  if (!editor.editable || editor.state.selection instanceof GardSelection.Node) return;
  if (!tables) throw Error("This Page can't hold live tables.");
  const tableId =
    unplaced.get(tables) ??
    `table_${Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")}`;
  const held = tables.hold(tableId);
  if (!held) throw Error("This Page can't hold live tables.");
  // A second insert while this one waits asks for a table of its own.
  unplaced.delete(tables);
  const create = () =>
    held.edits.run({
      title: "Untitled table",
      columns: [
        { column_id: "name", name: "Name", type: "text" },
        { column_id: "status", name: "Status", type: "tag" },
        { column_id: "notes", name: "Notes", type: "markdown" },
      ],
      upsert_rows: [{ row_id: "row_1" }, { row_id: "row_2" }, { row_id: "row_3" }],
    });
  const keep = () => unplaced.set(tables, tableId);
  let outcome = await create();
  for (let tries = 1; outcome.status === "retryable" && tries < CREATE_TRIES; tries++) {
    await new Promise((done) => setTimeout(done, 500 * 2 ** tries));
    outcome = await create();
  }
  if (outcome.status !== "ok") {
    keep();
    throw Error("message" in outcome ? outcome.message : "The table couldn't be created.");
  }
  if (!editor.dom.isConnected || !editor.editable) keep();
  if (!editor.dom.isConnected) return;
  if (!editor.editable) throw Error("You can't edit this Page now, so the table wasn't placed.");
  const { from, to } = editor.state.selection;
  editor.dispatch({
    changes: ChangeSet.create(editor.state.doc, {
      from,
      to,
      fit: [PagesLiveTable.of({ table_id: tableId })],
    }),
    scrollIntoView: true,
    userEvent: "insert.table",
  });
}
