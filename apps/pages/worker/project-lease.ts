import { defineMachine, reject } from "../shared/machine.ts";

export type IdleLeaseState = { name: "idle"; token: number };
export type ArmedLeaseState = { name: "armed"; token: number; validUntil: number; at: number };
export type RefreshingLeaseState = { name: "refreshing"; token: number; validUntil: number };
export type StoppedLeaseState = { name: "stopped"; token: number };
export type ProjectLeaseState =
  | IdleLeaseState
  | ArmedLeaseState
  | RefreshingLeaseState
  | StoppedLeaseState;
export type LeaseBoundEvent = { type: "leaseBound"; validUntil: number; now: number };
export type LeaseDueEvent = { type: "due"; now: number };
export type LeaseResolvedEvent = {
  type: "resolved";
  token: number;
  validUntil: number | null;
  now: number;
};
export type LeaseUnavailableEvent = { type: "unavailable"; token: number; now: number };
export type LeaseSocketsGoneEvent = { type: "socketsGone" };
export type LeaseStopEvent = { type: "stop" };
export type ProjectLeaseEvent =
  | LeaseBoundEvent
  | LeaseDueEvent
  | LeaseResolvedEvent
  | LeaseUnavailableEvent
  | LeaseSocketsGoneEvent
  | LeaseStopEvent;
export type ProjectLeaseEffect =
  | { type: "arm"; at: number }
  | { type: "resolve"; token: number }
  | { type: "cancel" };
export type LeaseRunner = { wake: (() => void) | null };
export type LeaseTimer = ReturnType<typeof setTimeout>;

/**
 * In-place renewal of a Page host's cached Project access lease while
 * Project-inherited sync sockets are open.
 *
 * One runner per Page host renews the shared Project snapshot ahead of
 * `valid_until`, so healthy Project readers stay connected across lease
 * boundaries without closing and reconnecting. One Project lookup serves every
 * open socket on the Page. When the Project is unavailable, existing socket
 * deadlines remain untouched and each socket still closes fail-closed at
 * `valid_until`.
 *
 * States, each carrying a monotonic `token` fencing late refresh outcomes:
 * - idle: no open socket is bound to the Page's Project lease.
 * - armed: waiting until `at` (ahead of `validUntil`, or retry backoff) to
 *   refresh the Project snapshot.
 * - refreshing: one `resolve` call for `token` is running.
 * - stopped: terminal state once the Page host retires or deletes.
 *
 * Where effects run. On runtimes with WebSocket hibernation, the Page's single
 * Durable Object alarm calls `tick(now)` directly without keeping resident
 * timers alive. On resident fallback sockets (such as non-OIDC sockets or
 * runtimes without hibernation), each open socket passes its lifetime into
 * `serve(until)` so timers and fetches stay inside a live request context on
 * celld 0.6.3; if the driver socket closes, another live socket takes over.
 */

export const PROJECT_LEASE_RENEW_AHEAD_MS = 10_000;
export const PROJECT_LEASE_RETRY_MS = 2_000;

/**
 * When to start renewing a lease that ends at `validUntil`, from `now`.
 */
export const renewAt = (validUntil: number, now: number): number =>
  Math.max(now, validUntil - PROJECT_LEASE_RENEW_AHEAD_MS);

const ms = (value: unknown, label: string) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error(`${label} must be a time in ms`);
};

const token = (value: unknown) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error("token must be a count");
};

const at = (event: Record<string, unknown>) => ms(event.now, "now");

function transitionLease(
  state: ProjectLeaseState,
  event: ProjectLeaseEvent,
): import("../shared/machine.ts").TransitionResult<
  ProjectLeaseState,
  ProjectLeaseEffect,
  undefined
> {
  if (state.name === "stopped") return reject(state, "the Project lease runner stopped");
  switch (event.type) {
    case "leaseBound": {
      if (state.name === "idle") {
        const nextAt = renewAt(event.validUntil, event.now);
        return {
          state: { name: "armed", token: state.token, validUntil: event.validUntil, at: nextAt },
          effects: [{ type: "arm", at: nextAt }],
        };
      }
      if (state.name === "armed") {
        if (event.validUntil === state.validUntil)
          return reject(state, "already armed for this lease");
        if (event.validUntil > state.validUntil) {
          const nextAt = renewAt(event.validUntil, event.now);
          return {
            state: {
              name: "armed",
              token: state.token,
              validUntil: event.validUntil,
              at: nextAt,
            },
            effects: [{ type: "arm", at: nextAt }],
          };
        }
        const nextAt = Math.min(state.at, renewAt(event.validUntil, event.now));
        return {
          state: { name: "armed", token: state.token, validUntil: event.validUntil, at: nextAt },
          effects: nextAt === state.at ? [] : [{ type: "arm", at: nextAt }],
        };
      }
      if (event.validUntil > state.validUntil)
        return {
          state: { name: "refreshing", token: state.token, validUntil: event.validUntil },
          effects: [],
        };
      return reject(state, "a refresh is already running");
    }
    case "due": {
      if (state.name === "idle") return reject(state, "no lease is armed");
      if (state.name === "refreshing") return reject(state, "a refresh is already running");
      if (event.now < state.at) return reject(state, "not due yet");
      const nextToken = state.token + 1;
      return {
        state: { name: "refreshing", token: nextToken, validUntil: state.validUntil },
        effects: [{ type: "resolve", token: nextToken }],
      };
    }
    case "resolved": {
      if (state.name !== "refreshing") return reject(state, "no refresh is running");
      if (event.token !== state.token) return reject(state, "stale refresh outcome");
      if (event.validUntil === null)
        return { state: { name: "idle", token: state.token }, effects: [] };
      const nextAt = renewAt(event.validUntil, event.now);
      return {
        state: { name: "armed", token: state.token, validUntil: event.validUntil, at: nextAt },
        effects: [{ type: "arm", at: nextAt }],
      };
    }
    case "unavailable": {
      if (state.name !== "refreshing") return reject(state, "no refresh is running");
      if (event.token !== state.token) return reject(state, "stale refresh outcome");
      const retryAt = event.now + PROJECT_LEASE_RETRY_MS;
      if (retryAt < state.validUntil)
        return {
          state: { name: "armed", token: state.token, validUntil: state.validUntil, at: retryAt },
          effects: [{ type: "arm", at: retryAt }],
        };
      return { state: { name: "idle", token: state.token }, effects: [] };
    }
    case "socketsGone": {
      if (state.name === "idle") return reject(state, "already idle");
      return { state: { name: "idle", token: state.token }, effects: [{ type: "cancel" }] };
    }
    case "stop":
      return { state: { name: "stopped", token: state.token }, effects: [{ type: "cancel" }] };
  }
}

export const projectLeaseMachine = defineMachine({
  name: "project-lease",
  states: ["idle", "armed", "refreshing", "stopped"],
  events: ["leaseBound", "due", "resolved", "unavailable", "socketsGone", "stop"],
  initial: { name: "idle", token: 0 } as ProjectLeaseState,
  cases: {
    "armed/leaseBound": ["unchanged", "later", "earlier-rearm", "earlier-keep"],
    "refreshing/leaseBound": ["later", "not-later"],
    "armed/due": ["early", "on-time"],
    "refreshing/resolved": ["stale", "still-bound", "unbound"],
    "refreshing/unavailable": ["stale", "retry", "no-room"],
  },
  validate: {
    states: {
      idle: (state: Record<string, unknown>) => token(state.token),

      armed: (state: Record<string, unknown>) => {
        token(state.token);
        ms(state.validUntil, "validUntil");
        ms(state.at, "at");
      },

      refreshing: (state: Record<string, unknown>) => {
        token(state.token);
        ms(state.validUntil, "validUntil");
      },

      stopped: (state: Record<string, unknown>) => token(state.token),
    },
    events: {
      leaseBound: (event: Record<string, unknown>) => {
        ms(event.validUntil, "validUntil");
        at(event);
      },
      due: at,

      resolved: (event: Record<string, unknown>) => {
        token(event.token);
        if (event.validUntil !== null) ms(event.validUntil, "validUntil");
        at(event);
      },

      unavailable: (event: Record<string, unknown>) => {
        token(event.token);
        at(event);
      },
      socketsGone: () => {},
      stop: () => {},
    },
    effects: {
      arm: (effect: Record<string, unknown>) => ms(effect.at, "at"),

      resolve: (effect: Record<string, unknown>) => token(effect.token),
      cancel: () => {},
    },
  },
  transition: transitionLease,
});

/**
 * Runs `projectLeaseMachine` for one Page host.
 * `resolve()` refreshes the Page's Project snapshot, updates connected sockets,
 * and returns the next Project-bound `validUntil` in ms, or `null` when no
 * Project-bound socket remains. Throwing signals transient unavailability.
 */
export class ProjectLease {
  declare resolve;
  declare onError;
  declare now;
  declare setTimer;
  declare clearTimer;

  #state: ProjectLeaseState = projectLeaseMachine.initial;

  #timer: LeaseTimer | undefined;

  #timerAt: number | undefined;

  #driver: LeaseRunner | null = null;

  #runners: Map<LeaseRunner, LeaseRunner> = new Map();

  #pendingResolve: number | null = null;

  #refreshOwner: "alarm" | "runner" | null = null;

  constructor({
    resolve,
    onError = () => {},
    now = () => Date.now(),
    setTimer = (fn, msDelay) => setTimeout(fn, msDelay),
    clearTimer = (timer) => clearTimeout(timer),
  }: {
    resolve: () => Promise<number | null>;
    onError?: (error: unknown) => void;
    now?: () => number;
    setTimer?: (fn: () => void, msDelay: number) => LeaseTimer;
    clearTimer?: (timer: LeaseTimer) => void;
  }) {
    this.resolve = resolve;
    this.onError = onError;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
  }

  get state() {
    return this.#state;
  }

  leaseBound(validUntil: number) {
    this.#step({ type: "leaseBound", validUntil, now: this.now() });
  }

  socketsGone() {
    this.#step({ type: "socketsGone" });
  }

  stop() {
    this.#step({ type: "stop" });
  }

  /**
   * Run one due renewal directly from a Durable Object alarm without using
   *  resident `setTimeout` timers. Returns when the refresh settles.
   */
  async tick(current: number = this.now()) {
    if (this.#state.name !== "armed" || current < this.#state.at) return;
    const result = this.#step({ type: "due", now: current }, { runEffects: false });
    if (result.rejected) return;
    const resolveEffect = result.effects.find((effect) => effect.type === "resolve");
    if (!resolveEffect) return;
    this.#refreshOwner = "alarm";

    let validUntil: number | null;
    try {
      validUntil = await this.resolve();
    } catch (error) {
      if (this.#refreshOwner === "alarm") this.#refreshOwner = null;
      this.onError(error);
      this.#step(
        { type: "unavailable", token: resolveEffect.token, now: this.now() },
        { runEffects: false },
      );
      return;
    }
    if (this.#refreshOwner === "alarm") this.#refreshOwner = null;
    this.#step(
      { type: "resolved", token: resolveEffect.token, validUntil, now: this.now() },
      { runEffects: false },
    );
  }

  /**
   * Keep renewal timers and fetches inside a live resident socket's request.
   *  One socket drives at a time; when it closes, another live socket (or the
   *  Page DO alarm for hibernated peers) takes over and re-arms the renewal.
   */
  async serve(until: Promise<unknown>) {
    let open = true;

    const runner: LeaseRunner = { wake: null };
    this.#runners.set(runner, runner);
    const close = () => {
      if (!open) return;
      open = false;
      this.#runners.delete(runner);
      if (this.#driver === runner) {
        this.#clearTimer();
        this.#pendingResolve = null;
        this.#driver = null;
        if (this.#state.name === "refreshing" && this.#refreshOwner === "runner") {
          this.#refreshOwner = null;
          this.#step({
            type: "unavailable",
            token: this.#state.token,
            now: this.now(),
          });
        }
        this.#wakeOne();
      }
      runner.wake?.();
    };
    until.then(close, close);
    while (open && this.#state.name !== "stopped") {
      if (!this.#driver) this.#driver = runner;
      if (this.#driver === runner) this.#drive();
      await new Promise((resolve) => {
        runner.wake = () => resolve(undefined);
      });
      runner.wake = null;
    }
    close();
  }

  #wakeDriver() {
    if (this.#driver?.wake) this.#driver.wake();
    else this.#wakeOne();
  }

  #wakeOne() {
    for (const runner of this.#runners.values()) {
      if (runner.wake) {
        runner.wake();
        return;
      }
    }
  }

  #step(event: ProjectLeaseEvent, { runEffects = true }: { runEffects?: boolean } = {}) {
    const result = projectLeaseMachine.step(this.#state, event);
    this.#state = result.state;
    if (result.rejected || !runEffects) return result;
    for (const effect of result.effects) {
      if (effect.type === "cancel") {
        this.#clearTimer();
        this.#pendingResolve = null;
        if (this.#state.name === "stopped") {
          for (const runner of this.#runners.values()) runner.wake?.();
        }
      } else if (effect.type === "arm") {
        this.#clearTimer();
        this.#wakeDriver();
      } else if (effect.type === "resolve") {
        this.#pendingResolve = effect.token;
        this.#wakeDriver();
      }
    }
    return result;
  }

  #drive() {
    if (this.#pendingResolve !== null) {
      const activeToken = this.#pendingResolve;
      this.#pendingResolve = null;
      if (this.#state.name === "refreshing" && activeToken === this.#state.token) {
        this.#runResolve(activeToken);
        return;
      }
    }
    if (this.#state.name === "armed") {
      if (this.#timer !== undefined && this.#timerAt === this.#state.at) return;
      this.#arm(this.#state.at);
    } else {
      this.#clearTimer();
    }
  }

  #arm(targetAt: number) {
    this.#clearTimer();
    this.#timerAt = targetAt;
    const delay = Math.max(0, targetAt - this.now());
    this.#timer = this.setTimer(() => {
      this.#timer = undefined;
      this.#timerAt = undefined;
      if (this.#state.name !== "armed") return;
      const current = this.now();
      if (current < this.#state.at) {
        this.#arm(this.#state.at);
        return;
      }
      this.#step({ type: "due", now: current });
    }, delay);
    if (this.#timer && typeof this.#timer === "object" && "unref" in this.#timer)
      this.#timer.unref?.();
  }

  #clearTimer() {
    if (this.#timer !== undefined) this.clearTimer(this.#timer);
    this.#timer = undefined;
    this.#timerAt = undefined;
  }

  #runResolve(activeToken: number) {
    this.#refreshOwner = "runner";
    void (async () => {
      let validUntil: number | null;
      try {
        validUntil = await this.resolve();
      } catch (error) {
        if (this.#refreshOwner === "runner") this.#refreshOwner = null;
        this.onError(error);
        this.#step({ type: "unavailable", token: activeToken, now: this.now() });
        return;
      }
      if (this.#refreshOwner === "runner") this.#refreshOwner = null;
      this.#step({ type: "resolved", token: activeToken, validUntil, now: this.now() });
    })();
  }
}
