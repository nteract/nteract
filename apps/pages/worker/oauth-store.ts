import { randomSecret, secretHash } from "@nteract/session";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { identityProvider } from "../identity-provider.ts";
import { authsuPrincipalNamespace } from "./authsu-config.ts";
import { kiloPrincipalNamespace } from "./kilo-config.ts";
import { tailscalePrincipalNamespace } from "./tailscale-config.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { logAuthEvent } from "./auth-events.ts";
import { validPageLimit } from "./quota-rule-match.ts";
import { OAUTH_REFRESH_REUSE_SECONDS, OAUTH_REFRESH_SECONDS } from "../shared/oauth-grant.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesD1PreparedStatement = import("../types/pages.d.ts").PagesD1PreparedStatement;
export type PagesD1Result = import("../types/pages.d.ts").PagesD1Result;
export type PublicOriginEnv = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string };
export type BatchD1Database = PagesD1Database & { batch: NonNullable<PagesD1Database["batch"]> };
export type OAuthAuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  resource: string;
  scope: string;
  codeChallenge: string;
  state?: string;
  allowRefresh?: boolean;
};
export type OAuthEmailProof = {
  provider: "app-session";
  principalNamespace: string;
  identityVerifiedAt: number;
  verifiedEmailBinding: string;
  verifiedEmailDomainBinding?: string;
};
export type OAuthIdentitySnapshot = {
  principal: string;
  namespace: string;
  displayName?: string;
  emailProof?: OAuthEmailProof;
  entitledPageLimit?: number;
};
export type OAuthIdentityInput = {
  principal: string;
  namespace: string;
  displayName?: string;
  emailProof?: {
    provider?: string;
    principalNamespace?: string;
    identityVerifiedAt?: number;
    verifiedEmailBinding?: string;
    verifiedEmailDomainBinding?: string;
  };
  entitledPageLimit?: number;
};
export type OAuthTokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  refresh_token?: string;
};
export type IssuedTokenPair = {
  accessToken: string;
  accessHash: string;
  refreshToken: string | null;
  refreshHash: string | null;
  expiresAt: number;
};
export type OAuthCodeRow = {
  code_hash: string;
  context: string;
  client_id: string;
  redirect_uri: string;
  resource: string;
  scope: string;
  challenge: string;
  identity_json: string;
  expires_at: number;
  consumed_by: string | null;
  allow_refresh: number;
};
export type OAuthRefreshRow = {
  id: string;
  context: string;
  client_id: string;
  resource: string;
  scope: string;
  identity_json: string;
  expires_at: number;
  revoked_at: number | null;
  token_scope: string;
  consumed_by: string | null;
};
export type OAuthAccessRow = {
  token_scope: string;
  token_expires_at: number;
  identity_json: string;
  client_id: string;
  id: string;
};
export type RevokedGrantRow = {
  id: string;
  client_id: string;
  identity_json: string;
};
export type LiveGrantRow = {
  id: string;
  client_id: string;
  scope: string;
  created_at: number | null;
  expires_at: number;
};

const CODE_SECONDS = 300;
const CONSENT_SECONDS = 600;
const ACCESS_SECONDS = 600;
const REFRESH_SECONDS = OAUTH_REFRESH_SECONDS;
const tokenPattern = /^pages_(?:at|rt)_[A-Za-z0-9_-]{43}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS pages_oauth_consents (
    id_hash TEXT PRIMARY KEY, context TEXT NOT NULL, session_id TEXT NOT NULL,
    principal TEXT NOT NULL, csrf_hash TEXT NOT NULL, request_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_consents_expiry ON pages_oauth_consents(expires_at)`,
  `CREATE TABLE IF NOT EXISTS pages_oauth_codes (
    code_hash TEXT PRIMARY KEY, context TEXT NOT NULL, client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL, resource TEXT NOT NULL, scope TEXT NOT NULL,
    challenge TEXT NOT NULL, identity_json TEXT NOT NULL, expires_at INTEGER NOT NULL,
    consumed_by TEXT, allow_refresh INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_codes_expiry ON pages_oauth_codes(expires_at)`,
  // `principal` copies identity_json's principal so an account's grants can be
  // found by index; `created_at` is when the grant was issued. Both are NULL
  // in rows written before they existed (see ADDED_COLUMNS).
  `CREATE TABLE IF NOT EXISTS pages_oauth_grants (
    id TEXT PRIMARY KEY, context TEXT NOT NULL, client_id TEXT NOT NULL,
    resource TEXT NOT NULL, scope TEXT NOT NULL, identity_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL, revoked_at INTEGER, principal TEXT, created_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_grants_expiry ON pages_oauth_grants(expires_at)`,
  `CREATE TABLE IF NOT EXISTS pages_oauth_access_tokens (
    token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL,
    scope TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_access_expiry ON pages_oauth_access_tokens(expires_at)`,
  // `consumed_at` is when the token was spent. It is NULL in a row spent before
  // the column existed (see ADDED_COLUMNS), which reads as outside the reuse
  // window.
  `CREATE TABLE IF NOT EXISTS pages_oauth_refresh_tokens (
    token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL,
    scope TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_by TEXT,
    consumed_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_refresh_expiry ON pages_oauth_refresh_tokens(expires_at)`,
  // Revoked-grant cleanup finds a grant's tokens and codes through these.
  `CREATE INDEX IF NOT EXISTS pages_oauth_access_grant ON pages_oauth_access_tokens(grant_id)`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_refresh_grant ON pages_oauth_refresh_tokens(grant_id)`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_codes_grant ON pages_oauth_codes(consumed_by)`,
  `CREATE INDEX IF NOT EXISTS pages_oauth_grants_revoked ON pages_oauth_grants(revoked_at)`,
];

export class OAuthStoreError extends Error {
  declare name;
  declare error;

  constructor(error: string = "invalid_grant") {
    super(error);
    this.name = "OAuthStoreError";
    this.error = error;
  }
}

function invalid(): never {
  throw new OAuthStoreError();
}

const seconds = (now: number = Math.floor(Date.now() / 1000)): number => {
  if (!Number.isSafeInteger(now) || now < 0) throw new OAuthStoreError("invalid_request");
  return now;
};

function boundedString(value: unknown, max: number = 2048): string {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== "string" || !value || value.length > max || /[\x00-\x1f\x7f]/.test(value))
    throw new OAuthStoreError("invalid_request");
  return value;
}

function scopeValue(scope: unknown): string {
  if (typeof scope !== "string" || scope.length > 512 || !scope.trim())
    throw new OAuthStoreError("invalid_scope");
  const values = [...new Set(scope.trim().split(/ +/))];
  if (values.some((value) => !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(value)))
    throw new OAuthStoreError("invalid_scope");
  return values.sort().join(" ");
}

function narrowedScope(requested: string | undefined, previous: string): string {
  const scope = requested === undefined ? previous : scopeValue(requested);
  const allowed = new Set(previous.split(" "));
  if (scope.split(" ").some((value) => !allowed.has(value)))
    throw new OAuthStoreError("invalid_scope");
  return scope;
}

const normalizedOrigin = (value: unknown) =>
  String(value ?? "")
    .trim()
    .replace(/\/$/, "");

const trimmedString = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const publicOrigin = (env: PagesEnv) => pagesPublicOrigin(env as unknown as PublicOriginEnv);

function legacyContextFor(env: PagesEnv): string {
  return JSON.stringify([
    publicOrigin(env),
    trimmedString(env.NOTEBOOK_CLOUD_OIDC_ISSUER),
    trimmedString(env.NOTEBOOK_CLOUD_OIDC_CLIENT_ID),
    trimmedString(env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE),
    trimmedString(env.NOTEBOOK_CLOUD_OIDC_USERINFO_URL),
  ]);
}

function contextFor(env: PagesEnv): string {
  const origin = publicOrigin(env);
  const provider = identityProvider(env).id;
  if (provider === "authsu") {
    return JSON.stringify([
      "authsu",
      origin,
      normalizedOrigin(env.PAGES_AUTHSU_URL),
      trimmedString(env.PAGES_AUTHSU_RESOURCE) || origin,
      authsuPrincipalNamespace(env),
    ]);
  }
  if (provider === "kilo") {
    return JSON.stringify([
      "kilo",
      origin,
      normalizedOrigin(env.PAGES_KILO_APP_URL),
      trimmedString(env.PAGES_KILO_AUDIENCE),
      kiloPrincipalNamespace(env),
    ]);
  }
  if (provider === "tailscale") {
    return JSON.stringify(["tailscale", origin, tailscalePrincipalNamespace(env)]);
  }
  return legacyContextFor(env);
}

function revocationContextsFor(env: PagesEnv): string[] {
  const current = contextFor(env);
  const legacy = legacyContextFor(env);
  return current === legacy ? [current] : [current, legacy];
}

function authorizationRequest(
  env: PagesEnv,
  input: OAuthAuthorizationRequest,
): OAuthAuthorizationRequest {
  const clientId = boundedString(input.clientId);
  const redirectUri = boundedString(input.redirectUri);
  const resource = boundedString(input.resource);
  if (resource !== `${publicOrigin(env)}/mcp` || !secretPattern.test(input.codeChallenge))
    throw new OAuthStoreError("invalid_request");
  const scope = scopeValue(input.scope);
  return {
    clientId,
    redirectUri,
    resource,
    scope,
    codeChallenge: input.codeChallenge,
    ...(input.state !== undefined && { state: boundedString(input.state) }),
    // This is server-recorded consent policy, never an OAuth scope or a value
    // accepted from the client's authorization query or consent form.
    ...(input.allowRefresh === true && { allowRefresh: true }),
  };
}

function identitySnapshot(identity: OAuthIdentityInput | null | undefined): OAuthIdentitySnapshot {
  const principal = boundedString(identity?.principal, 512);
  const namespace = boundedString(identity?.namespace, 512);
  if (!principal.startsWith(`${namespace}:`)) throw new OAuthStoreError("invalid_request");

  const snapshot: OAuthIdentitySnapshot = { principal, namespace };
  if (identity?.displayName !== undefined)
    snapshot.displayName = boundedString(identity.displayName, 256);
  // Only existing proof is retained. Refreshing a grant never renews this timestamp.
  const proof = identity?.emailProof;
  if (
    proof?.provider === "app-session" &&
    proof.principalNamespace === namespace &&
    typeof proof.identityVerifiedAt === "number" &&
    Number.isSafeInteger(proof.identityVerifiedAt) &&
    proof.identityVerifiedAt > 0 &&
    typeof proof.verifiedEmailBinding === "string"
  ) {
    snapshot.emailProof = {
      provider: "app-session",
      principalNamespace: namespace,
      identityVerifiedAt: proof.identityVerifiedAt,
      verifiedEmailBinding: boundedString(proof.verifiedEmailBinding, 512),
      ...(typeof proof.verifiedEmailDomainBinding === "string" && {
        verifiedEmailDomainBinding: boundedString(proof.verifiedEmailDomainBinding, 512),
      }),
    };
  }
  if (validPageLimit(identity?.entitledPageLimit)) {
    snapshot.entitledPageLimit = identity!.entitledPageLimit as number;
  }
  return snapshot;
}
// Columns added after their table first shipped: [table, column, definition].
// Old codes keep the permissions approved on their original screen
// (allow_refresh defaults to 0). Old grants get `principal` from the backfill
// below; their `created_at` stays NULL, because it was never recorded.
const ADDED_COLUMNS = [
  ["pages_oauth_codes", "allow_refresh", "INTEGER NOT NULL DEFAULT 0"],
  ["pages_oauth_grants", "principal", "TEXT"],
  ["pages_oauth_grants", "created_at", "INTEGER"],
  ["pages_oauth_refresh_tokens", "consumed_at", "INTEGER"],
];
// Created only once ADDED_COLUMNS exist, since an old table lacks them.
const ADDED_INDEXES = [
  `CREATE INDEX IF NOT EXISTS pages_oauth_grants_principal ON pages_oauth_grants(principal)`,
];
// Grants backfilled per statement. A row whose identity can't be read gets an
// empty principal, which matches no account, so it never holds the window.
const BACKFILL_ROWS = 500;
// Setup backfills at most this many batches; every by-account read runs one
// more batch first, so rows left over, or written by an isolate still running
// the previous release, are filled before they are needed.
const BACKFILL_SETUP_BATCHES = 20;

const backfillGrantPrincipals = (db: PagesD1Database) =>
  db
    .prepare(
      `UPDATE pages_oauth_grants SET principal = COALESCE(CASE WHEN json_valid(identity_json)
      THEN json_extract(identity_json, '$.principal') END, '')
      WHERE id IN (SELECT id FROM pages_oauth_grants WHERE principal IS NULL LIMIT ?)`,
    )
    .bind(BACKFILL_ROWS);

// Concurrent requests never await one another's schema setup; see isolate-setup.ts.
const schemaReady = isolateSetup(async (db: BatchD1Database) => {
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  for (const [table, column, definition] of ADDED_COLUMNS) {
    const present = async () => {
      const result = await db.prepare(`PRAGMA table_info(${table})`).all();
      return result.results?.some((row) => row.name === column) ?? false;
    };
    if (await present()) continue;
    try {
      await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
    } catch (error) {
      // Another isolate may have completed the same additive migration.
      if (!(await present())) throw error;
    }
  }
  await db.batch(ADDED_INDEXES.map((sql) => db.prepare(sql)));
  // Idempotent, so isolates racing it fill disjoint or identical rows.
  for (let batch = 0; batch < BACKFILL_SETUP_BATCHES; batch++)
    if (changesOf(await backfillGrantPrincipals(db).run()) < BACKFILL_ROWS) break;
});

async function database(env: PagesEnv): Promise<BatchD1Database> {
  const db = env.DB as PagesD1Database | undefined;
  if (!db?.prepare || !db.batch)
    throw new Error("Pages OAuth requires transactional database storage");
  const batchDb = db as BatchD1Database;
  await schemaReady(batchDb);
  return batchDb;
}

const statement = (
  db: PagesD1Database,
  sql: string,
  ...values: unknown[]
): PagesD1PreparedStatement => db.prepare(sql).bind(...values);
/**
 * The principal in a stored identity snapshot, for audit lines only.
 */
function snapshotPrincipal(identityJson: string): string | undefined {
  try {
    const principal = JSON.parse(identityJson)?.principal;
    return typeof principal === "string" ? principal : undefined;
  } catch {
    return undefined;
  }
}

// Each table's primary key, in cleanup order: a code is kept while its grant
// lives, so codes go before grants.

const EXPIRY_KEYS: Record<string, string> = {
  pages_oauth_consents: "id_hash",
  pages_oauth_codes: "code_hash",
  pages_oauth_access_tokens: "token_hash",
  pages_oauth_refresh_tokens: "token_hash",
  pages_oauth_grants: "id",
};
export const OAUTH_EXPIRY_TABLES = Object.freeze(Object.keys(EXPIRY_KEYS));

function cleanupLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new OAuthStoreError("invalid_request");
  return limit;
}

function expiryStatement(
  db: PagesD1Database,
  table: string,
  now: number,
  limit: number,
): PagesD1PreparedStatement {
  const key = EXPIRY_KEYS[table];
  if (!key) throw new OAuthStoreError("invalid_request");
  // A consumed code is replay evidence for every token in its grant, even
  // after the code's own five-minute exchange window has closed.
  const retainedCode = table === "pages_oauth_codes";
  const expiry = retainedCode
    ? `expires_at <= ? AND (consumed_by IS NULL OR NOT EXISTS
      (SELECT 1 FROM pages_oauth_grants WHERE id = pages_oauth_codes.consumed_by AND expires_at > ?))`
    : "expires_at <= ?";
  return statement(
    db,
    `DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE ${expiry} ORDER BY expires_at LIMIT ?)`,
    ...(retainedCode ? [now, now, limit] : [now, limit]),
  );
}

const changesOf = (result: PagesD1Result): number =>
  typeof result.meta?.changes === "number" ? result.meta.changes : 0;

/**
 * Expiry cleanup is bounded and never discards a still-valid replay tombstone.
 */
export async function cleanupOAuthStore(
  env: PagesEnv,
  { now, limit = 100 }: { now?: number; limit?: number } = {},
): Promise<number> {
  const at = seconds(now);
  const boundedLimit = cleanupLimit(limit);
  const db = await database(env);
  const results = await db.batch(
    OAUTH_EXPIRY_TABLES.map((table) => expiryStatement(db, table, at, boundedLimit)),
  );
  return results.reduce((total, result) => total + changesOf(result), 0);
}

/**
 * The same expiry rule as cleanupOAuthStore, for one table at a time.
 */
export async function cleanupOAuthTable(
  env: PagesEnv,
  table: string,
  { now, limit }: { now?: number; limit?: number } = {},
): Promise<number> {
  const at = seconds(now);
  const boundedLimit = cleanupLimit(limit);
  const db = await database(env);
  return changesOf(await expiryStatement(db, table, at, boundedLimit).run());
}

// Rows that hang off a revoked grant, deleted before the grant itself. Every
// read and exchange already refuses them, because the grant is revoked.

const REVOKED_CHILDREN: Record<string, readonly [string, string]> = {
  pages_oauth_access_tokens: ["token_hash", "grant_id"],
  pages_oauth_refresh_tokens: ["token_hash", "grant_id"],
  pages_oauth_codes: ["code_hash", "consumed_by"],
};
export const OAUTH_REVOKED_TABLES = Object.freeze([
  ...Object.keys(REVOKED_CHILDREN),
  "pages_oauth_grants",
]);

const revokedBy = (table: string, [, link]: readonly [string, string]) =>
  `SELECT 1 FROM ${table} WHERE ${table}.${link} = pages_oauth_grants.id`;

/**
 * Deletes at most `limit` rows of one table that belong to grants revoked at
 * or before `revokedBefore` (seconds). A grant row goes only once none of its
 * tokens or codes remain, so a partial run never orphans them.
 */
export async function deleteRevokedGrantRows(
  env: PagesEnv,
  table: string,
  { revokedBefore, limit }: { revokedBefore?: number; limit?: number } = {},
): Promise<number> {
  const before = seconds(revokedBefore);
  const boundedLimit = cleanupLimit(limit);
  const db = await database(env);
  const child = REVOKED_CHILDREN[table];

  let sql: string;
  if (child) {
    const [key, link] = child;
    sql = `DELETE FROM ${table} WHERE ${key} IN (SELECT ${table}.${key} FROM ${table}
      JOIN pages_oauth_grants ON pages_oauth_grants.id = ${table}.${link}
      WHERE pages_oauth_grants.revoked_at IS NOT NULL AND pages_oauth_grants.revoked_at <= ? LIMIT ?)`;
  } else if (table === "pages_oauth_grants") {
    const orphanless = Object.entries(REVOKED_CHILDREN)
      .map(([name, columns]) => `NOT EXISTS (${revokedBy(name, columns)})`)
      .join(" AND ");
    sql = `DELETE FROM pages_oauth_grants WHERE id IN (SELECT id FROM pages_oauth_grants
      WHERE revoked_at IS NOT NULL AND revoked_at <= ? AND ${orphanless}
      ORDER BY revoked_at LIMIT ?)`;
  } else throw new OAuthStoreError("invalid_request");
  return changesOf(await statement(db, sql, before, boundedLimit).run());
}

export async function issueConsent(
  env: PagesEnv,
  {
    request,
    sessionId,
    principal,
  }: { request: OAuthAuthorizationRequest; sessionId: string; principal: string },
  { now }: { now?: number } = {},
): Promise<{ consentId: string; csrfToken: string; expiresAt: number }> {
  const at = seconds(now);
  const value = authorizationRequest(env, request);
  boundedString(sessionId);
  boundedString(principal, 512);
  const consentId = randomSecret(),
    csrfToken = randomSecret();
  const db = await database(env);
  await cleanupOAuthStore(env, { now: at });
  await statement(
    db,
    `INSERT INTO pages_oauth_consents
    (id_hash, context, session_id, principal, csrf_hash, request_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    await secretHash(consentId),
    contextFor(env),
    sessionId,
    principal,
    await secretHash(csrfToken),
    JSON.stringify(value),
    at + CONSENT_SECONDS,
  ).run();
  return { consentId, csrfToken, expiresAt: at + CONSENT_SECONDS };
}

export async function readConsent(
  env: PagesEnv,
  { consentId, sessionId, principal }: { consentId: string; sessionId: string; principal: string },
  { now }: { now?: number } = {},
): Promise<OAuthAuthorizationRequest | null> {
  const at = seconds(now);
  if (!secretPattern.test(consentId)) return null;
  const db = await database(env);
  const row = (await statement(
    db,
    `SELECT request_json FROM pages_oauth_consents
    WHERE id_hash = ? AND context = ? AND session_id = ? AND principal = ? AND expires_at > ?`,
    await secretHash(consentId),
    contextFor(env),
    sessionId,
    principal,
    at,
  ).first()) as { request_json: string } | null;
  return row ? JSON.parse(row.request_json) : null;
}

export async function consumeConsent(
  env: PagesEnv,
  {
    consentId,
    sessionId,
    principal,
    csrfToken,
  }: { consentId: string; sessionId: string; principal: string; csrfToken: string },
  { now }: { now?: number } = {},
): Promise<OAuthAuthorizationRequest | null> {
  const at = seconds(now);
  if (!secretPattern.test(consentId) || !secretPattern.test(csrfToken)) return null;
  const db = await database(env);
  const row = (await statement(
    db,
    `DELETE FROM pages_oauth_consents
    WHERE id_hash = ? AND context = ? AND session_id = ? AND principal = ? AND csrf_hash = ? AND expires_at > ? RETURNING request_json`,
    await secretHash(consentId),
    contextFor(env),
    sessionId,
    principal,
    await secretHash(csrfToken),
    at,
  ).first()) as { request_json: string } | null;
  return row ? JSON.parse(row.request_json) : null;
}

/**
 * Issues a code for an approved consent. With `sessionId`, the code is
 * written only if that browser session row (oidc_server_sessions, in the same
 * database) still exists and hasn't expired, in the same statement. A sign-out
 * everywhere that deletes the session after the approval's own session check
 * then leaves no code behind; this throws `access_denied` instead.
 */
export async function issueAuthorizationCode(
  env: PagesEnv,
  input: OAuthAuthorizationRequest & { identity: OAuthIdentityInput },
  { now, sessionId }: { now?: number; sessionId?: string } = {},
): Promise<{ code: string; expiresAt: number }> {
  const at = seconds(now);
  const value = authorizationRequest(env, input);
  const identity = identitySnapshot(input.identity);
  if (sessionId !== undefined) boundedString(sessionId);
  const code = randomSecret(),
    db = await database(env);
  await cleanupOAuthStore(env, { now: at });
  const sessionLive =
    sessionId === undefined
      ? ""
      : `WHERE EXISTS (SELECT 1 FROM oidc_server_sessions WHERE id = ?
        AND idle_expires_at > ? AND absolute_expires_at > ?)`;
  const inserted = await statement(
    db,
    `INSERT INTO pages_oauth_codes
    (code_hash, context, client_id, redirect_uri, resource, scope, challenge, identity_json, expires_at, allow_refresh)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${sessionLive}`,
    await secretHash(code),
    contextFor(env),
    value.clientId,
    value.redirectUri,
    value.resource,
    value.scope,
    value.codeChallenge,
    JSON.stringify(identity),
    at + CODE_SECONDS,
    value.allowRefresh === true ? 1 : 0,
    ...(sessionId === undefined ? [] : [sessionId, at, at]),
  ).run();
  if (changesOf(inserted) !== 1) throw new OAuthStoreError("access_denied");
  return { code, expiresAt: at + CODE_SECONDS };
}

async function newTokens(
  allowRefresh: boolean,
  now: number,
  absoluteExpiry: number,
): Promise<IssuedTokenPair> {
  const accessToken = `pages_at_${randomSecret()}`;
  const refreshToken = allowRefresh ? `pages_rt_${randomSecret()}` : null;
  return {
    accessToken,
    accessHash: await secretHash(accessToken),
    refreshToken,
    refreshHash: refreshToken ? await secretHash(refreshToken) : null,
    expiresAt: Math.min(now + ACCESS_SECONDS, absoluteExpiry),
  };
}

function tokenResponse(tokens: IssuedTokenPair, scope: string, now: number): OAuthTokenResponse {
  return {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: tokens.expiresAt - now,
    scope,
    ...(tokens.refreshToken && { refresh_token: tokens.refreshToken }),
  };
}

export async function exchangeAuthorizationCode(
  env: PagesEnv,
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    resource: string;
    codeVerifier: string;
  },
  { now }: { now?: number } = {},
): Promise<OAuthTokenResponse> {
  const at = seconds(now);
  if (!secretPattern.test(input.code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier))
    invalid();
  const db = await database(env),
    codeHash = await secretHash(input.code),
    context = contextFor(env);
  const row = (await statement(
    db,
    `SELECT * FROM pages_oauth_codes WHERE code_hash = ?`,
    codeHash,
  ).first()) as OAuthCodeRow | null;
  const challenge = await secretHash(input.codeVerifier);
  if (
    !row ||
    row.context !== context ||
    row.client_id !== input.clientId ||
    row.redirect_uri !== input.redirectUri ||
    row.resource !== input.resource ||
    row.challenge !== challenge ||
    (row.expires_at <= at && !row.consumed_by)
  )
    invalid();
  const grantId = randomSecret();
  // Legacy offline_access requests already received the persistent-connection
  // disclosure. Other old codes must not gain a longer grant after deployment.
  const allowRefresh = row.allow_refresh === 1 || row.scope.split(" ").includes("offline_access");
  const absoluteExpiry = at + (allowRefresh ? REFRESH_SECONDS : ACCESS_SECONDS);
  const tokens = await newTokens(allowRefresh, at, absoluteExpiry);
  // All client, redirect, resource and PKCE bindings were checked before this
  // transaction. A correctly bound replay revokes the issued family, including
  // when another exchanger consumed the code after our read. Claim markers gate
  // every INSERT, so that race cannot issue duplicate grants or revive one.
  const batch = [
    statement(
      db,
      `UPDATE pages_oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL AND id IN
      (SELECT consumed_by FROM pages_oauth_codes WHERE code_hash = ? AND context = ? AND consumed_by IS NOT NULL)`,
      at,
      codeHash,
      context,
    ),
    statement(
      db,
      `UPDATE pages_oauth_codes SET consumed_by = ? WHERE code_hash = ?
      AND consumed_by IS NULL AND expires_at > ? AND context = ?`,
      grantId,
      codeHash,
      at,
      context,
    ),
    statement(
      db,
      `INSERT INTO pages_oauth_grants
      (id, context, client_id, resource, scope, identity_json, expires_at, principal, created_at)
      SELECT ?, context, client_id, resource, scope, identity_json, ?, ?, ? FROM pages_oauth_codes
      WHERE code_hash = ? AND consumed_by = ?`,
      grantId,
      absoluteExpiry,
      // A code's identity was bounded by identitySnapshot when it was issued.
      snapshotPrincipal(row.identity_json) ?? "",
      at,
      codeHash,
      grantId,
    ),
    statement(
      db,
      `INSERT INTO pages_oauth_access_tokens (token_hash, grant_id, scope, expires_at)
      SELECT ?, id, scope, ? FROM pages_oauth_grants WHERE id = ? AND revoked_at IS NULL`,
      tokens.accessHash,
      tokens.expiresAt,
      grantId,
    ),
  ];
  if (tokens.refreshToken)
    batch.push(
      statement(
        db,
        `INSERT INTO pages_oauth_refresh_tokens (token_hash, grant_id, scope, expires_at)
      SELECT ?, id, scope, expires_at FROM pages_oauth_grants WHERE id = ? AND revoked_at IS NULL`,
        tokens.refreshHash,
        grantId,
      ),
    );
  const result = await db.batch(batch);
  const audit = {
    principal: snapshotPrincipal(row.identity_json),
    credential: "oauth",
    clientId: row.client_id,
  };
  if (changesOf(result[0]) > 0) {
    await logAuthEvent({ action: "oauth.code_replayed", ...audit, grantId: row.consumed_by });
    await logAuthEvent({
      action: "oauth.grant_revoked",
      ...audit,
      grantId: row.consumed_by,
      revokedBy: "system",
      reason: "code_replayed",
    });
  }
  if (changesOf(result[1]) !== 1) invalid();
  await logAuthEvent({
    action: "oauth.token_issued",
    ...audit,
    grantId,
    grantType: "authorization_code",
    scope: row.scope,
    refresh: Boolean(tokens.refreshToken),
  });
  return tokenResponse(tokens, row.scope, at);
}

export async function rotateRefreshToken(
  env: PagesEnv,
  input: {
    refreshToken: string;
    clientId: string;
    resource: string;
    scope?: string;
  },
  { now }: { now?: number } = {},
): Promise<OAuthTokenResponse> {
  const at = seconds(now);
  if (!/^pages_rt_[A-Za-z0-9_-]{43}$/.test(input.refreshToken)) invalid();
  const db = await database(env),
    hash = await secretHash(input.refreshToken),
    context = contextFor(env);
  const row = (await statement(
    db,
    `SELECT r.scope AS token_scope, r.consumed_by, g.*
    FROM pages_oauth_refresh_tokens r JOIN pages_oauth_grants g ON g.id = r.grant_id
    WHERE r.token_hash = ? AND r.expires_at > ?`,
    hash,
    at,
  ).first()) as OAuthRefreshRow | null;
  if (
    !row ||
    row.context !== context ||
    row.client_id !== input.clientId ||
    row.resource !== input.resource ||
    row.expires_at <= at ||
    row.revoked_at !== null
  )
    invalid();
  // Validate client/resource/scope before any consume or replay revocation.
  const scope = narrowedScope(input.scope, row.token_scope);
  const claim = randomSecret(),
    tokens = await newTokens(true, at, row.expires_at),
    // A token spent at or after this second is still inside the reuse window.
    reusableSince = at - OAUTH_REFRESH_REUSE_SECONDS;
  // The three outcomes, decided inside one transaction: a first use spends the
  // token and issues; a use inside the reuse window issues beside the earlier
  // one; a use after it revokes the grant, which also ends every descendant.
  const batch = [
    // Retained consumed hashes detect replay, including a race that lost after
    // reading an unconsumed row.
    statement(
      db,
      `UPDATE pages_oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM pages_oauth_refresh_tokens WHERE token_hash = ?
      AND consumed_by IS NOT NULL AND (consumed_at IS NULL OR consumed_at < ?))`,
      at,
      row.id,
      hash,
      reusableSince,
    ),
    statement(
      db,
      `UPDATE pages_oauth_refresh_tokens SET consumed_by = ?, consumed_at = ? WHERE token_hash = ?
      AND consumed_by IS NULL AND expires_at > ? AND EXISTS
      (SELECT 1 FROM pages_oauth_grants WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND context = ?)`,
      claim,
      at,
      hash,
      at,
      row.id,
      at,
      context,
    ),
    // Issues for the use that just spent the token, and for a use inside the
    // window of an earlier one. A grant revoked above, or before this batch,
    // issues nothing.
    statement(
      db,
      `INSERT INTO pages_oauth_access_tokens (token_hash, grant_id, scope, expires_at)
      SELECT ?, r.grant_id, ?, ? FROM pages_oauth_refresh_tokens r JOIN pages_oauth_grants g ON g.id = r.grant_id
      WHERE r.token_hash = ? AND (r.consumed_by = ? OR r.consumed_at >= ?) AND g.revoked_at IS NULL`,
      tokens.accessHash,
      scope,
      tokens.expiresAt,
      hash,
      claim,
      reusableSince,
    ),
  ];
  if (tokens.refreshToken)
    batch.push(
      statement(
        db,
        `INSERT INTO pages_oauth_refresh_tokens (token_hash, grant_id, scope, expires_at)
      SELECT ?, r.grant_id, ?, g.expires_at FROM pages_oauth_refresh_tokens r JOIN pages_oauth_grants g ON g.id = r.grant_id
      WHERE r.token_hash = ? AND (r.consumed_by = ? OR r.consumed_at >= ?) AND g.revoked_at IS NULL`,
        tokens.refreshHash,
        scope,
        hash,
        claim,
        reusableSince,
      ),
    );
  const [revoked, spent, issued] = (await db.batch(batch)).map((result) => changesOf(result) === 1);
  const audit = {
    principal: snapshotPrincipal(row.identity_json),
    credential: "oauth",
    clientId: row.client_id,
    grantId: row.id,
  };
  if (revoked) {
    await logAuthEvent({ action: "oauth.refresh_reused", ...audit });
    await logAuthEvent({
      action: "oauth.grant_revoked",
      ...audit,
      revokedBy: "system",
      reason: "refresh_reused",
    });
  }
  if (!issued) invalid();
  if (!spent)
    await logAuthEvent({ action: "oauth.refresh_reused", ...audit, reason: "within_window" });
  await logAuthEvent({
    action: "oauth.token_issued",
    ...audit,
    grantType: "refresh_token",
    scope,
    refresh: true,
  });
  return tokenResponse(tokens, scope, at);
}

export async function readAccessToken(
  env: PagesEnv,
  token: string,
  { resource, now }: { resource?: string; now?: number } = {},
): Promise<{
  identity: OAuthIdentitySnapshot;
  scope: string;
  clientId: string;
  expiresAt: number;
  grantId: string;
} | null> {
  const at = seconds(now);
  if (!/^pages_at_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const db = await database(env);
  const row = (await statement(
    db,
    `SELECT a.scope AS token_scope, a.expires_at AS token_expires_at,
    g.identity_json, g.client_id, g.id FROM pages_oauth_access_tokens a
    JOIN pages_oauth_grants g ON g.id = a.grant_id WHERE a.token_hash = ?
    AND a.expires_at > ? AND g.expires_at > ? AND g.revoked_at IS NULL AND g.context = ? AND g.resource = ?`,
    await secretHash(token),
    at,
    at,
    contextFor(env),
    resource ?? `${publicOrigin(env)}/mcp`,
  ).first()) as OAuthAccessRow | null;
  return row
    ? {
        identity: JSON.parse(row.identity_json),
        scope: row.token_scope,
        clientId: row.client_id,
        expiresAt: row.token_expires_at,
        grantId: row.id,
      }
    : null;
}

/**
 * Whether an OAuth grant is still live: this deployment's, not revoked and
 * not expired. An upload capability issued under a grant checks this when it
 * is used (asset-uploads.ts), so revoking a connection ends its uploads too.
 * The grant ID authorizes nothing by itself.
 */
export async function oauthGrantActive(
  env: PagesEnv,
  grantId: unknown,
  { now }: { now?: number } = {},
): Promise<boolean> {
  const at = seconds(now);
  if (typeof grantId !== "string" || !secretPattern.test(grantId)) return false;
  const db = await database(env);
  const row = await statement(
    db,
    `SELECT 1 AS live FROM pages_oauth_grants
    WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND context = ?`,
    grantId,
    at,
    contextFor(env),
  ).first();
  return row !== null;
}

/**
 * RFC 7009: unknown tokens/wrong clients succeed without revealing membership.
 */
export async function revokeOAuthToken(
  env: PagesEnv,
  { token, clientId }: { token: string; clientId: unknown },
  { now }: { now?: number } = {},
): Promise<void> {
  const at = seconds(now);
  if (!tokenPattern.test(token) || typeof clientId !== "string") return;
  const db = await database(env),
    hash = await secretHash(token);
  const revoked = (await statement(
    db,
    `UPDATE pages_oauth_grants SET revoked_at = ?
    WHERE client_id = ? AND context = ? AND revoked_at IS NULL AND id IN
    (SELECT grant_id FROM pages_oauth_access_tokens WHERE token_hash = ?
     UNION SELECT grant_id FROM pages_oauth_refresh_tokens WHERE token_hash = ?)
    RETURNING id, client_id, identity_json`,
    at,
    clientId,
    contextFor(env),
    hash,
    hash,
  ).all()) as import("../types/pages.d.ts").PagesD1Result<RevokedGrantRow>;
  for (const grant of revoked.results ?? [])
    await logAuthEvent({
      action: "oauth.grant_revoked",
      principal: snapshotPrincipal(grant.identity_json),
      credential: "oauth",
      clientId: grant.client_id,
      grantId: grant.id,
      revokedBy: "rfc7009",
    });
}

// Grants a person sees as connected agents, newest first.
const LISTED_GRANTS = 100;
// Revoking one grant looks among this many of the account's live grants.
const SEARCHED_GRANTS = 1000;

/**
 * The public handle for a grant in the account's "Connected agents" list.
 * It is a one-way digest, so a handle can't be turned back into the grant id
 * that upload capabilities name, and it differs from the telemetry `grant`
 * reference. It only selects among the caller's own grants.
 */
export async function grantHandle(grantId: string): Promise<string> {
  return secretHash(`pages/grant-handle/v1:${grantId}`);
}

async function accountDatabase(env: PagesEnv, principal: string): Promise<BatchD1Database> {
  boundedString(principal, 512);
  const db = await database(env);
  await backfillGrantPrincipals(db).run();
  return db;
}

async function liveGrantsFor(
  db: PagesD1Database,
  contexts: readonly string[],
  principal: string,
  now: number,
  limit: number,
): Promise<LiveGrantRow[]> {
  const contextClause = contexts.length === 1 ? "context = ?" : "context IN (?, ?)";
  const rows = (await statement(
    db,
    `SELECT id, client_id, scope, created_at, expires_at FROM pages_oauth_grants
    WHERE principal = ? AND ${contextClause} AND revoked_at IS NULL AND expires_at > ?
    ORDER BY created_at IS NULL, created_at DESC, expires_at DESC LIMIT ?`,
    principal,
    ...contexts,
    now,
    limit,
  ).all()) as import("../types/pages.d.ts").PagesD1Result<LiveGrantRow>;
  return rows.results ?? [];
}

/**
 * The account's live grants in this deployment, newest first. No token,
 * grant id or identity snapshot leaves this function: each grant is named by
 * its `grantHandle`. `createdAt` is null for grants issued before it was
 * recorded. Times are seconds.
 */
export async function listGrantsFor(
  env: PagesEnv,
  principal: string,
  { now }: { now?: number } = {},
): Promise<
  Array<{
    handle: string;
    clientId: string;
    scope: string;
    createdAt: number | null;
    expiresAt: number;
  }>
> {
  const at = seconds(now);
  const db = await accountDatabase(env, principal);
  const rows = await liveGrantsFor(db, [contextFor(env)], principal, at, LISTED_GRANTS);
  return Promise.all(
    rows.map(async (row) => ({
      handle: await grantHandle(row.id),
      clientId: row.client_id,
      scope: row.scope,
      createdAt: row.created_at ?? null,
      expiresAt: row.expires_at,
    })),
  );
}

/** Maximum post-`authenticate` wait for the `/api/auth/session` grant probe.
 * The probe starts in parallel with `auth_session`, so normal reads finish
 * before `authenticate` does; this cap bounds a slow or hung D1 read. */
export const EARLY_GRANT_TIMEOUT_MS = 150;

export type EarlyGrantProbe =
  | Readonly<{ kind: "checked"; principal: string; hasGrant: boolean }>
  | Readonly<{ kind: "no_table" }>;

/**
 * Start a read-only check of whether the account named by one of `sessionIds`
 * has at least one live OAuth grant in this deployment, before that session
 * has finished checking. Mirrors `earlyEvidence` in `organization-memberships.ts`
 * so `/api/auth/session` adds zero serial D1 round trips and never writes to D1.
 *
 * The answer is untrusted until `resolveEarlyGrant` checks it against the
 * authenticated session's principal. Never rejects.
 */
export async function earlyHasLiveGrant(
  env: PagesEnv,
  sessionIds: readonly string[],
  { now }: { now?: number } = {},
): Promise<EarlyGrantProbe | undefined> {
  const db = env.DB as PagesD1Database | undefined;
  if (!db?.prepare || !sessionIds.length) return undefined;
  const at = seconds(now);
  const context = contextFor(env);
  const placeholders = sessionIds.map(() => "?").join(", ");
  try {
    // Two indexed branches (`principal = s.principal` first, then legacy
    // unbackfilled `principal IS NULL` rows) short-circuit via LIMIT 1.
    const row = (await statement(
      db,
      `SELECT
        s.principal AS principal,
        EXISTS (
          SELECT 1 FROM pages_oauth_grants
          WHERE principal = s.principal AND context = ? AND revoked_at IS NULL AND expires_at > ?
          UNION ALL
          SELECT 1 FROM pages_oauth_grants
          WHERE principal IS NULL AND context = ? AND revoked_at IS NULL AND expires_at > ?
            AND json_valid(identity_json) AND json_extract(identity_json, '$.principal') = s.principal
          LIMIT 1
        ) AS has_grant
      FROM (
        SELECT json_extract(session_json, '$.principal') AS principal
        FROM oidc_server_sessions
        WHERE id IN (${placeholders})
        LIMIT 1
      ) AS s
      WHERE s.principal IS NOT NULL`,
      context,
      at,
      context,
      at,
      ...sessionIds,
    ).first()) as { principal?: unknown; has_grant?: unknown } | null;
    if (!row || typeof row.principal !== "string" || !row.principal) return undefined;
    return { kind: "checked", principal: row.principal, hasGrant: Boolean(row.has_grant) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table:\s*pages_oauth_grants/i.test(message)) return { kind: "no_table" };
    return undefined;
  }
}

/**
 * Resolve an `EarlyGrantProbe` against the checked session's `principal`,
 * omitting the hint if the probe times out, fails, or names another principal.
 */
export async function resolveEarlyGrant(
  probe: Promise<EarlyGrantProbe | undefined> | undefined,
  principal: string,
  timeoutMs: number = EARLY_GRANT_TIMEOUT_MS,
): Promise<boolean | undefined> {
  if (!probe) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      probe.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
    if (!settled) return undefined;
    if (settled.kind === "no_table") return false;
    return settled.principal === principal ? settled.hasGrant : undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function revokeGrantRows(
  db: PagesD1Database,
  env: PagesEnv,
  sql: string,
  values: unknown[],
  reason: string,
): Promise<number> {
  const revoked = (await statement(
    db,
    sql,
    ...values,
  ).all()) as import("../types/pages.d.ts").PagesD1Result<RevokedGrantRow>;
  for (const grant of revoked.results ?? [])
    await logAuthEvent({
      action: "oauth.grant_revoked",
      principal: snapshotPrincipal(grant.identity_json),
      credential: "oauth",
      clientId: grant.client_id,
      grantId: grant.id,
      revokedBy: "user",
      reason,
    });
  return revoked.results?.length ?? 0;
}

/**
 * A person disconnects one agent from the "Connected agents" list. Only the
 * caller's own live grant can match `handle`. Returns whether a grant was
 * revoked; an unknown or already revoked handle returns false. Its tokens
 * stop working at once, and the auth sweep deletes the rows later.
 */
export async function revokeGrantFor(
  env: PagesEnv,
  principal: string,
  handle: unknown,
  { now }: { now?: number } = {},
): Promise<boolean> {
  const at = seconds(now);
  if (typeof handle !== "string" || !secretPattern.test(handle)) return false;
  const db = await accountDatabase(env, principal);
  const contexts = revocationContextsFor(env);
  const contextClause = contexts.length === 1 ? "context = ?" : "context IN (?, ?)";

  let target: string | undefined;
  for (const row of await liveGrantsFor(db, contexts, principal, at, SEARCHED_GRANTS))
    if ((await grantHandle(row.id)) === handle) target = row.id;
  if (!target) return false;
  const count = await revokeGrantRows(
    db,
    env,
    `UPDATE pages_oauth_grants SET revoked_at = ?
    WHERE id = ? AND principal = ? AND ${contextClause} AND revoked_at IS NULL
    RETURNING id, client_id, identity_json`,
    [at, target, principal, ...contexts],
    "disconnected",
  );
  return count === 1;
}

/**
 * Ends every OAuth connection the account holds in this deployment: its live
 * grants are revoked, so their access and refresh tokens stop working, and its
 * pending consent screens and unexchanged authorization codes are deleted, so
 * an approval already under way can't produce a new grant. Consumed codes stay
 * as replay evidence. Returns the number of grants revoked. The auth sweep
 * (auth-maintenance.ts) deletes the revoked rows later.
 *
 * Pending consents and codes go first. An exchange that already consumed its
 * code has created its grant, which the revocation then finds; one that
 * hasn't finds no code. Each step is a single statement, so a concurrent
 * request sees it whole.
 */
export async function revokeGrantsFor(
  env: PagesEnv,
  principal: string,
  { now, reason = "sign_out_everywhere" }: { now?: number; reason?: string } = {},
): Promise<number> {
  const at = seconds(now);
  const db = await accountDatabase(env, principal);
  const contexts = revocationContextsFor(env);
  const contextClause = contexts.length === 1 ? "context = ?" : "context IN (?, ?)";
  await db.batch([
    statement(
      db,
      `DELETE FROM pages_oauth_consents WHERE principal = ? AND ${contextClause}`,
      principal,
      ...contexts,
    ),
    // consumed_by IS NULL is served by pages_oauth_codes_grant.
    statement(
      db,
      `DELETE FROM pages_oauth_codes WHERE consumed_by IS NULL AND ${contextClause}
      AND CASE WHEN json_valid(identity_json) THEN json_extract(identity_json, '$.principal') END = ?`,
      ...contexts,
      principal,
    ),
  ]);
  return revokeGrantRows(
    db,
    env,
    `UPDATE pages_oauth_grants SET revoked_at = ?
    WHERE principal = ? AND ${contextClause} AND revoked_at IS NULL AND expires_at > ?
    RETURNING id, client_id, identity_json`,
    [at, principal, ...contexts, at],
    reason,
  );
}
