/**
 * Explicit state machine and RxJS coalescer for browser writes to `pages.state`
 * over PlainSync. Lives in the lazy view chunk so `shared/view-state.ts` and
 * `model/view-state-doc.ts` stay off the home-route critical path.
 *
 * Leading-edge writes commit immediately (0 ms) via `ClientHandle.change()`,
 * updating inline `<Stat />`/`<Text />` prose and sibling views synchronously.
 * A short trailing coalesce window (`coalesceMs`, default 80 ms) groups 60 Hz
 * slider drags into ~12 Automerge changes/sec, keeping `pages.state` well away
 * from the 16 MiB history cap while `OutboundSync` batches frames over WS.
 */
import * as A from "@automerge/automerge/slim";
import { asyncScheduler, timer, type SchedulerLike, type Subscription } from "rxjs";
import { applyPreparedStateMutation, type ViewStateDoc } from "../model/view-state-doc.ts";
import {
  STATE_LIMITS,
  channelTypeRules,
  prepareStateMutation,
  writablePersistedKeys,
  type PersistenceMap,
  type ViewStateDocShape,
  type ViewStateMeta,
} from "../shared/view-state.ts";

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
  change(callback: (doc: ViewStateDoc) => void): Promise<void> | null;
  flush(): void;
  readonly mountedViews: ReadonlySet<ViewStateMeta>;
  trackView(view: ViewStateMeta, signal: AbortSignal): void;
  registerWriter?(
    writer: { flush: () => void; hasPending: () => boolean },
    signal: AbortSignal,
  ): void;
  registerReapply(
    fn: (beforeDoc: A.Doc<unknown>, ackedDoc: A.Doc<unknown>) => A.Doc<unknown> | void,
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
    "doc" | "isReady" | "whenReady" | "change" | "flush" | "mountedViews"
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
    let rejected = false;
    for (const chunk of chunks) {
      let prepared;
      try {
        prepared = prepareStateMutation(
          host.doc(),
          { view_id: viewMeta.view_id, ...chunk },
          viewMeta,
          channelRules,
          { pruneObsolete: false },
        );
      } catch {
        rejected = true;
        continue;
      }
      if (!prepared.changed) continue;
      onWriteStart?.();
      let settled: Promise<void> | null;
      try {
        settled = host.change((draft) => applyPreparedStateMutation(draft, prepared));
      } finally {
        onWriteEnd?.();
      }
      if (!settled) {
        rejected = true;
        continue;
      }
      void Promise.resolve(settled).catch(() => {});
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

/**
 * Reapply still-valid local edits from `beforeDoc` onto `ackedDoc` after a
 * rollback (e.g. a stale-generation refusal on View A must not discard valid
 * offline edits to View B or channels).
 */
export function reapplyValidStateKeys(
  beforeDoc: A.Doc<unknown>,
  ackedDoc: A.Doc<unknown>,
  mountedViews: ReadonlySet<ViewStateMeta>,
): A.Doc<unknown> | void {
  const beforeValues = ((beforeDoc as ViewStateDocShape).values ?? {}) as Record<
    string,
    { toString(): string } | string
  >;
  const ackedValues = ((ackedDoc as ViewStateDocShape).values ?? {}) as Record<
    string,
    { toString(): string } | string
  >;
  const viewsById = new Map<string, ViewStateMeta>();
  for (const v of mountedViews) viewsById.set(v.view_id, v);
  const rulesFor = (name: string) => channelTypeRules(mountedViews, name);

  const validSets: Record<string, string> = {};
  const validDeletes: string[] = [];

  for (const [flatKey, raw] of Object.entries(beforeValues)) {
    const beforeStr = String(raw);
    const ackedRaw = ackedValues[flatKey];
    if (ackedRaw !== undefined && String(ackedRaw) === beforeStr) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(beforeStr);
    } catch {
      continue;
    }
    if (flatKey.startsWith("channel/") && flatKey.endsWith("/1")) {
      const name = flatKey.slice("channel/".length, -2);
      try {
        const prepared = prepareStateMutation(
          ackedDoc as ViewStateDocShape,
          { channel: name, value: parsed },
          undefined,
          rulesFor,
          { pruneObsolete: false },
        );
        if (prepared.sets[flatKey] !== undefined) validSets[flatKey] = prepared.sets[flatKey];
      } catch {}
    } else if (flatKey.startsWith("view/")) {
      const rest = flatKey.slice("view/".length);
      const sep = rest.indexOf("/root/");
      if (sep <= 0) continue;
      const viewId = rest.slice(0, sep);
      const tail = rest.slice(sep + "/root/".length);
      const lastSlash = tail.lastIndexOf("/");
      if (lastSlash <= 0) continue;
      const key = tail.slice(0, lastSlash);
      const gen = Number(tail.slice(lastSlash + 1));
      const viewMeta = viewsById.get(viewId);
      if (!viewMeta || (viewMeta.state_since[key] ?? 1) !== gen) continue;
      try {
        const prepared = prepareStateMutation(
          ackedDoc as ViewStateDocShape,
          { view_id: viewId, patch: { [key]: parsed } },
          viewMeta,
          rulesFor,
          { pruneObsolete: false },
        );
        if (prepared.sets[flatKey] !== undefined) validSets[flatKey] = prepared.sets[flatKey];
      } catch {}
    }
  }

  for (const flatKey of Object.keys(ackedValues)) {
    if (Object.hasOwn(beforeValues, flatKey)) continue;
    if (flatKey.startsWith("channel/") && flatKey.endsWith("/1")) {
      validDeletes.push(flatKey);
    } else if (flatKey.startsWith("view/")) {
      const rest = flatKey.slice("view/".length);
      const sep = rest.indexOf("/root/");
      if (sep <= 0) continue;
      const viewId = rest.slice(0, sep);
      const tail = rest.slice(sep + "/root/".length);
      const lastSlash = tail.lastIndexOf("/");
      if (lastSlash <= 0) continue;
      const key = tail.slice(0, lastSlash);
      const gen = Number(tail.slice(lastSlash + 1));
      const viewMeta = viewsById.get(viewId);
      if (viewMeta && (viewMeta.state_since[key] ?? 1) === gen) validDeletes.push(flatKey);
    }
  }

  if (Object.keys(validSets).length === 0 && validDeletes.length === 0) return;

  // Apply surviving edits cumulatively in host-legal changes (<= 16 keys and
  // <= 4 KiB per change; <= 32 deletes per reset change) while checking
  // cumulative byte quotas so replay never reconstructs an inadmissible change.
  let current = ackedDoc as A.Doc<ViewStateDoc>;
  for (let i = 0; i < validDeletes.length; i += STATE_LIMITS.MAX_PERSISTED_KEYS) {
    const batch = validDeletes.slice(i, i + STATE_LIMITS.MAX_PERSISTED_KEYS);
    current = A.change(current, (draft) => {
      applyPreparedStateMutation(draft, { sets: {}, deletes: batch });
    });
  }

  let runningPageBytes = Object.values(current.values ?? {}).reduce(
    (sum, v) => sum + byteEncoder.encode(String(v)).byteLength,
    0,
  );
  const runningViewBytes = new Map<string, number>();
  for (const [k, v] of Object.entries(current.values ?? {})) {
    if (k.startsWith("view/")) {
      const vid = k.slice(5, k.indexOf("/", 5));
      runningViewBytes.set(
        vid,
        (runningViewBytes.get(vid) ?? 0) + byteEncoder.encode(String(v)).byteLength,
      );
    }
  }

  const admissibleSets: [string, string][] = [];
  for (const [flatKey, encoded] of Object.entries(validSets)) {
    const prevRaw = current.values?.[flatKey];
    const prevBytes = prevRaw === undefined ? 0 : byteEncoder.encode(String(prevRaw)).byteLength;
    const nextBytes = byteEncoder.encode(encoded).byteLength;
    const delta = nextBytes - prevBytes;
    if (runningPageBytes + delta > STATE_LIMITS.MAX_PAGE_BYTES) continue;
    let vid: string | null = null;
    if (flatKey.startsWith("view/")) {
      vid = flatKey.slice(5, flatKey.indexOf("/", 5));
      if ((runningViewBytes.get(vid) ?? 0) + delta > STATE_LIMITS.MAX_VIEW_BYTES) continue;
    }
    runningPageBytes += delta;
    if (vid) runningViewBytes.set(vid, (runningViewBytes.get(vid) ?? 0) + delta);
    admissibleSets.push([flatKey, encoded]);
  }

  let batchSets: Record<string, string> = {};
  let batchKeys = 0;
  let batchBytes = 0;
  const flushBatch = () => {
    if (batchKeys === 0) return;
    const sets = batchSets;
    current = A.change(current, (draft) => {
      applyPreparedStateMutation(draft, { sets, deletes: [] });
    });
    batchSets = {};
    batchKeys = 0;
    batchBytes = 0;
  };
  for (const [flatKey, encoded] of admissibleSets) {
    const size = byteEncoder.encode(encoded).byteLength;
    if (
      batchKeys > 0 &&
      (batchKeys >= STATE_LIMITS.MAX_PATCH_KEYS || batchBytes + size > STATE_LIMITS.MAX_PATCH_BYTES)
    ) {
      flushBatch();
    }
    batchSets[flatKey] = encoded;
    batchKeys++;
    batchBytes += size;
  }
  flushBatch();
  return current as unknown as A.Doc<unknown>;
}
