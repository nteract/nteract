/**
 * Keeping the screen a reader is leaving in view while a Page or Project
 * opens, as a state machine. open-hold.ts runs it on a view transition, which
 * shows a still picture of the old screen while the app changes beneath it.
 *
 * Moves are numbered as they are asked for, and a picture takes the number of
 * the move that asked for it. `visit` counts navigations.
 *
 * States:
 * - idle: the app is drawn as it is.
 * - starting: move `move` runs with nothing held. A move it makes joins it.
 * - capturing: the browser is taking picture `picture`. Move `move`, asked for
 *   during navigation `visit`, runs once it is taken.
 * - holding: picture `picture` covers the app while navigation `visit` opens.
 *
 * Events: `asked` (a move to a Page or Project; `hold` says the screen showing
 * now can be pictured and is worth it), `captured` (picture `picture` is
 * taken), `started` (move `move` ran, or threw, leaving navigation `visit`
 * current), `drawn` (the app drew navigation `visit` with something better
 * than a bare wait), `expired` (HOLD_MS passed since the picture was asked
 * for) and `left` (the reader went to a screen that opens nothing, or the
 * account changed).
 *
 * Effects: `run` and `drop` settle one move, `begin` takes the picture and
 * arms the deadline, `reveal` fades to the app, `skip` shows the app at once.
 * Both ends disarm the deadline.
 */
import { defineMachine, reject } from "../shared/machine.ts";
import type { TransitionResult } from "../shared/machine.ts";

export type OpenHoldState =
  | { name: "idle" }
  | { name: "starting"; move: number }
  | { name: "capturing"; picture: number; move: number; visit: number }
  | { name: "holding"; picture: number; visit: number };
export type OpenHoldEvent =
  | { type: "asked"; move: number; visit: number; hold: boolean }
  | { type: "captured"; picture: number; visit: number }
  | { type: "started"; move: number; visit: number }
  | { type: "drawn"; visit: number }
  | { type: "expired" }
  | { type: "left" };
export type OpenHoldEffect =
  | { type: "run"; move: number }
  | { type: "drop"; move: number }
  | { type: "begin"; picture: number }
  | { type: "reveal" }
  | { type: "skip" };
type Result = TransitionResult<OpenHoldState, OpenHoldEffect>;

const IDLE: OpenHoldState = { name: "idle" };

export const REJECT = Object.freeze({
  idle: "Nothing is held",
  starting: "A move is starting with nothing held",
  capturing: "The picture is still being taken",
  picture: "That picture was given up",
  joined: "The move that started it is still running",
  waiting: "The move waiting for its picture hasn't run",
  stale: "A newer navigation is opening",
});

const ok = (state: OpenHoldState, ...effects: OpenHoldEffect[]): Result => ({ state, effects });

export const openHoldMachine = defineMachine<OpenHoldState, OpenHoldEvent, OpenHoldEffect>({
  name: "open-hold",
  states: ["idle", "starting", "capturing", "holding"],
  events: ["asked", "captured", "started", "drawn", "expired", "left"],
  unreachable: [
    ["idle", "expired", "Both ends disarm the deadline"],
    ["starting", "expired", "Nothing is held, so no deadline is armed"],
  ],
  cases: {
    "idle/asked": ["hold", "direct"],
    "starting/started": ["own", "joined"],
    "capturing/captured": ["current", "moved-on", "given-up"],
    "holding/drawn": ["current", "stale"],
  },
  initial: IDLE,
  transition(state, event): Result {
    switch (state.name) {
      case "idle":
        if (event.type !== "asked") return reject(state, REJECT.idle);
        return event.hold
          ? ok(
              { name: "capturing", picture: event.move, move: event.move, visit: event.visit },
              { type: "begin", picture: event.move },
            )
          : ok({ name: "starting", move: event.move }, { type: "run", move: event.move });

      case "starting":
        if (event.type === "asked") return ok(state, { type: "run", move: event.move });
        if (event.type === "started")
          return event.move === state.move ? ok(IDLE) : reject(state, REJECT.joined);
        return reject(state, REJECT.starting);

      case "capturing": {
        const { picture, move, visit } = state;
        if (event.type === "asked")
          return ok(
            { name: "capturing", picture, move: event.move, visit: event.visit },
            { type: "drop", move },
          );
        if (event.type === "captured")
          return event.picture !== picture
            ? reject(state, REJECT.picture)
            : ok(
                { name: "holding", picture, visit: event.visit },
                { type: event.visit === visit ? "run" : "drop", move },
              );
        // A browser that takes no picture in time isn't drawing frames.
        if (event.type === "expired")
          return ok({ name: "starting", move }, { type: "skip" }, { type: "run", move });
        if (event.type === "left") return ok(IDLE, { type: "skip" }, { type: "drop", move });
        // A move that left and then asked for this one has finished.
        if (event.type === "started") return reject(state, REJECT.waiting);
        return reject(state, REJECT.capturing);
      }

      case "holding":
        // Another move keeps the picture and its deadline.
        if (event.type === "asked") return ok(state, { type: "run", move: event.move });
        if (event.type === "started")
          return ok({ name: "holding", picture: state.picture, visit: event.visit });
        if (event.type === "captured") return reject(state, REJECT.picture);
        if (event.type === "drawn" && event.visit < state.visit) return reject(state, REJECT.stale);
        return ok(IDLE, { type: event.type === "left" ? "skip" : "reveal" });
    }
  },
});
