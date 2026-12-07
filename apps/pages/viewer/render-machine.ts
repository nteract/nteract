// The render page's lifecycle (render-page.ts, docs/adr/pages-render-links.md
// Decision 2 and 4): exchange the link for a session, read connect, open the
// reader, draw, then wait for the widgets. One pure transition function;
// render-page.ts runs the effects.
//
//   idle --start(token)--> exchanging --exchanged--> connecting
//   idle --start(no token)-------------------------> connecting
//   exchanging --refused(render_link_used)---------> connecting
//   connecting --connected--> reading --read--> drawing --drawn--> settling
//   settling --widgetsSettled | deadline--> settled
//   any step --refused--> failed
//   exchanging, connecting, reading, drawing --timedOut--> failed
//
// `start` arms the load deadline (`arm`, RENDER_LOAD_MS) and `drawn`
// disarms it (`disarm`): the exchange, the connect read, the socket and the
// draw share it. When it fires first the page fails with `render_timeout`,
// and `finish` aborts the requests and the reader. `settled` and `failed`
// are final. An event a state doesn't take changes nothing.
import { filter, interval, map, race, take, timer, type Observable } from "rxjs";

export type RenderError = { code: string; message: string };
export type RenderState =
  | { name: "idle" }
  | { name: "exchanging" }
  | { name: "connecting" }
  | { name: "reading" }
  | { name: "drawing" }
  | { name: "settling" }
  | { name: "settled"; deadline: boolean }
  | { name: "failed"; error: RenderError };
export type RenderEvent =
  | { type: "start"; token: boolean }
  | { type: "exchanged" }
  | { type: "connected" }
  | { type: "read" }
  | { type: "drawn" }
  | { type: "widgetsSettled" }
  | { type: "deadline" }
  | { type: "timedOut" }
  | { type: "refused"; error: RenderError };
export type RenderEffect =
  | { type: "arm" }
  | { type: "disarm" }
  | { type: "exchange" }
  | { type: "connect" }
  | { type: "read" }
  | { type: "draw" }
  | { type: "watch" }
  | { type: "finish" };
export type RenderStep = { state: RenderState; effects: RenderEffect[] };

/** How long the page waits for its widgets once it has drawn. */
export const RENDER_DEADLINE_MS = 20_000;
/** How long the exchange, connect, socket and draw may take together. */
export const RENDER_LOAD_MS = 20_000;
/** The failure when they take longer. */
export const RENDER_TIMEOUT = "render_timeout";
/** How often it looks at them meanwhile. */
export const RENDER_POLL_MS = 50;
/** The refusal of a link already opened: the page goes on with the session
 * the browser holds. */
export const LINK_USED = "render_link_used";

export const RENDER_INITIAL: RenderState = Object.freeze({ name: "idle" });

const step = (state: RenderState, ...effects: RenderEffect[]): RenderStep => ({ state, effects });

export function renderTransition(state: RenderState, event: RenderEvent): RenderStep {
  const unchanged = step(state);
  if (state.name === "settled" || state.name === "failed") return unchanged;
  if (event.type === "refused") {
    if (state.name === "idle") return unchanged;
    if (state.name === "exchanging" && event.error.code === LINK_USED)
      return step({ name: "connecting" }, { type: "connect" });
    return step({ name: "failed", error: event.error }, { type: "finish" });
  }
  if (event.type === "timedOut") {
    if (state.name === "idle" || state.name === "settling") return unchanged;
    return step(
      {
        name: "failed",
        error: { code: RENDER_TIMEOUT, message: "The Page didn't load in time." },
      },
      { type: "finish" },
    );
  }
  switch (state.name) {
    case "idle":
      if (event.type !== "start") return unchanged;
      return event.token
        ? step({ name: "exchanging" }, { type: "arm" }, { type: "exchange" })
        : step({ name: "connecting" }, { type: "arm" }, { type: "connect" });
    case "exchanging":
      return event.type === "exchanged"
        ? step({ name: "connecting" }, { type: "connect" })
        : unchanged;
    case "connecting":
      return event.type === "connected" ? step({ name: "reading" }, { type: "read" }) : unchanged;
    case "reading":
      return event.type === "read" ? step({ name: "drawing" }, { type: "draw" }) : unchanged;
    case "drawing":
      return event.type === "drawn"
        ? step({ name: "settling" }, { type: "disarm" }, { type: "watch" })
        : unchanged;
    case "settling":
      if (event.type === "widgetsSettled")
        return step({ name: "settled", deadline: false }, { type: "finish" });
      if (event.type === "deadline")
        return step({ name: "settled", deadline: true }, { type: "finish" });
      return unchanged;
  }
}

/** The root's `data-render-state`: `loading` until a final state. */
export const renderStateAttribute = (state: RenderState): "loading" | "settled" | "failed" =>
  state.name === "settled" || state.name === "failed" ? state.name : "loading";

/**
 * The event that ends `settling`: `widgetsSettled` at the first look that
 * finds `ready()`, or `deadline` once `deadlineMs` has passed.
 */
export function settleWatch(
  ready: () => boolean,
  {
    scheduler,
    deadlineMs = RENDER_DEADLINE_MS,
    pollMs = RENDER_POLL_MS,
  }: {
    scheduler?: import("rxjs").SchedulerLike;
    deadlineMs?: number;
    pollMs?: number;
  } = {},
): Observable<Extract<RenderEvent, { type: "widgetsSettled" | "deadline" }>> {
  return race(
    interval(pollMs, scheduler).pipe(
      filter(() => ready()),
      map(() => ({ type: "widgetsSettled" as const })),
    ),
    timer(deadlineMs, scheduler).pipe(map(() => ({ type: "deadline" as const }))),
  ).pipe(take(1));
}

/** The `timedOut` event, once `loadMs` has passed: the `arm` effect's timer. */
export const loadDeadline = ({
  scheduler,
  loadMs = RENDER_LOAD_MS,
}: { scheduler?: import("rxjs").SchedulerLike; loadMs?: number } = {}): Observable<
  Extract<RenderEvent, { type: "timedOut" }>
> => timer(loadMs, scheduler).pipe(map(() => ({ type: "timedOut" as const })));
