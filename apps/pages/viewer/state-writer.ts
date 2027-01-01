/**
 * Explicit state machine and RxJS coalescer for browser view-state writes over
 * the Page WebSocket (`t: "state"`). Lives in the lazy view chunk so
 * `shared/view-state.ts` stays off the home-route critical path.
 *
 * Leading-edge writes commit immediately (0 ms) via `ViewStateClient.commit()`,
 * updating inline `<Stat />`/`<Text />` prose and sibling views synchronously
 * while sending a single CBOR `t: "state"` frame. A short trailing coalesce
 * window (`coalesceMs`, default 80 ms) groups 60 Hz slider drags into ~12
 * frames/sec.
 */
import { asyncScheduler, timer, type SchedulerLike, type Subscription } from "rxjs";
import {
  STATE_LIMITS,
  channelTypeRules,
  prepareStateMutation,
  writablePersistedKeys,
  type PersistenceMap,
  type ViewStateDocShape,
  type ViewStateMeta,
} from "../shared/view-state.ts";
import type { StateWireOp } from "../sync/wire.ts";

export interface StateWritePayload {
  patch?: Record<string, unknown>;
  reset?: string[];
}

export interface StateWriterState {
  readonly status: "waiting_ready" | "idle" | "cooling" | "closed";
  readonly pending: Readonly<Record<string, unknown>> | null;
  readonly pendingReset: readonly string[] | null;
}

export type StateWriterEvent =
  | { type: "ready" }
  | { type: "propose"; patch: Record<string, unknown> }
  | { type: "reset"; keys: readonly string[] }
  | { type: "cooldown_timer" }
  | { type: "flush" }
  | { type: "close" };

export type StateWriterEffect =
  | ({ type: "commit" } & StateWritePayload)
  | { type: "arm_cooldown" }
  | { type: "cancel_cooldown" }
  | { type: "flush_transport" };

export const initialWriterState = (ready: boolean): StateWriterState =>
  Object.freeze({
    status: ready ? "idle" : "waiting_ready",
    pending: null,
    pendingReset: null,
  });

function withoutKeys(
  patch: Readonly<Record<string, unknown>> | null,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (!patch) return null;
  const drop = new Set(keys);
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!drop.has(k)) next[k] = v;
  }
  return Object.keys(next).length ? next : null;
}

function withoutPatched(
  reset: readonly string[] | null,
  patch: Readonly<Record<string, unknown>> | null,
): string[] | null {
  if (!reset || !patch) return reset ? [...reset] : null;
  const next = reset.filter((k) => !Object.hasOwn(patch, k));
  return next.length ? next : null;
}

function unionKeys(a: readonly string[] | null, b: readonly string[] | null): string[] | null {
  if (!a?.length && !b?.length) return null;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

function drainPending(state: StateWriterState): StateWritePayload[] {
  const writes: StateWritePayload[] = [];
  if (state.pending && Object.keys(state.pending).length) {
    writes.push({ patch: { ...state.pending } });
  }
  if (state.pendingReset?.length) {
    writes.push({ reset: [...state.pendingReset] });
  }
  return writes;
}

/** Pure state transition function for `createViewStateWriter`. */
export function stateWriterTransition(
  state: StateWriterState,
  event: StateWriterEvent,
): { state: StateWriterState; effects: StateWriterEffect[] } {
  if (state.status === "closed") return { state, effects: [] };

  switch (event.type) {
    case "ready": {
      if (state.status !== "waiting_ready") return { state, effects: [] };
      const writes = drainPending(state);
      if (!writes.length) {
        return { state: { status: "idle", pending: null, pendingReset: null }, effects: [] };
      }
      return {
        state: { status: "cooling", pending: null, pendingReset: null },
        effects: [
          ...writes.map((w) => ({ type: "commit" as const, ...w })),
          { type: "arm_cooldown" },
        ],
      };
    }

    case "propose": {
      if (!Object.keys(event.patch).length) return { state, effects: [] };
      if (state.status === "idle") {
        return {
          state: { status: "cooling", pending: null, pendingReset: null },
          effects: [{ type: "commit", patch: { ...event.patch } }, { type: "arm_cooldown" }],
        };
      }
      const merged = { ...state.pending, ...event.patch };
      return {
        state: {
          ...state,
          pending: merged,
          pendingReset: withoutPatched(state.pendingReset, event.patch),
        },
        effects: [],
      };
    }

    case "reset": {
      const keys = [...new Set(event.keys)];
      if (!keys.length) return { state, effects: [] };
      if (state.status === "waiting_ready") {
        return {
          state: {
            ...state,
            pending: withoutKeys(state.pending, keys),
            pendingReset: unionKeys(state.pendingReset, keys),
          },
          effects: [],
        };
      }
      // Reset commits immediately at 0 ms so controls and sibling views snap back right away.
      return {
        state: {
          status: "cooling",
          pending: withoutKeys(state.pending, keys),
          pendingReset: withoutPatched(state.pendingReset, null)?.filter((k) => !keys.includes(k))
            ?.length
            ? state.pendingReset!.filter((k) => !keys.includes(k))
            : null,
        },
        effects: [{ type: "commit", reset: keys }, { type: "arm_cooldown" }],
      };
    }

    case "cooldown_timer": {
      if (state.status !== "cooling") return { state, effects: [] };
      const writes = drainPending(state);
      if (!writes.length) {
        return { state: { status: "idle", pending: null, pendingReset: null }, effects: [] };
      }
      return {
        state: { status: "cooling", pending: null, pendingReset: null },
        effects: [
          ...writes.map((w) => ({ type: "commit" as const, ...w })),
          { type: "arm_cooldown" },
        ],
      };
    }

    case "flush": {
      if (state.status === "waiting_ready") {
        return { state, effects: [{ type: "flush_transport" }] };
      }
      const writes = drainPending(state);
      if (!writes.length) return { state, effects: [{ type: "flush_transport" }] };
      return {
        state: { status: "cooling", pending: null, pendingReset: null },
        effects: [
          ...writes.map((w) => ({ type: "commit" as const, ...w })),
          { type: "arm_cooldown" },
          { type: "flush_transport" },
        ],
      };
    }

    case "close": {
      return {
        state: { status: "closed", pending: null, pendingReset: null },
        effects: [{ type: "cancel_cooldown" }],
      };
    }
  }
}

export interface ViewStateWriteHost {
  doc(): ViewStateDocShape | undefined;
  isReady(): boolean;
  whenReady(signal?: AbortSignal): Promise<boolean>;
  commit(
    op: StateWireOp,
    delta: { sets: Readonly<Record<string, string>>; deletes: readonly string[] },
  ): boolean;
  flush(): void;
  readonly mountedViews: ReadonlySet<ViewStateMeta>;
  trackView(view: ViewStateMeta, signal: AbortSignal): void;
  registerWriter?(
    writer: { flush: () => void; hasPending: () => boolean },
    signal: AbortSignal,
  ): void;
}

export interface ViewStateWriter {
  propose(patch: Record<string, unknown>): void;
  reset(keys: readonly string[]): void;
  hasLocalKey(key: string): boolean;
  hasPending(): boolean;
  flush(): void;
  close(): void;
  readonly status: StateWriterState["status"];
}

const byteEncoder = new TextEncoder();
const encodedByteLength = (value: unknown): number => {
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" ? byteEncoder.encode(json).byteLength : 0;
  } catch {
    return 0;
  }
};

/** Partition patch entries into host-legal chunks bounded by both key count
 * (`MAX_PATCH_KEYS`) and UTF-8 bytes (`MAX_PATCH_BYTES`). */
function chunkPatchEntries(entries: readonly [string, unknown][]): Record<string, unknown>[] {
  const chunks: Record<string, unknown>[] = [];
  let current: Record<string, unknown> = {};
  let currentKeys = 0;
  let currentBytes = 0;
  for (const [key, value] of entries) {
    const size = encodedByteLength(value);
    if (
      currentKeys > 0 &&
      (currentKeys >= STATE_LIMITS.MAX_PATCH_KEYS ||
        currentBytes + size > STATE_LIMITS.MAX_PATCH_BYTES)
    ) {
      chunks.push(current);
      current = {};
      currentKeys = 0;
      currentBytes = 0;
    }
    current[key] = value;
    currentKeys++;
    currentBytes += size;
  }
  if (currentKeys > 0) chunks.push(current);
  return chunks;
}

export function createViewStateWriter(options: {
  viewMeta: ViewStateMeta;
  persistence: PersistenceMap;
  host: Pick<
    ViewStateWriteHost,
    "doc" | "isReady" | "whenReady" | "commit" | "flush" | "mountedViews"
  >;
  coalesceMs?: number;
  scheduler?: SchedulerLike;
  onWriteStart?: () => void;
  onWriteEnd?: () => void;
  onRejected?: () => void;
}): ViewStateWriter {
  const {
    viewMeta,
    persistence,
    host,
    coalesceMs = 80,
    scheduler = asyncScheduler,
    onWriteStart,
    onWriteEnd,
    onRejected,
  } = options;
  const writable = new Set(writablePersistedKeys(persistence));
  let state = initialWriterState(host.isReady());
  let timerSub: Subscription | null = null;
  const readyAbort = new AbortController();

  const cancelTimer = () => {
    timerSub?.unsubscribe();
    timerSub = null;
  };

  const commitWrite = (write: StateWritePayload) => {
    const channelRules = (name: string) => channelTypeRules(host.mountedViews, name);
    // Reject patches targeting the same channel via two keys before chunking.
    if (write.patch) {
      const seenChannels = new Set<string>();
      for (const key of Object.keys(write.patch)) {
        const rule = Object.hasOwn(persistence, key) ? persistence[key] : undefined;
        if (rule?.scope === "channel") {
          if (seenChannels.has(rule.name)) {
            onRejected?.();
            return;
          }
          seenChannels.add(rule.name);
        }
      }
    }
    // Split large patches by both key count (<= 16) and UTF-8 bytes (<= 4 KiB);
    // resets allow up to 32 keys in one change.
    const chunks: StateWritePayload[] = write.patch
      ? chunkPatchEntries(Object.entries(write.patch)).map((patch) => ({ patch }))
      : write.reset?.length
        ? [{ reset: write.reset }]
        : [];
    // Validate all chunks up front against a rolling snapshot so a failing
    // later chunk never leaves an earlier chunk partially committed.
    const baseDoc = host.doc();
    let workingValues: Record<string, string> = {};
    if (baseDoc?.values) {
      for (const [k, v] of Object.entries(baseDoc.values)) workingValues[k] = String(v);
    }
    const planned: Array<{
      op: StateWireOp;
      sets: Readonly<Record<string, string>>;
      deletes: readonly string[];
    }> = [];
    for (const chunk of chunks) {
      let prepared;
      try {
        prepared = prepareStateMutation(
          { format: 1, seq: baseDoc?.seq ?? 0, values: workingValues },
          { view_id: viewMeta.view_id, ...chunk },
          viewMeta,
          channelRules,
          { pruneObsolete: false },
        );
      } catch {
        onRejected?.();
        return;
      }
      if (!prepared.changed) continue;
      workingValues = { ...workingValues };
      for (const k of prepared.deletes) delete workingValues[k];
      Object.assign(workingValues, prepared.sets);
      const stateSince: Record<string, number> = {};
      const touchedKeys = chunk.patch ? Object.keys(chunk.patch) : (chunk.reset ?? []);
      for (const k of touchedKeys) {
        if (Object.hasOwn(viewMeta.persistence, k)) {
          stateSince[k] = viewMeta.state_since[k] ?? 1;
        }
      }
      planned.push({
        op: {
          view_id: viewMeta.view_id,
          ...(Object.keys(stateSince).length > 0 ? { state_since: stateSince } : {}),
          ...chunk,
        },
        sets: prepared.sets,
        deletes: prepared.deletes,
      });
    }
    let rejected = false;
    for (const item of planned) {
      onWriteStart?.();
      let accepted: boolean;
      try {
        accepted = host.commit(item.op, { sets: item.sets, deletes: item.deletes });
      } finally {
        onWriteEnd?.();
      }
      if (!accepted) {
        rejected = true;
        break;
      }
    }
    if (rejected) onRejected?.();
  };

  const dispatch = (event: StateWriterEvent) => {
    const next = stateWriterTransition(state, event);
    state = next.state;
    for (const effect of next.effects) {
      if (effect.type === "commit") {
        commitWrite(effect);
      } else if (effect.type === "arm_cooldown") {
        cancelTimer();
        timerSub = timer(coalesceMs, scheduler).subscribe(() =>
          dispatch({ type: "cooldown_timer" }),
        );
      } else if (effect.type === "cancel_cooldown") {
        cancelTimer();
      } else if (effect.type === "flush_transport") {
        host.flush();
      }
    }
  };

  if (state.status === "waiting_ready") {
    void host.whenReady(readyAbort.signal).then((ready) => {
      if (ready && !readyAbort.signal.aborted) dispatch({ type: "ready" });
    });
  }

  return {
    get status() {
      return state.status;
    },
    propose(patch) {
      const filtered: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (writable.has(k)) filtered[k] = v;
      }
      if (Object.keys(filtered).length === 0) return;
      dispatch({ type: "propose", patch: filtered });
    },
    reset(keys) {
      const filtered = keys.filter((k) => writable.has(k));
      if (filtered.length === 0) return;
      dispatch({ type: "reset", keys: filtered });
    },
    hasLocalKey(key) {
      return Boolean(
        (state.pending && Object.hasOwn(state.pending, key)) || state.pendingReset?.includes(key),
      );
    },
    hasPending() {
      return Boolean(
        (state.pending && Object.keys(state.pending).length > 0) ||
        (state.pendingReset && state.pendingReset.length > 0),
      );
    },
    flush() {
      dispatch({ type: "flush" });
    },
    close() {
      readyAbort.abort();
      dispatch({ type: "close" });
    },
  };
}
