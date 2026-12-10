import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  discoverNativeTests,
  HEAVY_WEIGHTS,
  NATIVE_TEST_DIRS,
  selectNativeShard,
} from "./native-shards.mjs";

test("NATIVE_TEST_DIRS matches the *.test.mjs globs in package.json's test script", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const globs = [...String(pkg.scripts?.test ?? "").matchAll(/(\S+)\/\*\.test\.mjs\b/g)].map(
    (m) => m[1],
  );
  assert.deepEqual([...NATIVE_TEST_DIRS].sort(), [...globs].sort());
});

test("every HEAVY_WEIGHTS entry refers to an existing native test file", () => {
  const discovered = new Set(discoverNativeTests().map((entry) => entry.name));
  for (const name of Object.keys(HEAVY_WEIGHTS)) {
    assert.ok(discovered.has(name), `stale HEAVY_WEIGHTS entry: ${name}`);
  }
});

test("selectNativeShard covers every native test file once and separates the top 4", () => {
  const all = discoverNativeTests();
  const shards = [1, 2, 3, 4].map((index) => selectNativeShard({ index, total: 4 }));
  const flat = shards.flat();
  assert.equal(flat.length, all.length);
  assert.deepEqual([...flat].sort(), all.map((entry) => entry.name).sort());

  const top4 = new Set([
    "viewer/main-startup.test.mjs",
    "model/concurrent-edits.test.mjs",
    "worker/listing-source.test.mjs",
    "model/node-addresses.test.mjs",
  ]);
  for (const shard of shards) {
    const count = shard.filter((name) => top4.has(name)).length;
    assert.equal(count, 1);
  }
});
