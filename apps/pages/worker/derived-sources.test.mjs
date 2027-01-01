// A crashed Sift stays crashed for its isolate, so these tests have a file, and
// with it a process, to themselves.
import assert from "node:assert/strict";
import test from "node:test";
import * as sift from "#sift-wasm";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { deriveTables } from "./derive-table.ts";
import { computeDerivations } from "./derived-sources.ts";
import { siftTrapped } from "./sift-health.ts";

const definition = { from: "runs", last: 1 };
const bucket = { get: async () => ({ body: new Blob(["rows"]).stream() }) };
const pending = (defined, media_type = PARQUET_MEDIA_TYPE) => ({
  source_id: "daily",
  definition,
  input: { asset_id: "a".repeat(64), media_type, revision: "1" },
  defined,
});
const compute = (...items) =>
  computeDerivations(items, { bucket, pageId: "5e0c1a4e-7d2b-4c1e-9f3a-0b1c2d3e4f50" });

test("an input that crashes Sift is a problem, and nothing calls Sift again", () => {
  const calls = [];
  const crashing = {
    allocated_bytes: () => 0,
    set_allocation_cap: (cap) => calls.push(cap),
    load_parquet_bounded() {
      throw new WebAssembly.RuntimeError("unreachable");
    },
    free: () => assert.fail("freed in a crashed instance"),
  };
  for (const _ of [1, 2]) {
    const [result] = deriveTables(crashing, new Uint8Array(), [definition]);
    assert.equal(result.problem.code, "unreadable_input");
  }
  assert.ok(siftTrapped(crashing));
  assert.equal(calls.length, 1);
});

test("after a crash a new definition is told to retry, and a refreshed input is still written", async () => {
  const { markSiftTrapped } = await import("./sift-health.ts");
  markSiftTrapped(await import("#sift-wasm"));
  assert.ok(siftTrapped(sift));
  await assert.rejects(compute(pending(true)), (error) => error.status === 503);
  // A definition over CSV can't work whatever Sift does, so it isn't a retry.
  await assert.rejects(
    compute(pending(true, "text/csv"), pending(false)),
    (error) => error.status === 400 && /reads Parquet/.test(error.message),
  );
  const [{ result }] = await compute(pending(false));
  assert.equal(result.problem.code, "unreadable_input");
});
