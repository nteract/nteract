import { createSettledLookup } from "./settled-lookup.ts";

export type OidcSigningAlgorithm = "RS256" | "ML-DSA-65" | "ML-DSA-87";
export const DEFAULT_OIDC_SIGNING_ALGORITHM: OidcSigningAlgorithm = "RS256";
export const MAX_OIDC_JWT_LENGTH = 16 * 1024;

const SUPPORTED_OIDC_SIGNING_ALGORITHMS: ReadonlySet<string> = new Set<OidcSigningAlgorithm>([
  "RS256",
  "ML-DSA-65",
  "ML-DSA-87",
]);
// FIPS 204 public keys are rho (32 B) || t1 (1920 B for ML-DSA-65, 2560 B for
// ML-DSA-87); zero bytes encode cleanly as base64url 'A' characters for a
// zero-secret runtime capability probe.
const ML_DSA_PROBE_PUB: Record<Exclude<OidcSigningAlgorithm, "RS256">, string> = {
  "ML-DSA-65": "A".repeat(2603),
  "ML-DSA-87": "A".repeat(3456),
};
const JWKS_MISS_REFRESH_COOLDOWN_MS = 30_000;

interface OidcClient {
  issuer: string;
  clientId: string;
  jwksJson?: string;
  signingAlgorithms?: string;
}

interface JsonWebKeySet {
  keys?: JsonWebKey[];
}

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

export interface JwtPayload {
  aud?: string | string[];
  azp?: string;
  client_id?: string;
  email?: string;
  email_verified?: boolean;
  exp?: number;
  family_name?: string;
  given_name?: string;
  iat?: number;
  iss?: string;
  name?: string;
  nbf?: number;
  nonce?: string;
  picture?: string;
  preferred_username?: string;
  sub?: string;
  token_use?: string;
  ver?: string;
}

/** Claims returned only after signature, client binding, and login checks pass. */
export interface VerifiedOidcIdTokenClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  iat: number;
  exp: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
  picture?: string;
  extensionClaims?: Record<string, string>;
  numericExtensionClaims?: Record<string, number>;
}

export interface OidcIdTokenVerificationOptions {
  /** Required for initial login; always supply the nonce from its transaction. */
  nonce?: string;
  /** Refresh responses may omit nonce, but a returned nonce must still match. */
  allowMissingNonce?: boolean;
  /** On refresh, require the original authenticated subject without normalization. */
  subject?: string;
  /** Names of non-standard string claims to copy into the result when the
   * token carries them. Returned under `extensionClaims`. */
  extensionClaims?: readonly string[];
  /** Names of non-standard safe-integer claims to copy into the result when
   * the token carries them. Returned under `numericExtensionClaims`. */
  numericExtensionClaims?: readonly string[];
  nowSeconds?: number;
}

export const JWT_CLOCK_TOLERANCE_SECONDS = 60;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const OIDC_DOCUMENT_FETCH_TIMEOUT_MS = 10_000;
/** One discovery attempt: its fetch deadline plus slack for parsing. */
export const OIDC_DISCOVERY_ATTEMPT_MS = OIDC_DOCUMENT_FETCH_TIMEOUT_MS + 1_000;
/** One key-set attempt may also run discovery, so it covers both fetches. */
export const OIDC_JWKS_ATTEMPT_MS = 2 * OIDC_DOCUMENT_FETCH_TIMEOUT_MS + 1_000;
export const IDENTITY_SUBJECT_MAX_LENGTH = 256;
interface OidcMetadata {
  issuer: string;
  jwks_uri?: unknown;
  userinfo_endpoint?: unknown;
}
// Isolate-wide caches shared by every gateway request. They hold settled
// values only; see settled-lookup.ts for why and how requests wait.
const discoveryLookup = createSettledLookup<string, OidcMetadata>({
  attemptMs: OIDC_DISCOVERY_ATTEMPT_MS,
  waitMs: OIDC_DISCOVERY_ATTEMPT_MS,
  timeoutError: () => new AuthError("OIDC discovery timed out", 503),
});
const jwksLookup = createSettledLookup<string, JsonWebKeySet>({
  attemptMs: OIDC_JWKS_ATTEMPT_MS,
  waitMs: OIDC_JWKS_ATTEMPT_MS,
  timeoutError: () => new AuthError("OIDC JWKS fetch timed out", 503),
});
const jwksRefreshCooldown = new Map<string, number>();
const importedKeyCache = new WeakMap<JsonWebKey, Map<OidcSigningAlgorithm, CryptoKey>>();
const algorithmSupportCache = new Map<OidcSigningAlgorithm, boolean>();

function isOidcSigningAlgorithm(value: unknown): value is OidcSigningAlgorithm {
  return typeof value === "string" && SUPPORTED_OIDC_SIGNING_ALGORITHMS.has(value);
}

function errorName(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

function isUnsupportedAlgorithmError(error: unknown): boolean {
  const name = errorName(error);
  return name === "NotSupportedError" || name === "DataError";
}

/**
 * Parses a comma-separated OIDC signing algorithm allowlist. Unset defaults to
 * `RS256`; an empty or unknown entry fails closed with HTTP 503.
 */
export function parseOidcSigningAlgorithms(value: string | undefined): OidcSigningAlgorithm[] {
  if (value === undefined) return [DEFAULT_OIDC_SIGNING_ALGORITHM];
  const entries = value.split(",").map((alg) => alg.trim());
  const parsed: OidcSigningAlgorithm[] = [];
  for (const entry of entries) {
    if (!isOidcSigningAlgorithm(entry)) {
      throw new AuthError("OIDC signing algorithm configuration is invalid", 503);
    }
    if (!parsed.includes(entry)) parsed.push(entry);
  }
  return parsed;
}

/**
 * Verifies that this JavaScript runtime can import RFC 9964 AKP public JWKs for
 * every configured post-quantum signing algorithm. Results are cached per
 * isolate so callers can fail fast before spending single-use refresh tokens.
 */
export async function assertOidcSigningAlgorithmsSupported(
  algorithms: readonly OidcSigningAlgorithm[],
): Promise<void> {
  for (const alg of algorithms) {
    if (alg === "RS256") continue;
    const cached = algorithmSupportCache.get(alg);
    if (cached === true) continue;
    if (cached === false) {
      throw new AuthError("OIDC signing algorithm is unavailable in this runtime", 503);
    }
    try {
      await crypto.subtle.importKey(
        "jwk",
        { kty: "AKP", alg, pub: ML_DSA_PROBE_PUB[alg] } as JsonWebKey,
        alg,
        false,
        ["verify"],
      );
      algorithmSupportCache.set(alg, true);
    } catch (error) {
      if (isUnsupportedAlgorithmError(error)) {
        algorithmSupportCache.set(alg, false);
        throw new AuthError("OIDC signing algorithm is unavailable in this runtime", 503);
      }
      throw error;
    }
  }
}

/** Clears cached runtime algorithm-support probe results (for unit tests). */
export function resetOidcSigningAlgorithmSupportCache(): void {
  algorithmSupportCache.clear();
}
export class AuthError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
    this.name = "AuthError";
  }
}

/**
 * ID tokens bind login to this OAuth client, independently of the resource
 * audiences accepted by bearer authentication. Never use unverified JWT decode
 * output to create an app session.
 */
export async function verifyOidcIdTokenClaims(
  config: OidcClient,
  token: string,
  options: OidcIdTokenVerificationOptions = {},
): Promise<VerifiedOidcIdTokenClaims> {
  const payload = await verifyOidcJwtSignature(token, config);
  const reject = (claim: string): never => {
    throw new AuthError(`OIDC ID token ${claim} is invalid`, 401);
  };

  if (payload.iss !== config.issuer) reject("issuer");
  if (payload.token_use === "access" || payload.token_use === "refresh") reject("token use");
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (
    !audiences.length ||
    !audiences.every((audience) => typeof audience === "string" && audience.length > 0) ||
    !audiences.includes(config.clientId)
  )
    reject("audience");
  if ((audiences.length > 1 || payload.azp !== undefined) && payload.azp !== config.clientId)
    reject("authorized party");
  if (
    typeof payload.sub !== "string" ||
    !payload.sub.trim() ||
    payload.sub.length > IDENTITY_SUBJECT_MAX_LENGTH ||
    (options.subject !== undefined && payload.sub !== options.subject)
  )
    reject("subject");

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    typeof payload.iat !== "number" ||
    !Number.isSafeInteger(payload.iat) ||
    payload.iat <= 0 ||
    payload.iat > now + JWT_CLOCK_TOLERANCE_SECONDS
  )
    reject("issued-at time");
  if (
    typeof payload.exp !== "number" ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp <= now - JWT_CLOCK_TOLERANCE_SECONDS ||
    payload.exp <= payload.iat!
  )
    reject("expiry");
  if (
    payload.nbf !== undefined &&
    (!Number.isSafeInteger(payload.nbf) || payload.nbf > now + JWT_CLOCK_TOLERANCE_SECONDS)
  )
    reject("not-before time");
  if (options.nonce !== undefined && !options.nonce) reject("expected nonce");
  if (
    payload.nonce !== undefined
      ? typeof payload.nonce !== "string" || !payload.nonce || payload.nonce !== options.nonce
      : options.nonce !== undefined && options.allowMissingNonce !== true
  )
    reject("nonce");

  const claims: VerifiedOidcIdTokenClaims = {
    iss: config.issuer,
    aud: Array.isArray(payload.aud) ? [...payload.aud] : payload.aud!,
    sub: payload.sub!,
    iat: payload.iat!,
    exp: payload.exp!,
    ...(payload.nonce !== undefined ? { nonce: payload.nonce } : {}),
  };
  for (const key of [
    "email",
    "name",
    "given_name",
    "family_name",
    "preferred_username",
    "picture",
  ] as const) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) claims[key] = value;
  }
  if (claims.email && typeof payload.email_verified === "boolean") {
    claims.email_verified = payload.email_verified;
  }
  if (options.extensionClaims) {
    const fields = payload as Record<string, unknown>;
    claims.extensionClaims = Object.fromEntries(
      options.extensionClaims.flatMap((key) => {
        const value = fields[key];
        return Object.hasOwn(fields, key) && typeof value === "string" && value.trim()
          ? [[key, value]]
          : [];
      }),
    );
  }
  if (options.numericExtensionClaims) {
    const fields = payload as Record<string, unknown>;
    claims.numericExtensionClaims = Object.fromEntries(
      options.numericExtensionClaims.flatMap((key) => {
        const value = fields[key];
        return Object.hasOwn(fields, key) &&
          typeof value === "number" &&
          Number.isSafeInteger(value)
          ? [[key, value]]
          : [];
      }),
    );
  }
  return claims;
}

export async function verifyOidcJwtSignature(
  token: string,
  config: OidcClient,
): Promise<JwtPayload> {
  const allowed = parseOidcSigningAlgorithms(config.signingAlgorithms);
  const { header, payload, signingInput, signature } = decodeJwt(token, "OIDC");
  const alg = header.alg;
  if (!isOidcSigningAlgorithm(alg) || !allowed.includes(alg)) {
    throw new AuthError("OIDC token signing algorithm is not allowed", 401);
  }
  await assertOidcSigningAlgorithmsSupported([alg]);

  const jwks = await loadOidcJwks(config);
  let keys = selectJwks(jwks, header, alg);
  if (keys.length === 0 && !config.jwksJson?.trim()) {
    const now = Date.now();
    const lastRefresh = jwksRefreshCooldown.get(config.issuer) ?? 0;
    if (now - lastRefresh >= JWKS_MISS_REFRESH_COOLDOWN_MS) {
      jwksRefreshCooldown.set(config.issuer, now);
      // Fetch before evicting so a transient JWKS outage on an unknown `kid`
      // never drops a healthy cached key set.
      let fresh: JsonWebKeySet | null = null;
      try {
        fresh = await fetchRemoteOidcJwks(config.issuer);
      } catch {
        // Leave the existing cache intact and fail this token with key-not-found.
      }
      if (fresh) {
        keys = selectJwks(fresh, header, alg);
        jwksLookup.evict(config.issuer, jwks);
        try {
          await jwksLookup.get(config.issuer, async (_signal, startedAt) => ({
            value: fresh,
            expiresAt: startedAt + JWKS_CACHE_TTL_MS,
          }));
        } catch {
          // Another caller populated or timed out; still verify with `fresh`.
        }
      }
    }
  }
  if (keys.length === 0) {
    throw new AuthError("OIDC signing key was not found", 401);
  }
  const verified = await verifyWithAnySigningKey(keys, alg, signingInput, signature);
  if (!verified) {
    throw new AuthError("OIDC token signature is invalid", 401);
  }

  return payload;
}

function decodeJwt(
  token: string,
  label: "OIDC",
): {
  header: JwtHeader;
  payload: JwtPayload;
  signingInput: string;
  signature: Uint8Array<ArrayBuffer>;
} {
  if (token.length > MAX_OIDC_JWT_LENGTH) {
    throw new AuthError(`${label} token exceeds maximum length`, 401);
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new AuthError(`${label} token must be a JWT`, 401);
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new AuthError(`${label} token must be a JWT`, 401);
  }

  return {
    header: decodeBase64UrlJson<JwtHeader>(encodedHeader, label),
    payload: decodeBase64UrlJson<JwtPayload>(encodedPayload, label),
    signingInput: `${encodedHeader}.${encodedPayload}`,
    signature: decodeBase64UrlBytes(encodedSignature),
  };
}

async function fetchRemoteOidcJwks(issuer: string): Promise<JsonWebKeySet> {
  const document = await loadOidcMetadata(issuer);
  try {
    const jwksUrl = oidcJwksUrl(document.jwks_uri, issuer);
    return parseJwks(await fetchOidcDocument(jwksUrl, "JWKS"), "OIDC");
  } catch (error) {
    // The key URL came from this document; rediscover on the next attempt.
    discoveryLookup.evict(issuer, document);
    throw error;
  }
}

async function loadOidcJwks(config: OidcClient): Promise<JsonWebKeySet> {
  if (config.jwksJson?.trim()) {
    return parseJwks(config.jwksJson, "OIDC");
  }

  // Both JWT verification and optional UserInfo enrichment share discovery.
  return jwksLookup.get(config.issuer, async (_signal, startedAt) => ({
    value: await fetchRemoteOidcJwks(config.issuer),
    expiresAt: startedAt + JWKS_CACHE_TTL_MS,
  }));
}

export function loadOidcMetadata(issuer: string): Promise<OidcMetadata> {
  return discoveryLookup.get(issuer, async (_signal, startedAt) => ({
    value: await discoverOidcMetadata(issuer),
    expiresAt: startedAt + JWKS_CACHE_TTL_MS,
  }));
}

/** Discard only the metadata a consumer found unusable. */
export function evictOidcMetadata(issuer: string, metadata: OidcMetadata) {
  discoveryLookup.evict(issuer, metadata);
}

async function discoverOidcMetadata(issuer: string): Promise<OidcMetadata> {
  const discovery = await fetchOidcDocument(
    `${issuer}/.well-known/openid-configuration`,
    "discovery",
  );
  let metadata: OidcMetadata | null;
  try {
    metadata = JSON.parse(discovery);
  } catch {
    throw new AuthError("OIDC discovery document is invalid", 503);
  }
  if (!metadata || metadata.issuer !== issuer) {
    throw new AuthError("OIDC discovery issuer is invalid", 503);
  }
  return metadata;
}

function oidcJwksUrl(value: unknown, issuer: string): string {
  let url: URL;
  try {
    if (typeof value !== "string") throw new Error("missing URL");
    url = new URL(value);
  } catch {
    throw new AuthError("OIDC discovery JWKS URL is invalid", 503);
  }
  const issuerUrl = new URL(issuer);
  const localHttp =
    issuerUrl.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(issuerUrl.hostname) &&
    url.origin === issuerUrl.origin;
  if ((url.protocol !== "https:" && !localHttp) || url.username || url.password || url.hash) {
    throw new AuthError(
      "OIDC discovery JWKS URL must use https without credentials or fragments",
      503,
    );
  }
  return url.href;
}

async function fetchOidcDocument(url: string, label: "discovery" | "JWKS"): Promise<string> {
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "nteract-notebook-cloud/1.0",
      },
      // Reject redirects explicitly instead of trusting a new destination.
      redirect: "manual",
      signal: AbortSignal.timeout(OIDC_DOCUMENT_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new AuthError(`OIDC ${label} fetch failed: ${response.status}`, 503);
    }
    return await response.text();
  } catch (error) {
    if (error instanceof AuthError) throw error;
    throw new AuthError(`OIDC ${label} fetch failed`, 503);
  }
}

function parseJwks(value: string, label: "OIDC"): JsonWebKeySet {
  try {
    const parsed = JSON.parse(value) as JsonWebKeySet;
    if (!Array.isArray(parsed.keys)) {
      throw new Error("JWKS keys must be an array");
    }
    return parsed;
  } catch (error) {
    throw new AuthError(`${label} JWKS is invalid: ${String(error)}`, 503);
  }
}

function selectJwks(
  jwks: JsonWebKeySet,
  header: JwtHeader,
  alg: OidcSigningAlgorithm,
): JsonWebKey[] {
  const keys = jwks.keys ?? [];
  const candidates = keys.filter((key) => {
    if (!key || typeof key !== "object") return false;
    if (alg === "ML-DSA-65" || alg === "ML-DSA-87") {
      // RFC 9964 requires an algorithm-bound AKP public key with a non-empty `pub` and no `priv`.
      const akp = key as JsonWebKey & { pub?: unknown };
      if (
        key.kty !== "AKP" ||
        key.alg !== alg ||
        typeof akp.pub !== "string" ||
        akp.pub.length === 0 ||
        "priv" in key
      ) {
        return false;
      }
    } else if (key.kty !== "RSA" || (key.alg !== undefined && key.alg !== alg) || "d" in key) {
      return false;
    }
    if (key.use && key.use !== "sig") return false;
    if (key.key_ops && !key.key_ops.includes("verify")) return false;
    if (header.kid && (key as JsonWebKey & { kid?: string }).kid !== header.kid) return false;
    return true;
  });

  // Require `kid` when multiple ML-DSA keys match so an unauthenticated bearer
  // cannot force verification across every key in a rotated JWKS.
  if (alg !== "RS256" && !header.kid && candidates.length > 1) {
    throw new AuthError("OIDC signing key identifier is required", 401);
  }
  return candidates;
}

async function importSigningKey(key: JsonWebKey, alg: OidcSigningAlgorithm): Promise<CryptoKey> {
  const byAlg = importedKeyCache.get(key);
  const cached = byAlg?.get(alg);
  if (cached) return cached;
  const algorithm = alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } : alg;
  const cryptoKey = await crypto.subtle.importKey("jwk", key, algorithm, false, ["verify"]);
  const next = byAlg ?? new Map<OidcSigningAlgorithm, CryptoKey>();
  next.set(alg, cryptoKey);
  if (!byAlg) importedKeyCache.set(key, next);
  return cryptoKey;
}

async function verifyWithAnySigningKey(
  keys: JsonWebKey[],
  alg: OidcSigningAlgorithm,
  signingInput: string,
  signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const algorithm = alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } : alg;
  const encodedInput = new TextEncoder().encode(signingInput);
  for (const key of keys) {
    try {
      const cryptoKey = await importSigningKey(key, alg);
      if (await crypto.subtle.verify(algorithm, cryptoKey, signature, encodedInput)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export function decodeBase64Url(value: string): string | undefined {
  if (value.length === 0) return undefined;

  try {
    const bytes = decodeBase64UrlBytes(value);
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

function decodeBase64UrlJson<T>(value: string, label: "OIDC"): T {
  const decoded = decodeBase64Url(value);
  if (!decoded) {
    throw new AuthError(`${label} token contains invalid base64url JSON`, 401);
  }
  try {
    return JSON.parse(decoded) as T;
  } catch (error) {
    throw new AuthError(`${label} token contains invalid JSON: ${String(error)}`, 401);
  }
}

function decodeBase64UrlBytes(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
