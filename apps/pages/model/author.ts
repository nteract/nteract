export type PagesActor = import("../types/pages.d.ts").PagesActor;
export type PagesAgentAssertion = import("../types/pages.d.ts").PagesAgentAssertion;
export type StoredAuthor = {
  principal: string;
  displayName: string;
  driver: string;
  actor?: PagesActor;
  agent?: PagesAgentAssertion;
};
export type AuthorIdentity =
  | {
      principal?: string;
      displayName?: string;
      driver?: string;
      actor?: unknown;
    }
  | null
  | undefined;

/** The longest actor id a stored writer keeps, in UTF-16 code units. It is
 * the bound the identity provider's id has where it enters
 * (worker/authsu-resource.ts). */
export const ACTOR_ID_LIMIT = 256;

/** `{ id }` for a usable actor, or undefined: the shape a stored writer holds.
 * Anything else, including an actor with other members, is not usable. */
export function actorOf(actor: unknown): PagesActor | undefined {
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return undefined;
  const record = actor as Record<string, unknown>;
  return Object.keys(record).length === 1 &&
    typeof record.id === "string" &&
    record.id.length > 0 &&
    record.id.length <= ACTOR_ID_LIMIT
    ? { id: record.id }
    : undefined;
}

/** The identity's actor, undefined when none is present, and a 401 for an
 * actor that is present but not `{ id }`. The (person, agent) pair is a hard
 * boundary: a credential that claims an agent and does not name a usable one
 * never degrades to the person, so the write is refused as an authentication
 * failure and nothing is stored. */
export function requireActor(identity: AuthorIdentity): PagesActor | undefined {
  if (!identity || identity.actor === undefined) return undefined;
  const actor = actorOf(identity.actor);
  if (!actor)
    throw Object.assign(new Error("The credential does not name a usable agent"), {
      status: 401,
      code: "actor_invalid",
    });
  return actor;
}

/**
 * The writer a stored record names: `{ principal, displayName, driver,
 * actor?, agent? }`. `identity` is the authenticated account (`principal`);
 * when the identity provider supplies a verified `actor` (`{ id }`), it is
 * stored and client-asserted `agent` labels are omitted. Otherwise, `agent` is
 * `{ name?, model? }`, what the writing client said about itself
 * (worker/client-provenance.ts), kept only when it says something. A comment
 * message's `author`, a source's `producer.by` and a host edit's writer record
 * (worker/host-writers.ts) are this value, so they never describe a writer
 * differently.
 */
export function authorOf(
  identity: AuthorIdentity,
  agent?: PagesAgentAssertion | null | undefined,
): StoredAuthor {
  const actor = requireActor(identity);
  return {
    principal: identity?.principal ?? "",
    displayName: identity?.displayName ?? "Collaborator",
    driver: identity?.driver ?? "Browser",
    ...(actor ? { actor } : agent && Object.keys(agent).length ? { agent: { ...agent } } : {}),
  };
}

/**
 * The longest attribution labels a stored writer keeps, in UTF-16 code units.
 * They are the bounds those values already have where they enter: an agent's
 * name and model (shared/client-provenance.ts), a driver label
 * (worker/auth.ts and worker/oauth-clients.ts), and a display name as the
 * Kilo exchange keeps it (worker/kilo-exchange.ts). The account principal is
 * the authenticated identity and is stored whole.
 */
export const WRITER_LIMITS = Object.freeze({
  displayName: 200,
  driver: 80,
  agentName: 80,
  agentModel: 120,
  agentIcon: 64,
});

/**
 * `by` with its display name cut to WRITER_LIMITS.displayName. A display name
 * comes from the identity provider, not from the request, so a long one is
 * cut as the Kilo exchange cuts one, never refused: refusing would lock the
 * account out of writing. Cutting never leaves half a surrogate pair. The
 * driver and agent labels are refused at the request's edge when over their
 * bounds.
 */
export function boundedWriter<T>(by: T): T {
  if (!by || typeof by !== "object" || Array.isArray(by)) return by;
  const record = by as Record<string, unknown>;
  if (typeof record.displayName !== "string") return by;
  let displayName = record.displayName.slice(0, WRITER_LIMITS.displayName);
  if (/[\ud800-\udbff]$/.test(displayName)) displayName = displayName.slice(0, -1);
  return { ...record, displayName } as T;
}
