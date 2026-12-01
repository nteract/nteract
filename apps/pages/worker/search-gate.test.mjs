import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SEARCH_INDEX_EPOCH,
  searchIndexEnabled,
  searchIndexEpoch,
} from "./search-gate.mjs";

test("search is on by default, off with false, and on under any other valid label", () => {
  assert.equal(DEFAULT_SEARCH_INDEX_EPOCH, "1");
  for (const [value, label] of [
    // Unset, or empty after trimming: on under the default label.
    [undefined, DEFAULT_SEARCH_INDEX_EPOCH],
    [null, DEFAULT_SEARCH_INDEX_EPOCH],
    ["", DEFAULT_SEARCH_INDEX_EPOCH],
    ["  ", DEFAULT_SEARCH_INDEX_EPOCH],
    ["1", "1"],
    ["2", "2"],
    [" 2026-12.a_b ", "2026-12.a_b"],
    ["x".repeat(32), "x".repeat(32)],
    // wrangler `vars` can hold a number or a boolean: read as its string.
    [2, "2"],
    [true, "true"],
  ]) {
    assert.equal(searchIndexEpoch({ PAGES_SEARCH_INDEX: value }), label, String(value));
    assert.equal(searchIndexEnabled({ PAGES_SEARCH_INDEX: value }), true, String(value));
  }
  assert.equal(searchIndexEpoch({}), DEFAULT_SEARCH_INDEX_EPOCH);
  assert.equal(searchIndexEpoch(undefined), DEFAULT_SEARCH_INDEX_EPOCH);
  // The off values in any case, and every value that is not a valid label,
  // are off: `off` or `0` is never a label, and a typo never runs under the
  // default label.
  for (const value of [
    "false",
    " false ",
    false,
    "FALSE",
    "0",
    0,
    "off",
    "Off",
    "no",
    "x".repeat(33),
    "a b",
    "on!",
    "FALSE!",
  ]) {
    assert.equal(searchIndexEpoch({ PAGES_SEARCH_INDEX: value }), null, String(value));
    assert.equal(searchIndexEnabled({ PAGES_SEARCH_INDEX: value }), false, String(value));
  }
});
