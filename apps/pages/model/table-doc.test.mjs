import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import {
  ROW_POSITION,
  applyTableOps,
  invertTableOps,
  readTable,
  tableChangeRefusal,
  tableGenesis,
} from "./table-doc.ts";

const uuid = "11111111-1111-5111-8111-111111111111";
const S = (value) => new A.ImmutableString(value);
const columns = [
  { op: "set_column", id: "name", name: "Name" },
  { op: "set_column", id: "score", name: "Score", type: "number" },
];
const write = (doc, ops, options) => A.change(doc, (d) => void applyTableOps(d, ops, options));
const start = (ops = []) => write(A.clone(tableGenesis(uuid)), [...columns, ...ops]);
const row = (id, cells = {}, more = {}) => ({ op: "upsert_row", id, cells, ...more });
const cellsOf = (doc) =>
  Object.fromEntries(readTable(doc).rows.map(({ id, cells }) => [id, cells]));
const order = (doc) => readTable(doc).rows.map(({ id }) => id);
const refusalFor = (before, change) => {
  const after = change(A.clone(before));
  return tableChangeRefusal(before, after, A.getChanges(before, after));
};

test("the genesis depends on the document id alone", () => {
  assert.deepEqual(A.save(tableGenesis(uuid)), A.save(tableGenesis(uuid)));
  assert.deepEqual(readTable(tableGenesis(uuid)), { title: "", columns: [], rows: [] });
  assert.equal(readTable({ format: 2 }), undefined);
});

test("edits to different cells of a row merge, and a deleted row stays deleted", () => {
  const base = start([row("a", { name: "A", score: 1 }), row("b", { name: "B" })]);
  const left = write(A.clone(base), [row("a", { name: "Left" }), row("b", { name: "Edited" })]);
  const right = write(A.clone(base), [row("a", { score: 2 }), { op: "delete_row", id: "b" }]);
  const merged = A.merge(A.clone(left), right);
  assert.deepEqual(cellsOf(merged), { a: { name: "Left", score: 2 } });
  assert.deepEqual(cellsOf(A.merge(A.clone(right), left)), cellsOf(merged));
});

test("rows two people add in the same place both stay, in one order everywhere", () => {
  const base = start([row("a"), row("z")]);
  const left = write(A.clone(base), [row("l", {}, { after: "a" })]);
  const right = write(A.clone(base), [row("r", {}, { after: "a" })]);
  const merged = A.merge(A.clone(left), right);
  assert.deepEqual(order(merged), ["a", "l", "r", "z"]);
  assert.deepEqual(order(A.merge(A.clone(right), left)), order(merged));
  // A row placed after one of two equal keys still gets a place.
  assert.deepEqual(order(write(A.clone(merged), [row("n", {}, { after: "l" })])), [
    "a",
    "l",
    "r",
    "n",
    "z",
  ]);
  assert.deepEqual(order(write(merged, [row("first", {}, { after: null })]))[0], "first");
});

test("a refused batch writes nothing", () => {
  const base = start([row("a", { score: 1 })]);
  for (const [ops, code] of [
    [[row("b", { score: 2 }), row("c", { score: "many" })], "invalid_cell"],
    [[row("a", { stars: 2 })], "unknown_column"],
    [[row(" a ")], "invalid_row_id"],
    [[{ op: "set_column", id: "id" }], "invalid_column"],
    [[{ op: "set_column", id: "x", type: "money" }], "invalid_column"],
    [[{ op: "delete_column", id: "nope" }], "unknown_column"],
    [[{ op: "set_title", title: "x".repeat(201) }], "invalid_table_title"],
  ]) {
    const doc = A.clone(base);
    assert.throws(
      () => write(doc, ops, { strict: true }),
      (error) => error.code === code && error.status === 400,
      code,
    );
    assert.deepEqual(A.getHeads(doc), A.getHeads(base));
  }
});

test("an upsert counts what it did, and writes no change for equal cells", () => {
  const base = start([row("a", { name: "A", score: 1 })]);
  let counts;
  const same = A.change(A.clone(base), (d) => {
    counts = applyTableOps(d, [row("a", { name: "A", score: "1" }), { op: "delete_row", id: "x" }]);
  });
  assert.deepEqual(counts, { created: 0, updated: 0, unchanged: 1, deleted: 0, missing: ["x"] });
  assert.deepEqual(A.getHeads(same), A.getHeads(base));
  const cleared = write(same, [row("a", { name: null, score: "" })]);
  assert.deepEqual(cellsOf(cleared), { a: {} });
  A.change(A.clone(base), (d) => {
    counts = applyTableOps(d, [row("gone", { name: "typed" }, { create: false })]);
  });
  assert.deepEqual(counts.missing, ["gone"], "a cell edit never brings back a deleted row");
});

test("what a person types is kept even when the type can't hold it or the column is gone", () => {
  const base = start([row("a")]);
  assert.deepEqual(cellsOf(write(A.clone(base), [row("a", { score: "about 5" })])).a, {
    score: "about 5",
  });
  const gone = write(base, [{ op: "delete_column", id: "name" }]);
  const typed = write(gone, [row("a", { name: "late" })]);
  assert.deepEqual(
    readTable(typed).columns.map(({ id }) => id),
    ["score"],
  );
  const back = write(typed, [{ op: "set_column", id: "name", name: "Name" }]);
  assert.equal(cellsOf(back).a.name, "late");
});

test("undo puts back rows, cells, columns and their places", () => {
  const base = start([
    row("a", { name: "A", score: 1 }),
    row("b", { name: "B", score: 2 }),
    row("c", { name: "C" }),
  ]);
  const shown = (doc) => {
    const table = readTable(doc);
    return {
      title: table.title,
      columns: table.columns.map(({ id, name, type }) => ({ id, name, type })),
      rows: table.rows.map(({ id, cells }) => ({ id, cells })),
    };
  };
  for (const ops of [
    [row("a", { name: "Z", score: null })],
    [{ op: "delete_row", id: "b" }],
    [
      { op: "delete_row", id: "a" },
      { op: "delete_row", id: "b" },
    ],
    [
      { op: "delete_row", id: "c" },
      { op: "delete_row", id: "a" },
      { op: "delete_row", id: "b" },
    ],
    [row("n", { name: "New" }, { after: "a" })],
    [{ op: "delete_column", id: "name" }],
    [{ op: "set_column", id: "score", name: "Points", type: "text" }],
    [{ op: "set_column", id: "extra", name: "Extra", after: "name" }],
    [{ op: "set_title", title: "Named" }],
    [
      { op: "delete_column", id: "score" },
      { op: "delete_row", id: "a" },
    ],
  ]) {
    const undo = invertTableOps(readTable(base), ops);
    const after = write(write(A.clone(base), ops), undo);
    assert.deepEqual(shown(after), shown(base), JSON.stringify(ops));
  }
});

test("a browser's change is admitted when it leaves the table in shape", () => {
  const base = start([row("a", { name: "A" }), row("b")]);
  for (const ops of [
    [row("a", { name: "x", score: 1.5 })],
    [row("a", { score: true }), { op: "set_title", title: "T" }],
    [{ op: "delete_row", id: "a" }],
    [{ op: "delete_column", id: "score" }],
    [{ op: "set_column", id: "extra", name: "Extra", type: "url" }, row("n", { extra: "x" })],
  ])
    assert.equal(
      refusalFor(base, (doc) => write(doc, ops)),
      null,
      JSON.stringify(ops),
    );
  // A cell edit that arrives after its row was deleted changes nothing.
  const edited = write(A.clone(base), [row("a", { name: "late" })]);
  const deleted = write(A.clone(base), [{ op: "delete_row", id: "a" }]);
  const after = A.merge(A.clone(deleted), edited);
  assert.equal(tableChangeRefusal(deleted, after, A.getChanges(base, edited)), null);
  assert.deepEqual(order(after), ["b"]);
});

test("a browser's change that breaks the table's shape is refused", () => {
  const base = start([row("a", { name: "A" })]);
  for (const [name, change] of [
    ["format", (d) => void (d.format = 2)],
    ["new rows map", (d) => void (d.rows = {})],
    ["new columns map", (d) => void (d.columns = {})],
    ["other root key", (d) => void (d.note = S("x"))],
    ["title type", (d) => void (d.title = 3)],
    ["long title", (d) => void (d.title = S("x".repeat(201)))],
    ["collaborative text cell", (d) => void (d.rows.a.name = "text")],
    ["object cell", (d) => void (d.rows.a.name = { deep: 1 })],
    ["list cell", (d) => void (d.rows.a.name = [1])],
    ["null cell", (d) => void (d.rows.a.name = null)],
    ["date cell", (d) => void (d.rows.a.name = new Date(0))],
    ["infinite cell", (d) => void (d.rows.a.score = Infinity)],
    ["long cell", (d) => void (d.rows.a.name = S("x".repeat(16_385)))],
    ["column key", (d) => void (d.rows.a["Bad Key"] = S("x"))],
    ["no position", (d) => void delete d.rows.a[ROW_POSITION]],
    ["bad position", (d) => void (d.rows.a[ROW_POSITION] = S("!"))],
    ["row without a position", (d) => void (d.rows.n = { name: S("x") })],
    ["row id", (d) => void (d.rows[" bad"] = { [ROW_POSITION]: S("a5") })],
    ["scalar row", (d) => void (d.rows.n = S("x"))],
    ["column part", (d) => void (d.columns.name.width = 3)],
    ["empty column name", (d) => void (d.columns.name.name = S(""))],
    [
      "column id",
      (d) => void (d.columns.id = { name: S("I"), type: S("text"), position: S("a9") }),
    ],
    [
      "too many columns",
      (d) => {
        for (let n = 0; n < 63; n++)
          d.columns[`c${n}`] = { name: S("c"), type: S("text"), position: S(`b${10 + n}`) };
      },
    ],
  ]) {
    const refused = refusalFor(base, (doc) => A.change(doc, change));
    assert.equal(refused?.code, "invalid_table", name);
  }
});

test("a value that loses a conflict is judged too", () => {
  const base = start([row("a", { name: "A" })]);
  const good = write(A.clone(base, { actor: "ff".repeat(16) }), [row("a", { name: "good" })]);
  const bad = A.change(A.clone(base, { actor: "00".repeat(16) }), (d) => {
    d.rows.a.name = { hidden: 1 };
  });
  const after = A.merge(A.clone(good), bad);
  assert.equal(readTable(after).rows[0].cells.name, "good");
  assert.equal(tableChangeRefusal(good, after, A.getChanges(base, bad))?.code, "invalid_table");
});

test("reading keeps the row objects a change didn't touch", () => {
  const base = start([row("a", { name: "A" }), row("b", { name: "B" })]);
  const before = readTable(base).rows;
  const after = readTable(write(base, [row("b", { name: "B2" })])).rows;
  assert.equal(after[0], before[0]);
  assert.notEqual(after[1], before[1]);
});

test("cells of deleted columns are cleared before they crowd a row out", () => {
  let doc = A.clone(tableGenesis("11111111-1111-5111-8111-111111111111"));
  const change = (ops) => {
    const before = A.clone(doc);
    doc = A.change(doc, (draft) => void applyTableOps(draft, ops));
    const refused = tableChangeRefusal(before, doc, A.getChanges(before, doc));
    A.free(before);
    return refused;
  };
  change([
    { op: "set_column", id: "kept", name: "Kept" },
    { op: "upsert_row", id: "a", cells: { kept: "here" } },
  ]);
  for (let n = 0; n < 300; n++) {
    assert.equal(
      change([
        { op: "set_column", id: `c${n}`, name: "Short lived" },
        { op: "upsert_row", id: "a", cells: { [`c${n}`]: "x" } },
      ]),
      null,
      `column ${n}`,
    );
    assert.equal(change([{ op: "delete_column", id: `c${n}` }]), null);
  }
  assert.equal(readTable(doc).rows[0].cells.kept, "here");
  assert.ok(Object.keys(doc.rows.a).length <= 130);
});
