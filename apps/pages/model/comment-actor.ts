/**
 * Who wrote a comment message, read from its `author`
 * (model/comments-doc.ts).
 *
 * An author names the authenticated account (`principal`) and carries two
 * labels the writing client supplied: `driver`, the client it wrote through,
 * and `agent`, what a tool client said about itself. A person writes from
 * the Browser. Any other driver is an agent acting for the account it signed
 * in as, so an agent's message has its person's `principal`.
 *
 * The labels route and display. They never authorize: every reader of a
 * thread already holds the account's access to it.
 */

const CANONICAL_AGENT = /^agent:(?:authsu|kilo|tailscale|oidc|cimd):([^:]+)$/;
const ACTOR_ID_MAX = 256;

function normalizeLegacyActorId(raw: string): string {
  const match = CANONICAL_AGENT.exec(raw);
  if (match) {
    try {
      const decoded = decodeURIComponent(match[1]);
      if (decoded.length > 0 && encodeURIComponent(decoded) === match[1]) return raw;
    } catch {
      // Fall through to legacy qualification.
    }
  }
  try {
    const canonical = `agent:authsu:${encodeURIComponent(raw)}`;
    return canonical.length <= ACTOR_ID_MAX ? canonical : raw;
  } catch {
    return raw;
  }
}

export type CommentAuthorLike =
  | {
      principal?: unknown;
      driver?: unknown;
      actor?: { id?: unknown } | null;
      agent?: { name?: unknown } | null;
    }
  | null
  | undefined;

const BROWSER = "browser";

const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const verifiedActorId = (author: CommentAuthorLike): string =>
  typeof author?.actor?.id === "string" && author.actor.id.length > 0
    ? normalizeLegacyActorId(author.actor.id)
    : "";

/**
 * Whether an agent, not the account's person, wrote under `author`.
 */
export function isAgentAuthor(author: CommentAuthorLike): boolean {
  if (verifiedActorId(author)) return true;
  const driver = trimmed(author?.driver);
  return Boolean(driver) && driver.toLowerCase() !== BROWSER;
}

/**
 * A key that is equal for two authors exactly when they are the same actor:
 * the same account, and either both its person or both the same agent. When
 * the host recorded a verified `actor.id`, that identifies the agent; otherwise
 * an agent is the driver plus the name it gave, compared without case.
 */
export function actorKey(author: CommentAuthorLike): string {
  const principal = typeof author?.principal === "string" ? author.principal : "";
  const actorId = verifiedActorId(author);
  if (actorId) return JSON.stringify([principal, "actor", actorId]);
  if (!isAgentAuthor(author)) return JSON.stringify([principal]);
  return JSON.stringify([
    principal,
    trimmed(author?.driver).toLowerCase(),
    trimmed(author?.agent?.name).toLowerCase(),
  ]);
}
