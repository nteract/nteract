// The render page's lifecycle: every state against every event, and the
// settle watch's deadline on virtual time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import { RENDER_LOAD_MS, RENDER_TIMEOUT } from "./render-route.ts";
import {
  LINK_USED,
  RENDER_DEADLINE_MS,
  loadDeadline,
  RENDER_INITIAL,
  RENDER_POLL_MS,
  renderStateAttribute,
  renderTransition,
  settleWatch,
} from "./render-machine.ts";

const error = (code) => ({ code, message: `${code} message` });
const STATES = {
  idle: RENDER_INITIAL,
  exchanging: { name: "exchanging" },
  connecting: { name: "connecting" },
  reading: { name: "reading" },
  drawing: { name: "drawing" },
  settling: { name: "settling" },
  settled: { name: "settled", deadline: false },
  failed: { name: "failed", error: error("render_session_invalid") },
};
const EVENTS = {
  "start with a token": { type: "start", token: true },
  "start without a token": { type: "start", token: false },
  exchanged: { type: "exchanged" },
  connected: { type: "connected" },
  read: { type: "read" },
  drawn: { type: "drawn" },
  widgetsSettled: { type: "widgetsSettled" },
  deadline: { type: "deadline" },
  timedOut: { type: "timedOut" },
  "link used": { type: "refused", error: error(LINK_USED) },
  "another refusal": { type: "refused", error: error("render_link_invalid") },
};
const finish = (code) => ({
  state: { name: "failed", error: error(code) },
  effects: [{ type: "finish" }],
});
const timedOut = {
  state: {
    name: "failed",
    error: { code: RENDER_TIMEOUT, message: "The Page didn't load in time." },
  },
  effects: [{ type: "finish" }],
};
const to = (name, effect, extra = {}) => ({
  state: { name, ...extra },
  effects: [{ type: effect }],
});
const toAll = (name, ...effects) => ({
  state: { name },
  effects: effects.map((type) => ({ type })),
});
// Each state's moves; every pair not listed changes nothing.
const MOVES = {
  idle: {
    "start with a token": toAll("exchanging", "arm", "exchange"),
    "start without a token": toAll("connecting", "arm", "connect"),
  },
  exchanging: {
    exchanged: to("connecting", "connect"),
    "link used": to("connecting", "connect"),
    "another refusal": finish("render_link_invalid"),
    timedOut,
  },
  connecting: {
    connected: to("reading", "read"),
    "link used": finish(LINK_USED),
    "another refusal": finish("render_link_invalid"),
    timedOut,
  },
  reading: {
    read: to("drawing", "draw"),
    "link used": finish(LINK_USED),
    "another refusal": finish("render_link_invalid"),
    timedOut,
  },
  drawing: {
    drawn: toAll("settling", "disarm", "watch"),
    "link used": finish(LINK_USED),
    "another refusal": finish("render_link_invalid"),
    timedOut,
  },
  settling: {
    widgetsSettled: to("settled", "finish", { deadline: false }),
    deadline: to("settled", "finish", { deadline: true }),
    "link used": finish(LINK_USED),
    "another refusal": finish("render_link_invalid"),
  },
  settled: {},
  failed: {},
};

test("the transition table over every state and event", () => {
  for (const [stateName, state] of Object.entries(STATES))
    for (const [eventName, event] of Object.entries(EVENTS)) {
      const expected = MOVES[stateName][eventName] ?? { state, effects: [] };
      const result = renderTransition(state, event);
      assert.deepEqual(result, expected, `${stateName} + ${eventName}`);
      if (!MOVES[stateName][eventName])
        assert.equal(result.state, state, `${stateName} + ${eventName} keeps the same state`);
    }
});

test("the root reads loading until a final state", () => {
  for (const [name, state] of Object.entries(STATES))
    assert.equal(
      renderStateAttribute(state),
      name === "settled" || name === "failed" ? name : "loading",
    );
});

function watch(ready) {
  const scheduler = new VirtualTimeScheduler();
  const seen = [];
  settleWatch(ready, { scheduler }).subscribe((event) =>
    seen.push({ at: scheduler.frame, type: event.type }),
  );
  scheduler.flush();
  return seen;
}

test("the watch settles at the first look that finds every widget done", () => {
  let looks = 0;
  const seen = watch(() => ++looks >= 3);
  assert.deepEqual(seen, [{ at: 3 * RENDER_POLL_MS, type: "widgetsSettled" }]);
});

test("a widget still waiting ends the watch at the deadline, once", () => {
  const seen = watch(() => false);
  assert.deepEqual(seen, [{ at: RENDER_DEADLINE_MS, type: "deadline" }]);
  assert.equal(RENDER_DEADLINE_MS, 20_000);
});

test("the load deadline fires once, at RENDER_LOAD_MS", () => {
  const scheduler = new VirtualTimeScheduler();
  const seen = [];
  loadDeadline({ scheduler }).subscribe((event) =>
    seen.push({ at: scheduler.frame, type: event.type }),
  );
  scheduler.flush();
  assert.deepEqual(seen, [{ at: RENDER_LOAD_MS, type: "timedOut" }]);
  assert.equal(RENDER_LOAD_MS, 20_000);
});
