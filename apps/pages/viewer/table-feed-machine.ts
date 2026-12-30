/**
 * One open table's socket as a state machine. The table object admits a socket
 * for a minute (shared/table-frames.ts TABLE_LEASE_MS), so a tab opens the next
 * one before that ends, naming the last edit it holds. What the tab shows
 * doesn't change while it does.
 *
 * States:
 * - idle: nothing on this tab has asked for the table.
 * - connecting: socket `attempt` is opening, or sending what the tab lacks. The
 *   timer is its deadline.
 * - live: the tab holds the table and gets each change. The timer is the lease.
 * - waiting: attempt `attempt` failed; the timer starts the next.
 * - refused: the table isn't there or this person can't read it. The timer asks
 *   again now and then, since access can be given.
 * - parked: the lease ended, or a retry came due, while the tab was hidden. No
 *   socket and no timer.
 * - deleted: the table was permanently deleted. Nothing asks again.
 * - closed: the session is over.
 *
 * Events:
 * - open: something on the tab shows the table.
 * - ready: the object has sent all the tab lacked.
 * - dropped: the socket failed or closed.
 * - refused: the object said no.
 * - deleted: the object said the table is gone for good.
 * - timer: the state's timer fired; `hidden` says whether the tab is.
 * - wake: the tab was shown, came online, was admitted to its Page again, or
 *   saved an edit the feed hasn't shown.
 * - close.
 *
 * Effects: `connect` replaces any socket, `disconnect` drops it, and `schedule`
 * replaces the timer. Leaving a state drops its timer.
 */
import { defineMachine, reject, type TransitionResult } from "../shared/machine.ts";
import { TABLE_LEASE_MS } from "../shared/table-frames.ts";

export type FeedState =
  | { name: "idle" }
  | { name: "connecting"; attempt: number }
  | { name: "live" }
  | { name: "waiting"; attempt: number }
  | { name: "refused" }
  | { name: "parked" }
  | { name: "deleted" }
  | { name: "closed" };
export type FeedEvent =
  | { type: "open" }
  | { type: "ready" }
  | { type: "dropped" }
  | { type: "refused" }
  | { type: "deleted" }
  | { type: "timer"; hidden: boolean }
  | { type: "wake" }
  | { type: "close" };
export type FeedEffect =
  | { type: "connect" }
  | { type: "disconnect" }
  | { type: "schedule"; delay: number };

export const CONNECT_MS = 20_000;
export const RENEW_MS = Math.round(TABLE_LEASE_MS * 0.8);
export const REFUSED_MS = 30_000;
export const feedDelay = (attempt: number) => Math.min(250 * 2 ** (attempt - 1), 15_000);

type Result = TransitionResult<FeedState, FeedEffect>;
const connect = (attempt: number): Result => ({
  state: { name: "connecting", attempt },
  effects: [{ type: "connect" }, { type: "schedule", delay: CONNECT_MS }],
});
const GONE: Result = { state: { name: "deleted" }, effects: [{ type: "disconnect" }] };
const wait = (attempt: number): Result => ({
  state: { name: "waiting", attempt },
  effects: [{ type: "disconnect" }, { type: "schedule", delay: feedDelay(attempt) }],
});

function transition(state: FeedState, event: FeedEvent): Result {
  if (state.name === "closed") return reject(state, "closed");
  if (event.type === "close")
    return {
      state: { name: "closed" },
      effects: state.name === "idle" || state.name === "deleted" ? [] : [{ type: "disconnect" }],
    };
  switch (state.name) {
    case "idle":
      return event.type === "open" ? connect(1) : reject(state, "idle");
    case "connecting":
      switch (event.type) {
        case "ready":
          return { state: { name: "live" }, effects: [{ type: "schedule", delay: RENEW_MS }] };
        case "dropped":
        case "timer":
          return wait(state.attempt);
        case "deleted":
          return GONE;
        case "refused":
          return {
            state: { name: "refused" },
            effects: [{ type: "disconnect" }, { type: "schedule", delay: REFUSED_MS }],
          };
      }
      return reject(state, "under-way");
    case "live":
      switch (event.type) {
        case "dropped":
          return wait(1);
        case "deleted":
          return GONE;
        case "wake":
          return connect(1);
        case "timer":
          return event.hidden
            ? { state: { name: "parked" }, effects: [{ type: "disconnect" }] }
            : connect(1);
      }
      return reject(state, "live");
    case "waiting":
      if (event.type === "timer")
        return event.hidden
          ? { state: { name: "parked" }, effects: [] }
          : connect(state.attempt + 1);
      return event.type === "wake" ? connect(1) : reject(state, "waiting");
    case "refused":
      if (event.type === "timer")
        return event.hidden ? { state: { name: "parked" }, effects: [] } : connect(1);
      return event.type === "wake" ? connect(1) : reject(state, "refused");
    case "parked":
      return event.type === "wake" ? connect(1) : reject(state, "parked");
    case "deleted":
      return reject(state, "deleted");
  }
}

export const tableFeedMachine = defineMachine<FeedState, FeedEvent, FeedEffect>({
  name: "table-feed",
  states: ["idle", "connecting", "live", "waiting", "refused", "parked", "deleted", "closed"],
  events: ["open", "ready", "dropped", "refused", "deleted", "timer", "wake", "close"],
  initial: { name: "idle" },
  transition,
});
