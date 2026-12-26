/**
 * The row edits a keyed grid (keyed-grid.tsx) has not yet seen come back in
 * the source's own file, as one state machine per grid.
 *
 * States:
 * - idle: nothing to send. `landed` may still hold edits the host stored
 *   whose file this tab has not drawn.
 * - saving: the first queued edit is at the host.
 * - waiting: the first queued edit got no answer; the retry timer is armed.
 *   The retry sends the same `id` as its nonce, so an edit that landed the
 *   first time answers with its receipt.
 *
 * Edits go one at a time, in the order they were made, so two edits to one
 * cell reach the host in that order. An edit leaves `queue` when the host
 * answers: into `landed` with the revision that holds it, or out with
 * `refused` set. It leaves `landed` when a file at that revision or later is
 * drawn, so a cell never flips back to its old value in between. A file can
 * also arrive before the answer: an edit it already holds never enters
 * `landed`, where it would cover a newer write by someone else.
 */
import { defineMachine, reject } from "../shared/machine.ts";
import type { RowOperation } from "../model/source-rows.ts";

export type KeyedEdit = { id: string; op: RowOperation };
export type KeyedEditsState = {
  name: "idle" | "saving" | "waiting";
  queue: readonly KeyedEdit[];
  landed: readonly (KeyedEdit & { revision: number })[];
  /** The newest source revision drawn. */
  drawn: number;
  attempt: number;
  refused: string | null;
};
export type KeyedEditsEvent =
  | { type: "edit"; edit: KeyedEdit }
  | { type: "saved"; revision: number }
  | { type: "refused"; message: string }
  | { type: "lost" }
  | { type: "retry" }
  | { type: "drawn"; revision: number };
export type KeyedEditsEffect =
  | { type: "send"; edit: KeyedEdit }
  | { type: "startTimer"; attempt: number };

const INITIAL: KeyedEditsState = {
  name: "idle",
  queue: [],
  landed: [],
  drawn: 0,
  attempt: 0,
  refused: null,
};

/** `state` with its first queued edit answered, sending the next one. */
function answered(state: KeyedEditsState, change: Partial<KeyedEditsState>) {
  const queue = state.queue.slice(1);
  return {
    state: {
      ...state,
      ...change,
      queue,
      attempt: 0,
      name: queue.length ? ("saving" as const) : ("idle" as const),
    },
    effects: queue.length ? [{ type: "send" as const, edit: queue[0] }] : [],
  };
}

export const keyedEditsMachine = defineMachine<KeyedEditsState, KeyedEditsEvent, KeyedEditsEffect>({
  name: "keyed-edits",
  states: ["idle", "saving", "waiting"],
  events: ["edit", "saved", "refused", "lost", "retry", "drawn"],
  initial: INITIAL,
  transition(state, event) {
    switch (event.type) {
      case "edit": {
        const queue = [...state.queue, event.edit];
        return state.name === "idle"
          ? {
              state: { ...state, name: "saving", queue, refused: null },
              effects: [{ type: "send", edit: event.edit }],
            }
          : { state: { ...state, queue, refused: null }, effects: [] };
      }
      case "drawn":
        return {
          state: {
            ...state,
            drawn: event.revision,
            landed: state.landed.filter(({ revision }) => revision > event.revision),
          },
          effects: [],
        };
      case "retry":
        if (state.name !== "waiting") return reject(state, "not waiting");
        return {
          state: { ...state, name: "saving" },
          effects: [{ type: "send", edit: state.queue[0] }],
        };
      default:
        if (state.name !== "saving") return reject(state, "nothing was sent");
    }
    switch (event.type) {
      case "saved":
        return answered(state, {
          landed:
            event.revision > state.drawn
              ? [...state.landed, { ...state.queue[0], revision: event.revision }]
              : state.landed,
        });
      case "refused":
        return answered(state, { refused: event.message });
      case "lost":
        return {
          state: { ...state, name: "waiting", attempt: state.attempt + 1 },
          effects: [{ type: "startTimer", attempt: state.attempt + 1 }],
        };
    }
  },
});
