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

export const IDENTITY_PROVIDER = Object.freeze({
  AUTHSU: "authsu",
  KILO: "kilo",
  TAILSCALE: "tailscale",
  OIDC: "oidc",
  CIMD: "cimd",
} as const);

export type IdentityProvider = (typeof IDENTITY_PROVIDER)[keyof typeof IDENTITY_PROVIDER];

const KNOWN_PROVIDERS: ReadonlySet<string> = new Set(Object.values(IDENTITY_PROVIDER));
const CANONICAL_AGENT_ID = /^agent:([a-z]+):([^:]+)$/;

/**
 * Canonical provider-qualified agent id: `agent:<provider>:<encodedRawId>`.
 * Rejects empty raw ids and encoded ids longer than `ACTOR_ID_LIMIT`.
 */
export function canonicalAgentId(provider: IdentityProvider, rawId: string): string {
  if (!KNOWN_PROVIDERS.has(provider)) {
    throw new RangeError(`Unknown identity provider: ${String(provider)}`);
  }
  if (typeof rawId !== "string" || rawId.length === 0) {
    throw new RangeError("Agent id must be a non-empty string");
  }
  const encoded = encodeURIComponent(rawId);
  const canonical = `agent:${provider}:${encoded}`;
  if (canonical.length > ACTOR_ID_LIMIT) {
    throw new RangeError(`Canonical agent id exceeds ${ACTOR_ID_LIMIT} code units`);
  }
  return canonical;
}

/**
 * Parses a canonical `agent:<provider>:<encodedId>` string into its provider
 * and decoded raw id, or null if the input does not match the canonical form.
 */
export function parseAgentId(value: string): { provider: IdentityProvider; id: string } | null {
  if (typeof value !== "string") return null;
  const match = CANONICAL_AGENT_ID.exec(value);
  if (!match) return null;
  const [, provider, encoded] = match;
  if (!KNOWN_PROVIDERS.has(provider)) return null;
  let id: string;
  try {
    id = decodeURIComponent(encoded);
    if (id.length === 0 || encodeURIComponent(id) !== encoded) return null;
  } catch {
    return null;
  }
  return { provider: provider as IdentityProvider, id };
}

/**
 * Normalizes a canonical or legacy bare agent id to canonical form. Already
 * canonical ids are returned unchanged. If encoding a legacy id would exceed
 * `ACTOR_ID_LIMIT`, the raw id is returned unchanged.
 */
export function normalizeAgentId(
  raw: string,
  legacyProvider: IdentityProvider = IDENTITY_PROVIDER.AUTHSU,
): string {
  if (parseAgentId(raw) !== null) return raw;
  if (typeof raw !== "string" || raw.length === 0) return raw;
  try {
    return canonicalAgentId(legacyProvider, raw);
  } catch {
    return raw;
  }
}

/**
 * Decoded raw agent id for display fallback so UI labels never leak the
 * `agent:<provider>:` prefix.
 */
export function agentShortId(actorId: string): string {
  const parsed = parseAgentId(actorId);
  return parsed ? parsed.id : actorId;
}
