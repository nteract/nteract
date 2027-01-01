/**
 * Pure Automerge admission validator for browser writes to `pages.state`.
 *
 * Browsers mutate `pages.state` directly over PlainSync (`STATE_MODULE`).
 * This validator inspects every decoded Automerge change in `fresh` and the
 * post-merge `after` document against the Page's live views and byte quotas:
 * - No `_root` operations (no overwriting `format`, `seq`, or replacing `values`).
 * - Only `"set"` (raw JSON `ImmutableString`) and `"del"` ops targeting the
 *   canonical genesis `values` map object ID.
 * - Flat keys must address a declared `shared` key at its current generation
 *   (`view/<viewId>/root/<key>/<gen>`) or a valid channel (`channel/<name>/1`).
 * - Values must pass `checkStateValue` (depth, finite numbers, reserved keys,
 *   nullability, type) and all linked views' `channelTypeRules`.
 * - Aggregate byte quotas (`MAX_VIEW_BYTES`, `MAX_PAGE_BYTES`) count all live
 *   conflict values; a change that strictly reduces an already-over-quota
 *   document is allowed so resets cannot get stuck.
 */
import * as A from "@automerge/automerge/slim";
import { ROOT_MODEL_ID, validModelKey } from "@nteract/output-frame/schema";
import {
  STATE_LIMITS,
  checkStateValue,
  keyAllowsNull,
  validChannelName,
  type ChannelTypeRule,
  type ViewStateMeta,
} from "../shared/view-state.ts";
import { validViewId } from "../shared/views.ts";

export interface StateAdmissionHost {
  /** Read a view's persistence metadata by `view_id`, or undefined if not on this Page. */
  viewMeta(viewId: string): ViewStateMeta | undefined;
  /** Type rules declared on channel `name` by all views on this Page. */
  channelTypeRules(name: string): readonly ChannelTypeRule[];
}

export type StateRefusalCode = "invalid_state" | "state_stale_view" | "state_too_large";

export interface StateShapeRefusal {
  code: StateRefusalCode;
  message: string;
}

export type ParsedStateKey =
  | { kind: "channel"; name: string }
  | { kind: "view"; viewId: string; modelId: string; key: string; gen: number };

const encoder = new TextEncoder();
const GEN_RE = /^[1-9]\d*$/;
const VIEW_ROOT_SEP = `/${ROOT_MODEL_ID}/`;

const utf8Bytes = (text: string) => encoder.encode(text).byteLength;

const refusal = (code: StateRefusalCode, message: string): StateShapeRefusal => ({
  code,
  message,
});

/** Parse a `pages.state` flat key. Model keys may contain `/`, so the
 * generation suffix is parsed from the last `/`. */
export function parseStateFlatKey(flatKey: string): ParsedStateKey | null {
  if (flatKey.startsWith("channel/")) {
    if (!flatKey.endsWith("/1")) return null;
    const name = flatKey.slice("channel/".length, -2);
    if (!validChannelName(name)) return null;
    return { kind: "channel", name };
  }
  if (flatKey.startsWith("view/")) {
    const rest = flatKey.slice("view/".length);
    const rootIdx = rest.indexOf(VIEW_ROOT_SEP);
    if (rootIdx <= 0) return null;
    const viewId = rest.slice(0, rootIdx);
    if (!validViewId(viewId)) return null;
    const afterRoot = rest.slice(rootIdx + VIEW_ROOT_SEP.length);
    const lastSlash = afterRoot.lastIndexOf("/");
    if (lastSlash <= 0) return null;
    const key = afterRoot.slice(0, lastSlash);
    const genStr = afterRoot.slice(lastSlash + 1);
    if (!validModelKey(key) || !GEN_RE.test(genStr)) return null;
    const gen = Number(genStr);
    if (!Number.isSafeInteger(gen) || gen < 1) return null;
    return { kind: "view", viewId, modelId: ROOT_MODEL_ID, key, gen };
  }
  return null;
}

/** Extract deduplicated rate-limit targets from a batch of raw Automerge changes.
 * Runs cheaply before full validation so invalid spam still consumes tokens. */
export function extractStateTargets(fresh: readonly Uint8Array[]): string[] {
  const targets = new Set<string>();
  for (const bytes of fresh) {
    let change: A.DecodedChange;
    try {
      change = A.decodeChange(bytes);
    } catch {
      return ["page"];
    }
    for (const op of change.ops) {
      if (typeof op.key !== "string") continue;
      const parsed = parseStateFlatKey(op.key);
      if (!parsed) continue;
      targets.add(parsed.kind === "view" ? `view:${parsed.viewId}` : "channels");
    }
  }
  return targets.size ? [...targets] : ["page"];
}

function validateJsonString(
  raw: string,
  parsedKey: ParsedStateKey,
  host: StateAdmissionHost,
): StateShapeRefusal | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return refusal("invalid_state", `State value for "${formatKey(parsedKey)}" is not valid JSON.`);
  }
  // Require canonical JSON serialization so browser writes match MCP `expected`
  // string comparisons (rejects e.g. `"1.0"` or padded whitespace).
  if (JSON.stringify(value) !== raw) {
    return refusal(
      "invalid_state",
      `State value for "${formatKey(parsedKey)}" must be canonical JSON.`,
    );
  }
  const bytes = utf8Bytes(raw);
  if (parsedKey.kind === "channel") {
    if (bytes > STATE_LIMITS.MAX_CHANNEL_BYTES)
      return refusal(
        "state_too_large",
        `Channel "${parsedKey.name}" exceeds ${STATE_LIMITS.MAX_CHANNEL_BYTES} bytes.`,
      );
    try {
      checkStateValue(value, `channel.${parsedKey.name}`);
      for (const rule of host.channelTypeRules(parsedKey.name)) {
        checkStateValue(
          value,
          `channel.${parsedKey.name} (linked by view "${rule.view_id}" key "${rule.key}")`,
          rule.type,
          rule.allowNull,
        );
      }
    } catch (error) {
      return refusal(
        "invalid_state",
        error instanceof Error ? error.message : "Invalid channel state value.",
      );
    }
    return null;
  }

  const viewMeta = host.viewMeta(parsedKey.viewId);
  if (!viewMeta)
    return refusal("state_stale_view", `View "${parsedKey.viewId}" does not exist on this Page.`);
  const rule = Object.hasOwn(viewMeta.persistence, parsedKey.key)
    ? viewMeta.persistence[parsedKey.key]
    : undefined;
  if (!rule || rule.scope !== "shared")
    return refusal(
      "state_stale_view",
      `Key "${parsedKey.key}" is not a shared persisted key on view "${parsedKey.viewId}".`,
    );
  const currentGen = viewMeta.state_since[parsedKey.key] ?? 1;
  if (parsedKey.gen !== currentGen)
    return refusal(
      "state_stale_view",
      `View "${parsedKey.viewId}" key "${parsedKey.key}" generation ${parsedKey.gen} is stale (current ${currentGen}).`,
    );
  try {
    checkStateValue(
      value,
      `patch.${parsedKey.key}`,
      rule.type,
      keyAllowsNull(viewMeta, parsedKey.key, rule),
    );
  } catch (error) {
    return refusal(
      "invalid_state",
      error instanceof Error ? error.message : "Invalid view state value.",
    );
  }
  return null;
}

function validateKeyAuthority(
  parsedKey: ParsedStateKey,
  host: StateAdmissionHost,
): StateShapeRefusal | null {
  if (parsedKey.kind === "channel") return null;
  const viewMeta = host.viewMeta(parsedKey.viewId);
  if (!viewMeta)
    return refusal("state_stale_view", `View "${parsedKey.viewId}" does not exist on this Page.`);
  const rule = Object.hasOwn(viewMeta.persistence, parsedKey.key)
    ? viewMeta.persistence[parsedKey.key]
    : undefined;
  if (!rule || rule.scope !== "shared")
    return refusal(
      "state_stale_view",
      `Key "${parsedKey.key}" is not a shared persisted key on view "${parsedKey.viewId}".`,
    );
  const currentGen = viewMeta.state_since[parsedKey.key] ?? 1;
  if (parsedKey.gen !== currentGen)
    return refusal(
      "state_stale_view",
      `View "${parsedKey.viewId}" key "${parsedKey.key}" generation ${parsedKey.gen} is stale (current ${currentGen}).`,
    );
  return null;
}

function formatKey(parsed: ParsedStateKey): string {
  return parsed.kind === "channel"
    ? `channel/${parsed.name}/1`
    : `view/${parsed.viewId}/${parsed.modelId}/${parsed.key}/${parsed.gen}`;
}

function measureValuesBytes(
  backend: ReturnType<typeof A.getBackend>,
  valuesObjId: A.ObjID,
  viewIds: ReadonlySet<string>,
): { pageBytes: number; viewBytes: Map<string, number> } {
  let pageBytes = 0;
  const viewBytes = new Map<string, number>();
  for (const key of backend.keys(valuesObjId)) {
    let keyBytes = 0;
    for (const [type, val] of backend.getAll(valuesObjId, key)) {
      if (type === "str" && typeof val === "string") keyBytes += utf8Bytes(val);
    }
    pageBytes += keyBytes;
    if (key.startsWith("view/")) {
      const rest = key.slice("view/".length);
      const sep = rest.indexOf(VIEW_ROOT_SEP);
      if (sep > 0) {
        const viewId = rest.slice(0, sep);
        if (viewIds.has(viewId)) viewBytes.set(viewId, (viewBytes.get(viewId) ?? 0) + keyBytes);
      }
    }
  }
  return { pageBytes, viewBytes };
}

/**
 * Validate a browser peer's `fresh` Automerge changes to `pages.state`.
 * Returns `null` when admissible, or `{ code, message }`.
 */
export function stateChangeRefusal(
  live: A.Doc<unknown>,
  after: A.Doc<unknown>,
  fresh: readonly Uint8Array[],
  host: StateAdmissionHost,
): StateShapeRefusal | null {
  const liveBackend = A.getBackend(live);
  const liveValues = liveBackend.getAll("_root", "values");
  if (liveValues.length !== 1 || liveValues[0][0] !== "map")
    return refusal("invalid_state", "pages.state values map is missing.");
  const valuesObjId = liveValues[0][1] as A.ObjID;

  const afterBackend = A.getBackend(after);
  const afterValues = afterBackend.getAll("_root", "values");
  if (afterValues.length !== 1 || afterValues[0][0] !== "map" || afterValues[0][1] !== valuesObjId)
    return refusal("invalid_state", "pages.state root values map cannot be replaced.");

  const touchedKeys = new Map<string, ParsedStateKey>();
  const touchedViewIds = new Set<string>();

  for (const bytes of fresh) {
    let change: A.DecodedChange;
    try {
      change = A.decodeChange(bytes);
    } catch {
      return refusal("invalid_state", "Malformed pages.state change.");
    }
    const changeSetKeys = new Set<string>();
    const changeDeleteKeys = new Set<string>();
    let changePatchBytes = 0;

    for (const op of change.ops) {
      if (op.obj !== valuesObjId)
        return refusal("invalid_state", "Browser writes may only modify pages.state values.");
      if (op.action !== "set" && op.action !== "del")
        return refusal(
          "invalid_state",
          `pages.state values only accepts scalar sets and deletes, not ${op.action}.`,
        );
      if (typeof op.key !== "string")
        return refusal("invalid_state", "pages.state values keys must be strings.");
      const parsedKey = parseStateFlatKey(op.key);
      if (!parsedKey)
        return refusal("invalid_state", `Invalid pages.state key "${op.key.slice(0, 80)}".`);
      touchedKeys.set(op.key, parsedKey);
      if (parsedKey.kind === "view") touchedViewIds.add(parsedKey.viewId);

      if (op.action === "del") {
        const authErr = validateKeyAuthority(parsedKey, host);
        if (authErr) return authErr;
        changeDeleteKeys.add(op.key);
        continue;
      }

      if (typeof op.value !== "string" || op.datatype !== undefined)
        return refusal(
          "invalid_state",
          `State value for "${op.key}" must be an ImmutableString JSON scalar.`,
        );
      const valErr = validateJsonString(op.value, parsedKey, host);
      if (valErr) return valErr;
      changePatchBytes += utf8Bytes(op.value);
      if (changePatchBytes > STATE_LIMITS.MAX_PATCH_BYTES)
        return refusal(
          "state_too_large",
          `State patch exceeds ${STATE_LIMITS.MAX_PATCH_BYTES} bytes.`,
        );
      changeSetKeys.add(op.key);
    }

    const totalKeys = new Set([...changeSetKeys, ...changeDeleteKeys]).size;
    const maxKeys =
      changeSetKeys.size === 0 ? STATE_LIMITS.MAX_PERSISTED_KEYS : STATE_LIMITS.MAX_PATCH_KEYS;
    if (totalKeys > maxKeys)
      return refusal("invalid_state", `A state change can update at most ${maxKeys} keys at once.`);
  }

  // Also verify every live conflict value on every touched key in `after`, so
  // a losing conflict value cannot later surface an invalid shape.
  for (const [flatKey, parsedKey] of touchedKeys) {
    for (const [type, val] of afterBackend.getAll(valuesObjId, flatKey)) {
      if (type !== "str" || typeof val !== "string")
        return refusal("invalid_state", `State value for "${flatKey}" must be a JSON string.`);
      const valErr = validateJsonString(val, parsedKey, host);
      if (valErr) return valErr;
    }
  }

  // Enforce aggregate quotas across all live conflict values, permitting a
  // change that strictly reduces an already-over-quota document (e.g. Reset).
  const afterSizes = measureValuesBytes(afterBackend, valuesObjId, touchedViewIds);
  const liveSizes =
    afterSizes.pageBytes > STATE_LIMITS.MAX_PAGE_BYTES ||
    [...touchedViewIds].some(
      (id) => (afterSizes.viewBytes.get(id) ?? 0) > STATE_LIMITS.MAX_VIEW_BYTES,
    )
      ? measureValuesBytes(liveBackend, valuesObjId, touchedViewIds)
      : null;

  if (
    afterSizes.pageBytes > STATE_LIMITS.MAX_PAGE_BYTES &&
    afterSizes.pageBytes >= (liveSizes?.pageBytes ?? 0)
  ) {
    return refusal(
      "state_too_large",
      `Page shared state exceeds ${STATE_LIMITS.MAX_PAGE_BYTES} bytes.`,
    );
  }
  for (const viewId of touchedViewIds) {
    const afterView = afterSizes.viewBytes.get(viewId) ?? 0;
    if (
      afterView > STATE_LIMITS.MAX_VIEW_BYTES &&
      afterView >= (liveSizes?.viewBytes.get(viewId) ?? 0)
    ) {
      return refusal(
        "state_too_large",
        `View "${viewId}" shared state exceeds ${STATE_LIMITS.MAX_VIEW_BYTES} bytes.`,
      );
    }
  }

  return null;
}
