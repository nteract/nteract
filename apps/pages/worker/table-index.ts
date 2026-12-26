// The names of each Page's live tables, kept in the catalog D1 table
// `pages_catalog_page_tables`, so a Project can list its tables without waking
// every Page host.
//
// A projection: each Page host computes its row from its own documents and
// nothing else writes it. It holds the tables placed in the Page's text, in the
// order they stand there. A table taken out of the text stays on the Page and
// leaves the row.
//
// A host writes its row beside a content flush (page-host.ts `reportContent`)
// and when it loads, each only when the names differ from the ones it last
// stored. A permanent deletion deletes the row with the Page's index rows.
//
// The row grants nothing. `attachTables` reads rows only for Pages a listing
// has already checked the caller can open.
import * as A from "@automerge/automerge/slim";
import { markerType } from "../model/node-registry.ts";
import { orderedBlockIds } from "../model/order.ts";
import { LIVE_TABLE_BLOCK, validTableId } from "../shared/live-tables.ts";
import type { PageDoc } from "../types/pages.d.ts";
import {
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  withTimeout,
  type CatalogEnv,
  type D1Database,
  type RequestContext,
} from "./catalog-index.ts";
import { logFailure } from "./auth.ts";

export type ListedTable = { table_id: string; title: string };

/** Where a host keeps the names it last stored in D1. */
export const TABLE_INDEX_KEY = "host/table-index";

/** The tables placed in a Page's text, by first place, with their titles.
 * `titleOf` answers undefined for a table the Page doesn't have. */
export function placedTables(
  doc: A.Doc<PageDoc>,
  titleOf: (tableId: string) => string | undefined,
): ListedTable[] {
  const listed = new Map<string, ListedTable>();
  for (const id of orderedBlockIds(doc))
    for (const span of A.spans(doc, ["blocks", id, "richText"])) {
      if (span.type !== "block" || markerType(span.value) !== LIVE_TABLE_BLOCK) continue;
      const attrs = span.value?.attrs as Record<string, unknown> | undefined;
      const tableId = String(attrs?.table_id ?? "");
      if (listed.has(tableId) || !validTableId(tableId)) continue;
      const title = titleOf(tableId);
      if (title !== undefined) listed.set(tableId, { table_id: tableId, title });
    }
  return [...listed.values()];
}

/** Whether `patches` place a table in the text. It reads only the patches, so
 * it costs nothing as a person types. */
export const placesTable = (patches: readonly { action: string; value?: unknown }[]): boolean =>
  patches.some(({ action, value }) => action === "put" && String(value) === LIVE_TABLE_BLOCK);

/** Store one Page's names. The later of two reports wins, and a deleted Page
 * takes none. */
export async function reportPageTables(
  env: CatalogEnv,
  ctx: RequestContext,
  {
    pageId,
    tables,
    now = new Date().toISOString(),
  }: { pageId: string; tables: readonly ListedTable[]; now?: string },
): Promise<void> {
  const db = await catalogIndexDatabase(env, ctx);
  await withTimeout(
    db
      .prepare(
        `INSERT INTO pages_catalog_page_tables (page_id, tables, updated_at)
        SELECT ?1, ?2, ?3
        WHERE NOT EXISTS
          (SELECT 1 FROM pages_catalog_pages WHERE page_id = ?1 AND state = 'deleted')
        ON CONFLICT (page_id) DO UPDATE SET
          tables = excluded.tables, updated_at = excluded.updated_at
        WHERE excluded.updated_at >= pages_catalog_page_tables.updated_at`,
      )
      .bind(pageId, JSON.stringify(tables), now)
      .run(),
    catalogIndexTimeouts.write,
  );
}

const listedTables = (value: unknown): ListedTable[] => {
  try {
    const rows: unknown = JSON.parse(String(value));
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row: Partial<ListedTable> | null) =>
      validTableId(row?.table_id) && typeof row.title === "string"
        ? [{ table_id: row.table_id, title: row.title }]
        : [],
    );
  } catch {
    return [];
  }
};

async function readPageTables(
  db: D1Database,
  pageIds: readonly string[],
): Promise<Map<string, ListedTable[]>> {
  const { results = [] } = await withTimeout(
    db
      .prepare(
        `SELECT page_id, tables FROM pages_catalog_page_tables
        WHERE page_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(pageIds))
      .all(),
    catalogIndexTimeouts.read,
  );
  return new Map(
    (results as { page_id: string; tables: unknown }[]).map((row) => [
      row.page_id,
      listedTables(row.tables),
    ]),
  );
}

/** Set `tables` on each listed Page that has some. `pages` must already be
 * checked against the caller's access. Best effort: a listing never fails for
 * want of table names. */
export async function attachTables(
  host: { env: CatalogEnv; ctx: RequestContext },
  pages: { page_id: string; tables?: ListedTable[] }[],
): Promise<void> {
  if (!pages.length || catalogIndexEpoch(host.env) === null) return;
  try {
    const db = await catalogIndexDatabase(host.env, host.ctx);
    const tables = await readPageTables(
      db,
      pages.map((page) => page.page_id),
    );
    for (const page of pages) {
      const listed = tables.get(page.page_id);
      if (listed?.length) page.tables = listed;
    }
  } catch (error) {
    logFailure(error, "table-index");
  }
}
