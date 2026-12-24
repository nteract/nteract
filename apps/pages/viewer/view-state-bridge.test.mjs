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
    send: async (write) => {
      sent.push(write);
      return "ok";
    },
  });
  ro.propose({ threshold: 0.9 });
  ro.reset(["threshold"]);
  scheduler.flush();
  assert.deepEqual(sent, []);

  const bridge = createViewStateBridge({
    persistence: PERSISTENCE,
    canWrite: true,
    debounceMs: 80,
    scheduler,
    send: async (write) => {
      sent.push(write);
      return "ok";
    },
  });
  bridge.propose({ threshold: 0.6, hoveredId: "ignored" });
  bridge.propose({ threshold: 0.75 });
  scheduler.flush();
  await Promise.resolve();
  assert.deepEqual(sent, [{ patch: { threshold: 0.75 } }]);
  bridge.close();
});

const bridgeState = (fields) => ({ ...INITIAL_BRIDGE_STATE, ...fields });
const step = (state, event) => stateBridgeTransition(bridgeState(state), event);
const reset = { type: "reset", keys: ["threshold"] };

test("a reset with nothing in flight drops the edits it covers and goes out at once", () => {
  assert.deepEqual(step({}, reset), {
    state: bridgeState({ status: "in_flight", inFlightReset: ["threshold"] }),
    effects: [{ type: "cancel_timers" }, { type: "send", reset: ["threshold"] }],
  });

  // The other key's edit is kept, and follows the reset's answer.
  const buffering = step(
    { status: "buffering", pending: { threshold: 0.9, selectedRun: "r1" } },
    reset,
  );
  assert.deepEqual(buffering, {
    state: bridgeState({
      status: "in_flight",
      pending: { selectedRun: "r1" },
      inFlightReset: ["threshold"],
    }),
    effects: [{ type: "cancel_timers" }, { type: "send", reset: ["threshold"] }],
  });
  const acked = stateBridgeTransition(buffering.state, { type: "ack" });
  assert.deepEqual(acked.effects, [{ type: "send", patch: { selectedRun: "r1" } }]);
  assert.equal(acked.state.inFlightReset, null);
});

test("a reset waits for the save in flight, whatever its answer, and runs last", () => {
  const queued = step(
    { status: "in_flight", inFlight: { threshold: 0.8 }, pending: { threshold: 0.9 } },
    reset,
  );
  assert.deepEqual(queued.effects, [], "nothing is sent beside the save in flight");
  assert.equal(queued.state.pending, null);
  assert.deepEqual(queued.state.pendingReset, ["threshold"]);

  for (const type of ["ack", "refused"]) {
    const next = stateBridgeTransition(queued.state, { type });
    assert.deepEqual(next.effects, [{ type: "send", reset: ["threshold"] }], type);
    assert.deepEqual(next.state.inFlightReset, ["threshold"], type);
  }

  // A save to retry is older than the reset, so its key isn't sent again.
  const throttled = stateBridgeTransition(queued.state, { type: "retryable" });
  assert.equal(throttled.state.status, "throttled");
  assert.equal(throttled.state.pending, null);
  assert.deepEqual(stateBridgeTransition(throttled.state, { type: "retry_timer" }).effects, [
    { type: "send", reset: ["threshold"] },
  ]);

  // Pressed while throttled, it also takes the retry's place.
  const pressed = step({ status: "throttled", pending: { threshold: 0.8 }, failures: 1 }, reset);
  assert.deepEqual(pressed.effects, []);
  assert.deepEqual(stateBridgeTransition(pressed.state, { type: "retry_timer" }).effects, [
    { type: "send", reset: ["threshold"] },
  ]);
});

test("an edit made after a reset wins over it", () => {
  const edit = { type: "patch", patch: { threshold: 0.3 } };
  // Still queued: the edit replaces it.
  const queued = step(
    { status: "in_flight", inFlight: { threshold: 0.8 }, pendingReset: ["threshold"] },
    edit,
  );
  assert.equal(queued.state.pendingReset, null);
  assert.deepEqual(stateBridgeTransition(queued.state, { type: "ack" }).effects, [
    { type: "send", patch: { threshold: 0.3 } },
  ]);
  // Already sent and then failed: only the edit is retried.
  const sent = step({ status: "in_flight", inFlightReset: ["threshold"] }, edit);
  const failed = stateBridgeTransition(sent.state, { type: "retryable" });
  assert.equal(failed.state.pendingReset, null);
  assert.deepEqual(failed.state.pending, { threshold: 0.3 });
  // With no later edit, the reset itself is retried.
  assert.deepEqual(
    step({ status: "in_flight", inFlightReset: ["threshold"] }, { type: "retryable" }).state
      .pendingReset,
    ["threshold"],
  );
});

test("a reset pressed during the cooldown is sent when it ends", () => {
  const suspended = step({ status: "suspended", failures: 3 }, reset);
  assert.equal(suspended.state.status, "suspended");
  assert.deepEqual(suspended.effects, []);
  const resumed = stateBridgeTransition(suspended.state, { type: "resume" });
  assert.equal(resumed.state.failures, 0);
  assert.deepEqual(resumed.effects, [{ type: "send", reset: ["threshold"] }]);
});

test("no event leaves a key in both the queued patch and the queued reset", () => {
  const statuses = ["idle", "buffering", "in_flight", "throttled", "suspended", "closed"];
  const events = [
    { type: "patch", patch: { threshold: 1 } },
    reset,
    ...["debounce_fired", "flush_now", "ack", "retryable", "refused", "retry_timer"].map(
      (type) => ({ type }),
    ),
    { type: "resume" },
    { type: "close" },
  ];
  const queues = [
    {},
    { pending: { threshold: 0.9 } },
    { pendingReset: ["threshold"] },
    { pending: { selectedRun: "r1" }, pendingReset: ["threshold"] },
  ];
  const flights = [{}, { inFlight: { threshold: 0.8 } }, { inFlightReset: ["threshold"] }];
  for (const status of statuses)
    for (const queue of queues)
      for (const flight of flights)
        for (const event of events) {
          const { state, effects } = step({ status, ...queue, ...flight }, event);
          const at = JSON.stringify({ status, queue, flight, event });
          for (const key of state.pendingReset ?? [])
            assert.ok(!Object.hasOwn(state.pending ?? {}, key), at);
          for (const effect of effects)
            for (const key of effect.reset ?? [])
              assert.ok(!Object.hasOwn(effect.patch ?? {}, key), at);
        }
});

/** A bridge whose requests the test answers one at a time. */
function heldBridge() {
  const scheduler = new TestScheduler((a, b) => assert.deepEqual(a, b));
  const requests = [];
  const settled = [];
  const bridge = createViewStateBridge({
    persistence: PERSISTENCE,
    canWrite: true,
    scheduler,
    send: (write, options) =>
      new Promise((answer) => requests.push({ write, answer, keepalive: options?.keepalive })),
    onSettled: (...args) => settled.push(args),
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return { bridge, scheduler, requests, settled, tick, writes: () => requests.map((r) => r.write) };
}

test("bridge.reset sends only writable keys, after the save in flight, and passes the ack's seq on", async () => {
  const { bridge, scheduler, requests, settled, tick, writes } = heldBridge();
  bridge.reset(["readonlyNote", "hoveredId"]);
  assert.deepEqual(writes(), []);

  bridge.propose({ threshold: 0.8 });
  scheduler.flush();
  bridge.propose({ threshold: 0.9 });
  bridge.reset(["threshold", "readonlyNote"]);
  await tick();
  assert.deepEqual(writes(), [{ patch: { threshold: 0.8 } }]);
  assert.equal(bridge.hasLocalKey("threshold"), true);

  const live_state = { shared: { threshold: 0.8 }, channels: {} };
  requests[0].answer({ status: "ok", live_state, state_seq: 3 });
  await tick();
  assert.deepEqual(settled, [["ack", live_state, 3]]);
  assert.deepEqual(writes(), [{ patch: { threshold: 0.8 } }, { reset: ["threshold"] }]);
  assert.equal(bridge.hasLocalKey("threshold"), true, "the reset is still unanswered");

  requests[1].answer({ status: "ok", live_state: { shared: {}, channels: {} }, state_seq: 4 });
  await tick();
  assert.equal(bridge.status, "idle");
  assert.equal(bridge.hasLocalKey("threshold"), false);
  bridge.close();
});

test("a flush waits for the save in flight even on pagehide so Reset never races an earlier save", async () => {
  for (const unloading of [false, true]) {
    const { bridge, scheduler, requests, tick, writes } = heldBridge();
    bridge.propose({ threshold: 0.8 });
    scheduler.flush();
    bridge.propose({ selectedRun: "r1" });
    bridge.reset(["threshold"]);
    bridge.flush({ unloading });
    bridge.close();
    await tick();
    const last = { patch: { selectedRun: "r1" }, reset: ["threshold"] };
    assert.deepEqual(writes(), [{ patch: { threshold: 0.8 } }]);
    requests[0].answer("ok");
    await tick();
    assert.deepEqual(writes(), [{ patch: { threshold: 0.8 } }, last]);
    assert.equal(requests[1].keepalive, true);
  }
});

test("a queued Reset survives a third failed save into suspended cooldown and runs on resume", () => {
  let s = {
    ...INITIAL_BRIDGE_STATE,
    status: "in_flight",
    inFlight: { threshold: 0.8 },
    pendingReset: ["selectedRun"],
    failures: 2,
  };
  const suspended = stateBridgeTransition(s, { type: "refused" }).state;
  assert.equal(suspended.status, "suspended");
  assert.deepEqual(suspended.pendingReset, ["selectedRun"]);
  const resumed = stateBridgeTransition(suspended, { type: "resume" });
  assert.equal(resumed.state.status, "in_flight");
  assert.deepEqual(resumed.effects, [{ type: "send", reset: ["selectedRun"] }]);
});
