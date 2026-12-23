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

  // Retryable failure (429 / 5xx / network) transitions to throttled and retries after timer.
  r = stateBridgeTransition(s, { type: "retryable" });
  s = r.state;
  assert.equal(s.status, "throttled");
  assert.deepEqual(r.effects, [{ type: "schedule_retry" }]);

  r = stateBridgeTransition(s, { type: "retry_timer" });
  s = r.state;
  assert.equal(s.status, "in_flight");

  // Two more refusals (total 3 consecutive) suspend the bridge and schedule cooldown recovery.
  s = stateBridgeTransition(s, { type: "refused" }).state;
  assert.equal(s.status, "idle");
  s = stateBridgeTransition(s, { type: "patch", patch: { threshold: 0.9 } }).state;
  s = stateBridgeTransition(s, { type: "debounce_fired" }).state;
  r = stateBridgeTransition(s, { type: "refused" });
  s = r.state;
  assert.equal(s.status, "suspended");
  assert.deepEqual(r.effects, [{ type: "schedule_cooldown" }]);

  // Suspended ignores further patches until resume().
  assert.equal(
    stateBridgeTransition(s, { type: "patch", patch: { threshold: 1 } }).state.status,
    "suspended",
  );
  assert.equal(stateBridgeTransition(s, { type: "resume" }).state.status, "idle");
});

test("bridge preserves pending newer edit on refusal, settles skipped remote updates, and recovers after cooldown", async () => {
  const scheduler = new TestScheduler((a, b) => assert.deepEqual(a, b));
  let resolveFirst;
  let call = 0;
  const settledReasons = [];
  const localChecks = [];
  const bridge = createViewStateBridge({
    persistence: PERSISTENCE,
    canWrite: true,
    debounceMs: 10,
    retryMs: 20,
    cooldownMs: 50,
    scheduler,
    send: async () => {
      call++;
      if (call === 1) return new Promise((resolve) => (resolveFirst = resolve));
      if (call === 2) return "ok";
      return "retryable";
    },
    onSettled: (reason) => {
      settledReasons.push(reason);
      localChecks.push(bridge.hasLocalKey("threshold"));
    },
  });

  const microtasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  // Patch A starts in flight; newer Patch B arrives while A is in flight.
  bridge.propose({ threshold: 0.6 });
  scheduler.flush();
  assert.equal(bridge.status, "in_flight");
  bridge.propose({ threshold: 0.8 });
  assert.equal(bridge.hasLocalKey("threshold"), true);

  // Patch A is refused while Patch B is pending: onSettled("refused") sees hasLocalKey === true so B is NOT clobbered.
  resolveFirst("refused");
  await microtasks();
  assert.deepEqual(settledReasons, ["refused"]);
  assert.equal(localChecks[0], true);

  // Patch B flushes and acks: onSettled("ack") fires with hasLocalKey === false (only skipped remote keys replay; no snap-back).
  scheduler.flush();
  await microtasks();
  assert.deepEqual(settledReasons, ["refused", "ack"]);
  assert.equal(localChecks[1], false);

  // Three consecutive retryable failures suspend, fire onSettled("suspended"),
  // ignore edits made during cooldown, and fire onSettled("resumed") after cooldownMs so dropped edits revert.
  bridge.propose({ threshold: 0.9 });
  for (let i = 0; i < 4; i++) {
    scheduler.flush();
    await microtasks();
    if (bridge.status === "suspended") {
      bridge.propose({ threshold: 0.95 }); // dropped during cooldown
    }
  }
  assert.equal(bridge.status, "idle", "bridge auto-recovers after cooldown");
  assert.ok(settledReasons.includes("suspended"), "onSettled('suspended') fired");
  assert.equal(
    settledReasons.at(-1),
    "resumed",
    "onSettled('resumed') reverts edits made during cooldown",
  );
  bridge.close();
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
