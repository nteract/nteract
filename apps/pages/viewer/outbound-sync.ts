/**
 * The interpreter for outbound-sync-machine.ts: it holds what waits to go
 * out and runs the machine's timer on an RxJS scheduler.
 *
 * What waits is one start callback per native tree (the backend's
 * scheduleLocalSync hook) and the newest caret publication. A send starts the
 * sync rounds first, so a caret never goes out ahead of a round that was
 * already waiting with it.
 */
import { EMPTY, Subject, asyncScheduler, switchMap, timer } from "rxjs";
import { outboundSyncMachine } from "./outbound-sync-machine.ts";

export class OutboundSync {
  #state: import("./outbound-sync-machine.ts").OutboundSyncState = outboundSyncMachine.initial;

  #scheduler: import("rxjs").SchedulerLike;

  #onError: (error: unknown) => void;

  #syncs: Map<unknown, () => void> = new Map();

  #presence: (() => void) | null = null;

  #arm$: Subject<number | null> = new Subject();

  #timer: import("rxjs").Subscription;

  /**
   * `onError` hears a start or publish callback that threw; the rest of the
   *  send still runs.
   */
  constructor({
    scheduler = asyncScheduler,
    onError = () => {},
  }: {
    scheduler?: import("rxjs").SchedulerLike;
    onError?: (error: unknown) => void;
  } = {}) {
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

  /**
   * SyncClient's `scheduleLocalSync` option. A tree's later request
   *  replaces its earlier one: either starts the same coalescing round.
   */
  scheduleLocalSync = (id: unknown, start: () => void) => {
    this.#syncs.set(id, start);
    this.#request();
  };

  /**
   * Publish a caret with the next send. Only the newest publication goes.
   */
  publish(send: () => void) {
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

  #dispatch(event: import("./outbound-sync-machine.ts").OutboundSyncEvent) {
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
