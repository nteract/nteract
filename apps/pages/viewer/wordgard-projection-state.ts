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

export type Heads = readonly string[];

export type SyncedProjectionState<P> = { type: "synced"; heads: Heads; projection: P };

export type UnknownProjectionState<P> = { type: "unknown"; projection: P };

export type SettledProjectionState<P> = SyncedProjectionState<P> | UnknownProjectionState<P>;

export type WritingProjectionState<P, C = unknown> = {
  type: "writing";
  heads: Heads;
  pending: P;
  check: C | null;
  prior: SettledProjectionState<P>;
};

export type ProjectionState<P, C = unknown> =
  | SettledProjectionState<P>
  | WritingProjectionState<P, C>;

export type ProjectionEvent<P, C = unknown> =
  | { type: "read"; heads: Heads; projection: P }
  | { type: "invalidate" }
  | { type: "begin"; heads: Heads; pending: P; check?: C | null }
  | { type: "commit"; before: Heads | null | undefined; after: Heads; checked: boolean }
  | { type: "end" }
  | { type: "advance"; before: Heads | null | undefined; after: Heads; projection?: P };

export const sameHeads = (a: Heads | null | undefined, b: Heads | null | undefined): boolean =>
  !!a && !!b && a.length === b.length && a.every((hash) => b.includes(hash));

export const synced = <P>(heads: Heads, projection: P): SyncedProjectionState<P> => ({
  type: "synced",
  heads,
  projection,
});

export const unknown = <P>(projection: P): UnknownProjectionState<P> => ({
  type: "unknown",
  projection,
});

export const writing = <P, C = unknown>(
  heads: Heads,
  pending: P,
  check: C | null,
  prior: SettledProjectionState<P>,
): WritingProjectionState<P, C> => ({
  type: "writing",
  heads,
  pending,
  check,
  prior,
});

const settled = <P, C>(state: ProjectionState<P, C>): SettledProjectionState<P> =>
  state.type === "writing" ? state.prior : state;

const advanceSettled = <P>(
  state: SettledProjectionState<P>,
  event: { type: "advance"; before: Heads | null | undefined; after: Heads; projection?: P },
): SettledProjectionState<P> =>
  state.type === "synced" && sameHeads(state.heads, event.before)
    ? synced(event.after, event.projection ?? state.projection)
    : unknown(state.projection);

export function projectionStep<P, C = unknown>(
  state: ProjectionState<P, C>,
  event: ProjectionEvent<P, C>,
): ProjectionState<P, C> {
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
      const unexpected = event as { type?: unknown };
      throw Error(`Unknown projection event ${unexpected.type}`);
    }
  }
}

/**
 * The projection to build on at `heads`, or null when the block must be read.
 */
export const projectionAt = <P, C = unknown>(
  state: ProjectionState<P, C>,
  heads: Heads | null | undefined,
): P | null => (state.type === "synced" && sameHeads(state.heads, heads) ? state.projection : null);

/**
 * The projection the binding publishes as `current`: the last accepted one.
 */
export const publishedProjection = <P, C = unknown>(state: ProjectionState<P, C>): P =>
  settled(state).projection;
