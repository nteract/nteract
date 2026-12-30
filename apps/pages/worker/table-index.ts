// The names of the live tables on each Page, kept in the catalog D1 table
// `pages_catalog_page_tables`, so a Project can list its tables without waking
// every table.
//
// A projection. The normative source is each table's own object: `places` and
// `meta.title` in its SQLite (table-store.ts). Only table-host.ts writes rows,
// from those two, and a Page's permanent deletion deletes the Page's rows
// (catalog-index.ts `tombstoneStatements`). A cleared table fills again as each
// live table is next used under a new PAGES_CATALOG_INDEX label.
//
// A row grants nothing. `attachTables` reads rows only for Pages a listing has
// already checked the caller can open, and whoever can open a Page can read the
// tables on it.
import { logFailure } from "./auth.ts";
import {
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  withTimeout,
  type CatalogEnv,
  type D1Database,
  type D1PreparedStatement,
  type RequestContext,
} from "./catalog-index.ts";

export type ListedTable = { table_id: string; title: string };

/** Run `statements` in one transaction. True once D1 holds them; false when the
 * index is off or the write failed, which is logged. Never rejects. */
async function write(
  env: CatalogEnv,
  ctx: RequestContext,
  statements: (db: D1Database) => D1PreparedStatement[],
): Promise<boolean> {
  if (catalogIndexEpoch(env) === null) return false;
  try {
    const db = await catalogIndexDatabase(env, ctx);
    await withTimeout(db.batch(statements(db)), catalogIndexTimeouts.write);
    return true;
  } catch (error) {
    logFailure(error, "table-index");
    return false;
  }
}

/** Make a table's rows say it is on `pageIds`, as `title`. An older report
 * changes no newer row, and a deleted Page takes none. */
export function reportTablePlaces(
  env: CatalogEnv,
  ctx: RequestContext,
  {
    tableId,
    title,
    pageIds,
    now = new Date().toISOString(),
  }: { tableId: string; title: string; pageIds: readonly string[]; now?: string },
): Promise<boolean> {
  if (!pageIds.length) return deleteTableIndex(env, ctx, tableId);
  const pages = JSON.stringify(pageIds);
  return write(env, ctx, (db) => [
    db
      .prepare(
        `DELETE FROM pages_catalog_page_tables
        WHERE table_id = ?1 AND updated_at <= ?2
          AND page_id NOT IN (SELECT value FROM json_each(?3))`,
      )
      .bind(tableId, now, pages),
    db
      .prepare(
        `INSERT INTO pages_catalog_page_tables (page_id, table_id, title, updated_at)
        SELECT place.value, ?1, ?2, ?3 FROM json_each(?4) AS place
        WHERE NOT EXISTS
          (SELECT 1 FROM pages_catalog_pages WHERE page_id = place.value AND state = 'deleted')
        ON CONFLICT (page_id, table_id) DO UPDATE SET
          title = excluded.title, updated_at = excluded.updated_at
        WHERE excluded.updated_at >= pages_catalog_page_tables.updated_at`,
      )
      .bind(tableId, title, now, pages),
  ]);
}

/** Delete the rows of a table that is gone for good. */
export function deleteTableIndex(
  env: CatalogEnv,
  ctx: RequestContext,
  tableId: string,
): Promise<boolean> {
  return write(env, ctx, (db) => [
    db.prepare("DELETE FROM pages_catalog_page_tables WHERE table_id = ?").bind(tableId),
  ]);
}

/** Set `tables` on each listed Page that has some, by title. `pages` must
 * already be checked against the caller's access. Best effort: a listing never
 * fails for want of table names. */
export async function attachTables(
  host: { env: CatalogEnv; ctx: RequestContext },
  pages: { page_id: string; tables?: ListedTable[] }[],
): Promise<void> {
  if (!pages.length || catalogIndexEpoch(host.env) === null) return;
  try {
    const read = async () => {
      const db = await catalogIndexDatabase(host.env, host.ctx);
      return db
        .prepare(
          `SELECT page_id, table_id, title FROM pages_catalog_page_tables
          WHERE page_id IN (SELECT value FROM json_each(?))
          ORDER BY title COLLATE NOCASE, table_id`,
        )
        .bind(JSON.stringify(pages.map((page) => page.page_id)))
        .all();
    };
    const { results = [] } = await withTimeout(read(), catalogIndexTimeouts.read);
    const listed = new Map<string, ListedTable[]>();
    for (const { page_id, table_id, title } of results as ({ page_id: string } & ListedTable)[]) {
      const tables = listed.get(page_id);
      if (tables) tables.push({ table_id, title });
      else listed.set(page_id, [{ table_id, title }]);
    }
    for (const page of pages) {
      const tables = listed.get(page.page_id);
      if (tables) page.tables = tables;
    }
  } catch (error) {
    logFailure(error, "table-index");
  }
}
