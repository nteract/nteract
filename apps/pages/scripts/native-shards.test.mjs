import assert from "node:assert/strict";
import test from "node:test";
import { discoverNativeTests, HEAVY_WEIGHTS, selectNativeShard } from "./native-shards.mjs";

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
