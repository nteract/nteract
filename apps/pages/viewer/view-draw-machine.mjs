// @ts-check
/**
 * One view embed's drawing, as a state machine: what is on screen, and which
 * load is the current one. view-draw.mjs runs it for each embed.
 *
 * Its inputs are plans. A plan is everything one drawing reads: the view at
 * one revision and, for each data name, the source version it resolved to
 * (or none). The interpreter names each plan by a `key`, and keeps the plan
 * itself; this machine compares keys only. A new key is a new drawing.
 *
 * States (each carries `generation`, the number of the newest load started):
 * - waiting: nothing to draw yet; the view document, or the sources document
 *   it reads, is still being found.
 * - unreachable: nothing to draw yet; the view reads a source this tab
 *   hasn't stored, and the Page is offline. It draws once a connection
 *   brings the sources document.
 * - blocked: nothing to draw, and one sentence says why: the view isn't on
 *   this Page, can't be read, or its spec was refused.
 * - loading: the tables for plan `key` are loading as load `generation`.
 *   Whatever was drawn before stays on screen until they arrive.
 * - drawn: plan `key` is drawn.
 * - failed: plan `key` couldn't be shown, for `cause`: its tables didn't
 *   load (`load`) or the chart threw while mounting (`draw`). A sentence
 *   says so, followed by `reason` when a failed load had one.
 * - destroyed: the embed is gone. Nothing runs again.
 *
 * Events:
 * - pending: the view document, or a source it reads, isn't known yet.
 * - unreachable: the view reads a source this tab hasn't stored, and the
 *   Page is offline.
 * - blocked: there is nothing to draw, for `sentence`.
 * - plan: draw plan `key`.
 * - loaded / loadFailed: load `generation` finished or failed. A load that
 *   isn't the current one was cancelled; its answer is ignored. loadFailed
 *   may carry `reason`, the file's own account of why it couldn't be read
 *   (a CSV the converter refused), which the failed state keeps.
 * - drawFailed: drawing load `generation` threw.
 * - destroy: the embed was removed.
 *
 * Effects:
 * - load: load plan `key`'s tables as load `generation`.
 * - cancel: abort load `generation` and free what it decoded.
 * - release: forget failed load `generation`, freeing anything it holds.
 * - draw: replace the drawn chart with load `generation`'s tables, and free
 *   the tables it replaces.
 * - clear: remove the drawn chart and free its tables.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {"load" | "draw"} ViewDrawFailureCause
 * @typedef {
 *   | { name: "waiting"; generation: number }
 *   | { name: "unreachable"; generation: number }
 *   | { name: "blocked"; generation: number; sentence: string }
 *   | { name: "loading"; generation: number; key: string }
 *   | { name: "drawn"; generation: number; key: string }
 *   | { name: "failed"; generation: number; key: string; cause: ViewDrawFailureCause; reason?: string }
 *   | { name: "destroyed"; generation: number }
 * } ViewDrawState
 * @typedef {
 *   | { type: "pending" }
 *   | { type: "unreachable" }
 *   | { type: "blocked"; sentence: string }
 *   | { type: "plan"; key: string }
 *   | { type: "loaded"; generation: number }
 *   | { type: "loadFailed"; generation: number; reason?: string }
 *   | { type: "drawFailed"; generation: number }
 *   | { type: "destroy" }
 * } ViewDrawEvent
 * @typedef {
 *   | { type: "load"; generation: number; key: string }
 *   | { type: "cancel"; generation: number }
 *   | { type: "release"; generation: number }
 *   | { type: "draw"; generation: number }
 *   | { type: "clear" }
 * } ViewDrawEffect
 */

/**
 * @param {boolean} condition
 * @param {string} message
 */
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
/**
 * @param {Record<string, unknown>} value
 * @param {readonly string[]} keys
 */
const only = (value, keys) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};
/** @param {Record<string, unknown>} value */
const generation = (value) =>
  check(
    typeof value.generation === "number" &&
      Number.isSafeInteger(value.generation) &&
      value.generation >= 0,
    "generation must be a whole number",
  );
/** @param {Record<string, unknown>} value */
const positive = (value) =>
  check(
    typeof value.generation === "number" &&
      Number.isSafeInteger(value.generation) &&
      value.generation > 0,
    "generation must be positive",
  );
/** @param {Record<string, unknown>} value */
const key = (value) => check(typeof value.key === "string" && value.key !== "", "key is required");
/** @param {Record<string, unknown>} value */
const sentence = (value) =>
  check(typeof value.sentence === "string" && value.sentence !== "", "sentence is required");
/**
 * @param {string} head
 * @param {readonly string[]} keys
 * @param {...((value: Record<string, unknown>) => void)} checks
 */
const shape =
  (head, keys, ...checks) =>
  /** @param {Record<string, unknown>} value */
  (value) => {
    only(value, [head, ...keys]);
    for (const fn of checks) fn(value);
  };
const settled = shape("type", ["generation"], positive);
const MAX_REASON = 240;
/** @param {Record<string, unknown>} value */
const reason = (value) =>
  check(
    value.reason === undefined ||
      (typeof value.reason === "string" &&
        value.reason !== "" &&
        value.reason.length <= MAX_REASON),
    `reason is 1 to ${MAX_REASON} characters`,
  );
const CAUSES = ["load", "draw"];
/** @param {Record<string, unknown>} value */
const cause = (value) =>
  check(typeof value.cause === "string" && CAUSES.includes(value.cause), "cause is load or draw");

export const STATES = Object.freeze([
  "waiting",
  "unreachable",
  "blocked",
  "loading",
  "drawn",
  "failed",
  "destroyed",
]);

export const viewDrawSpec = Object.freeze({
  name: "view-draw",
  states: STATES,
  events: [
    "pending",
    "unreachable",
    "blocked",
    "plan",
    "loaded",
    "loadFailed",
    "drawFailed",
    "destroy",
  ],
  cases: {
    "blocked/blocked": ["same", "other"],
    "loading/plan": ["same", "other"],
    "drawn/plan": ["same", "other"],
    "failed/plan": ["same", "other"],
    "loading/loaded": ["current", "stale"],
    "loading/loadFailed": ["current", "stale"],
    "drawn/drawFailed": ["current", "stale"],
  },
  validate: {
    states: {
      waiting: shape("name", ["generation"], generation),
      unreachable: shape("name", ["generation"], generation),
      blocked: shape("name", ["generation", "sentence"], generation, sentence),
      loading: shape("name", ["generation", "key"], positive, key),
      drawn: shape("name", ["generation", "key"], positive, key),
      failed: shape(
        "name",
        ["generation", "key", "cause", "reason"],
        positive,
        key,
        cause,
        reason,
        (value) =>
          check(value.reason === undefined || value.cause === "load", "only a load has a reason"),
      ),
      destroyed: shape("name", ["generation"], generation),
    },
    events: {
      pending: shape("type", []),
      unreachable: shape("type", []),
      blocked: shape("type", ["sentence"], sentence),
      plan: shape("type", ["key"], key),
      loaded: settled,
      loadFailed: shape("type", ["generation", "reason"], positive, reason),
      drawFailed: settled,
      destroy: shape("type", []),
    },
    effects: {
      load: shape("type", ["generation", "key"], positive, key),
      cancel: shape("type", ["generation"], positive),
      release: shape("type", ["generation"], positive),
      draw: shape("type", ["generation"], positive),
      clear: shape("type", []),
    },
  },
});

export const REJECT = Object.freeze({
  destroyed: "The embed was destroyed",
  same: "Already drawing that",
  stale: "That load was cancelled",
  keep: "What is drawn stays while the view is found again",
});

/**
 * @param {ViewDrawState} state
 * @param {ViewDrawEffect[]} [effects]
 * @returns {import("../shared/machine.mjs").TransitionResult<ViewDrawState, ViewDrawEffect>}
 */
const ok = (state, effects = []) => ({ state, effects });

/** What leaving `state` for a state that draws nothing needs.
 * @param {ViewDrawState} state
 * @returns {ViewDrawEffect[]} */
function stop(state) {
  if (state.name === "loading")
    return [{ type: "cancel", generation: state.generation }, { type: "clear" }];
  if (state.name === "drawn" || state.name === "failed") return [{ type: "clear" }];
  return [];
}

/**
 * @param {ViewDrawState} state
 * @param {ViewDrawEvent} event
 * @returns {import("../shared/machine.mjs").TransitionResult<ViewDrawState, ViewDrawEffect>}
 */
function transition(state, event) {
  if (state.name === "destroyed") return reject(state, REJECT.destroyed);
  const { generation: current } = state;
  switch (event.type) {
    case "pending":
      // A view that is being found again (a reconnect) keeps what it drew.
      if (state.name !== "blocked" && state.name !== "unreachable")
        return reject(state, REJECT.keep);
      return ok({ name: "waiting", generation: current });
    case "unreachable":
      if (state.name === "unreachable") return reject(state, REJECT.same);
      // Like pending, a drawing, a load or a sentence for one stays.
      if (state.name !== "waiting" && state.name !== "blocked") return reject(state, REJECT.keep);
      return ok({ name: "unreachable", generation: current });
    case "blocked":
      if (state.name === "blocked" && state.sentence === event.sentence)
        return reject(state, REJECT.same);
      return ok({ name: "blocked", generation: current, sentence: event.sentence }, stop(state));
    case "plan": {
      if (
        (state.name === "loading" || state.name === "drawn" || state.name === "failed") &&
        state.key === event.key
      )
        return reject(state, REJECT.same);
      const next = current + 1;
      return ok({ name: "loading", generation: next, key: event.key }, [
        ...(state.name === "loading"
          ? [/** @type {ViewDrawEffect} */ ({ type: "cancel", generation: current })]
          : []),
        { type: "load", generation: next, key: event.key },
      ]);
    }
    case "loaded":
      if (state.name !== "loading" || event.generation !== current)
        return reject(state, REJECT.stale);
      return ok({ name: "drawn", generation: current, key: state.key }, [
        { type: "draw", generation: current },
      ]);
    case "loadFailed":
      if (state.name !== "loading" || event.generation !== current)
        return reject(state, REJECT.stale);
      return ok(
        {
          name: "failed",
          generation: current,
          key: state.key,
          cause: "load",
          ...(event.reason !== undefined && { reason: event.reason }),
        },
        [{ type: "release", generation: current }, { type: "clear" }],
      );
    case "drawFailed":
      if (state.name !== "drawn" || event.generation !== current)
        return reject(state, REJECT.stale);
      return ok({ name: "failed", generation: current, key: state.key, cause: "draw" }, [
        { type: "clear" },
      ]);
    case "destroy":
      return ok({ name: "destroyed", generation: current }, stop(state));
  }
  throw new Error(`unknown event ${/** @type {{ type?: unknown }} */ (event).type}`);
}

export const viewDrawMachine = defineMachine({
  ...viewDrawSpec,
  initial: /** @type {ViewDrawState} */ ({ name: "waiting", generation: 0 }),
  transition,
});
