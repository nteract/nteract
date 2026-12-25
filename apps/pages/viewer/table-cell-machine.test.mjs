// The table-cell table through the pure machine, and its interpreter
// (table-edits.ts) on virtual time over a scripted host.
import assert from "node:assert/strict";
import test from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import { loadTable, runTable } from "../shared/machine-test.ts";
import { shownCell, tableCellMachine } from "./table-cell-machine.ts";
import { TableEdits } from "./table-edits.ts";

const TABLE = new URL("../test/fixtures/machines/table-cell.json", import.meta.url);

test("the table-cell table runs through the pure machine", async () => {
  const { pairs, unreachable } = await runTable(tableCellMachine, loadTable(TABLE));
  assert.deepEqual([pairs, unreachable], [60, 0]);
});

/** The synced copy at mutation `seq`, holding the rows these tests edit. */
const held = (seq) => ({
  title: "Evals",
  seq,
  columns: [{ id: "name", name: "Name", type: "text", position: "a0" }],
  rows: ["a", "b"].map((id) => ({ id, position: id, cells: {} })),
});

/** TableEdits over a host whose answers the test gives one at a time. */
function harness() {
  const scheduler = new VirtualTimeScheduler();
  const sent = [];
  const edits = new TableEdits({
    tableId: "evals",
    scheduler,
    save: (request) =>
      new Promise((resolve, reject) => {
        const [{ row_id, cells, expected }] = request.patch_rows;
        sent.push({ at: scheduler.now(), row_id, cells, expected, resolve, reject });
      }),
  });
  /** Answer the latest write, and let the machine take it. */
  const answer = async (outcome) => {
    const { resolve, reject } = sent.at(-1);
    if (outcome instanceof Error) reject(outcome);
    else resolve(outcome);
    await new Promise((done) => setImmediate(done));
  };
  const commit = (value, base = null, row = "a") =>
    edits.step(row, "name", { type: "commit", value, base });
  const shown = (stored, row = "a") => shownCell(edits.state(row, "name"), stored);
  return { scheduler, sent, edits, answer, commit, shown };
}

test("a cell keeps the person's value until the synced copy holds it", async () => {
  const h = harness();
  h.commit("New", "Old");
  assert.deepEqual([h.sent[0].cells, h.sent[0].expected], [{ name: "New" }, { name: "Old" }]);
  assert.equal(h.edits.unsaved, true);
  await h.answer({ status: "ok", seq: 4 });
  assert.equal(h.shown("Old"), "New", "confirmed, and the copy is behind");
  assert.equal(h.edits.unsaved, false);
  h.edits.synced(held(3));
  assert.equal(h.shown("Old"), "New");
  h.edits.synced(held(4));
  assert.equal(h.shown("New"), "New");
  assert.equal(h.edits.cells$.snapshot().size, 0);
});

test("a copy that syncs before the answer needs no second look", async () => {
  const h = harness();
  h.commit("New");
  h.edits.synced(held(4));
  assert.equal(h.shown("New"), "New");
  await h.answer({ status: "ok", seq: 4 });
  assert.equal(h.edits.cells$.snapshot().size, 0);
});

test("an unanswered write goes again after 0.5, 1 and 2 seconds", async () => {
  const h = harness();
  h.commit("New", "Old");
  await h.answer(new Error("offline"));
  h.scheduler.flush();
  await h.answer({ status: "retryable", message: "busy" });
  h.scheduler.flush();
  await h.answer(new Error("offline"));
  h.scheduler.flush();
  assert.deepEqual(
    h.sent.map(({ at, cells, expected }) => [at, cells.name, expected.name]),
    [
      [0, "New", "Old"],
      [500, "New", "Old"],
      [1500, "New", "Old"],
      [3500, "New", "Old"],
    ],
  );
  await h.answer({ status: "ok", seq: 1 });
  assert.equal(h.edits.unsaved, false);
});

test("a value typed while a write is unanswered follows it", async () => {
  const h = harness();
  h.commit("One");
  h.commit("Two", "One");
  assert.equal(h.sent.length, 1);
  assert.equal(h.shown(null), "Two");
  await h.answer(new Error("offline"));
  assert.equal(h.shown(null), "Two");
  h.scheduler.flush();
  assert.equal(h.sent[1].cells.name, "One", "the one that may have landed settles first");
  await h.answer({ status: "ok", seq: 1 });
  assert.deepEqual([h.sent[2].cells.name, h.sent[2].expected.name], ["Two", "One"]);
});

test("someone else's change asks, and keeping mine writes over the value shown", async () => {
  const h = harness();
  h.commit("Mine", "Old");
  await h.answer({ status: "changed", current: "Theirs" });
  assert.deepEqual(h.edits.state("a", "name"), {
    name: "conflict",
    value: "Mine",
    theirs: "Theirs",
  });
  h.edits.step("a", "name", { type: "keep" });
  assert.deepEqual([h.sent[1].cells.name, h.sent[1].expected.name], ["Mine", "Theirs"]);
});

test("bad text typed while a write is unanswered is kept and explained", async () => {
  const h = harness();
  h.commit("One");
  h.edits.step("a", "name", { type: "invalid", value: "bad", base: null, message: "No." });
  assert.equal(h.shown(null), "bad");
  await h.answer({ status: "ok", seq: 1 });
  assert.deepEqual(h.edits.state("a", "name"), {
    name: "refused",
    value: "bad",
    base: "One",
    message: "No.",
  });
  assert.equal(h.sent.length, 1);
});

test("cells save apart, and closing sends a waiting write once more", async () => {
  const h = harness();
  h.commit("A");
  h.commit("B", null, "b");
  assert.deepEqual(
    h.sent.map(({ row_id }) => row_id),
    ["a", "b"],
  );
  await h.answer(new Error("offline"));
  assert.equal(h.edits.state("a", "name").name, "saving");
  assert.equal(h.edits.state("b", "name").name, "retrying");
  h.edits.close();
  h.scheduler.flush();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(
    h.sent.map(({ row_id }) => row_id),
    ["a", "b", "b"],
  );
});
