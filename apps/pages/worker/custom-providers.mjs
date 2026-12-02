// @ts-check
/** Where this deployment's sign-in providers plug into the gateway.
 *
 * The gateway and the OAuth routes call these functions and no provider
 * module directly, so a provider added here needs no edit to `index.mjs` or
 * `oauth.mjs`, and a merge from upstream only has to keep the hook lines.
 * A deployment turns on at most one method; each returns null or undefined
 * when it isn't the one, and the first to answer wins. Every browser-session
 * renewal passes `browserSessionProvider`, so a session a provider issued is
 * never renewed through the generic OIDC token endpoint. */
import {
  authsuClientDocumentResponse,
  handleAuthsuSignIn,
  authsuSessionProvider,
} from "./authsu-signin.mjs";
import { handleKiloSignIn, kiloSessionProvider } from "./kilo-handoff.mjs";
import { handleTailscaleSignIn, tailscaleSessionProvider } from "./tailscale-signin.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("@nteract/session").ServerSessionProvider} ServerSessionProvider
 */

/** The renewal provider for this deployment's browser sessions, or undefined
 * when it signs in with plain OIDC.
 * @param {PagesEnv} env
 * @param {Request} request
 * @returns {ServerSessionProvider | undefined}
 */
export function browserSessionProvider(env, request) {
  return (
    /** @type {ServerSessionProvider | undefined} */ (authsuSessionProvider(env, request)) ??
    tailscaleSessionProvider(env, request) ??
    kiloSessionProvider(env, request)
  );
}

/** Answers `/api/auth/login` and the sign-in callback for a provider that
 * owns them, or null so the generic OIDC routes answer.
 * @param {Request} request
 * @param {PagesEnv} env
 * @returns {Promise<Response | null>}
 */
export async function handleProviderSignIn(request, env) {
  return (
    (await handleAuthsuSignIn(request, env)) ??
    (await handleTailscaleSignIn(request, env)) ??
    (await handleKiloSignIn(request, env))
  );
}

/** Answers GET requests for documents a provider fetches from this
 * deployment (authsu's client metadata), or null. Runs before the OAuth
 * routes, which answer every other `/oauth/` path with a 404.
 * @param {Request} request
 * @param {PagesEnv} env
 * @returns {Response | null}
 */
export function handleProviderDocument(request, env) {
  return authsuClientDocumentResponse(request, env);
}
