/**
 * Explicit state machine + RxJS edge controller bridging an untrusted view
 * iframe's `save-state` patches to `POST /api/pages/<pageId>/view-state`.
 *
 * Enforces:
 * - Only declared writable persistence keys leave the bridge.
 * - Coalesced 80 ms debounce for rapid slider drags, 1 in-flight request + 1
 *   coalesced pending patch.
 * - Backoff on 429 (`throttled`), circuit-breaking after 3 consecutive
 *   refusals (`suspended`) without auto-remounting or blocking the user.
 */
import { Subscription, asyncScheduler, timer, type SchedulerLike } from "rxjs";
import type { PersistenceMap } from "../shared/view-state.ts";

export type BridgeStatus =
  | "idle"
  | "buffering"
  | "in_flight"
  | "throttled"
  | "suspended"
  | "closed";

export interface BridgeState {
  readonly status: BridgeStatus;
  readonly pending: Readonly<Record<string, unknown>> | null;
  readonly inFlight: Readonly<Record<string, unknown>> | null;
  readonly failures: number;
}

export type BridgeEvent =
  | { type: "patch"; patch: Record<string, unknown> }
  | { type: "debounce_fired" }
  | { type: "flush_now" }
  | { type: "ack" }
  | { type: "retryable" }
  | { type: "refused" }
  | { type: "retry_timer" }
  | { type: "resume" }
  | { type: "close" };

export type BridgeEffect =
  | { type: "schedule_debounce" }
  | { type: "cancel_timers" }
  | { type: "send"; patch: Record<string, unknown>; keepalive?: boolean }
  | { type: "schedule_retry" }
  | { type: "schedule_cooldown" };

export const INITIAL_BRIDGE_STATE: BridgeState = Object.freeze({
  status: "idle",
  pending: null,
  inFlight: null,
  failures: 0,
});

export const MAX_CONSECUTIVE_REFUSALS = 3;

const mergePatch = (
  base: Readonly<Record<string, unknown>> | null,
  next: Record<string, unknown>,
): Record<string, unknown> => ({ ...base, ...next });

/** Pure transition function for the viewer → PageHost state write bridge. */
export function stateBridgeTransition(
  state: BridgeState,
  event: BridgeEvent,
): { state: BridgeState; effects: BridgeEffect[] } {
  if (state.status === "closed") return { state, effects: [] };
  if (event.type === "close") {
    return {
      state: { status: "closed", pending: null, inFlight: null, failures: state.failures },
      effects: [{ type: "cancel_timers" }],
    };
  }
  if (state.status === "suspended") {
    if (event.type === "resume") {
      return {
        state: { status: "idle", pending: null, inFlight: null, failures: 0 },
        effects: [],
      };
    }
    return { state, effects: [] };
  }

  switch (event.type) {
    case "patch": {
      if (Object.keys(event.patch).length === 0) return { state, effects: [] };
      const pending = mergePatch(state.pending, event.patch);
      if (state.status === "idle" || state.status === "buffering") {
        return {
          state: { ...state, status: "buffering", pending },
          effects: [{ type: "schedule_debounce" }],
        };
      }
      // While in_flight or throttled, coalesce into pending without resetting timers.
      return { state: { ...state, pending }, effects: [] };
    }
    case "debounce_fired": {
      if (state.status !== "buffering" || !state.pending) return { state, effects: [] };
      const sending = { ...state.pending };
      return {
        state: { ...state, status: "in_flight", pending: null, inFlight: sending },
        effects: [{ type: "send", patch: sending }],
      };
    }
    case "flush_now": {
      if (!state.pending) return { state, effects: [] };
      const sending = { ...state.pending };
      return {
        state: { ...state, status: "in_flight", pending: null, inFlight: sending },
        effects: [{ type: "cancel_timers" }, { type: "send", patch: sending, keepalive: true }],
      };
    }
    case "ack": {
      if (state.status !== "in_flight") return { state, effects: [] };
      if (state.pending) {
        const sending = { ...state.pending };
        return {
          state: { status: "in_flight", pending: null, inFlight: sending, failures: 0 },
          effects: [{ type: "send", patch: sending }],
        };
      }
      return {
        state: { status: "idle", pending: null, inFlight: null, failures: 0 },
        effects: [],
      };
    }
    case "retryable": {
      if (state.status !== "in_flight") return { state, effects: [] };
      const failures = state.failures + 1;
      if (failures >= MAX_CONSECUTIVE_REFUSALS) {
        return {
          state: { status: "suspended", pending: null, inFlight: null, failures },
          effects: [{ type: "schedule_cooldown" }],
        };
      }
      const pending = state.inFlight
        ? mergePatch(state.inFlight, state.pending ? { ...state.pending } : {})
        : state.pending;
      return {
        state: { status: "throttled", pending, inFlight: null, failures },
        effects: [{ type: "schedule_retry" }],
      };
    }
    case "refused": {
      if (state.status !== "in_flight") return { state, effects: [] };
      const failures = state.failures + 1;
      if (failures >= MAX_CONSECUTIVE_REFUSALS) {
        return {
          state: { status: "suspended", pending: null, inFlight: null, failures },
          effects: [{ type: "schedule_cooldown" }],
        };
      }
      if (state.pending) {
        return {
          state: { status: "buffering", pending: state.pending, inFlight: null, failures },
          effects: [{ type: "schedule_debounce" }],
        };
      }
      return {
        state: { status: "idle", pending: null, inFlight: null, failures },
        effects: [],
      };
    }
    case "retry_timer": {
      if (state.status !== "throttled") return { state, effects: [] };
      if (!state.pending) {
        return {
          state: { ...state, status: "idle", inFlight: null },
          effects: [],
        };
      }
      const sending = { ...state.pending };
      return {
        state: { ...state, status: "in_flight", pending: null, inFlight: sending },
        effects: [{ type: "send", patch: sending }],
      };
    }
    case "resume":
      return { state, effects: [] };
  }
}

/** Return only keys declared as writable in `persistence` (`shared` or `channel` with `read-write`). */
export function filterWritablePatch(
  patch: Record<string, unknown>,
  persistence: PersistenceMap,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(persistence, key)) continue;
    const rule = persistence[key];
    if (!rule) continue;
    if (rule.scope === "channel" && rule.mode === "read") continue;
    out[key] = value;
  }
  return out;
}

export function writablePersistedKeys(persistence: PersistenceMap): string[] {
  return Object.entries(persistence)
    .filter(([, rule]) => rule.scope === "shared" || rule.mode !== "read")
    .map(([key]) => key);
}

export type SavePatchResult = "ok" | "retryable" | "refused";
export type SavePatchOutcome = {
  status: SavePatchResult;
  live_state?: import("../shared/view-state.ts").LiveViewState;
};

export type BridgeSettleReason = "ack" | "refused" | "suspended" | "resumed";

export interface ViewStateBridgeOptions {
  persistence: PersistenceMap;
  canWrite: boolean;
  debounceMs?: number;
  retryMs?: number;
  cooldownMs?: number;
  scheduler?: SchedulerLike;
  send: (
    patch: Record<string, unknown>,
    options?: { keepalive?: boolean },
  ) => Promise<SavePatchOutcome | SavePatchResult>;
  onStatus?: (status: BridgeStatus) => void;
  /** Called whenever a write settles or cooldown resumes. On `"ack"`, carries
   * the authoritative post-write `live_state` returned by the host so the
   * caller never reverts to a pre-ack WebSocket snapshot. */
  onSettled?: (
    reason: BridgeSettleReason,
    liveState?: import("../shared/view-state.ts").LiveViewState,
  ) => void;
}

/** Edge controller driving `stateBridgeTransition` with RxJS timers. */
export function createViewStateBridge(options: ViewStateBridgeOptions) {
  const {
    persistence,
    canWrite,
    debounceMs = 80,
    retryMs = 1000,
    cooldownMs = 5000,
    scheduler = asyncScheduler,
    send,
    onStatus,
    onSettled,
  } = options;
  let state: BridgeState = INITIAL_BRIDGE_STATE;
  let timerSub: Subscription | null = null;
  let seq = 0;

  const cancelTimers = () => {
    timerSub?.unsubscribe();
    timerSub = null;
  };

  const dispatch = (event: BridgeEvent) => {
    const prevStatus = state.status;
    const next = stateBridgeTransition(state, event);
    state = next.state;
    if (state.status !== prevStatus) onStatus?.(state.status);
    for (const effect of next.effects) {
      if (effect.type === "cancel_timers") {
        cancelTimers();
      } else if (effect.type === "schedule_debounce") {
        cancelTimers();
        timerSub = timer(debounceMs, scheduler).subscribe(() =>
          dispatch({ type: "debounce_fired" }),
        );
      } else if (effect.type === "schedule_retry") {
        cancelTimers();
        timerSub = timer(retryMs, scheduler).subscribe(() => dispatch({ type: "retry_timer" }));
      } else if (effect.type === "schedule_cooldown") {
        cancelTimers();
        timerSub = timer(cooldownMs, scheduler).subscribe(() => {
          dispatch({ type: "resume" });
          onSettled?.("resumed");
        });
      } else if (effect.type === "send") {
        const mySeq = ++seq;
        void send(effect.patch, { keepalive: effect.keepalive })
          .then(
            (
              result,
            ): {
              event: BridgeEvent;
              liveState?: import("../shared/view-state.ts").LiveViewState;
            } => {
              const outcome: SavePatchOutcome =
                typeof result === "string" ? { status: result } : result;
              return {
                event:
                  outcome.status === "ok"
                    ? { type: "ack" }
                    : outcome.status === "retryable"
                      ? { type: "retryable" }
                      : { type: "refused" },
                liveState: outcome.live_state,
              };
            },
            (): {
              event: BridgeEvent;
              liveState?: import("../shared/view-state.ts").LiveViewState;
            } => ({ event: { type: "retryable" }, liveState: undefined }),
          )
          .then(({ event: outcome, liveState }) => {
            if (mySeq === seq && state.status !== "closed") {
              dispatch(outcome);
              if (state.status === "suspended") onSettled?.("suspended");
              else if (outcome.type === "ack") onSettled?.("ack", liveState);
              else if (outcome.type === "refused") onSettled?.("refused");
            }
          });
      }
    }
  };

  return {
    get status(): BridgeStatus {
      return state.status;
    },
    hasLocalKey(key: string): boolean {
      return Boolean(
        (state.pending && Object.hasOwn(state.pending, key)) ||
        (state.inFlight && Object.hasOwn(state.inFlight, key)),
      );
    },
    propose(patch: Record<string, unknown>) {
      if (!canWrite) return;
      const filtered = filterWritablePatch(patch, persistence);
      if (Object.keys(filtered).length > 0) dispatch({ type: "patch", patch: filtered });
    },
    flush() {
      if (!canWrite) return;
      dispatch({ type: "flush_now" });
    },
    resume() {
      dispatch({ type: "resume" });
    },
    close() {
      cancelTimers();
      dispatch({ type: "close" });
    },
  };
}
