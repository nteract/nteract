// The Insert menu's live table. It is apart from the node's drawing
// (wordgard-live-tables.ts), which render pages load too and which calls
// nothing.
import { MAX_TABLES } from "../shared/live-tables.ts";
import { newRowId } from "./live-table-edit.ts";
import { tool } from "./request.ts";

type Call = (operation: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * Create a table on `pageId` for the person to fill in, and say its id. Its
 * document and its place in the Page's table list are the host's to make.
 *
 * A table outlives the node that placed it, so an insert taken back leaves one
 * behind. At the Page's table limit, a blank table that isn't `placed` in the
 * text is used again.
 */
export async function createLiveTable(
  pageId: string,
  placed: ReadonlySet<string> = new Set(),
  call: Call = tool,
): Promise<string> {
  const table_id = `table_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
  try {
    await call("write_table", {
      page_id: pageId,
      nonce: crypto.randomUUID(),
      table_id,
      columns: [
        { id: "name", name: "Name" },
        { id: "status", name: "Status", type: "tag" },
        { id: "notes", name: "Notes" },
      ],
      rows: [{ id: newRowId() }],
    });
    return table_id;
  } catch (error) {
    if ((error as { code?: unknown }).code !== "table_limit") throw error;
    const blank = await blankTable(pageId, placed, call);
    if (blank !== undefined) return blank;
    throw Error(
      `This Page has its ${MAX_TABLES} live tables. A table you removed from the text still counts.`,
      { cause: error },
    );
  }
}

/** A table of the Page that isn't in the text and holds nothing. */
async function blankTable(pageId: string, placed: ReadonlySet<string>, call: Call) {
  const { tables } = (await call("query_table", { page_id: pageId })) as {
    tables: { table_id: string; title?: string; rows: number }[];
  };
  for (const { table_id, title, rows } of tables) {
    if (placed.has(table_id) || title || rows > 1) continue;
    const read = (await call("query_table", { page_id: pageId, table_id })) as {
      rows: Record<string, unknown>[];
    };
    if (read.rows.every((row) => Object.keys(row).every((key) => key === "id"))) return table_id;
  }
  return undefined;
}
