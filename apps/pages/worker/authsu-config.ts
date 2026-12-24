/** A deployment's authsu sign-in settings and the Pages identity an authsu
 * account stands for. The browser sign-in (authsu-signin.ts) reads them here.
 *
 * authsu is a standard OAuth 2.1 / OpenID Connect provider. For sign-in, Pages
 * is a public client: authorization code with PKCE, no client secret. The
 * client id is the URL of a client metadata document Pages serves itself
 * (`AUTHSU_CLIENT_PATH`), which authsu fetches to learn the callback. The
 * directory is reached separately, by RFC 8693 token exchange as authsu's one
 * confidential client (authsu-http.ts), so the sign-in client never holds a
 * secret. */

import { issuerProfilePicture, parseOidcSigningAlgorithms } from "@nteract/session";
import { identityProvider } from "../identity-provider.ts";
import { serverMisconfiguredResponse } from "./error-page.ts";
import { isLoopbackHost } from "./http-safety.ts";
import { validPageLimit } from "./quota-rule-match.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type AuthenticatedConnection = import("@nteract/identity").AuthenticatedConnection;
export type AuthsuSignInConfig = {
  issuer: string;
  origin: string;
  clientId: string;
  callback: string;
  resource: string;
  namespace: string;
  signingAlgorithms?: string;
};
export type AuthsuClaims = {
  sub: string;
  name?: unknown;
  picture?: unknown;
  email?: unknown;
  iat?: number;
  extensionClaims?: Record<string, unknown>;
  numericExtensionClaims?: Record<string, unknown>;
  [key: string]: unknown;
};

/** Optional numeric ID-token or introspection claim naming an account's Page quota entitlement. */
export const AUTHSU_PAGE_LIMIT_CLAIM = "pages_page_limit";

export function authsuPageLimit(
  claims:
    | {
        numericExtensionClaims?: Record<string, unknown>;
        [key: string]: unknown;
      }
    | null
    | undefined,
): number | undefined {
  const raw =
    claims?.numericExtensionClaims?.[AUTHSU_PAGE_LIMIT_CLAIM] ?? claims?.[AUTHSU_PAGE_LIMIT_CLAIM];
  return validPageLimit(raw) ? (raw as number) : undefined;
}

/**
 * The principal namespace authsu accounts sign in under on this deployment.
 */
export const authsuPrincipalNamespace = (env: PagesEnv | null | undefined): string => {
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

/**
 * This deployment's authsu issuer origin, or null when it doesn't use authsu.
 * `PAGES_AUTHSU_URL` turns it on and must be a bare `https:` origin; a
 * loopback `http:` origin is accepted only beside the local test issuer flag.
 * A set but unusable value throws, so a misconfigured deployment fails loudly
 * and never falls back to another sign-in.
 */
export function authsuIssuer(env: PagesEnv | null | undefined): string | null {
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

export type AuthsuOAuthMode = "authsu" | "pages" | "transition";

/** Which OAuth authorization server handles agent grants when browser sign-in
 * uses authsu. Unset, empty, or `authsu` uses authsu only; `pages` keeps Pages
 * as the agent OAuth server; `transition` advertises authsu for new clients
 * while keeping refresh and revocation available for existing Pages grants. */
export function authsuOAuthMode(env: PagesEnv | null | undefined): AuthsuOAuthMode {
  const raw = env?.PAGES_AUTHSU_OAUTH_MODE;
  if (raw === undefined) return "authsu";
  if (typeof raw !== "string")
    throw new AuthsuConfigError("PAGES_AUTHSU_OAUTH_MODE must be authsu, pages, or transition");
  const mode = raw.trim();
  if (!mode || mode === "authsu") return "authsu";
  if (mode === "pages" || mode === "transition") return mode;
  throw new AuthsuConfigError("PAGES_AUTHSU_OAUTH_MODE must be authsu, pages, or transition");
}

/** Allow a deployment switching to authsu to drain its existing Pages grants. */
export function authsuLegacyGrantsEnabled(env: PagesEnv): boolean {
  return authsuIssuer(env) !== null && authsuOAuthMode(env) === "transition";
}

/**
 * The one resource Pages names to authsu: its own public origin, in the
 * spelling authsu compares (scheme and host, no path, no trailing slash). authsu
 * issues Pages a grant only for the app resource, compared whole, and answers
 * any other value `invalid_target`. `PAGES_AUTHSU_RESOURCE` is either unset or
 * that same origin. Any other value throws here, and `authsuConfigFailure`
 * turns that into a logged 500 at the Worker entry, so a stale override fails
 * at Pages and not at authsu. Session and OAuth-grant contexts read the variable
 * too, and an unset or equal value leaves them unchanged.
 */
export function authsuResource(env: PagesEnv | null | undefined, origin: string): string {
  const raw = env?.PAGES_AUTHSU_RESOURCE;
  const configured = typeof raw === "string" ? raw.trim() : "";
  if (configured && configured !== origin)
    throw new AuthsuConfigError(
      "PAGES_AUTHSU_RESOURCE must be the Pages public origin (authsu accepts only that resource)",
    );
  return origin;
}

export function authsuSigningAlgorithms(env: PagesEnv | null | undefined): string | undefined {
  const raw = env?.PAGES_AUTHSU_SIGNING_ALGORITHMS;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new AuthsuConfigError("PAGES_AUTHSU_SIGNING_ALGORITHMS must be a string");
  }
  try {
    parseOidcSigningAlgorithms(raw);
  } catch {
    throw new AuthsuConfigError(
      "PAGES_AUTHSU_SIGNING_ALGORITHMS must list only RS256, ML-DSA-65, or ML-DSA-87",
    );
  }
  return raw;
}

/**
 * This deployment's authsu sign-in settings, or null when it doesn't use
 * authsu. The resource is the Pages public origin (`authsuResource`). A set
 * but unusable value throws, so a misconfigured deployment fails loudly and
 * never falls back to another sign-in.
 */
export function authsuSignIn(
  env: PagesEnv,
  request: Pick<Request, "url">,
): AuthsuSignInConfig | null {
  const issuer = authsuIssuer(env);
  if (!issuer) return null;
  const configuredOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(configuredOrigin || request.url).origin;
  const resource = authsuResource(env, origin);
  const signingAlgorithms = authsuSigningAlgorithms(env);
  return {
    issuer,
    origin,
    clientId: `${origin}${AUTHSU_CLIENT_PATH}`,
    callback: `${origin}${AUTHSU_CALLBACK_PATH}`,
    resource,
    namespace: authsuPrincipalNamespace(env),
    ...(signingAlgorithms !== undefined ? { signingAlgorithms } : {}),
  };
}

/**
 * A 500 for every request past the library route while `PAGES_AUTHSU_URL` is
 * unusable, while `PAGES_AUTHSU_OAUTH_MODE` or `PAGES_AUTHSU_SIGNING_ALGORITHMS`
 * is invalid, or while `PAGES_AUTHSU_RESOURCE` differs from
 * `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`; null otherwise, including for a deployment
 * without authsu. It reads `env` alone,
 * as `sessionKeysFailure` does: a deployment that takes its origin from each
 * request has no single origin to compare, so its resource is checked only by
 * the sign-in that meets it. Checking here turns a bad setting into a failed
 * health check, and the log names the setting. An error other than
 * `AuthsuConfigError` (two sign-in providers, an unparseable public origin) is
 * left to the request that meets it.
 */
export function authsuConfigFailure(env: PagesEnv, request?: Request): Response | null {
  try {
    if (!authsuIssuer(env)) return null;
    authsuOAuthMode(env);
    authsuSigningAlgorithms(env);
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
    return serverMisconfiguredResponse(request);
  }
}

/**
 * The same account must receive the same principal at sign-in and when picked from the directory.
 */
export const authsuPrincipal = (namespace: string, subject: string): string =>
  `${namespace}:${encodeURIComponent(subject)}`;

/**
 * The identity an authsu account stands for: its id and, when authsu sent
 * them, its name and address. The address is reported as authsu reports it.
 * authsu doesn't verify addresses, so it is never marked verified here, and
 * the session carries no email proof (app-session.ts).
 */
export function authsuIdentity(
  config: Pick<AuthsuSignInConfig, "issuer" | "namespace">,
  claims: AuthsuClaims,
): AuthenticatedConnection {
  const principal = authsuPrincipal(config.namespace, claims.sub);
  const name = typeof claims.name === "string" ? claims.name.trim() : "";
  const avatarUrl = issuerProfilePicture(config.issuer, claims.picture);
  const email = typeof claims.email === "string" ? claims.email.trim() : "";
  const entitledPageLimit = authsuPageLimit(claims);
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
      ...(entitledPageLimit !== undefined ? { entitledPageLimit } : {}),
    },
  };
}

/**
 * The client metadata document authsu fetches for this deployment: the
 * client's name and the one callback it may use. A public client, so no
 * secret and token endpoint authentication `none`.
 */
export function authsuClientDocument(config: Pick<AuthsuSignInConfig, "clientId" | "callback">) {
  return {
    client_id: config.clientId,
    client_name: "Pages",
    redirect_uris: [config.callback],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}
