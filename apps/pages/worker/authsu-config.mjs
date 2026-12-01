/** A deployment's authsu sign-in settings and the Pages identity an authsu
 * account stands for. The browser sign-in (authsu-signin.mjs) reads them here.
 *
 * authsu is an OAuth 2.1 / OpenID Connect server. Pages is a first-party
 * public client of it: authorization code with PKCE, no client secret. The
 * client id is the URL of a client metadata document Pages serves itself
 * (`AUTHSU_CLIENT_PATH`), which authsu fetches to learn the callback. */

import { identityProvider } from "../identity-provider.mjs";
import { isLoopbackHost } from "./http-safety.mjs";

/** The principal namespace authsu accounts sign in under on this deployment. */
export const authsuPrincipalNamespace = (env) =>
  env?.PAGES_AUTHSU_PRINCIPAL_NAMESPACE?.trim() || "user:authsu";

/** Where Pages serves its client metadata document. authsu's client id is
 * this path on the Pages origin. */
export const AUTHSU_CLIENT_PATH = "/oauth/client.json";
/** Where authsu sends the browser back. It is the same `/oidc` callback every
 * Pages sign-in uses. */
export const AUTHSU_CALLBACK_PATH = "/oidc";
/** What authsu is asked for: who signed in, their name and address, and a
 * refresh token so a session can be renewed. Discovery can also offer directory:read. */
export const AUTHSU_SCOPE = "openid email profile offline_access";

/** This deployment's authsu issuer origin, or null when it doesn't use authsu.
 * `PAGES_AUTHSU_URL` turns it on and must be a bare `https:` origin; a
 * loopback `http:` origin is accepted only beside the local test issuer flag.
 * A set but unusable value throws, so a misconfigured deployment fails loudly
 * and never falls back to another sign-in. */
export function authsuIssuer(env) {
  const configured = env?.PAGES_AUTHSU_URL;
  if (!configured || identityProvider(env).id !== "authsu") return null;
  let issuer;
  try {
    issuer = new URL(String(configured));
  } catch {
    throw new Error("authsu sign-in is misconfigured");
  }
  const local = env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" && isLoopbackHost(issuer.hostname);
  if (
    (issuer.protocol !== "https:" && !(local && issuer.protocol === "http:")) ||
    String(configured).replace(/\/$/, "") !== issuer.origin ||
    issuer.username ||
    issuer.password
  )
    throw new Error("authsu sign-in is misconfigured");
  return issuer.origin;
}

/** This deployment's authsu sign-in settings, or null when it doesn't use
 * authsu. `PAGES_AUTHSU_RESOURCE` is the login resource authsu knows this
 * deployment by; it defaults to the Pages origin. A set but unusable value
 * throws, so a misconfigured deployment fails loudly and never falls back to
 * another sign-in. */
export function authsuSignIn(env, request) {
  const issuer = authsuIssuer(env);
  if (!issuer) return null;
  const origin = new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin;
  const resource = env.PAGES_AUTHSU_RESOURCE?.trim() || origin;
  // A resource indicator is an absolute URI without a fragment. Preserve its
  // spelling because the issuer compares the entire identifier.
  if (!URL.canParse(resource) || /[\s#]/u.test(resource))
    throw new Error("PAGES_AUTHSU_RESOURCE must be an absolute URI without a fragment");
  return {
    issuer,
    origin,
    clientId: `${origin}${AUTHSU_CLIENT_PATH}`,
    callback: `${origin}${AUTHSU_CALLBACK_PATH}`,
    resource,
    namespace: authsuPrincipalNamespace(env),
  };
}

/** The same account must receive the same principal at sign-in and when picked from the directory. */
export const authsuPrincipal = (namespace, subject) =>
  `${namespace}:${encodeURIComponent(subject)}`;

/** Optional public profile image on this deployment's configured issuer.
 * Origin is already validated by authsuIssuer, including local test issuers. */
export function authsuPicture(issuer, picture) {
  if (!issuer || typeof picture !== "string" || picture.length > 2048 || !URL.canParse(picture))
    return null;
  const url = new URL(picture);
  return ["https:", "http:"].includes(url.protocol) &&
    url.origin === issuer &&
    !url.username &&
    !url.password
    ? url.href
    : null;
}

/** The identity an authsu account stands for: its id and, when authsu sent
 * them, its name and address. The address is reported as authsu reports it.
 * authsu doesn't verify addresses, so it is never marked verified here, and
 * the session carries no email proof (app-session.ts). */
export function authsuIdentity(config, claims) {
  const principal = authsuPrincipal(config.namespace, claims.sub);
  const name = typeof claims.name === "string" ? claims.name.trim() : "";
  const avatarUrl = authsuPicture(config.issuer, claims.picture);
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
 * secret and token endpoint authentication `none`. */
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
