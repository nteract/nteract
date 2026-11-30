import assert from "node:assert/strict";
import { test } from "node:test";
import { searchIndexEnabled, searchIndexEpoch } from "./search-gate.mjs";

test("the search gate's value is an epoch label; anything else is off", () => {
  for (const [value, label] of [
    ["1", "1"],
    [" 2026-12.a_b ", "2026-12.a_b"],
    ["x".repeat(32), "x".repeat(32)],
  ]) {
    assert.equal(searchIndexEpoch({ PAGES_SEARCH_INDEX: value }), label, value);
    assert.equal(searchIndexEnabled({ PAGES_SEARCH_INDEX: value }), true, value);
  }
  for (const value of [undefined, "", "  ", "false", "x".repeat(33), "a b", "on!", 1, true]) {
    assert.equal(searchIndexEpoch({ PAGES_SEARCH_INDEX: value }), null, String(value));
    assert.equal(searchIndexEnabled({ PAGES_SEARCH_INDEX: value }), false, String(value));
  }
  assert.equal(searchIndexEpoch(undefined), null);
});
