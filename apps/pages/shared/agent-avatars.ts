// Shared identifiers and bounds for user-registered agent profiles and avatars.
// Pure data and regex helpers with zero Node, Worker, or React imports so both
// the Worker host and browser viewer validate the exact same shapes.

export const AGENT_AVATAR_PATH_PREFIX = "/api/agent-avatars/";
export const AGENT_AVATAR_MAX_BYTES = 64 * 1024;
export const AGENT_AVATAR_MAX_DIMENSION = 256;
export const AGENT_PROFILE_LIMIT = 20;
export const AGENT_SLUG_MAX = 64;
export const AGENT_DISPLAY_NAME_MAX = 80;

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const AVATAR_ID_PATTERN = /^av_[A-Za-z0-9_-]{22}$/;
const AVATAR_PATH_PATTERN = /^\/api\/agent-avatars\/(av_[A-Za-z0-9_-]{22})$/;

/** Strict canonical URL slug for `/api/agents/:slug`, or null. */
export function normalizeAgentSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return SLUG_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Derive a profile slug from a free-form agent label (`X-Pages-Agent`,
 * `_meta.agent.name`, or comment `author.agent.name`) by lowercasing and
 * collapsing whitespace/underscores to hyphens. Returns null if the label does
 * not fold into a valid canonical slug.
 */
export function agentProfileSlug(label: unknown): string | null {
  if (typeof label !== "string") return null;
  const folded = label
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return SLUG_PATTERN.test(folded) ? folded : null;
}

/**
 * Canonical agent label shared by runtime auth resolution, comment admission,
 * and viewer lookups so live presence and stored comments always resolve the
 * same profile slug. Generic drivers ("API", "Browser") do not match a profile.
 */
export function agentProfileLabel(source: {
  agentName?: unknown;
  driver?: unknown;
}): string | null {
  if (typeof source.agentName === "string" && source.agentName.trim())
    return source.agentName.trim();
  if (typeof source.driver === "string") {
    const trimmed = source.driver.trim();
    if (trimmed && trimmed.toLowerCase() !== "api" && trimmed.toLowerCase() !== "browser")
      return trimmed;
  }
  return null;
}

export function isAgentAvatarId(value: unknown): value is string {
  return typeof value === "string" && AVATAR_ID_PATTERN.test(value);
}

export function agentAvatarPath(avatarId: string): string {
  return `${AGENT_AVATAR_PATH_PREFIX}${avatarId}`;
}

/** Same-origin `/api/agent-avatars/av_…` path, or null. */
export function normalizeAgentAvatarPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return AVATAR_PATH_PATTERN.test(value) ? value : null;
}

/**
 * Map key pairing a Pages principal with a canonical agent slug in
 * `comment-author-pictures` responses and viewer lookups.
 */
export function agentPictureKey(principal: string, labelOrSlug: string): string | null {
  if (!principal) return null;
  const slug = agentProfileSlug(labelOrSlug);
  return slug ? `${principal}\0${slug}` : null;
}
