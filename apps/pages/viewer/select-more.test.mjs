import test from "node:test";
import assert from "node:assert/strict";
import { selectMore } from "./select-more.ts";

const text = "Survey teams walked the ridge. They logged each marker.";
const pick = (range) => {
  const next = selectMore(text, range);
  return text.slice(next.from, next.to);
};
const at = (needle) => text.indexOf(needle);

test("a caret in a word selects the word", () => {
  assert.equal(pick({ from: at("walked") + 2, to: at("walked") + 2 }), "walked");
  assert.equal(pick({ from: 0, to: 0 }), "Survey");
});

test("a caret after a word, or in the space after it, selects that word", () => {
  assert.equal(pick({ from: at(" walked"), to: at(" walked") }), "teams");
  assert.equal(pick({ from: text.length, to: text.length }), "marker");
});

test("part of a word grows to the word", () => {
  assert.equal(pick({ from: at("walked") + 1, to: at("walked") + 3 }), "walked");
});

test("a word grows to its sentence, without the space after it", () => {
  const word = { from: at("walked"), to: at("walked") + 6 };
  assert.equal(pick(word), "Survey teams walked the ridge.");
  const second = { from: at("logged"), to: at("logged") + 6 };
  assert.equal(pick(second), "They logged each marker.");
});

test("several words grow to their sentence", () => {
  assert.equal(pick({ from: at("teams"), to: at("the") }), "Survey teams walked the ridge.");
});

test("a sentence, or a selection across sentences, grows to the paragraph", () => {
  assert.equal(pick({ from: 0, to: at(" They") }), text);
  assert.equal(pick({ from: at("ridge"), to: at("logged") }), text);
});

test("the whole paragraph stays as it is", () => {
  assert.deepEqual(selectMore(text, { from: 0, to: text.length }), { from: 0, to: text.length });
});

test("a reversed range and an empty paragraph are handled", () => {
  assert.equal(pick({ from: at("walked") + 3, to: at("walked") + 1 }), "walked");
  assert.deepEqual(selectMore("", { from: 0, to: 0 }), { from: 0, to: 0 });
});

test("a one-sentence paragraph goes from a word to all of it", () => {
  const one = "Measured on foot.";
  assert.deepEqual(selectMore(one, { from: 0, to: 8 }), { from: 0, to: one.length });
});
