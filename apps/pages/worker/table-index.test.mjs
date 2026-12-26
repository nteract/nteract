// The names of each Page's tables in the catalog index: what a Page host
// stores, when, and which listed Pages carry them.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.ts";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { migrateCatalogIndex, retirePageIndex } from "./catalog-index.ts";
import { historyFull } from "./plain-sync.ts";
import { attachTables, placedTables, reportPageTables } from "./table-index.ts";

const ctx = {};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const papers = { table_id: "papers", title: "Papers" };

async function catalog(t) {
  const db = sqliteD1(t).open();
  await migrateCatalogIndex(db);
  const env = { DB: db, PAGES_CATALOG_INDEX: "1" };
  const listed = async (...pages) => {
    const rows = pages.map((n) => ({ page_id: id(n) }));
    await attachTables({ env, ctx }, rows);
    return rows.map((row) => row.tables);
  };
  return { db, env, listed };
}

test("only the Pages asked about carry their tables, and the later report wins", async (t) => {
  const { env, listed } = await catalog(t);
  const report = (n, tables, now) => reportPageTables(env, ctx, { pageId: id(n), tables, now });
  await report(1, [papers], "2026-12-08T10:00:00.000Z");
  await report(2, [{ table_id: "secret", title: "Not asked about" }], "2026-12-08T10:00:00.000Z");
  assert.deepEqual(await listed(1, 3), [[papers], undefined]);
  await report(1, [], "2026-12-08T09:00:00.000Z");
  assert.deepEqual(await listed(1), [[papers]], "a delayed report keeps the newer one");
  await report(1, [], "2026-12-08T11:00:00.000Z");
  assert.deepEqual(await listed(1), [undefined]);
});

test("a deleted Page's names go, and a late report doesn't bring them back", async (t) => {
  const { db, env, listed } = await catalog(t);
  await reportPageTables(env, ctx, { pageId: id(1), tables: [papers] });
  await retirePageIndex(env, ctx, {
    pageId: id(1),
    owner: "user:test:owner",
    lifecycle: { state: "deleted", revision: 3 },
    deleted: true,
  });
  await reportPageTables(env, ctx, { pageId: id(1), tables: [papers] });
  assert.deepEqual(await listed(1), [undefined]);
  assert.deepEqual(db.rows("SELECT * FROM pages_catalog_page_tables"), []);
});

test("a listing without the index, or with a broken one, lists Pages without tables", async (t) => {
  const { db, env, listed } = await catalog(t);
  t.mock.method(console, "error", () => {});
  await reportPageTables(env, ctx, { pageId: id(1), tables: [papers] });
  const rows = [{ page_id: id(1) }];
  await attachTables({ env: { ...env, PAGES_CATALOG_INDEX: undefined }, ctx }, rows);
  assert.deepEqual(rows, [{ page_id: id(1) }]);
  db.sqlite.exec("UPDATE pages_catalog_page_tables SET tables = '{broken'");
  assert.deepEqual(await listed(1), [undefined]);
  db.sqlite.exec("DROP TABLE pages_catalog_page_tables");
  assert.deepEqual(await listed(1), [undefined]);
});

test("a Page lists the tables placed in its text, once each", () => {
  const place = (d, table_id) =>
    A.splitBlock(d, ["blocks", "a", "richText"], 0, {
      type: new A.ImmutableString("live-table"),
      parents: [],
      attrs: { table_id: new A.ImmutableString(table_id) },
      isEmbed: true,
    });
  const doc = A.change(A.from(createPageData({ pageId: id(1) })), (d) => {
    initializePage(d, "One.", "a");
    for (const table of ["runs", "papers", "gone", "runs"]) place(d, table);
  });
  const tables = { papers: "Papers", runs: "", unplaced: "Taken out" };
  assert.deepEqual(
    placedTables(doc, (table) => (Object.hasOwn(tables, table) ? tables[table] : undefined)),
    [{ table_id: "runs", title: "" }, papers],
  );
});

test("history past the limit is full only once folding can't help", () => {
  const limit = 1000;
  const full = (snapshot, chunks) => historyFull({ snapshot, total: snapshot + chunks }, limit);
  assert.deepEqual(
    [full(990, 9), full(960, 40), full(1000, 0), full(600, 500), full(949, 200), full(600, 1400)],
    [false, true, true, false, false, true],
  );
});
