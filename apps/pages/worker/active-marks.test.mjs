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
    { block: "b", type: "touch", start: 7, end: 8 },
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
  const marks = new EditMarks({ block: 4, total: 6 });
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
