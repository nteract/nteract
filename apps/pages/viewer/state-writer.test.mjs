import test from "node:test";
import assert from "node:assert/strict";
import { TestScheduler } from "rxjs/testing";
import {
  createViewStateWriter,
  initialWriterState,
  stateWriterTransition,
} from "./state-writer.ts";
import { applyStateDelta, channelStateKey, viewStateKey } from "../shared/view-state.ts";

const viewMeta = {
  view_id: "controls",
  view_revision: "1",
  state: { total: 0, threshold: 0.5, readonlyCh: "x" },
  persistence: {
    total: { scope: "channel", name: "confetti.total", type: "number", mode: "read-write" },
    threshold: { scope: "shared", type: "number" },
    readonlyCh: { scope: "channel", name: "readonly.ch", type: "string", mode: "read" },
  },
  state_since: { threshold: 1 },
};

test("stateWriterTransition commits leading edge at 0ms, coalesces during cooling, and resets immediately", () => {
  const s0 = initialWriterState(true);
  assert.equal(s0.status, "idle");

  // Leading-edge propose commits immediately and arms cooldown.
  const s1 = stateWriterTransition(s0, { type: "propose", patch: { total: 1 } });
  assert.equal(s1.state.status, "cooling");
  assert.deepEqual(s1.effects, [{ type: "commit", patch: { total: 1 } }, { type: "arm_cooldown" }]);

  // Rapid proposes during cooling coalesce with no immediate commit.
  const s2 = stateWriterTransition(s1.state, { type: "propose", patch: { total: 2 } });
  const s3 = stateWriterTransition(s2.state, {
    type: "propose",
    patch: { total: 3, threshold: 0.8 },
  });
  assert.deepEqual(s3.effects, []);
  assert.deepEqual(s3.state.pending, { total: 3, threshold: 0.8 });

  // Cooldown timer flushes ONE coalesced commit and stays cooling.
  const s4 = stateWriterTransition(s3.state, { type: "cooldown_timer" });
  assert.equal(s4.state.status, "cooling");
  assert.deepEqual(s4.effects, [
    { type: "commit", patch: { total: 3, threshold: 0.8 } },
    { type: "arm_cooldown" },
  ]);

  // Next cooldown timer with nothing pending returns to idle.
  const s5 = stateWriterTransition(s4.state, { type: "cooldown_timer" });
  assert.equal(s5.state.status, "idle");
  assert.deepEqual(s5.effects, []);

  // Waiting-ready buffers patches and resets until ready fires.
  const w0 = initialWriterState(false);
  const w1 = stateWriterTransition(w0, { type: "propose", patch: { total: 5, threshold: 0.9 } });
  const w2 = stateWriterTransition(w1.state, { type: "reset", keys: ["threshold"] });
  assert.deepEqual(w2.state.pending, { total: 5 });
  assert.deepEqual(w2.state.pendingReset, ["threshold"]);
  const w3 = stateWriterTransition(w2.state, { type: "ready" });
  assert.equal(w3.state.status, "cooling");
  assert.deepEqual(w3.effects, [
    { type: "commit", patch: { total: 5 } },
    { type: "commit", reset: ["threshold"] },
    { type: "arm_cooldown" },
  ]);
});

test("createViewStateWriter commits clicks at 0ms, coalesces slider drags, carries view_revision, and reports local rejections", () => {
  const scheduler = new TestScheduler((a, b) => assert.deepEqual(a, b));
  const newerGenKey = viewStateKey("controls", "root", "threshold", 2);
  let doc = { format: 1, seq: 0, values: { [newerGenKey]: "0.99" } };

  const ops = [];
  let flushes = 0;
  let rejections = 0;
  const host = {
    doc: () => doc,
    isReady: () => true,
    whenReady: async () => true,
    commit: (op, delta) => {
      ops.push(op);
      doc = {
        format: 1,
        seq: doc.seq + 1,
        values: applyStateDelta(doc.values, delta.sets, delta.deletes),
      };
      return true;
    },
    flush: () => {
      flushes++;
    },
    mountedViews: new Set([viewMeta]),
  };

  const writer = createViewStateWriter({
    viewMeta,
    persistence: viewMeta.persistence,
    host,
    coalesceMs: 80,
    scheduler,
    onRejected: () => {
      rejections++;
    },
  });

  // Discrete click commits synchronously at 0 ms; read-only channels are ignored.
  writer.propose({ total: 1, readonlyCh: "ignored" });
  assert.equal(ops.length, 1);
  assert.deepEqual(ops[0], {
    view_id: "controls",
    state_since: { total: 1 },
    patch: { total: 1 },
  });
  assert.equal(doc.values[channelStateKey("confetti.total", 1)], "1");
  assert.equal(doc.values[channelStateKey("readonly.ch", 1)], undefined);
  assert.equal(doc.values[newerGenKey], "0.99", "browser writes never prune other generations");

  // Rapid drag events during 80 ms coalesce window hold `hasLocalKey` and emit 1 commit at 80 ms.
  writer.propose({ total: 2 });
  writer.propose({ total: 3 });
  writer.propose({ total: 4, threshold: 0.75 });
  assert.equal(ops.length, 1);
  assert.equal(writer.hasLocalKey("total"), true);
  scheduler.flush();
  assert.equal(ops.length, 2);
  assert.deepEqual(ops[1], {
    view_id: "controls",
    state_since: { total: 1, threshold: 1 },
    patch: { total: 4, threshold: 0.75 },
  });
  assert.equal(doc.values[channelStateKey("confetti.total", 1)], "4");
  assert.equal(writer.hasLocalKey("total"), false);

  // Local validation failure calls onRejected without committing.
  writer.propose({ total: "not-a-number" });
  assert.equal(ops.length, 2);
  assert.equal(rejections, 1);

  // Reset commits immediately at 0 ms and fences all touched persisted keys by state_since.
  writer.reset(["total", "threshold"]);
  assert.equal(ops.length, 3);
  assert.deepEqual(ops[2], {
    view_id: "controls",
    state_since: { total: 1, threshold: 1 },
    reset: ["total", "threshold"],
  });
  assert.equal(doc.values[channelStateKey("confetti.total", 1)], undefined);

  // Flush triggers transport flush.
  writer.flush();
  assert.equal(flushes, 1);
  writer.close();
});

test("createViewStateWriter splits coalesced patches by byte size and treats false commit() as rejection", () => {
  const scheduler = new TestScheduler((a, b) => assert.deepEqual(a, b));
  const bigMeta = {
    view_id: "big",
    view_revision: "1",
    state: { a: "", b: "" },
    persistence: {
      a: { scope: "shared", type: "string" },
      b: { scope: "shared", type: "string" },
    },
    state_since: { a: 1, b: 1 },
  };
  let doc = { format: 1, seq: 0, values: {} };
  let commits = 0;
  let allowCommit = true;
  let rejections = 0;
  const host = {
    doc: () => doc,
    isReady: () => true,
    whenReady: async () => true,
    commit: (_op, delta) => {
      if (!allowCommit) return false;
      commits++;
      doc = {
        format: 1,
        seq: doc.seq + 1,
        values: applyStateDelta(doc.values, delta.sets, delta.deletes),
      };
      return true;
    },
    flush: () => {},
    mountedViews: new Set([bigMeta]),
  };
  const writer = createViewStateWriter({
    viewMeta: bigMeta,
    persistence: bigMeta.persistence,
    host,
    coalesceMs: 80,
    scheduler,
    onRejected: () => {
      rejections++;
    },
  });

  // Trigger cooldown with a small write, then coalesce two 3 KiB updates that
  // individually fit MAX_PATCH_BYTES (4 KiB) but together exceed it (6 KiB).
  writer.propose({ a: "init" });
  assert.equal(commits, 1);
  writer.propose({ a: "x".repeat(3000) });
  writer.propose({ b: "y".repeat(3000) });
  scheduler.flush();
  assert.equal(commits, 3, "two 3 KiB patches split into two legal commits");
  assert.equal(rejections, 0);

  // Returning false from host.commit() invokes onRejected so the frame restores.
  allowCommit = false;
  writer.propose({ a: "denied" });
  assert.equal(rejections, 1);
  writer.close();
});
