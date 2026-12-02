// @ts-check
/**
 * The interpreter for outbound-sync-machine.mjs: it holds what waits to go
 * out and runs the machine's timer on an RxJS scheduler.
 *
 * What waits is one start callback per native tree (the backend's
 * scheduleLocalSync hook) and the newest caret publication. A send starts the
 * sync rounds first, so a caret never goes out ahead of a round that was
 * already waiting with it.
 */
import { EMPTY, Subject, asyncScheduler, switchMap, timer } from "rxjs";
import { outboundSyncMachine } from "./outbound-sync-machine.mjs";

export class OutboundSync {
  /** @type {import("./outbound-sync-machine.mjs").OutboundSyncState} */
  #state = outboundSyncMachine.initial;
  /** @type {import("rxjs").SchedulerLike} */
  #scheduler;
  /** @type {(error: unknown) => void} */
  #onError;
  /** @type {Map<unknown, () => void>} */
  #syncs = new Map();
  /** @type {(() => void) | null} */
  #presence = null;
  /** @type {Subject<number | null>} */
  #arm$ = new Subject();
  /** @type {import("rxjs").Subscription} */
  #timer;

  /** `onError` hears a start or publish callback that threw; the rest of the
   * send still runs.
   * @param {{
   *   scheduler?: import("rxjs").SchedulerLike;
   *   onError?: (error: unknown) => void;
   * }} [options] */
  constructor({ scheduler = asyncScheduler, onError = () => {} } = {}) {
    this.#scheduler = scheduler;
    this.#onError = onError;
    this.#timer = this.#arm$
      .pipe(switchMap((ms) => (ms === null ? EMPTY : timer(ms, scheduler))))
      .subscribe(() => this.#dispatch({ type: "timer", at: scheduler.now() }));
  }

  /** The machine's state, for tests and diagnostics. */
  get state() {
    return this.#state;
  }

  /** SyncClient's `scheduleLocalSync` option. A tree's later request
   * replaces its earlier one: either starts the same coalescing round.
   * @param {unknown} id
   * @param {() => void} start */
  scheduleLocalSync = (id, start) => {
    this.#syncs.set(id, start);
    this.#request();
  };

  /** Publish a caret with the next send. Only the newest publication goes.
   * @param {() => void} send */
  publish(send) {
    this.#presence = send;
    this.#request();
  }

  /** Send whatever is waiting now. */
  flush() {
    this.#dispatch({ type: "flush", at: this.#scheduler.now() });
  }

  /** The tab is hidden: send whatever is waiting, then send each later
   * request at once, since a hidden tab's timers may be throttled or frozen. */
  hide() {
    this.#dispatch({ type: "hide" });
  }

  /** The tab is visible again: batch again. */
  show() {
    this.#dispatch({ type: "show" });
  }

  /** Send whatever is waiting and stop batching: later requests go out at
   * once. */
  close() {
    this.#dispatch({ type: "close" });
    this.#timer.unsubscribe();
  }

  #request() {
    this.#dispatch({ type: "request", at: this.#scheduler.now() });
  }

  /** @param {import("./outbound-sync-machine.mjs").OutboundSyncEvent} event */
  #dispatch(event) {
    const result = outboundSyncMachine.step(this.#state, event);
    if (result.rejected) return;
    this.#state = result.state;
    for (const effect of result.effects)
      if (effect.type === "arm") this.#arm$.next(effect.ms);
      else if (effect.type === "cancel") this.#arm$.next(null);
      else if (effect.type === "send") this.#send();
  }

  #send() {
    const starts = [...this.#syncs.values()];
    const presence = this.#presence;
    this.#syncs.clear();
    this.#presence = null;
    for (const run of [...starts, ...(presence ? [presence] : [])])
      try {
        run();
      } catch (error) {
        this.#onError(error);
      }
  }
}
