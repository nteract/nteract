// @ts-check
import {
  resolveProgressTargets,
  resolvePeerSelection,
  validatePeerSelection,
} from "../model/presence.mjs";
import { AGENT_PRESENCE, STATES } from "../model/agent-presence.mjs";
import { monotonicNow } from "./monotonic.mjs";

/**
 * @typedef {import("../model/presence.mjs").CommentEndpoint} CommentEndpoint
 * @typedef {import("../model/presence.mjs").ProgressAnchor} ProgressAnchor
 * @typedef {import("../model/presence.mjs").PeerSelectionPayload} PeerSelectionPayload
 * @typedef {import("../model/presence.mjs").ResolvedPeerSelection} ResolvedPeerSelection
 * @typedef {import("../model/presence.mjs").PresencePageDoc} PresencePageDoc
 * @typedef {import("../model/agent-presence.mjs").AgentPresenceState} AgentPresenceState
 * @typedef {"text" | "hit" | "passage"} AgentTextTargetKind
 * @typedef {(
 *   | { kind: "block"; block_id: string }
 *   | ({ kind: AgentTextTargetKind } & PeerSelectionPayload)
 * )} ActivityAgentTarget
 * @typedef {{
 *   progress_id: string;
 *   principal: string;
 *   displayName: string;
 *   driver: string;
 *   agent: string | null;
 *   session: string | null;
 *   message: string;
 *   targets: ProgressAnchor[];
 *   until: number;
 *   updated: number;
 * }} ActivityProgressItem
 * @typedef {{
 *   agent_id: string;
 *   principal: string;
 *   displayName: string;
 *   driver: string;
 *   agent: string | null;
 *   session: string | null;
 *   state: AgentPresenceState;
 *   seq: number;
 *   targets: ActivityAgentTarget[];
 *   until: number;
 *   fadesAt: number | null;
 * }} ActivityAgentItem
 * @typedef {{
 *   epoch: string;
 *   revision: number;
 *   progress: Map<string, ActivityProgressItem>;
 *   agents: Map<string, ActivityAgentItem>;
 * }} ActivitySnapshot
 * @typedef {{
 *   key: string;
 *   principal: string;
 *   displayName: string;
 *   driver: string;
 *   agent: string | null;
 *   session: string | null;
 *   presence: ActivityAgentItem | null;
 *   progress: ActivityProgressItem[];
 * }} AgentParticipant
 * @typedef {{
 *   at: number;
 *   value: unknown;
 *   [key: string]: unknown;
 * }} PeerActivityRecord
 * @typedef {{
 *   now?: () => number;
 *   doc: PresencePageDoc;
 *   agentProgress?: Map<string, ActivityProgressItem>;
 *   agentPresence?: Map<string, ActivityAgentItem>;
 *   peers?: Iterable<[string, PeerActivityRecord]>;
 * }} ActivitySessionLike
 */

// Activity lifetimes are elapsed time on the session's monotonic clock
// (PageSession.now, monotonic.mjs): `until` and a peer's `at` are readings of
// it, so `now` must be too.
/** @param {{ now?: () => number }} session */
const sessionNow = (session) => session.now?.() ?? monotonicNow();

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {value is string}
 */
const bounded = (value, max) =>
  typeof value === "string" && value.length > 0 && value.length <= max;
// The host's MCP session tag: 16 hex digits, or null when the agent has none.
/**
 * @param {unknown} value
 * @returns {string | null}
 */
const sessionTagOf = (value) =>
  typeof value === "string" && /^[0-9a-f]{16}$/.test(value) ? value : null;
/**
 * @param {unknown} value
 * @param {string} blockId
 * @returns {value is CommentEndpoint}
 */
const endpoint = (value, blockId) => {
  if (!value || typeof value !== "object") return false;
  const record = /** @type {Record<string, unknown>} */ (value);
  return (
    record.blockId === blockId &&
    bounded(record.textObjectId, 256) &&
    bounded(record.relativePositionBase64, 1024)
  );
};

// Keep only the presentation fields from the authenticated host. In particular,
// a lease token or arbitrary caller-supplied identity never reaches UI state.
/**
 * @param {unknown} message
 * @param {number} [now]
 * @returns {ActivitySnapshot | null}
 */
export function activitySnapshot(message, now = monotonicNow()) {
  if (!message || typeof message !== "object") return null;
  const msg = /** @type {Record<string, unknown>} */ (message);
  if (
    msg.kind !== "page-activity" ||
    !bounded(msg.epoch, 128) ||
    typeof msg.revision !== "number" ||
    !Number.isSafeInteger(msg.revision) ||
    msg.revision < 0 ||
    !Array.isArray(msg.progress) ||
    msg.progress.length > 16
  )
    return null;
  const observedAt = typeof msg.observed_at === "string" ? Date.parse(msg.observed_at) : NaN;
  if (!Number.isFinite(observedAt)) return null;
  /** @type {Map<string, ActivityProgressItem>} */
  const progress = new Map();
  for (const rawItem of msg.progress) {
    if (!rawItem || typeof rawItem !== "object") return null;
    const item = /** @type {Record<string, unknown>} */ (rawItem);
    if (
      !bounded(item.progress_id, 128) ||
      progress.has(item.progress_id) ||
      !bounded(item.principal, 512) ||
      !bounded(item.displayName, 256) ||
      !bounded(item.driver, 128) ||
      !bounded(item.message, 500) ||
      !Array.isArray(item.targets) ||
      item.targets.length > 3
    )
      return null;
    const expiresAt = typeof item.expires_at === "string" ? Date.parse(item.expires_at) : NaN;
    const remaining = expiresAt - observedAt;
    if (!Number.isFinite(remaining) || remaining > 60000) return null;
    // When the host accepted this update, as a duration before the snapshot,
    // so ordering uses the host's clock carried onto this session's clock.
    const updatedAt = typeof item.updated_at === "string" ? Date.parse(item.updated_at) : NaN;
    const age = observedAt - updatedAt;
    /** @type {ProgressAnchor[]} */
    const targets = [];
    for (const rawAnchor of item.targets) {
      if (!rawAnchor || typeof rawAnchor !== "object") return null;
      const anchor = /** @type {Record<string, unknown>} */ (rawAnchor);
      const rawTarget =
        anchor.target && typeof anchor.target === "object"
          ? /** @type {Record<string, unknown>} */ (anchor.target)
          : null;
      if (
        !bounded(anchor.block_id, 128) ||
        !bounded(anchor.quote, 1024) ||
        rawTarget?.kind !== "selection" ||
        !endpoint(rawTarget.anchor, anchor.block_id) ||
        !endpoint(rawTarget.head, anchor.block_id)
      )
        return null;
      /** @param {CommentEndpoint} ep @returns {CommentEndpoint} */
      const copy = ({ blockId, textObjectId, relativePositionBase64 }) => ({
        blockId,
        textObjectId,
        relativePositionBase64,
      });
      targets.push({
        block_id: anchor.block_id,
        quote: anchor.quote,
        target: {
          kind: "selection",
          anchor: copy(rawTarget.anchor),
          head: copy(rawTarget.head),
        },
      });
    }
    if (remaining > 0)
      progress.set(item.progress_id, {
        progress_id: item.progress_id,
        principal: item.principal,
        displayName: item.displayName,
        driver: item.driver,
        agent: bounded(item.agent, 128) ? item.agent : null,
        session: sessionTagOf(item.session),
        message: item.message,
        targets,
        until: now + remaining,
        updated: now - (Number.isFinite(age) && age >= 0 ? age : 0),
      });
  }
  return {
    epoch: msg.epoch,
    revision: msg.revision,
    progress,
    agents: agentSnapshot(msg.agents, observedAt, now),
  };
}

/** @type {readonly AgentTextTargetKind[]} */
const TEXT_KINDS = ["text", "hit", "passage"];
/**
 * @param {unknown} kind
 * @returns {kind is AgentTextTargetKind}
 */
const isTextKind = (kind) =>
  typeof kind === "string" && TEXT_KINDS.includes(/** @type {AgentTextTargetKind} */ (kind));
/**
 * @param {unknown} state
 * @returns {state is AgentPresenceState}
 */
const isAgentState = (state) =>
  typeof state === "string" && STATES.includes(/** @type {AgentPresenceState} */ (state));

// Agent entries are validated one at a time: a bad entry drops only itself, so
// a newer host's agent fields never hide progress or other agents.
/**
 * @param {unknown} agents
 * @param {number} observedAt
 * @param {number} now
 * @returns {Map<string, ActivityAgentItem>}
 */
function agentSnapshot(agents, observedAt, now) {
  /** @type {Map<string, ActivityAgentItem>} */
  const result = new Map();
  if (!Array.isArray(agents)) return result;
  for (const rawItem of agents.slice(0, AGENT_PRESENCE.agents)) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = /** @type {Record<string, unknown>} */ (rawItem);
    if (
      !bounded(item.agent_id, 128) ||
      result.has(item.agent_id) ||
      !bounded(item.principal, 512) ||
      !bounded(item.displayName, 256) ||
      !bounded(item.driver, 128) ||
      !isAgentState(item.state) ||
      typeof item.seq !== "number" ||
      !Number.isSafeInteger(item.seq) ||
      item.seq < 1 ||
      !Array.isArray(item.targets) ||
      item.targets.length > AGENT_PRESENCE.maxTargets
    )
      continue;
    const expiresAt = typeof item.expires_at === "string" ? Date.parse(item.expires_at) : NaN;
    const remaining = expiresAt - observedAt;
    if (!Number.isFinite(remaining) || remaining > AGENT_PRESENCE.idleMs || remaining <= 0)
      continue;
    // When the caret fades, on this clock. The host announces no transitions
    // on its own; an entry carries its fade and expiry and the viewer applies
    // them. A host without idle_at fades nothing; its entries still expire.
    const fading =
      item.idle_at === undefined || item.idle_at === null
        ? null
        : typeof item.idle_at === "string"
          ? Date.parse(item.idle_at) - observedAt
          : NaN;
    /** @type {ActivityAgentTarget[]} */
    const targets = [];
    for (const rawTarget of item.targets) {
      if (!rawTarget || typeof rawTarget !== "object") continue;
      const target = /** @type {Record<string, unknown>} */ (rawTarget);
      if (target.kind === "block" && bounded(target.block_id, 128))
        targets.push({ kind: "block", block_id: target.block_id });
      else if (isTextKind(target.kind)) {
        const value = validatePeerSelection(target);
        if (value) targets.push({ kind: target.kind, ...value });
      }
    }
    result.set(item.agent_id, {
      agent_id: item.agent_id,
      principal: item.principal,
      displayName: item.displayName,
      driver: item.driver,
      agent:
        item.agent === null || item.agent === undefined
          ? null
          : bounded(item.agent, 128)
            ? item.agent
            : null,
      session: sessionTagOf(item.session),
      state: item.state,
      seq: item.seq,
      targets,
      until: now + remaining,
      fadesAt: fading !== null && Number.isFinite(fading) ? now + fading : null,
    });
  }
  return result;
}

/** An agent entry's state at `now`: idle once its fade time has passed.
 * @param {Pick<ActivityAgentItem, "state" | "fadesAt">} item
 * @param {number} now
 * @returns {AgentPresenceState} */
export const agentStateAt = (item, now) =>
  item.state === "active" && item.fadesAt !== null && item.fadesAt <= now ? "idle" : item.state;

/**
 * @param {{ displayName?: string | null; driver?: string | null } | null | undefined} identity
 * @returns {{ name: string; driver: string | undefined; delegated: boolean; label: string }}
 */
export function activityIdentity(identity) {
  const name = identity?.displayName?.trim() || "Collaborator";
  const driver = identity?.driver?.trim();
  const delegated = !!driver && driver.toLowerCase() !== "browser";
  return { name, driver, delegated, label: delegated ? `${driver} on behalf of ${name}` : name };
}

/** The short name on a peer's caret: the person's name when they're in the
 * browser, otherwise their name and the client that holds the session
 * ("Kyle Kelley · Mobile"). The driver on the wire is unchanged.
 * @param {{ displayName?: string | null; driver?: string | null } | null | undefined} identity
 * @returns {string} */
export function presenceLabel(identity) {
  const { name, driver, delegated } = activityIdentity(identity);
  return delegated ? `${name} · ${driver}` : name;
}

/**
 * @param {ActivitySessionLike} session
 * @param {number} [now]
 */
export function progressPassages(session, now = sessionNow(session)) {
  const result = [];
  for (const progress of session.agentProgress?.values() ?? []) {
    if (progress.until <= now) continue;
    for (const [index, target] of resolveProgressTargets(session.doc, progress.targets).entries()) {
      if (target.status !== "attached") continue;
      result.push({ ...target, progress, index });
    }
  }
  return result;
}

/** Newest accepted update first. Expiry can't order updates: the host caps a
 * lease at its credential's expiry, so two late reports can share one.
 * @param {Pick<ActivityProgressItem, "updated" | "progress_id">} a
 * @param {Pick<ActivityProgressItem, "updated" | "progress_id">} b
 * @returns {number} */
export const newestProgressFirst = (a, b) =>
  b.updated - a.updated ||
  (a.progress_id < b.progress_id ? 1 : a.progress_id > b.progress_id ? -1 : 0);

/** One key per agent session: account, harness, optional session label and
 * the host's MCP session tag.
 * A caret and a progress lease with the same key are one participant.
 * @param {{ principal?: string | null; driver?: string | null; agent?: string | null; session?: string | null }} item
 * @returns {string} */
export const agentKey = (item) =>
  [item.principal ?? "", item.driver ?? "", item.agent ?? "", item.session ?? ""].join("\u0000");

/** Agents in this Page, merged: each has its caret or reading marker (if any)
 * and its live progress leases, newest first.
 * @param {Pick<ActivitySessionLike, "now" | "agentPresence" | "agentProgress">} session
 * @param {number} [now]
 * @returns {AgentParticipant[]} */
export function agentParticipants(session, now = sessionNow(session)) {
  /** @type {Map<string, AgentParticipant>} */
  const participants = new Map();
  /**
   * @param {Pick<AgentParticipant, "principal" | "displayName" | "driver" | "agent" | "session">} item
   * @returns {AgentParticipant}
   */
  const entry = (item) => {
    const key = agentKey(item);
    let existing = participants.get(key);
    if (!existing) {
      existing = {
        key,
        principal: item.principal,
        displayName: item.displayName,
        driver: item.driver,
        agent: item.agent ?? null,
        session: item.session ?? null,
        presence: null,
        progress: [],
      };
      participants.set(key, existing);
    }
    return existing;
  };
  for (const item of session.agentPresence?.values() ?? [])
    if (item.until > now) entry(item).presence = { ...item, state: agentStateAt(item, now) };
  for (const item of session.agentProgress?.values() ?? [])
    if (item.until > now) entry(item).progress.push(item);
  for (const participant of participants.values()) participant.progress.sort(newestProgressFirst);
  return [...participants.values()];
}

/**
 * @param {ActivitySessionLike} session
 * @param {number} [now]
 * @param {{ resolveSelections?: boolean }} [options]
 */
export function pageActivity(
  session,
  now = sessionNow(session),
  { resolveSelections = true } = {},
) {
  const progress = [...(session.agentProgress?.values() ?? [])].filter((item) => item.until > now);
  const agents = agentParticipants(session, now);
  const peers = [...(session.peers ?? [])]
    .filter(([, item]) => now - item.at <= 30000)
    .map(([id, item]) => ({
      id,
      ...item,
      ...(resolveSelections ? { selection: resolvePeerSelection(session.doc, item.value) } : {}),
    }));
  return { progress, agents, peers };
}
