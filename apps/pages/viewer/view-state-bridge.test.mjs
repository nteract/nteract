// Pure transition table + RxJS edge controller tests for ViewStateBridge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TestScheduler } from "rxjs/testing";
import {
  INITIAL_BRIDGE_STATE,
  createViewStateBridge,
  filterWritablePatch,
  stateBridgeTransition,
  writablePersistedKeys,
} from "./view-state-bridge.ts";

const PERSISTENCE = {
  threshold: { scope: "shared", type: "number" },
  selectedRun: { scope: "channel", name: "selection.run", mode: "read-write", type: "string" },
  readonlyNote: { scope: "channel", name: "notes.ro", mode: "read", type: "string" },
};

test("filterWritablePatch strips undeclared and read-only channel keys", () => {
  assert.deepEqual(writablePersistedKeys(PERSISTENCE), ["threshold", "selectedRun"]);
  assert.deepEqual(
    filterWritablePatch(
      { threshold: 0.8, selectedRun: "r1", readonlyNote: "nope", hoveredId: "r2" },
      PERSISTENCE,
    ),
    { threshold: 0.8, selectedRun: "r1" },
  );
});

test("stateBridgeTransition coalesces drags, backs off on 429, and suspends after 3 refusals", () => {
  let s = INITIAL_BRIDGE_STATE;
  let r = stateBridgeTransition(s, { type: "patch", patch: { threshold: 0.6 } });
  s = r.state;
  assert.equal(s.status, "buffering");
  assert.deepEqual(r.effects, [{ type: "schedule_debounce" }]);

  r = stateBridgeTransition(s, { type: "patch", patch: { threshold: 0.7 } });
  s = r.state;
  assert.deepEqual(s.pending, { threshold: 0.7 });

  r = stateBridgeTransition(s, { type: "debounce_fired" });
  s = r.state;
  assert.equal(s.status, "in_flight");
  assert.deepEqual(r.effects, [{ type: "send", patch: { threshold: 0.7 } }]);

  // Patch arriving while in_flight coalesces into pending.
  r = stateBridgeTransition(s, { type: "patch", patch: { threshold: 0.8 } });
  s = r.state;
  assert.equal(s.status, "in_flight");
  assert.deepEqual(s.pending, { threshold: 0.8 });

  // Ack immediately sends coalesced pending patch.
  r = stateBridgeTransition(s, { type: "ack" });
  s = r.state;
  assert.equal(s.status, "in_flight");
  assert.deepEqual(r.effects, [{ type: "send", patch: { threshold: 0.8 } }]);

  // Rate-limited transitions to throttled and retries after timer.
  r = stateBridgeTransition(s, { type: "rate_limited" });
  s = r.state;
  assert.equal(s.status, "throttled");
  assert.deepEqual(r.effects, [{ type: "schedule_retry" }]);

  r = stateBridgeTransition(s, { type: "retry_timer" });
  s = r.state;
  assert.equal(s.status, "in_flight");

  // Two more refusals (total 3 consecutive) suspend the bridge.
  s = stateBridgeTransition(s, { type: "refused" }).state;
  assert.equal(s.status, "idle");
  s = stateBridgeTransition(s, { type: "patch", patch: { threshold: 0.9 } }).state;
  s = stateBridgeTransition(s, { type: "debounce_fired" }).state;
  r = stateBridgeTransition(s, { type: "refused" });
  s = r.state;
  assert.equal(s.status, "suspended");

  // Suspended ignores further patches until resume().
  assert.equal(
    stateBridgeTransition(s, { type: "patch", patch: { threshold: 1 } }).state.status,
    "suspended",
  );
  assert.equal(stateBridgeTransition(s, { type: "resume" }).state.status, "idle");
});

test("createViewStateBridge debounces with RxJS virtual time and skips writes when read-only", async () => {
  const sent = [];
  const scheduler = new TestScheduler((a, b) => assert.deepEqual(a, b));
  const ro = createViewStateBridge({
    persistence: PERSISTENCE,
    canWrite: false,
    scheduler,
    send: async (patch) => {
      sent.push(patch);
      return "ok";
    },
  });
  ro.propose({ threshold: 0.9 });
  scheduler.flush();
  assert.deepEqual(sent, []);

  const bridge = createViewStateBridge({
    persistence: PERSISTENCE,
    canWrite: true,
    debounceMs: 80,
    scheduler,
    send: async (patch) => {
      sent.push(patch);
      return "ok";
    },
  });
  bridge.propose({ threshold: 0.6, hoveredId: "ignored" });
  bridge.propose({ threshold: 0.75 });
  scheduler.flush();
  await Promise.resolve();
  assert.deepEqual(sent, [{ threshold: 0.75 }]);
  bridge.close();
});
