import assert from "node:assert/strict";
import test from "node:test";
import {
  cellFits,
  cellHref,
  coerceCell,
  columnIdFor,
  queryRows,
  readLiveTableNode,
  validColumnId,
  validDate,
  validRowId,
  validTableId,
} from "./live-tables.ts";

const table = (rows) => ({
  title: "",
  columns: [
    { id: "name", name: "Name", type: "text", position: "a0" },
    { id: "score", name: "Score", type: "number", position: "a1" },
    { id: "due", name: "Due", type: "date", position: "a2" },
    { id: "done", name: "Done", type: "checkbox", position: "a3" },
  ],
  rows: rows.map(([id, cells], n) => ({ id, position: `a${n}`, cells })),
});
const items = table([
  ["x:1", { name: "Beta", score: 10, due: "2026-02-01", done: true }],
  ["x:2", { name: "alpha", score: 9, due: "2025-12-31", done: false }],
  ["x:3", { name: "Gamma", score: "about 5" }],
  ["x:4", {}],
]);
const ids = (query) => queryRows(items, query).map(({ id }) => id);

test("ids refuse names that reach a prototype, spaces and control characters", () => {
  for (const id of ["papers", "a", "a-b_c9"]) assert.equal(validTableId(id), true, id);
  for (const id of ["", "A", "9a", "a b", "constructor", null, 3, "a".repeat(65)])
    assert.equal(validTableId(id), false, String(id));
  for (const id of ["id", "constructor", "a-b", "@position", "Name"])
    assert.equal(validColumnId(id), false, id);
  for (const id of ["arxiv:2612.40749", "https://x.com/a/status/1?s=2", "naïve 論文", "@position"])
    assert.equal(validRowId(id), true, id);
  for (const id of ["", " a", "a\n", "\u0000", "\ud800", "__proto__", "x".repeat(257)])
    assert.equal(validRowId(id), false, JSON.stringify(id));
  assert.deepEqual(readLiveTableNode({ table_id: "papers", x: 1 }), { table_id: "papers" });
  for (const node of [null, [], {}, { table_id: "Bad" }])
    assert.equal(readLiveTableNode(node), null);
});

test("a column a person names gets a free, valid id", () => {
  assert.equal(columnIdFor("Release date", []), "release_date");
  assert.equal(columnIdFor("Status", ["status", "status_2"]), "status_3");
  assert.equal(columnIdFor("2026 計画", []), "column");
  assert.equal(columnIdFor("ID", []), "id_2");
  assert.equal(columnIdFor("Constructor", []), "constructor_2");
  for (const name of ["", "é", "___", "a".repeat(200), "9 lives"])
    assert.equal(validColumnId(columnIdFor(name, [])), true, name);
});

test("a cell stores what its type can hold and refuses the rest", () => {
  for (const [type, value, stored] of [
    ["number", "1,234.5", 1234.5],
    ["number", " -2e3 ", -2000],
    ["number", "1,23", undefined],
    ["number", "0x10", undefined],
    ["number", "1e999", undefined],
    ["number", Infinity, undefined],
    ["number", true, undefined],
    ["checkbox", "TRUE", true],
    ["checkbox", "yes", undefined],
    ["checkbox", 1, undefined],
    ["date", "2026-02-28", "2026-02-28"],
    ["date", "2026-02-28T10:00Z", "2026-02-28T10:00Z"],
    ["date", "2026-02-30", undefined],
    ["date", "2/3/2026", undefined],
    ["text", 5, "5"],
    ["text", " kept ", " kept "],
    ["tag", false, "false"],
    ["text", { a: 1 }, undefined],
    ["text", "\ud800", undefined],
    ["text", "x".repeat(16_385), undefined],
  ])
    assert.equal(coerceCell(type, value), stored, `${type} ${JSON.stringify(value)}`.slice(0, 60));
  assert.equal(validDate("2024-02-29"), true);
  assert.equal(validDate("2025-02-29"), false);
  assert.equal(validDate("2026-01-01T25:00"), false);
  assert.equal(cellFits("number", "about 5"), false);
  assert.equal(cellHref("https://example.org/a b"), "https://example.org/a%20b");
  for (const value of ["javascript:alert(1)", "data:text/html,x", "https://", 5])
    assert.equal(cellHref(value), null, String(value));
});

test("a query filters by type, and an empty or mistyped cell matches no comparison", () => {
  assert.deepEqual(ids({ filter: { score: { gte: 9 } } }), ["x:1", "x:2"]);
  assert.deepEqual(ids({ filter: { score: { lt: 100 } } }), ["x:1", "x:2"]);
  assert.deepEqual(ids({ filter: { score: "10" } }), ["x:1"]);
  assert.deepEqual(ids({ filter: { name: "ALPHA" } }), ["x:2"]);
  assert.deepEqual(ids({ filter: { name: null } }), ["x:4"]);
  assert.deepEqual(ids({ filter: { done: { empty: true } } }), ["x:3", "x:4"]);
  assert.deepEqual(ids({ filter: { due: { gt: "2026-01-01" } } }), ["x:1"]);
  assert.deepEqual(ids({ filter: { id: ["x:4", "x:1", "nope"] } }), ["x:1", "x:4"]);
  assert.deepEqual(ids({ filter: { name: { contains: "A" }, score: { ne: 9 } } }), ["x:1", "x:3"]);
  assert.deepEqual(ids({ filter: { score: { op: "gt", value: 9 } } }), ["x:1"]);
  assert.deepEqual(ids({ search: "about" }), ["x:3"]);
  assert.deepEqual(ids({ search: "X:2" }), ["x:2"]);
});

test("a sort orders by type, keeps empty cells last both ways, and keeps ties in table order", () => {
  assert.deepEqual(ids({ sort: ["name"] }), ["x:2", "x:1", "x:3", "x:4"]);
  assert.deepEqual(ids({ sort: ["-name"] }), ["x:3", "x:1", "x:2", "x:4"]);
  assert.deepEqual(ids({ sort: ["score"] }), ["x:2", "x:1", "x:3", "x:4"]);
  assert.deepEqual(ids({ sort: ["done", "-id"] }), ["x:2", "x:1", "x:4", "x:3"]);
  assert.deepEqual(ids({}), ["x:1", "x:2", "x:3", "x:4"]);
});

test("a query names the columns when it uses one the table lacks", () => {
  for (const query of [
    { filter: { stars: 1 } },
    { sort: ["-stars"] },
    { filter: { toString: "x" } },
    { filter: { score: { near: 1 } } },
    { filter: { score: "many" } },
    { filter: { score: {} } },
    { filter: { name: { contains: 3 } } },
    { filter: { name: { empty: "yes" } } },
  ])
    assert.throws(
      () => queryRows(items, query),
      (error) => error.code === "invalid_table_query" && error.status === 400,
      JSON.stringify(query),
    );
  // The check doesn't depend on a row to test.
  assert.throws(() => queryRows(table([]), { filter: { score: "many" } }), /can't compare/);
});
