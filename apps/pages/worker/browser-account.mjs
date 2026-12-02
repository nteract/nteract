// @ts-check
import { readServerAccountEmail } from "@nteract/session";
import { authsuIssuer } from "./authsu-config.mjs";
import { recordOidcEvent } from "./auth-events.mjs";
import { rememberedServerAppSession } from "./session-memo.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("../types/pages.d.ts").PagesIdentity} PagesIdentity
 * @typedef {import("../types/pages.d.ts").PagesOrganizationLease} PagesOrganizationLease
 * @typedef {import("@nteract/session").AppSessionEnvironment} AppSessionEnvironment
 * @typedef {Omit<PagesIdentity, "organizations"> & {
 *   avatarUrl?: string;
 *   organizations?: readonly (PagesOrganizationLease & { name?: string })[];
 * }} BrowserAccountIdentity
 * @typedef {{
 *   accountMenu?: {
 *     organizations?: string[];
 *     email?: string;
 *     picture?: string;
 *   };
 * }} BrowserAccountMenuResult
 */

// Every Pages sign-in and renewal uses the same private profile policy,
// including the browser session renewed while connecting an OAuth client.
/**
 * @param {PagesEnv} env
 * @returns {{
 *   onAuthEvent: typeof recordOidcEvent;
 *   retainAccountEmail: boolean;
 *   pictureOrigin: string | null;
 * }}
 */
export function browserSessionOptions(env) {
  return {
    onAuthEvent: recordOidcEvent,
    retainAccountEmail: true,
    pictureOrigin: /** @type {string | null} */ (authsuIssuer(env)),
  };
}

/** HTTPS pictures already load under the viewer policy. Local development
 * additionally admits the configured loopback issuer for images.
 * @param {PagesEnv} env
 * @returns {string | null}
 */
export function localPictureOrigin(env) {
  return env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" &&
    typeof env.PAGES_AUTHSU_URL === "string" &&
    env.PAGES_AUTHSU_URL.startsWith("http://")
    ? /** @type {string | null} */ (authsuIssuer(env))
    : null;
}

/** Private shell metadata for /api/auth/session, separate from the identity peers see.
 * @param {Request} request
 * @param {PagesEnv} env
 * @param {BrowserAccountIdentity} identity
 * @returns {Promise<BrowserAccountMenuResult>}
 */
export async function browserAccountMenu(request, env, identity) {
  if (identity.credentialKind !== "oidc") return {};
  // The exchange uses the id as a placeholder for an unnamed organization.
  const names = (identity.organizations ?? [])
    .filter(
      /** @returns {org is PagesOrganizationLease & { name: string }} */
      (org) => typeof org.name === "string" && org.name !== org.id && !org.name.includes("@"),
    )
    .map(({ name }) => name);
  const picture = identity.avatarUrl ? { picture: identity.avatarUrl } : {};
  if (names.length) return { accountMenu: { organizations: names, ...picture } };
  const session = await rememberedServerAppSession(env, request);
  if (!session || session.principal !== identity.principal) return {};
  const email = await readServerAccountEmail(
    /** @type {AppSessionEnvironment} */ (/** @type {unknown} */ (env)),
    session,
  );
  return email || identity.avatarUrl
    ? { accountMenu: { ...(email && { email }), ...picture } }
    : {};
}
