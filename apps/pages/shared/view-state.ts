/**
 * Pure shared view state types, key codecs, validation, and projection helpers
 * for Page view state (format 1). Zero Automerge dependency so both the host
 * Worker and the browser viewer share one exact contract over plain maps.
 */
import { ROOT_MODEL_ID, validModelKey } from "@nteract/output-frame/schema";
import { validViewId } from "./views.ts";

export const VIEW_STATE_FORMAT = 1;

export const STATE_LIMITS = Object.freeze({
  MAX_PATCH_BYTES: 4 * 1024,
  MAX_PATCH_KEYS: 16,
  MAX_VALUE_DEPTH: 8,
  MAX_CHANNEL_BYTES: 8 * 1024,
  MAX_VIEW_BYTES: 32 * 1024,
  MAX_PAGE_BYTES: 256 * 1024,
  MAX_PERSISTED_KEYS: 32,
});

export const STATE_VALUE_TYPES = Object.freeze([
  "boolean",
  "number",
  "string",
  "array",
  "object",
  "any",
] as const);

export type StateValueType = (typeof STATE_VALUE_TYPES)[number];

export type PersistenceRule =
  | { scope: "shared"; type?: StateValueType }
  | { scope: "channel"; name: string; mode?: "read" | "read-write"; type?: StateValueType };

export type PersistenceMap = Record<string, PersistenceRule>;

export interface ViewStateDocShape {
  format?: number;
  seq?: number;
  values?: Record<string, { toString(): string } | string>;
}

/** Plain host-owned snapshot of a Page's shared view state. */
export interface ViewStateSnapshot {
  readonly format: number;
  readonly seq: number;
  readonly values: Readonly<Record<string, string>>;
}

/** Monotonic state sequence number for `read_page(projection: "annotated")`. */
export function stateSeq(doc: ViewStateDocShape | null | undefined): number {
  return typeof doc?.seq === "number" && Number.isSafeInteger(doc.seq) && doc.seq >= 0
    ? doc.seq
    : 0;
}

/** Apply `sets` and `deletes` onto `values`, returning a fresh plain map. */
export function applyStateDelta(
  values: Readonly<Record<string, string>> | null | undefined,
  sets?: Readonly<Record<string, string>> | null,
  deletes?: readonly string[] | null,
): Record<string, string> {
  const next: Record<string, string> = values ? { ...values } : {};
  if (deletes) {
    for (const key of deletes) delete next[key];
  }
  if (sets) {
    for (const [key, encoded] of Object.entries(sets)) next[key] = encoded;
  }
  return next;
}

export interface StatePatchRequest {
  /** Target view ID for view-scoped writes, or omitted when targeting `channel`. */
  view_id?: string;
  /** Target channel name for direct channel writes (e.g. agent `set_view_state`). */
  channel?: string;
  /** Key -> new JSON value to set (for view writes). */
  patch?: Record<string, unknown>;
  /** Direct channel value when `channel` is set. */
  value?: unknown;
  /** Per-key expected current value fence (or expected current channel value). */
  expected?: Record<string, unknown> | unknown;
  /** Keys to reset back to the view's stored `state` defaults (or `true` for a channel). */
  reset?: string[] | boolean;
  /** Optional model ID inside a view (defaults to `root`). */
  model_id?: string;
  /** Optional per-key `state_since` generation fence sent by mounted browser views. */
  state_since?: Record<string, number>;
  /** The view revision the writer has mounted. The host refuses the write once
   * the view has moved on. */
  view_revision?: string;
}

/** What one view that links a channel accepts from it. */
export interface ChannelTypeRule {
  view_id: string;
  key: string;
  type: StateValueType;
  allowNull: boolean;
}

export interface ViewStateMeta {
  view_id: string;
  view_revision?: string;
  state: Record<string, unknown>;
  persistence: PersistenceMap;
  state_since: Record<string, number>;
}

export interface LiveViewState {
  shared: Record<string, unknown>;
  channels: Record<string, unknown>;
}

export interface PreparedStateMutation {
  sets: Record<string, string>;
  deletes: string[];
  changed: boolean;
}

const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const CHANNEL_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const encoder = new TextEncoder();

export function validChannelName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    CHANNEL_NAME.test(name) &&
    !name.includes("..") &&
    !RESERVED_KEYS.has(name)
  );
}

export function viewStateKey(viewId: string, modelId: string, key: string, gen: number): string {
  return `view/${viewId}/${modelId}/${key}/${gen}`;
}

export function channelStateKey(name: string, gen = 1): string {
  return `channel/${name}/${gen}`;
}

export function valueJsonType(value: unknown): StateValueType | "null" {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "boolean" || t === "number" || t === "string" || t === "object") return t;
  return "any";
}

function fail(code: string, message: string, status = 400, extra?: Record<string, unknown>): never {
  throw Object.assign(Error(message), { code, status, ...extra });
}

/** Validate a JSON state value recursively (finite numbers, depth ≤ 8, no reserved keys). */
export function checkStateValue(
  value: unknown,
  path: string,
  expectedType?: StateValueType,
  allowNull = true,
): string {
  const walk = (v: unknown, depth: number, at: string): void => {
    if (depth > STATE_LIMITS.MAX_VALUE_DEPTH)
      fail(
        "invalid_state",
        `${at} exceeds maximum nesting depth (${STATE_LIMITS.MAX_VALUE_DEPTH}).`,
      );
    if (v === null || typeof v === "boolean" || typeof v === "string") return;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) fail("invalid_state", `${at} must be a finite number.`);
      return;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) walk(v[i], depth + 1, `${at}[${i}]`);
      return;
    }
    if (typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (RESERVED_KEYS.has(k)) fail("invalid_state", `${at} cannot use reserved key "${k}".`);
        walk(child, depth + 1, `${at}.${k}`);
      }
      return;
    }
    fail("invalid_state", `${at} must be a JSON value.`);
  };
  walk(value, 0, path);
  if (expectedType && expectedType !== "any") {
    const actual = valueJsonType(value);
    if (actual === "null") {
      if (!allowNull) fail("invalid_state", `${path} must be ${expectedType}, not null.`);
    } else if (actual !== expectedType) {
      fail("invalid_state", `${path} must be ${expectedType}, received ${actual}.`);
    }
  }
  const encoded = JSON.stringify(value);
  if (typeof encoded !== "string") fail("invalid_state", `${path} must be JSON-serializable.`);
  return encoded;
}

/** Validate `persistence` declared beside `state` on a `set_view` operation. */
export function validatePersistence(
  persistence: unknown,
  state: Record<string, unknown> | undefined,
  at = "",
): PersistenceMap {
  if (persistence === undefined) return {};
  if (!persistence || typeof persistence !== "object" || Array.isArray(persistence))
    fail("invalid_view", `${at}persistence must be an object mapping state keys to rules.`);
  const entries = Object.entries(persistence as Record<string, unknown>);
  if (entries.length > STATE_LIMITS.MAX_PERSISTED_KEYS)
    fail(
      "invalid_view",
      `${at}persistence can declare at most ${STATE_LIMITS.MAX_PERSISTED_KEYS} keys.`,
    );
  const out: PersistenceMap = {};
  for (const [key, raw] of entries) {
    if (!validModelKey(key))
      fail("invalid_view", `${at}persistence.${key} isn't a valid model key.`);
    if (!state || !Object.hasOwn(state, key))
      fail(
        "invalid_view",
        `${at}persistence.${key} must also be declared with a default value in ${at}state.`,
      );
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      fail("invalid_view", `${at}persistence.${key} must be {scope: "shared" | "channel", ...}.`);
    const rule = raw as Record<string, unknown>;
    const allowed =
      rule.scope === "channel" ? ["scope", "name", "mode", "type"] : ["scope", "type"];
    for (const field of Object.keys(rule)) {
      if (!allowed.includes(field))
        fail("invalid_view", `${at}persistence.${key} does not take ${field}.`);
    }
    const type = rule.type as StateValueType | undefined;
    if (type !== undefined && !STATE_VALUE_TYPES.includes(type))
      fail(
        "invalid_view",
        `${at}persistence.${key}.type must be one of ${STATE_VALUE_TYPES.join(", ")}.`,
      );
    checkStateValue(state[key], `${at}state.${key}`, type, true);
    if (rule.scope === "shared") {
      out[key] = type ? { scope: "shared", type } : { scope: "shared" };
    } else if (rule.scope === "channel") {
      if (!validChannelName(rule.name))
        fail(
          "invalid_view",
          `${at}persistence.${key}.name must be a valid channel name (ASCII letters, digits, '.', '_', '-').`,
        );
      const mode = rule.mode === undefined ? "read-write" : rule.mode;
      if (mode !== "read" && mode !== "read-write")
        fail("invalid_view", `${at}persistence.${key}.mode must be "read" or "read-write".`);
      out[key] = { scope: "channel", name: rule.name, mode, ...(type ? { type } : {}) };
    } else {
      fail("invalid_view", `${at}persistence.${key}.scope must be "shared" or "channel".`);
    }
  }
  return out;
}

/**
 * Compute per-key generation numbers (`state_since`) when a view is created or
 * updated via `set_view`. A key's generation advances when it is newly
 * persisted, changes its scope/channel/type, or `resetState` is true.
 */
export function computeStateSince(
  previousSpec: Record<string, unknown> | undefined,
  nextSpec: Record<string, unknown>,
  nextRevision: number,
  previousSince: Record<string, number> | undefined,
  resetState = false,
): { state_since: Record<string, number>; removedKeys: string[] } {
  const prevPersist = (previousSpec?.persistence ?? {}) as PersistenceMap;
  const prevState = (previousSpec?.state ?? {}) as Record<string, unknown>;
  const nextPersist = (nextSpec.persistence ?? {}) as PersistenceMap;
  const nextState = (nextSpec.state ?? {}) as Record<string, unknown>;
  const state_since: Record<string, number> = {};

  for (const [key, rule] of Object.entries(nextPersist)) {
    const prevRule = prevPersist[key];
    const sameRule =
      prevRule &&
      prevRule.scope === rule.scope &&
      (rule.scope !== "channel" || (prevRule.scope === "channel" && prevRule.name === rule.name)) &&
      prevRule.type === rule.type;
    const prevDefaultType = Object.hasOwn(prevState, key) ? valueJsonType(prevState[key]) : null;
    const nextDefaultType = Object.hasOwn(nextState, key) ? valueJsonType(nextState[key]) : null;
    const sameDefaultType =
      prevDefaultType === nextDefaultType ||
      prevDefaultType === "null" ||
      nextDefaultType === "null";
    if (!resetState && sameRule && sameDefaultType && previousSince?.[key] !== undefined) {
      state_since[key] = previousSince[key];
    } else {
      state_since[key] = nextRevision;
    }
  }

  const removedKeys = Object.keys(prevPersist).filter((key) => !Object.hasOwn(nextPersist, key));
  return { state_since, removedKeys };
}

export function viewStateMetaFromRecord(view: {
  view_id: string;
  revision?: string;
  spec: unknown;
  state_since?: Readonly<Record<string, number>>;
}): ViewStateMeta {
  const spec =
    view.spec && typeof view.spec === "object" && !Array.isArray(view.spec)
      ? (view.spec as Record<string, unknown>)
      : {};
  const state =
    spec.state && typeof spec.state === "object" && !Array.isArray(spec.state)
      ? (spec.state as Record<string, unknown>)
      : {};
  const persistence =
    spec.persistence && typeof spec.persistence === "object" && !Array.isArray(spec.persistence)
      ? (spec.persistence as PersistenceMap)
      : {};
  return {
    view_id: view.view_id,
    ...(typeof view.revision === "string" && view.revision ? { view_revision: view.revision } : {}),
    state,
    persistence,
    state_since: view.state_since ? { ...view.state_since } : {},
  };
}

/** Keys from a view's `persistence` map that this view is allowed to write. */
export function writablePersistedKeys(persistence: PersistenceMap): string[] {
  return Object.entries(persistence)
    .filter(([, rule]) => rule.scope === "shared" || rule.mode !== "read")
    .map(([key]) => key);
}

/** Whether a persisted key takes null: its default is null, or it declares no type. */
export function keyAllowsNull(
  viewMeta: ViewStateMeta,
  key: string,
  rule: PersistenceRule,
): boolean {
  return viewMeta.state[key] === null || rule.type === undefined || rule.type === "any";
}

/** The types `views` declare for channel `name`. A link without a type accepts
 * any value and adds no rule. */
export function channelTypeRules(views: Iterable<ViewStateMeta>, name: string): ChannelTypeRule[] {
  const rules: ChannelTypeRule[] = [];
  for (const view of views) {
    for (const [key, rule] of Object.entries(view.persistence)) {
      if (rule.scope !== "channel" || rule.name !== name || rule.type === undefined) continue;
      rules.push({
        view_id: view.view_id,
        key,
        type: rule.type,
        allowNull: keyAllowsNull(view, key, rule),
      });
    }
  }
  return rules;
}

/** Read only the channel itself. Defaults belong to individual views. */
export function channelValue(doc: ViewStateDocShape | undefined, name: string): unknown {
  return decodeStoredValue(doc?.values?.[channelStateKey(name)]);
}

function decodeStoredValue(raw: { toString(): string } | string | undefined): unknown {
  if (raw === undefined) return undefined;
  const text = typeof raw === "string" ? raw : String(raw);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function storedByteSize(raw: { toString(): string } | string | undefined): number {
  if (raw === undefined) return 0;
  return encoder.encode(typeof raw === "string" ? raw : String(raw)).byteLength;
}

function matchesDeclaredType(
  value: unknown,
  expectedType: StateValueType | undefined,
  allowNull: boolean,
): boolean {
  if (!expectedType || expectedType === "any") return true;
  const actual = valueJsonType(value);
  if (actual === "null") return allowNull;
  return actual === expectedType;
}

/**
 * Read a view's current live state (`shared` overrides + subscribed `channels`)
 * from shared view state, filtering by `viewMeta.state_since` generations and
 * declared types so stale or mismatched values are never surfaced.
 */
export function readViewLiveState(
  stateDoc: ViewStateDocShape | null | undefined,
  viewMeta: ViewStateMeta,
): LiveViewState {
  const shared: Record<string, unknown> = {};
  const channels: Record<string, unknown> = {};
  const values = stateDoc?.values;
  if (!values) return { shared, channels };
  for (const [key, rule] of Object.entries(viewMeta.persistence)) {
    const allowNull = keyAllowsNull(viewMeta, key, rule);
    if (rule.scope === "shared") {
      const gen = viewMeta.state_since[key] ?? 1;
      const stored = values[viewStateKey(viewMeta.view_id, ROOT_MODEL_ID, key, gen)];
      if (stored !== undefined) {
        const decoded = decodeStoredValue(stored);
        if (decoded !== undefined && matchesDeclaredType(decoded, rule.type, allowNull))
          shared[key] = decoded;
      }
    } else if (rule.scope === "channel") {
      const stored = values[channelStateKey(rule.name, 1)];
      if (stored !== undefined) {
        const decoded = decodeStoredValue(stored);
        if (decoded !== undefined && matchesDeclaredType(decoded, rule.type, allowNull))
          channels[rule.name] = decoded;
      }
    }
  }
  return { shared, channels };
}

/**
 * Merge a view's stored `state` defaults with its live `shared` and `channels`
 * values. Returns:
 * - `values`: full initial model state (defaults + live overrides) for mount
 * - `persisted`: ONLY declared persisted keys (for `setState()` so remote
 *   updates never overwrite local-only keys or data bindings)
 * - `dirtyKeys`: writable persisted keys whose live value differs from default
 */
export function effectiveViewModelState(
  stateDoc: ViewStateDocShape | null | undefined,
  viewMeta: ViewStateMeta,
): {
  values: Record<string, unknown>;
  persisted: Record<string, unknown>;
  dirtyKeys: string[];
} {
  const live = readViewLiveState(stateDoc, viewMeta);
  const values: Record<string, unknown> = { ...viewMeta.state };
  const persisted: Record<string, unknown> = {};
  const dirtyKeys: string[] = [];
  for (const [key, rule] of Object.entries(viewMeta.persistence)) {
    const override =
      rule.scope === "channel"
        ? Object.hasOwn(live.channels, rule.name)
          ? live.channels[rule.name]
          : undefined
        : Object.hasOwn(live.shared, key)
          ? live.shared[key]
          : undefined;
    const effective = override !== undefined ? override : viewMeta.state[key];
    values[key] = effective;
    persisted[key] = effective;
    const writable = rule.scope === "shared" || rule.mode !== "read";
    if (
      writable &&
      override !== undefined &&
      JSON.stringify(override) !== JSON.stringify(viewMeta.state[key])
    ) {
      dirtyKeys.push(key);
    }
  }
  return { values, persisted, dirtyKeys };
}

/**
 * Validate and compute the flat key writes/deletes for a state patch (used by
 * both browser state frames and MCP `set_view_state`), enforcing patch size,
 * key count, nesting depth, declared persistence/mode, per-key `expected` and
 * `state_since` fences, and live channel/view/Page byte quotas BEFORE mutating
 * DO storage. `channelRules` are the types the Page's views declare for
 * `request.channel` (channelTypeRules); a direct channel value must satisfy
 * every one.
 */
export function prepareStateMutation(
  stateDoc: ViewStateDocShape | null | undefined,
  request: StatePatchRequest,
  viewMeta?: ViewStateMeta,
  channelRules?: readonly ChannelTypeRule[] | ((channelName: string) => readonly ChannelTypeRule[]),
  options?: { pruneObsolete?: boolean },
): PreparedStateMutation {
  const values = stateDoc?.values ?? {};
  const sets: Record<string, string> = {};
  const deletes: string[] = [];
  const rulesForChannel = (name: string): readonly ChannelTypeRule[] =>
    typeof channelRules === "function" ? channelRules(name) : (channelRules ?? []);
  if (request.channel !== undefined) {
    if (request.view_id !== undefined)
      fail("invalid_state", "Send either view_id or channel, not both.");
    if (!validChannelName(request.channel))
      fail("invalid_state", `Invalid channel name "${String(request.channel).slice(0, 64)}".`);
    const flatKey = channelStateKey(request.channel, 1);
    const currentRaw = values[flatKey];
    const currentJson = currentRaw === undefined ? undefined : String(currentRaw);
    const hasExpected = Object.hasOwn(request, "expected") && request.expected !== undefined;
    if (hasExpected) {
      const exp =
        request.expected &&
        typeof request.expected === "object" &&
        !Array.isArray(request.expected) &&
        Object.hasOwn(request.expected, "value")
          ? (request.expected as Record<string, unknown>).value
          : request.expected;
      const expectedJson = checkStateValue(exp, "expected");
      if (currentJson !== expectedJson) {
        fail("state_conflict", `Channel "${request.channel}" changed before this write.`, 409, {
          current: decodeStoredValue(currentRaw),
        });
      }
    }
    const wantsReset =
      request.reset === true ||
      (Array.isArray(request.reset) &&
        (request.reset.includes("value") || request.reset.includes("*")));
    const hasDirectValue = Object.hasOwn(request, "value");
    const hasPatchValue =
      request.patch !== undefined &&
      typeof request.patch === "object" &&
      request.patch !== null &&
      !Array.isArray(request.patch) &&
      Object.hasOwn(request.patch, "value");
    if (wantsReset && (hasDirectValue || hasPatchValue))
      fail("invalid_state", 'Key "value" cannot appear in both patch and reset.');
    if (wantsReset) {
      if (currentRaw !== undefined) deletes.push(flatKey);
    } else {
      if (!hasDirectValue && !hasPatchValue)
        fail(
          "invalid_state",
          'A channel update needs patch: { value: ... } (or reset: ["value"]).',
        );
      const nextVal = hasDirectValue
        ? request.value
        : (request.patch as Record<string, unknown>).value;
      const encoded = checkStateValue(nextVal, `channel.${request.channel}`);
      for (const { view_id, key, type, allowNull } of rulesForChannel(request.channel))
        checkStateValue(
          nextVal,
          `channel.${request.channel} (linked by view "${view_id}" key "${key}")`,
          type,
          allowNull,
        );
      const bytes = encoder.encode(encoded).byteLength;
      if (bytes > STATE_LIMITS.MAX_PATCH_BYTES)
        fail(
          "state_too_large",
          `Channel patch exceeds ${STATE_LIMITS.MAX_PATCH_BYTES} bytes.`,
          413,
        );
      if (bytes > STATE_LIMITS.MAX_CHANNEL_BYTES)
        fail(
          "state_too_large",
          `Channel "${request.channel}" exceeds ${STATE_LIMITS.MAX_CHANNEL_BYTES} bytes.`,
          413,
        );
      if (currentJson !== encoded) sets[flatKey] = encoded;
    }
  } else {
    if (!request.view_id || !validViewId(request.view_id))
      fail("invalid_state", "set_view_state needs a valid view_id or channel.");
    if (!viewMeta || viewMeta.view_id !== request.view_id)
      fail("unknown_view", `View "${request.view_id}" does not exist on this Page.`, 404);
    if (
      request.view_revision !== undefined &&
      viewMeta.view_revision !== undefined &&
      request.view_revision !== viewMeta.view_revision
    )
      fail(
        "state_stale_view",
        `View "${request.view_id}" changed since revision "${request.view_revision}".`,
        409,
      );
    if (request.state_since !== undefined) {
      if (
        !request.state_since ||
        typeof request.state_since !== "object" ||
        Array.isArray(request.state_since)
      )
        fail("invalid_state", "state_since must be an object mapping keys to generations.");
      for (const [key, expectedGen] of Object.entries(request.state_since)) {
        if (
          typeof expectedGen !== "number" ||
          !Number.isSafeInteger(expectedGen) ||
          expectedGen < 1
        )
          fail("invalid_state", `state_since for "${key}" must be a positive integer.`);
        const currentGen = viewMeta.state_since[key] ?? 1;
        if (expectedGen !== currentGen)
          fail(
            "state_stale_view",
            `State key "${key}" on view "${request.view_id}" advanced from generation ${expectedGen} to ${currentGen}.`,
            409,
          );
      }
    }
    const modelId = request.model_id ?? ROOT_MODEL_ID;
    if (modelId !== ROOT_MODEL_ID)
      fail("invalid_state", "Shared state is currently supported on the root model only.");
    const patch = request.patch ?? {};
    if (typeof patch !== "object" || patch === null || Array.isArray(patch))
      fail("invalid_state", "patch must be a JSON object.");
    const resetKeys = Array.isArray(request.reset) ? request.reset : [];
    const patchEntries = Object.entries(patch);
    if (patchEntries.length + resetKeys.length === 0)
      fail("invalid_state", "Provide at least one key in patch or reset.");
    const maxKeys =
      patchEntries.length === 0 ? STATE_LIMITS.MAX_PERSISTED_KEYS : STATE_LIMITS.MAX_PATCH_KEYS;
    if (patchEntries.length + resetKeys.length > maxKeys)
      fail("invalid_state", `A state patch can update at most ${maxKeys} keys at once.`);
    for (const key of resetKeys) {
      if (typeof key !== "string") fail("invalid_state", "reset entries must be key names.");
      if (Object.hasOwn(patch, key))
        fail("invalid_state", `Key "${key}" cannot appear in both patch and reset.`);
    }
    const expectedMap =
      request.expected && typeof request.expected === "object" && !Array.isArray(request.expected)
        ? (request.expected as Record<string, unknown>)
        : undefined;
    const checkExpected = (
      key: string,
      currentRaw: { toString(): string } | string | undefined,
    ): void => {
      if (!expectedMap || !Object.hasOwn(expectedMap, key)) return;
      const currentJson =
        currentRaw !== undefined ? String(currentRaw) : JSON.stringify(viewMeta.state[key]);
      if (currentJson !== checkStateValue(expectedMap[key], `expected.${key}`))
        fail("state_conflict", `Key "${key}" changed before this write.`, 409, {
          key,
          current: currentRaw !== undefined ? decodeStoredValue(currentRaw) : viewMeta.state[key],
        });
    };

    // Host writes prune unreachable old-generation keys for this view so resets /
    // type changes / removed keys never permanently consume the 32 KiB / 256 KiB
    // caps. Browser writes pass `pruneObsolete: false` so a stale tab cannot
    // delete a newer generation committed by another editor.
    if (options?.pruneObsolete !== false) {
      const liveViewKeys = new Set<string>();
      for (const [key, rule] of Object.entries(viewMeta.persistence)) {
        if (rule.scope === "shared")
          liveViewKeys.add(
            viewStateKey(viewMeta.view_id, modelId, key, viewMeta.state_since[key] ?? 1),
          );
      }
      const viewPrefix = `view/${viewMeta.view_id}/`;
      for (const existingKey of Object.keys(values)) {
        if (existingKey.startsWith(viewPrefix) && !liveViewKeys.has(existingKey)) {
          deletes.push(existingKey);
        }
      }
    }

    let patchBytes = 0;
    const writableRule = (key: string) => {
      const rule = Object.hasOwn(viewMeta.persistence, key) ? viewMeta.persistence[key] : undefined;
      if (!rule) {
        // Persistence is bounded at admission. Only expose key names, never
        // the current values or a read-only channel as a suggested target.
        const keys = Object.keys(viewMeta.persistence).filter((name) => {
          const candidate = viewMeta.persistence[name];
          return candidate.scope === "shared" || candidate.mode !== "read";
        });
        const hint = keys.length
          ? `With view_id, use these keys in patch or reset: ${JSON.stringify(keys)}.`
          : "This view has no writable persistence keys.";
        fail(
          "invalid_state",
          `Key "${key}" is not declared in persistence for view "${request.view_id}". ${hint}`,
        );
      }
      if (rule.scope === "channel" && rule.mode === "read")
        fail(
          "state_read_only",
          `Key "${key}" on view "${request.view_id}" is a read-only channel link.`,
          403,
        );
      return rule;
    };
    const patchedFlatKeys = new Set<string>();
    for (const [key, value] of patchEntries) {
      const rule = writableRule(key);
      const flatKey =
        rule.scope === "channel"
          ? channelStateKey(rule.name, 1)
          : viewStateKey(viewMeta.view_id, modelId, key, viewMeta.state_since[key] ?? 1);
      if (patchedFlatKeys.has(flatKey))
        fail("invalid_state", `Multiple patch keys target the same state slot ("${key}").`);
      patchedFlatKeys.add(flatKey);
      const currentRaw = values[flatKey];
      checkExpected(key, currentRaw);
      const encoded = checkStateValue(
        value,
        `patch.${key}`,
        rule.type,
        keyAllowsNull(viewMeta, key, rule),
      );
      if (rule.scope === "channel") {
        for (const linked of rulesForChannel(rule.name)) {
          checkStateValue(value, `patch.${key}`, linked.type, linked.allowNull);
        }
      }
      const bytes = encoder.encode(encoded).byteLength;
      patchBytes += bytes;
      if (patchBytes > STATE_LIMITS.MAX_PATCH_BYTES)
        fail("state_too_large", `State patch exceeds ${STATE_LIMITS.MAX_PATCH_BYTES} bytes.`, 413);
      if (rule.scope === "channel" && bytes > STATE_LIMITS.MAX_CHANNEL_BYTES)
        fail(
          "state_too_large",
          `Channel "${rule.name}" exceeds ${STATE_LIMITS.MAX_CHANNEL_BYTES} bytes.`,
          413,
        );
      if (String(currentRaw ?? "") !== encoded) sets[flatKey] = encoded;
    }

    for (const key of resetKeys) {
      const rule = writableRule(key);
      const flatKey =
        rule.scope === "channel"
          ? channelStateKey(rule.name, 1)
          : viewStateKey(viewMeta.view_id, modelId, key, viewMeta.state_since[key] ?? 1);
      if (patchedFlatKeys.has(flatKey))
        fail("invalid_state", `Key "${key}" targets a channel already present in patch.`);
      checkExpected(key, values[flatKey]);
      if (
        values[flatKey] !== undefined &&
        !Object.hasOwn(sets, flatKey) &&
        !deletes.includes(flatKey)
      )
        deletes.push(flatKey);
    }
  }

  // Enforce per-view (32 KiB) and per-Page (256 KiB) live byte caps,
  // allowing a mutation that strictly reduces an already-over-quota document
  // so resets can always recover.
  const simulated = new Map<string, number>();
  let livePageBytes = 0;
  const liveViewBytes = new Map<string, number>();
  for (const [k, v] of Object.entries(values)) {
    const size = storedByteSize(v);
    simulated.set(k, size);
    livePageBytes += size;
    if (k.startsWith("view/")) {
      const vid = k.slice(5, k.indexOf("/", 5));
      liveViewBytes.set(vid, (liveViewBytes.get(vid) ?? 0) + size);
    }
  }
  for (const k of deletes) simulated.delete(k);
  for (const [k, v] of Object.entries(sets)) simulated.set(k, encoder.encode(v).byteLength);

  let pageBytes = 0;
  const viewBytes = new Map<string, number>();
  for (const [k, size] of simulated) {
    pageBytes += size;
    if (k.startsWith("view/")) {
      const vid = k.slice(5, k.indexOf("/", 5));
      viewBytes.set(vid, (viewBytes.get(vid) ?? 0) + size);
    }
  }
  if (pageBytes > STATE_LIMITS.MAX_PAGE_BYTES && pageBytes >= livePageBytes)
    fail("state_too_large", `Page state exceeds ${STATE_LIMITS.MAX_PAGE_BYTES} bytes.`, 413);
  for (const [vid, size] of viewBytes) {
    if (size > STATE_LIMITS.MAX_VIEW_BYTES && size >= (liveViewBytes.get(vid) ?? 0))
      fail(
        "state_too_large",
        `View "${vid}" state exceeds ${STATE_LIMITS.MAX_VIEW_BYTES} bytes.`,
        413,
      );
  }

  return { sets, deletes, changed: Object.keys(sets).length > 0 || deletes.length > 0 };
}
