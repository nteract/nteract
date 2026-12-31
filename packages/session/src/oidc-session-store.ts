import { isLoopbackHostname } from "@nteract/identity";
import type { SessionDatabase, SessionDatabaseValue } from "./session-database.ts";
import type { CloudAppSession } from "./app-session.ts";
import {
  SESSION_KEYRING_MAX_KEYS,
  sessionKeyByKid,
  sessionKeyring,
  splitSealed,
  type SessionKey,
  type SessionKeyring,
} from "./session-keyring.ts";

export interface ServerSessionEnvironment {
  DB?: SessionDatabase;
  NOTEBOOK_CLOUD_OIDC_FLOW?: string;
  NOTEBOOK_CLOUD_APP_SESSION_SECRET?: string;
  NOTEBOOK_CLOUD_APP_SESSION_KEYS?: string;
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN?: string;
  NOTEBOOK_CLOUD_LOCAL_OIDC?: string;
  NOTEBOOK_CLOUD_OIDC_ISSUER?: string;
  NOTEBOOK_CLOUD_OIDC_CLIENT_ID?: string;
  PAGES_AUTHSU_URL?: string;
  PAGES_AUTHSU_RESOURCE?: string;
  PAGES_AUTHSU_PRINCIPAL_NAMESPACE?: string;
}

/** The session cookie's name on every deployment. Read and write the cookie
 * under `serverSessionCookieName(env)`, which a local server extends. */
export const SERVER_SESSION_COOKIE = "__Host-nteract_cloud_server_session";
export const SERVER_SESSION_IDLE_SECONDS = 6 * 60 * 60;
export const SERVER_SESSION_ABSOLUTE_SECONDS = 7 * 24 * 60 * 60;

export const OIDC_SESSION_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS oidc_login_transactions (
    state_hash TEXT PRIMARY KEY, binding_hash TEXT NOT NULL,
    context TEXT NOT NULL, sealed TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS oidc_login_expiry ON oidc_login_transactions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS oidc_server_sessions (
    id TEXT PRIMARY KEY, context TEXT NOT NULL, session_json TEXT NOT NULL,
    sealed TEXT NOT NULL, access_expires_at INTEGER NOT NULL,
    idle_expires_at INTEGER NOT NULL, absolute_expires_at INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    retry_after INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS oidc_session_expiry ON oidc_server_sessions(idle_expires_at)`,
];

// How many of the objects above exist. A read, so an isolate whose database is
// already set up makes one round trip and no write before its first session.
const OIDC_SCHEMA_OBJECTS = `SELECT count(*) AS present FROM sqlite_master WHERE name IN (
  'oidc_login_transactions', 'oidc_login_expiry', 'oidc_server_sessions', 'oidc_session_expiry')`;

// Bindings whose schema is in place. Only settled readiness is cached: a
// caller never awaits another caller's pending setup, so one that hangs can't
// hold every later caller. Concurrent first callers each run the idempotent
// schema; a host that wants one run at a time serializes them itself.
const schemas = new WeakSet<SessionDatabase>();

export function serverOidcEnabled(env: ServerSessionEnvironment): boolean {
  return env.NOTEBOOK_CLOUD_OIDC_FLOW === "server";
}

/** Returns the caller's own binding, so a Worker keeps its full D1 type. */
export async function oidcDatabase<Environment extends ServerSessionEnvironment>(
  env: Environment,
): Promise<NonNullable<Environment["DB"]>> {
  const db = env.DB;
  if (!db) throw new Error("Server sign-in requires database storage");
  if (!schemas.has(db)) {
    const found = await db.prepare(OIDC_SCHEMA_OBJECTS).first<{ present: number }>();
    if (found?.present !== OIDC_SESSION_SCHEMA.length)
      for (const sql of OIDC_SESSION_SCHEMA) await db.prepare(sql).run();
    schemas.add(db);
  }
  return db;
}

export type ExpiredOidcTable = "oidc_login_transactions" | "oidc_server_sessions";

const EXPIRED_OIDC_ROWS: Record<ExpiredOidcTable, string> = {
  oidc_login_transactions: `DELETE FROM oidc_login_transactions WHERE state_hash IN
    (SELECT state_hash FROM oidc_login_transactions WHERE expires_at <= ?1
     ORDER BY expires_at LIMIT ?2)`,
  oidc_server_sessions: `DELETE FROM oidc_server_sessions WHERE id IN
    (SELECT id FROM oidc_server_sessions WHERE idle_expires_at <= ?1 OR absolute_expires_at <= ?1
     ORDER BY idle_expires_at LIMIT ?2)`,
};

/**
 * Deletes at most `limit` expired rows from one sign-in table and returns the
 * number deleted. Expiry matches what `loadServerSession` and the callback
 * already refuse, so no usable row is removed. `now` is in seconds.
 */
export async function deleteExpiredOidcRows(
  env: ServerSessionEnvironment,
  table: ExpiredOidcTable,
  now: number,
  limit: number,
): Promise<number> {
  const sql = EXPIRED_OIDC_ROWS[table];
  if (!sql) throw new Error("Unknown sign-in table");
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid sign-in cleanup time");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid sign-in cleanup limit");
  const db = await oidcDatabase(env);
  const result = await db.prepare(sql).bind(now, limit).run();
  const changes = result.meta.changes;
  return typeof changes === "number" ? changes : 0;
}

export interface ServerSessionRow {
  id: string;
  context: string;
  session_json: string;
  sealed: string;
  access_expires_at: number;
  idle_expires_at: number;
  absolute_expires_at: number;
  generation: number;
  lease: string | null;
  lease_until: number;
  retry_after: number;
}

export function serverSessionContext(env: ServerSessionEnvironment, origin: string): string {
  if (env.PAGES_AUTHSU_URL) {
    return JSON.stringify([
      "authsu",
      env.PAGES_AUTHSU_URL.replace(/\/$/, ""),
      origin,
      env.PAGES_AUTHSU_RESOURCE?.trim() || origin,
      env.PAGES_AUTHSU_PRINCIPAL_NAMESPACE?.trim() || "user:authsu",
    ]);
  }
  return JSON.stringify([
    env.NOTEBOOK_CLOUD_OIDC_ISSUER?.trim(),
    env.NOTEBOOK_CLOUD_OIDC_CLIENT_ID?.trim(),
    origin,
  ]);
}

/** Record the kind of the verified grant next to its session projection.
 * Older readers ignore this field; its absence means the sealed bundle must
 * establish provenance before this reader accepts a legacy shared context. */
export function serializeServerSession(
  session: CloudAppSession,
  bundle: Record<string, unknown>,
): string {
  return JSON.stringify({
    ...session,
    bundleKind: typeof bundle.kind === "string" ? bundle.kind : null,
  });
}

export interface ServerSessionLookupEntry {
  readonly kid: string;
  readonly id: string;
}

export interface ServerSessionLookup {
  readonly entries: readonly ServerSessionLookupEntry[];
  readonly origin: string;
}

async function loadServerSessionByIds(
  env: ServerSessionEnvironment,
  ids: readonly string[],
  context: string,
  now: number,
): Promise<ServerSessionRow | null> {
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > SESSION_KEYRING_MAX_KEYS ||
    ids.some((id) => typeof id !== "string" || !id) ||
    typeof context !== "string" ||
    !context
  )
    return null;
  const db = await oidcDatabase(env);
  const row = await db
    .prepare(`SELECT * FROM oidc_server_sessions WHERE ${idMatch([...ids])}
    AND idle_expires_at > ? AND absolute_expires_at > ?`)
    .bind(...ids, now, now)
    .first<ServerSessionRow>();
  if (!row || row.context !== context) return null;
  const { bundleKind } = JSON.parse(row.session_json) as { bundleKind?: string | null };
  if (env.PAGES_AUTHSU_URL) {
    // The low-level lookup by IDs may be handed a previously computed
    // context. Bind it to the issuer that this deployment expects today.
    const origin = JSON.parse(context)[2];
    return bundleKind === "authsu" &&
      typeof origin === "string" &&
      serverSessionContext(env, origin) === context
      ? row
      : null;
  }
  if (bundleKind !== undefined) return bundleKind === "authsu" ? null : row;

  // Before authsu had its own context its rows shared generic OIDC's binding.
  // Never accept those old rows as a different provider, even with fresh proof.
  try {
    const bundle = await openServerSecret<Record<string, unknown>>(
      env,
      row.sealed,
      `session:${row.id}:${row.context}`,
    );
    return bundle.kind === "authsu" ? null : row;
  } catch {
    return null;
  }
}

/**
 * Derives the non-secret D1 lookup entries (`{ kid, id }[]`) and expected
 * public origin for a request's server session cookie, without exposing the
 * raw cookie token. Tagging each ID with its keyring `kid` lets later
 * re-checks reject sessions whose signing key was retired.
 */
export async function serverSessionLookup(
  env: ServerSessionEnvironment,
  request: Request,
): Promise<ServerSessionLookup | null> {
  const token = cookieValue(request, serverSessionCookieName(env));
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const keys = requiredKeyring(env).keys;
  const entries = await Promise.all(
    keys.map(async (key) => ({
      kid: key.kid,
      id: await sessionIdFor(key, token),
    })),
  );
  const origin = new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN?.trim() || new URL(request.url).origin)
    .origin;
  return { entries, origin };
}

export async function loadServerSession(
  env: ServerSessionEnvironment,
  request: Request,
  now: number,
): Promise<ServerSessionRow | null> {
  const lookup = await serverSessionLookup(env, request);
  if (!lookup) return null;
  return loadServerSessionByIds(
    env,
    lookup.entries.map((entry) => entry.id),
    serverSessionContext(env, lookup.origin),
    now,
  );
}

export async function readServerAppSession(
  env: ServerSessionEnvironment,
  request: Request,
  now: number,
): Promise<CloudAppSession | null> {
  const row = await loadServerSession(env, request, now);
  if (!row || row.access_expires_at <= now) return null;
  const session: CloudAppSession = JSON.parse(row.session_json);
  return session.expiresAt > now ? session : null;
}

/**
 * Re-reads an existing server OIDC session by its HMAC-derived lookup IDs and
 * expected context, without holding the raw session cookie token.
 */
export async function readServerAppSessionByIds(
  env: ServerSessionEnvironment,
  ids: readonly string[],
  context: string,
  now: number,
): Promise<CloudAppSession | null> {
  const row = await loadServerSessionByIds(env, ids, context, now);
  if (!row || row.access_expires_at <= now) return null;
  const session: CloudAppSession = JSON.parse(row.session_json);
  return session.expiresAt > now ? session : null;
}

/**
 * Re-reads a server OIDC session from a `ServerSessionLookup` stored without
 * the raw cookie token. Filters out any lookup ID whose `kid` is no longer in
 * the current keyring and recomputes the expected context from `env` so
 * key retirement and issuer/client/origin changes take effect on re-check.
 */
export async function readServerAppSessionByLookup(
  env: ServerSessionEnvironment,
  lookup: ServerSessionLookup,
  now: number,
): Promise<CloudAppSession | null> {
  if (
    !lookup ||
    !Array.isArray(lookup.entries) ||
    lookup.entries.length < 1 ||
    lookup.entries.length > SESSION_KEYRING_MAX_KEYS ||
    typeof lookup.origin !== "string" ||
    !lookup.origin
  )
    return null;
  const expectedOrigin = new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN?.trim() || lookup.origin).origin;
  if (expectedOrigin !== lookup.origin) return null;
  const activeKids = new Set(requiredKeyring(env).keys.map((key) => key.kid));
  const ids = lookup.entries
    .filter(
      (entry) =>
        entry &&
        typeof entry.kid === "string" &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        activeKids.has(entry.kid),
    )
    .map((entry) => entry.id);
  if (!ids.length) return null;
  return readServerAppSessionByIds(env, ids, serverSessionContext(env, expectedOrigin), now);
}

/** Status requests renew idle time without manufacturing new identity proof. */
export async function touchServerSession(
  env: ServerSessionEnvironment,
  request: Request,
  row: ServerSessionRow,
  now: number,
): Promise<ServerSessionRow | null> {
  if (row.access_expires_at <= now || row.idle_expires_at > now + SERVER_SESSION_IDLE_SECONDS / 2)
    return row;
  const expiresAt = Math.min(now + SERVER_SESSION_IDLE_SECONDS, row.absolute_expires_at);
  const session: CloudAppSession = JSON.parse(row.session_json);
  const db = await oidcDatabase(env);
  await db
    .prepare(`UPDATE oidc_server_sessions SET idle_expires_at = ?, session_json = ?
    WHERE id = ? AND generation = ? AND idle_expires_at > ? AND absolute_expires_at > ? AND idle_expires_at < ?`)
    .bind(
      expiresAt,
      JSON.stringify({ ...session, expiresAt: Math.min(row.access_expires_at, expiresAt) }),
      row.id,
      row.generation,
      now,
      now,
      expiresAt,
    )
    .run();
  // Logout, refresh or another touch may have won while we were awaiting D1.
  return loadServerSession(env, request, now);
}

export async function revokeServerSession(
  env: ServerSessionEnvironment,
  request: Request,
): Promise<void> {
  const token = cookieValue(request, serverSessionCookieName(env));
  if (!token) return;
  const db = await oidcDatabase(env);
  const ids = await serverSessionIds(env, token);
  await db
    .prepare(`DELETE FROM oidc_server_sessions WHERE ${idMatch(ids)}`)
    .bind(...ids)
    .run();
}

// One id is the single-key query unchanged; a keyring matches any of its ids.
function idMatch(ids: readonly string[]): string {
  return ids.length === 1 ? "id = ?" : `id IN (${ids.map(() => "?").join(", ")})`;
}

// An expression index, so finding an account's sessions needs no new column
// and the sign-in code that writes session_json stays as it is. Only
// revokeServerSessionsFor creates and uses it.
const SESSION_PRINCIPAL_INDEX = `CREATE INDEX IF NOT EXISTS oidc_session_principal
  ON oidc_server_sessions(json_extract(session_json, '$.principal'))`;
const principalIndexes = new WeakSet<SessionDatabase>();

/**
 * Deletes every server session `principal` holds for this deployment's issuer,
 * client and `origin`, including the caller's own, and returns how many. A
 * refresh that held one of them fails its generation-and-lease check, so it
 * can't bring a session back. A session created after this runs survives.
 */
export async function revokeServerSessionsFor(
  env: ServerSessionEnvironment,
  principal: string,
  origin: string,
): Promise<number> {
  if (typeof principal !== "string" || !principal || principal.length > 512)
    throw new Error("Invalid principal");
  const db = await oidcDatabase(env);
  if (!principalIndexes.has(db)) {
    await db.prepare(SESSION_PRINCIPAL_INDEX).run();
    principalIndexes.add(db);
  }
  const result = await db
    .prepare(`DELETE FROM oidc_server_sessions
    WHERE json_extract(session_json, '$.principal') = ? AND context = ?`)
    .bind(principal, serverSessionContext(env, new URL(origin).origin))
    .run();
  const changes = result.meta.changes;
  return typeof changes === "number" ? changes : 0;
}

/**
 * The name this server's session cookie has. Cookies ignore the port, so on a
 * local development server the name carries it: servers on one loopback host
 * would otherwise overwrite and clear each other's session. Local means the
 * local OIDC issuer is on and the configured public origin is plain HTTP on a
 * loopback name. The request never decides, and every other server uses
 * `SERVER_SESSION_COOKIE` itself.
 */
export function serverSessionCookieName(env: ServerSessionEnvironment): string {
  const origin = env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN?.trim();
  if (env.NOTEBOOK_CLOUD_LOCAL_OIDC !== "true" || !origin) return SERVER_SESSION_COOKIE;
  const url = new URL(origin);
  return url.protocol === "http:" && isLoopbackHostname(url.hostname)
    ? `${SERVER_SESSION_COOKIE}_${url.port || "80"}`
    : SERVER_SESSION_COOKIE;
}

export function serverSessionCookie(
  env: ServerSessionEnvironment,
  token: string,
  maxAge = SERVER_SESSION_IDLE_SECONDS,
): string {
  return `${serverSessionCookieName(env)}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function cookieValue(request: Request, name: string): string | null {
  const matches = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  return matches.length === 1 ? matches[0]!.slice(name.length + 1) : null;
}

export function randomSecret(): string {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}

export async function secretHash(value: string): Promise<string> {
  return encode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  );
}

/** The session id a new row stores: the token's HMAC under the active key. */
export async function serverSessionId(
  env: ServerSessionEnvironment,
  token: string,
): Promise<string> {
  return sessionIdFor(requiredKeyring(env).active, token);
}

/**
 * Every id `token` may be stored under, active key first. A row keeps the id
 * it was created with: the id is the primary key, the refresh and touch
 * fences, and part of the sealed bundle's binding, so moving a row to the
 * active key's id would need a reseal racing a refresh that holds a lease on
 * the old id. A row under a retiring key is found here until it expires,
 * which takes at most `SERVER_SESSION_ABSOLUTE_SECONDS`, the rotation overlap.
 */
export async function serverSessionIds(
  env: ServerSessionEnvironment,
  token: string,
): Promise<string[]> {
  return Promise.all(requiredKeyring(env).keys.map((key) => sessionIdFor(key, token)));
}

function requiredKeyring(env: ServerSessionEnvironment): SessionKeyring {
  const keyring = sessionKeyring(env);
  if (!keyring) throw new Error("Server sign-in requires a session secret");
  return keyring;
}

async function sessionIdFor(key: SessionKey, token: string): Promise<string> {
  const hmac = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return encode(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        hmac,
        new TextEncoder().encode(`nteract/server-session-id/v1:${token}`),
      ),
    ),
  );
}

async function encryptionKey(key: SessionKey): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key.secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: new TextEncoder().encode("nteract/server-oidc/v1"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Seals with the active key: `kid.iv.ct` under a keyring, the bare `iv.ct`
 * when only `NOTEBOOK_CLOUD_APP_SESSION_SECRET` is configured.
 */
export async function sealServerSecret(
  env: ServerSessionEnvironment,
  value: unknown,
  binding: string,
): Promise<string> {
  const keyring = requiredKeyring(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(binding) },
    await encryptionKey(keyring.active),
    new TextEncoder().encode(JSON.stringify(value)),
  );
  const sealed = `${encode(iv)}.${encode(new Uint8Array(bytes))}`;
  return keyring.source === "keyring" ? `${keyring.active.kid}.${sealed}` : sealed;
}

/** Opens with the key its kid names; a bare `iv.ct` is `k1`. An unknown kid fails. */
export async function openServerSecret<T>(
  env: ServerSessionEnvironment,
  value: string,
  binding: string,
): Promise<T> {
  const {
    kid,
    rest: [iv, ciphertext, extra],
  } = splitSealed(value);
  const key = sessionKeyByKid(requiredKeyring(env), kid);
  if (!key || !iv || !ciphertext || extra !== undefined)
    throw new Error("Invalid encrypted session");
  const bytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decode(iv), additionalData: new TextEncoder().encode(binding) },
    await encryptionKey(key),
    decode(ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(bytes));
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );
}

export async function conditionalSessionUpdate(
  db: SessionDatabase,
  row: ServerSessionRow,
  lease: string,
  set: string,
  values: SessionDatabaseValue[],
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE oidc_server_sessions SET ${set} WHERE id = ? AND generation = ? AND lease = ?`)
    .bind(...values, row.id, row.generation, lease)
    .run();
  return result.meta.changes === 1;
}
