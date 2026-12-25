/**
 * One edited cell of a live table, from a person's commit to the host's
 * confirmation. The host is the table's only writer, so the browser shows the
 * person's own value until its read-only copy of the document holds the write.
 *
 * A cell nobody is saving has no machine: it reads as `idle` and shows the
 * document's value. Typing isn't a state here either. An open editor's draft
 * is local to the grid until Enter, Tab or blur commits it.
 *
 * States:
 * - idle: the cell shows the document's value.
 * - saving: `value` was sent, once, and `base` is the value the person saw
 *   when they began. The host refuses the write if the cell holds neither
 *   (`cell_changed`). `queued` is a later commit to the same cell, sent when
 *   this one settles, so one cell never has two writes in flight.
 * - retrying: no answer, or a retryable one. `attempt` waits on a timer. The
 *   write may have landed, so `landed` holds the value it would have left.
 * - settling: the host holds `value` at mutation `seq`; the synced copy is
 *   behind it.
 * - conflict: someone else changed the cell to `theirs` first. Nothing was
 *   written. The person keeps theirs or writes over it.
 * - refused: the value can't be stored, and `message` says why. The typed
 *   value stays on screen to fix or discard.
 *
 * Events:
 * - commit: the person committed `value`; `base` is what the cell showed when
 *   they opened it.
 * - invalid: they committed text that isn't a value of the column's type.
 *   While an earlier write is unanswered it is dropped, and the cell goes on
 *   showing that write's value.
 * - saved: the host answered with `seq`; `synced` is the synced copy's count.
 * - changed: the host refused with the cell's `current` value.
 * - refused / failed: the host refused for good, or gave no usable answer.
 * - timer: the retry timer for `attempt` fired.
 * - synced: the synced copy reached `seq`.
 * - keep / discard: the person's choice in `conflict` or `refused`.
 *
 * Effects: `send` the write, and `schedule` the retry timer.
 */
import { defineMachine, reject } from "../shared/machine.ts";
import type { TransitionResult } from "../shared/machine.ts";
import type { CellValue } from "../shared/tables.ts";

/** A cell's value, null when it is empty. */
export type Cell = CellValue | null;
export type CellState =
  | { name: "idle" }
  | { name: "saving"; value: Cell; base: Cell; attempt: number; queued?: { value: Cell } }
  | { name: "retrying"; value: Cell; base: Cell; attempt: number; landed: Cell }
  | { name: "settling"; value: Cell; seq: number }
  | { name: "conflict"; value: Cell; theirs: Cell }
  | { name: "refused"; value: Cell; message: string };
export type CellEvent =
  | { type: "commit"; value: Cell; base: Cell }
  | { type: "invalid"; value: Cell; message: string }
  | { type: "saved"; seq: number; synced: number }
  | { type: "changed"; current: Cell }
  | { type: "refused"; message: string }
  | { type: "failed" }
  | { type: "timer"; attempt: number }
  | { type: "synced"; seq: number }
  | { type: "keep" }
  | { type: "discard" };
export type CellEffect =
  | { type: "send"; value: Cell; expected: Cell; attempt: number }
  | { type: "schedule"; attempt: number; delay: number };
type Step = TransitionResult<CellState, CellEffect>;

export const IDLE: CellState = Object.freeze({ name: "idle" });
/** 0.5 s, doubling to 15 s. It never gives up: the value exists only here. */
export const cellRetryDelay = (attempt: number) => Math.min(500 * 2 ** (attempt - 1), 15_000);

const send = (value: Cell, base: Cell, attempt = 1): Step => ({
  state: { name: "saving", value, base, attempt },
  effects: [{ type: "send", value, expected: base, attempt }],
});
const to = (state: CellState, effects: CellEffect[] = []): Step => ({ state, effects });

function transition(state: CellState, event: CellEvent): Step {
  switch (state.name) {
    case "idle":
      if (event.type === "commit") return send(event.value, event.base);
      if (event.type === "invalid")
        return to({ name: "refused", value: event.value, message: event.message });
      break;
    case "saving":
      switch (event.type) {
        case "commit":
          return to({ ...state, queued: { value: event.value } });
        case "saved":
          // The next write builds on the one that just landed.
          if (state.queued && state.queued.value !== state.value)
            return send(state.queued.value, state.value);
          return event.synced >= event.seq
            ? to(IDLE)
            : to({ name: "settling", value: state.value, seq: event.seq });
        case "changed":
          return to({
            name: "conflict",
            value: state.queued ? state.queued.value : state.value,
            theirs: event.current,
          });
        case "refused":
          // The queued value replaced the refused one before anyone read why.
          if (state.queued) return send(state.queued.value, state.base);
          return to({ name: "refused", value: state.value, message: event.message });
        case "failed":
          return to(
            {
              name: "retrying",
              value: state.queued ? state.queued.value : state.value,
              base: state.base,
              attempt: state.attempt,
              landed: state.value,
            },
            [
              {
                type: "schedule",
                attempt: state.attempt,
                delay: cellRetryDelay(state.attempt),
              },
            ],
          );
      }
      break;
    case "retrying":
      if (event.type === "commit") return to({ ...state, value: event.value });
      if (event.type === "timer") {
        if (event.attempt !== state.attempt) return reject(state, "an earlier attempt's timer");
        // Send what was sent before until it settles: the host then answers for
        // that write alone, and a newer value follows it from there.
        return state.value === state.landed
          ? send(state.value, state.base, state.attempt + 1)
          : to(
              {
                name: "saving",
                value: state.landed,
                base: state.base,
                attempt: state.attempt + 1,
                queued: { value: state.value },
              },
              [
                {
                  type: "send",
                  value: state.landed,
                  expected: state.base,
                  attempt: state.attempt + 1,
                },
              ],
            );
      }
      break;
    case "settling":
      if (event.type === "commit") return send(event.value, state.value);
      if (event.type === "invalid")
        return to({ name: "refused", value: event.value, message: event.message });
      if (event.type === "synced")
        return event.seq >= state.seq ? to(IDLE) : reject(state, "the copy is still behind");
      break;
    case "conflict":
      if (event.type === "commit") return send(event.value, state.theirs);
      if (event.type === "keep") return send(state.value, state.theirs);
      if (event.type === "discard") return to(IDLE);
      if (event.type === "invalid")
        return to({ name: "refused", value: event.value, message: event.message });
      break;
    case "refused":
      if (event.type === "commit") return send(event.value, event.base);
      if (event.type === "discard") return to(IDLE);
      if (event.type === "invalid")
        return to({ name: "refused", value: event.value, message: event.message });
      break;
  }
  return reject(state, `${event.type} doesn't apply in ${state.name}`);
}

export const tableCellMachine = defineMachine<CellState, CellEvent, CellEffect>({
  name: "table-cell",
  states: ["idle", "saving", "retrying", "settling", "conflict", "refused"],
  events: [
    "commit",
    "invalid",
    "saved",
    "changed",
    "refused",
    "failed",
    "timer",
    "synced",
    "keep",
    "discard",
  ],
  initial: "idle",
  cases: {
    "saving/saved": ["synced", "behind", "queued", "queued-same"],
    "saving/changed": ["sent", "queued"],
    "saving/refused": ["sent", "queued"],
    "saving/failed": ["sent", "queued"],
    "retrying/timer": ["same", "newer", "stale"],
    "settling/synced": ["reached", "behind"],
  },
  transition,
});

/** What a cell in `state` shows, given the document's value. */
export const shownCell = (state: CellState, stored: Cell): Cell => {
  if (state.name === "idle") return stored;
  return state.name === "saving" && state.queued ? state.queued.value : state.value;
};
/** Whether the person's value exists only in this tab. */
export const unsaved = (state: CellState) => state.name !== "idle" && state.name !== "settling";
