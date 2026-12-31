/** A person's own sign-ins and agent connections, from the Pages web app:
 *
 * - `POST /api/auth/logout-all` signs the account out of every browser and
 *   revokes every agent connection in this deployment.
 * - `GET /api/auth/grants` lists the account's connected agents.
 * - `POST /api/auth/grants/<handle>/revoke` disconnects one of them.
 *
 * Only a browser session cookie may call these. A bearer credential is
 * refused, so an agent can't list or end other connections, nor sign the
 * person out. Writes need this deployment's Origin, as POST /api/auth/logout
 * does (requireSameOrigin); the cookie is SameSite=Lax, and a cross-site GET
 * can't read the JSON. */
import {
  loadServerSession,
  readServerAppSession,
  revokeServerSessionsFor,
  serverSessionCookie,
} from "@nteract/session";
import { withAdmissionReason } from "./admission-reasons.ts";
import { logAuthEvent, sessionRowPrincipal } from "./auth-events.ts";
import { HttpError, json, logFailure, requireSameOrigin } from "./auth.ts";
import { authsuLegacyGrantsEnabled } from "./authsu-config.ts";
import { oauthClientName } from "./oauth-clients.ts";
import { listGrantsFor, revokeGrantFor, revokeGrantsFor } from "./oauth-store.ts";
import { forgetPrincipalSessions } from "./session-memo.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;

const LOGOUT_ALL = "/api/auth/logout-all";
const GRANTS = "/api/auth/grants";
const GRANT_REVOKE = /^\/api\/auth\/grants\/([A-Za-z0-9_-]{43})\/revoke$/;

const nowSeconds = () => Math.floor(Date.now() / 1000);

const signInAgain = (reason: keyof typeof import("./admission-reasons.ts").ADMISSION_REASONS) =>
  withAdmissionReason(new HttpError(401, "Sign in to Pages", "auth_required"), reason);

const iso = (secondsValue: number | null): string | null =>
  typeof secondsValue === "number" && Number.isSafeInteger(secondsValue)
    ? new Date(secondsValue * 1000).toISOString()
    : null;

/**
 * The caller's principal from a browser session cookie. `fresh` also needs
 * the session's access window, as `authenticate` does; signing out
 * everywhere only needs a live session row, as signing out does.
 */
async function sessionPrincipal(
  request: Request,
  env: PagesEnv,
  { fresh }: { fresh: boolean },
): Promise<string> {
  if (request.headers.has("authorization"))
    throw withAdmissionReason(
      new HttpError(403, "Manage sign-ins from Pages in your browser"),
      "credential_scope",
    );
  requireSameOrigin(request, env);
  if (!request.headers.has("cookie")) throw signInAgain("credential_missing");
  const now = nowSeconds();
  const sessionEnv = env as unknown as ServerSessionEnvironment;
  if (fresh) {
    const session = await readServerAppSession(sessionEnv, request, now);
    if (typeof session?.principal !== "string") throw signInAgain("credential_expired");
    return session.principal;
  }
  const principal = sessionRowPrincipal(await loadServerSession(sessionEnv, request, now));
  if (!principal) throw signInAgain("credential_expired");
  return principal;
}

function methodNotAllowed(method: string): Response {
  const response = json({ error: `Use ${method}` }, 405);
  response.headers.set("allow", method);
  return response;
}

async function signOutEverywhere(request: Request, env: PagesEnv): Promise<Response> {
  const principal = await sessionPrincipal(request, env, { fresh: false });
  const publicOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string"
      ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN.trim()
      : "";
  const origin = publicOrigin || new URL(request.url).origin;
  // Agents first: if this fails, the browser is still signed in and can try
  // again. The sessions go next, this one included.
  let agents = await revokeGrantsFor(env, principal);
  const sessions = await revokeServerSessionsFor(
    env as unknown as ServerSessionEnvironment,
    principal,
    origin,
  );
  forgetPrincipalSessions(env, principal);
  // A browser signed in elsewhere could approve an agent between those two
  // steps; a second pass revokes that grant. The sign-out stands if it fails.
  try {
    agents += await revokeGrantsFor(env, principal);
  } catch (error) {
    logFailure(error, "logout-all");
  }
  await logAuthEvent({ action: "sign_out", principal, credential: "oidc", scope: "all" });
  const response = json({ ok: true, sessions, agents });
  response.headers.set(
    "set-cookie",
    serverSessionCookie(env as unknown as ServerSessionEnvironment, "", 0),
  );
  return response;
}

async function connectedAgents(request: Request, env: PagesEnv): Promise<Response> {
  const principal = await sessionPrincipal(request, env, { fresh: true });
  const grants = await listGrantsFor(env, principal);
  const legacy = authsuLegacyGrantsEnabled(env);
  return json({
    agents: grants.map((grant) => ({
      id: grant.handle,
      name: oauthClientName(grant.clientId),
      scope: grant.scope,
      created_at: iso(grant.createdAt),
      expires_at: iso(grant.expiresAt),
      ...(legacy && { reconnect_recommended: true }),
    })),
  });
}

async function disconnectAgent(request: Request, env: PagesEnv, handle: string): Promise<Response> {
  const principal = await sessionPrincipal(request, env, { fresh: true });
  return json({ revoked: await revokeGrantFor(env, principal, handle) });
}

/**
 * The response for one of these routes, or null for any other path.
 */
export async function handleAccountAuth(request: Request, env: PagesEnv): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname === LOGOUT_ALL)
    return request.method === "POST" ? signOutEverywhere(request, env) : methodNotAllowed("POST");
  if (pathname === GRANTS)
    return request.method === "GET" ? connectedAgents(request, env) : methodNotAllowed("GET");
  const revoke = GRANT_REVOKE.exec(pathname);
  if (revoke)
    return request.method === "POST"
      ? disconnectAgent(request, env, revoke[1])
      : methodNotAllowed("POST");
  return null;
}
