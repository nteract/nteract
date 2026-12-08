// How a verified agent actor is parsed and displayed.
//
// This module is dependency-free so comment cards (loaded with the Home route)
// and editor presence can share it without pulling each other's code in.

/** The host-verified agent id of a wire item (`{ actor: { id } }`), or null. */
export function actorIdOf(item: unknown): string | null {
  const actor = item && typeof item === "object" ? (item as { actor?: unknown }).actor : null;
  const id =
    actor && typeof actor === "object" && !Array.isArray(actor)
      ? (actor as { id?: unknown }).id
      : null;
  return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : null;
}

/** Placeholder name for a verified agent: "Agent" plus the first 6 chars of its id. */
export const agentDisplayName = (actorId: string): string => `Agent ${actorId.slice(0, 6)}`;
