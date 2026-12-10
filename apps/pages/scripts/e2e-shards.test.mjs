import assert from "node:assert/strict";
import test from "node:test";
import {
  orderForConcurrency,
  parseJobsSpec,
  parseShardSpec,
  partitionSuites,
} from "./e2e-shards.mjs";

test("parseShardSpec accepts 1-based index/total and rejects malformed or oversized values", () => {
  assert.deepEqual(parseShardSpec("1/4"), { index: 1, total: 4 });
  assert.deepEqual(parseShardSpec(" 4/4 "), { index: 4, total: 4 });
  for (const bad of ["", "0/4", "5/4", "1/0", "1/65", "1", "a/b", "-1/4"]) {
    assert.throws(() => parseShardSpec(bad), /Invalid --shard value/);
  }
});

test("partitionSuites validates bounds and falls back to default weight for invalid weights", () => {
  const suites = [
    { name: "zero", weight: 0 },
    { name: "neg", weight: -5 },
    { name: "nan", weight: Number.NaN },
    { name: "absent" },
  ];
  assert.throws(() => partitionSuites(suites, { index: 5, total: 4 }), /Invalid shard/);
  assert.throws(() => partitionSuites(suites, { index: 1, total: 65 }), /Invalid shard/);
  const shards = [1, 2].map((index) => partitionSuites(suites, { index, total: 2 }));
  assert.deepEqual(
    shards.map((s) => s.map((item) => item.name)),
    [
      ["zero", "nan"],
      ["neg", "absent"],
    ],
  );
});

test("partitionSuites produces disjoint complete shards in original order", () => {
  const suites = [
    { name: "a", weight: 95 },
    { name: "b", weight: 10 },
    { name: "c", weight: 82 },
    { name: "d", weight: 79 },
    { name: "e", weight: 74 },
    { name: "f", weight: 65 },
    { name: "g", weight: 46 },
    { name: "h", weight: 45 },
    { name: "i", weight: 12 },
    { name: "j" },
  ];

  const shards = [1, 2, 3, 4].map((index) => partitionSuites(suites, { index, total: 4 }));
  const seen = shards.flat().map((s) => s.name);
  assert.equal(seen.length, suites.length);
  assert.deepEqual([...seen].sort(), suites.map((s) => s.name).sort());

  // Each shard keeps the suites' original relative order.
  const indexOf = new Map(suites.map((s, i) => [s.name, i]));
  for (const shard of shards) {
    const positions = shard.map((s) => indexOf.get(s.name));
    assert.deepEqual(
      positions,
      [...positions].sort((a, b) => a - b),
    );
  }

  // The four heaviest suites land on four distinct shards.
  const heavy = new Set(["a", "c", "d", "e"]);
  for (const shard of shards) {
    const count = shard.filter((s) => heavy.has(s.name)).length;
    assert.equal(count, 1);
  }
});

test("parseJobsSpec accepts 1..8 and rejects invalid values", () => {
  assert.equal(parseJobsSpec("1"), 1);
  assert.equal(parseJobsSpec(" 2 "), 2);
  assert.equal(parseJobsSpec("8"), 8);
  for (const bad of ["", "0", "9", "-1", "2.5", "abc"]) {
    assert.throws(() => parseJobsSpec(bad), /Invalid --jobs value/);
  }
});

test("orderForConcurrency puts heaviest suites first with stable tie-breaking", () => {
  const suites = [
    { name: "small-a" },
    { name: "big", weight: 90 },
    { name: "small-b", weight: 10 },
    { name: "med", weight: 45 },
  ];
  assert.deepEqual(
    orderForConcurrency(suites).map((s) => s.name),
    ["big", "med", "small-a", "small-b"],
  );
});
