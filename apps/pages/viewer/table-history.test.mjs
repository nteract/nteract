// Undo and redo of a live table: table-history.ts's plans run against the host's
// own validator and document, and TableEdits' replays over a scripted host.
import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { applyTableMutation, readTable, tableGenesis, tableReader } from "../model/table-doc.ts";
import { TableRefusal, prepareTableMutation } from "../shared/tables.ts";
import { TableEdits } from "./table-edits.ts";
import {
  columnAdded,
  columnDeleted,
  columnRetyped,
  renamed,
  rowAdded,
  rowDeleted,
} from "./table-history.ts";

/** A host table in memory, with a person's edits synced to it. */
function table() {
  let doc = tableGenesis("00000000-0000-4000-8000-000000000001");
  const write = (request) => {
    const prepared = prepareTableMutation(tableReader(doc), { table_id: "t", ...request });
    doc = A.change(doc, (draft) => applyTableMutation(draft, prepared));
    edits?.synced(read());
    return doc.seq;
  };
  const read = () => readTable(doc);
  let edits;
  write({
    title: "T",
    columns: [
      { column_id: "name", name: "Name", type: "text" },
      { column_id: "code", name: "Code", type: "text" },
      { column_id: "notes", name: "Notes", type: "markdown" },
    ],
    upsert_rows: [
      { row_id: "a", cells: { name: "A", code: "007" } },
      { row_id: "b", cells: { name: "B", code: "12", notes: "Kept" } },
      { row_id: "c", cells: { name: "C" } },
    ],
  });
  edits = new TableEdits({
    tableId: "t",
    save: async (request) => {
      try {
        return { status: "ok", seq: write(request) };
      } catch (error) {
        if (!(error instanceof TableRefusal)) throw error;
        return error.code === "cell_changed"
          ? { status: "changed", current: error.details.current }
          : { status: "refused", message: error.message };
      }
    },
  });
  edits.synced(read());
  const plain = () => {
    const { title, columns, rows } = read();
    return {
      title,
      columns: columns.map(({ id, name, type }) => [id, name, type]),
      rows: rows.map(({ id, cells }) => [id, cells]),
    };
  };
  const row = (id) => read().rows.find((entry) => entry.id === id);
  const column = (id) => read().columns.find((entry) => entry.id === id);
  const type = async (rowId, columnId, value, base = row(rowId).cells[columnId] ?? null) => {
    edits.step(rowId, columnId, { type: "commit", value, base });
    await new Promise((done) => setImmediate(done));
  };
  const replay = async (direction) => {
    const said = await edits.replay(direction);
    await new Promise((done) => setImmediate(done));
    return said;
  };
  return { edits, write, read, plain, row, column, type, replay };
}

for (const [name, act] of [
  ["a cell", (t) => t.type("a", "name", "Changed")],
  ["a cleared cell", (t) => t.type("b", "notes", null)],
  ["a filled empty cell", (t) => t.type("c", "notes", "New")],
  ["a deleted row", (t) => t.edits.run({ delete_rows: ["b"] }, rowDeleted(t.read(), t.row("b")))],
  [
    "a deleted first row",
    (t) => t.edits.run({ delete_rows: ["a"] }, rowDeleted(t.read(), t.row("a"))),
  ],
  [
    "an added row",
    (t) => {
      const request = { upsert_rows: [{ row_id: "d", after_row_id: "a" }] };
      return t.edits.run(request, rowAdded(request, "d"));
    },
  ],
  [
    "a deleted column",
    (t) => t.edits.run({ delete_columns: ["code"] }, columnDeleted(t.read(), t.column("code"))),
  ],
  [
    "an added column",
    (t) => {
      const request = { columns: [{ column_id: "new", name: "New", after_column_id: null }] };
      return t.edits.run(request, columnAdded(request, "new"));
    },
  ],
  [
    "a renamed column",
    (t) =>
      t.edits.run({ columns: [{ column_id: "code", name: "Id" }] }, renamed("code", "Code", "Id")),
  ],
  ["a renamed table", (t) => t.edits.run({ title: "U" }, renamed(null, "T", "U"))],
  [
    "a column type that rewrote its values",
    (t) =>
      t.edits.run(
        { columns: [{ column_id: "code", type: "number" }] },
        columnRetyped(t.read(), t.column("code"), "number"),
      ),
  ],
])
  test(`undo puts back ${name}, and redo does it again`, async () => {
    const t = table();
    const before = t.plain();
    await act(t);
    const after = t.plain();
    assert.notDeepEqual(after, before);
    assert.equal(await t.replay("undo"), null);
    assert.deepEqual(t.plain(), before);
    assert.equal(await t.replay("redo"), null);
    assert.deepEqual(t.plain(), after);
    assert.equal(await t.replay("undo"), null);
    assert.deepEqual(t.plain(), before);
  });

test("undo goes back one edit at a time, and a new edit ends redo", async () => {
  const t = table();
  await t.type("a", "name", "One");
  await t.type("a", "name", "Two");
  await t.replay("undo");
  assert.equal(t.row("a").cells.name, "One");
  await t.type("b", "name", "Other");
  await t.replay("redo");
  assert.equal(t.row("a").cells.name, "One");
  await t.replay("undo");
  await t.replay("undo");
  assert.deepEqual([t.row("a").cells.name, t.row("b").cells.name], ["A", "B"]);
  assert.equal(await t.replay("undo"), null, "nothing left to undo");
});

test("undo never takes back someone else's later work", async () => {
  const t = table();
  await t.type("a", "name", "Mine");
  t.write({ patch_rows: [{ row_id: "a", cells: { name: "Theirs" } }] });
  await t.replay("undo");
  assert.equal(t.row("a").cells.name, "Theirs");
  assert.deepEqual(t.edits.state("a", "name"), { name: "conflict", value: "A", theirs: "Theirs" });

  const request = { upsert_rows: [{ row_id: "d" }] };
  await t.edits.run(request, rowAdded(request, "d"));
  t.write({ patch_rows: [{ row_id: "d", cells: { name: "Filled" } }] });
  assert.match(await t.replay("undo"), /filled in since/);
  assert.equal(t.row("d").cells.name, "Filled");
});

test("a restored column fills only rows that are still there", async () => {
  const t = table();
  await t.edits.run({ delete_columns: ["code"] }, columnDeleted(t.read(), t.column("code")));
  t.write({ delete_rows: ["a"] });
  assert.equal(await t.replay("undo"), null);
  assert.deepEqual(
    t.read().rows.map(({ id, cells }) => [id, cells.code]),
    [
      ["b", "12"],
      ["c", undefined],
    ],
  );
});

test("an edit whose row someone deletes is handed back, not dropped", async () => {
  const t = table();
  t.edits.step("a", "name", { type: "invalid", value: "typed", message: "No." });
  t.write({ delete_rows: ["a"] });
  assert.deepEqual(t.edits.lost$.snapshot(), ["typed"]);
  assert.equal(t.edits.unsaved, false);
  // An editor that was open on the row commits as it closes.
  t.edits.step("a", "name", { type: "commit", value: "draft", base: "A" });
  assert.deepEqual(t.edits.lost$.snapshot(), ["typed", "draft"]);
  t.edits.dismissLost();
  assert.deepEqual(t.edits.lost$.snapshot(), []);
});
