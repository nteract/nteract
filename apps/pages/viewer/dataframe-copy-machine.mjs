// @ts-check
/**
 * A paste or drop that holds a table from another Page, as a state machine.
 *
 * A dataframe names a Parquet asset on its own Page. Pasted into another
 * Page, it needs that Page's own copy of the bytes, so the paste waits while
 * the host copies them (POST to the asset's URL on this Page, naming the
 * source). Then the paste lands with the table's src on this Page. If a copy
 * fails, the paste lands anyway, with that table as its title in text, and
 * the Page says why. One paste is held at a time.
 *
 * A copy record (copy-registry.mjs) shows that this browser copied the
 * table, not that the person means to move its data into this Page: the
 * clipboard can carry a copy id out of the browser and back. So the Page
 * asks before anything is copied.
 *
 * States:
 * - idle: nothing held and nothing to report.
 * - confirming: `token`'s paste is held while the Page asks whether to bring
 *   its tables' data. No copy has been requested.
 * - copying: `token`'s tables are being copied. The Page says so, and the
 *   paste hasn't landed yet.
 * - failed: the last paste landed without some of its tables' data, or
 *   didn't land. `message` says why until the next paste or Dismiss.
 *
 * Events:
 * - start: a paste holding tables this browser copied from another Page is
 *   held as `token`.
 * - confirm: the person chose to bring the data, answering the question
 *   shown for `token`. An answer for another token is stale.
 * - decline: the person chose titles only, for `token`; the paste lands now.
 * - copied: every table of `token` copied.
 * - failed: `token`'s copies settled and at least one failed, or some of
 *   its tables were never copied; `message` says why. Any other token
 *   belongs to a paste that was cancelled, so its result is ignored.
 * - problem: a paste couldn't land, or landed without its tables' data
 *   before anything was held.
 * - cancel: Cancel while held (the paste is dropped), Dismiss on a failure,
 *   or the editor closing.
 *
 * Effects: `copy` starts `token`'s copies; `abort` drops `token`'s paste and
 * stops its copies; `insert` lands `token`'s paste with each copied table on
 * this Page and every other as its title.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {
 *   | { name: "idle" }
 *   | { name: "confirming"; token: number }
 *   | { name: "copying"; token: number }
 *   | { name: "failed"; message: string }
 * } DataframeCopyState
 * @typedef {
 *   | { type: "start"; token: number }
 *   | { type: "confirm"; token: number }
 *   | { type: "decline"; token: number }
 *   | { type: "copied"; token: number }
 *   | { type: "failed"; token: number; message: string }
 *   | { type: "problem"; message: string }
 *   | { type: "cancel" }
 * } DataframeCopyEvent
 * @typedef {
 *   | { type: "copy"; token: number }
 *   | { type: "abort"; token: number }
 *   | { type: "insert"; token: number }
 * } DataframeCopyEffect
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
const token = (value) =>
  check(
    typeof value.token === "number" && Number.isSafeInteger(value.token) && value.token > 0,
    "token must be a positive integer",
  );
/** @param {Record<string, unknown>} value */
const message = (value) =>
  check(typeof value.message === "string" && value.message !== "", "message is required");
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

export const dataframeCopySpec = Object.freeze({
  name: "dataframe-copy",
  states: ["idle", "confirming", "copying", "failed"],
  events: ["start", "confirm", "decline", "copied", "failed", "problem", "cancel"],
  cases: {
    "confirming/confirm": ["current", "stale"],
    "confirming/decline": ["current", "stale"],
    "copying/copied": ["current", "stale"],
    "copying/failed": ["current", "stale"],
  },
  validate: {
    states: {
      idle: shape("name", []),
      confirming: shape("name", ["token"], token),
      copying: shape("name", ["token"], token),
      failed: shape("name", ["message"], message),
    },
    events: {
      start: shape("type", ["token"], token),
      confirm: shape("type", ["token"], token),
      decline: shape("type", ["token"], token),
      copied: shape("type", ["token"], token),
      failed: shape("type", ["token", "message"], token, message),
      problem: shape("type", ["message"], message),
      cancel: shape("type", []),
    },
    effects: {
      copy: shape("type", ["token"], token),
      abort: shape("type", ["token"], token),
      insert: shape("type", ["token"], token),
    },
  },
});

export const REJECT = Object.freeze({
  busy: "A paste is already held",
  stale: "The copy was cancelled",
  idle: "Nothing to cancel",
  unasked: "Nothing is waiting for an answer",
});

/**
 * @param {DataframeCopyState} state
 * @param {DataframeCopyEffect[]} [effects]
 * @returns {import("../shared/machine.mjs").TransitionResult<DataframeCopyState, DataframeCopyEffect>}
 */
const ok = (state, effects = []) => ({ state, effects });
/**
 * @param {DataframeCopyState} state
 * @returns {state is Extract<DataframeCopyState, { name: "confirming" | "copying" }>}
 */
const held = (state) => state.name === "confirming" || state.name === "copying";

/**
 * @param {DataframeCopyState} state
 * @param {DataframeCopyEvent} event
 * @returns {import("../shared/machine.mjs").TransitionResult<DataframeCopyState, DataframeCopyEffect>}
 */
function transition(state, event) {
  switch (event.type) {
    case "start":
      if (held(state)) return reject(state, REJECT.busy);
      return ok({ name: "confirming", token: event.token });
    case "confirm":
      if (state.name !== "confirming") return reject(state, REJECT.unasked);
      // An answer counts only for the question it was shown for.
      if (state.token !== event.token) return reject(state, REJECT.stale);
      return ok({ name: "copying", token: state.token }, [{ type: "copy", token: state.token }]);
    case "decline":
      if (state.name !== "confirming") return reject(state, REJECT.unasked);
      if (state.token !== event.token) return reject(state, REJECT.stale);
      // The paste lands now, every table from another Page as its title.
      return ok({ name: "idle" }, [{ type: "insert", token: state.token }]);
    case "copied":
      if (state.name !== "copying" || state.token !== event.token)
        return reject(state, REJECT.stale);
      return ok({ name: "idle" }, [{ type: "insert", token: event.token }]);
    case "failed":
      if (state.name !== "copying" || state.token !== event.token)
        return reject(state, REJECT.stale);
      // The paste still lands, with the tables that didn't copy as titles.
      return ok({ name: "failed", message: event.message }, [
        { type: "insert", token: event.token },
      ]);
    case "problem":
      if (held(state)) return reject(state, REJECT.busy);
      return ok({ name: "failed", message: event.message });
    case "cancel":
      if (state.name === "idle") return reject(state, REJECT.idle);
      return ok({ name: "idle" }, held(state) ? [{ type: "abort", token: state.token }] : []);
  }
  throw new Error(`unknown event ${/** @type {{ type?: unknown }} */ (event).type}`);
}

export const dataframeCopyMachine = defineMachine({
  ...dataframeCopySpec,
  initial: /** @type {DataframeCopyState} */ ({ name: "idle" }),
  transition,
});
