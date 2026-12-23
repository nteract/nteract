/**
 * Explicit state machine + RxJS edge controller bridging an untrusted view
 * iframe's `save-state` patches, and the shell's Reset, to
 * `POST /api/pages/<pageId>/view-state`.
 *
 * Enforces:
 * - Only declared writable persistence keys leave the bridge.
 * - Coalesced 80 ms debounce for rapid slider drags, 1 in-flight request + 1
 *   coalesced pending patch.
 * - A reset is never sent while an earlier save is unanswered, so the host
 *   applies it last. Only an unloading document, which can't wait, sends both
 *   at once. A reset drops the unsent edits it covers; an edit made after
 *   it wins over it. `pending` and `pendingReset` never share a key.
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
  /** Keys to reset once the request in flight is answered. */
  readonly pendingReset: readonly string[] | null;
  readonly inFlightReset: readonly string[] | null;
  readonly failures: number;
}

export type BridgeEvent =
  | { type: "patch"; patch: Record<string, unknown> }
  | { type: "reset"; keys: readonly string[] }
  | { type: "debounce_fired" }
  | { type: "flush_now" }
  | { type: "ack" }
  | { type: "retryable" }
  | { type: "refused" }
  | { type: "retry_timer" }
  | { type: "resume" }
  | { type: "close" };

/** One request's writes. A key is never in both. */
export interface BridgeWrite {
  patch?: Record<string, unknown>;
  reset?: string[];
}

export type BridgeEffect =
  | { type: "schedule_debounce" }
  | { type: "cancel_timers" }
  | ({ type: "send"; keepalive?: boolean } & BridgeWrite)
  | { type: "schedule_retry" }
  | { type: "schedule_cooldown" };

export const INITIAL_BRIDGE_STATE: BridgeState = Object.freeze({
  status: "idle",
  pending: null,
  inFlight: null,
  pendingReset: null,
  inFlightReset: null,
  failures: 0,
});

export const MAX_CONSECUTIVE_REFUSALS = 3;

type Patch = Readonly<Record<string, unknown>>;
type Transition = { state: BridgeState; effects: BridgeEffect[] };

const mergePatch = (base: Patch | null, next: Patch | null): Record<string, unknown> => ({
  ...base,
  ...next,
});

const omitKeys = (patch: Patch | null, keys: readonly string[] | null): Patch | null => {
  const kept = Object.entries(patch ?? {}).filter(([key]) => !keys?.includes(key));
  return kept.length ? Object.fromEntries(kept) : null;
};

const unionKeys = (a: readonly string[] | null, b: readonly string[] | null) => {
  const keys = [...new Set([...(a ?? []), ...(b ?? [])])];
  return keys.length ? keys : null;
};

const withoutPatched = (keys: readonly string[] | null, patch: Patch | null) => {
  const kept = (keys ?? []).filter((key) => !patch || !Object.hasOwn(patch, key));
  return kept.length ? kept : null;
};

const queueReset = (state: BridgeState, keys: readonly string[]): BridgeState => ({
  ...state,
  pending: omitKeys(state.pending, keys),
  pendingReset: unionKeys(state.pendingReset, keys),
});

/** With nothing in flight, send the queued reset, else the queued patch, else rest. */
function sendNext(state: BridgeState): Transition {
  const { pending, pendingReset } = state;
  if (pendingReset)
    return {
      state: {
        ...state,
        status: "in_flight",
        inFlight: null,
        pendingReset: null,
        inFlightReset: pendingReset,
      },
      effects: [{ type: "send", reset: [...pendingReset] }],
    };
  if (pending)
    return {
      state: {
        ...state,
        status: "in_flight",
        pending: null,
        inFlight: pending,
        inFlightReset: null,
      },
      effects: [{ type: "send", patch: { ...pending } }],
    };
  return {
    state: { ...state, status: "idle", inFlight: null, inFlightReset: null },
    effects: [],
  };
}

const suspend = (failures: number): Transition => ({
  state: { ...INITIAL_BRIDGE_STATE, status: "suspended", failures },
  effects: [{ type: "schedule_cooldown" }],
});

/** Pure transition function for the viewer → PageHost state write bridge. */
export function stateBridgeTransition(state: BridgeState, event: BridgeEvent): Transition {
  if (state.status === "closed") return { state, effects: [] };
  if (event.type === "close") {
    return {
      state: { ...INITIAL_BRIDGE_STATE, status: "closed", failures: state.failures },
      effects: [{ type: "cancel_timers" }],
    };
  }
  if (state.status === "suspended") {
    // A Reset pressed during the cooldown waits for its end. Edits are dropped.
    if (event.type === "reset")
      return {
        state: queueReset(state, event.keys),
        effects: [],
      };
    if (event.type === "resume") return sendNext({ ...state, failures: 0 });
    return { state, effects: [] };
  }

  switch (event.type) {
    case "patch": {
      if (Object.keys(event.patch).length === 0) return { state, effects: [] };
      const queued: BridgeState = {
        ...state,
        pending: mergePatch(state.pending, event.patch),
        pendingReset: withoutPatched(state.pendingReset, event.patch),
      };
      // While in_flight or throttled, coalesce into pending without resetting timers.
      if (state.status === "in_flight" || state.status === "throttled")
        return { state: queued, effects: [] };
      return {
        state: { ...queued, status: "buffering" },
        effects: [{ type: "schedule_debounce" }],
      };
    }
    case "reset": {
      if (event.keys.length === 0) return { state, effects: [] };
      const queued = queueReset(state, event.keys);
      if (state.status === "in_flight" || state.status === "throttled")
        return { state: queued, effects: [] };
      const next = sendNext(queued);
      return { state: next.state, effects: [{ type: "cancel_timers" }, ...next.effects] };
    }
    case "debounce_fired":
      if (state.status !== "buffering" || !state.pending) return { state, effects: [] };
      return sendNext(state);
    case "flush_now": {
      // The caller is about to stop, so everything queued goes in one request.
      const { pending, pendingReset } = state;
      if (!pending && !pendingReset) return { state, effects: [] };
      return {
        state: {
          ...state,
          status: "in_flight",
          pending: null,
          inFlight: pending,
          pendingReset: null,
          inFlightReset: pendingReset,
        },
        effects: [
          { type: "cancel_timers" },
          {
            type: "send",
            ...(pending && { patch: { ...pending } }),
            ...(pendingReset && { reset: [...pendingReset] }),
            keepalive: true,
          },
        ],
      };
    }
    case "ack":
      if (state.status !== "in_flight") return { state, effects: [] };
      return sendNext({ ...state, failures: 0 });
    case "retryable": {
      if (state.status !== "in_flight") return { state, effects: [] };
      const failures = state.failures + 1;
      if (failures >= MAX_CONSECUTIVE_REFUSALS) return suspend(failures);
      // What was queued during the request is newer than what the request held.
      const unsent = mergePatch(omitKeys(state.inFlight, state.pendingReset), state.pending);
      return {
        state: {
          status: "throttled",
          pending: Object.keys(unsent).length ? unsent : null,
          inFlight: null,
          pendingReset: unionKeys(
            withoutPatched(state.inFlightReset, state.pending),
            state.pendingReset,
          ),
          inFlightReset: null,
          failures,
        },
        effects: [{ type: "schedule_retry" }],
      };
    }
    case "refused": {
      if (state.status !== "in_flight") return { state, effects: [] };
      const failures = state.failures + 1;
      if (failures >= MAX_CONSECUTIVE_REFUSALS) return suspend(failures);
      if (state.pending && !state.pendingReset) {
        return {
          state: { ...state, status: "buffering", inFlight: null, inFlightReset: null, failures },
          effects: [{ type: "schedule_debounce" }],
        };
      }
      return sendNext({ ...state, failures });
    }
    case "retry_timer":
      if (state.status !== "throttled") return { state, effects: [] };
      return sendNext(state);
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
  /** The state document's `seq` that `live_state` was read at. */
  state_seq?: number;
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
    write: BridgeWrite,
    options?: { keepalive?: boolean },
  ) => Promise<SavePatchOutcome | SavePatchResult>;
  onStatus?: (status: BridgeStatus) => void;
  /** Called whenever a write settles or cooldown resumes. On `"ack"`, carries
   * the authoritative post-write `live_state` returned by the host and the
   * document `seq` it was read at, so the caller can tell whether its synced
   * copy is older or newer. */
  onSettled?: (
    reason: BridgeSettleReason,
    liveState?: import("../shared/view-state.ts").LiveViewState,
    stateSeq?: number,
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
  let unanswered: Promise<unknown> | null = null;
  let unloading = false;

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
        const { patch, reset, keepalive } = effect;
        const start = () =>
          send({ ...(patch && { patch }), ...(reset && { reset }) }, { keepalive });
        // A flush can find a request still unanswered. Two open requests can
        // reach the host in either order, so this one waits its turn, except
        // in a document that is unloading and won't be there to send it.
        const answer = unanswered && !unloading ? unanswered.then(start) : start();
        const settled = answer.then(
          (result): SavePatchOutcome => (typeof result === "string" ? { status: result } : result),
          (): SavePatchOutcome => ({ status: "retryable" }),
        );
        unanswered = settled;
        void settled.then((outcome) => {
          if (unanswered === settled) unanswered = null;
          if (mySeq !== seq || state.status === "closed") return;
          dispatch({ type: outcome.status === "ok" ? "ack" : outcome.status });
          if (state.status === "suspended") onSettled?.("suspended");
          else if (outcome.status === "ok")
            onSettled?.("ack", outcome.live_state, outcome.state_seq);
          else if (outcome.status === "refused") onSettled?.("refused");
        });
      }
    }
  };

  return {
    get status(): BridgeStatus {
      return state.status;
    },
    /** Whether a write to `key`, an edit or a reset, is queued or unanswered. */
    hasLocalKey(key: string): boolean {
      return Boolean(
        (state.pending && Object.hasOwn(state.pending, key)) ||
        (state.inFlight && Object.hasOwn(state.inFlight, key)) ||
        state.pendingReset?.includes(key) ||
        state.inFlightReset?.includes(key),
      );
    },
    propose(patch: Record<string, unknown>) {
      if (!canWrite) return;
      const filtered = filterWritablePatch(patch, persistence);
      if (Object.keys(filtered).length > 0) dispatch({ type: "patch", patch: filtered });
    },
    /** Return `keys` to their defaults, after any save already sent. */
    reset(keys: readonly string[]) {
      if (!canWrite) return;
      const writable = new Set(writablePersistedKeys(persistence));
      const resettable = keys.filter((key) => writable.has(key));
      if (resettable.length > 0) dispatch({ type: "reset", keys: resettable });
    },
    /** Send everything queued. `unloading` says the document is going away, so
     * nothing can wait for the request in flight. */
    flush(options: { unloading?: boolean } = {}) {
      if (!canWrite) return;
      unloading = options.unloading === true;
      dispatch({ type: "flush_now" });
      unloading = false;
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
