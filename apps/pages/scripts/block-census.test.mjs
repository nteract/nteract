import test from "node:test";
import assert from "node:assert/strict";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { migrateCatalogIndex } from "../worker/catalog-index.ts";
import { reportBlockStats } from "../worker/block-stats.ts";
import { CENSUS_QUERY, censusFromRow, summarize } from "./block-census.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("the census reads each listed Page's row from the catalog D1", async (t) => {
  const db = sqliteD1(t).open();
  await migrateCatalogIndex(db);
  const env = { DB: db, PAGES_CATALOG_INDEX: "1" };
  const page = (n, state) =>
    db.sqlite
      .prepare(
        `INSERT INTO pages_catalog_pages (page_id, owner, title, title_search, state, created_at, updated_at)
        VALUES (?, 'user:test:owner', '', '', ?, '', '')`,
      )
      .run(id(n), state);
  page(1, "active");
  page(2, "trashed");
  page(3, "active");
  page(4, "deleted");
  const report = { blocks: 2, nodes_per_block: [1, 1], blank_blocks: 1, one_node_per_block: true };
  for (const n of [1, 2, 4])
    await reportBlockStats(env, {}, { pageId: id(n), report, contentUpdatedAt: null });

  const pages = db.rows(CENSUS_QUERY).map(censusFromRow);
  assert.deepEqual(
    pages.map((p) => [p.page_id, p.state, p.read]),
    [
      [id(1), "active", "ok"],
      [id(2), "trashed", "ok"],
      [id(3), "active", "no_row"],
    ],
  );
  assert.deepEqual(pages[0], {
    page_id: id(1),
    state: "active",
    read: "ok",
    stats_version: 1,
    ...report,
  });
});

test("summarize counts multi-block Pages and the blocks-per-Page distribution", () => {
  const page = (blocks, nodes, blank = 0) => ({
    page_id: id(blocks),
    state: "active",
    read: "ok",
    stats_version: 1,
    blocks,
    nodes_per_block: nodes,
    blank_blocks: blank,
    one_node_per_block: blocks > 1 && nodes.every((n) => n === 1),
  });
  const summary = summarize([
    page(1, [4]),
    page(2, [1, 1]),
    page(2, [3, 1], 1),
    page(10, Array(10).fill(2)),
    { page_id: id(99), state: "active", read: "no_row" },
  ]);
  assert.deepEqual(summary, {
    pages: 5,
    read: 4,
    unread: { no_row: 1 },
    by_state: { active: 5 },
    multi_block: 3,
    with_blank_block: 1,
    one_node_per_block: 1,
    blocks_per_page: { 1: 1, 2: 2, 10: 1 },
  });
});
