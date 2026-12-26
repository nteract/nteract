import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { applyTableOps, readTable, tableGenesis } from "../model/table-doc.ts";
import {
  GRID_IDLE,
  TableHistory,
  gridStep,
  neighbor,
  parseCells,
  pasteOps,
  splitOps,
} from "./live-table-edit.ts";

const a1 = { row: "a", column: "one" };
const b1 = { row: "b", column: "one" };
const run = (events, state = GRID_IDLE) => {
  const writes = [];
  for (const event of events) {
    const step = gridStep(state, event);
    state = step.state;
    writes.push(...step.effects.map(({ cell, text }) => [cell.row, text]));
  }
  return { state, writes };
};
const edit = (cell, value, text) => ({
  type: "edit",
  cell,
  value,
  ...(text !== undefined && { text }),
});
const input = (text) => ({ type: "input", text });

test("a cell is written when the person leaves it by any route, and only if they changed it", () => {
  for (const leave of [
    { type: "commit" },
    { type: "leave" },
    { type: "select", cell: b1 },
    edit(b1, "B"),
  ]) {
    assert.deepEqual(run([edit(a1, "A"), input("A2"), leave]).writes, [["a", "A2"]], leave.type);
    assert.deepEqual(run([edit(a1, "A"), leave]).writes, [], `${leave.type}, untouched`);
    assert.deepEqual(run([edit(a1, "A"), input("x"), input("A"), leave]).writes, [], leave.type);
  }
  assert.deepEqual(
    run([edit(a1, "A", "x"), { type: "commit" }]).writes,
    [["a", "x"]],
    "typed over",
  );
});

test("a pause writes once and stays open, and Escape puts the first text back", () => {
  const paused = run([edit(a1, "A"), input("A2"), { type: "pause" }, { type: "pause" }]);
  assert.deepEqual(paused.writes, [["a", "A2"]]);
  assert.equal(paused.state.name, "editing");
  assert.deepEqual(run([{ type: "commit" }], paused.state).writes, []);
  const cancelled = run([input("A3"), { type: "cancel" }], paused.state);
  assert.deepEqual(cancelled.writes, [["a", "A"]]);
  assert.deepEqual(cancelled.state, { name: "selected", cell: a1 });
  assert.deepEqual(run([edit(a1, "A"), input("A2"), { type: "cancel" }]).writes, []);
});

test("someone else's value shows in an open cell until the person types", () => {
  const clean = run([edit(a1, "A"), { type: "stored", value: "Theirs" }]);
  assert.equal(clean.state.text, "Theirs");
  assert.deepEqual(run([{ type: "commit" }], clean.state).writes, []);
  const typed = run([edit(a1, "A"), input("Mine"), { type: "stored", value: "Theirs" }]);
  assert.equal(typed.state.text, "Mine");
  assert.deepEqual(run([{ type: "commit" }], typed.state).writes, [["a", "Mine"]]);
  // Typing what they wrote leaves nothing to write.
  assert.deepEqual(run([input("Theirs"), { type: "commit" }], typed.state).writes, []);
});

test("every event leaves every state valid", () => {
  const editing = run([edit(a1, "A"), input("B")]).state;
  const events = [
    { type: "select", cell: b1 },
    edit(b1, "x"),
    input("y"),
    { type: "pause" },
    { type: "commit" },
    { type: "cancel" },
    { type: "leave" },
    { type: "stored", value: "z" },
    { type: "gone" },
  ];
  for (const state of [GRID_IDLE, { name: "selected", cell: a1 }, editing])
    for (const event of events) {
      const step = gridStep(state, event);
      assert.ok(["idle", "selected", "editing"].includes(step.state.name));
      if (state.name !== "editing")
        assert.deepEqual(step.effects, [], `${state.name} ${event.type}`);
      if (event.type === "gone") assert.deepEqual(step, { state: GRID_IDLE, effects: [] });
    }
});

test("moves stop at the edges, and Tab runs on to the next row", () => {
  const order = ["a", "b"];
  const columns = [{ id: "one" }, { id: "two" }];
  assert.deepEqual(neighbor(order, columns, a1, [1, 0]), b1);
  assert.equal(neighbor(order, columns, b1, [1, 0]), null);
  assert.equal(neighbor(order, columns, a1, [0, -1]), null);
  assert.deepEqual(neighbor(order, columns, { row: "a", column: "two" }, [0, 1], true), b1);
  assert.deepEqual(neighbor(order, columns, b1, [0, -1], true), { row: "a", column: "two" });
  assert.equal(neighbor(order, columns, { row: "b", column: "two" }, [0, 1], true), null);
});

test("pasted text reads as a spreadsheet copies it", () => {
  assert.deepEqual(parseCells("one"), [["one"]]);
  assert.deepEqual(parseCells("a\tb\r\nc\td\r\n"), [
    ["a", "b"],
    ["c", "d"],
  ]);
  assert.deepEqual(parseCells("a\nb"), [["a"], ["b"]]);
  assert.deepEqual(parseCells('"two\nlines"\t"say ""hi"""\n\tx'), [
    ["two\nlines", 'say "hi"'],
    ["", "x"],
  ]);
  assert.deepEqual(parseCells('"unclosed\tb'), [['"unclosed', "b"]]);
  assert.deepEqual(parseCells("a\t"), [["a", ""]]);
  assert.deepEqual(parseCells(""), [[""]]);
});

test("a paste fills the rows shown, then adds rows, and stops at the last column", () => {
  let n = 0;
  const ops = pasteOps(
    ["a", "b"],
    [{ id: "one" }, { id: "two" }],
    { row: "b", column: "two" },
    [["1", "over"], ["2"], ["3"]],
    () => `n${++n}`,
  );
  assert.deepEqual(ops, [
    { op: "upsert_row", id: "b", cells: { two: "1" }, create: false },
    { op: "upsert_row", id: "n1", cells: { two: "2" }, after: "b" },
    { op: "upsert_row", id: "n2", cells: { two: "3" }, after: "n1" },
  ]);
});

function editor() {
  let doc = A.change(A.clone(tableGenesis("11111111-1111-5111-8111-111111111111")), (d) => {
    applyTableOps(d, [
      { op: "set_column", id: "one", name: "One" },
      { op: "set_column", id: "two", name: "Two" },
      { op: "upsert_row", id: "a", cells: { one: "A" } },
      { op: "upsert_row", id: "b", cells: { one: "B" } },
    ]);
  });
  const history = new TableHistory();
  const table = () => readTable(doc);
  const apply = (ops) => {
    doc = A.change(doc, (d) => void applyTableOps(d, ops));
    return table();
  };
  return {
    table,
    /** Another person's write. */
    other: apply,
    write(ops, key) {
      const before = table();
      history.record(before, ops, apply(ops), key);
    },
    undo: () => history.undo(table(), apply),
    redo: () => history.redo(table(), apply),
    one: (id) => table().rows.find((row) => row.id === id)?.cells.one,
  };
}
const set = (id, one) => [{ op: "upsert_row", id, cells: { one }, create: false }];

test("undo and redo walk this person's edits, one visit to a cell at a time", () => {
  const e = editor();
  e.write(set("a", "A1"), "visit-1");
  e.write(set("a", "A12"), "visit-1");
  e.write(set("a", "A3"), "visit-2");
  e.write([{ op: "delete_row", id: "b" }]);
  assert.equal(e.undo(), true);
  assert.equal(e.one("b"), "B");
  e.undo();
  assert.equal(e.one("a"), "A12");
  e.undo();
  assert.equal(e.one("a"), "A");
  assert.equal(e.undo(), false);
  e.redo();
  assert.equal(e.one("a"), "A12");
  e.redo();
  e.redo();
  assert.equal(e.one("b"), undefined);
  assert.equal(e.redo(), false);
  e.undo();
  e.write(set("a", "new"));
  assert.equal(e.redo(), false, "a new edit ends redo");
});

test("undo leaves what someone else wrote since", () => {
  const e = editor();
  e.write([{ op: "upsert_row", id: "a", cells: { one: "Mine", two: "Mine" }, create: false }]);
  e.other(set("a", "Theirs"));
  assert.equal(e.undo(), true);
  assert.deepEqual(e.table().rows[0].cells, { one: "Theirs" });

  // A row this person added and someone else filled in stays.
  e.write([{ op: "upsert_row", id: "n", cells: {} }]);
  e.other(set("n", "Filled in"));
  assert.equal(e.undo(), false);
  assert.equal(e.one("n"), "Filled in");

  // A cell in a row that is gone stays gone.
  e.write(set("b", "B2"));
  e.other([{ op: "delete_row", id: "b" }]);
  assert.equal(e.undo(), false);
  assert.equal(e.one("b"), undefined);

  // An undone edit isn't redone over someone else's value.
  e.write(set("n", "N2"));
  e.undo();
  e.other(set("n", "Again"));
  assert.equal(e.redo(), false);
  assert.equal(e.one("n"), "Again");
});

test("a paste too large for one record splits into changes that each fit, in order", () => {
  const columns = Array.from({ length: 12 }, (_, n) => ({
    id: `c${n}`,
    name: `C${n}`,
    type: "text",
  }));
  let doc = A.change(A.clone(tableGenesis("11111111-1111-5111-8111-111111111111")), (d) => {
    applyTableOps(d, [
      ...columns.map(({ id, name }) => ({ op: "set_column", id, name })),
      { op: "upsert_row", id: "a", cells: {} },
    ]);
  });
  // Text that compresses badly, and a table of short cells.
  const noise = (r, c) => crypto.randomUUID() + "é".repeat(20) + r + c;
  for (const [rows, text] of [
    [2_000, noise],
    [4_000, (r, c) => `${(r * 7919 + c) % 997}`],
  ]) {
    const cells = Array.from({ length: rows }, (_, r) => columns.map((_, c) => text(r, c)));
    const ops = pasteOps(["a"], columns, { row: "a", column: "c0" }, cells);
    const runs = splitOps(ops);
    assert.deepEqual(runs.flat(), ops);
    let pasted = A.clone(doc);
    for (const run of runs) {
      pasted = A.change(pasted, (d) => void applyTableOps(d, run));
      assert.ok(A.getLastLocalChange(pasted).byteLength < 900 * 1024 - 512);
    }
    assert.deepEqual(
      readTable(pasted).rows.map(({ cells }) => cells.c0),
      cells.map(([first]) => first),
    );
  }
  assert.deepEqual(splitOps([]), [[]]);
});

test("clipboard quotes close only at a cell's end, and hostile text parses in linear time", () => {
  assert.deepEqual(parseCells('"a\tb"\t"say ""hi"""\n"line\none"\t"open'), [
    ["a\tb", 'say "hi"'],
    ["line\none", '"open'],
  ]);
  assert.deepEqual(parseCells('"a"b\t""\t\n'), [['"a"b', "", ""]]);
  const started = performance.now();
  for (const text of ['"\t'.repeat(400_000), '"a\t'.repeat(400_000), "\t".repeat(400_000)])
    parseCells(text);
  parseCells('"' + '""'.repeat(400_000) + "\t");
  assert.ok(performance.now() - started < 3_000);
});

test("Escape after someone else's write leaves their value", () => {
  const cancel = { type: "cancel" };
  const input = (text) => ({ type: "input", text });
  const unsaved = run([edit(a1, "A"), input("Mine"), { type: "stored", value: "Theirs" }, cancel]);
  assert.deepEqual(unsaved.writes, []);
  // The same after a pause wrote part of this person's text.
  const saved = run([
    edit(a1, "A"),
    input("Mi"),
    { type: "pause" },
    { type: "stored", value: "Mi" },
    input("Mine"),
    { type: "stored", value: "Theirs" },
    cancel,
  ]);
  assert.deepEqual(saved.writes, [["a", "Mi"]]);
});

test("a refused undo stays to be taken back later", () => {
  const table = (one) => ({
    title: "",
    columns: [{ id: "one", name: "One", type: "text" }],
    rows: [{ id: "a", cells: { one } }],
  });
  const history = new TableHistory();
  const ops = [{ op: "upsert_row", id: "a", cells: { one: "new" }, create: false }];
  history.record(table("old"), ops, table("new"));
  assert.equal(
    history.undo(table("new"), () => null),
    false,
  );
  assert.deepEqual([history.canUndo, history.canRedo], [true, false]);
  assert.equal(
    history.undo(table("new"), () => table("old")),
    true,
  );
  assert.deepEqual([history.canUndo, history.canRedo], [false, true]);
});
