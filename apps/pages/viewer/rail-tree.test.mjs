import assert from "node:assert/strict";
import test from "node:test";
import { railTreeRows } from "./rail-tree.ts";

// Titles here are invented.
const PAGES = [
  { page_id: "a", title: "Field notes", parent_id: null, position: "a0" },
  { page_id: "a1", title: "Tide tables", parent_id: "a", position: "a0" },
  { page_id: "a1x", title: "Spring tides", parent_id: "a1", position: "a0" },
  { page_id: "a2", title: "Boat log", parent_id: "a", position: "a1" },
  { page_id: "b", title: "Kit list", parent_id: null, position: "a1" },
  { page_id: "c", title: "", parent_id: null, position: "a2" },
];

const shape = ({ rows }) =>
  rows.map(({ page, depth, parent, open }) => [page.page_id, depth, parent, open]);

test("parents start folded", () => {
  const result = railTreeRows(PAGES);
  assert.equal(result.total, 6);
  assert.deepEqual(shape(result), [
    ["a", 0, true, false],
    ["b", 0, false, false],
    ["c", 0, false, false],
  ]);
});

test("the open Page's ancestors start open, so its row shows", () => {
  assert.deepEqual(shape(railTreeRows(PAGES, { currentId: "a1x" })), [
    ["a", 0, true, true],
    ["a1", 1, true, true],
    ["a1x", 2, false, false],
    ["a2", 1, false, false],
    ["b", 0, false, false],
    ["c", 0, false, false],
  ]);
  // The open Page's own Pages stay folded.
  assert.deepEqual(shape(railTreeRows(PAGES, { currentId: "a" })), [
    ["a", 0, true, false],
    ["b", 0, false, false],
    ["c", 0, false, false],
  ]);
});

test("a fold the person chose wins over the default", () => {
  assert.deepEqual(shape(railTreeRows(PAGES, { folds: new Map([["a", true]]) })), [
    ["a", 0, true, true],
    ["a1", 1, true, false],
    ["a2", 1, false, false],
    ["b", 0, false, false],
    ["c", 0, false, false],
  ]);
  assert.deepEqual(
    shape(railTreeRows(PAGES, { currentId: "a1x", folds: new Map([["a", false]]) })),
    [
      ["a", 0, true, false],
      ["b", 0, false, false],
      ["c", 0, false, false],
    ],
  );
});

test("a filter lists every match at one depth, folded or not", () => {
  const result = railTreeRows(PAGES, { query: " TIDE " });
  assert.equal(result.total, 6);
  assert.deepEqual(shape(result), [
    ["a1", 0, false, false],
    ["a1x", 0, false, false],
  ]);
  assert.deepEqual(shape(railTreeRows(PAGES, { query: "untitled" })), [["c", 0, false, false]]);
  assert.deepEqual(railTreeRows(PAGES, { query: "zzz" }).rows, []);
});

test("a Page whose parent is not listed shows at the top", () => {
  const rows = railTreeRows([{ page_id: "x", title: "Orphan", parent_id: "gone", position: "a0" }]);
  assert.deepEqual(shape(rows), [["x", 0, false, false]]);
});

test("no Pages", () => {
  assert.deepEqual(railTreeRows([]), { rows: [], total: 0 });
});
