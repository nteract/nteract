// The render page's lifecycle: every state against every event, and the
// settle watch's deadline on virtual time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import {
  LINK_USED,
  RENDER_DEADLINE_MS,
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
  "link used": { type: "refused", error: error(LINK_USED) },
  "another refusal": { type: "refused", error: error("render_link_invalid") },
};
const finish = (code) => ({
  state: { name: "failed", error: error(code) },
  effects: [{ type: "finish" }],
});
const to = (name, effect, extra = {}) => ({
  state: { name, ...extra },
  effects: [{ type: effect }],
});
// Each state's moves; every pair not listed changes nothing.
const MOVES = {
  idle: {
    "start with a token": to("exchanging", "exchange"),
    "start without a token": to("connecting", "connect"),
  },
  exchanging: {
    exchanged: to("connecting", "connect"),
    "link used": to("connecting", "connect"),
    "another refusal": finish("render_link_invalid"),
  },
  connecting: {
    connected: to("reading", "read"),
    "link used": finish(LINK_USED),
    "another refusal": finish("render_link_invalid"),
  },
  reading: {
    read: to("drawing", "draw"),
    "link used": finish(LINK_USED),
    "another refusal": finish("render_link_invalid"),
  },
  drawing: {
    drawn: to("settling", "watch"),
    "link used": finish(LINK_USED),
    "another refusal": finish("render_link_invalid"),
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
