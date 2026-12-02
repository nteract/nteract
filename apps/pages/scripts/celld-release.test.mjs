import test from "node:test";
import assert from "node:assert/strict";
import { parseRuntimeVersion } from "./celld-release.mjs";

test("version parsing tolerates allocator diagnostics without accepting ambiguous builds", () => {
  assert.equal(parseRuntimeVersion("celld 0.6.3\n"), "celld 0.6.3");
  assert.equal(
    parseRuntimeVersion("WARN allocator background thread unavailable\r\ncelld 0.6.3\r\n"),
    "celld 0.6.3",
  );
  for (const value of [
    undefined,
    "",
    "celld 0.6.3 (debug)",
    "celld 0.6.3\ncelld 0.6.4",
    "celld 0.6.3\ncelld custom",
    "celld 0.6.3\ncelld 0.6.3",
  ])
    assert.throws(() => parseRuntimeVersion(value), /canonical celld release/);
});
