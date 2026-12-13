import {
  createProgressTargets,
  resolveProgressTargets,
  validatePeerSelection,
  resolvePeerSelection,
} from "../model/presence.ts";
import {
  COMMENT_ACTIVITY,
  isCommentActivityInputState,
  validateCommentActivityMessage,
  validatePeerCommentTyping,
  validateThreadId,
} from "../model/comment-activity.ts";
import { HttpError } from "./auth.ts";
import { nodeAt } from "../model/addresses.ts";
import { AGENT_PRESENCE, expiry, idleAt, markedNode, transition } from "../model/agent-presence.ts";
import { requireActor } from "../model/author.ts";
import { normalizeIconName } from "../model/icon-catalog.ts";
import { normalizeAgentAvatarPath } from "../shared/agent-avatars.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type CommentsDoc = import("../model/comments-doc.ts").CommentsDoc;
export type CommentActivityState = import("../model/comment-activity.ts").CommentActivityState;
export type ProgressAnchor = import("../model/presence.ts").ProgressAnchor;
export type ResolvedProgressTarget = import("../model/presence.ts").ResolvedProgressTarget;
export type PeerSelectionPayload = import("../model/presence.ts").PeerSelectionPayload;
export type ResolvedPeerSelection = import("../model/presence.ts").ResolvedPeerSelection;
export type AgentPresenceRecord = import("../model/agent-presence.ts").AgentPresenceRecord;
export type AgentPresenceTarget = import("../model/agent-presence.ts").AgentPresenceTarget;
export type ActivityIdentity = {
  principal: string;
  displayName?: string;
  driver?: string;
  credentialKind?: string;
  namespace?: string;
  actor?: { id: string };
  agent?: string;
  agentIcon?: string;
  agentAvatar?: string;
  session?: string;
  expiresAt?: number;
  [key: string]: unknown;
};
export type ActivityAccessDecision = {
  canWrite?: boolean;
  canComment?: boolean;
  canRead?: boolean;
  generation: number | string;
};
export type CommentActivityRecord = {
  activity_id: string;
  thread_id: string;
  identity: ActivityIdentity;
  generation: number | string;
  state: CommentActivityState;
  message: string | null;
  updatedAt: number;
  staleAt: number;
  expiresAt: number;
};
export type PeerCommentTypingRecord = {
  thread_id: string;
  principal?: string;
  driver?: string;
  observedAt: number;
  expiresAt: number;
};
export type ProgressRecord = {
  progress_id: string;
  lease: string;
  identity: ActivityIdentity;
  generation: number | string;
  message: string;
  targets: ProgressAnchor[];
  updatedAt: number;
  expiresAt: number;
};
export type AgentEntry = {
  agent_id: string;
  identity: ActivityIdentity;
  generation: number | string;
  record: AgentPresenceRecord;
};
export type PeerSelectionRecord = {
  value: PeerSelectionPayload;
  principal?: string;
  driver?: string;
  observedAt: number;
  expiresAt: number;
};
export type PeerProfile = { principal?: string; displayName?: string; driver?: string };

export const ACTIVITY_LIMITS = Object.freeze({
  ttl: 60_000,
  selectionTtl: 30_000,
  perPrincipal: 4,
  progress: 16,
  peers: 24,
  snapshotBytes: 48 * 1024,
  readBytes: 128 * 1024,
});

const iso = (time: number): string => new Date(time).toISOString();
const OFFSETS = ["start_utf16", "end_utf16", "caret_utf16"] as const;
/**
 * A resolved presence target or selection as an agent reads it. Browsers and
 * the stored records name a block by its key and a position by its offset
 * in that block's text; an agent reads the top-level node that holds the
 * passage's start (model/addresses.ts nodeAt) and offsets counted from that
 * node's opening marker. A caret on the boundary between two nodes sits at
 * the end of the first. `node_id` is null once the passage is gone or
 * detached, and for a paragraph of unmarked text.
 */
const agentView = (
  doc: PageDoc,
  { block_id, ...rest }: { block_id: string | undefined; [key: string]: unknown },
) => {
  const start = rest.start_utf16;
  const placed = rest.status === "attached" && typeof start === "number" && !!block_id;
  const caret = placed && rest.end_utf16 === start && start > 0;
  const holder = placed ? nodeAt(doc, block_id, caret ? start - 1 : start) : null;
  const view: Record<string, unknown> = { node_id: holder?.id ?? null, ...rest };
  for (const field of OFFSETS) {
    const offset = view[field];
    if (typeof offset !== "number") continue;
    if (holder) view[field] = offset - holder.start;
    else delete view[field];
  }
  return view;
};

const agentTargets = (doc: PageDoc, targets: readonly ProgressAnchor[]) =>
  resolveProgressTargets(doc, targets).map((target) => agentView(doc, target));

const identityView = ({ principal, displayName, driver }: PeerProfile) => ({
  principal,
  displayName,
  driver,
});

/** The host-verified agent acting for the person, as `{ actor: { id } }`, or nothing. */
const actorView = (identity: ActivityIdentity) =>
  identity.actor?.id ? { actor: { id: identity.actor.id } } : {};

const AGENT_CREDENTIAL_KINDS = new Set(["oauth", "api-key", "kilo-token"]);

/** The curated Lucide persona glyph declared by an unverified harness, or nothing.
 * Suppressed for browser sessions and whenever a verified actor is present. */
const iconView = (identity: ActivityIdentity) => {
  if (
    identity.actor?.id ||
    !identity.credentialKind ||
    !AGENT_CREDENTIAL_KINDS.has(identity.credentialKind)
  )
    return {};
  const icon = normalizeIconName(identity.agentIcon);
  return icon ? { icon } : {};
};

/** Same-origin `/api/agent-avatars/av_…` path for a registered agent profile, or nothing.
 * Suppressed for browser sessions and whenever a verified actor is present. */
const avatarView = (identity: ActivityIdentity) => {
  if (
    identity.actor?.id ||
    !identity.credentialKind ||
    !AGENT_CREDENTIAL_KINDS.has(identity.credentialKind)
  )
    return {};
  const avatar = normalizeAgentAvatarPath(identity.agentAvatar);
  return avatar ? { avatar } : {};
};

const publicProgress = ({
  progress_id,
  identity,
  message,
  targets,
  updatedAt,
  expiresAt,
}: ProgressRecord) => ({
  progress_id,
  ...identityView(identity),
  ...actorView(identity),
  ...iconView(identity),
  ...avatarView(identity),
  agent: identity.agent ?? null,
  session: identity.session ?? null,
  message,
  targets,
  updated_at: iso(updatedAt),
  expires_at: iso(expiresAt),
});

const byteSize = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;
// A record's time-based transitions travel with it: `idle_at` is when an
// active caret fades (null for a reading marker) and `expires_at` when the
// entry disappears. Readers apply them on their own clocks, so the host runs
// no timer to announce them.

const publicAgent = ({ agent_id, identity, record }: AgentEntry) => {
  const fades = idleAt(record);
  return {
    agent_id,
    principal: identity.principal,
    displayName: identity.displayName,
    driver: identity.driver,
    ...actorView(identity),
    ...iconView(identity),
    ...avatarView(identity),
    agent: identity.agent ?? null,
    session: identity.session ?? null,
    state: record.state,
    seq: record.seq,
    targets: record.targets,
    updated_at: iso(record.lastCall),
    idle_at: fades === null ? null : iso(fades),
    expires_at: iso(expiry(record)),
  };
};

const publicCommentActivity = ({
  activity_id,
  thread_id,
  identity,
  state,
  message,
  updatedAt,
  staleAt,
  expiresAt,
}: CommentActivityRecord) => ({
  activity_id,
  thread_id,
  ...identityView(identity),
  ...actorView(identity),
  ...iconView(identity),
  ...avatarView(identity),
  agent: identity.agent ?? null,
  session: identity.session ?? null,
  state,
  ...(message ? { message } : {}),
  updated_at: iso(updatedAt),
  stale_at: iso(staleAt),
  expires_at: iso(expiresAt),
});

const commentActivityKey = (identity: ActivityIdentity, threadId: string): string =>
  [
    identity.principal,
    identity.driver ?? "",
    identity.actor?.id ?? identity.agent ?? "",
    identity.session ?? "",
    threadId,
  ].join("\u0000");

const commentActivityKeys = new Set(["page_id", "thread_id", "state", "message"]);

const assertSize = (
  value: unknown,
  limit: number = ACTIVITY_LIMITS.snapshotBytes,
  code = "progress_budget_exceeded",
): void => {
  if (byteSize(value) > limit)
    throw Object.assign(
      new HttpError(413, `Page activity exceeds its ${limit / 1024} KiB response budget`),
      { code },
    );
};

const agentKey = (identity: ActivityIdentity | null | undefined): string | null =>
  typeof identity?.credentialKind === "string" &&
  AGENT_CREDENTIAL_KINDS.has(identity.credentialKind) &&
  typeof identity.principal === "string" &&
  identity.principal &&
  typeof identity.driver === "string" &&
  identity.driver
    ? [
        identity.principal,
        identity.driver,
        identity.actor?.id ?? identity.agent ?? "",
        identity.session ?? "",
      ].join("\u0000")
    : null;
const keys = new Set([
  "page_id",
  "progress_id",
  "lease_token",
  "message",
  "targets",
  "revision",
  "clear",
]);

/** Observations have leases, not document history. Tokens stay in this instance
 * and are never included in a roster, broadcast, durable receipt, or storage.
 *
 * Expiry is lazy: `prune()` runs before every read, snapshot and event, and
 * every published entry carries its own `expires_at` (and `idle_at` for a
 * caret), which viewers apply on their clocks. The host sets no timer for it.
 * Under celld a timer belongs to the request that set it and keeps that
 * request in flight until it fires, so a 60 s presence timer per edit would
 * hold a slot of the Page's per-cell request limit for a minute per edit.
 */
export class PageActivity {
  declare pageId;
  declare access;
  declare commentAccess;
  declare readAccess;
  declare profiles;
  declare onChange;
  declare now;
  declare epoch;
  declare revision;
  declare progress: Map<string, ProgressRecord>;
  declare selections: Map<string, PeerSelectionRecord>;
  declare agents: Map<string, AgentEntry>;
  declare threadActivity: Map<string, CommentActivityRecord>;
  declare peerCommentTyping: Map<string, PeerCommentTypingRecord>;

  constructor({
    pageId,
    access,
    commentAccess = access,
    readAccess = access,
    profiles,
    onChange = () => {},
    now = Date.now,
    epoch = crypto.randomUUID(),
    revision = 0,
  }: {
    pageId: string;
    access: (identity: ActivityIdentity) => ActivityAccessDecision;
    commentAccess?: (identity: ActivityIdentity) => ActivityAccessDecision;
    readAccess?: (identity: ActivityIdentity) => ActivityAccessDecision;
    profiles: () => Record<string, PeerProfile>;
    onChange?: (snapshot: ReturnType<PageActivity["snapshotOf"]>) => void;
    now?: () => number;
    epoch?: string;
    revision?: number;
  }) {
    this.pageId = pageId;
    this.access = access;
    this.commentAccess = commentAccess;
    this.readAccess = readAccess;
    this.profiles = profiles;
    this.onChange = onChange;
    this.now = now;
    this.epoch = epoch;
    this.revision = revision;

    this.progress = new Map();

    this.selections = new Map();
    // API agents by principal and driver. Records follow agent-presence.ts.

    this.agents = new Map();
    // Comment-thread activity from /api/tools (e.g. streaming harnesses).
    this.threadActivity = new Map();
    // Browser peers typing in a comment thread (from ephemeral frames).
    this.peerCommentTyping = new Map();
  }

  permitted(record: ProgressRecord, now: number): boolean {
    if (record.expiresAt <= now) return false;
    try {
      const access = this.access(record.identity);
      return Boolean(access.canWrite) && access.generation === record.generation;
    } catch {
      return false;
    }
  }

  commentActivityPermitted(record: CommentActivityRecord, now: number): boolean {
    if (record.expiresAt <= now) return false;
    try {
      const access = this.commentAccess(record.identity);
      const allowed =
        access.canComment !== undefined ? access.canComment : Boolean(access.canWrite);
      return allowed && access.generation === record.generation;
    } catch {
      return false;
    }
  }

  snapshotOf(
    progress: Map<string, ProgressRecord> = this.progress,
    revision: number = this.revision,
    now: number = this.now(),
    agents: Map<string, AgentEntry> = this.agents,
    threadActivity: Map<string, CommentActivityRecord> = this.threadActivity,
  ) {
    return {
      kind: "page-activity" as const,
      epoch: this.epoch,
      revision,
      observed_at: iso(now),
      progress: [...progress.values()].map(publicProgress),
      agents: [...agents.values()].map(publicAgent),
      thread_activity: [...threadActivity.values()].map(publicCommentActivity),
    };
  }

  agentVisible(entry: AgentEntry, now: number): boolean {
    if (!((entry.identity.expiresAt ?? 0) > now)) return false;
    try {
      const access = this.readAccess(entry.identity);
      return access.canRead !== false && access.generation === entry.generation;
    } catch {
      return false;
    }
  }

  /**
   * Record a targeted read or a committed write from an API agent. Presence
   * never fails the call it describes: an invalid identity or an oversized
   * snapshot leaves the roster unchanged.
   */
  agentEvent(
    identity: ActivityIdentity | null | undefined,
    type: "read" | "write",
    targets: AgentPresenceTarget[],
  ): boolean {
    if (identity && identity.actor !== undefined) requireActor(identity);
    // Only API credentials get agent presence: a person's browser session
    // already shows their caret. Labels sit under the authenticated account.
    if (
      !identity ||
      typeof identity.credentialKind !== "string" ||
      !AGENT_CREDENTIAL_KINDS.has(identity.credentialKind) ||
      !Array.isArray(targets)
    )
      return false;

    const fields: Array<[unknown, number]> = [
      [identity.principal, 512],
      [identity.displayName, 256],
      [identity.driver, 128],
    ];
    for (const [value, max] of fields)
      if (typeof value !== "string" || !value || value.length > max) return false;
    if (
      identity.agent !== undefined &&
      (typeof identity.agent !== "string" || !identity.agent || identity.agent.length > 128)
    )
      return false;
    if (identity.session !== undefined && !/^[0-9a-f]{16}$/.test(identity.session)) return false;
    let generation;
    try {
      const access = this.readAccess(identity);
      if (access.canRead === false) return false;
      generation = access.generation;
    } catch {
      return false;
    }
    this.prune();
    const now = this.now();
    // One record per account, harness, session label and MCP session, so two
    // sessions on one credential keep separate carets.
    const key = agentKey(identity) as string;
    const previous = this.agents.get(key);
    const record = transition(previous?.record ?? null, {
      type,
      at: now,
      targets: targets.slice(0, AGENT_PRESENCE.maxTargets),
    }) as AgentPresenceRecord | null;
    const iconChanged =
      !!previous &&
      (normalizeIconName(previous.identity.agentIcon) ?? null) !==
        (normalizeIconName(identity.agentIcon) ?? null);
    const avatarChanged =
      !!previous &&
      normalizeAgentAvatarPath(previous.identity.agentAvatar) !==
        normalizeAgentAvatarPath(identity.agentAvatar);
    if (!record || (record === previous?.record && !iconChanged && !avatarChanged)) return false;
    const candidate = new Map(this.agents);
    candidate.set(key, {
      agent_id: previous?.agent_id ?? crypto.randomUUID(),
      identity: { ...identity },
      generation,
      record,
    });

    const oldest = (entries: Array<[string, AgentEntry]>): [string, AgentEntry] =>
      entries.reduce((a, b) => (b[1].record.lastCall < a[1].record.lastCall ? b : a));
    // Per account first, so one account varying its session id evicts only
    // its own least recent sessions, never other accounts' agents.
    for (;;) {
      const mine = [...candidate].filter(
        ([, entry]) => entry.identity.principal === identity.principal,
      );
      if (mine.length <= AGENT_PRESENCE.sessionsPerPrincipal) break;
      candidate.delete(oldest(mine)[0]);
    }
    // Over the Page-wide cap, the account that just grew gives up its own
    // least recent session when it has more than one, so an account varying
    // its session id never pushes out others. A new single-session account
    // evicts the globally least recent entry: plain LRU across accounts,
    // since otherwise a ninth agent could never appear.
    while (candidate.size > AGENT_PRESENCE.agents) {
      const mine = [...candidate].filter(
        ([, entry]) => entry.identity.principal === identity.principal,
      );
      candidate.delete(oldest(mine.length > 1 ? mine : [...candidate])[0]);
    }
    const next = this.snapshotOf(this.progress, this.revision + 1, now, candidate);
    if (byteSize(next) > ACTIVITY_LIMITS.snapshotBytes) return false;
    this.agents = candidate;
    this.revision++;
    this.onChange(this.snapshotOf());
    return true;
  }

  /** Drop what has expired and advance agent records that have faded. A
   * changed roster is broadcast; an unchanged one is not. */
  prune() {
    const now = this.now();
    let changed = false;
    for (const [id, record] of this.progress) {
      if (this.permitted(record, now)) continue;
      this.progress.delete(id);
      changed = true;
    }
    for (const [key, record] of this.threadActivity) {
      if (this.commentActivityPermitted(record, now)) continue;
      this.threadActivity.delete(key);
      changed = true;
    }
    for (const [key, entry] of this.agents) {
      const record = this.agentVisible(entry, now)
        ? (transition(entry.record, { type: "tick", at: now }) as AgentPresenceRecord | null)
        : null;
      if (record === entry.record) continue;
      if (record) this.agents.set(key, { ...entry, record });
      else this.agents.delete(key);
      changed = true;
    }
    const profiles = this.profiles();
    for (const [senderId, record] of this.selections) {
      const profile = Object.hasOwn(profiles, senderId) ? profiles[senderId] : null;
      if (
        record.expiresAt <= now ||
        !profile ||
        record.principal !== profile.principal ||
        record.driver !== profile.driver
      )
        this.selections.delete(senderId);
    }
    for (const [senderId, record] of this.peerCommentTyping) {
      const profile = Object.hasOwn(profiles, senderId) ? profiles[senderId] : null;
      if (
        record.expiresAt <= now ||
        !profile ||
        record.principal !== profile.principal ||
        record.driver !== profile.driver
      )
        this.peerCommentTyping.delete(senderId);
    }
    if (changed) {
      this.revision++;
      this.onChange(this.snapshotOf());
    }
  }

  snapshot() {
    this.prune();
    return this.snapshotOf();
  }

  report(
    doc: PageDoc,
    identity: ActivityIdentity,
    args: unknown,
    revisionHeads?: string[] | null | undefined,
  ) {
    const input = (
      args && typeof args === "object" && !Array.isArray(args) ? args : null
    ) as Record<string, unknown> | null;
    if (!input || Object.keys(input).some((key) => !keys.has(key)) || input.page_id !== this.pageId)
      throw new HttpError(400, "Invalid progress arguments");
    if (input.clear !== undefined && typeof input.clear !== "boolean")
      throw new HttpError(400, "clear must be a boolean");
    const renewing = input.progress_id !== undefined || input.lease_token !== undefined;
    if (
      renewing &&
      (typeof input.progress_id !== "string" ||
        !/^[\da-f-]{36}$/.test(input.progress_id) ||
        typeof input.lease_token !== "string" ||
        !/^[\da-f-]{36}$/.test(input.lease_token))
    )
      throw new HttpError(400, "progress_id and lease_token are required together");
    if (
      input.clear &&
      (!renewing || ["message", "targets", "revision"].some((key) => key in input))
    )
      throw new HttpError(400, "Clear requires only progress_id and lease_token");
    if (
      input.message !== undefined &&
      (typeof input.message !== "string" ||
        !input.message.trim() ||
        input.message.length > 240 ||
        // eslint-disable-next-line no-control-regex
        /[\x00-\x1f\x7f]/u.test(input.message))
    )
      throw new HttpError(400, "message must be plain text between 1 and 240 characters");
    if (!renewing && input.message === undefined)
      throw new HttpError(400, "message is required to start progress");
    if (input.revision !== undefined && input.targets === undefined)
      throw new HttpError(400, "revision requires targets");
    const access = this.access(identity);
    if (!access.canWrite) throw new HttpError(403, "Page is read-only");
    if (
      typeof identity.expiresAt !== "number" ||
      !Number.isFinite(identity.expiresAt) ||
      identity.expiresAt <= this.now()
    )
      throw new HttpError(403, "Progress credential has expired");

    const identityLimits: Array<[string, number]> = [
      ["principal", 512],
      ["displayName", 256],
      ["driver", 128],
    ];
    for (const [field, max] of identityLimits) {
      const value = identity[field];
      if (typeof value !== "string" || !value || value.length > max)
        throw new HttpError(400, `Progress identity ${field} exceeds its display limit`);
    }
    this.prune();
    const progressId = input.progress_id as string | undefined;
    const previous = renewing && progressId ? this.progress.get(progressId) : undefined;
    if (renewing && !previous)
      throw Object.assign(new HttpError(404, "Progress session expired or was cleared"), {
        code: "progress_session_expired",
      });
    if (
      previous &&
      (previous.identity.principal !== identity.principal ||
        previous.identity.namespace !== identity.namespace ||
        previous.lease !== input.lease_token)
    )
      throw new HttpError(403, "Progress session access denied");
    if (input.clear) {
      this.progress.delete(progressId as string);
      this.revision++;
      this.onChange(this.snapshotOf());
      return { page_id: this.pageId, progress_id: progressId, cleared: true };
    }
    if (
      !previous &&
      (this.progress.size >= ACTIVITY_LIMITS.progress ||
        [...this.progress.values()].filter(
          (record) => record.identity.principal === identity.principal,
        ).length >= ACTIVITY_LIMITS.perPrincipal)
    )
      throw Object.assign(new HttpError(429, "Page progress session capacity reached"), {
        code: "progress_capacity_exceeded",
      });
    const now = this.now();
    const targets =
      input.targets === undefined
        ? (previous?.targets ?? [])
        : createProgressTargets(doc, input.targets, revisionHeads);
    const message =
      typeof input.message === "string"
        ? input.message.trim()
        : (previous as ProgressRecord).message;

    const record: ProgressRecord = {
      progress_id: previous?.progress_id ?? crypto.randomUUID(),
      lease: previous?.lease ?? crypto.randomUUID(),
      identity: { ...identity },
      generation: access.generation,
      message,
      targets,
      updatedAt: now,
      expiresAt: Math.min(now + ACTIVITY_LIMITS.ttl, identity.expiresAt),
    };
    const candidate = new Map(this.progress).set(record.progress_id, record);
    // Reject before changing a current lease, revision, or broadcast. One large
    // candidate must not erase a previously accepted indicator.
    assertSize(this.snapshotOf(candidate, this.revision + 1, now));
    this.progress = candidate;
    this.revision++;
    this.onChange(this.snapshotOf());
    return {
      page_id: this.pageId,
      ...publicProgress(record),
      targets: agentTargets(doc, record.targets),
      ...(!previous && { lease_token: record.lease }),
    };
  }

  /**
   * Report ephemeral comment-thread activity from /api/tools (e.g. a streaming
   * harness reporting what tools it is running for a thread). Keyed by
   * `(actor, thread_id)`, idempotent, no lease token, no document history.
   */
  reportCommentActivity(
    commentsDoc: CommentsDoc | null | undefined,
    identity: ActivityIdentity,
    args: unknown,
  ) {
    if (identity && identity.actor !== undefined) requireActor(identity);
    const input = (
      args && typeof args === "object" && !Array.isArray(args) ? args : null
    ) as Record<string, unknown> | null;
    if (
      !input ||
      Object.keys(input).some((key) => !commentActivityKeys.has(key)) ||
      input.page_id !== this.pageId
    )
      throw new HttpError(400, "Invalid comment activity arguments", "invalid_arguments");
    const threadId = validateThreadId(input.thread_id);
    if (!threadId)
      throw new HttpError(400, "thread_id must be a non-empty string", "invalid_arguments");
    if (!isCommentActivityInputState(input.state))
      throw new HttpError(
        400,
        'state must be "thinking", "searching", "computing", "typing", or "idle"',
        "invalid_arguments",
      );
    if (input.state === "idle" && input.message !== undefined)
      throw new HttpError(400, "message is not allowed when state is idle", "invalid_arguments");
    let message: string | null = null;
    if (input.message !== undefined) {
      message = validateCommentActivityMessage(input.message);
      if (!message)
        throw new HttpError(
          400,
          `message must be plain text between 1 and ${COMMENT_ACTIVITY.maxMessageLength} characters`,
          "invalid_arguments",
        );
    }
    const access = this.commentAccess(identity);
    const allowed = access.canComment !== undefined ? access.canComment : Boolean(access.canWrite);
    if (!allowed) throw new HttpError(403, "Commenting is not allowed on this Page");
    if (
      typeof identity.expiresAt !== "number" ||
      !Number.isFinite(identity.expiresAt) ||
      identity.expiresAt <= this.now()
    )
      throw new HttpError(403, "Activity credential has expired");

    const identityLimits: Array<[string, number]> = [
      ["principal", 512],
      ["displayName", 256],
      ["driver", 128],
    ];
    for (const [field, max] of identityLimits) {
      const value = identity[field];
      if (typeof value !== "string" || !value || value.length > max)
        throw new HttpError(400, `Activity identity ${field} exceeds its display limit`);
    }
    if (
      identity.agent !== undefined &&
      (typeof identity.agent !== "string" || !identity.agent || identity.agent.length > 128)
    )
      throw new HttpError(400, "Activity identity agent exceeds its display limit");
    if (identity.session !== undefined && !/^[0-9a-f]{16}$/.test(identity.session))
      throw new HttpError(400, "Activity identity session is invalid");

    this.prune();
    const key = commentActivityKey(identity, threadId);
    if (input.state === "idle") {
      if (this.threadActivity.delete(key)) {
        this.revision++;
        this.onChange(this.snapshotOf());
      }
      return { page_id: this.pageId, thread_id: threadId, cleared: true };
    }
    if (!commentsDoc || !Object.hasOwn(commentsDoc.threads ?? {}, threadId))
      throw new HttpError(404, "Comment thread not found", "comment_thread_not_found");

    const previous = this.threadActivity.get(key);
    if (
      !previous &&
      (this.threadActivity.size >= COMMENT_ACTIVITY.maxEntries ||
        [...this.threadActivity.values()].filter(
          (record) => record.identity.principal === identity.principal,
        ).length >= COMMENT_ACTIVITY.perPrincipal)
    )
      throw new HttpError(
        429,
        "Page comment activity capacity reached",
        "comment_activity_capacity_exceeded",
      );

    const now = this.now();
    const expiresAt = Math.min(now + COMMENT_ACTIVITY.ttlMs, identity.expiresAt);
    const staleAt = Math.min(now + COMMENT_ACTIVITY.staleMs, expiresAt);
    const record: CommentActivityRecord = {
      activity_id: previous?.activity_id ?? crypto.randomUUID(),
      thread_id: threadId,
      identity: { ...identity },
      generation: access.generation,
      state: input.state,
      message,
      updatedAt: now,
      staleAt,
      expiresAt,
    };
    const candidate = new Map(this.threadActivity).set(key, record);
    assertSize(
      this.snapshotOf(this.progress, this.revision + 1, now, this.agents, candidate),
      ACTIVITY_LIMITS.snapshotBytes,
      "comment_activity_budget_exceeded",
    );
    this.threadActivity = candidate;
    this.revision++;
    this.onChange(this.snapshotOf());
    return {
      page_id: this.pageId,
      ...publicCommentActivity(record),
    };
  }

  /** Clear an actor's thread activity after a committed reply. Never throws. */
  clearCommentActivity(identity: ActivityIdentity | null | undefined, threadId: unknown): boolean {
    if (!identity || typeof identity.principal !== "string" || !identity.principal) return false;
    const validThread = validateThreadId(threadId);
    if (!validThread) return false;
    const key = commentActivityKey(identity, validThread);
    if (!this.threadActivity.delete(key)) return false;
    this.revision++;
    this.onChange(this.snapshotOf());
    return true;
  }

  receive({ senderId, message }: { senderId: string; message?: unknown }): void {
    if (!message || typeof message !== "object" || !("kind" in message) || !("value" in message))
      return;
    if (message.kind !== "selection" && message.kind !== "comment-typing") return;
    this.prune();
    const profiles = this.profiles();
    if (!Object.hasOwn(profiles, senderId)) return;
    const profile = profiles[senderId];
    if (message.kind === "comment-typing") {
      if (message.value === null) {
        this.peerCommentTyping.delete(senderId);
        return;
      }
      const value = validatePeerCommentTyping(message.value);
      if (!value) return;
      if (
        !this.peerCommentTyping.has(senderId) &&
        this.peerCommentTyping.size >= ACTIVITY_LIMITS.peers
      )
        return;
      const now = this.now();
      this.peerCommentTyping.set(senderId, {
        thread_id: value.thread_id,
        principal: profile.principal,
        driver: profile.driver,
        observedAt: now,
        expiresAt: now + COMMENT_ACTIVITY.peerTypingTtlMs,
      });
      return;
    }
    if (message.value === null) {
      this.selections.delete(senderId);
      return;
    }
    const value = validatePeerSelection(message.value);
    if (!value) return;
    if (!this.selections.has(senderId) && this.selections.size >= ACTIVITY_LIMITS.peers) return;
    const now = this.now();
    this.selections.set(senderId, {
      value,
      principal: profile.principal,
      driver: profile.driver,
      observedAt: now,
      expiresAt: now + ACTIVITY_LIMITS.selectionTtl,
    });
  }

  read(doc: PageDoc, { excludeAgent }: { excludeAgent?: ActivityIdentity | null } = {}) {
    this.prune();
    const excluded = excludeAgent ? agentKey(excludeAgent) : null;
    const result = {
      page_id: this.pageId,
      observed_at: iso(this.now()),
      participants: Object.entries(this.profiles())
        .slice(0, ACTIVITY_LIMITS.peers)
        .map(([peer_id, profile]) => {
          const record = this.selections.get(peer_id);
          const resolved = record && resolvePeerSelection(doc, record.value);
          const selection = resolved && agentView(doc, resolved);
          const typing = this.peerCommentTyping.get(peer_id);
          return {
            peer_id,
            ...identityView(profile),
            ...(selection && record && { last_seen: iso(record.observedAt), selection }),
            ...(typing && { typing_thread_id: typing.thread_id }),
          };
        }),
      progress: [...this.progress.values()].map((record) => ({
        ...publicProgress(record),
        targets: agentTargets(doc, record.targets),
      })),
      agents: [...this.agents.entries()]
        .filter(([key]) => key !== excluded)
        .map(([, entry]) => ({
          ...publicAgent(entry),
          targets: entry.record.targets.map((target) =>
            target.kind === "block"
              ? { kind: "node", node_id: markedNode(doc, target) }
              : {
                  kind: target.kind,
                  ...agentView(
                    doc,
                    resolvePeerSelection(doc, target) ?? {
                      block_id: target.block_id,
                      status: "detached",
                    },
                  ),
                },
          ),
        })),
      ...(this.threadActivity.size > 0 && {
        thread_activity: [...this.threadActivity.values()].map(publicCommentActivity),
      }),
    };
    assertSize(result, ACTIVITY_LIMITS.readBytes);
    return result;
  }

  close() {
    this.selections.clear();
    this.peerCommentTyping.clear();
    this.progress.clear();
    this.agents.clear();
    this.threadActivity.clear();
    this.revision++;
    this.onChange(this.snapshotOf());
  }
}
