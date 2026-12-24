import {
  normalizeInviteEmail,
  type AuthenticatedConnection,
  type ConnectionScope,
} from "@nteract/identity";
import {
  openServerSecret,
  readServerAppSession,
  sealServerSecret,
  serverOidcEnabled,
  type ServerSessionEnvironment,
} from "./oidc-session-store.ts";
import { sessionKeyring } from "./session-keyring.ts";

/** An optional public profile image issued by the named origin. */
export function issuerProfilePicture(
  origin: string | null | undefined,
  value: unknown,
): string | null {
  if (!origin || typeof value !== "string" || value.length > 2048 || !URL.canParse(value))
    return null;
  const url = new URL(value);
  const local =
    url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (url.protocol === "https:" || local) &&
    url.origin === origin &&
    !url.username &&
    !url.password &&
    url.href.length <= 2048
    ? url.href
    : null;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const v6 = host.slice(1, -1);
    return (
      v6 === "::1" ||
      v6 === "::" ||
      v6.startsWith("::ffff:") ||
      /^fe[89ab][0-9a-f]:/.test(v6) ||
      /^f[cd][0-9a-f]{2}:/.test(v6)
    );
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return false;
}

/** An optional public HTTPS profile image URL without embedded credentials. */
export function httpsProfilePicture(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 2048 || !URL.canParse(value))
    return null;
  const url = new URL(value);
  return url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !isPrivateOrLoopbackHost(url.hostname) &&
    url.href.length <= 2048
    ? url.href
    : null;
}

export interface AppSessionEnvironment extends ServerSessionEnvironment {
  NOTEBOOK_CLOUD_APP_SESSION_SECRET?: string;
}

export interface CloudAppSession {
  cacheKey: string;
  sealedAccountEmail?: string;
  avatarUrl?: string;
  displayName?: string;
  entitledPageLimit?: number;
  expiresAt: number;
  issuedAt: number;
  identityVerifiedAt?: number;
  verifiedEmailBinding?: string;
  verifiedEmailDomainBinding?: string;
  principal: string;
  principalNamespace: string;
  provider: "oidc";
}

interface CloudAppSessionPayload {
  display_name?: string;
  entitled_page_limit?: number;
  exp: number;
  iat: number;
  identity_verified_at?: number;
  verified_email_binding?: string;
  verified_email_domain_binding?: string;
  ns: string;
  principal: string;
  provider: "oidc";
  sid?: string;
  v: 1;
}

export const NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME = "__Host-nteract_cloud_app_session";
export const NOTEBOOK_CLOUD_APP_SESSION_DISPLAY_NAME_MAX_LENGTH = 128;
export const NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS = 6 * 60 * 60;
export const NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS = 6 * 60 * 60;
export const NOTEBOOK_CLOUD_APP_SESSION_SECRET_MIN_LENGTH = 32;
export const APP_SESSION_ACCOUNT_KEY_HEADER = "X-Nteract-Session-Account-Key";

const SESSION_SIGNING_ALGORITHM = { name: "HMAC", hash: "SHA-256" };

/** Throws `SessionKeyringError` when the keyring variable is malformed. */
export function appSessionConfigured(env: AppSessionEnvironment): boolean {
  return appSessionSecrets(env) !== null;
}

export async function createCloudAppSessionCookie(
  env: AppSessionEnvironment,
  identity: AuthenticatedConnection,
  nowSeconds = currentEpochSeconds(),
): Promise<string> {
  if (identity.metadata.provider !== "oidc") {
    throw new Error("app sessions require OIDC identity");
  }
  const displayName = appSessionDisplayName(identity.metadata.displayName);
  const entitledPageLimit = appSessionEntitledPageLimit(identity.metadata.entitledPageLimit);
  const payload: CloudAppSessionPayload = {
    v: 1,
    provider: "oidc",
    principal: identity.principal,
    ns: identity.metadata.principalNamespace,
    iat: nowSeconds,
    exp: nowSeconds + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS,
    sid: crypto.randomUUID(),
    ...(await verifiedEmailProof(env, identity, nowSeconds)),
    ...(displayName ? { display_name: displayName } : {}),
    ...(entitledPageLimit !== undefined ? { entitled_page_limit: entitledPageLimit } : {}),
  };
  const value = await signCloudAppSession(env, payload);
  return `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=${value}; Path=/; Max-Age=${NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export async function appSessionRenewalCookie(
  env: AppSessionEnvironment,
  session: CloudAppSession | null | undefined,
  nowSeconds = currentEpochSeconds(),
): Promise<string | null> {
  if (serverOidcEnabled(env)) return null;
  if (!session || session.expiresAt <= nowSeconds) {
    return null;
  }
  const remainingSeconds = session.expiresAt - nowSeconds;
  if (remainingSeconds >= NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2) {
    return null;
  }

  const payload: CloudAppSessionPayload = {
    v: 1,
    provider: "oidc",
    principal: session.principal,
    ns: session.principalNamespace,
    iat: nowSeconds,
    exp: nowSeconds + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS,
    sid: crypto.randomUUID(),
    // Cookie renewal extends notebook access, never the age of identity proof.
    ...(session.identityVerifiedAt !== undefined && session.verifiedEmailBinding
      ? {
          identity_verified_at: session.identityVerifiedAt,
          verified_email_binding: session.verifiedEmailBinding,
          ...(session.verifiedEmailDomainBinding && {
            verified_email_domain_binding: session.verifiedEmailDomainBinding,
          }),
        }
      : {}),
    ...(session.displayName ? { display_name: session.displayName } : {}),
    ...(appSessionEntitledPageLimit(session.entitledPageLimit) !== undefined
      ? { entitled_page_limit: session.entitledPageLimit }
      : {}),
  };
  const value = await signCloudAppSession(env, payload);
  return `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=${value}; Path=/; Max-Age=${NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCloudAppSessionCookie(): string {
  return `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export async function readCloudAppSession(
  env: AppSessionEnvironment,
  request: Request,
  nowSeconds = currentEpochSeconds(),
): Promise<CloudAppSession | null> {
  if (serverOidcEnabled(env)) return readServerAppSession(env, request, nowSeconds);
  const value = cookieValue(request.headers.get("Cookie"), NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME);
  if (!value) {
    return null;
  }

  const payload = await verifyCloudAppSession(env, value);
  if (!payload || payload.exp <= nowSeconds || payload.iat > nowSeconds + 60) {
    return null;
  }

  return {
    provider: payload.provider,
    cacheKey: await appSessionCacheKey(env, payload),
    principal: payload.principal,
    principalNamespace: payload.ns,
    issuedAt: payload.iat,
    expiresAt: payload.exp,
    ...(validIdentityProof(payload, nowSeconds)
      ? {
          identityVerifiedAt: payload.identity_verified_at,
          verifiedEmailBinding: payload.verified_email_binding,
          ...(payload.verified_email_domain_binding && {
            verifiedEmailDomainBinding: payload.verified_email_domain_binding,
          }),
        }
      : {}),
    ...(payload.display_name ? { displayName: payload.display_name } : {}),
    ...(appSessionEntitledPageLimit(payload.entitled_page_limit) !== undefined
      ? { entitledPageLimit: payload.entitled_page_limit }
      : {}),
  };
}

/** Server sessions project the same identity without putting tokens in cookies. */
export async function createServerAppSession(
  env: AppSessionEnvironment,
  identity: AuthenticatedConnection,
  cacheKey: string,
  expiresAt: number,
  nowSeconds: number,
  {
    retainAccountEmail = false,
    pictureOrigin,
    allowHttpsPicture = false,
  }: {
    retainAccountEmail?: boolean;
    pictureOrigin?: string | null;
    allowHttpsPicture?: boolean;
  } = {},
): Promise<CloudAppSession> {
  const avatarUrl = pictureOrigin
    ? issuerProfilePicture(pictureOrigin, identity.metadata.avatarUrl)
    : allowHttpsPicture
      ? httpsProfilePicture(identity.metadata.avatarUrl)
      : null;
  const proof = await verifiedEmailProof(env, identity, nowSeconds);
  const entitledPageLimit = appSessionEntitledPageLimit(identity.metadata.entitledPageLimit);
  return {
    provider: "oidc",
    cacheKey,
    ...(avatarUrl && { avatarUrl }),
    ...(retainAccountEmail && proof.verified_email_binding && identity.metadata.email
      ? {
          sealedAccountEmail: await sealServerSecret(
            env,
            identity.metadata.email.trim(),
            accountEmailBinding(cacheKey, identity.principal),
          ),
        }
      : {}),
    principal: identity.principal,
    principalNamespace: identity.metadata.principalNamespace,
    issuedAt: nowSeconds,
    expiresAt,
    ...(identity.metadata.displayName
      ? { displayName: appSessionDisplayName(identity.metadata.displayName) }
      : {}),
    ...(entitledPageLimit !== undefined ? { entitledPageLimit } : {}),
    ...(proof.identity_verified_at !== undefined
      ? {
          identityVerifiedAt: proof.identity_verified_at,
          verifiedEmailBinding: proof.verified_email_binding,
          verifiedEmailDomainBinding: proof.verified_email_domain_binding,
        }
      : {}),
  };
}

const accountEmailBinding = (cacheKey: string, principal: string) =>
  JSON.stringify(["account-menu-email", cacheKey, principal]);

/** For the signed-in person's own account menu. Older sessions have no address. */
export async function readServerAccountEmail(env: AppSessionEnvironment, session: CloudAppSession) {
  if (!session.sealedAccountEmail) return null;
  try {
    return await openServerSecret<string>(
      env,
      session.sealedAccountEmail,
      accountEmailBinding(session.cacheKey, session.principal),
    );
  } catch {
    // An unreadable display hint needn't interrupt a valid session.
    return null;
  }
}

/** Project session evidence; callers must still enforce notebook ACLs. */
export function appSessionConnectionIdentity(
  session: CloudAppSession,
  operator: string,
  scope: Exclude<ConnectionScope, "runtime_peer">,
): AuthenticatedConnection {
  return {
    principal: session.principal,
    operator,
    actorLabel: `${session.principal}/${operator}`,
    scope,
    metadata: {
      provider: "app-session",
      transport: "app-session-cookie",
      principalNamespace: session.principalNamespace,
      ...(session.displayName ? { displayName: session.displayName } : {}),
      ...(session.identityVerifiedAt !== undefined
        ? { identityVerifiedAt: session.identityVerifiedAt }
        : {}),
      ...(session.verifiedEmailDomainBinding
        ? { verifiedEmailDomainBinding: session.verifiedEmailDomainBinding }
        : {}),
      ...(session.verifiedEmailBinding
        ? { verifiedEmailBinding: session.verifiedEmailBinding }
        : {}),
      ...(appSessionEntitledPageLimit(session.entitledPageLimit) !== undefined
        ? { entitledPageLimit: session.entitledPageLimit }
        : {}),
    },
  };
}

/** Stronger proof for profile-sensitive features, independent of notebook session renewal. */
export async function appSessionHasFreshVerifiedEmail(
  env: AppSessionEnvironment,
  identity: AuthenticatedConnection,
  email: string,
  nowSeconds = currentEpochSeconds(),
): Promise<boolean> {
  const { identityVerifiedAt, verifiedEmailBinding } = identity.metadata;
  if (
    identity.metadata.provider !== "app-session" ||
    !Number.isSafeInteger(identityVerifiedAt) ||
    identityVerifiedAt === undefined ||
    identityVerifiedAt <= 0 ||
    identityVerifiedAt > nowSeconds ||
    nowSeconds - identityVerifiedAt >= NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS ||
    !verifiedEmailBinding
  )
    return false;
  try {
    const actual = base64UrlDecodeBytes(verifiedEmailBinding);
    return (
      actual !== null &&
      (await verifyHmac(
        env,
        verifiedEmailBindingMessage(identity, email, identityVerifiedAt),
        actual,
      ))
    );
  } catch {
    return false;
  }
}

/**
 * Verify an exact, lowercase ASCII domain against separately bound email evidence.
 * This proves verified email provenance only; it grants no organization membership
 * or notebook access. Callers must enforce their own authorization policy.
 */
export async function appSessionHasFreshVerifiedEmailDomain(
  env: AppSessionEnvironment,
  identity: AuthenticatedConnection,
  domain: string,
  nowSeconds = currentEpochSeconds(),
): Promise<boolean> {
  const { identityVerifiedAt, verifiedEmailDomainBinding } = identity.metadata;
  if (
    identity.metadata.provider !== "app-session" ||
    !Number.isSafeInteger(identityVerifiedAt) ||
    identityVerifiedAt === undefined ||
    identityVerifiedAt <= 0 ||
    identityVerifiedAt > nowSeconds ||
    nowSeconds - identityVerifiedAt >= NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS ||
    typeof verifiedEmailDomainBinding !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(verifiedEmailDomainBinding) ||
    typeof domain !== "string" ||
    !isNormalizedEmailDomain(domain)
  )
    return false;
  try {
    const actual = base64UrlDecodeBytes(verifiedEmailDomainBinding);
    return (
      actual !== null &&
      (await verifyHmac(
        env,
        verifiedEmailDomainBindingMessage(identity, domain, identityVerifiedAt),
        actual,
      ))
    );
  } catch {
    return false;
  }
}

function isNormalizedEmailDomain(domain: string): boolean {
  return (
    domain.length <= 253 &&
    domain === domain.trim() &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(domain)
  );
}

function verifiedEmailDomainBindingMessage(
  identity: AuthenticatedConnection,
  domain: string,
  verifiedAt: number,
): string {
  return JSON.stringify([
    "app-session-verified-email-domain:v1",
    "oidc",
    identity.metadata.principalNamespace,
    identity.principal,
    domain,
    verifiedAt,
  ]);
}

async function verifiedEmailProof(
  env: AppSessionEnvironment,
  identity: AuthenticatedConnection,
  nowSeconds: number,
): Promise<
  Pick<
    CloudAppSessionPayload,
    "identity_verified_at" | "verified_email_binding" | "verified_email_domain_binding"
  >
> {
  if (identity.metadata.emailVerified !== true || !identity.metadata.email) return {};
  let email: string;
  try {
    email = normalizeInviteEmail(identity.metadata.email);
  } catch {
    return {};
  }
  // Reject non-ASCII domains before lowercasing can fold Unicode into ASCII.
  // Keep exact-email normalization unchanged; domain evidence is a separate proof.
  const rawDomain = identity.metadata.email.trim().split("@")[1]!;
  const domain = rawDomain.toLowerCase();
  // oxlint-disable-next-line no-control-regex
  const canProveDomain = !/[^\x00-\x7f]/.test(rawDomain) && isNormalizedEmailDomain(domain);
  return {
    identity_verified_at: nowSeconds,
    verified_email_binding: base64UrlEncodeBytes(
      await hmacSha256(env, verifiedEmailBindingMessage(identity, email, nowSeconds)),
    ),
    ...(canProveDomain
      ? {
          verified_email_domain_binding: base64UrlEncodeBytes(
            await hmacSha256(env, verifiedEmailDomainBindingMessage(identity, domain, nowSeconds)),
          ),
        }
      : {}),
  };
}

function verifiedEmailBindingMessage(
  identity: AuthenticatedConnection,
  email: string,
  verifiedAt: number,
): string {
  return JSON.stringify([
    "app-session-verified-email:v1",
    "oidc",
    identity.metadata.principalNamespace,
    identity.principal,
    normalizeInviteEmail(email),
    verifiedAt,
  ]);
}

function validIdentityProof(payload: CloudAppSessionPayload, nowSeconds: number): boolean {
  return (
    Number.isSafeInteger(payload.identity_verified_at) &&
    payload.identity_verified_at !== undefined &&
    payload.identity_verified_at > 0 &&
    payload.identity_verified_at <= payload.iat &&
    payload.identity_verified_at <= nowSeconds &&
    typeof payload.verified_email_binding === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(payload.verified_email_binding)
  );
}

async function signCloudAppSession(
  env: AppSessionEnvironment,
  payload: CloudAppSessionPayload,
): Promise<string> {
  const encodedPayload = base64UrlEncodeString(JSON.stringify(payload));
  const signature = await hmacSha256(env, encodedPayload);
  return `${encodedPayload}.${base64UrlEncodeBytes(signature)}`;
}

async function appSessionCacheKey(
  env: AppSessionEnvironment,
  payload: CloudAppSessionPayload,
): Promise<string> {
  const signature = await hmacSha256(
    env,
    [
      "app-session-cache:v1",
      payload.provider,
      payload.ns,
      payload.principal,
      String(payload.iat),
      String(payload.exp),
      payload.sid ?? "",
    ].join(":"),
  );
  return base64UrlEncodeBytes(signature);
}

export async function appSessionAccountKey(
  env: AppSessionEnvironment,
  session: CloudAppSession,
  canonicalPrincipal = session.principal,
): Promise<string> {
  return base64UrlEncodeBytes(
    await hmacSha256(
      env,
      JSON.stringify([
        "app-session-account:v1",
        session.provider,
        session.principalNamespace,
        canonicalPrincipal,
      ]),
    ),
  );
}

async function verifyCloudAppSession(
  env: AppSessionEnvironment,
  value: string,
): Promise<CloudAppSessionPayload | null> {
  const [encodedPayload, encodedSignature, extra] = value.split(".");
  if (!encodedPayload || !encodedSignature || extra !== undefined) {
    return null;
  }

  const actual = base64UrlDecodeBytes(encodedSignature);
  if (!actual || !(await verifyHmac(env, encodedPayload, actual).catch(() => false))) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecodeString(encodedPayload));
  } catch {
    return null;
  }
  if (!isCloudAppSessionPayload(parsed)) {
    return null;
  }
  return parsed;
}

/**
 * Signs with the active key. Cache and account keys are signed this way too:
 * they change once when the active key changes, which only costs a cache miss
 * (the viewer's notebook list is scoped by `account_key`).
 */
async function hmacSha256(env: AppSessionEnvironment, value: string): Promise<Uint8Array> {
  const secrets = appSessionSecrets(env);
  if (!secrets) {
    throw new Error("app session signing is not configured");
  }
  return hmacWith(secrets[0]!, value);
}

/** True when `actual` is `value`'s HMAC under any configured key. */
async function verifyHmac(
  env: AppSessionEnvironment,
  value: string,
  actual: Uint8Array,
): Promise<boolean> {
  const secrets = appSessionSecrets(env);
  if (!secrets) {
    throw new Error("app session signing is not configured");
  }
  let matched = false;
  for (const secret of secrets) {
    // Check every key, so timing doesn't reveal which one signed the value.
    if (timingSafeBytesEqual(await hmacWith(secret, value), actual)) matched = true;
  }
  return matched;
}

async function hmacWith(secret: string, value: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    SESSION_SIGNING_ALGORITHM,
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    SESSION_SIGNING_ALGORITHM,
    key,
    new TextEncoder().encode(value),
  );
  return new Uint8Array(signature);
}

/**
 * Signing secrets, active first. The single configured secret is trimmed as
 * it always has been; keyring secrets are validated to have no whitespace.
 */
function appSessionSecrets(env: AppSessionEnvironment): string[] | null {
  const keyring = sessionKeyring(env);
  if (!keyring) return null;
  if (keyring.source === "secret") {
    const secret = keyring.active.secret.trim();
    return secret.length < NOTEBOOK_CLOUD_APP_SESSION_SECRET_MIN_LENGTH ? null : [secret];
  }
  return keyring.keys.map(({ secret }) => secret);
}

function appSessionDisplayName(value: string | undefined): string | undefined {
  return value?.slice(0, NOTEBOOK_CLOUD_APP_SESSION_DISPLAY_NAME_MAX_LENGTH);
}

function appSessionEntitledPageLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function cookieValue(header: string | null, name: string): string | null {
  if (!header) {
    return null;
  }
  for (const part of header.split(";")) {
    const [rawName, ...rawValue] = part.split("=");
    if (rawName?.trim() === name) {
      return rawValue.join("=").trim() || null;
    }
  }
  return null;
}

function isCloudAppSessionPayload(value: unknown): value is CloudAppSessionPayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const payload = value as Partial<CloudAppSessionPayload>;
  return (
    payload.v === 1 &&
    payload.provider === "oidc" &&
    typeof payload.principal === "string" &&
    typeof payload.ns === "string" &&
    Number.isFinite(payload.iat) &&
    Number.isFinite(payload.exp) &&
    (payload.sid === undefined || typeof payload.sid === "string") &&
    (payload.display_name === undefined || typeof payload.display_name === "string") &&
    (payload.entitled_page_limit === undefined ||
      appSessionEntitledPageLimit(payload.entitled_page_limit) !== undefined)
  );
}

function timingSafeBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.byteLength ^ right.byteLength;
  const length = Math.max(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

function base64UrlEncodeString(value: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecodeString(value: string): string {
  return new TextDecoder().decode(base64UrlDecodeBytes(value) ?? new Uint8Array());
}

function base64UrlDecodeBytes(value: string): Uint8Array | null {
  try {
    const padded = value
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(value.length + ((4 - (value.length % 4)) % 4), "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function currentEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
