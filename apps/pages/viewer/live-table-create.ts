// The Insert menu's live table. It is apart from the node's drawing
// (wordgard-live-tables.ts), which render pages load too and which calls
// nothing.
import { newRowId } from "./live-table-edit.ts";
import { tool } from "./request.ts";

/** Create a table on `pageId` for the person to fill in, and say its id. Its
 * document and its place in the Page's table list are the host's to make. */
export async function createLiveTable(pageId: string, signal?: AbortSignal): Promise<string> {
  const table_id = `table_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
  await tool(
    "write_table",
    {
      page_id: pageId,
      nonce: crypto.randomUUID(),
      table_id,
      columns: [
        { id: "name", name: "Name" },
        { id: "status", name: "Status", type: "tag" },
        { id: "notes", name: "Notes" },
      ],
      rows: [{ id: newRowId() }],
    },
    signal && { signal },
  );
  return table_id;
}
