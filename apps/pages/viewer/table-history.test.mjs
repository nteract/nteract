// A live table's operations and their undo, over the host's own validator and
// document. The transport is scripted: answers can fail or be lost, and the
// synced copy can lag behind the host.
import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { asapScheduler, asyncScheduler } from "rxjs";
import { applyTableMutation, readTable, tableGenesis, tableReader } from "../model/table-doc.ts";
import { TableRefusal, prepareTableMutation } from "../shared/tables.ts";
import { TableEdits } from "./table-edits.ts";
import { addColumn, addRow, deleteColumn, deleteRow, rename, retype } from "./table-history.ts";

const settle = () => new Promise((done) => setTimeout(done, 5));
const FAIL = { status: "retryable", message: "Try again." };

function table(rows) {
  let doc = tableGenesis("00000000-0000-4000-8000-000000000001");
  let edits;
  const h = { lagging: false, sent: [], script: [] };
  const read = () => readTable(doc);
  h.read = read;
  h.sync = () => edits?.synced(read());
  /** Anyone's write, straight to the host. */
  h.write = (request) => {
    const prepared = prepareTableMutation(tableReader(doc), { table_id: "t", ...request });
    doc = A.change(doc, (draft) => applyTableMutation(draft, prepared));
    if (!h.lagging) queueMicrotask(h.sync);
    return doc.seq;
  };
  h.write({
    title: "T",
    columns: [
      { column_id: "name", name: "Name", type: "text" },
      { column_id: "code", name: "Code", type: "text" },
      { column_id: "notes", name: "Notes", type: "markdown" },
    ],
    upsert_rows: rows ?? [
      { row_id: "a", cells: { name: "A", code: "007" } },
      { row_id: "b", cells: { name: "B", code: "12", notes: "Kept" } },
      { row_id: "c", cells: { name: "C" } },
    ],
  });
  edits = h.edits = new TableEdits({
    tableId: "t",
    // The waits between tries pass at once; the one for a lagging copy doesn't.
    scheduler: {
      now: () => 0,
      schedule: (work, delay, state) =>
        delay < 10_000
          ? asapScheduler.schedule(work, 0, state)
          : asyncScheduler.schedule(work, 200, state),
    },
    save: async ({ if_seq, ...request }) => {
      h.sent.push(request);
      // One entry per request: "fail" never reaches the host, "lose" lands and
      // loses the answer, a function runs just before the host takes it.
      const act = h.script.shift();
      if (act === "fail") return FAIL;
      if (act === "refuse") return { status: "refused", message: "No room." };
      if (typeof act === "function") act();
      if (if_seq !== undefined && if_seq !== doc.seq) return { status: "moved", seq: doc.seq };
      try {
        const seq = h.write(request);
        return act === "lose" ? FAIL : { status: "ok", seq };
      } catch (error) {
        if (!(error instanceof TableRefusal)) throw error;
        return error.code === "cell_changed"
          ? { status: "changed", current: error.details.current }
          : { status: "refused", message: error.message };
      }
    },
  });
  h.sync();
  h.plain = () => {
    const { title, columns, rows } = read();
    return {
      title,
      columns: columns.map(({ id, name, type }) => [id, name, type]),
      rows: rows.map(({ id, cells }) => [id, cells]),
    };
  };
  h.cells = (id) => read().rows.find((row) => row.id === id)?.cells;
  h.perform = async (operation) => {
    const outcome = await edits.perform(operation);
    await settle();
    return outcome;
  };
  h.type = async (rowId, columnId, value, base = h.cells(rowId)[columnId] ?? null) => {
    edits.step(rowId, columnId, { type: "commit", value, base });
    await settle();
  };
  h.undo = async () => {
    const said = await edits.replay("undo");
    await settle();
    return said;
  };
  h.redo = async () => {
    const said = await edits.replay("redo");
    await settle();
    return said;
  };
  return h;
}

for (const [name, act] of [
  ["a cell", (h) => h.type("a", "name", "Changed")],
  ["a cleared cell", (h) => h.type("b", "notes", null)],
  ["a filled empty cell", (h) => h.type("c", "notes", "New")],
  ["a deleted row", (h) => h.perform(deleteRow("b"))],
  ["a deleted first row", (h) => h.perform(deleteRow("a"))],
  ["an added row", (h) => h.perform(addRow("d", "a"))],
  ["a deleted column", (h) => h.perform(deleteColumn("code"))],
  ["an added column", (h) => h.perform(addColumn("new", "New", null))],
  ["a renamed column", (h) => h.perform(rename("code", "Id"))],
  ["a renamed table", (h) => h.perform(rename(null, "U"))],
  ["a column type that rewrote its values", (h) => h.perform(retype("code", "number"))],
])
  for (const flaky of [false, true])
    test(`undo puts back ${name}, and redo does it again${flaky ? ", with answers lost" : ""}`, async () => {
      const h = table();
      if (flaky && !name.includes("cell"))
        h.script = ["fail", "lose", undefined, "lose", "fail", undefined, "lose"];
      const before = h.plain();
      await act(h);
      const after = h.plain();
      assert.notDeepEqual(after, before);
      for (let round = 0; round < 2; round++) {
        assert.equal(await h.undo(), null);
        assert.deepEqual(h.plain(), before);
        assert.equal(await h.redo(), null);
        assert.deepEqual(h.plain(), after);
      }
    });

test("undo goes back one edit at a time, and a new edit ends redo", async () => {
  const h = table();
  await h.type("a", "name", "One");
  await h.type("a", "name", "Two");
  await h.undo();
  assert.equal(h.cells("a").name, "One");
  await h.type("b", "name", "Other");
  await h.redo();
  assert.equal(h.cells("a").name, "One");
  await h.undo();
  await h.undo();
  assert.deepEqual([h.cells("a").name, h.cells("b").name], ["A", "B"]);
  assert.equal(await h.undo(), null, "nothing left to undo");
});

test("an undo that no longer applies gives way to the one before it", async () => {
  const h = table();
  await h.type("a", "name", "Mine");
  await h.perform(addRow("d"));
  h.write({ patch_rows: [{ row_id: "d", cells: { name: "Ann" } }] });
  await settle();
  assert.match(await h.undo(), /changed that row since/);
  assert.equal(await h.undo(), null);
  assert.equal(h.cells("a").name, "A");

  // A cell undo the host refuses goes too.
  const g = table();
  await g.type("a", "name", "First");
  await g.type("a", "code", "8");
  g.write({ columns: [{ column_id: "code", type: "number" }] });
  await settle();
  await g.undo();
  assert.equal(g.edits.state("a", "code").name, "refused");
  g.edits.step("a", "code", { type: "discard" });
  await g.undo();
  assert.equal(g.cells("a").name, "A");
});

test("undo of a cell someone else changed asks instead", async () => {
  const h = table();
  await h.type("a", "name", "Mine");
  h.write({ patch_rows: [{ row_id: "a", cells: { name: "Theirs" } }] });
  await h.undo();
  assert.equal(h.cells("a").name, "Theirs");
  assert.deepEqual(h.edits.state("a", "name"), { name: "conflict", value: "A", theirs: "Theirs" });
});

test("an undo that couldn't be sent stays to be tried again", async () => {
  const h = table();
  await h.perform(deleteRow("b"));
  h.script = Array(20).fill("fail");
  assert.equal(await h.undo(), "Try again.");
  assert.equal(h.cells("b"), undefined);
  h.script = [];
  assert.equal(await h.undo(), null);
  assert.equal(h.cells("b").notes, "Kept");
});

test("an undo waits for the synced copy to hold the delete", async () => {
  const h = table();
  h.lagging = true;
  const deleted = h.edits.perform(deleteRow("b"));
  const undone = h.edits.replay("undo");
  await settle();
  assert.equal(h.cells("b"), undefined);
  h.lagging = false;
  h.sync();
  assert.equal((await deleted).done, true);
  assert.equal(await undone, null);
  assert.equal(h.cells("b").notes, "Kept");
});

test("an edit says so when the synced copy never catches up, and changes nothing", async () => {
  const h = table();
  await settle();
  h.lagging = true;
  await h.type("a", "name", "Mine");
  const { done, message } = await h.perform(deleteRow("b"));
  assert.equal(done, false);
  assert.match(message, /still catching up/);
  assert.equal(h.cells("b").name, "B");
});

test("a delete the host confirmed can be undone, however late the synced copy is", async () => {
  const h = table();
  await settle();
  h.lagging = true;
  assert.equal((await h.perform(deleteRow("b"))).done, true);
  assert.match(await h.undo(), /still catching up/);
  h.lagging = false;
  h.sync();
  assert.equal(await h.undo(), null);
  assert.equal(h.cells("b").notes, "Kept");
});

test("a deleted row comes back as the host last held it, not as this tab saw it", async () => {
  const h = table();
  h.script = [() => h.write({ patch_rows: [{ row_id: "b", cells: { name: "Ann's" } }] })];
  assert.equal((await h.perform(deleteRow("b"))).done, true);
  assert.equal(h.cells("b"), undefined);
  await h.undo();
  assert.equal(h.cells("b").name, "Ann's");
});

test("an operation gives up on a table that never holds still, and says why", async () => {
  const h = table();
  let n = 0;
  h.script = Array.from({ length: 40 }, () => () => h.write({ title: `Title ${n++}` }));
  const { done, message } = await h.perform(deleteRow("b"));
  assert.equal(done, false);
  assert.match(message, /Other people are changing this table/);
  assert.equal(h.cells("b").name, "B");
});

test("undo and redo leave rows and columns that others have written in since", async () => {
  const h = table();
  await h.perform(addRow("d"));
  // Ann fills the row in the moment the undo is on its way.
  h.script = [() => h.write({ patch_rows: [{ row_id: "d", cells: { name: "Ann" } }] })];
  assert.match(await h.undo(), /changed that row since/);
  assert.equal(h.cells("d").name, "Ann");

  const g = table();
  await g.perform(deleteRow("b"));
  await g.undo();
  g.write({ patch_rows: [{ row_id: "b", cells: { name: "Ann" } }] });
  await settle();
  assert.match(await g.redo(), /changed that row since/);
  assert.equal(g.cells("b").name, "Ann");

  const k = table();
  await k.perform(deleteColumn("code"));
  await k.undo();
  k.write({ patch_rows: [{ row_id: "c", cells: { code: "Ann" } }] });
  await settle();
  assert.match(await k.redo(), /changed that column since/);
  assert.equal(k.cells("c").code, "Ann");
});

const many = Array.from({ length: 1900 }, (_, i) => ({
  row_id: `r${i}`,
  cells: { code: `c${i}` },
}));
test("a column's restore cut off part-way goes on where it stopped", async () => {
  const h = table(many);
  await h.perform(deleteColumn("code"));
  // The column and one batch land; then nothing does.
  h.script = [undefined, undefined, ...Array(20).fill("fail")];
  assert.equal(await h.undo(), "Try again.");
  const back = () => h.read().rows.filter(({ cells }) => cells.code !== undefined).length;
  assert.ok(back() > 0 && back() < 1900, String(back()));
  h.script = [];
  assert.equal(await h.undo(), null);
  assert.equal(back(), 1900);
});

test("a column's restore skips rows deleted, and cells written, while it runs", async () => {
  const h = table(many);
  await h.perform(deleteColumn("code"));
  h.script = [
    undefined,
    () => h.write({ delete_rows: ["r1"], patch_rows: [{ row_id: "r2", cells: { code: "Ann" } }] }),
  ];
  assert.equal(await h.undo(), null);
  assert.deepEqual(
    [h.cells("r1"), h.cells("r2").code, h.cells("r3").code],
    [undefined, "Ann", "c3"],
  );
});

test("a type change is undone except where someone has written since", async () => {
  const h = table();
  await h.perform(retype("code", "number"));
  assert.equal(h.cells("a").code, 7);
  h.write({ patch_rows: [{ row_id: "b", cells: { code: 99 } }] });
  await settle();
  assert.equal(await h.undo(), null);
  assert.deepEqual([h.cells("a").code, h.cells("b").code], ["007", "99"]);
});

test("a row comes back without a value its column no longer takes, and says so", async () => {
  const h = table();
  await h.perform(deleteRow("b"));
  h.write({ columns: [{ column_id: "name", type: "tag" }], delete_columns: ["notes"] });
  h.write({
    patch_rows: [
      { row_id: "c", cells: { code: null } },
      { row_id: "a", cells: { code: "7" } },
    ],
  });
  h.write({ columns: [{ column_id: "code", type: "date" }], patch_rows: [], delete_rows: ["a"] });
  await settle();
  assert.match(await h.undo(), /no longer take Code: 12/);
  assert.deepEqual(h.cells("b"), { name: "B" });
});

test("an edit whose row someone deletes is handed back, not dropped", async () => {
  const h = table();
  h.edits.step("a", "name", { type: "invalid", value: "typed", base: "A", message: "No." });
  h.write({ delete_rows: ["a"] });
  await settle();
  assert.deepEqual(h.edits.lost$.snapshot(), ["typed"]);
  assert.equal(h.edits.unsaved, false);
  // An editor that was open on the row commits as it closes.
  h.edits.step("a", "name", { type: "commit", value: "draft", base: "A" });
  assert.deepEqual(h.edits.lost$.snapshot(), ["typed", "draft"]);
  h.edits.dismissLost();
  assert.deepEqual(h.edits.lost$.snapshot(), []);
});

test("correcting a refused value asks if the cell changed underneath it", async () => {
  const h = table();
  h.edits.step("a", "name", { type: "invalid", value: "bad", base: "A", message: "No." });
  h.write({ patch_rows: [{ row_id: "a", cells: { name: "Ann" } }] });
  await settle();
  await h.type("a", "name", "Good", "bad");
  assert.equal(h.cells("a").name, "Ann");
  assert.equal(h.edits.state("a", "name").name, "conflict");
  // Clearing one nobody changed is an ordinary edit.
  h.edits.step("b", "name", { type: "invalid", value: "bad", base: "B", message: "No." });
  await h.type("b", "name", null, "bad");
  assert.equal(h.cells("b").name, undefined);
});

test("a delete that lands while its answers are lost can still be undone", async () => {
  const h = table();
  await settle();
  h.lagging = true;
  h.script = ["lose", ...Array(20).fill("fail")];
  const outcome = await h.perform(deleteRow("b"));
  assert.deepEqual([outcome.done, outcome.recorded], [false, false]);
  h.script = [];
  h.lagging = false;
  h.sync();
  await settle();
  assert.equal(await h.undo(), null);
  assert.equal(h.cells("b").notes, "Kept");
});

test("a delete that landed unheard before the host refused it can be undone", async () => {
  const h = table();
  await settle();
  h.lagging = true;
  h.script = ["lose", "refuse"];
  assert.equal((await h.perform(deleteRow("b"))).done, false);
  h.lagging = false;
  h.sync();
  await settle();
  assert.equal(await h.undo(), null);
  assert.equal(h.cells("b").notes, "Kept");
});

for (const moved of [false, true])
  test(`an undo that landed unheard can be redone${moved ? " once the table moves" : ""}`, async () => {
    const h = table();
    await h.perform(deleteRow("b"));
    h.lagging = true;
    h.script = ["lose", ...Array(7).fill("fail")];
    assert.equal(await h.undo(), FAIL.message);
    if (moved) h.script = [() => h.write({ title: "Moved" })];
    else h.sync();
    h.lagging = false;
    assert.equal(await h.undo(), null);
    assert.equal(h.cells("b").notes, "Kept");
    assert.equal(await h.redo(), null);
    assert.equal(h.cells("b"), undefined);
  });

test("a delete that was given up on and done again is undone once", async () => {
  const h = table();
  await h.type("a", "name", "Mine");
  h.script = Array(8).fill("fail");
  assert.equal((await h.perform(deleteRow("b"))).done, false);
  assert.equal((await h.perform(deleteRow("b"))).recorded, true);
  await h.undo();
  assert.equal(h.cells("b").notes, "Kept");
  await h.undo();
  assert.equal(h.cells("a").name, "A", "the edit before the delete");
});

test("someone else's delete isn't this person's to undo", async () => {
  const h = table();
  await h.type("a", "name", "Mine");
  h.script = [() => h.write({ delete_rows: ["b"] })];
  const outcome = await h.perform(deleteRow("b"));
  assert.deepEqual([outcome.done, outcome.recorded], [true, false]);
  await h.undo();
  assert.equal(h.cells("b"), undefined);
  assert.equal(h.cells("a").name, "A", "the edit before it is undone instead");
});

test("undoing an added column leaves one that someone has renamed", async () => {
  const h = table();
  await h.perform(addColumn("new", "New"));
  h.write({ columns: [{ column_id: "new", name: "Ann's budget" }] });
  await settle();
  assert.match(await h.undo(), /changed that column since/);
  assert.ok(h.read().columns.some(({ id }) => id === "new"));
});

test("redoing a row delete doesn't mind a column removed since", async () => {
  const h = table();
  await h.perform(deleteRow("b"));
  await h.undo();
  h.write({ delete_columns: ["notes"] });
  await settle();
  assert.equal(await h.redo(), null);
  assert.equal(h.cells("b"), undefined);
});

test("rows and columns count as unsaved until the operation is over", async () => {
  const h = table(many);
  await h.perform(deleteColumn("code"));
  assert.equal(h.edits.unsaved, false);
  const undone = h.edits.replay("undo");
  await Promise.resolve();
  assert.equal(h.edits.unsaved, true);
  await undone;
  assert.equal(h.edits.unsaved, false);
});

test("closing leaves a value that landed to whoever changes it next", async () => {
  const h = table();
  h.edits.step("a", "name", { type: "commit", value: "Mine", base: "A" });
  h.write({ patch_rows: [{ row_id: "a", cells: { name: "A" } }] });
  h.edits.close();
  await settle();
  assert.equal(h.cells("a").name, "A");
});

for (const [name, first] of [
  ["landed", undefined],
  ["failed", "fail"],
])
  test(`closing sends the value typed behind a write that ${name}`, async () => {
    const h = table();
    h.script = [first];
    h.edits.step("a", "name", { type: "commit", value: "One", base: "A" });
    h.edits.step("a", "name", { type: "commit", value: "Two", base: "One" });
    h.edits.close();
    await settle();
    assert.equal(h.cells("a").name, "Two");
  });
