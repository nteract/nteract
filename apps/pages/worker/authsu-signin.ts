/** Browser sign-in with an authsu account: OAuth 2.1 authorization code with
 * PKCE, Pages as a public client identified by a client metadata document.
 *
 * `GET /api/auth/login` stores a one-time transaction (the PKCE verifier, the
 * nonce and where the person was going) under a new `state`, sets an HttpOnly
 * cookie that binds the sign-in to this browser, and sends the browser to
 * authsu's authorize endpoint. authsu signs the person in with a passkey and
 * sends the browser back to `/oidc` with a code and the same `state`.
 *
 * The callback takes the stored row, trades the code for tokens at authsu's
 * token endpoint, checks the ID token's signature, issuer, audience, nonce
 * and subject against authsu's published keys, and starts a Pages session. A
 * session is created only if the callback carries the cookie the sign-in
 * started with, so a callback opened in another browser signs nobody in.
 *
 * Pages names its own origin as the RFC 8707 `resource` on the authorize
 * request and on the code and refresh exchanges, and asks only for scopes the
 * app resource defines (authsu-config.ts). authsu binds the grant to that
 * resource, so a token for it is of no use at authsu's own API. For the
 * organization directory, Pages trades the access token each code or refresh
 * response brings for a five-minute token for authsu's API (RFC 8693, as the
 * app client with `PAGES_AUTHSU_CLIENT_SECRET`; authsu-directory.ts) and seals
 * that. The user's access token is used once and not kept.
 *
 * Pages seals the refresh token in the session row. The session renews by
 * exchanging the refresh token; authsu rotates it on every exchange, so a
 * renewal whose answer was lost can't be repeated, and authsu ending the grant
 * (a revoked Pages agent or account) ends the session here at its next renewal.
 *
 * authsu reports an address but doesn't verify it, so the identity carries
 * the address without a verification proof (authsu-config.ts). */
import {
  assertOidcSigningAlgorithmsSupported,
  createServerSession,
  issuerProfilePicture,
  evictOidcMetadata,
  parseOidcSigningAlgorithms,
  loadOidcMetadata,
  ServerSessionGrantRejected,
  verifyOidcIdTokenClaims,
  cookieValue,
  openServerSecret,
  randomSecret,
  readServerAppSession,
  sealServerSecret,
  secretHash,
} from "@nteract/session";
import { recordAuthsuProfilePicture } from "./authsu-profile-pictures.ts";
import { PROFILE_NAMESPACE, upsertProfile } from "./profiles-store.ts";
import { browserSessionOptions } from "./browser-account.ts";
import { recordOidcEvent } from "./auth-events.ts";
import { migrateSchema } from "./catalog-index.ts";
import { isolateSetup } from "./isolate-setup.ts";
import {
  AUTHSU_CLIENT_PATH,
  AUTHSU_PAGE_LIMIT_CLAIM,
  AUTHSU_SCOPE,
  authsuClientDocument,
  authsuIdentity,
  authsuPageLimit,
  authsuSignIn,
} from "./authsu-config.ts";
import {
  authsuFetch,
  discardBody,
  readLimited,
  AuthsuUnavailable,
  AuthsuProtocolError,
} from "./authsu-http.ts";
import { html } from "./oauth.ts";
import { safeReturnTo } from "./http-safety.ts";
import {
  AUTHSU_ORGANIZATION_CLAIM,
  authsuOrganizationId,
  exchangeDirectoryCredential,
} from "./authsu-directory.ts";
import {
  organizationDirectory,
  recordOrganizationMemberships,
} from "./organization-memberships.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type AuthenticatedConnection = import("@nteract/identity").AuthenticatedConnection;
export type ProviderSessionEnvironment = import("@nteract/session").ProviderSessionEnvironment;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;
export type SessionKeyringEnvironment = import("@nteract/session").SessionKeyringEnvironment;
export type ServerSessionProvider = import("@nteract/session").ServerSessionProvider;
export type AuthsuSignInConfig = import("./authsu-config.ts").AuthsuSignInConfig;
export type AuthsuClaims = import("./authsu-config.ts").AuthsuClaims;
export type BatchD1Database = PagesD1Database & { batch: NonNullable<PagesD1Database["batch"]> };
export type ClientBinding = { clientId: string; resource: string; namespace: string };
export type AuthsuLoginTransaction = {
  issuer: string;
  client: ClientBinding;
  verifier: string;
  nonce: string;
  returnTo: string;
};
export type AuthsuTokenResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  id_token?: string;
  scope?: string;
};
export type LoginTransactionRow = {
  binding_hash: string;
  sealed: string;
  expires_at: number;
};

const BINDING_COOKIE_PREFIX = "__Host-pages_authsu_login";
const STATE_BINDING_PREFIX = "state:";
const LOGIN_PATH = "/api/auth/login";
const CALLBACK_PATH = "/oidc";
// How long a person has to get through authsu's sign-in page.
const LOGIN_SECONDS = 600;
const INLINE_CLEANUP_LIMIT = 100;
const MAX_CODE_LENGTH = 2048;
// The shape `randomSecret` gives a state and a binding.
const SECRET = /^[A-Za-z0-9_-]{43}$/;

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "login_transactions",
    statements: Object.freeze([
      // Normative in D1: the only copy of a sign-in in flight. It holds hashes
      // and one sealed blob, lives LOGIN_SECONDS, and is deleted when taken.
      `CREATE TABLE IF NOT EXISTS authsu_login_transactions (
        state_hash TEXT PRIMARY KEY,
        binding_hash TEXT NOT NULL,
        sealed TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "login_transactions_expiry_index",
    statements: Object.freeze([
      "CREATE INDEX IF NOT EXISTS authsu_login_transactions_expiry ON authsu_login_transactions(expires_at)",
    ]),
  }),
]);
const ready = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, { table: "authsu_login_schema", migrations: MIGRATIONS }),
);

/**
 * Deletes at most `limit` expired login transactions. `now` is in seconds, like expires_at.
 */
export async function deleteExpiredAuthsuLoginTransactions(
  env: PagesEnv,
  { now, limit }: { now: number; limit: number },
): Promise<number> {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid sign-in cleanup time");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid sign-in cleanup limit");
  const db = env.DB as PagesD1Database | undefined;
  if (!db) throw new Error("Authsu sign-in cleanup requires database storage");
  await ready(db);
  const result = await db
    .prepare(
      `DELETE FROM authsu_login_transactions WHERE state_hash IN
    (SELECT state_hash FROM authsu_login_transactions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    )
    .bind(now, limit)
    .run();
  const changes = result.meta?.changes;
  return typeof changes === "number" ? changes : 0;
}

/** authsu refused the code or the refresh token: the grant is over. */
class AuthsuGrantRefused extends Error {}

const noStore = (response: Response): Response => {
  response.headers.set("Cache-Control", "no-store");
  return response;
};

// The public client, resource, and principal namespace together determine which
// Pages account a grant may renew. Store them inside the sealed record.

function clientBinding(config: AuthsuSignInConfig): ClientBinding {
  return { clientId: config.clientId, resource: config.resource, namespace: config.namespace };
}

function sameClient(binding: unknown, config: AuthsuSignInConfig): boolean {
  if (!binding || typeof binding !== "object") return false;
  const candidate = binding as Partial<ClientBinding>;
  return (
    candidate.clientId === config.clientId &&
    candidate.resource === config.resource &&
    candidate.namespace === config.namespace
  );
}

function bindingOf(request: Request, name: string): string | null {
  const value = cookieValue(request, name);
  return value && SECRET.test(value) ? value : null;
}

const hasCookie = (request: Request, name: string): boolean =>
  (request.headers.get("cookie") ?? "")
    .split(";")
    .some((part) => part.trim().startsWith(`${name}=`));

// Keep the __Host- prefix: browsers require Secure, Path=/ and no Domain,
// so a sibling subdomain cannot set a binding on behalf of Pages.

const bindingCookie = (name: string, value: string, maxAge: number): string =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

const transactionCookie = (stateHash: string): string => `${BINDING_COOKIE_PREFIX}_${stateHash}`;

/**
 * authsu's authorize and token endpoints, from its discovery document. Both
 * must be on the issuer's own origin. Uses `@nteract/session`'s isolate-wide
 * settled discovery cache when fetching with the default `fetch`.
 */
export async function authsuEndpoints(
  config: Pick<AuthsuSignInConfig, "issuer">,
  fetcher: typeof fetch = fetch,
): Promise<{ authorization: string; token: string }> {
  let document: Record<string, unknown> | null;
  let cached = false;
  if (fetcher === fetch) {
    try {
      document = (await loadOidcMetadata(config.issuer)) as unknown as Record<string, unknown>;
      cached = true;
    } catch (error) {
      // Matches the AuthError message contract thrown by `@nteract/session`'s loadOidcMetadata.
      const message = error instanceof Error ? error.message : "";
      const status = /^OIDC discovery fetch failed: (\d+)$/.exec(message)?.[1];
      if (status) {
        const code = Number(status);
        if (code === 429 || code >= 500) throw new AuthsuUnavailable(code);
        throw new AuthsuProtocolError();
      }
      if (
        /^OIDC discovery document is invalid$/.test(message) ||
        /^OIDC discovery issuer is invalid$/.test(message)
      )
        throw new AuthsuProtocolError();
      throw new AuthsuUnavailable();
    }
  } else {
    const response = await authsuFetch(
      fetcher,
      `${config.issuer}/.well-known/openid-configuration`,
    );
    if (response.status === 429 || response.status >= 500) {
      await discardBody(response);
      throw new AuthsuUnavailable(response.status);
    }
    if (!response.ok) {
      await discardBody(response);
      throw new AuthsuProtocolError();
    }
    try {
      const parsed = JSON.parse(await readLimited(response));
      document = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch (error) {
      if (error instanceof AuthsuUnavailable) throw error;
      throw new AuthsuProtocolError();
    }
  }

  const fail = (): never => {
    if (cached)
      evictOidcMetadata(
        config.issuer,
        document as unknown as Parameters<typeof evictOidcMetadata>[1],
      );
    throw new AuthsuProtocolError();
  };

  const endpoint = (name: string): string => {
    const raw = document?.[name];
    if (typeof raw !== "string") return fail();
    let url;
    try {
      url = new URL(raw);
    } catch {
      return fail();
    }
    if (url.origin !== config.issuer || url.username || url.password || url.hash) return fail();
    return url.href;
  };
  if (document?.issuer !== config.issuer) fail();
  return {
    authorization: endpoint("authorization_endpoint"),
    token: endpoint("token_endpoint"),
  };
}

/**
 * Posts a grant to authsu's token endpoint and returns its answer, or throws
 * what the failure means: `AuthsuGrantRefused` for `invalid_grant` (the code
 * or refresh token is over), `AuthsuUnavailable` for a failure signing in
 * again may clear, and `AuthsuProtocolError` for anything else.
 */
async function exchange(
  fetcher: typeof fetch,
  endpoint: string,
  params: URLSearchParams,
): Promise<AuthsuTokenResponse> {
  const response = await authsuFetch(fetcher, endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  if (response.status === 429 || response.status >= 500) {
    await discardBody(response);
    throw new AuthsuUnavailable(response.status);
  }

  let value: Record<string, unknown> | null;
  try {
    const parsed = JSON.parse(await readLimited(response));
    value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch (error) {
    if (error instanceof AuthsuUnavailable) throw error;
    throw new AuthsuProtocolError();
  }
  if (!response.ok) {
    if (value?.error === "invalid_grant") throw new AuthsuGrantRefused();
    // invalid_target and invalid_scope mean Pages asked for the wrong audience
    // or scope: a deployment fault that signing in again cannot clear.
    throw new AuthsuProtocolError();
  }
  if (
    !value ||
    typeof value.access_token !== "string" ||
    String(value.token_type).toLowerCase() !== "bearer" ||
    typeof value.expires_in !== "number" ||
    !Number.isSafeInteger(value.expires_in) ||
    value.expires_in <= 0 ||
    (value.id_token !== undefined && (typeof value.id_token !== "string" || !value.id_token.trim()))
  )
    throw new AuthsuProtocolError();
  // authsu rotates on every successful exchange. After a refresh the old
  // credential is spent, even if a malformed success omits its replacement.
  if (typeof value.refresh_token !== "string" || !value.refresh_token.trim()) {
    if (params.get("grant_type") === "refresh_token") throw new AuthsuGrantRefused();
    throw new AuthsuProtocolError();
  }
  return value as AuthsuTokenResponse;
}

/**
 * `GET /api/auth/login`: stores the transaction under a new `state` and sends
 * the browser to authsu. Each login gets its own binding cookie, including
 * overlapping starts before either response reaches the browser.
 */
async function beginLogin(
  request: Request,
  env: PagesEnv,
  config: AuthsuSignInConfig,
  fetcher: typeof fetch,
): Promise<Response> {
  const supplied = request.headers.get("origin");
  if (
    (supplied && supplied !== config.origin) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return noStore(new Response("Start sign-in from this Pages site.", { status: 403 }));
  try {
    await assertOidcSigningAlgorithmsSupported(
      parseOidcSigningAlgorithms(config.signingAlgorithms),
    );
  } catch {
    return signInFailed(503, "signing_algorithm_unavailable");
  }
  let endpoints;
  try {
    endpoints = await authsuEndpoints(config, fetcher);
  } catch (error) {
    return signInFailed(error instanceof AuthsuUnavailable ? 503 : 502, "discovery_failed");
  }
  const state = randomSecret();
  const binding = randomSecret();

  const transaction: AuthsuLoginTransaction = {
    issuer: config.issuer,
    client: clientBinding(config),
    verifier: randomSecret(),
    nonce: randomSecret(),
    returnTo: safeReturnTo(new URL(request.url).searchParams.get("return_to"), config.origin),
  };
  const stateHash = await secretHash(state);
  const now = Math.floor(Date.now() / 1000);
  const db = env.DB as BatchD1Database;
  const keyringEnv = env as unknown as SessionKeyringEnvironment;
  await db.batch([
    db
      .prepare(
        `DELETE FROM authsu_login_transactions WHERE state_hash IN
      (SELECT state_hash FROM authsu_login_transactions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
      )
      .bind(now, INLINE_CLEANUP_LIMIT),
    db
      .prepare(
        "INSERT INTO authsu_login_transactions (state_hash, binding_hash, sealed, expires_at) VALUES (?, ?, ?, ?)",
      )
      .bind(
        stateHash,
        STATE_BINDING_PREFIX + (await secretHash(binding)),
        await sealServerSecret(keyringEnv, transaction, `authsu-login:${stateHash}`),
        now + LOGIN_SECONDS,
      ),
  ]);
  const url = new URL(endpoints.authorization);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.callback,
    scope: AUTHSU_SCOPE,
    resource: config.resource,
    state,
    nonce: transaction.nonce,
    code_challenge_method: "S256",
    code_challenge: await secretHash(transaction.verifier),
  }).toString();
  const headers = new Headers({
    Location: url.href,
    "Set-Cookie": bindingCookie(transactionCookie(stateHash), binding, LOGIN_SECONDS),
  });
  return noStore(new Response(null, { status: 302, headers }));
}

/**
 * Tells the person a sign-in didn't finish and offers another. The audit log
 * gets the coded reason; the page says nothing about the account.
 */
function signInFailed(status: number, reason: string, returnTo: string = "/"): Response {
  recordOidcEvent({
    type: "sign_in_failed",
    reason,
    phase: "authsu",
    kind: "authsu",
    outcome: "failure_page",
  });
  const retry = `${LOGIN_PATH}?return_to=${encodeURIComponent(returnTo)}`;
  const response = html(
    "Sign-in didn't finish",
    `<p>Pages couldn't finish signing you in.</p><p class="setup-actions"><a class="primary setup-action" href="${retry}">Try again</a></p>`,
    status,
  );
  // This page's address holds the code and state authsu sent.
  response.headers.set("Referrer-Policy", "no-referrer");
  return noStore(response);
}

/** The part of an ID token's claims a renewal keeps: what authsu said about the
 * person at sign-in, bounded so a sealed bundle stays small. */
const MAX_PROFILE_LENGTH = 512;

function profileOf(
  config: Pick<AuthsuSignInConfig, "issuer">,
  claims: Record<string, unknown>,
): Record<string, string | number> {
  const picture = issuerProfilePicture(config.issuer, claims.picture);

  const keep = (value: unknown) =>
    typeof value === "string" && value.trim()
      ? value.trim().slice(0, MAX_PROFILE_LENGTH)
      : undefined;
  const organizationId = authsuOrganizationId(claims);
  const pageLimit = authsuPageLimit(claims);
  const keptName = keep(claims.name);
  const keptEmail = keep(claims.email);
  return {
    // authsu's organization id for the account. It is fixed for the account's
    // life, so the copy kept at sign-in stays right across renewals.
    ...(organizationId && { [AUTHSU_ORGANIZATION_CLAIM]: organizationId }),
    ...(pageLimit !== undefined && { [AUTHSU_PAGE_LIMIT_CLAIM]: pageLimit }),
    ...(picture && { picture }),
    ...(keptName && { name: keptName }),
    ...(keptEmail && { email: keptEmail }),
  };
}

/**
 * What a verified ID token and a token answer prove: the identity, and the
 * grant to seal for renewal.
 */
async function grantFrom(
  config: AuthsuSignInConfig,
  tokens: AuthsuTokenResponse,
  { nonce, expiresInCap }: { nonce: string; expiresInCap: number },
) {
  if (!tokens.id_token) throw new AuthsuProtocolError("missing ID token");
  const claims = await verifyOidcIdTokenClaims(config, tokens.id_token, {
    extensionClaims: [AUTHSU_ORGANIZATION_CLAIM],
    numericExtensionClaims: [AUTHSU_PAGE_LIMIT_CLAIM],
    nonce,
  });
  const now = Math.floor(Date.now() / 1000);
  const claimRecord = claims as unknown as AuthsuClaims;
  return {
    identity: authsuIdentity(config, claimRecord),
    subject: claims.sub,
    profile: profileOf(config, claimRecord),
    issuedAt: claims.iat,
    organizationId: authsuOrganizationId(claimRecord),
    expiresAt: now + Math.min(tokens.expires_in, expiresInCap),
  };
}

// Profile decoration is optional. A storage failure must not interrupt sign-in
// or discard a rotated refresh token. Only verified ID-token observations enter D1.

async function rememberPicture(
  db: import("./catalog-index.ts").D1Database,
  issuer: string,
  identity: AuthenticatedConnection,
  issuedAt: number,
  sentAt: number,
) {
  await Promise.all([
    recordAuthsuProfilePicture(
      db,
      issuer,
      identity.principal,
      identity.metadata.avatarUrl,
      issuedAt,
      sentAt,
    ).catch(() => {
      console.warn("Authsu profile picture could not be recorded");
    }),
    upsertProfile(
      db as unknown as PagesD1Database,
      {
        namespace: PROFILE_NAMESPACE.USER,
        subjectId: identity.principal,
        displayName:
          typeof identity.metadata.displayName === "string"
            ? identity.metadata.displayName
            : undefined,
        imageUrl:
          typeof identity.metadata.avatarUrl === "string" ? identity.metadata.avatarUrl : null,
      },
      sentAt,
    ).catch(() => {
      console.warn("Authsu profile could not be recorded");
    }),
  ]);
}

/**
 * Records the organization authsu named for an introspected access token
 * (without exchanging for a directory credential, which only browser sign-in
 * holds).
 */
export async function recordAuthsuOrganization(
  env: PagesEnv,
  principal: string,
  organizationId: string | null | undefined,
  sentAt: number,
): Promise<void> {
  const directory = organizationDirectory(env);
  if (!directory) return;
  const { organizations, credential, capabilities } = directory.memberships({
    organizationId: organizationId ?? undefined,
  });
  await recordOrganizationMemberships(
    env,
    principal,
    organizations,
    sentAt,
    credential,
    capabilities,
  );
}

/**
 * Records the organization authsu named for `identity`'s account as
 * membership evidence, so the person and any Pages agent they connect hold a
 * lease for it (organization-memberships.ts). An account authsu named no
 * organization for records none. Resolves to `{ directoryScope,
 * credentialSeconds }`: whether the directory credential Pages exchanged for
 * carries `directory:read`, and how long it lasts (null when there is none).
 * A failed write is the caller's to handle: a session over a missing record
 * would read an older listing.
 */
async function recordOrganization(
  env: PagesEnv,
  identity: AuthenticatedConnection,
  organizationId: string | undefined,
  sentAt: number,
  tokens: AuthsuTokenResponse,
  config: AuthsuSignInConfig,
  fetcher: typeof fetch,
): Promise<{ directoryScope: boolean; credentialSeconds: number | null }> {
  const directory = organizationDirectory(env);
  if (!directory) return { directoryScope: false, credentialSeconds: null };
  // The exchange never fails the sign-in or renewal: without a credential
  // the organization is still recorded, and only member search is off.
  const exchanged = await exchangeDirectoryCredential(
    env,
    config,
    identity.principal,
    organizationId,
    tokens.access_token,
    fetcher,
  );
  const { organizations, credential, capabilities } = directory.memberships({
    organizationId,
    directoryCredential: exchanged.credential,
  });
  await recordOrganizationMemberships(
    env,
    identity.principal,
    organizations,
    sentAt,
    credential,
    capabilities,
  );
  return {
    directoryScope: exchanged.directoryScope,
    credentialSeconds: credential ? exchanged.expiresIn : null,
  };
}

// A session's proof is renewed this often. authsu's access token lives 15
// minutes; the session's own proof is bounded by it too.
const PROOF_CAP_SECONDS = 15 * 60;

/**
 * How long the session's proof lasts after a sign-in or renewal. Pages keeps
 * no access token to exchange again, so a directory credential is replaced
 * only when the session renews, and it lives `credentialSeconds` (authsu's
 * exchanged token, five minutes). Renewal starts a couple of minutes before
 * the proof ends, so a proof no longer than the credential keeps member
 * search working until the next renewal replaces it. A session without a
 * credential is bounded only by authsu's access token.
 */
function proofSeconds(tokens: { expires_in: number }, credentialSeconds: number | null): number {
  return Math.min(
    tokens.expires_in,
    PROOF_CAP_SECONDS,
    credentialSeconds === null ? Infinity : credentialSeconds,
  );
}

/**
 * `GET` on the callback: finishes the sign-in authsu sent back.
 */
async function completeLogin(
  request: Request,
  env: PagesEnv,
  config: AuthsuSignInConfig,
  fetcher: typeof fetch,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state");
  const code = params.get("code");
  const validState = Boolean(state && SECRET.test(state) && params.getAll("state").length === 1);
  const stateHash = validState && state ? await secretHash(state) : null;
  const scopedName = stateHash ? transactionCookie(stateHash) : null;
  const hadScopedCookie = scopedName ? hasCookie(request, scopedName) : false;

  const clearScoped = (response: Response, clear: boolean = true): Response => {
    if (clear && scopedName)
      response.headers.append("Set-Cookie", bindingCookie(scopedName, "", 0));
    return response;
  };
  const cancelled =
    params.get("error") === "access_denied" &&
    params.getAll("error").length === 1 &&
    !params.has("code");
  if (params.has("error") && !cancelled)
    return clearScoped(signInFailed(400, "provider_error"), hadScopedCookie);
  if (
    !validState ||
    (!cancelled && (!code || code.length > MAX_CODE_LENGTH || params.getAll("code").length !== 1))
  )
    return signInFailed(400, "callback_malformed");
  // RFC 9207: a response that names another issuer is a mix-up attempt.
  if (params.getAll("iss").length > 1 || (params.has("iss") && params.get("iss") !== config.issuer))
    return signInFailed(400, "issuer_mismatch");
  try {
    await assertOidcSigningAlgorithmsSupported(
      parseOidcSigningAlgorithms(config.signingAlgorithms),
    );
  } catch {
    return signInFailed(503, "signing_algorithm_unavailable");
  }
  const now = Math.floor(Date.now() / 1000);
  const db = env.DB as PagesD1Database;
  const sessionEnv = env as unknown as ServerSessionEnvironment;
  const keyringEnv = env as unknown as SessionKeyringEnvironment;
  const providerEnv = env as unknown as ProviderSessionEnvironment;
  // One statement takes the row, whichever browser the callback reached, so a
  // state is good for one callback.
  const row = (await db
    .prepare(
      "DELETE FROM authsu_login_transactions WHERE state_hash = ? RETURNING binding_hash, sealed, expires_at",
    )
    .bind(stateHash)
    .first()) as LoginTransactionRow | null;
  if (!row) {
    // A repeated redirect or a restored tab delivers a callback whose sign-in
    // already finished. If this browser has a session, that sign-in worked.
    let session = null;
    try {
      session = await readServerAppSession(sessionEnv, request, now);
    } catch {}
    if (session && !cancelled)
      return clearScoped(
        noStore(new Response(null, { status: 303, headers: { Location: "/" } })),
        hadScopedCookie,
      );
    return clearScoped(signInFailed(400, "transaction_missing"), hadScopedCookie);
  }
  const scoped = row.binding_hash.startsWith(STATE_BINDING_PREFIX);
  const finish = (response: Response) => clearScoped(response, scoped || hadScopedCookie);
  let returnTo = "/";
  try {
    if (row.expires_at <= now) return finish(signInFailed(400, "transaction_expired"));
    if (!scoped || !scopedName) return finish(signInFailed(400, "binding_mismatch"));
    const expected = row.binding_hash.slice(STATE_BINDING_PREFIX.length);
    const binding = bindingOf(request, scopedName);
    if (!binding || (await secretHash(binding)) !== expected)
      return finish(signInFailed(400, "binding_mismatch"));

    let transaction: AuthsuLoginTransaction;
    try {
      transaction = (await openServerSecret(
        keyringEnv,
        row.sealed,
        `authsu-login:${stateHash}`,
      )) as AuthsuLoginTransaction;
    } catch {
      return finish(signInFailed(400, "transaction_unreadable"));
    }
    if (transaction.issuer !== config.issuer || !sameClient(transaction.client, config))
      return finish(signInFailed(400, "deployment_changed"));
    returnTo = safeReturnTo(transaction.returnTo, config.origin);
    // A denial is not a sign-in. Only the consumed, browser-bound transaction
    // can recover its destination; the provider response supplies no return URL.
    if (cancelled) {
      return finish(
        noStore(
          new Response(null, {
            status: 303,
            headers: {
              Location: returnTo === "/" ? "/pages" : returnTo,
              "Referrer-Policy": "no-referrer",
            },
          }),
        ),
      );
    }
    if (!code) return finish(signInFailed(400, "callback_malformed"));
    let endpoints;
    let grant;
    let tokens;
    const sentAt = Date.now();
    try {
      endpoints = await authsuEndpoints(config, fetcher);
      tokens = await exchange(
        fetcher,
        endpoints.token,
        new URLSearchParams({
          grant_type: "authorization_code",
          client_id: config.clientId,
          code,
          redirect_uri: config.callback,
          code_verifier: transaction.verifier,
          resource: config.resource,
        }),
      );
      grant = await grantFrom(config, tokens, {
        nonce: transaction.nonce,
        expiresInCap: PROOF_CAP_SECONDS,
      });
    } catch (error) {
      if (error instanceof AuthsuUnavailable)
        return finish(signInFailed(503, "authsu_unavailable", returnTo));
      if (error instanceof AuthsuGrantRefused)
        return finish(signInFailed(400, "code_refused", returnTo));
      if (error instanceof AuthsuProtocolError)
        return finish(signInFailed(502, "authsu_protocol_error", returnTo));
      // A bad ID token (signature, issuer, audience, nonce) is a refusal of the
      // sign-in, not an outage.
      const authErr =
        error && typeof error === "object"
          ? (error as { name?: unknown; status?: unknown; message?: unknown })
          : null;
      if (
        authErr?.name === "AuthError" &&
        typeof authErr.status === "number" &&
        authErr.status >= 500
      ) {
        const reason =
          authErr.message === "OIDC signing algorithm is unavailable in this runtime"
            ? "signing_algorithm_unavailable"
            : "authsu_unavailable";
        return finish(signInFailed(503, reason, returnTo));
      }
      if (authErr?.name === "AuthError")
        return finish(signInFailed(403, "id_token_invalid", returnTo));
      throw error;
    }
    // A session is created only over a stored answer, as for Kilo.
    let recorded;
    try {
      recorded = await recordOrganization(
        env,
        grant.identity,
        grant.organizationId,
        sentAt,
        tokens,
        config,
        fetcher,
      );
    } catch {
      return finish(signInFailed(503, "membership_unrecorded", returnTo));
    }
    const { directoryScope, credentialSeconds } = recorded;
    const pictureDb = db as unknown as import("./catalog-index.ts").D1Database;
    await rememberPicture(pictureDb, config.issuer, grant.identity, grant.issuedAt, sentAt);
    let sessionCookie;
    try {
      sessionCookie = await createServerSession(
        request,
        providerEnv,
        {
          identity: grant.identity,
          expiresAt: Math.min(
            grant.expiresAt,
            Math.floor(Date.now() / 1000) + proofSeconds(tokens, credentialSeconds),
          ),
          bundle: {
            kind: "authsu",
            issuer: config.issuer,
            client: clientBinding(config),
            subject: grant.subject,
            nonce: transaction.nonce,
            refreshToken: tokens.refresh_token,
            // authsu issues an ID token only at the code exchange, so a renewal has
            // no name or address of its own: it reuses these.
            profile: grant.profile,
            ...(directoryScope && { directoryScope: true }),
          },
        },
        browserSessionOptions(env),
      );
    } catch {
      return finish(signInFailed(503, "session_unrecorded", returnTo));
    }
    const headers = new Headers({ Location: returnTo, "Set-Cookie": sessionCookie });
    return finish(noStore(new Response(null, { status: 303, headers })));
  } catch {
    return finish(signInFailed(500, "callback_failed", returnTo));
  }
}

/**
 * The provider `serverOidcSessionStatus` needs for a deployment that signs in
 * with authsu, or undefined when this one doesn't. It exchanges the sealed
 * refresh token, checks the ID token still names the same person, and returns
 * the next grant. authsu answering `invalid_grant` ends the session.
 */
export function authsuSessionProvider(
  env: PagesEnv,
  request: Request,
  fetcher: typeof fetch = fetch,
): ServerSessionProvider | undefined {
  const config = authsuSignIn(env, request);
  if (!config) return undefined;
  return {
    async refresh(bundle) {
      if (
        bundle?.kind !== "authsu" ||
        bundle.issuer !== config.issuer ||
        !sameClient(bundle.client, config) ||
        typeof bundle.refreshToken !== "string" ||
        !bundle.refreshToken.trim() ||
        typeof bundle.subject !== "string"
      )
        throw new ServerSessionGrantRejected();
      const sentAt = Date.now();
      let tokens;
      try {
        await assertOidcSigningAlgorithmsSupported(
          parseOidcSigningAlgorithms(config.signingAlgorithms),
        );
        const endpoints = await authsuEndpoints(config, fetcher);
        tokens = await exchange(
          fetcher,
          endpoints.token,
          new URLSearchParams({
            grant_type: "refresh_token",
            client_id: config.clientId,
            refresh_token: bundle.refreshToken,
            resource: config.resource,
          }),
        );
      } catch (error) {
        if (error instanceof AuthsuGrantRefused) throw new ServerSessionGrantRejected();
        throw error;
      }
      // authsu issues an ID token only at the code exchange, so a refresh
      // names the person by the one the session already holds. A new refresh
      // token replaces the old: authsu rotates it once only.
      const bundleNonce = typeof bundle.nonce === "string" ? bundle.nonce : undefined;
      const bundleProfile =
        bundle.profile && typeof bundle.profile === "object"
          ? (bundle.profile as Record<string, unknown>)
          : {};

      const claims: AuthsuClaims = tokens.id_token
        ? ((await verifyOidcIdTokenClaims(config, tokens.id_token, {
            extensionClaims: [AUTHSU_ORGANIZATION_CLAIM],
            numericExtensionClaims: [AUTHSU_PAGE_LIMIT_CLAIM],
            subject: bundle.subject,
            nonce: bundleNonce,
            allowMissingNonce: true,
          }).catch((error) => {
            // Only a token that fails identity/claim checks names someone else.
            // Runtime capability is checked before the token exchange; if a
            // signing-policy mismatch still surfaces here, treat it as
            // retryable rather than immediately ending non-rotating sessions.
            const authErr =
              error && typeof error === "object"
                ? (error as { name?: unknown; status?: unknown; message?: unknown })
                : null;
            const policyRolloutError =
              authErr?.message === "OIDC token signing algorithm is not allowed" ||
              authErr?.message === "OIDC signing key identifier is required" ||
              authErr?.message === "OIDC token exceeds maximum length";
            if (
              authErr?.name === "AuthError" &&
              typeof authErr.status === "number" &&
              authErr.status < 500 &&
              !policyRolloutError
            )
              throw new ServerSessionGrantRejected();
            throw new AuthsuUnavailable();
          })) as unknown as AuthsuClaims)
        : { ...profileOf(config, bundleProfile), sub: bundle.subject };
      const identity = authsuIdentity(config, claims);
      // A failed evidence write leaves the previous lease and its expiry in
      // place. When the organization is unchanged, save the rotated token so
      // the next renewal can write fresh evidence. If a new ID token changed
      // or removed the organization, the old lease cannot authorize this session.
      const organizationId = authsuOrganizationId(claims);

      let recorded: { directoryScope: boolean; credentialSeconds: number | null } = {
        directoryScope: false,
        credentialSeconds: null,
      };
      try {
        recorded = await recordOrganization(
          env,
          identity,
          organizationId,
          sentAt,
          tokens,
          config,
          fetcher,
        );
      } catch {
        if (organizationId !== authsuOrganizationId(bundleProfile))
          throw new ServerSessionGrantRejected();
      }
      if (tokens.id_token && typeof claims.iat === "number") {
        const pictureDb = env.DB as unknown as import("./catalog-index.ts").D1Database;
        await rememberPicture(pictureDb, config.issuer, identity, claims.iat, sentAt);
      }

      const nextBundle: Record<string, unknown> = {
        ...bundle,
        client: clientBinding(config),
        refreshToken: tokens.refresh_token,
        // A renewal that does carry an ID token updates what is kept.
        ...(tokens.id_token && { profile: profileOf(config, claims) }),
      };
      if (recorded.directoryScope) nextBundle.directoryScope = true;
      else delete nextBundle.directoryScope;
      return {
        identity,
        expiresAt: Math.floor(Date.now() / 1000) + proofSeconds(tokens, recorded.credentialSeconds),
        bundle: nextBundle,
      };
    },
  };
}

/**
 * authsu sign-in's routes. Returns null for any other path, and for every
 * path when this deployment doesn't use authsu, so the caller's own routes
 * answer.
 */
export async function handleAuthsuSignIn(
  request: Request,
  env: PagesEnv,
  fetcher: typeof fetch = fetch,
  ctx?: import("./request-hold.ts").WaitUntilContext,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== LOGIN_PATH && pathname !== CALLBACK_PATH) return null;
  const config = authsuSignIn(env, request);
  if (!config) return null;
  if (request.method !== "GET") return noStore(new Response(null, { status: 405 }));
  const db = env.DB as PagesD1Database;
  await ready(db, ctx);
  return pathname === LOGIN_PATH
    ? beginLogin(request, env, config, fetcher)
    : completeLogin(request, env, config, fetcher);
}

/**
 * `GET /oauth/client.json`: the client metadata document authsu fetches to
 * learn this deployment's callback. Returns null for any other request, and
 * for every request when this deployment doesn't use authsu.
 */
export function authsuClientDocumentResponse(request: Request, env: PagesEnv): Response | null {
  if (request.method !== "GET" || new URL(request.url).pathname !== AUTHSU_CLIENT_PATH) return null;
  const config = authsuSignIn(env, request);
  if (!config) return null;
  return new Response(JSON.stringify(authsuClientDocument(config)), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
