// How a verified agent actor is parsed and displayed.
//
// This module is lightweight so comment cards (loaded with the Home route)
// and editor presence can share it without pulling each other's code in.

const ACTOR_ID_LIMIT = 256;
const CANONICAL_AGENT = /^agent:(?:authsu|kilo|tailscale|oidc|cimd):([^:]+)$/;

function decodeCanonical(value: string): string | null {
  const match = CANONICAL_AGENT.exec(value);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[1]);
    return id.length > 0 && encodeURIComponent(id) === match[1] ? id : null;
  } catch {
    return null;
  }
}

/** The host-verified canonical agent id of a wire item (`{ actor: { id } }`), or null. */
export function actorIdOf(item: unknown): string | null {
  const actor = item && typeof item === "object" ? (item as { actor?: unknown }).actor : null;
  const id =
    actor && typeof actor === "object" && !Array.isArray(actor)
      ? (actor as { id?: unknown }).id
      : null;
  if (typeof id !== "string" || id.length === 0 || id.length > ACTOR_ID_LIMIT) return null;
  if (decodeCanonical(id) !== null) return id;
  try {
    const canonical = `agent:authsu:${encodeURIComponent(id)}`;
    return canonical.length <= ACTOR_ID_LIMIT ? canonical : id;
  } catch {
    return id;
  }
}

/** Placeholder name for a verified agent: "Agent" plus the first 6 chars of its short id. */
export const agentDisplayName = (actorId: string): string =>
  `Agent ${(decodeCanonical(actorId) ?? actorId).slice(0, 6)}`;
