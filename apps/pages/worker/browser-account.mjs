import { readServerAccountEmail } from "@nteract/session";
import { authsuIssuer } from "./authsu-config.mjs";
import { recordOidcEvent } from "./auth-events.mjs";
import { rememberedServerAppSession } from "./session-memo.mjs";

// Every Pages sign-in and renewal uses the same private profile policy,
// including the browser session renewed while connecting an OAuth client.
export function browserSessionOptions(env) {
  return {
    onAuthEvent: recordOidcEvent,
    retainAccountEmail: true,
    pictureOrigin: authsuIssuer(env),
  };
}

/** HTTPS pictures already load under the viewer policy. Local development
 * additionally admits the configured loopback issuer for images. */
export function localPictureOrigin(env) {
  return env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" && env.PAGES_AUTHSU_URL?.startsWith("http://")
    ? authsuIssuer(env)
    : null;
}

/** Private shell metadata for /api/auth/session, separate from the identity peers see. */
export async function browserAccountMenu(request, env, identity) {
  if (identity.credentialKind !== "oidc") return {};
  // The exchange uses the id as a placeholder for an unnamed organization.
  const names = (identity.organizations ?? [])
    .filter(({ id, name }) => name !== id && !name.includes("@"))
    .map(({ name }) => name);
  const picture = identity.avatarUrl ? { picture: identity.avatarUrl } : {};
  if (names.length) return { accountMenu: { organizations: names, ...picture } };
  const session = await rememberedServerAppSession(env, request);
  if (session?.principal !== identity.principal) return {};
  const email = await readServerAccountEmail(env, session);
  return email || identity.avatarUrl
    ? { accountMenu: { ...(email && { email }), ...picture } }
    : {};
}
