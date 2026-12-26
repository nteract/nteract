import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChange, changeOf, forwardOf, snapshotReader } from "./table-changes.ts";
import {
  QUERY_LIMITS,
  TABLE_LIMITS,
  cellProblem,
  parseCell,
  prepareTableMutation,
  queryTable,
} from "./tables.ts";

const EMPTY = { title: "", seq: 0, columns: [], rows: [] };
const readTable = (table) => table;
const queried = (table) => ({ ...table, rowCount: table.rows.length });
const write = (doc, request) => {
  const reader = snapshotReader(doc);
  const prepared = prepareTableMutation(reader, request);
  return {
    doc: prepared.changed
      ? applyChange(doc, doc.seq + 1, forwardOf(changeOf(reader, prepared)))
      : doc,
    counts: prepared.counts,
    changed: prepared.changed,
  };
};
const columns = [
  { column_id: "name", name: "Name", type: "text" },
  { column_id: "score", name: "Score", type: "number" },
  { column_id: "notes", name: "Notes", type: "markdown" },
  { column_id: "done", name: "Done", type: "checkbox" },
];
const start = (rows = []) => write(EMPTY, { title: "Evals", columns, upsert_rows: rows }).doc;
const refuses = (doc, request, code, message) =>
  assert.throws(
    () => write(doc, request),
    (error) => {
      assert.equal(error.code, code, error.message);
      if (message) assert.match(error.message, message);
      return true;
    },
  );
const ids = (doc) => readTable(doc).rows.map(({ id }) => id);

test("a table reads back in column and row order, with empty cells left out", () => {
  const doc = start([
    { row_id: "b", cells: { name: "Second", score: 2 } },
    { row_id: "a", cells: { name: "First", score: null, done: true } },
  ]);
  const table = readTable(doc);
  assert.deepEqual(
    table.columns.map(({ id, type }) => [id, type]),
    columns.map(({ column_id, type }) => [column_id, type]),
  );
  assert.deepEqual(
    table.rows.map(({ id, cells }) => [id, cells]),
    [
      ["b", { name: "Second", score: 2 }],
      ["a", { name: "First", done: true }],
    ],
  );
  assert.equal(table.seq, 1);
});

test("an upsert merges cells: a column it leaves out keeps its value", () => {
  let doc = start([{ row_id: "a", cells: { name: "One", score: 1 } }]);
  doc = write(doc, { patch_rows: [{ row_id: "a", cells: { notes: "By a person" } }] }).doc;
  const { doc: after, counts } = write(doc, {
    upsert_rows: [
      { row_id: "a", cells: { score: 2 } },
      { row_id: "b", cells: { name: "Two" } },
    ],
  });
  assert.deepEqual(counts, { inserted: 1, updated: 1, unchanged: 0, deleted: 0 });
  assert.deepEqual(readTable(after).rows[0].cells, { name: "One", score: 2, notes: "By a person" });
});

test("resending what a table holds writes nothing", () => {
  const rows = [{ row_id: "a", cells: { name: "One", score: 1, notes: null } }];
  const doc = start(rows);
  const again = write(doc, { title: "Evals", columns, upsert_rows: rows });
  assert.equal(again.changed, false);
  assert.deepEqual(again.counts, { inserted: 0, updated: 0, unchanged: 1, deleted: 0 });
  assert.equal(again.doc, doc);
});

test("rows and columns go where they are placed, and a move keeps the row's cells", () => {
  let doc = start(["a", "b", "c"].map((row_id) => ({ row_id, cells: { name: row_id } })));
  doc = write(doc, {
    upsert_rows: [
      { row_id: "x", after_row_id: "a" },
      { row_id: "y", after_row_id: "x" },
      { row_id: "top", after_row_id: null },
    ],
  }).doc;
  assert.deepEqual(ids(doc), ["top", "a", "x", "y", "b", "c"]);
  doc = write(doc, { patch_rows: [{ row_id: "c", after_row_id: null }] }).doc;
  assert.deepEqual(ids(doc), ["c", "top", "a", "x", "y", "b"]);
  assert.equal(readTable(doc).rows[0].cells.name, "c");
  doc = write(doc, { columns: [{ column_id: "tag", type: "tag", after_column_id: "name" }] }).doc;
  assert.deepEqual(
    readTable(doc).columns.map(({ id }) => id),
    ["name", "tag", "score", "notes", "done"],
  );
  refuses(doc, { upsert_rows: [{ row_id: "z", after_row_id: "gone" }] }, "invalid_table", /gone/);
});

test("a patch needs its row, and `expected` refuses a cell someone else changed", () => {
  const doc = start([{ row_id: "a", cells: { name: "Now" } }]);
  refuses(doc, { patch_rows: [{ row_id: "zz", cells: { name: "x" } }] }, "row_not_found");
  const patch = (name, expected) => ({
    patch_rows: [{ row_id: "a", cells: { name }, expected: { name: expected } }],
  });
  refuses(doc, patch("Mine", "Before"), "cell_changed");
  assert.equal(readTable(write(doc, patch("Mine", "Now")).doc).rows[0].cells.name, "Mine");
  // The write that already landed, sent again.
  assert.equal(write(doc, patch("Now", "Before")).changed, false);
});

test("a refused request applies none of itself", () => {
  const doc = start([{ row_id: "a", cells: { score: 1 } }]);
  for (const [request, code] of [
    [{ upsert_rows: [{ row_id: "b" }, { row_id: "a", cells: { score: "2" } }] }, "invalid_cell"],
    [{ upsert_rows: [{ row_id: "b", cells: { nope: 1 } }] }, "unknown_column"],
    [{ upsert_rows: [{ row_id: "b" }, { row_id: "b" }] }, "invalid_table"],
    [{ upsert_rows: [{ row_id: "a" }], delete_rows: ["a"] }, "invalid_table"],
    [{ upsert_rows: [{ row_id: "__proto__" }] }, "invalid_table"],
    [{ upsert_rows: [{ row_id: "$position" }] }, "invalid_table"],
    [{ columns: [{ column_id: "$position" }] }, "invalid_table"],
    [{ columns: [{ column_id: "x", type: "money" }] }, "invalid_table"],
    [{ rows: [] }, "invalid_table"],
    [{}, "invalid_table"],
    [
      {
        upsert_rows: Array.from({ length: TABLE_LIMITS.requestRows + 1 }, (_, i) => ({
          row_id: `r${i}`,
        })),
      },
      "invalid_table",
    ],
  ])
    refuses(doc, request, code);
  assert.deepEqual(ids(doc), ["a"]);
});

test("changing a column's type carries its values over or is refused by row", () => {
  const doc = start([
    { row_id: "a", cells: { name: "12", score: 3 } },
    { row_id: "b", cells: { name: "13.5" } },
  ]);
  const numeric = write(doc, { columns: [{ column_id: "name", type: "number" }] }).doc;
  assert.deepEqual(
    readTable(numeric).rows.map(({ cells }) => cells.name),
    [12, 13.5],
  );
  const text = write(doc, { columns: [{ column_id: "score", type: "text" }] }).doc;
  assert.equal(readTable(text).rows[0].cells.score, "3");
  const words = write(doc, { patch_rows: [{ row_id: "b", cells: { name: "n/a" } }] }).doc;
  refuses(
    words,
    { columns: [{ column_id: "name", type: "number" }] },
    "column_type_mismatch",
    /"b"/,
  );
});

test("moving a row or a column to where it already is changes nothing", () => {
  const doc = start([{ row_id: "a" }, { row_id: "b" }]);
  const again = write(doc, {
    columns: [{ column_id: doc.columns[0].id, after_column_id: null }],
    upsert_rows: [{ row_id: "a", after_row_id: null }],
  });
  assert.equal(again.changed, false);
  assert.deepEqual(again.counts, { inserted: 0, updated: 0, unchanged: 1, deleted: 0 });
});

test("deleting a column or a row removes its cells, and a repeat writes nothing", () => {
  const doc = start([{ row_id: "a", cells: { name: "One", score: 1 } }, { row_id: "b" }]);
  const after = write(doc, { delete_columns: ["score"], delete_rows: ["b"] }).doc;
  assert.deepEqual(ids(after), ["a"]);
  assert.deepEqual(after.rows[0].cells, { name: "One" });
  assert.equal(write(after, { delete_columns: ["score"], delete_rows: ["b"] }).changed, false);
});

test("typed text becomes the column's value, and a value that doesn't fit says why", () => {
  for (const [type, typed, value] of [
    ["number", " 1,234.5 ", 1234.5],
    ["number", "-2e3", -2000],
    ["text", "  spaced ", "spaced"],
    ["text", "   ", null],
    ["markdown", "  - item\n\n", "  - item"],
    ["checkbox", "Yes", true],
    ["url", "example.com/a", "https://example.com/a"],
    ["date", "2026-02-28", "2026-02-28"],
  ]) {
    assert.deepEqual(parseCell(type, typed), value, `${type} ${typed}`);
    if (value !== null) assert.equal(cellProblem(type, value), null);
  }
  for (const [type, typed] of [
    ["number", "twelve"],
    ["number", "1.2.3"],
    ["date", "2026-02-30"],
    ["date", "tomorrow"],
    ["url", "javascript:alert(1)"],
    ["tag", "x".repeat(TABLE_LIMITS.tag + 1)],
  ])
    assert.ok(cellProblem(type, parseCell(type, typed)), `${type} ${typed}`);
});

test("a read filters, sorts, selects columns and pages", () => {
  const table = readTable(
    start([
      { row_id: "a", cells: { name: "Alpha", score: 2, done: true } },
      { row_id: "b", cells: { name: "Beta" } },
      { row_id: "c", cells: { name: "Gamma", score: 10, notes: "alpha again" } },
      { row_id: "d", cells: { name: "Delta", score: 2 } },
    ]),
  );
  const read = (query) => queryTable(queried(table), query).rows.map(({ row_id }) => row_id);
  assert.deepEqual(read({ sort: [{ column_id: "score" }] }), ["a", "d", "c", "b"]);
  // Empty cells stay last, and equals keep the table's order.
  assert.deepEqual(read({ sort: [{ column_id: "score", descending: true }] }), [
    "c",
    "a",
    "d",
    "b",
  ]);
  assert.deepEqual(read({ where: [{ column_id: "score", op: "gte", value: "10" }] }), ["c"]);
  assert.deepEqual(read({ where: [{ column_id: "score", op: "empty" }] }), ["b"]);
  assert.deepEqual(read({ where: [{ column_id: "done", op: "eq", value: "true" }] }), ["a"]);
  assert.deepEqual(read({ where: [{ column_id: "name", op: "contains", value: "ta" }] }), [
    "b",
    "d",
  ]);
  assert.deepEqual(read({ search: "ALPHA" }), ["a", "c"]);
  assert.deepEqual(read({ row_ids: ["d", "zz"] }), ["d"]);
  const page = queryTable(queried(table), { column_ids: ["score"], limit: 2 });
  assert.deepEqual(page.rows[0], { row_id: "a", cells: { score: 2 } });
  assert.deepEqual([page.row_count, page.matched, page.next_offset], [4, 4, 2]);
  assert.equal(queryTable(queried(table), { offset: 2, limit: 2 }).next_offset, undefined);
  assert.throws(() => read({ sort: [{ column_id: "nope" }] }), { code: "unknown_column" });
  assert.throws(() => read({ where: [{ column_id: "score", op: "gt", value: "high" }] }), {
    code: "invalid_table",
  });
});

test("a read stops at its byte budget and says where to go on", () => {
  const table = readTable(
    start(
      Array.from({ length: 12 }, (_, i) => ({
        row_id: `r${i}`,
        cells: { notes: "n".repeat(20_000) },
      })),
    ),
  );
  const first = queryTable(queried(table), {});
  assert.ok(JSON.stringify(first.rows).length <= QUERY_LIMITS.bytes);
  assert.equal(first.next_offset, first.rows.length);
  const rest = queryTable(queried(table), { offset: first.next_offset });
  assert.equal(first.rows.length + rest.rows.length, 12);
});

test("rows sent together keep their order, and may name each other as anchors", () => {
  const doc = start([{ row_id: "x" }, { row_id: "y" }]);
  const place = (rows) => ids(write(doc, { upsert_rows: rows }).doc);
  assert.deepEqual(
    place([
      { row_id: "a", after_row_id: null },
      { row_id: "b", after_row_id: null },
    ]),
    ["a", "b", "x", "y"],
  );
  assert.deepEqual(
    place([
      { row_id: "a", after_row_id: "x" },
      { row_id: "b", after_row_id: "x" },
    ]),
    ["x", "a", "b", "y"],
  );
  // The anchor comes later in the request.
  assert.deepEqual(place([{ row_id: "a", after_row_id: "b" }, { row_id: "b" }]), [
    "x",
    "y",
    "b",
    "a",
  ]);
  const loop = [
    { row_id: "a", after_row_id: "b" },
    { row_id: "b", after_row_id: "a" },
  ];
  refuses(doc, { upsert_rows: loop }, "invalid_table", /after_row_id names no row/);
  refuses(doc, { upsert_rows: [{ row_id: "a", after_row_id: "a" }] }, "invalid_table");
});

test("the receipt counts rows a column's new type rewrote, once each", () => {
  const doc = start([
    { row_id: "a", cells: { score: 1 } },
    { row_id: "b", cells: { score: 2 } },
    { row_id: "c" },
  ]);
  const { counts } = write(doc, {
    columns: [{ column_id: "score", type: "text" }],
    patch_rows: [
      { row_id: "a", cells: { name: "A" } },
      { row_id: "c", cells: { name: null } },
    ],
  });
  assert.deepEqual(counts, { inserted: 0, updated: 2, unchanged: 1, deleted: 0 });
});

test("contains looks for the text as sent, in any column, and search is bounded", () => {
  const doc = write(start(), {
    columns: [{ column_id: "link", type: "url" }],
    upsert_rows: [
      { row_id: "a", cells: { link: "https://x.com/user5/1", score: 1250 } },
      { row_id: "b", cells: { link: "https://example.org/x.com.html", score: 3 } },
    ],
  }).doc;
  const found = (query) => queryTable(queried(doc), query).rows.map(({ row_id }) => row_id);
  const contains = (column_id, value) => found({ where: [{ column_id, op: "contains", value }] });
  assert.deepEqual(contains("link", "x.com/user5"), ["a"]);
  assert.deepEqual(contains("score", "25"), ["a"]);
  const long = "a ".repeat(QUERY_LIMITS.text);
  assert.throws(() => found({ search: long }), { code: "invalid_table" });
  assert.throws(() => contains("name", long), { code: "invalid_table" });
});

test("a row id that names an object method is an ordinary id", () => {
  const doc = write(start(), { upsert_rows: [{ row_id: "toString", cells: { name: "T" } }] }).doc;
  assert.deepEqual(readTable(doc).rows[0].cells, { name: "T" });
});

test("rows left sharing a position by a merge can still be inserted between", () => {
  let doc = start([{ row_id: "a" }, { row_id: "b" }, { row_id: "c" }]);
  const [a, b, c] = doc.rows;
  doc = { ...doc, rows: [a, { ...b, position: a.position }, c] };
  const next = write(doc, { upsert_rows: [{ row_id: "x", after_row_id: "a" }] }).doc;
  assert.deepEqual(ids(next), ["a", "x", "b", "c"]);
});

test("an expected value the column can't hold is told so, not that the cell changed", () => {
  const doc = start([{ row_id: "a", cells: { score: 4321, done: true } }]);
  const patch = (expected) => ({ patch_rows: [{ row_id: "a", cells: { name: "B" }, expected }] });
  const told = (expected, message, current) =>
    assert.throws(
      () => write(doc, patch(expected)),
      (error) => {
        assert.equal(error.code, "cell_changed");
        assert.match(error.message, message);
        assert.equal(error.details.current, current);
        return true;
      },
    );
  told({ score: "4321" }, /A number cell takes a number\.$/, 4321);
  told({ done: "true" }, /A checkbox cell takes true or false\.$/, true);
  told({ notes: "" }, /An empty cell is null\.$/, null);
  told({ score: 1 }, /changed since you read it/, 4321);
  told({ score: null }, /changed since you read it/, 4321);
});

test("expected may name any column of the row", () => {
  const doc = start([{ row_id: "a", cells: { name: "A", score: 1 } }]);
  const patch = (expected) => ({ patch_rows: [{ row_id: "a", cells: { name: "B" }, expected }] });
  assert.equal(write(doc, patch({ name: "A", score: 1, notes: null })).changed, true);
  refuses(doc, patch({ score: 2 }), "cell_changed");
  refuses(doc, patch({ gone: 2 }), "unknown_column");
  // The write landed already: sent again, it has nothing to do.
  assert.equal(write(write(doc, patch({ name: "A" })).doc, patch({ name: "A" })).changed, false);
});
