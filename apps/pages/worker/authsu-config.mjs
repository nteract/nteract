// @ts-check
/** A deployment's authsu sign-in settings and the Pages identity an authsu
 * account stands for. The browser sign-in (authsu-signin.mjs) reads them here.
 *
 * authsu is a standard OAuth 2.1 / OpenID Connect provider. For sign-in, Pages
 * is a public client: authorization code with PKCE, no client secret. The
 * client id is the URL of a client metadata document Pages serves itself
 * (`AUTHSU_CLIENT_PATH`), which authsu fetches to learn the callback. The
 * directory is reached separately, by RFC 8693 token exchange as authsu's one
 * confidential client (authsu-http.mjs), so the sign-in client never holds a
 * secret. */

import { issuerProfilePicture } from "@nteract/session";
import { identityProvider } from "../identity-provider.mjs";
import { isLoopbackHost } from "./http-safety.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("@nteract/identity").AuthenticatedConnection} AuthenticatedConnection
 * @typedef {{
 *   issuer: string;
 *   origin: string;
 *   clientId: string;
 *   callback: string;
 *   resource: string;
 *   namespace: string;
 * }} AuthsuSignInConfig
 * @typedef {{
 *   sub: string;
 *   name?: unknown;
 *   picture?: unknown;
 *   email?: unknown;
 *   iat?: number;
 *   extensionClaims?: Record<string, unknown>;
 *   [key: string]: unknown;
 * }} AuthsuClaims
 */

/** The principal namespace authsu accounts sign in under on this deployment.
 * @param {PagesEnv | null | undefined} env
 * @returns {string}
 */
export const authsuPrincipalNamespace = (env) => {
  const value = env?.PAGES_AUTHSU_PRINCIPAL_NAMESPACE;
  return (typeof value === "string" ? value.trim() : "") || "user:authsu";
};

/** Where Pages serves its client metadata document. authsu's client id is
 * this path on the Pages origin. */
export const AUTHSU_CLIENT_PATH = "/oauth/client.json";
/** Where authsu sends the browser back. It is the same `/oidc` callback every
 * Pages sign-in uses. */
export const AUTHSU_CALLBACK_PATH = "/oidc";
/** What authsu is asked for: who signed in, their name and address, and a
 * refresh token so a session can be renewed. These are OpenID Connect scopes,
 * which every authsu resource accepts. Pages asks for none of the app's own
 * scopes (`pages:read` and the rest): the session cookie is Pages' own
 * authorization, and authsu's per-resource defaults cover the token it holds.
 * authsu's own scopes (`directory:read` and the rest) are invalid at the app
 * resource, so sign-in never asks for them. */
export const AUTHSU_SCOPE = "openid email profile offline_access";

/** A set but unusable authsu setting. Its message names the setting and never
 * carries a value from it. */
export class AuthsuConfigError extends Error {}

/** This deployment's authsu issuer origin, or null when it doesn't use authsu.
 * `PAGES_AUTHSU_URL` turns it on and must be a bare `https:` origin; a
 * loopback `http:` origin is accepted only beside the local test issuer flag.
 * A set but unusable value throws, so a misconfigured deployment fails loudly
 * and never falls back to another sign-in.
 * @param {PagesEnv | null | undefined} env
 * @returns {string | null}
 */
export function authsuIssuer(env) {
  const configured = env?.PAGES_AUTHSU_URL;
  if (!configured || identityProvider(env ?? {}).id !== "authsu") return null;
  let issuer;
  try {
    issuer = new URL(String(configured));
  } catch {
    throw new AuthsuConfigError("PAGES_AUTHSU_URL must be a bare https origin");
  }
  const local = env?.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" && isLoopbackHost(issuer.hostname);
  if (
    (issuer.protocol !== "https:" && !(local && issuer.protocol === "http:")) ||
    String(configured).replace(/\/$/, "") !== issuer.origin ||
    issuer.username ||
    issuer.password
  )
    throw new AuthsuConfigError("PAGES_AUTHSU_URL must be a bare https origin");
  return issuer.origin;
}

/** The one resource Pages names to authsu: its own public origin, in the
 * spelling authsu compares (scheme and host, no path, no trailing slash). authsu
 * issues Pages a grant only for the app resource, compared whole, and answers
 * any other value `invalid_target`. `PAGES_AUTHSU_RESOURCE` is either unset or
 * that same origin. Any other value throws here, and `authsuConfigFailure`
 * turns that into a logged 500 at the Worker entry, so a stale override fails
 * at Pages and not at authsu. Session and OAuth-grant contexts read the variable
 * too, and an unset or equal value leaves them unchanged.
 * @param {PagesEnv | null | undefined} env
 * @param {string} origin
 * @returns {string}
 */
export function authsuResource(env, origin) {
  const raw = env?.PAGES_AUTHSU_RESOURCE;
  const configured = typeof raw === "string" ? raw.trim() : "";
  if (configured && configured !== origin)
    throw new AuthsuConfigError(
      "PAGES_AUTHSU_RESOURCE must be the Pages public origin (authsu accepts only that resource)",
    );
  return origin;
}

/** This deployment's authsu sign-in settings, or null when it doesn't use
 * authsu. The resource is the Pages public origin (`authsuResource`). A set
 * but unusable value throws, so a misconfigured deployment fails loudly and
 * never falls back to another sign-in.
 * @param {PagesEnv} env
 * @param {Request} request
 * @returns {AuthsuSignInConfig | null}
 */
export function authsuSignIn(env, request) {
  const issuer = authsuIssuer(env);
  if (!issuer) return null;
  const configuredOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(configuredOrigin || request.url).origin;
  const resource = authsuResource(env, origin);
  return {
    issuer,
    origin,
    clientId: `${origin}${AUTHSU_CLIENT_PATH}`,
    callback: `${origin}${AUTHSU_CALLBACK_PATH}`,
    resource,
    namespace: authsuPrincipalNamespace(env),
  };
}

/**
 * A 500 for every request past the library route while `PAGES_AUTHSU_URL` is
 * unusable, or while `PAGES_AUTHSU_RESOURCE` differs from
 * `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`; null otherwise, including for a deployment
 * without authsu. It reads `env` alone, as `sessionKeysFailure` does: a
 * deployment that takes its origin from each request has no single origin to
 * compare, so its resource is checked only by the sign-in that meets it.
 * Checking here turns a bad setting into a failed health check, and the log
 * names the setting. An error other than `AuthsuConfigError` (two sign-in
 * providers, an unparseable public origin) is left to the request that meets
 * it.
 * @param {PagesEnv} env
 * @returns {Response | null}
 */
export function authsuConfigFailure(env) {
  try {
    if (!authsuIssuer(env)) return null;
    const rawOrigin = env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
    const publicOrigin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
    if (publicOrigin) authsuResource(env, new URL(publicOrigin).origin);
    return null;
  } catch (error) {
    if (!(error instanceof AuthsuConfigError)) return null;
    console.error("[pages-native]", {
      service: "nteract-pages-native",
      event: "config.authsu_invalid",
      reason: error.message,
      timestamp: new Date().toISOString(),
    });
    return Response.json(
      { error: "Pages is misconfigured", code: "server_misconfigured" },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  }
}

/** The same account must receive the same principal at sign-in and when picked from the directory.
 * @param {string} namespace
 * @param {string} subject
 * @returns {string}
 */
export const authsuPrincipal = (namespace, subject) =>
  `${namespace}:${encodeURIComponent(subject)}`;

/** The identity an authsu account stands for: its id and, when authsu sent
 * them, its name and address. The address is reported as authsu reports it.
 * authsu doesn't verify addresses, so it is never marked verified here, and
 * the session carries no email proof (app-session.ts).
 * @param {Pick<AuthsuSignInConfig, "issuer" | "namespace">} config
 * @param {AuthsuClaims} claims
 * @returns {AuthenticatedConnection}
 */
export function authsuIdentity(config, claims) {
  const principal = authsuPrincipal(config.namespace, claims.sub);
  const name = typeof claims.name === "string" ? claims.name.trim() : "";
  const avatarUrl = issuerProfilePicture(config.issuer, claims.picture);
  const email = typeof claims.email === "string" ? claims.email.trim() : "";
  return {
    principal,
    operator: "browser",
    actorLabel: `${principal}/browser`,
    scope: "owner",
    metadata: {
      // The session label every server session carries (app-session.ts).
      provider: "oidc",
      transport: "host-session-cookie",
      principalNamespace: config.namespace,
      ...(name ? { displayName: name } : {}),
      ...(avatarUrl && { avatarUrl }),
      ...(email ? { email, emailVerified: false } : {}),
    },
  };
}

/** The client metadata document authsu fetches for this deployment: the
 * client's name and the one callback it may use. A public client, so no
 * secret and token endpoint authentication `none`.
 * @param {Pick<AuthsuSignInConfig, "clientId" | "callback">} config
 */
export function authsuClientDocument(config) {
  return {
    client_id: config.clientId,
    client_name: "Pages",
    redirect_uris: [config.callback],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}
