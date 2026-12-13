import {
  resolveProgressTargets,
  resolvePeerSelection,
  validatePeerSelection,
} from "../model/presence.ts";
import {
  COMMENT_ACTIVITY,
  commentActivityFreshness,
  isCommentActivityState,
  validateCommentActivityMessage,
  validateThreadId,
} from "../model/comment-activity.ts";
import { AGENT_PRESENCE, STATES } from "../model/agent-presence.ts";
import { normalizeIconName } from "../model/icon-catalog.ts";
import { normalizeAgentAvatarPath } from "../shared/agent-avatars.ts";
import { monotonicNow } from "./monotonic.ts";
import { actorIdOf, agentDisplayName } from "./agent-identity.ts";

export { actorIdOf, agentDisplayName } from "./agent-identity.ts";

export type CommentEndpoint = import("../model/presence.ts").CommentEndpoint;
export type ProgressAnchor = import("../model/presence.ts").ProgressAnchor;
export type PeerSelectionPayload = import("../model/presence.ts").PeerSelectionPayload;
export type ResolvedPeerSelection = import("../model/presence.ts").ResolvedPeerSelection;
export type PresencePageDoc = import("../model/presence.ts").PresencePageDoc;
export type AgentPresenceState = import("../model/agent-presence.ts").AgentPresenceState;
export type CommentActivityState = import("../model/comment-activity.ts").CommentActivityState;
export type AgentTextTargetKind = "text" | "hit" | "passage";
export type ActivityAgentTarget =
  | { kind: "block"; block_id: string }
  | ({ kind: AgentTextTargetKind } & PeerSelectionPayload);
export type ActivityProgressItem = {
  progress_id: string;
  principal: string;
  displayName: string;
  driver: string;
  actor: string | null;
  agent: string | null;
  icon: string | null;
  avatar: string | null;
  session: string | null;
  message: string;
  targets: ProgressAnchor[];
  until: number;
  updated: number;
};
export type ActivityAgentItem = {
  agent_id: string;
  principal: string;
  displayName: string;
  driver: string;
  actor: string | null;
  agent: string | null;
  icon: string | null;
  avatar: string | null;
  session: string | null;
  state: AgentPresenceState;
  seq: number;
  targets: ActivityAgentTarget[];
  until: number;
  fadesAt: number | null;
};
export type ActivityThreadItem = {
  activity_id: string;
  thread_id: string;
  principal: string;
  displayName: string;
  driver: string;
  actor: string | null;
  agent: string | null;
  icon: string | null;
  avatar: string | null;
  session: string | null;
  state: CommentActivityState;
  message: string | null;
  updated: number;
  staleAt: number;
  until: number;
};
export type PeerCommentTypingItem = {
  thread_id: string;
  at: number;
  until: number;
  displayName: string;
  profile: { principal?: string; displayName?: string; driver?: string };
};
export type ActivitySnapshot = {
  epoch: string;
  revision: number;
  progress: Map<string, ActivityProgressItem>;
  agents: Map<string, ActivityAgentItem>;
  threadActivity: Map<string, ActivityThreadItem>;
};
export type AgentParticipant = {
  key: string;
  principal: string;
  displayName: string;
  driver: string;
  actor: string | null;
  agent: string | null;
  icon: string | null;
  avatar: string | null;
  session: string | null;
  presence: ActivityAgentItem | null;
  progress: ActivityProgressItem[];
};
export type PeerActivityRecord = {
  at: number;
  value: unknown;
  [key: string]: unknown;
};
export type ActivitySessionLike = {
  now?: () => number;
  doc: PresencePageDoc;
  agentProgress?: Map<string, ActivityProgressItem>;
  agentPresence?: Map<string, ActivityAgentItem>;
  threadActivity?: Map<string, ActivityThreadItem>;
  commentTypingPeers?: Map<string, PeerCommentTypingItem>;
  peers?: Iterable<[string, PeerActivityRecord]>;
};

// Activity lifetimes are elapsed time on the session's monotonic clock
// (PageSession.now, monotonic.ts): `until` and a peer's `at` are readings of
// it, so `now` must be too.

const sessionNow = (session: { now?: () => number }) => session.now?.() ?? monotonicNow();

const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
// The host's MCP session tag: 16 hex digits, or null when the agent has none.

const sessionTagOf = (value: unknown): string | null =>
  typeof value === "string" && /^[0-9a-f]{16}$/.test(value) ? value : null;

/** A canonical Lucide catalog icon name on an unverified agent item, or null. */
const agentIconOf = (value: unknown, actor: string | null): string | null =>
  !actor && typeof value === "string" && normalizeIconName(value) === value ? value : null;

/** A validated same-origin registered agent avatar path on an unverified agent item, or null. */
const agentAvatarOf = (value: unknown, actor: string | null): string | null =>
  !actor ? normalizeAgentAvatarPath(value) : null;

const endpoint = (value: unknown, blockId: string): value is CommentEndpoint => {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.blockId === blockId &&
    bounded(record.textObjectId, 256) &&
    bounded(record.relativePositionBase64, 1024)
  );
};

// Keep only the presentation fields from the authenticated host. In particular,
// a lease token or arbitrary caller-supplied identity never reaches UI state.

export function activitySnapshot(
  message: unknown,
  now: number = monotonicNow(),
): ActivitySnapshot | null {
  if (!message || typeof message !== "object") return null;
  const msg = message as Record<string, unknown>;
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

  const progress: Map<string, ActivityProgressItem> = new Map();
  for (const rawItem of msg.progress) {
    if (!rawItem || typeof rawItem !== "object") return null;
    const item = rawItem as Record<string, unknown>;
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

    const targets: ProgressAnchor[] = [];
    for (const rawAnchor of item.targets) {
      if (!rawAnchor || typeof rawAnchor !== "object") return null;
      const anchor = rawAnchor as Record<string, unknown>;
      const rawTarget =
        anchor.target && typeof anchor.target === "object"
          ? (anchor.target as Record<string, unknown>)
          : null;
      if (
        !bounded(anchor.block_id, 128) ||
        !bounded(anchor.quote, 1024) ||
        rawTarget?.kind !== "selection" ||
        !endpoint(rawTarget.anchor, anchor.block_id) ||
        !endpoint(rawTarget.head, anchor.block_id)
      )
        return null;

      const copy = ({
        blockId,
        textObjectId,
        relativePositionBase64,
      }: CommentEndpoint): CommentEndpoint => ({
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
    if (remaining > 0) {
      const actor = actorIdOf(item);
      progress.set(item.progress_id, {
        progress_id: item.progress_id,
        principal: item.principal,
        displayName: item.displayName,
        driver: item.driver,
        actor,
        agent: bounded(item.agent, 128) ? item.agent : null,
        icon: agentIconOf(item.icon, actor),
        avatar: agentAvatarOf(item.avatar, actor),
        session: sessionTagOf(item.session),
        message: item.message,
        targets,
        until: now + remaining,
        updated: now - (Number.isFinite(age) && age >= 0 ? age : 0),
      });
    }
  }
  return {
    epoch: msg.epoch,
    revision: msg.revision,
    progress,
    agents: agentSnapshot(msg.agents, observedAt, now),
    threadActivity: threadActivitySnapshot(msg.thread_activity, observedAt, now),
  };
}

function threadActivitySnapshot(
  items: unknown,
  observedAt: number,
  now: number,
): Map<string, ActivityThreadItem> {
  const result: Map<string, ActivityThreadItem> = new Map();
  if (!Array.isArray(items)) return result;
  for (const rawItem of items.slice(0, COMMENT_ACTIVITY.maxEntries)) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const threadId = validateThreadId(item.thread_id);
    if (
      !bounded(item.activity_id, 128) ||
      result.has(item.activity_id) ||
      !threadId ||
      !bounded(item.principal, 512) ||
      !bounded(item.displayName, 256) ||
      !bounded(item.driver, 128) ||
      !isCommentActivityState(item.state)
    )
      continue;
    const expiresAt = typeof item.expires_at === "string" ? Date.parse(item.expires_at) : NaN;
    const remaining = expiresAt - observedAt;
    if (!Number.isFinite(remaining) || remaining > COMMENT_ACTIVITY.ttlMs || remaining <= 0)
      continue;
    const staleRaw = typeof item.stale_at === "string" ? Date.parse(item.stale_at) : NaN;
    const staleRemaining = Number.isFinite(staleRaw)
      ? Math.min(remaining, Math.max(0, staleRaw - observedAt))
      : Math.min(remaining, COMMENT_ACTIVITY.staleMs);
    const updatedAt = typeof item.updated_at === "string" ? Date.parse(item.updated_at) : NaN;
    const age = observedAt - updatedAt;
    const message =
      item.message === undefined || item.message === null
        ? null
        : validateCommentActivityMessage(item.message);
    const actor = actorIdOf(item);
    result.set(item.activity_id, {
      activity_id: item.activity_id,
      thread_id: threadId,
      principal: item.principal,
      displayName: item.displayName,
      driver: item.driver,
      actor,
      agent:
        item.agent === null || item.agent === undefined
          ? null
          : bounded(item.agent, 128)
            ? item.agent
            : null,
      icon: agentIconOf(item.icon, actor),
      avatar: agentAvatarOf(item.avatar, actor),
      session: sessionTagOf(item.session),
      state: item.state,
      message,
      updated: now - (Number.isFinite(age) && age >= 0 ? age : 0),
      staleAt: now + staleRemaining,
      until: now + remaining,
    });
  }
  return result;
}

const TEXT_KINDS: readonly AgentTextTargetKind[] = ["text", "hit", "passage"];

const isTextKind = (kind: unknown): kind is AgentTextTargetKind =>
  typeof kind === "string" && TEXT_KINDS.includes(kind as AgentTextTargetKind);

const isAgentState = (state: unknown): state is AgentPresenceState =>
  typeof state === "string" && STATES.includes(state as AgentPresenceState);

// Agent entries are validated one at a time: a bad entry drops only itself, so
// a newer host's agent fields never hide progress or other agents.

function agentSnapshot(
  agents: unknown,
  observedAt: number,
  now: number,
): Map<string, ActivityAgentItem> {
  const result: Map<string, ActivityAgentItem> = new Map();
  if (!Array.isArray(agents)) return result;
  for (const rawItem of agents.slice(0, AGENT_PRESENCE.agents)) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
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

    const targets: ActivityAgentTarget[] = [];
    for (const rawTarget of item.targets) {
      if (!rawTarget || typeof rawTarget !== "object") continue;
      const target = rawTarget as Record<string, unknown>;
      if (target.kind === "block" && bounded(target.block_id, 128))
        targets.push({ kind: "block", block_id: target.block_id });
      else if (isTextKind(target.kind)) {
        const value = validatePeerSelection(target);
        if (value) targets.push({ kind: target.kind, ...value });
      }
    }
    const actor = actorIdOf(item);
    result.set(item.agent_id, {
      agent_id: item.agent_id,
      principal: item.principal,
      displayName: item.displayName,
      driver: item.driver,
      actor,
      agent:
        item.agent === null || item.agent === undefined
          ? null
          : bounded(item.agent, 128)
            ? item.agent
            : null,
      icon: agentIconOf(item.icon, actor),
      avatar: agentAvatarOf(item.avatar, actor),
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

/**
 * An agent entry's state at `now`: idle once its fade time has passed.
 */
export const agentStateAt = (
  item: Pick<ActivityAgentItem, "state" | "fadesAt">,
  now: number,
): AgentPresenceState =>
  item.state === "active" && item.fadesAt !== null && item.fadesAt <= now ? "idle" : item.state;

export function activityIdentity(
  identity:
    | {
        displayName?: string | null;
        driver?: string | null;
        actor?: string | { id?: string } | null;
      }
    | null
    | undefined,
): {
  name: string;
  driver: string | undefined;
  actor: string | null;
  agentName: string | null;
  delegated: boolean;
  label: string;
} {
  const name = identity?.displayName?.trim() || "Collaborator";
  const driver = identity?.driver?.trim();
  const actor = typeof identity?.actor === "string" ? identity.actor || null : actorIdOf(identity);
  if (actor) {
    const agentName = agentDisplayName(actor);
    return {
      name,
      driver,
      actor,
      agentName,
      delegated: true,
      label: `${agentName} on behalf of ${name}`,
    };
  }
  const delegated = !!driver && driver.toLowerCase() !== "browser";
  return {
    name,
    driver,
    actor: null,
    agentName: null,
    delegated,
    label: delegated ? `${driver} on behalf of ${name}` : name,
  };
}

/**
 * The short name on a peer's caret: the person's name when they're in the
 * browser, the verified agent and person when an actor is present, or their
 * name and the client that holds the session ("Kyle Kelley · Mobile").
 */
export function presenceLabel(
  identity:
    | {
        displayName?: string | null;
        driver?: string | null;
        actor?: string | { id?: string } | null;
      }
    | null
    | undefined,
): string {
  const { name, driver, agentName, delegated } = activityIdentity(identity);
  if (agentName) return `${agentName} · ${name}`;
  return delegated ? `${name} · ${driver}` : name;
}

export function progressPassages(session: ActivitySessionLike, now: number = sessionNow(session)) {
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

/**
 * Newest accepted update first. Expiry can't order updates: the host caps a
 * lease at its credential's expiry, so two late reports can share one.
 */
export const newestProgressFirst = (
  a: Pick<ActivityProgressItem, "updated" | "progress_id">,
  b: Pick<ActivityProgressItem, "updated" | "progress_id">,
): number =>
  b.updated - a.updated ||
  (a.progress_id < b.progress_id ? 1 : a.progress_id > b.progress_id ? -1 : 0);

/**
 * One key per agent session: account, harness, optional session label and
 * the host's MCP session tag.
 * A caret and a progress lease with the same key are one participant.
 */
export const agentKey = (item: {
  principal?: string | null;
  driver?: string | null;
  actor?: string | null;
  agent?: string | null;
  session?: string | null;
}): string =>
  [
    item.principal ?? "",
    item.driver ?? "",
    item.actor ?? item.agent ?? "",
    item.session ?? "",
  ].join("\u0000");

/**
 * Agents in this Page, merged: each has its caret or reading marker (if any)
 * and its live progress leases, newest first.
 */
export function agentParticipants(
  session: Pick<ActivitySessionLike, "now" | "agentPresence" | "agentProgress">,
  now: number = sessionNow(session),
): AgentParticipant[] {
  const participants: Map<string, AgentParticipant> = new Map();

  const entry = (
    item: Pick<
      AgentParticipant,
      "principal" | "displayName" | "driver" | "actor" | "agent" | "icon" | "avatar" | "session"
    >,
  ): AgentParticipant => {
    const key = agentKey(item);
    let existing = participants.get(key);
    if (!existing) {
      existing = {
        key,
        principal: item.principal,
        displayName: item.displayName,
        driver: item.driver,
        actor: item.actor ?? null,
        agent: item.agent ?? null,
        icon: item.icon ?? null,
        avatar: item.avatar ?? null,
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
  for (const participant of participants.values()) {
    participant.progress.sort(newestProgressFirst);
    participant.icon = participant.presence
      ? participant.presence.icon
      : (participant.progress[0]?.icon ?? null);
    participant.avatar = participant.presence
      ? participant.presence.avatar
      : (participant.progress[0]?.avatar ?? null);
  }
  return [...participants.values()];
}

export function pageActivity(
  session: ActivitySessionLike,
  now: number = sessionNow(session),
  { resolveSelections = true }: { resolveSelections?: boolean } = {},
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

export type ThreadActivityLine = {
  key: string;
  kind: "peer" | "agent";
  text: string;
  stale: boolean;
};

function commentActorLabel(item: ActivityThreadItem): string {
  // Always derive the displayed principal from host-verified actor or
  // authenticated account displayName, paired with the delegated driver when
  // distinct from the generic API label.
  if (item.actor) return agentDisplayName(item.actor);
  const info = activityIdentity(item);
  if (info.delegated && info.driver && info.driver !== "API")
    return `${info.name} · ${info.driver}`;
  return info.name;
}

const STATE_VERB: Record<CommentActivityState, string> = {
  thinking: "is thinking…",
  searching: "is searching…",
  computing: "is computing…",
  typing: "is typing…",
};

/**
 * Display lines for ephemeral activity in one comment thread at `now`:
 * active/stale agent tool-call status lines plus collapsed human typing.
 */
export function threadActivityLines(
  session: Pick<ActivitySessionLike, "now" | "threadActivity" | "commentTypingPeers">,
  threadId: string,
  now: number = sessionNow(session),
): ThreadActivityLine[] {
  const lines: ThreadActivityLine[] = [];
  const agents = [...(session.threadActivity?.values() ?? [])]
    .filter((item) => item.thread_id === threadId && item.until > now)
    .sort((a, b) => b.updated - a.updated || a.activity_id.localeCompare(b.activity_id));
  for (const item of agents) {
    const freshness = commentActivityFreshness(item, now);
    if (freshness === "expired") continue;
    const stale = freshness === "stale";
    const who = commentActorLabel(item);
    const base = item.message ? `${who} — ${item.message}` : `${who} ${STATE_VERB[item.state]}`;
    lines.push({
      key: `agent:${item.activity_id}`,
      kind: "agent",
      text: stale ? `${base} (no recent update)` : base,
      stale,
    });
  }

  const peerNames: string[] = [];
  const seenPeers = new Set<string>();
  for (const item of session.commentTypingPeers?.values() ?? []) {
    if (item.thread_id !== threadId || item.until <= now) continue;
    const dedupeKey = item.profile.principal ?? item.displayName;
    if (seenPeers.has(dedupeKey)) continue;
    seenPeers.add(dedupeKey);
    peerNames.push(item.displayName);
  }
  if (peerNames.length === 1) {
    lines.push({
      key: "peers",
      kind: "peer",
      text: `${peerNames[0]} is typing…`,
      stale: false,
    });
  } else if (peerNames.length === 2) {
    lines.push({
      key: "peers",
      kind: "peer",
      text: `${peerNames[0]} and ${peerNames[1]} are typing…`,
      stale: false,
    });
  } else if (peerNames.length > 2) {
    const rest = peerNames.length - 2;
    lines.push({
      key: "peers",
      kind: "peer",
      text: `${peerNames[0]}, ${peerNames[1]}, and ${rest} ${rest === 1 ? "other" : "others"} are typing…`,
      stale: false,
    });
  }
  return lines;
}
