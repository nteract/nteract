// EditMarks: patches to marks, coalescing and the caps. The transform
// against Automerge cursors is a property in active-nodes.property.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EditMarks, textEdits } from "./active-marks.ts";

const text = (index) => ["blocks", "b", "richText", index];
const splice = (index, value) => ({ action: "splice", path: text(index), value });
const del = (index, length) => ({ action: "del", path: text(index), length });

test("patch shapes reduce to text edits; other block properties are none", () => {
  assert.deepEqual(textEdits(splice(3, "ab")), [
    { block: "b", type: "insert", at: 3, length: 2, opens: false },
  ]);
  assert.deepEqual(textEdits({ action: "insert", path: text(4), values: [{}] }), [
    { block: "b", type: "insert", at: 4, length: 1, opens: true },
  ]);
  assert.deepEqual(textEdits({ action: "del", path: text(2) }), [
    { block: "b", type: "delete", at: 2, length: 1 },
  ]);
  assert.deepEqual(
    textEdits({
      action: "mark",
      path: ["blocks", "b", "richText"],
      marks: [
        { name: "bold", value: true, start: 1, end: 4 },
        { name: "em", value: null, start: 5, end: 5 },
      ],
    }),
    [{ block: "b", type: "touch", start: 1, end: 4 }],
  );
  assert.deepEqual(textEdits({ action: "put", path: [...text(7), "attrs", "level"], value: 2 }), [
    { block: "b", type: "touch", start: 7, end: 8, opens: true },
  ]);
  for (const path of [
    ["blocks", "b"],
    ["blocks", "b", "richText"],
  ])
    assert.deepEqual(textEdits({ action: "put", path, value: "" }), [
      { block: "b", type: "replace" },
    ]);
  assert.deepEqual(
    textEdits({ action: "put", path: ["blocks", "b", "position"], value: "a0" }),
    [],
  );
  assert.deepEqual(textEdits({ action: "put", path: ["title"], value: "T" }), []);
});

test("typing one character at a time holds one mark; other observations stay apart", () => {
  const marks = new EditMarks();
  for (let i = 0; i < 20; i++) marks.record([splice(10 + i, "x")], 1);
  marks.record([splice(5, "y")], 2);
  marks.record([del(29, 1)], 1);
  const blocks = marks.take();
  assert.deepEqual(
    blocks
      .get("b")
      .map(({ start, end, observation }) => [start, end, observation])
      .sort((a, b) => a[2] - b[2]),
    [
      [11, 30, 1],
      [5, 6, 2],
    ],
  );
  assert.equal(marks.size, 0);
});

test("the caps drop the oldest marks and name the newest observation dropped", () => {
  const marks = new EditMarks({ block: 4, total: 6, edits: 256 });
  // Spaced inserts never touch, so each is its own mark.
  for (let observation = 0; observation < 4; observation++)
    assert.equal(marks.record([splice(observation * 10, "x")], observation).dropped, undefined);
  assert.equal(marks.record([splice(100, "x")], 4).dropped, 0);
  assert.equal(marks.size, 4);
  const other = (index) => ({
    action: "splice",
    path: ["blocks", "c", "richText", index],
    value: "x",
  });
  assert.equal(marks.record([other(0), other(10)], 5).dropped, undefined);
  assert.equal(marks.record([other(20)], 6).dropped, 1);
  assert.equal(marks.size, 6);
  const held = [...marks.take().values()].flat().map(({ observation }) => observation);
  assert.deepEqual(held.sort(), [2, 3, 4, 5, 5, 6]);
});

test("replacing a block drops its marks; forgetting an observation drops its marks", () => {
  const marks = new EditMarks();
  marks.record([splice(1, "a"), splice(10, "b")], 1);
  marks.record([splice(20, "c")], 2);
  assert.equal(
    marks.record([{ action: "put", path: ["blocks", "b"], value: {} }], 3).edited,
    false,
  );
  assert.equal(marks.size, 0);
  marks.record([splice(1, "a")], 4);
  marks.record([splice(10, "b")], 5);
  marks.forget((observation) => observation !== 4);
  assert.deepEqual(
    [...marks.take().values()].flat().map(({ observation }) => observation),
    [5],
  );
});

const bold = (start, end) => ({
  action: "mark",
  path: ["blocks", "b", "richText"],
  marks: [{ name: "bold", value: true, start, end }],
});
const marker = (index) => ({ action: "insert", path: text(index), values: [{}] });
/** `observation`'s marks of block b, as `[start, end, collapsed]`. */
const held = (blocks, observation) =>
  (blocks.get("b") ?? [])
    .filter((mark) => mark.observation === observation)
    .map(({ start, end, collapsed }) => [start, end, collapsed ?? false])
    .sort((a, b) => a[0] - b[0]);

test("a conflict patch on a block or its text keeps the marks: the text did not change", () => {
  const marks = new EditMarks();
  marks.record([splice(3, "x")], 1);
  for (const path of [
    ["blocks", "b"],
    ["blocks", "b", "richText"],
  ])
    assert.deepEqual(marks.record([{ action: "conflict", path }], 2), {
      edited: false,
      dropped: undefined,
    });
  assert.deepEqual(held(marks.take(), 1), [[3, 4, false]]);
});

test("a commit past the edit limit for a block drops the block's marks and names itself", () => {
  const marks = new EditMarks({ block: 128, total: 1024, edits: 8 });
  marks.record([splice(0, "a")], 1);
  marks.record([{ action: "splice", path: ["blocks", "c", "richText", 0], value: "c" }], 1);
  const spaced = Array.from({ length: 20 }, (_, i) => splice(10 + i * 3, "x"));
  assert.deepEqual(marks.record(spaced, 2), { edited: true, dropped: 2 });
  const blocks = marks.take();
  assert.equal(blocks.has("b"), false);
  assert.equal(blocks.get("c").length, 1, "other blocks keep their marks");
});

test("a node inserted inside a held range is not part of it", () => {
  const marks = new EditMarks();
  marks.record([bold(2, 12)], 1);
  marks.record([marker(7), splice(8, "Agent A.")], 2);
  assert.deepEqual(held(marks.take(), 1), [
    [2, 7, false],
    [16, 21, false],
  ]);
});

test("a range deleted from its own start is a plain gap; with text before it, or a marker in it, it collapses", () => {
  const marks = new EditMarks();
  marks.record([splice(7, "!")], 1);
  marks.record([del(7, 1)], 2);
  assert.deepEqual(held(marks.take(), 1), [[7, 7, false]]);
  marks.record([splice(9, "x")], 1);
  marks.record([del(7, 5)], 2);
  assert.deepEqual(held(marks.take(), 1), [[7, 7, true]]);
  // The marker also leaves its own gap before it, on the node it follows.
  marks.record([marker(7), splice(8, "New.")], 1);
  marks.record([del(7, 5)], 2);
  assert.deepEqual(held(marks.take(), 1), [
    [7, 7, false],
    [7, 7, true],
  ]);
});

test("a collapsed gap stays right of text appended before it, and is lost when the character after it goes", () => {
  const marks = new EditMarks();
  marks.record([splice(9, "x")], 1);
  marks.record([del(7, 9)], 2);
  marks.record([splice(7, " more")], 3);
  assert.deepEqual(held(marks.take(), 1), [[12, 12, true]]);
  marks.record([splice(9, "x")], 1);
  marks.record([del(7, 9)], 2);
  marks.record([del(7, 1)], 3);
  assert.deepEqual(held(marks.take(), 1), []);
});
