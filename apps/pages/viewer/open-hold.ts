// Runs open-hold-machine.ts: the screen being left stays in view, still and
// out of reach, until the Page or Project being opened can draw.
//
// The picture is the browser's. While a view transition's update is pending
// it shows the old screen and sends no pointer to anything in it, so the app
// leaves its session, moves focus and scrolls beneath the picture exactly as
// it does without one. Animation frames wait too, so nothing that finishes an
// open may depend on one. A browser without view transitions moves at once.
import { asyncScheduler, timer } from "rxjs";
import type { SchedulerLike, Subscription } from "rxjs";
import { openHoldMachine } from "./open-hold-machine.ts";
import type { OpenHoldEvent, OpenHoldState } from "./open-hold-machine.ts";

/**
 * The longest a still screen may stand in for the one asked for. A warm open
 * lands inside it. Past it, a screen that ignores the reader seems broken, so
 * the wait shows itself.
 */
export const HOLD_MS = 400;

type Transition = { skipTransition(): void; ready: Promise<unknown>; finished: Promise<unknown> };
export type HoldDocument = {
  readonly visibilityState?: string;
  readonly documentElement: Pick<Element, "setAttribute" | "removeAttribute">;
  startViewTransition?: (update: () => Promise<void>) => Transition;
};
type Move = {
  run: () => unknown;
  resolve: (value?: unknown) => void;
  reject: (error: unknown) => void;
};

export class OpenHold {
  #state: OpenHoldState = openHoldMachine.initial;
  #document: HoldDocument;
  #visit: () => number;
  #scheduler: SchedulerLike;
  // The machine decides which move runs, which picture counts and when it
  // goes. These are the live objects its numbers and effects refer to, which
  // its JSON states can't hold; nothing branches on them.
  #moves = new Map<number, Move>();
  #asked = 0;
  #deadline: Subscription | null = null;
  #transition: Transition | null = null;
  #release: (() => void) | null = null;

  /** `visit` counts navigations (SessionHost's generation). */
  constructor({
    document,
    visit,
    scheduler = asyncScheduler,
  }: {
    document: HoldDocument;
    visit: () => number;
    scheduler?: SchedulerLike;
  }) {
    this.#document = document;
    this.#visit = visit;
    this.#scheduler = scheduler;
  }

  get state(): OpenHoldState {
    return this.#state;
  }

  /**
   * Run `run`, which starts opening a Page or Project, behind a picture of
   * the screen showing now. `holdable` says that screen is worth keeping. A
   * navigation made before the picture is taken drops the move. Settles as
   * `run` does, or resolves with nothing for a dropped one.
   */
  move<T>(run: () => T | Promise<T>, holdable: boolean): Promise<T | undefined> {
    const move = ++this.#asked;
    return new Promise<T | undefined>((resolve, reject) => {
      this.#moves.set(move, { run, resolve: resolve as Move["resolve"], reject });
      this.dispatch({
        type: "asked",
        move,
        visit: this.#visit(),
        hold:
          holdable &&
          !!this.#document.startViewTransition &&
          this.#document.visibilityState !== "hidden",
      });
    });
  }

  dispatch(event: OpenHoldEvent) {
    const { state, effects } = openHoldMachine.step(this.#state, event);
    this.#state = state;
    for (const effect of effects) {
      switch (effect.type) {
        case "run":
          this.#run(effect.move);
          break;
        case "drop":
          this.#take(effect.move)?.resolve();
          break;
        case "begin":
          this.#begin(effect.picture);
          break;
        default:
          this.#end(effect.type === "skip");
      }
    }
  }

  #take(move: number) {
    const taken = this.#moves.get(move);
    this.#moves.delete(move);
    return taken;
  }

  #run(number: number) {
    const move = this.#take(number);
    try {
      move?.resolve(move.run());
    } catch (error) {
      move?.reject(error);
    }
    this.dispatch({ type: "started", move: number, visit: this.#visit() });
  }

  #begin(picture: number) {
    this.#document.documentElement.setAttribute("aria-busy", "true");
    this.#deadline = timer(HOLD_MS, this.#scheduler).subscribe(() =>
      this.dispatch({ type: "expired" }),
    );
    const released = new Promise<void>((resolve) => (this.#release = resolve));
    // A skipped transition calls back too, after its picture was given up.
    this.#transition = this.#document.startViewTransition!(() => {
      this.dispatch({ type: "captured", picture, visit: this.#visit() });
      return released;
    });
    // Both reject when the transition is skipped.
    this.#transition.ready.catch(() => {});
    this.#transition.finished.catch(() => {});
  }

  #end(skip: boolean) {
    this.#document.documentElement.removeAttribute("aria-busy");
    this.#deadline?.unsubscribe();
    this.#deadline = null;
    this.#release?.();
    this.#release = null;
    if (skip) this.#transition?.skipTransition();
    this.#transition = null;
  }
}
