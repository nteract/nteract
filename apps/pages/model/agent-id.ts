import { ACTOR_ID_LIMIT } from "./author.ts";

export const IDENTITY_PROVIDER = Object.freeze({
  AUTHSU: "authsu",
  KILO: "kilo",
  TAILSCALE: "tailscale",
  OIDC: "oidc",
  ANACONDA: "anaconda",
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
