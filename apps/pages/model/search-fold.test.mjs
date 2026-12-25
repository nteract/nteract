import test from "node:test";
import assert from "node:assert/strict";
import { firstLiteralMatch, literalMatches } from "./search-fold.ts";

const found = (text, ...terms) =>
  [...literalMatches(text, terms)].map(([start, end]) => text.slice(start, end));

test("literal matches ignore case and name offsets in the original text", () => {
  assert.deepEqual(found("Fade, FADE, a.*b", "fade", "A.*B"), ["Fade", "FADE", "a.*b"]);
  assert.deepEqual(found("aaa", "AA"), ["aa", "aa"]);
  assert.deepEqual(found("none", "x"), []);
  // "İ" lowercases to two units, so offsets after it move.
  assert.deepEqual(found("İİ 🌊 Needle", "needle"), ["Needle"]);
  assert.deepEqual(found("İstanbul", "i"), ["İ"]);
  // A final sigma matches the capital and the other lowercase form.
  assert.deepEqual(found("ΟΔΟΣ οδος", "ΟΔΟΣ"), ["ΟΔΟΣ", "οδος"]);
  assert.deepEqual(found("ΟΔΟΣΑ", "οδος"), ["ΟΔΟΣ"]);
});

test("the first match is the earliest of any term", () => {
  assert.deepEqual(firstLiteralMatch("one Two three", ["THREE", "two"]), [4, 7]);
  assert.equal(firstLiteralMatch("one", ["two"]), null);
});
