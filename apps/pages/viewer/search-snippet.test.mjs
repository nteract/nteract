import assert from "node:assert/strict";
import test from "node:test";
import { snippetSegments } from "./search-snippet.mjs";

const runs = (text, marks) =>
  snippetSegments({ text, marks }).map(({ text: part, marked }) => (marked ? `[${part}]` : part));

test("marks become marked runs, in order, that join back to the text", () => {
  assert.deepEqual(
    runs("The heron nested by the reservoir.", [
      [4, 9],
      [24, 33],
    ]),
    ["The ", "[heron]", " nested by the ", "[reservoir]", "."],
  );
  assert.deepEqual(runs("heron", [[0, 5]]), ["[heron]"]);
  assert.deepEqual(runs("no match here", []), ["no match here"]);
  assert.deepEqual(
    runs("unsorted ranges", [
      [9, 15],
      [0, 8],
    ]),
    ["[unsorted]", " ", "[ranges]"],
  );
  assert.deepEqual(
    runs("adjacent", [
      [0, 3],
      [3, 8],
    ]),
    ["[adj]", "[acent]"],
  );
});

test("ranges are clamped to the text; empty, reversed, overlapping and malformed ones are ignored", () => {
  assert.deepEqual(
    runs("heron", [
      [-3, 2],
      [3, 99],
    ]),
    ["[he]", "r", "[on]"],
  );
  assert.deepEqual(
    runs("heron", [
      [2, 2],
      [4, 1],
      [7, 9],
    ]),
    ["heron"],
  );
  assert.deepEqual(
    runs("kingfisher", [
      [0, 4],
      [2, 6],
      [4, 10],
    ]),
    ["[king]", "[fisher]"],
  );
  assert.deepEqual(runs("heron", [[1.5, 3], ["0", 2], [1], null, [0, 2, 3]]), ["heron"]);
  assert.deepEqual(runs("heron", "0-2"), ["heron"]);
  // UTF-16 ranges: an emoji is two code units.
  assert.deepEqual(runs("🐦 heron", [[3, 8]]), ["🐦 ", "[heron]"]);
});

test("a snippet without text has no runs", () => {
  assert.deepEqual(snippetSegments({ text: "", marks: [[0, 1]] }), []);
  assert.deepEqual(snippetSegments(null), []);
  assert.deepEqual(snippetSegments({ marks: [] }), []);
});
