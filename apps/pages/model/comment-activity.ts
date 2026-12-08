// Ephemeral comment-thread activity: who is typing in a browser or running
// tools for a thread over /api/tools. Held in host memory and broadcast inside
// page-activity snapshots; never stored in Automerge or D1.

export type CommentActivityState = "thinking" | "searching" | "computing" | "typing";
export type CommentActivityInputState = CommentActivityState | "idle";
export type CommentActivityFreshness = "active" | "stale" | "expired";

export type PeerCommentTypingPayload = {
  thread_id: string;
};

export const COMMENT_ACTIVITY = Object.freeze({
  // After this long without a refresh, an agent indicator dims to signal the
  // work may be a long computation or that the harness went quiet.
  staleMs: 45_000,
  // Hard ceiling without an update: the entry expires and disappears so a
  // thread never looks permanently stuck.
  ttlMs: 300_000,
  // Browser typing heartbeats: short TTL because browsers keepalive while
  // actively editing and clear on blur, empty, submit, or disconnect.
  peerTypingTtlMs: 12_000,
  peerTypingHeartbeatMs: 4_000,
  maxEntries: 32,
  perPrincipal: 4,
  maxMessageLength: 100,
  maxThreadIdLength: 128,
});

export const COMMENT_ACTIVITY_STATES: readonly CommentActivityState[] = Object.freeze([
  "thinking",
  "searching",
  "computing",
  "typing",
]);

export const isCommentActivityState = (value: unknown): value is CommentActivityState =>
  typeof value === "string" && COMMENT_ACTIVITY_STATES.includes(value as CommentActivityState);

export const isCommentActivityInputState = (value: unknown): value is CommentActivityInputState =>
  value === "idle" || isCommentActivityState(value);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/u;

export function validateCommentActivityMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > COMMENT_ACTIVITY.maxMessageLength || CONTROL_CHARS.test(trimmed))
    return null;
  return trimmed;
}

export function validateThreadId(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > COMMENT_ACTIVITY.maxThreadIdLength ||
    CONTROL_CHARS.test(value)
  )
    return null;
  return value;
}

/**
 * Validate a browser peer's `comment-typing` ephemeral payload. Identity comes
 * from the authenticated sender binding, never from the payload.
 */
export function validatePeerCommentTyping(value: unknown): PeerCommentTypingPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const threadId = validateThreadId(record.thread_id);
  if (!threadId) return null;
  return { thread_id: threadId };
}

/**
 * Freshness of an activity entry at `now` on the reader's monotonic clock.
 * Readers apply both transitions locally; the host runs no timer for them.
 */
export function commentActivityFreshness(
  item: { staleAt: number; until: number },
  now: number,
): CommentActivityFreshness {
  if (now >= item.until) return "expired";
  if (now >= item.staleAt) return "stale";
  return "active";
}
