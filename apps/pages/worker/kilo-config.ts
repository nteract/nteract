/** A deployment's Kilo sign-in settings and the Pages identity a Kilo account
 * stands for. The browser sign-in (kilo-handoff.ts) and the agent token
 * (kilo-token.ts) both read them here, so a person is the same principal
 * whichever way they arrive. */

import { isLoopbackHost } from "./http-safety.ts";
import { validProfilePictureUrl } from "./profile-pictures.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type AuthenticatedConnection = import("@nteract/identity").AuthenticatedConnection;
export type KiloClientConfig = {
  appUrl: string;
  audience: string;
  namespace: string;
  secret: string;
};
export type KiloSignInConfig = KiloClientConfig & { origin: string };
export type KiloIdentityAccount = {
  id: string;
  name?: string | null;
  verifiedEmail?: string;
  imageUrl?: string | null;
};

const MIN_SECRET_LENGTH = 32;
// A name Kilo can hold for a deployment, such as `pages-dev`.
const AUDIENCE = /^\S{1,200}$/;

/** How long, from the exchange that reported it, Pages trusts what Kilo said
 * about the organizations an account belongs to. It equals a Kilo browser
 * session's length (`SESSION_SECONDS` in kilo-handoff.ts), which is already
 * how long a person Kilo has blocked keeps a session here: someone removed
 * from an organization keeps its access for at most as long. */
export const KILO_MEMBERSHIP_SECONDS = 8 * 60 * 60;

/**
 * The principal namespace Kilo accounts sign in under on this deployment.
 */
export const kiloPrincipalNamespace = (env: PagesEnv | null | undefined): string =>
  (env?.PAGES_KILO_PRINCIPAL_NAMESPACE as string | undefined)?.trim() || "user:kilo";

/**
 * The principal a Kilo account id stands for in `namespace`: the one
 * encoding sign-in, sharing grants and member search all use.
 */
export const kiloPrincipal = (namespace: string, id: string): string =>
  `${namespace}:${encodeURIComponent(id)}`;

/**
 * The Kilo account id `principal` names in `namespace`, or null when it
 * names none there.
 */
export function kiloAccountId(namespace: string, principal: unknown): string | null {
  const prefix = `${namespace}:`;
  if (typeof principal !== "string" || !principal.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(principal.slice(prefix.length)) || null;
  } catch {
    return null;
  }
}

/**
 * This deployment's Kilo sign-in settings, or null when it doesn't use Kilo.
 * `PAGES_KILO_APP_URL` turns it on and must be a bare `https:` origin; a
 * loopback `http:` origin is accepted only beside the local test issuer flag.
 * `PAGES_KILO_AUDIENCE` is the name Kilo holds this deployment under, and
 * `PAGES_KILO_EXCHANGE_SECRET` is what Kilo checks at the exchange. A set but
 * unusable value, or a missing audience or secret, throws, so a misconfigured
 * deployment fails loudly and never falls back to another sign-in.
 */
export function kiloSignIn(
  env: PagesEnv | null | undefined,
  request: Request,
): KiloSignInConfig | null {
  const client = kiloClient(env);
  if (!client) return null;
  const publicOrigin = env?.NOTEBOOK_CLOUD_PUBLIC_ORIGIN as string | undefined;
  return {
    ...client,
    origin: new URL(publicOrigin || request.url).origin,
  };
}

/**
 * What a server-to-server call to Kilo needs, `{ appUrl, audience, secret,
 * namespace }`, or null when this deployment doesn't use Kilo. The same
 * checks as `kiloSignIn`, without the sign-in's own origin. A deployment that
 * also lists Tailscale logins is misconfigured: every Kilo path, including
 * agent tokens, refuses rather than admit accounts the list doesn't name.
 */
export function kiloClient(env: PagesEnv | null | undefined): KiloClientConfig | null {
  const configured = env?.PAGES_KILO_APP_URL;
  if (!configured) return null;
  if (env.PAGES_TAILSCALE_LOGINS) throw new Error("Kilo sign-in is misconfigured");
  let app;
  try {
    app = new URL(String(configured));
  } catch {
    throw new Error("Kilo sign-in is misconfigured");
  }
  const loopback =
    app.protocol === "http:" &&
    isLoopbackHost(app.hostname) &&
    env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true";
  const audience = env.PAGES_KILO_AUDIENCE;
  const secret = env.PAGES_KILO_EXCHANGE_SECRET;
  if (
    (app.protocol !== "https:" && !loopback) ||
    String(configured).replace(/\/$/, "") !== app.origin ||
    app.username ||
    app.password ||
    typeof audience !== "string" ||
    !AUDIENCE.test(audience) ||
    typeof secret !== "string" ||
    secret.length < MIN_SECRET_LENGTH
  )
    throw new Error("Kilo sign-in is misconfigured");
  return {
    appUrl: app.origin,
    audience,
    namespace: kiloPrincipalNamespace(env),
    secret,
  };
}

/**
 * The identity a Kilo account stands for: its id and, when it has them, its
 * name and the address Kilo verified for it (`account.verifiedEmail`, from
 * kilo-exchange.ts). That address is marked verified, so a browser session
 * made from this identity carries the signed email proof (app-session.ts) and
 * can claim an invitation sent to it.
 */
export function kiloIdentity(
  config: { namespace: string },
  account: KiloIdentityAccount,
): AuthenticatedConnection {
  const principal = kiloPrincipal(config.namespace, account.id);
  const avatarUrl = validProfilePictureUrl(account.imageUrl);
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
      ...(account.name ? { displayName: account.name } : {}),
      ...(avatarUrl && { avatarUrl }),
      ...(account.verifiedEmail ? { email: account.verifiedEmail, emailVerified: true } : {}),
    },
  };
}
