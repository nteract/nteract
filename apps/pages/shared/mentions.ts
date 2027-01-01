// Pure @-mention parsing and canonical handle normalization shared between the
// Page host (comment-inbox-push.ts), the account Catalog (user-comment-inbox.ts),
// and MCP Events (mcp-event-types.ts, mcp-events.ts). Zero Node, Worker, or
// React imports.
import { agentProfileLabel, agentProfileSlug } from "./agent-avatars.ts";

// Match `@handle` preceded by start-of-string or a non-word / non-address
// delimiter, and followed by end-of-string, sentence-ending punctuation
// (including `.` not followed by an alphanumeric), or another non-address
// delimiter. Excludes email addresses (`alice@example.com`), domain names
// (`@example.com`), npm scopes (`@nteract/pages`), URL paths (`/@kilo`),
// doubled `@@foo`, and trailing hyphens/underscores (`@foo-`).
const MENTION_TOKEN =
  /(?:^|[^\p{L}\p{N}_./@-])@([a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,62}[a-zA-Z0-9])?)(?=$|\.(?![a-zA-Z0-9])|[^a-zA-Z0-9_./@-])/gu;

const HANDLE_INPUT = /^[a-zA-Z0-9](?:[a-zA-Z0-9 _-]{0,62}[a-zA-Z0-9])?$/;

/**
 * Normalize a `mention` or `agent` filter handle (such as `"laptop"`,
 * `"@laptop"`, or `"Kilo Code"`) into its canonical agent profile slug, or
 * null if invalid. Rejects doubled leading `@@`, leading/trailing hyphens or
 * underscores, and path/domain punctuation.
 */
export function normalizeMentionHandle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const bare = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!HANDLE_INPUT.test(bare)) return null;
  return agentProfileSlug(bare);
}

/**
 * Extract unique canonical `@handle` slugs from plain text, in first-seen
 * order, bounded by `max`.
 */
export function extractMentionsFromText(text: string, max: number = Infinity): string[] {
  if (!text || max <= 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  MENTION_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN.exec(text)) !== null) {
    const slug = agentProfileSlug(match[1]);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    found.push(slug);
    if (found.length >= max) break;
  }
  return found;
}

/**
 * Canonical slug for an agent author (matching `pages_agent_profiles`), or
 * null for human authors and generic unlabeled API calls.
 */
export function authorAgentSlug(
  author: { driver?: unknown; agent?: { name?: unknown } | null },
  isAgent: boolean,
): string | null {
  if (!isAgent) return null;
  const label = agentProfileLabel({ agentName: author.agent?.name, driver: author.driver });
  return label ? agentProfileSlug(label) : null;
}
