/**
 * Browser-side plain view-state client over the Page WebSocket (`t: "state"`).
 *
 * Keeps host-confirmed state (`ackedDoc$`) and optimistic local overlays
 * (`doc$`) distinct via a pure state machine (`viewStateClientStep`):
 * - Single-in-flight strict FIFO send pipeline so a rate-limited or transient
 *   retry can never overtake and overwrite a newer local edit.
 * - Host-capability gate (`hostSupportsState`) proven per socket by the host's
 *   join snapshot so a new viewer talking to an older host never sends an
 *   unknown `t: "state"` frame that closes the shared Page socket.
 * - Write authority (`writeAuthority`) is tracked separately from UI edit
 *   pauses (`pauseEdits("reload")`), so reconnects and retry timers keep
 *   draining already-accepted edits until confirmed loss of permission.
 */
import {
  asyncScheduler,
  BehaviorSubject,
  type Observable,
  type SchedulerLike,
  type Subscription,
} from "rxjs";
import type { ViewStateDocShape } from "../shared/view-state.ts";
import type { StateWireFrame, StateWireOp } from "../sync/wire.ts";

const TRANSIENT_ERROR_CODES = new Set(["state_rate_limited", "page_recovery_blocked", "io"]);
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 300;

export interface PendingStateWrite {
  readonly r: number;
  readonly op: StateWireOp;
  readonly sets: Readonly<Record<string, string>>;
  readonly deletes: readonly string[];
  readonly status: "queued" | "inflight" | "retry_waiting";
  readonly attempts: number;
}

export interface ViewStateClientState {
  readonly ready: boolean;
  readonly connected: boolean;
  /** True once the current socket has received a `t: "state"` frame from the host. */
  readonly hostSupportsState: boolean;
  /** True while the user's grant allows writing view state (independent of UI pause). */
  readonly writeAuthority: boolean;
  readonly confirmedSeq: number;
  readonly confirmedValues: Readonly<Record<string, string>>;
  readonly nextR: number;
  readonly pending: readonly PendingStateWrite[];
  readonly closed: boolean;
}

export type ViewStateClientEvent =
  | { type: "seed"; seq: number; values: Readonly<Record<string, string>> }
  | { type: "connected"; writeAuthority?: boolean }
  | { type: "disconnected" }
  | { type: "set_write_authority"; writeAuthority: boolean }
  | { type: "write_authority_lost" }
  | {
      type: "commit";
      op: StateWireOp;
      sets: Readonly<Record<string, string>>;
      deletes: readonly string[];
    }
  | { type: "frame"; frame: StateWireFrame }
  | { type: "retry_timer"; r: number }
  | { type: "reset" }
  | { type: "close" };

export type ViewStateClientEffect =
  | { type: "send"; r: number; op: StateWireOp }
  | { type: "arm_retry"; r: number; delayMs: number }
  | { type: "cancel_retry"; r: number }
  | { type: "cancel_all_retries" }
  | { type: "notify_ready" };

const EMPTY_VALUES: Readonly<Record<string, string>> = Object.freeze({});

/** Validate and normalize a HTTP `/connect` `view_state` snapshot (`{ seq, values }`). */
export function parseViewStateSnapshot(
  raw: unknown,
): { seq: number; values: Record<string, string> } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as { seq?: unknown; values?: unknown };
  if (
    typeof candidate.seq !== "number" ||
    !Number.isSafeInteger(candidate.seq) ||
    candidate.seq < 0 ||
    !candidate.values ||
    typeof candidate.values !== "object" ||
    Array.isArray(candidate.values)
  ) {
    return undefined;
  }
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidate.values)) {
    if (typeof value === "string") values[key] = value;
  }
  return { seq: candidate.seq, values };
}

export function initialViewStateClientState(options?: {
  writeAuthority?: boolean;
}): ViewStateClientState {
  return {
    ready: false,
    connected: false,
    hostSupportsState: false,
    writeAuthority: options?.writeAuthority ?? false,
    confirmedSeq: 0,
    confirmedValues: EMPTY_VALUES,
    nextR: 1,
    pending: [],
    closed: false,
  };
}

function applyDelta(
  base: Readonly<Record<string, string>>,
  sets?: Readonly<Record<string, string>>,
  deletes?: readonly string[],
): Record<string, string> {
  const next: Record<string, string> = { ...base };
  if (deletes) {
    for (const key of deletes) delete next[key];
  }
  if (sets) {
    for (const [key, encoded] of Object.entries(sets)) next[key] = encoded;
  }
  return next;
}

export function confirmedViewStateDoc(state: ViewStateClientState): ViewStateDocShape | undefined {
  if (!state.ready) return undefined;
  return { format: 1, seq: state.confirmedSeq, values: state.confirmedValues };
}

export function effectiveViewStateDoc(state: ViewStateClientState): ViewStateDocShape | undefined {
  if (!state.ready) return undefined;
  if (state.pending.length === 0) {
    return { format: 1, seq: state.confirmedSeq, values: state.confirmedValues };
  }
  let values: Record<string, string> = { ...state.confirmedValues };
  for (const entry of state.pending) {
    values = applyDelta(values, entry.sets, entry.deletes);
  }
  return { format: 1, seq: state.confirmedSeq, values };
}

/**
 * Single-in-flight strict FIFO dispatcher: sends `pending[0]` when the socket
 * is connected, the host has proved `t: "state"` support on this socket, write
 * authority is held, and `pending[0]` is currently `"queued"`.
 */
function dispatchHead(
  pending: readonly PendingStateWrite[],
  connected: boolean,
  hostSupportsState: boolean,
  writeAuthority: boolean,
): { pending: readonly PendingStateWrite[]; effects: ViewStateClientEffect[] } {
  if (!connected || !hostSupportsState || !writeAuthority || pending.length === 0) {
    return { pending, effects: [] };
  }
  const head = pending[0];
  if (head.status !== "queued") return { pending, effects: [] };
  const nextPending = pending.slice();
  nextPending[0] = { ...head, status: "inflight" };
  return {
    pending: nextPending,
    effects: [{ type: "send", r: head.r, op: head.op }],
  };
}

export function viewStateClientStep(
  state: ViewStateClientState,
  event: ViewStateClientEvent,
): { state: ViewStateClientState; effects: ViewStateClientEffect[] } {
  if (state.closed) return { state, effects: [] };

  switch (event.type) {
    case "seed": {
      const becameReady = !state.ready;
      const shouldUpdate = becameReady || event.seq > state.confirmedSeq;
      const next: ViewStateClientState = {
        ...state,
        ready: true,
        confirmedSeq: shouldUpdate ? event.seq : state.confirmedSeq,
        confirmedValues: shouldUpdate ? Object.freeze({ ...event.values }) : state.confirmedValues,
      };
      return { state: next, effects: becameReady ? [{ type: "notify_ready" }] : [] };
    }

    case "connected": {
      const writeAuthority = event.writeAuthority ?? state.writeAuthority;
      if (!writeAuthority) {
        const hadPending = state.pending.length > 0;
        return {
          state: {
            ...state,
            connected: true,
            hostSupportsState: false,
            writeAuthority: false,
            pending: [],
          },
          effects: hadPending ? [{ type: "cancel_all_retries" }] : [],
        };
      }
      // Wait for the host's join `t: "state"` snapshot on this socket before
      // sending queued writes so we never send `t: "state"` to an older host
      // or race ahead of doc join.
      return {
        state: { ...state, connected: true, hostSupportsState: false, writeAuthority },
        effects: [],
      };
    }

    case "disconnected": {
      if (
        !state.connected &&
        !state.hostSupportsState &&
        state.pending.every((e) => e.status === "queued")
      ) {
        return { state, effects: [] };
      }
      const hadTimers = state.pending.some((e) => e.status === "retry_waiting");
      const pending = state.pending.map(
        (entry): PendingStateWrite =>
          entry.status === "queued" ? entry : { ...entry, status: "queued" },
      );
      return {
        state: { ...state, connected: false, hostSupportsState: false, pending },
        effects: hadTimers ? [{ type: "cancel_all_retries" }] : [],
      };
    }

    case "set_write_authority": {
      if (state.writeAuthority === event.writeAuthority) return { state, effects: [] };
      if (!event.writeAuthority) {
        return { state: { ...state, writeAuthority: false }, effects: [] };
      }
      const flushed = dispatchHead(state.pending, state.connected, state.hostSupportsState, true);
      return {
        state: { ...state, writeAuthority: true, pending: flushed.pending },
        effects: flushed.effects,
      };
    }

    case "write_authority_lost": {
      const hadPending = state.pending.length > 0;
      return {
        state: { ...state, writeAuthority: false, pending: [] },
        effects: hadPending ? [{ type: "cancel_all_retries" }] : [],
      };
    }

    case "commit": {
      if (!state.writeAuthority) return { state, effects: [] };
      const r = state.nextR;
      const entry: PendingStateWrite = {
        r,
        op: event.op,
        sets: { ...event.sets },
        deletes: [...event.deletes],
        status: "queued",
        attempts: 0,
      };
      const flushed = dispatchHead(
        [...state.pending, entry],
        state.connected,
        state.hostSupportsState,
        state.writeAuthority,
      );
      return {
        state: {
          ...state,
          nextR: r + 1,
          pending: flushed.pending,
        },
        effects: flushed.effects,
      };
    }

    case "frame": {
      const { frame } = event;
      const effects: ViewStateClientEffect[] = [];
      const hostSupportsState = state.hostSupportsState || state.connected;

      // Non-fatal refusal answering request `r`.
      if (frame.error) {
        if (frame.r === undefined) {
          const flushed = dispatchHead(
            state.pending,
            state.connected,
            hostSupportsState,
            state.writeAuthority,
          );
          return {
            state: { ...state, hostSupportsState, pending: flushed.pending },
            effects: flushed.effects,
          };
        }
        const idx = state.pending.findIndex((e) => e.r === frame.r);
        if (idx === -1) {
          const flushed = dispatchHead(
            state.pending,
            state.connected,
            hostSupportsState,
            state.writeAuthority,
          );
          return {
            state: { ...state, hostSupportsState, pending: flushed.pending },
            effects: flushed.effects,
          };
        }
        const entry = state.pending[idx];
        if (TRANSIENT_ERROR_CODES.has(frame.error.code) && entry.attempts < MAX_RETRY_ATTEMPTS) {
          const attempts = entry.attempts + 1;
          const delayMs = RETRY_BASE_MS * 2 ** (attempts - 1);
          const pending = state.pending.slice();
          pending[idx] = { ...entry, status: "retry_waiting", attempts };
          effects.push({ type: "arm_retry", r: entry.r, delayMs });
          return { state: { ...state, hostSupportsState, pending }, effects };
        }
        const remaining = state.pending.filter((e) => e.r !== frame.r);
        effects.push({ type: "cancel_retry", r: frame.r });
        const flushed = dispatchHead(
          remaining,
          state.connected,
          hostSupportsState,
          state.writeAuthority,
        );
        return {
          state: { ...state, hostSupportsState, pending: flushed.pending },
          effects: [...effects, ...flushed.effects],
        };
      }

      // Full snapshot from host (on join / reconnect / recovery). Guard against
      // a late snapshot from a retired socket regressing `confirmedSeq`.
      if (frame.values !== undefined) {
        const becameReady = !state.ready;
        const staleSnapshot =
          state.ready && frame.seq !== undefined && frame.seq < state.confirmedSeq;
        const confirmedSeq = staleSnapshot ? state.confirmedSeq : (frame.seq ?? state.confirmedSeq);
        const confirmedValues = staleSnapshot
          ? state.confirmedValues
          : Object.freeze({ ...frame.values });
        let remaining = state.pending;
        if (frame.r !== undefined && remaining.some((e) => e.r === frame.r)) {
          remaining = remaining.filter((e) => e.r !== frame.r);
          effects.push({ type: "cancel_retry", r: frame.r });
        }
        if (becameReady) effects.push({ type: "notify_ready" });
        const flushed = dispatchHead(
          remaining,
          state.connected,
          hostSupportsState,
          state.writeAuthority,
        );
        return {
          state: {
            ...state,
            ready: true,
            hostSupportsState,
            confirmedSeq,
            confirmedValues,
            pending: flushed.pending,
          },
          effects: [...effects, ...flushed.effects],
        };
      }

      // Incremental delta and/or writer ack.
      let remaining = state.pending;
      if (frame.r !== undefined && remaining.some((e) => e.r === frame.r)) {
        remaining = remaining.filter((e) => e.r !== frame.r);
        effects.push({ type: "cancel_retry", r: frame.r });
      }
      let confirmedSeq = state.confirmedSeq;
      let confirmedValues = state.confirmedValues;
      const becameReady = !state.ready && frame.seq !== undefined;
      if (frame.seq !== undefined && frame.seq > state.confirmedSeq) {
        confirmedSeq = frame.seq;
        if (frame.sets || frame.deletes) {
          confirmedValues = Object.freeze(
            applyDelta(state.confirmedValues, frame.sets, frame.deletes),
          );
        }
      }
      if (becameReady) effects.push({ type: "notify_ready" });
      const flushed = dispatchHead(
        remaining,
        state.connected,
        hostSupportsState,
        state.writeAuthority,
      );
      return {
        state: {
          ...state,
          ready: state.ready || frame.seq !== undefined,
          hostSupportsState,
          confirmedSeq,
          confirmedValues,
          pending: flushed.pending,
        },
        effects: [...effects, ...flushed.effects],
      };
    }

    case "retry_timer": {
      const idx = state.pending.findIndex((e) => e.r === event.r);
      if (idx === -1) return { state, effects: [] };
      const entry = state.pending[idx];
      if (entry.status !== "retry_waiting") return { state, effects: [] };
      if (!state.writeAuthority) {
        return {
          state: { ...state, pending: state.pending.filter((e) => e.r !== event.r) },
          effects: [],
        };
      }
      const nextPending = state.pending.slice();
      nextPending[idx] = { ...entry, status: "queued" };
      const flushed = dispatchHead(
        nextPending,
        state.connected,
        state.hostSupportsState,
        state.writeAuthority,
      );
      return { state: { ...state, pending: flushed.pending }, effects: flushed.effects };
    }

    case "reset": {
      if (
        !state.ready &&
        !state.connected &&
        !state.hostSupportsState &&
        state.confirmedSeq === 0 &&
        state.confirmedValues === EMPTY_VALUES &&
        state.pending.length === 0
      ) {
        return { state, effects: [] };
      }
      const hadTimers = state.pending.some((e) => e.status === "retry_waiting");
      return {
        state: {
          ...initialViewStateClientState({ writeAuthority: state.writeAuthority }),
          nextR: state.nextR,
        },
        effects: hadTimers ? [{ type: "cancel_all_retries" }] : [],
      };
    }

    case "close": {
      const hadTimers = state.pending.some((e) => e.status === "retry_waiting");
      return {
        state: { ...state, closed: true, connected: false, hostSupportsState: false, pending: [] },
        effects: hadTimers ? [{ type: "cancel_all_retries" }] : [],
      };
    }
  }
}

export interface ViewStateClientOptions {
  /** Send one `t: "state"` frame over the active WebSocket. Returns false if unsent. */
  send: (r: number, op: StateWireOp) => boolean;
  writeAuthority?: boolean;
  scheduler?: SchedulerLike;
  onAckedChange?: () => void;
}

/**
 * Live RxJS store wrapping `viewStateClientStep`. Exposes the same
 * `doc$` / `ackedDoc$` / `demand()` surface consumed by views, inline prose
 * projections, and card capture.
 */
export class ViewStateClient {
  #state: ViewStateClientState;
  #send: (r: number, op: StateWireOp) => boolean;
  #scheduler: SchedulerLike;
  #onAckedChange?: () => void;
  #doc$: BehaviorSubject<ViewStateDocShape | undefined>;
  #ackedDoc$: BehaviorSubject<ViewStateDocShape | undefined>;
  #retryTimers = new Map<number, Subscription>();
  #readyWaiters: Array<(ready: boolean) => void> = [];
  #settledWaiters: Array<() => void> = [];

  constructor(options: ViewStateClientOptions) {
    this.#state = initialViewStateClientState({ writeAuthority: options.writeAuthority });
    this.#send = options.send;
    this.#scheduler = options.scheduler ?? asyncScheduler;
    this.#onAckedChange = options.onAckedChange;
    this.#doc$ = new BehaviorSubject<ViewStateDocShape | undefined>(undefined);
    this.#ackedDoc$ = new BehaviorSubject<ViewStateDocShape | undefined>(undefined);
  }

  get doc$(): Observable<ViewStateDocShape | undefined> {
    return this.#doc$.asObservable();
  }

  get ackedDoc$(): Observable<ViewStateDocShape | undefined> {
    return this.#ackedDoc$.asObservable();
  }

  get doc(): ViewStateDocShape | undefined {
    return this.#doc$.getValue();
  }

  get ackedDoc(): ViewStateDocShape | undefined {
    return this.#ackedDoc$.getValue();
  }

  isReady(): boolean {
    return this.#state.ready && !this.#state.closed;
  }

  hasPending(): boolean {
    return this.#state.pending.length > 0;
  }

  /** No-op compatibility hook matching `HostDocReplica.demand()`. */
  demand(): () => void {
    return () => {};
  }

  whenReady(signal?: AbortSignal): Promise<boolean> {
    if (this.#state.closed || signal?.aborted) return Promise.resolve(false);
    if (this.#state.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ready: boolean) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(ready);
      };
      const onAbort = () => {
        const idx = this.#readyWaiters.indexOf(done);
        if (idx !== -1) this.#readyWaiters.splice(idx, 1);
        done(false);
      };
      this.#readyWaiters.push(done);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Wait until all pending optimistic writes have been acked or settled (bounded by `timeoutMs`). */
  whenSettled(timeoutMs = 1500): Promise<void> {
    if (this.#state.pending.length === 0 || this.#state.closed) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: Subscription | null = null;
      const done = () => {
        timer?.unsubscribe();
        timer = null;
        const idx = this.#settledWaiters.indexOf(done);
        if (idx !== -1) this.#settledWaiters.splice(idx, 1);
        resolve();
      };
      this.#settledWaiters.push(done);
      timer = this.#scheduler.schedule(done, timeoutMs);
    });
  }

  seed(snapshot?: { seq: number; values: Readonly<Record<string, string>> } | null): void {
    this.#dispatch({
      type: "seed",
      seq: snapshot?.seq ?? 0,
      values: snapshot?.values ?? {},
    });
  }

  onConnected(writeAuthority?: boolean): void {
    this.#dispatch({ type: "connected", writeAuthority });
  }

  onDisconnected(): void {
    this.#dispatch({ type: "disconnected" });
  }

  setWriteAuthority(writeAuthority: boolean): void {
    this.#dispatch({ type: "set_write_authority", writeAuthority });
  }

  onWriteAuthorityLost(): void {
    this.#dispatch({ type: "write_authority_lost" });
  }

  onFrame(frame: StateWireFrame): void {
    this.#dispatch({ type: "frame", frame });
  }

  commit(
    op: StateWireOp,
    delta: { sets: Readonly<Record<string, string>>; deletes: readonly string[] },
  ): boolean {
    const beforeNextR = this.#state.nextR;
    this.#dispatch({ type: "commit", op, sets: delta.sets, deletes: delta.deletes });
    return this.#state.nextR !== beforeNextR;
  }

  /** Drop replica-scoped state during rekey while keeping observables and ready waiters alive. */
  reset(): void {
    this.#dispatch({ type: "reset" });
  }

  close(): void {
    this.#dispatch({ type: "close" });
    this.#cancelAllRetries();
    for (const resolve of this.#readyWaiters.splice(0)) resolve(false);
    for (const resolve of this.#settledWaiters.splice(0)) resolve();
    this.#doc$.next(undefined);
    this.#ackedDoc$.next(undefined);
    this.#doc$.complete();
    this.#ackedDoc$.complete();
  }

  #dispatch(event: ViewStateClientEvent): void {
    const prev = this.#state;
    const { state: next, effects } = viewStateClientStep(prev, event);
    this.#state = next;

    const confirmedChanged =
      prev.ready !== next.ready ||
      prev.confirmedSeq !== next.confirmedSeq ||
      prev.confirmedValues !== next.confirmedValues;
    const effectiveChanged = confirmedChanged || prev.pending !== next.pending;

    if (!next.closed) {
      if (confirmedChanged) {
        this.#ackedDoc$.next(confirmedViewStateDoc(next));
      }
      if (effectiveChanged) {
        this.#doc$.next(effectiveViewStateDoc(next));
      }
      if (confirmedChanged || (prev.pending.length > 0 && next.pending.length === 0)) {
        this.#onAckedChange?.();
      }
    }

    for (const effect of effects) {
      switch (effect.type) {
        case "send": {
          const sent = this.#send(effect.r, effect.op);
          if (!sent && !this.#state.closed) {
            this.#dispatch({ type: "disconnected" });
            return;
          }
          break;
        }
        case "arm_retry": {
          this.#cancelRetry(effect.r);
          const sub = this.#scheduler.schedule(() => {
            this.#retryTimers.delete(effect.r);
            this.#dispatch({ type: "retry_timer", r: effect.r });
          }, effect.delayMs);
          this.#retryTimers.set(effect.r, sub);
          break;
        }
        case "cancel_retry":
          this.#cancelRetry(effect.r);
          break;
        case "cancel_all_retries":
          this.#cancelAllRetries();
          break;
        case "notify_ready":
          for (const resolve of this.#readyWaiters.splice(0)) resolve(true);
          break;
      }
    }

    if (this.#state.pending.length === 0 && this.#settledWaiters.length > 0) {
      for (const resolve of this.#settledWaiters.splice(0)) resolve();
    }
  }

  #cancelRetry(r: number): void {
    const existing = this.#retryTimers.get(r);
    if (existing) {
      existing.unsubscribe();
      this.#retryTimers.delete(r);
    }
  }

  #cancelAllRetries(): void {
    for (const sub of this.#retryTimers.values()) sub.unsubscribe();
    this.#retryTimers.clear();
  }
}
