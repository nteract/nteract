/** Where this deployment's sign-in providers plug into the gateway.
 *
 * The gateway and the OAuth routes call these functions and no provider
 * module directly, so a provider added here needs no edit to `index.ts` or
 * `oauth.ts`, and a merge from upstream only has to keep the hook lines.
 * A deployment turns on at most one method; each returns null or undefined
 * when it isn't the one, and the first to answer wins. Every browser-session
 * renewal passes `browserSessionProvider`, so a session a provider issued is
 * never renewed through the generic OIDC token endpoint. */
import {
  authsuClientDocumentResponse,
  handleAuthsuSignIn,
  authsuSessionProvider,
} from "./authsu-signin.ts";
import { handleKiloSignIn, kiloSessionProvider } from "./kilo-handoff.ts";
import { handleTailscaleSignIn, tailscaleSessionProvider } from "./tailscale-signin.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type ServerSessionProvider = import("@nteract/session").ServerSessionProvider;

/**
 * The renewal provider for this deployment's browser sessions, or undefined
 * when it signs in with plain OIDC.
 */
export function browserSessionProvider(
  env: PagesEnv,
  request: Request,
): ServerSessionProvider | undefined {
  return (
    (authsuSessionProvider(env, request) as ServerSessionProvider | undefined) ??
    tailscaleSessionProvider(env, request) ??
    kiloSessionProvider(env, request)
  );
}

/**
 * Answers `/api/auth/login` and the sign-in callback for a provider that
 * owns them, or null so the generic OIDC routes answer. A provider may name
 * the person as soon as it knows them, before the sign-in finishes.
 */
export async function handleProviderSignIn(
  request: Request,
  env: PagesEnv,
  ctx?: import("./request-hold.ts").WaitUntilContext,
  onIdentified?: (principal: string) => void,
): Promise<Response | null> {
  return (
    (await handleAuthsuSignIn(request, env, fetch, ctx)) ??
    (await handleTailscaleSignIn(request, env)) ??
    (await handleKiloSignIn(request, env, onIdentified))
  );
}

/**
 * Answers GET requests for documents a provider fetches from this
 * deployment (authsu's client metadata), or null. Runs before the OAuth
 * routes, which answer every other `/oauth/` path with a 404.
 */
export function handleProviderDocument(request: Request, env: PagesEnv): Response | null {
  return authsuClientDocumentResponse(request, env);
}
