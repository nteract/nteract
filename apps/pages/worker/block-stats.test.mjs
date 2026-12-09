import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { migrateCatalogIndex, retirePageIndex } from "./catalog-index.ts";
import {
  BLOCK_STATS_ROUTE,
  BLOCK_STATS_VERSION,
  blockStatsBounds,
  blockStatsStatement,
  reportBlockStats,
  runBlockStatsBackfill,
} from "./block-stats.ts";

const testCtx = {};
const owner = "user:test:owner";
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const report = (blocks) => ({
  blocks,
  nodes_per_block: Array(blocks).fill(2),
  blank_blocks: 0,
  one_node_per_block: false,
});

async function catalog(t, extra = {}) {
  const db = sqliteD1(t).open();
  await migrateCatalogIndex(db);
  const env = { DB: db, PAGES_CATALOG_INDEX: "1", ...extra };
  const addPage = (n, state = "active") =>
    db.sqlite
      .prepare(
        `INSERT INTO pages_catalog_pages (page_id, owner, title, title_search, state, created_at, updated_at)
        VALUES (?, ?, '', '', ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run(id(n), owner, state);
  const row = (n) => db.rows("SELECT * FROM pages_catalog_page_blocks WHERE page_id = ?", id(n))[0];
  return { db, env, addPage, row };
}

test("a later content time replaces a row and an earlier one does not", async (t) => {
  const { env, addPage, row } = await catalog(t);
  addPage(1);
  const write = (blocks, contentUpdatedAt) =>
    reportBlockStats(env, testCtx, { pageId: id(1), report: report(blocks), contentUpdatedAt });
  await write(2, "2026-12-08T10:00:00.000Z");
  assert.equal(row(1).blocks, 2);
  assert.equal(row(1).nodes, 4);
  assert.equal(row(1).max_block_nodes, 2);
  assert.equal(row(1).nodes_per_block, "[2,2]");
  await write(3, "2026-12-08T09:00:00.000Z");
  assert.equal(row(1).blocks, 2, "a delayed write keeps the newer row");
  await write(4, "2026-12-08T11:00:00.000Z");
  assert.equal(row(1).blocks, 4);
});

test("a newer stats version replaces a row whatever its content time", async (t) => {
  const { db, env, addPage, row } = await catalog(t);
  addPage(1);
  await reportBlockStats(env, testCtx, {
    pageId: id(1),
    report: report(2),
    contentUpdatedAt: "2026-12-08T10:00:00.000Z",
  });
  db.sqlite.exec(`UPDATE pages_catalog_page_blocks SET stats_version = ${BLOCK_STATS_VERSION - 1}`);
  await blockStatsStatement(db, {
    pageId: id(1),
    report: report(5),
    contentUpdatedAt: null,
  }).run();
  assert.equal(row(1).blocks, 5);
  assert.equal(row(1).stats_version, BLOCK_STATS_VERSION);

  // A row from a newer build keeps it against this build, even at a later time.
  db.sqlite.exec(`UPDATE pages_catalog_page_blocks SET stats_version = ${BLOCK_STATS_VERSION + 1}`);
  await reportBlockStats(env, testCtx, {
    pageId: id(1),
    report: report(7),
    contentUpdatedAt: "2026-12-09T00:00:00.000Z",
  });
  assert.equal(row(1).blocks, 5);
  assert.equal(row(1).stats_version, BLOCK_STATS_VERSION + 1);
});

test("no row is written for a deleted or unlisted Page", async (t) => {
  const { env, addPage, row } = await catalog(t);
  addPage(1, "deleted");
  for (const n of [1, 2])
    await reportBlockStats(env, testCtx, {
      pageId: id(n),
      report: report(2),
      contentUpdatedAt: null,
    });
  assert.equal(row(1), undefined, "a write that lands after the tombstone");
  assert.equal(row(2), undefined, "a Page the catalog does not list");
});

test("the backfill asks a bounded number of active Pages without a current row", async (t) => {
  const asked = [];
  const pages = {
    getByName: (pageId) => ({
      async fetch(request) {
        assert.equal(new URL(request.url).pathname, BLOCK_STATS_ROUTE);
        assert.equal(request.headers.has("authorization"), false);
        asked.push(pageId);
        if (pageId === id(2)) return new Response("down", { status: 503 });
        await reportBlockStats(env, testCtx, {
          pageId,
          report: report(1),
          contentUpdatedAt: null,
        });
        return Response.json({ outcome: "written" });
      },
    }),
  };
  const { env, addPage } = await catalog(t, { PAGES: pages });
  for (const n of [1, 2, 3, 4]) addPage(n);
  addPage(5, "trashed");
  addPage(6);
  await reportBlockStats(env, testCtx, {
    pageId: id(6),
    report: report(1),
    contentUpdatedAt: null,
  });

  const bound = blockStatsBounds.backfillPages;
  blockStatsBounds.backfillPages = 3;
  t.after(() => (blockStatsBounds.backfillPages = bound));
  const first = await runBlockStatsBackfill(env, testCtx);
  assert.equal(first.asked, 3);
  assert.ok(asked.every((pageId) => [1, 2, 3, 4].map(id).includes(pageId)));
  assert.equal(first.written, asked.includes(id(2)) ? 2 : 3);

  // Later runs reach the rest; the failing host is asked again.
  for (let run = 0; run < 10; run++) await runBlockStatsBackfill(env, testCtx);
  assert.deepEqual(new Set(asked), new Set([1, 2, 3, 4].map(id)));
});

test("PAGES_BLOCK_STATS=false writes no row and asks no Page", async (t) => {
  const { env, addPage, row } = await catalog(t, {
    PAGES_BLOCK_STATS: "false",
    PAGES: { getByName: () => assert.fail("no Page is asked") },
  });
  addPage(1);
  await reportBlockStats(env, testCtx, {
    pageId: id(1),
    report: report(2),
    contentUpdatedAt: null,
  });
  assert.equal(row(1), undefined);
  assert.deepEqual(await runBlockStatsBackfill(env, testCtx), { asked: 0, written: 0 });
});

test("a permanent deletion deletes the Page's row", async (t) => {
  const { env, addPage, row } = await catalog(t);
  addPage(1);
  await reportBlockStats(env, testCtx, {
    pageId: id(1),
    report: report(2),
    contentUpdatedAt: null,
  });
  await retirePageIndex(env, testCtx, { pageId: id(1), owner, deleted: true });
  assert.equal(row(1), undefined);
});
