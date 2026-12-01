import type { AuthenticatedConnection } from "@nteract/identity";
import {
  beginServerOidcLogin as beginSharedServerOidcLogin,
  completeServerOidcLogin as completeSharedServerOidcLogin,
  serverOidcSessionStatus as sharedServerOidcSessionStatus,
  type ServerOidcCallbackOptions,
  type ServerOidcEnvironment as SharedServerOidcEnvironment,
  type ServerOidcSessionOptions,
} from "@nteract/session";
import type { Env as NotebookEnvironment } from "./cloudflare-types.ts";
import { cloudLog } from "./observability.ts";
import { readCanonicalPrincipalForSession } from "./storage.ts";

export {
  createServerSession,
  deleteServerOidcSession,
  renewalStep,
  serverOidcCallbackFailurePage,
  ServerOidcIdentityRejected,
  ServerSessionGrantRejected,
  type RenewalStep,
  type ServerOidcAuthEvent,
  type ServerOidcAuthEventListener,
  type ServerOidcCallbackFailure,
  type ServerOidcCallbackOptions,
  type ServerOidcSessionOptions,
  type ServerSessionGrant,
  type ServerSessionProvider,
} from "@nteract/session";

// Server login also serves small celld applications without notebook rooms.
export type ServerOidcEnvironment = Omit<NotebookEnvironment, "NOTEBOOK_ROOMS"> &
  SharedServerOidcEnvironment;

export function beginServerOidcLogin(
  request: Request,
  env: ServerOidcEnvironment,
): Promise<Response> {
  return beginSharedServerOidcLogin(request, env, { log: cloudLog });
}

export function completeServerOidcLogin(
  request: Request,
  env: ServerOidcEnvironment,
  syncProfile: (identity: AuthenticatedConnection) => Promise<void>,
  options: ServerOidcCallbackOptions = {},
): Promise<Response> {
  return completeSharedServerOidcLogin(request, env, syncProfile, {
    log: cloudLog,
    ...options,
  });
}

export function serverOidcSessionStatus(
  request: Request,
  env: ServerOidcEnvironment,
  syncProfile: (identity: AuthenticatedConnection) => Promise<void>,
  options: ServerOidcSessionOptions = {},
): Promise<Response> {
  return sharedServerOidcSessionStatus(request, env, syncProfile, {
    log: cloudLog,
    resolveCanonicalPrincipal: (principal) => readCanonicalPrincipalForSession(env, principal),
    ...options,
  });
}
