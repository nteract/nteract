/** Browser sign-in with a Kilo account, by a redirect through Kilo's web app.
 *
 * `GET /api/auth/login` stores where the person was going under a one-time
 * `state`, sets an HttpOnly cookie that binds the sign-in to this browser,
 * and sends the browser to Kilo. Kilo checks its own session and sends the
 * browser back to `KILO_CALLBACK_PATH` with a code and the same `state`. The
 * callback takes the stored row, trades the code for the person it names,
 * and starts a Pages session.
 *
 * Legacy handoffs take the stored row on the first callback naming its state.
 * Scoped handoffs check the browser and complete the one-use exchange first;
 * a wrong browser or an invalid exchange does not take the stored row.
 * Kilo never sees the landing path and redirects only to the fixed callback.
 *
 * Pages is given an account id, a name, the account's primary email address
 * when Kilo holds proof the account controls it, and the account's
 * organizations, which it records as membership evidence
 * (organization-memberships.ts). It holds no Kilo token, so a session has
 * nothing to renew with. It ends after `SESSION_SECONDS` and the browser
 * signs in again; that is also how long a person Kilo has blocked can keep a
 * session here.
 *
 * The session keeps signed email proof for invitations and a separately sealed
 * address for the browser account menu (app-session.ts). The proof is good for
 * `NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS` (6 hours) from sign-in, so
 * for the first 6 of a session's 8 hours the person can claim an invitation
 * to a Page or a Project sent to that address, and email quota rules apply to
 * them. After that they sign in again to claim one. Without an address from
 * Kilo they can't claim an invitation by email. Company-domain view stays off
 * for Kilo deployments whatever Kilo sends: the Kilo provider reviews no
 * company domains (identity-provider.ts). */
import {
  cookieValue,
  createServerSession,
  randomSecret,
  readServerAppSession,
  secretHash,
  ServerSessionGrantRejected,
} from "@nteract/session";
import { logFailure } from "./auth.ts";
import { browserSessionOptions } from "./browser-account.ts";
import { recordOidcEvent } from "./auth-events.ts";
import { migrateSchema } from "./catalog-index.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { kiloExchangeSecret, kiloIdentity, kiloSignIn } from "./kilo-config.ts";
import {
  organizationDirectory,
  membershipsReady,
  recordOrganizationMemberships,
} from "./organization-memberships.ts";
import {
  exchangeKiloCode,
  exchangeScopedKiloCode,
  KILO_CALLBACK_PATH,
  kiloEnterUrl,
  KiloProtocolError,
  KiloUnavailable,
} from "./kilo-exchange.ts";
import { html } from "./oauth.ts";
import { BodyTooLargeError, readBoundedText, safeReturnTo } from "./http-safety.ts";
import { profilePicturesReady, recordProfilePicture } from "./profile-pictures.ts";
import { PROFILE_NAMESPACE, profilesReady, upsertProfiles } from "./profiles-store.ts";
import { createTiming, NO_TIMING, serverTimingEnabled, withServerTiming } from "./server-timing.ts";
import { brokerMintBinding } from "./sts-broker-auth.ts";
import { canMintServiceTokens } from "./sts-tokens.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type ProviderSessionEnvironment = import("@nteract/session").ProviderSessionEnvironment;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;
export type ServerSessionProvider = import("@nteract/session").ServerSessionProvider;
export type KiloSignInConfig = import("./kilo-config.ts").KiloSignInConfig;
export type KiloHandoffRow = { binding_hash: string; return_to: string; expires_at: number };

const BINDING_COOKIE = "__Host-pages_kilo_handoff";
const LOGIN_PATH = "/api/auth/login";
// How long a person has to get through Kilo's page, sign-in included.
const HANDOFF_SECONDS = 600;
const INLINE_CLEANUP_LIMIT = 100;
// How long a session lasts before the browser signs in again.
const SESSION_SECONDS = 8 * 60 * 60;
const MAX_CODE_LENGTH = 2048;
const MAX_CALLBACK_BODY_BYTES = 16 * 1024;
// The shape `randomSecret` gives a state and a binding.
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const SCOPED_STATE_PREFIX = "s1_";
const SCOPED_STATE = /^s1_[A-Za-z0-9_-]{43}$/;
const codeVerifier = (binding: string, state: string) =>
  secretHash(`pages-handoff:${binding}:${state}`);

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "handoffs",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS kilo_handoffs (
        state_hash TEXT PRIMARY KEY,
        binding_hash TEXT NOT NULL,
        return_to TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "handoffs_expiry_index",
    statements: Object.freeze([
      "CREATE INDEX IF NOT EXISTS kilo_handoffs_expiry ON kilo_handoffs(expires_at)",
    ]),
  }),
]);
const ready = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, { table: "kilo_handoff_schema", migrations: MIGRATIONS }),
);

/**
 * Deletes at most `limit` expired handoff rows. `now` is in seconds, like expires_at.
 */
export async function deleteExpiredKiloHandoffs(
  env: PagesEnv,
  { now, limit }: { now: number; limit: number },
): Promise<number> {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid handoff cleanup time");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid handoff cleanup limit");
  const db = env.DB as PagesD1Database | undefined;
  if (!db) throw new Error("Kilo handoff cleanup requires database storage");
  await ready(db);
  const result = await db
    .prepare(
      `DELETE FROM kilo_handoffs WHERE state_hash IN
    (SELECT state_hash FROM kilo_handoffs WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    )
    .bind(now, limit)
    .run();
  return typeof result.meta?.changes === "number" ? result.meta.changes : 0;
}

/**
 * The provider `serverOidcSessionStatus` needs for a deployment that signs
 * in with Kilo, or undefined when this one doesn't. A Kilo session can't be
 * renewed: the status check ends it as it reaches its expiry, and the browser
 * signs in again through Kilo.
 */
export function kiloSessionProvider(
  env: PagesEnv,
  request: Request,
): ServerSessionProvider | undefined {
  if (!kiloSignIn(env, request)) return undefined;
  return {
    async refresh() {
      throw new ServerSessionGrantRejected();
    },
  };
}

const noStore = (response: Response) => {
  response.headers.set("Cache-Control", "no-store");
  return response;
};

/**
 * The secret this browser's binding cookie holds, or null. Two cookies of
 * the name, or a value that isn't a binding, hold nothing.
 */
function bindingOf(request: Request): string | null {
  const value = cookieValue(request, BINDING_COOKIE);
  return value && SECRET.test(value) ? value : null;
}

/**
 * `GET /api/auth/login`: stores the landing path under a new `state` and
 * sends the browser to Kilo. A browser that already has a binding keeps it,
 * so a sign-in started in a second tab doesn't break the one in the first.
 */
async function beginHandoff(
  request: Request,
  env: PagesEnv,
  config: KiloSignInConfig,
): Promise<Response> {
  const supplied = request.headers.get("origin");
  if (
    (supplied && supplied !== config.origin) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return noStore(new Response("Start sign-in from this Pages site.", { status: 403 }));
  const returnTo = safeReturnTo(new URL(request.url).searchParams.get("return_to"), config.origin);
  const scoped = config.exchange === "scoped";
  const state = `${scoped ? SCOPED_STATE_PREFIX : ""}${randomSecret()}`;
  const binding = bindingOf(request) ?? randomSecret();
  const challenge = scoped ? await secretHash(await codeVerifier(binding, state)) : undefined;
  const now = Math.floor(Date.now() / 1000);
  const db = env.DB as PagesD1Database & { batch: NonNullable<PagesD1Database["batch"]> };
  await db.batch([
    db
      .prepare(
        `DELETE FROM kilo_handoffs WHERE state_hash IN
      (SELECT state_hash FROM kilo_handoffs WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
      )
      .bind(now, INLINE_CLEANUP_LIMIT),
    db
      .prepare(
        "INSERT INTO kilo_handoffs (state_hash, binding_hash, return_to, expires_at) VALUES (?, ?, ?, ?)",
      )
      .bind(await secretHash(state), await secretHash(binding), returnTo, now + HANDOFF_SECONDS),
  ]);
  return noStore(
    new Response(null, {
      status: 302,
      headers: {
        Location: kiloEnterUrl(config.appUrl, { audience: config.audience, state, challenge }),
        "Set-Cookie": `${BINDING_COOKIE}=${binding}; Path=/; Max-Age=${HANDOFF_SECONDS}; HttpOnly; Secure; SameSite=None`,
      },
    }),
  );
}

/**
 * Tells the person a sign-in didn't finish and offers another. The audit log
 * gets the coded reason; the page says nothing about the account.
 */
function signInFailed(status: number, reason: string, returnTo: string = "/"): Response {
  recordOidcEvent({
    type: "sign_in_failed",
    reason,
    phase: "handoff",
    kind: "kilo",
    outcome: "failure_page",
  });
  const retry = `${LOGIN_PATH}?return_to=${encodeURIComponent(returnTo)}`;
  const response = html(
    "Sign-in didn't finish",
    `<p>Pages couldn't finish signing you in with Kilo.</p><p class="setup-actions"><a class="primary setup-action" href="${retry}">Try again</a></p>`,
    status,
  );
  // This page's address holds the code and state Kilo sent.
  response.headers.set("Referrer-Policy", "no-referrer");
  return noStore(response);
}

/**
 * How a callback finishes the sign-in it names. A scoped handoff is already
 * committed to the scoped exchange by its `s1_` state, the browser binding and
 * the challenge Kilo recorded, so it finishes on whatever isolate receives it
 * as long as that isolate can mint the token and answers at this site's
 * origin: a stale bundle that still lists the legacy secret only says how that
 * isolate would start a *new* sign-in. A legacy handoff finishes while this
 * deployment still holds the shared secret, even if it turned scoped sign-in
 * on in the meantime; it is refused only once the secret is actually gone.
 */
function completionFor(
  env: PagesEnv,
  config: KiloSignInConfig,
  request: Request,
  prefixed: boolean,
): { kind: "scoped"; origin: string } | { kind: "secret"; secret: string } | null {
  if (prefixed) {
    const origin = new URL(request.url).origin;
    if (origin !== config.origin || !canMintServiceTokens(env.STS)) return null;
    return { kind: "scoped", origin };
  }
  const secret = kiloExchangeSecret(env);
  return secret === undefined ? null : { kind: "secret", secret };
}

/**
 * Reads callback parameters from the query string on `GET`, or from a bounded
 * `application/x-www-form-urlencoded` body on `POST` after checking `Origin`.
 */
async function readCallbackParams(
  request: Request,
  config: KiloSignInConfig,
): Promise<{ ok: true; params: URLSearchParams } | { ok: false; response: Response }> {
  if (request.method === "GET") {
    return { ok: true, params: new URL(request.url).searchParams };
  }
  const suppliedOrigin = request.headers.get("origin");
  const appOrigin = new URL(config.appUrl).origin;
  if (suppliedOrigin !== null && suppliedOrigin !== appOrigin && suppliedOrigin !== config.origin) {
    return { ok: false, response: signInFailed(403, "callback_origin_mismatch") };
  }
  const mediaType = (request.headers.get("content-type") ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  if (mediaType !== "application/x-www-form-urlencoded") {
    return { ok: false, response: signInFailed(400, "callback_malformed") };
  }
  let bodyText: string;
  try {
    bodyText = await readBoundedText(request.body, MAX_CALLBACK_BODY_BYTES, { fatal: true });
  } catch (error) {
    if (error instanceof BodyTooLargeError || error instanceof TypeError) {
      return { ok: false, response: signInFailed(400, "callback_malformed") };
    }
    throw error;
  }
  return { ok: true, params: new URLSearchParams(bodyText) };
}

/**
 * `GET` or `POST` on the callback: finishes the sign-in Kilo sent back.
 */
async function completeHandoff(
  request: Request,
  env: PagesEnv,
  config: KiloSignInConfig,
  onIdentified?: (principal: string) => void,
): Promise<Response> {
  const parsed = await readCallbackParams(request, config);
  if (!parsed.ok) return parsed.response;
  const params = parsed.params;
  const state = params.get("state");
  const code = params.get("code");
  const prefixed = state !== null && SCOPED_STATE.test(state);
  if (params.has("error")) return signInFailed(400, "provider_error");
  if (
    !state ||
    (!SECRET.test(state) && !prefixed) ||
    !code ||
    code.length > MAX_CODE_LENGTH ||
    params.getAll("state").length !== 1 ||
    params.getAll("code").length !== 1
  )
    return signInFailed(400, "callback_malformed");
  const completion = completionFor(env, config, request, prefixed);
  if (completion === null) return signInFailed(400, "callback_malformed");
  const scoped = completion.kind === "scoped";
  const timing = serverTimingEnabled(env) ? createTiming() : NO_TIMING;
  const total = timing.start("total");
  const now = Math.floor(Date.now() / 1000);
  const db = env.DB as PagesD1Database;
  const stateHash = await secretHash(state);
  const row = (await timing.measure("signin_handoff", () =>
    db
      .prepare(
        scoped
          ? "SELECT binding_hash, return_to, expires_at FROM kilo_handoffs WHERE state_hash = ?"
          : "DELETE FROM kilo_handoffs WHERE state_hash = ? RETURNING binding_hash, return_to, expires_at",
      )
      .bind(stateHash)
      .first(),
  )) as KiloHandoffRow | null;
  if (!row) {
    // A repeated redirect or a restored tab delivers a callback whose sign-in
    // already finished. If this browser has a session, that sign-in worked.
    let session = null;
    try {
      session = await readServerAppSession(
        env as unknown as ServerSessionEnvironment,
        request,
        now,
      );
    } catch {}
    if (session)
      return noStore(
        new Response(null, {
          status: 303,
          headers: { Location: "/", "Referrer-Policy": "no-referrer" },
        }),
      );
    return signInFailed(400, "handoff_missing");
  }
  if (row.expires_at <= now) return signInFailed(400, "handoff_expired");
  const binding = bindingOf(request);
  if (!binding || (await secretHash(binding)) !== row.binding_hash)
    return signInFailed(400, "binding_mismatch");
  const returnTo = safeReturnTo(row.return_to, config.origin);
  // The stores written below check their schemas on first use. Those checks
  // don't depend on Kilo's answer, so they run while it is out. A failed one
  // is left to its store, which checks again and decides what that means.
  const schemas = timing.measure("signin_schema", () =>
    Promise.allSettled([membershipsReady(db), profilePicturesReady(db), profilesReady(db)]),
  );
  let account;
  const sentAt = Date.now();
  try {
    const input = { appUrl: config.appUrl, code, audience: config.audience, state };
    account = await timing.measure("signin_exchange", async () =>
      completion.kind === "scoped"
        ? await exchangeScopedKiloCode(fetch, brokerMintBinding(env), {
            ...input,
            origin: completion.origin,
            verifier: await codeVerifier(binding, state),
          })
        : await exchangeKiloCode(fetch, { ...input, secret: completion.secret }),
    );
  } catch (error) {
    if (error instanceof KiloUnavailable) return signInFailed(503, "kilo_unavailable", returnTo);
    if (error instanceof KiloProtocolError)
      return signInFailed(502, "kilo_protocol_error", returnTo);
    throw error;
  } finally {
    // An answer sent over a running check could cancel it. The check would
    // then hold its place in this isolate until its attempt expires.
    await schemas;
  }
  if (account.refused === "client") return signInFailed(503, "exchange_refused_client", returnTo);
  if (account.refused === "account") return signInFailed(403, "exchange_refused_account", returnTo);
  if (account.refused) return signInFailed(400, "exchange_refused_code", returnTo);
  const identity = kiloIdentity(config, account);
  if (
    scoped &&
    !(await timing.measure("signin_claim", () =>
      db
        .prepare(
          "DELETE FROM kilo_handoffs WHERE state_hash = ? AND expires_at > ? RETURNING state_hash",
        )
        .bind(stateHash, Math.floor(Date.now() / 1000))
        .first(),
    ))
  )
    return signInFailed(400, "handoff_missing");
  // Kilo has named the person and this handoff can't be used again. What is
  // left writes their account and session.
  onIdentified?.(identity.principal);
  // Never rejects: a picture is a cache, and doesn't decide the sign-in.
  const picture = recordProfilePicture(db, identity.principal, account.imageUrl, sentAt);
  const profiles = upsertProfiles(
    db,
    [
      {
        namespace: PROFILE_NAMESPACE.USER,
        subjectId: identity.principal,
        displayName: account.name,
        imageUrl: account.imageUrl,
      },
      ...account.organizations.map((org) => ({
        namespace: PROFILE_NAMESPACE.ORG,
        subjectId: org.id,
        displayName: org.name,
      })),
    ],
    sentAt,
  ).catch((error) => logFailure(error, "kilo-profiles"));
  // A session is created only over a stored answer: a session over a failed
  // write would read an older listing, one this answer may have removed
  // organizations from.
  try {
    const directory = organizationDirectory(env);
    if (!directory) throw new Error("Kilo organization directory unavailable");
    const { organizations, credential, capabilities } = directory.memberships(account);
    await timing.measure("signin_account", () =>
      recordOrganizationMemberships(
        env,
        identity.principal,
        organizations,
        sentAt,
        credential,
        capabilities,
      ),
    );
  } catch {
    return signInFailed(503, "membership_unrecorded", returnTo);
  } finally {
    await Promise.all([picture, profiles]);
  }
  const sessionCookie = await timing.measure("signin_session", () =>
    createServerSession(
      request,
      env as unknown as ProviderSessionEnvironment,
      {
        identity,
        expiresAt: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
        bundle: { kind: "kilo-handoff", appUrl: config.appUrl, userId: account.id },
      },
      browserSessionOptions(env),
    ),
  );
  total();
  // Only a finished sign-in carries its timings: a refusal says nothing more
  // to a caller who hasn't proved who they are.
  return withServerTiming(
    noStore(
      new Response(null, {
        status: 303,
        headers: {
          Location: returnTo,
          "Set-Cookie": sessionCookie,
          "Referrer-Policy": "no-referrer",
        },
      }),
    ),
    timing,
  );
}

/**
 * Kilo sign-in's routes. Returns null for any other path, and for every path
 * when this deployment doesn't use Kilo, so the caller's own routes answer.
 * `onIdentified` hears who is signing in once Kilo has vouched for them, while
 * their account and session are still being written.
 */
export async function handleKiloSignIn(
  request: Request,
  env: PagesEnv,
  onIdentified?: (principal: string) => void,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== LOGIN_PATH && pathname !== KILO_CALLBACK_PATH) return null;
  const config = kiloSignIn(env, request);
  if (!config) return null;
  if (pathname === LOGIN_PATH) {
    if (request.method !== "GET") return noStore(new Response(null, { status: 405 }));
    await ready(env.DB as PagesD1Database);
    return beginHandoff(request, env, config);
  }
  if (request.method !== "GET" && request.method !== "POST")
    return noStore(new Response(null, { status: 405 }));
  await ready(env.DB as PagesD1Database);
  return completeHandoff(request, env, config, onIdentified);
}
