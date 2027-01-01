// The names of the live tables on each Page in the catalog index: what a report
// writes and removes, which listed Pages carry them, and that a table's object
// reports each change without its answer depending on D1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { migrateCatalogIndex, retirePageIndex } from "./catalog-index.ts";
import { tableWorld } from "./table-fixture.mjs";
import { attachTables, deleteTableIndex, reportTablePlaces } from "./table-index.ts";

const ctx = {};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const RUNS = `tbl_${"1".repeat(32)}`;
const PAPERS = `tbl_${"2".repeat(32)}`;
const at = (hour) => `2026-12-08T${String(hour).padStart(2, "0")}:00:00.000Z`;
/** The Project every Page here is in. */
const LAB = "prj_00000000-0000-4000-8000-000000000001";
const inLab = (home) => home === LAB;
const ROWS = "SELECT page_id, table_id, title FROM pages_catalog_page_tables ORDER BY 1, 2";

async function catalog(t) {
  const db = sqliteD1(t).open();
  await migrateCatalogIndex(db);
  const env = { DB: db, PAGES_CATALOG_INDEX: "1" };
  const report = (tableId, title, pages, now) =>
    reportTablePlaces(env, ctx, { tableId, title, home: LAB, pageIds: pages.map(id), now });
  /** `[page number, titles]` for each Page a listing of `pages` gives tables. */
  const listed = async (...pages) => {
    const rows = pages.map((n) => ({ n, page_id: id(n) }));
    await attachTables({ env, ctx }, inLab, rows);
    return rows.flatMap(({ n, tables }) => (tables ? [[n, tables.map((x) => x.title)]] : []));
  };
  return { db, env, report, listed };
}

test("a table is on each of its Pages, and only the Pages asked about carry it", async (t) => {
  const { env, report, listed } = await catalog(t);
  assert.equal(await report(RUNS, "Runs", [1, 2], at(10)), true);
  await report(PAPERS, "papers", [1, 4], at(10));
  assert.deepEqual(await listed(1, 2, 3), [
    [1, ["papers", "Runs"]],
    [2, ["Runs"]],
  ]);
  const [row] = [{ page_id: id(2) }];
  await attachTables({ env, ctx }, inLab, [row]);
  assert.deepEqual(row.tables, [{ table_id: RUNS, title: "Runs" }]);
});

test("a rename, a removal and a deletion each leave only what is so", async (t) => {
  const { db, env, report, listed } = await catalog(t);
  await report(PAPERS, "Papers", [1], at(9));
  await report(RUNS, "Runs", [1, 2], at(10));
  await report(RUNS, "Eval runs", [2, 3], at(11));
  assert.deepEqual(await listed(1, 2, 3), [
    [1, ["Papers"]],
    [2, ["Eval runs"]],
    [3, ["Eval runs"]],
  ]);
  await report(RUNS, "Runs", [2], at(10));
  assert.deepEqual(
    await listed(2, 3),
    [
      [2, ["Eval runs"]],
      [3, ["Eval runs"]],
    ],
    "a delayed report changes nothing newer",
  );
  await report(RUNS, "Eval runs", [], at(12));
  assert.deepEqual(await listed(1, 2, 3), [[1, ["Papers"]]]);
  assert.equal(await deleteTableIndex(env, ctx, PAPERS), true);
  assert.deepEqual(db.rows(ROWS), []);
});

test("a deleted Page's rows go, and a late report doesn't bring them back", async (t) => {
  const { db, env, report } = await catalog(t);
  await report(RUNS, "Runs", [1, 2]);
  await retirePageIndex(env, ctx, {
    pageId: id(1),
    owner: "user:test:owner",
    lifecycle: { state: "deleted", revision: 3 },
    deleted: true,
  });
  const left = [{ page_id: id(2), table_id: RUNS, title: "Runs" }];
  assert.deepEqual(db.rows(ROWS), left);
  await report(RUNS, "Runs", [1, 2]);
  assert.deepEqual(db.rows(ROWS), left);
});

test("without the index, or with a broken one, nothing fails", async (t) => {
  const { db, env, report, listed } = await catalog(t);
  t.mock.method(console, "error", () => {});
  await report(RUNS, "Runs", [1]);
  const off = { ...env, PAGES_CATALOG_INDEX: undefined };
  const rows = [{ page_id: id(1) }];
  await attachTables({ env: off, ctx }, inLab, rows);
  assert.deepEqual(rows, [{ page_id: id(1) }]);
  assert.equal(await deleteTableIndex(off, ctx, RUNS), false);
  db.sqlite.exec("DROP TABLE pages_catalog_page_tables");
  assert.deepEqual(await listed(1), []);
  assert.equal(await report(RUNS, "Runs", [1]), false);
});

/** A Project with two Pages, and what its listing says of their tables. */
async function project(t) {
  const w = await tableWorld(t);
  const made = await w.call("owner", "create_project", { title: "Lab", nonce: w.key() });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const project_id = made.body.project_id;
  const [a, b] = [
    await w.page("A", "owner", { project_id }),
    await w.page("B", "owner", { project_id }),
  ];
  const tables = async (args = { project_id }) => {
    await w.settle();
    const { status, body } = await w.call("owner", "list_pages", args);
    assert.equal(status, 200, JSON.stringify(body));
    return Object.fromEntries(
      body.pages.flatMap((page) =>
        page.tables ? [[page.title, page.tables.map(({ title }) => title)]] : [],
      ),
    );
  };
  return { w, a, b, project_id, tables };
}

test("a Project's listing follows its tables as they are made, placed, renamed and deleted", async (t) => {
  const { w, a, b, tables } = await project(t);
  const runs = await w.makeOk("owner", a);
  // The Project's own content is no Page of it, so its row names no Page here.
  assert.equal(w.db.rows(ROWS).length, 2);
  assert.deepEqual(await tables(), { A: ["Runs"] });
  assert.deepEqual(await tables({}), {}, "only a Project's listing names tables");
  assert.equal((await w.insert("owner", b, runs)).status, 200);
  assert.deepEqual(await tables(), { A: ["Runs"], B: ["Runs"] });
  assert.equal((await w.edit("owner", runs, { title: "Eval runs" })).status, 200);
  assert.deepEqual(await tables(), { A: ["Eval runs"], B: ["Eval runs"] });
  const off = await w.api("owner", `/${runs}/place`, { on: a, remove: true });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(await tables(), { B: ["Eval runs"] });
  assert.equal((await w.remove("owner", runs)).status, 200);
  assert.deepEqual(await tables(), {});
  assert.deepEqual(w.db.rows(ROWS), []);
});

test("a Page's permanent deletion takes its rows, and the Project keeps its tables", async (t) => {
  const { w, a, b, tables } = await project(t);
  const both = await w.makeOk("owner", a, { title: "Both" });
  await w.makeOk("owner", a, { title: "Only A" });
  await w.insert("owner", b, both);
  assert.deepEqual(await tables(), { A: ["Both", "Only A"], B: ["Both"] });
  await w.trash(a);
  assert.equal((await w.purge(a)).status, 200);
  assert.deepEqual(await tables(), { B: ["Both"] });
  assert.deepEqual(
    w.db.rows(ROWS).filter(({ page_id }) => page_id === b),
    [{ page_id: b, table_id: both, title: "Both" }],
  );
  assert.ok(w.db.rows(ROWS).every(({ page_id }) => page_id !== a));
});

test("an edit and a deletion land while D1 is down, and the alarm reports them", async (t) => {
  const { w, a, tables } = await project(t);
  t.mock.method(console, "error", () => {});
  const runs = await w.makeOk("owner", a);
  assert.deepEqual(await tables(), { A: ["Runs"] });
  const { storage } = w.objects.get(runs);
  assert.equal(storage.alarmAt, null);
  const batch = w.db.batch;
  const down = async (work) => {
    w.db.batch = async () => {
      throw new Error("injected D1 outage");
    };
    assert.equal((await work()).status, 200);
    await w.settle();
    w.db.batch = batch;
    assert.notEqual(storage.alarmAt, null);
  };
  await down(() => w.edit("owner", runs, { title: "Later" }));
  assert.deepEqual(await tables(), { A: ["Runs"] });
  await w.ring(runs);
  assert.deepEqual(await tables(), { A: ["Later"] });
  // Nothing changed since, so nothing more is written.
  let writes = 0;
  w.db.batch = (statements) => (writes++, batch.call(w.db, statements));
  assert.equal((await w.read("owner", runs)).status, 200);
  await w.settle();
  assert.equal(writes, 0);

  await down(() => w.remove("owner", runs));
  assert.deepEqual(await tables(), { A: ["Later"] });
  await w.ring(runs);
  assert.deepEqual(w.db.rows(ROWS), []);
  assert.equal(storage.alarmAt, null);
  assert.deepEqual(
    storage.rows("SELECT key FROM meta").map(({ key }) => key),
    ["life"],
  );
});
