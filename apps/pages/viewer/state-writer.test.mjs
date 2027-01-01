import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { TestScheduler } from "rxjs/testing";
import {
  createViewStateWriter,
  initialWriterState,
  reapplyValidStateKeys,
  stateWriterTransition,
} from "./state-writer.ts";
import { stateGenesis } from "../model/view-state-doc.ts";
import { stateDocUuid } from "../shared/document-ids.ts";
import { channelStateKey, viewStateKey } from "../shared/view-state.ts";

const PAGE_ID = "33333333-3333-4333-8333-333333333333";

const viewMeta = {
  view_id: "controls",
  revision: "1",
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

test("createViewStateWriter commits clicks at 0ms, coalesces slider drags, never prunes newer generations, and reports local rejections", async () => {
  const scheduler = new TestScheduler((a, b) => assert.deepEqual(a, b));
  let doc = stateGenesis(await stateDocUuid(PAGE_ID));
  const newerGenKey = viewStateKey("controls", "root", "threshold", 2);
  doc = A.change(doc, (d) => {
    d.values[newerGenKey] = new A.ImmutableString("0.99");
  });

  let commits = 0;
  let flushes = 0;
  let rejections = 0;
  const host = {
    doc: () => doc,
    isReady: () => true,
    whenReady: async () => true,
    change: (fn) => {
      commits++;
      doc = A.change(doc, fn);
      return Promise.resolve();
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
  assert.equal(commits, 1);
  assert.equal(String(doc.values[channelStateKey("confetti.total", 1)]), "1");
  assert.equal(doc.values[channelStateKey("readonly.ch", 1)], undefined);
  assert.equal(
    String(doc.values[newerGenKey]),
    "0.99",
    "browser writes never prune other generations",
  );

  // Rapid drag events during 80 ms coalesce window hold `hasLocalKey` and emit 1 commit at 80 ms.
  writer.propose({ total: 2 });
  writer.propose({ total: 3 });
  writer.propose({ total: 4 });
  assert.equal(commits, 1);
  assert.equal(writer.hasLocalKey("total"), true);
  scheduler.flush();
  assert.equal(commits, 2);
  assert.equal(String(doc.values[channelStateKey("confetti.total", 1)]), "4");
  assert.equal(writer.hasLocalKey("total"), false);

  // Local validation failure calls onRejected without mutating Automerge.
  writer.propose({ total: "not-a-number" });
  assert.equal(commits, 2);
  assert.equal(rejections, 1);

  // Reset commits immediately at 0 ms.
  writer.reset(["total"]);
  assert.equal(commits, 3);
  assert.equal(doc.values[channelStateKey("confetti.total", 1)], undefined);

  // Flush triggers transport flush.
  writer.flush();
  assert.equal(flushes, 1);
  writer.close();
});

test("reapplyValidStateKeys keeps unrelated valid edits and drops stale-generation keys", async () => {
  const kStale = viewStateKey("controls", "root", "threshold", 1);
  const kValid = channelStateKey("confetti.total", 1);
  const acked = stateGenesis(await stateDocUuid(PAGE_ID));
  const before = A.change(A.clone(acked), (d) => {
    d.values[kStale] = new A.ImmutableString("0.7");
    d.values[kValid] = new A.ImmutableString("12");
  });

  // Mounted view now has threshold at gen 2, so gen 1 is dropped while valid channel survives.
  const upgradedMeta = { ...viewMeta, state_since: { threshold: 2 } };
  const reapplied = reapplyValidStateKeys(before, A.clone(acked), new Set([upgradedMeta]));
  assert.ok(reapplied);
  assert.equal(reapplied.values[kStale], undefined);
  assert.equal(String(reapplied.values[kValid]), "12");

  // Reapplying > 16 offline keys splits them into host-legal Automerge changes (<= 16 keys each).
  const manyPersistence = {};
  const manyState = {};
  const manySince = {};
  for (let i = 0; i < 20; i++) {
    manyPersistence[`k${i}`] = { scope: "shared", type: "number" };
    manyState[`k${i}`] = 0;
    manySince[`k${i}`] = 1;
  }
  const manyMeta = {
    view_id: "many",
    revision: "1",
    state: manyState,
    persistence: manyPersistence,
    state_since: manySince,
  };
  const acked2 = stateGenesis(await stateDocUuid(PAGE_ID));
  const before2 = A.change(A.clone(acked2), (d) => {
    for (let i = 0; i < 20; i++) {
      d.values[viewStateKey("many", "root", `k${i}`, 1)] = new A.ImmutableString(String(i + 1));
    }
  });
  const reapplied2 = reapplyValidStateKeys(before2, A.clone(acked2), new Set([manyMeta]));
  assert.ok(reapplied2);
  const changes = A.getChangesSince(reapplied2, A.getHeads(acked2));
  assert.equal(changes.length, 2, "20 reapplied keys split into 2 host-legal changes");
  for (const bytes of changes) {
    assert.ok(A.decodeChange(bytes).ops.length <= 16);
  }
});

test("createViewStateWriter splits coalesced patches by byte size and treats null change() as rejection", async () => {
  const scheduler = new TestScheduler((a, b) => assert.deepEqual(a, b));
  const bigMeta = {
    view_id: "big",
    revision: "1",
    state: { a: "", b: "" },
    persistence: {
      a: { scope: "shared", type: "string" },
      b: { scope: "shared", type: "string" },
    },
    state_since: { a: 1, b: 1 },
  };
  let doc = stateGenesis(await stateDocUuid(PAGE_ID));
  let commits = 0;
  let allowChange = true;
  let rejections = 0;
  const host = {
    doc: () => doc,
    isReady: () => true,
    whenReady: async () => true,
    change: (fn) => {
      if (!allowChange) return null;
      commits++;
      doc = A.change(doc, fn);
      return Promise.resolve();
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

  // Returning null from host.change() invokes onRejected so the frame restores.
  allowChange = false;
  writer.propose({ a: "denied" });
  assert.equal(rejections, 1);
  writer.close();
});
