// A person's browser session for a test's env. Only a browser session, or an
// OAuth grant holding pages:share, may share (auth.ts maySharePages), so the
// fixtures share as the signed-in person rather than with their API key.
import {
  createServerAppSession,
  oidcDatabase,
  randomSecret,
  sealServerSecret,
  serverSessionContext,
  serverSessionCookieName,
  serverSessionId,
} from "@nteract/session";

export const SESSION_SECRET = "fixture-only-session-secret-".repeat(2);

const SHARING_OPERATIONS = new Set([
  "get_access",
  "manage_access",
  "get_page_access",
  "manage_page_access",
  "get_project_access",
  "manage_project_access",
]);
const SHARING_PATHS = new Set(["/internal/access", "/internal/space/access"]);

/** Whether a fixture sends this call with the person's browser session. */
export const sharesAsPerson = (path, operation) =>
  SHARING_PATHS.has(path) || SHARING_OPERATIONS.has(operation);

/** The headers a signed-in browser at `origin` sends for `principal`, whose
 * session this stores in `env.DB`. */
export async function browserSession(env, principal, { origin, displayName = principal }) {
  await oidcDatabase(env);
  const now = Math.floor(Date.now() / 1000);
  const token = randomSecret();
  const id = await serverSessionId(env, token);
  const context = serverSessionContext(env, origin);
  const session = await createServerAppSession(
    env,
    {
      principal,
      metadata: {
        provider: "oidc",
        principalNamespace: principal.slice(0, principal.lastIndexOf(":")),
        displayName,
      },
    },
    id,
    now + 300,
    now,
  );
  await env.DB.prepare(
    `INSERT INTO oidc_server_sessions
    (id, context, session_json, sealed, access_expires_at, idle_expires_at, absolute_expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      context,
      JSON.stringify(session),
      await sealServerSecret(env, {}, `session:${id}:${context}`),
      now + 300,
      now + 300,
      now + 300,
    )
    .run();
  return { cookie: `${serverSessionCookieName(env)}=${token}`, origin };
}
