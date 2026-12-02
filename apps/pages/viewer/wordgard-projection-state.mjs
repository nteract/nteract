// @ts-check
// Lifecycle of the Wordgard binding's decoded block. The binding runs reads,
// writes and decoding at the edge and reports them here as events.
//
// - synced(heads, projection): `projection` describes the block's text at
//   `heads`; a write or change event from those heads may carry it forward.
// - unknown(projection): `projection` is the last one known, and the text may
//   have moved since. The next use reads the block.
// - writing(heads, pending, check, prior): a local write from `heads` is in
//   flight. Its change event adopts the `pending` projection once the binding
//   passes `check` (opaque here); if no event arrives, the write ends back at
//   `prior`.
//
// Events:
// - read(heads, projection): a whole-block read.
// - advance(before, after, projection?): a change event this binding didn't
//   write. Without a projection the text is unchanged (another path changed).
// - begin(heads, pending, check): a local write is about to commit.
// - commit(before, after, checked): the change event for a local write.
// - end: the local write returned or threw.
// - invalidate: the projection can no longer be trusted.

/**
 * @typedef {readonly string[]} Heads
 */

/**
 * @template P
 * @typedef {{ type: "synced"; heads: Heads; projection: P }} SyncedProjectionState
 */

/**
 * @template P
 * @typedef {{ type: "unknown"; projection: P }} UnknownProjectionState
 */

/**
 * @template P
 * @typedef {SyncedProjectionState<P> | UnknownProjectionState<P>} SettledProjectionState
 */

/**
 * @template P
 * @template [C=unknown]
 * @typedef {{
 *   type: "writing";
 *   heads: Heads;
 *   pending: P;
 *   check: C | null;
 *   prior: SettledProjectionState<P>;
 * }} WritingProjectionState
 */

/**
 * @template P
 * @template [C=unknown]
 * @typedef {SettledProjectionState<P> | WritingProjectionState<P, C>} ProjectionState
 */

/**
 * @template P
 * @template [C=unknown]
 * @typedef {{ type: "read"; heads: Heads; projection: P }
 *   | { type: "invalidate" }
 *   | { type: "begin"; heads: Heads; pending: P; check?: C | null }
 *   | { type: "commit"; before: Heads | null | undefined; after: Heads; checked: boolean }
 *   | { type: "end" }
 *   | { type: "advance"; before: Heads | null | undefined; after: Heads; projection?: P }
 * } ProjectionEvent
 */

/**
 * @param {Heads | null | undefined} a
 * @param {Heads | null | undefined} b
 * @returns {boolean}
 */
export const sameHeads = (a, b) =>
  !!a && !!b && a.length === b.length && a.every((hash) => b.includes(hash));

/**
 * @template P
 * @param {Heads} heads
 * @param {P} projection
 * @returns {SyncedProjectionState<P>}
 */
export const synced = (heads, projection) => ({ type: "synced", heads, projection });

/**
 * @template P
 * @param {P} projection
 * @returns {UnknownProjectionState<P>}
 */
export const unknown = (projection) => ({ type: "unknown", projection });

/**
 * @template P
 * @template [C=unknown]
 * @param {Heads} heads
 * @param {P} pending
 * @param {C | null} check
 * @param {SettledProjectionState<P>} prior
 * @returns {WritingProjectionState<P, C>}
 */
export const writing = (heads, pending, check, prior) => ({
  type: "writing",
  heads,
  pending,
  check,
  prior,
});

/**
 * @template P
 * @template C
 * @param {ProjectionState<P, C>} state
 * @returns {SettledProjectionState<P>}
 */
const settled = (state) => (state.type === "writing" ? state.prior : state);

/**
 * @template P
 * @param {SettledProjectionState<P>} state
 * @param {{ type: "advance"; before: Heads | null | undefined; after: Heads; projection?: P }} event
 * @returns {SettledProjectionState<P>}
 */
const advanceSettled = (state, event) =>
  state.type === "synced" && sameHeads(state.heads, event.before)
    ? synced(event.after, event.projection ?? state.projection)
    : unknown(state.projection);

/**
 * @template P
 * @template [C=unknown]
 * @param {ProjectionState<P, C>} state
 * @param {ProjectionEvent<P, C>} event
 * @returns {ProjectionState<P, C>}
 */
export function projectionStep(state, event) {
  switch (event.type) {
    case "read":
      return synced(event.heads, event.projection);
    case "invalidate":
      return unknown(settled(state).projection);
    case "begin":
      return writing(event.heads, event.pending, event.check ?? null, settled(state));
    case "commit":
      return state.type === "writing" && event.checked && sameHeads(state.heads, event.before)
        ? synced(event.after, state.pending)
        : unknown(settled(state).projection);
    case "end":
      return settled(state);
    case "advance":
      if (state.type === "writing")
        return writing(state.heads, state.pending, state.check, advanceSettled(state.prior, event));
      return advanceSettled(state, event);
    default: {
      const unexpected = /** @type {{ type?: unknown }} */ (event);
      throw Error(`Unknown projection event ${unexpected.type}`);
    }
  }
}

/** The projection to build on at `heads`, or null when the block must be read.
 * @template P
 * @template [C=unknown]
 * @param {ProjectionState<P, C>} state
 * @param {Heads | null | undefined} heads
 * @returns {P | null} */
export const projectionAt = (state, heads) =>
  state.type === "synced" && sameHeads(state.heads, heads) ? state.projection : null;

/** The projection the binding publishes as `current`: the last accepted one.
 * @template P
 * @template [C=unknown]
 * @param {ProjectionState<P, C>} state
 * @returns {P} */
export const publishedProjection = (state) => settled(state).projection;
