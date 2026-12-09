// Block stats: how each Page document is split into storage blocks, kept in
// the catalog D1 table `pages_catalog_page_blocks` so an operator can read a
// deployment's census with D1 access alone (scripts/block-census.ts).
//
// Provenance. The table is a projection: each Page host computes its row from
// its own document (model/block-stats.ts) and nothing else writes it. It can
// be cleared and rebuilt. It holds counts only, never titles, text or node ids.
//
// When rows are written:
// - A Page host writes its row when it reports a content time (index.ts
//   `reportContent`), so an edited Page is at most one content-activity
//   window behind.
// - The hourly cron backfills Pages with no row, or a row from an older
//   BLOCK_STATS_VERSION: at most `blockStatsBounds.backfillPages` Page hosts
//   per run, `concurrency` at a time, each asked through the host-only
//   `/internal/block-stats` route. Each run wakes that many hosts at most, so a
//   deployment of N Pages is covered in about N / backfillPages hours.
// - A permanent deletion deletes the row with the Page's index rows
//   (catalog-index.ts `tombstoneStatements`).
//
// `PAGES_BLOCK_STATS=false` (or `0`, `off`, `no`) turns off the writes and the
// backfill. The table needs the catalog index (`PAGES_CATALOG_INDEX`).
import type { BlockReport } from "../model/block-stats.ts";
import { boundedMap } from "./bounded-map.ts";
import {
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  withTimeout,
  type CatalogEnv,
  type D1Database,
  type RequestContext,
} from "./catalog-index.ts";

/** Raise when the report's meaning changes; the backfill rewrites older rows. */
export const BLOCK_STATS_VERSION = 1;

/** Mutable so tests can change them; production uses these bounds. */
export const blockStatsBounds = {
  /** Page hosts one cron run asks for a row. */
  backfillPages: 24,
  concurrency: 4,
  /** Per-block counts kept in a row; `blocks` still counts every block. */
  nodesPerBlock: 1000,
  hostMs: 10_000,
};

export const BLOCK_STATS_ROUTE = "/internal/block-stats";

const OFF_VALUES = new Set(["false", "0", "off", "no"]);

type PageStub = { fetch(request: Request): Promise<Response> };
export type BlockStatsEnv = CatalogEnv & {
  PAGES_BLOCK_STATS?: unknown;
  PAGES?: { getByName(name: string): PageStub };
};

export function blockStatsEnabled(env: BlockStatsEnv | null | undefined): boolean {
  if (!env || catalogIndexEpoch(env) === null) return false;
  return !OFF_VALUES.has(
    String(env.PAGES_BLOCK_STATS ?? "")
      .trim()
      .toLowerCase(),
  );
}

/**
 * Upsert one Page's row. A row from a newer stats version, or with a later
 * content time, wins: a delayed write never replaces a newer count.
 */
export function blockStatsStatement(
  db: D1Database,
  {
    pageId,
    report,
    contentUpdatedAt,
    now = new Date().toISOString(),
  }: { pageId: string; report: BlockReport; contentUpdatedAt: string | null; now?: string },
) {
  const nodes = report.nodes_per_block;
  return db
    .prepare(
      `INSERT INTO pages_catalog_page_blocks
        (page_id, stats_version, content_updated_at, blocks, nodes, max_block_nodes,
          blank_blocks, one_node_per_block, nodes_per_block, updated_at)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
      WHERE EXISTS (SELECT 1 FROM pages_catalog_pages WHERE page_id = ?1 AND state != 'deleted')
      ON CONFLICT (page_id) DO UPDATE SET
        stats_version = excluded.stats_version,
        content_updated_at = excluded.content_updated_at,
        blocks = excluded.blocks,
        nodes = excluded.nodes,
        max_block_nodes = excluded.max_block_nodes,
        blank_blocks = excluded.blank_blocks,
        one_node_per_block = excluded.one_node_per_block,
        nodes_per_block = excluded.nodes_per_block,
        updated_at = excluded.updated_at
      WHERE excluded.stats_version > pages_catalog_page_blocks.stats_version
        OR (excluded.stats_version = pages_catalog_page_blocks.stats_version
          AND excluded.content_updated_at >= pages_catalog_page_blocks.content_updated_at)`,
    )
    .bind(
      pageId,
      BLOCK_STATS_VERSION,
      contentUpdatedAt ?? "",
      report.blocks,
      nodes.reduce((sum, n) => sum + n, 0),
      nodes.reduce((max, n) => Math.max(max, n), 0),
      report.blank_blocks,
      report.one_node_per_block ? 1 : 0,
      JSON.stringify(nodes.slice(0, blockStatsBounds.nodesPerBlock)),
      now,
    );
}

export async function reportBlockStats(
  env: BlockStatsEnv,
  ctx: RequestContext,
  row: { pageId: string; report: BlockReport; contentUpdatedAt: string | null },
): Promise<void> {
  if (!blockStatsEnabled(env)) return;
  const db = await catalogIndexDatabase(env, ctx);
  await withTimeout(blockStatsStatement(db, row).run(), catalogIndexTimeouts.write);
}

/**
 * One cron run: ask up to `backfillPages` active Pages without a current row
 * to write theirs. Pages are picked at random, so a Page whose host keeps
 * failing doesn't hold back the rest. Returns the Pages asked and how many
 * answered with a row.
 */
export async function runBlockStatsBackfill(
  env: BlockStatsEnv,
  ctx: RequestContext = {},
): Promise<{ asked: number; written: number }> {
  if (!blockStatsEnabled(env) || !env.PAGES) return { asked: 0, written: 0 };
  const pages = env.PAGES;
  const db = await catalogIndexDatabase(env, ctx);
  const { results = [] } = await withTimeout(
    db
      .prepare(
        `SELECT p.page_id AS page_id FROM pages_catalog_pages p
        LEFT JOIN pages_catalog_page_blocks b ON b.page_id = p.page_id
        WHERE p.state = 'active' AND p.kind = 'page'
          AND (b.page_id IS NULL OR b.stats_version < ?)
        ORDER BY random() LIMIT ?`,
      )
      .bind(BLOCK_STATS_VERSION, blockStatsBounds.backfillPages)
      .all(),
    catalogIndexTimeouts.read,
  );
  const ids = (results as Array<{ page_id: string }>).map((row) => row.page_id);
  const answers = await boundedMap(ids, blockStatsBounds.concurrency, async (pageId) => {
    try {
      const response = await withTimeout(
        pages
          .getByName(pageId)
          .fetch(new Request(`https://pages.internal${BLOCK_STATS_ROUTE}`, { method: "POST" })),
        blockStatsBounds.hostMs,
        "Block stats request timed out",
      );
      if (!response.ok) return false;
      const body = (await response.json()) as { outcome?: string };
      return body.outcome === "written";
    } catch {
      return false;
    }
  });
  return { asked: ids.length, written: answers.filter(Boolean).length };
}
