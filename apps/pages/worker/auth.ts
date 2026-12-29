import { TABLE_ERROR_CODES } from "../shared/tables.ts";
import { readServerAppSessionByLookup, serverSessionLookup } from "@nteract/session";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { readAccessToken } from "./oauth-store.ts";
import { oauthDriverName } from "./oauth-clients.ts";
import { domainAccessForIdentity } from "./domain-access.ts";
import { withAdmissionReason } from "./admission-reasons.ts";
import { verifyApiKey } from "./api-key-verifier.ts";
import { identityProvider } from "../identity-provider.ts";
import { firstApiKeyUse, logAuthEvent } from "./auth-events.ts";
import { clientProvenance } from "./client-provenance.ts";
import { REVISION_PATTERN } from "./revisions.ts";
import { kiloIdentity } from "./kilo-config.ts";
import { kiloToken, kiloTokenAccount } from "./kilo-token.ts";
import { authsuIdentity } from "./authsu-config.ts";
import { IDENTITY_PROVIDER, canonicalAgentId, requireActor } from "../model/author.ts";
import {
  AUTHSU_PAGES_READ_SCOPE,
  AUTHSU_PAGES_SHARE_SCOPE,
  AuthsuActorInvalid,
  AuthsuIntrospectionUnavailable,
  AuthsuNotConfigured,
  authsuResource,
  introspectAccessToken,
  isAuthsuAccessToken,
  scopesFor,
  type AuthsuResourceConfig,
} from "./authsu-resource.ts";
import { recordAuthsuOrganization } from "./authsu-signin.ts";
import { tailscalePrincipalAllowed } from "./tailscale-config.ts";
import {
  organizationDirectory,
  earlyEvidence,
  type EarlyEvidence,
  organizationLeases,
  recordOrganizationMemberships,
} from "./organization-memberships.ts";
import { rememberedServerAppSession } from "./session-memo.ts";
import { timingFor } from "./server-timing.ts";
import { editRefusalFields } from "./edit-refusal.ts";
import { BodyTooLargeError, readBoundedText } from "./http-safety.ts";
import { validPageLimit } from "./quota-rule-match.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type PagesDomainAccess = import("../types/pages.d.ts").PagesDomainAccess;
export type PagesOrganizationLease = import("../types/pages.d.ts").PagesOrganizationLease;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;
export type ServerSessionLookup = import("@nteract/session").ServerSessionLookup;
export type DomainIdentity = import("./domain-access.ts").DomainIdentity;
export type EmailProofMetadata = import("./domain-access.ts").EmailProofMetadata;
export type KiloTokenAccount = import("./kilo-token.ts").KiloTokenAccount;
export type AuthenticatedPagesIdentity = PagesIdentity & {
  driver: string;
  displayName: string;
  accountDisplayName?: string | null;
  canShare?: boolean;
  grantId?: string;
  verifiedEmail?: string;
  verifiedEmailUntil?: number;
  emailProof?: EmailProofMetadata;
  agentIcon?: string;
  agentAvatar?: string;
  clientProvenance?: NonNullable<ReturnType<typeof clientProvenance>>;
};
export type ErrorLike = {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  status?: unknown;
  code?: unknown;
  retryable?: unknown;
  retryAfterMs?: unknown;
  cause?: unknown;
  errors?: unknown;
  operation?: unknown;
  details?: Record<string, unknown> | null;
};

export class HttpError extends Error {
  status: number;

  code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function driverLabel(request: Request): string {
  const value =
    request.headers.get("x-pages-driver") ??
    new URL(request.url).searchParams.get("driver") ??
    (request.headers.has("authorization") ? "API" : "Browser");
  // Reject control characters in labels sent to other clients.
  // eslint-disable-next-line no-control-regex
  if (!value.trim() || value.length > 80 || /[\x00-\x1f\x7f]/.test(value))
    throw new HttpError(400, "Invalid driver label");
  return value.trim();
}

/**
 * "Browser" means a person in the Pages web app, signed in with a cookie;
 * viewers show such a session by name alone (viewer/activity.ts). A request
 * that carries a bearer credential (API key, Pages OAuth token or Kilo agent
 * token) is a client acting for the account, so a "Browser" label from it reads as "API".
 * Other labels pass through.
 */
export function bearerDriver(driver: string): string {
  return driver.toLowerCase() === "browser" ? "API" : driver;
}

/** An agent's optional session label, such as "release agent", so two
 * sessions of one account and harness show and key as separate agents. It is
 * trusted like the driver: it always sits under the authenticated account.
 * A blank label means no label. Clients fill the header from config
 * templates such as `{env:PAGES_AGENT}`, which send "" when the variable is
 * unset. */
const MAX_AGENT_LABEL = 80;

export function agentLabel(request: Request): string | undefined {
  const value =
    request.headers.get("x-pages-agent") ?? new URL(request.url).searchParams.get("agent");
  if (value === null || !value.trim()) return undefined;
  // eslint-disable-next-line no-control-regex
  if (value.length > MAX_AGENT_LABEL || /[\x00-\x1f\x7f]/.test(value))
    throw new HttpError(
      400,
      `The X-Pages-Agent label is at most ${MAX_AGENT_LABEL} characters, with no control characters; this one has ${value.length}`,
      "invalid_agent_label",
    );
  return value.trim();
}

/**
 * A presence tag for the MCP session a request belongs to. Pages issues the
 * `Mcp-Session-Id` on initialize and clients echo it, so two sessions on one
 * credential show as two agents. The tag is a digest scoped to the account,
 * so the raw session id never reaches other participants.
 */
export async function sessionTag(request: Request, principal: string): Promise<string | undefined> {
  // Only the MCP endpoint, and the worker's own forwards from it to internal
  // routes, carry a session. Elsewhere the header is ignored, never rejected.
  const path = new URL(request.url).pathname;
  if (path !== "/mcp" && !path.startsWith("/internal/")) return undefined;
  const value = request.headers.get("mcp-session-id");
  if (value === null) return undefined;
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(value)) throw new HttpError(400, "Invalid MCP session id");
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${principal}\u0000${value}`)),
  );
  return Array.from(bytes.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const mcpSession = async (request: Request, principal: string): Promise<{ session?: string }> => {
  const session = await sessionTag(request, principal);
  return session ? { session } : {};
};

/**
 * Where a person connects an agent: absolute from the configured public
 * origin, or the bare path when none is configured. Never the request URL.
 */
function connectLink(env: PagesEnv): string {
  try {
    const originEnv = env as unknown as { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string };
    return `${pagesPublicOrigin(originEnv)}/connect`;
  } catch {
    return "/connect";
  }
}

/**
 * The refusal for a request that presents no credential at all. For a
 * provider with API keys it names the header API clients send and where a
 * person gets a key. For one without, it sends the client to OAuth.
 */
export const credentialRequired = (env: PagesEnv): HttpError => {
  const key = identityProvider(env).apiKey;
  return withAdmissionReason(
    new HttpError(
      401,
      key
        ? `Send Authorization: Bearer <${key.name}>; see ${connectLink(env)}`
        : `This deployment has no API keys. Connect your MCP client by OAuth; see ${connectLink(env)}`,
      "auth_required",
    ),
    "credential_missing",
  );
};

/**
 * The refusal for a bearer that is not a Pages OAuth access token, on a
 * deployment whose provider has no API keys.
 */
const apiKeysUnsupported = (env: PagesEnv): HttpError =>
  withAdmissionReason(
    new HttpError(
      401,
      `This deployment does not accept API keys. Connect your MCP client by OAuth; see ${connectLink(env)}`,
      "api_keys_unsupported",
    ),
    "credential_invalid",
  );

export function requireSameOrigin(request: Request, env: PagesEnv): void {
  const configuredOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(configuredOrigin || request.url).origin;
  const supplied = request.headers.get("origin");
  if ((supplied && supplied !== origin) || request.headers.get("sec-fetch-site") === "cross-site")
    throw withAdmissionReason(new HttpError(403, "Use this Pages origin"), "origin_rejected");
  const changesState =
    !["GET", "HEAD", "OPTIONS"].includes(request.method) ||
    request.headers.get("upgrade")?.toLowerCase() === "websocket";
  const credentialless = !request.headers.has("authorization") && !request.headers.has("cookie");
  // A new MCP client needs a 401 challenge to discover OAuth before it has a
  // credential. This exception never authorizes an operation or a foreign Origin.
  const discoveringMcp = new URL(request.url).pathname === "/mcp" && credentialless;
  if (
    changesState &&
    !discoveringMcp &&
    !request.headers.has("authorization") &&
    supplied !== origin
  ) {
    // The Origin check guards the ambient cookie. With no credential at all
    // there is nothing to forge, and the request can only fail sign-in.
    if (credentialless) throw credentialRequired(env);
    throw withAdmissionReason(new HttpError(403, "Origin is required"), "origin_rejected");
  }
}

/** The routes a Pages OAuth token or a Kilo agent token may reach: the MCP
 * endpoint, `GET /whoami`, `extra`, and the internal hops the tool routes
 * forward to, which the gateway never exposes. */
const AGENT_ROUTES = Object.freeze([
  "/mcp",
  "/internal/catalog",
  "/internal/tool",
  "/internal/create",
  // A Project member's create_page, forwarded to the owner's Catalog, which
  // refuses the owner and checks the member's role.
  "/internal/project-create",
  // read_page: the Project host checks membership before returning module hints.
  "/internal/project-modules",
  "/internal/trash",
  "/internal/restore",
  "/internal/purge",
  "/internal/assets/authorize",
  // delete_project: the content document's impact, then the Space's removal.
  // Both hosts check the caller owns the Project themselves.
  "/internal/content-impact",
  "/internal/space/create",
  "/internal/space/read",
  "/internal/space/update",
  "/internal/space/delete",
  "/internal/space/access",
  "/internal/access",
  // The table object asks each Page it is on what the caller may do there.
  "/internal/table-access",
]);

function onAgentRoute(request: Request, extra: readonly (string | RegExp)[] = []): boolean {
  const { pathname } = new URL(request.url);
  return (
    (pathname === "/whoami" && request.method === "GET") ||
    AGENT_ROUTES.includes(pathname) ||
    extra.some((route) => (typeof route === "string" ? route === pathname : route.test(pathname)))
  );
}

/** The JSON routes a Kilo agent token or an authsu token may reach beyond
 * /mcp: /api/tools, the page listing, and one tag of one Page (`PUT` or
 * `DELETE`). Pages OAuth grants stay MCP-only. */
const KILO_ROUTES = Object.freeze([
  "/api/tools",
  "/api/pages",
  /^\/api\/pages\/[^/]+\/tags\/[^/]+$/,
  "/api/agents",
  /^\/api\/agents\/[^/]+(?:\/avatar)?$/,
]);

/** Whether `request` carries a bearer shaped like an authsu access token on a
 * deployment that signs in with authsu, so a refusal of it takes the authsu
 * challenge. Only the shape is read: no token is sent anywhere. */
export function presentsAuthsuToken(request: Request, env: PagesEnv): boolean {
  const match = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match || !isAuthsuAccessToken(match[1])) return false;
  try {
    return authsuResource(env, request) !== null;
  } catch {
    return false;
  }
}

/** The routes only a token holding `pages:share` reaches: the hops the sharing
 * tools forward to. */
const SHARING_ROUTES = Object.freeze(["/internal/space/access", "/internal/access"]);

/** The refusal for an OAuth token without `pages:share`. An agent relays it, so
 * it names both things a person can do. */
export const SHARING_PERMISSION_REQUIRED =
  "Pages sharing permission is required. Ask the person to use the Share button in the browser, or to reconnect this client and allow sharing.";

/** Whether this credential may read or change who has access. A browser session
 * is the person. An agent may only with an OAuth grant on which a person
 * allowed `pages:share`. Any other kind, such as an API key or a Kilo token,
 * has nowhere to record that choice, so it may not. */
export const maySharePages = (identity: { credentialKind?: string; canShare?: boolean }): boolean =>
  identity.credentialKind === "oidc" ||
  (identity.credentialKind === "oauth" && identity.canShare === true);

/** The code a credential that may not share is refused with. Only OAuth can be
 * granted the scope, so only its refusal carries the scope code. */
export const sharingRefusalCode = (identity: { credentialKind?: string }) =>
  identity.credentialKind === "oauth" ? "oauth_insufficient_scope" : "sharing_not_allowed";

/** Refuses a credential that may not share (maySharePages). */
export function requireSharing(identity: { credentialKind?: string; canShare?: boolean }): void {
  if (maySharePages(identity)) return;
  if (identity.credentialKind === "oauth")
    throw new HttpError(403, SHARING_PERMISSION_REQUIRED, sharingRefusalCode(identity));
  throw new HttpError(
    403,
    "This credential can't manage sharing. Ask the person to use the Share button in the browser, or to connect this client with OAuth and allow sharing.",
    sharingRefusalCode(identity),
  );
}

/** The scopes an authsu token needs on this request's route, for the `scope`
 * of an `insufficient_scope` challenge: `pages:share` on the sharing hops and
 * `pages:read` elsewhere (writing needs `pages:write`, which only the tool
 * knows). */
export function authsuScopesNeeded(request: Request): string[] {
  const { pathname } = new URL(request.url);
  return [SHARING_ROUTES.includes(pathname) ? AUTHSU_PAGES_SHARE_SCOPE : AUTHSU_PAGES_READ_SCOPE];
}

function insufficientScope(message: string): HttpError {
  return withAdmissionReason(
    new HttpError(403, message, "oauth_insufficient_scope"),
    "credential_scope",
  );
}

/** The identity of a request carrying an authsu access token, or a refusal.
 * Limited to the MCP and agent REST routes: no sync socket, no browser route
 * and no raw asset read. */
async function authenticateAuthsuToken(
  request: Request,
  env: PagesEnv,
  authsu: AuthsuResourceConfig,
  token: string,
): Promise<AuthenticatedPagesIdentity> {
  const timing = timingFor(request);
  if (!onAgentRoute(request, KILO_ROUTES))
    throw withAdmissionReason(
      new HttpError(403, "This credential is limited to Pages agent tools"),
      "credential_scope",
    );
  let answer;
  try {
    answer = await timing.measure("auth_session", () =>
      introspectAccessToken(authsu, token, { env }),
    );
  } catch (error) {
    if (error instanceof AuthsuActorInvalid) {
      void logAuthEvent({
        action: "oauth.token_refused",
        credential: "oauth",
        reason: "actor_invalid",
      });
      throw withAdmissionReason(
        new HttpError(401, "Reconnect your Pages client", "oauth_invalid_token"),
        "credential_invalid",
      );
    }
    if (
      !(error instanceof AuthsuIntrospectionUnavailable) &&
      !(error instanceof AuthsuNotConfigured)
    )
      throw error;
    void logAuthEvent({
      action: "oauth.token_refused",
      credential: "oauth",
      reason:
        error instanceof AuthsuNotConfigured
          ? env?.PAGES_AUTHSU_CLIENT_SECRET
            ? "authsu_client_secret_unusable"
            : "authsu_not_configured"
          : "authsu_unavailable",
    });
    throw withAdmissionReason(
      Object.assign(new Error("Susu sign-in is unavailable. Retry the request."), {
        status: 503,
        code: "sign_in_unavailable",
        retryable: true,
      }),
      "credential_unverified",
    );
  }
  if (!answer.active) {
    void logAuthEvent({
      action: "oauth.token_refused",
      credential: "oauth",
      reason: "invalid_token",
    });
    throw withAdmissionReason(
      new HttpError(401, "Reconnect your Pages client", "oauth_invalid_token"),
      "credential_invalid",
    );
  }
  const { canRead, canWrite, canShare } = scopesFor(answer.scopes);
  if (SHARING_ROUTES.includes(new URL(request.url).pathname) && !canShare)
    throw insufficientScope(SHARING_PERMISSION_REQUIRED);
  if (!canRead) throw insufficientScope("Pages read permission is required");
  const identity = authsuIdentity(
    { issuer: authsu.issuer, namespace: authsu.namespace },
    { sub: answer.subject },
  );
  try {
    await recordAuthsuOrganization(env, identity.principal, answer.organizationId, Date.now());
  } catch {
    throw withAdmissionReason(
      Object.assign(new Error("Susu sign-in is unavailable. Retry the request."), {
        status: 503,
        code: "sign_in_unavailable",
        retryable: true,
      }),
      "credential_unverified",
    );
  }
  let actor: { id: string } | undefined;
  if (answer.actorId) {
    try {
      actor = { id: canonicalAgentId(IDENTITY_PROVIDER.AUTHSU, answer.actorId) };
    } catch {
      throw new HttpError(401, "Invalid actor", "actor_invalid");
    }
  }
  return accountAccess(
    request,
    {
      principal: identity.principal,
      // authsu's introspection names no person, so the principal stands in.
      displayName: identity.principal,
      accountDisplayName: null,
      // Host-assigned label: an agent holds this grant when authsu names an
      // actor, and the person themselves otherwise. Client-supplied headers do
      // not override verified authsu actor attribution.
      driver: actor ? "Agent" : "API",
      ...(actor && { actor }),
      ...(await mcpSession(request, identity.principal)),
      canWrite,
      canShare,
      credentialKind: "oauth",
      namespace: authsu.namespace,
      ...(answer.pageLimit !== undefined && { entitledPageLimit: answer.pageLimit }),
      expiresAt: answer.expiresAt,
    },
    env,
  );
}

/** Kilo token answers whose membership evidence is in D1. The token lease
 * hands every request the same answer object until it ends, so once one
 * request's write of an answer succeeds, later requests on it write nothing.
 *
 * Only that settled fact is shared, never a pending write: a gateway request
 * that awaited another request's promise could be cut off when that request
 * responds (isolate-setup.ts says why). So, as with the token lease
 * (kilo-token-lease.ts), each request does its own waiting. A request that
 * finds its answer not yet recorded writes it itself and marks the answer
 * only after its own write succeeds. Requests that arrive together at the
 * start of a lease each write the same answer with the same send time, which
 * the fenced write leaves as it is.
 *
 * A request whose write fails gets a retryable 503 `sign_in_unavailable` and
 * marks nothing, so the next request writes again. It does not go on without
 * organization leases instead: that would answer the person's organization
 * Pages with access denials a retry would reverse. Either way no request
 * authenticates with evidence older than the answer it holds. */

const recordedAnswers: WeakSet<KiloTokenAccount> = new WeakSet();

async function recordExchange(
  env: PagesEnv,
  principal: string,
  account: KiloTokenAccount,
): Promise<void> {
  if (recordedAnswers.has(account)) return;
  try {
    const directory = organizationDirectory(env);
    if (!directory) throw new Error("Organization directory unavailable");
    const { organizations, credential, capabilities } = directory.memberships(account);
    await recordOrganizationMemberships(
      env,
      principal,
      organizations,
      account.verifiedAt,
      credential,
      capabilities,
    );
  } catch (cause) {
    throw withAdmissionReason(
      Object.assign(new Error("Kilo sign-in is unavailable. Retry the request."), {
        status: 503,
        code: "sign_in_unavailable",
        retryable: true,
        cause,
      }),
      "credential_unverified",
    );
  }
  recordedAnswers.add(account);
}

/**
 * The identity with the audience leases its evidence supports: a company
 * domain lease and one lease per organization. Each host derives them again
 * from the credential; no identity carries them between hosts. A Page host
 * applies it to an upload capability's identity too (index.ts `identify`).
 * `early` is a read of the organization evidence that is already under way
 * (`earlyEvidence`).
 */
export async function withDomainAccess<T extends DomainIdentity>(
  identity: T,
  env: PagesEnv,
  early?: Promise<EarlyEvidence | null>,
): Promise<
  Readonly<
    T & { domainAccess?: PagesDomainAccess; organizations?: readonly PagesOrganizationLease[] }
  >
> {
  if ("actor" in identity) {
    try {
      requireActor(identity as { actor?: unknown });
    } catch {
      throw withAdmissionReason(
        new HttpError(401, "Reconnect your Pages client", "oauth_invalid_token"),
        "credential_invalid",
      );
    }
  }
  const domainAccess = await domainAccessForIdentity(env, identity);
  const organizations = await organizationLeases(env, identity, undefined, early);
  return Object.freeze({
    ...identity,
    ...(domainAccess && { domainAccess }),
    ...(organizations.length && { organizations: Object.freeze(organizations) }),
  });
}

export type AuthenticateOptions = {
  /** Extra pathnames a `pages_*` OAuth MCP token may reach on this call
   * (used by `/api/tools` only for `report_comment_activity`). */
  oauthRoutes?: readonly (string | RegExp)[];
};

/**
 * The caller's identity from its credential. On a request the gateway
 * times (server-timing.ts) this is `auth`: checking the credential is
 * `auth_session` and reading its audience leases is `auth_account`.
 */
export async function authenticate(
  request: Request,
  env: PagesEnv,
  options?: AuthenticateOptions,
): Promise<AuthenticatedPagesIdentity> {
  return timingFor(request).measure("auth", () => authenticateRequest(request, env, options));
}

/**
 * withDomainAccess for `authenticate`, timed as `auth_account`. With an
 * `early` read under way, that is only the wait that remains for it.
 */
const accountAccess = (
  request: Request,
  identity: AuthenticatedPagesIdentity,
  env: PagesEnv,
  early?: Promise<EarlyEvidence | null>,
): Promise<AuthenticatedPagesIdentity> =>
  timingFor(request).measure("auth_account", () => withDomainAccess(identity, env, early));

async function authenticateRequest(
  request: Request,
  env: PagesEnv,
  options?: AuthenticateOptions,
): Promise<AuthenticatedPagesIdentity> {
  const timing = timingFor(request);
  requireSameOrigin(request, env);
  const driver = driverLabel(request);
  const agent = agentLabel(request);
  const provenance = clientProvenance(request, agent);
  const provenanceAssertion = provenance ? { clientProvenance: provenance } : {};
  const requestAssertions = {
    ...provenanceAssertion,
    ...(provenance?.assertions.agent?.icon && { agentIcon: provenance.assertions.agent.icon }),
  };
  const authorization = request.headers.get("authorization");
  if (authorization) {
    if (!/^Bearer \S+$/i.test(authorization)) throw new HttpError(401, "Use a bearer credential");
    const token = authorization.slice(7);
    // An upload capability (asset-uploads.ts) sent as a bearer credential is
    // refused here, so it never reaches the API-key provider. API keys are
    // JWT-shaped and can't start with this prefix.
    if (token.startsWith("pd1."))
      throw new HttpError(
        401,
        "Use a download capability only in its download_url",
        "download_capability_invalid",
      );
    if (token.startsWith("pu1."))
      throw new HttpError(
        401,
        "Send an upload capability only to its upload_url, as Authorization: Pages-Upload <token>",
        "upload_capability_invalid",
      );
    // A render link or render session (render-links.ts) is refused the
    // same way: the render routes read it, and no route takes it as a bearer.
    if (token.startsWith("pr1.") || token.startsWith("prs1."))
      throw new HttpError(
        401,
        "A render link opens in a browser. It is not an API credential.",
        "render_link_invalid",
      );
    if (token.startsWith("pages_")) {
      // Internal routes are only reachable through host namespace forwarding.
      // An MCP grant cannot be used to change ACLs or open a native sync socket.
      if (!onAgentRoute(request, options?.oauthRoutes))
        throw withAdmissionReason(
          new HttpError(403, "This credential is limited to Pages MCP"),
          "credential_scope",
        );
      const originEnv = env as unknown as { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string };
      const grant = await timing.measure("auth_session", () =>
        readAccessToken(env, token, { resource: pagesPublicOrigin(originEnv) + "/mcp" }),
      );
      if (!grant) throw new HttpError(401, "Reconnect your Pages client", "oauth_invalid_token");
      // A Tailscale deployment admits a grant only while its login is listed.
      if (!tailscalePrincipalAllowed(env, request, grant.identity.principal)) {
        await logAuthEvent({
          action: "oauth.token_refused",
          principal: grant.identity.principal,
          credential: "oauth",
          reason: "tailscale_login_not_listed",
        });
        throw new HttpError(401, "Reconnect your Pages client", "oauth_invalid_token");
      }
      const scopes = new Set(grant.scope.split(" "));
      if (
        ["/internal/space/access", "/internal/access"].includes(new URL(request.url).pathname) &&
        !scopes.has("pages:share")
      )
        throw new HttpError(403, SHARING_PERMISSION_REQUIRED, "oauth_insufficient_scope");
      if (!scopes.has("pages:read"))
        throw new HttpError(403, "Pages read permission is required", "oauth_insufficient_scope");
      return accountAccess(
        request,
        {
          principal: grant.identity.principal,
          displayName: grant.identity.displayName || grant.identity.principal,
          // Older consent snapshots filled a missing name with the principal.
          accountDisplayName:
            grant.identity.displayName === grant.identity.principal
              ? null
              : grant.identity.displayName || null,
          driver:
            request.headers.has("x-pages-driver") || new URL(request.url).searchParams.has("driver")
              ? bearerDriver(driver)
              : oauthDriverName(grant.clientId),
          ...(agent && { agent }),
          ...requestAssertions,
          ...(await mcpSession(request, grant.identity.principal)),
          canWrite: scopes.has("pages:write"),
          canShare: scopes.has("pages:share"),
          credentialKind: "oauth",
          // Host-internal, like emailProof: an upload capability names its
          // grant so revoking the connection ends it (asset-uploads.ts).
          grantId: grant.grantId,
          namespace: grant.identity.namespace,
          emailProof: grant.identity.emailProof as EmailProofMetadata | undefined,
          ...(validPageLimit(grant.identity.entitledPageLimit) && {
            entitledPageLimit: grant.identity.entitledPageLimit as number,
          }),
          expiresAt: grant.expiresAt * 1000,
        },
        env,
      );
    }
    // A token authsu issued for the Pages app or MCP resource. Pages can't read
    // it, so it asks authsu on every request (authsu-resource.ts); revoking the
    // grant ends access at once. Only the shape is checked here: authsu decides
    // the rest.
    const authsu = isAuthsuAccessToken(token) ? authsuResource(env, request) : null;
    if (authsu) return authenticateAuthsuToken(request, env, authsu, token);
    // Tested after the prefixes Pages issues, which no JWT carries. A Kilo
    // deployment has no API keys, so no bearer below is shadowed.
    const kilo = identityProvider(env).id === "kilo" ? kiloToken(env, request, token) : null;
    if (kilo) {
      // The tool routes only, checked before Kilo is asked: no sync socket,
      // browser route or raw asset read.
      if (!onAgentRoute(request, KILO_ROUTES))
        throw withAdmissionReason(
          new HttpError(403, "This credential is limited to Pages agent tools"),
          "credential_scope",
        );
      const { account, principal, metadata } = await timing.measure("auth_session", async () => {
        const account = await kiloTokenAccount(kilo, token);
        const { principal, metadata } = kiloIdentity(kilo.config, account);
        await recordExchange(env, principal, account);
        return { account, principal, metadata };
      });
      return accountAccess(
        request,
        {
          principal,
          displayName: metadata.displayName || principal,
          accountDisplayName: metadata.displayName || null,
          driver: bearerDriver(driver),
          ...(agent && { agent }),
          ...requestAssertions,
          ...(await mcpSession(request, principal)),
          canWrite: true,
          credentialKind: "kilo-token",
          namespace: metadata.principalNamespace,
          // Kilo sends it only with proof the account controls it, and the
          // exchange keeps it only when an invitation could name it
          // (kilo-exchange.ts). Like an API key's, it lasts as long as this
          // identity does.
          verifiedEmail: metadata.emailVerified === true ? metadata.email : undefined,
          ...(metadata.entitledPageLimit !== undefined && {
            entitledPageLimit: metadata.entitledPageLimit,
          }),
          expiresAt: account.until,
        },
        env,
      );
    }
    // The provider has no API keys, so the bearer is not one. Refuse it here:
    // verifyApiKey would send the token to an account service that cannot know it.
    if (!identityProvider(env).apiKey) throw apiKeysUnsupported(env);
    let identity;
    try {
      identity = await timing.measure("auth_session", () =>
        verifyApiKey(request, env, { token, authorization }),
      );
    } catch (error) {
      // A provider outage is not a credential verdict.
      const err = error && typeof error === "object" ? (error as ErrorLike) : null;
      const status =
        typeof err?.status === "number" ? err.status : err?.name === "AuthError" ? 401 : 500;
      if (status >= 500 && err) withAdmissionReason(err, "credential_unverified");
      if (status === 401)
        throw withAdmissionReason(
          new HttpError(
            401,
            `${String(err?.message ?? "")}. Check that the key is current and from this deployment's ${identityProvider(env).label} account, or create a new one at ${connectLink(env)}`,
            "invalid_api_key",
          ),
          "credential_invalid",
        );
      throw error;
    }
    if (firstApiKeyUse(token))
      await logAuthEvent({
        action: "api_key.accepted",
        principal: identity.principal,
        credential: "api-key",
        scope: identity.scope,
      });
    return accountAccess(
      request,
      {
        principal: identity.principal,
        displayName: identity.metadata.displayName || identity.principal,
        accountDisplayName: identity.metadata.displayName || null,
        driver: bearerDriver(driver),
        ...(agent && { agent }),
        ...requestAssertions,
        ...(await mcpSession(request, identity.principal)),
        canWrite: identity.scope === "editor",
        credentialKind: "api-key",
        namespace: identity.metadata.principalNamespace,
        // Same trust contract as notebook invite resolution: the provider's
        // authenticated account endpoint returns server-verified account email.
        verifiedEmail:
          identity.metadata.emailVerified === true ? identity.metadata.email : undefined,
        // When the provider answer that verified it stops being current; a
        // cached answer keeps the deadline of the lookup behind it.
        verifiedEmailUntil:
          identity.metadata.emailVerified === true
            ? identity.metadata.emailVerifiedUntil
            : undefined,
        expiresAt: Date.now() + 60_000,
      },
      env,
    );
  }
  if (!request.headers.has("cookie"))
    throw withAdmissionReason(
      new HttpError(401, "Sign in to Pages", "auth_required"),
      "credential_missing",
    );
  // One round trip instead of two: a session D1 must answer for has its
  // organizations read beside it. They count only once the session does, and
  // only for the account it names.
  const early: { evidence?: Promise<EarlyEvidence | null> } = {};
  try {
    const session = await timing.measure("auth_session", () =>
      rememberedServerAppSession(env, request, undefined, (ids) => {
        early.evidence = earlyEvidence(env, ids);
      }),
    );
    // An expired, revoked or unrelated cookie: sign in again. The Origin check
    // already ran for this request.
    if (!session)
      throw withAdmissionReason(
        new HttpError(401, "Sign in to Pages", "auth_required"),
        "credential_expired",
      );
    // Kept inside the host; publicIdentity never forwards this proof.
    const emailProof = {
      provider: "app-session",
      principalNamespace: session.principalNamespace,
      identityVerifiedAt: session.identityVerifiedAt,
      verifiedEmailBinding: session.verifiedEmailBinding,
      verifiedEmailDomainBinding: session.verifiedEmailDomainBinding,
    } as unknown as EmailProofMetadata;
    return await accountAccess(
      request,
      {
        principal: session.principal,
        displayName: session.displayName || session.principal,
        accountDisplayName: session.displayName || null,
        ...(session.avatarUrl && { avatarUrl: session.avatarUrl }),
        driver,
        ...provenanceAssertion,
        canWrite: true,
        credentialKind: "oidc",
        namespace: session.principalNamespace,
        emailProof,
        ...(session.entitledPageLimit !== undefined && {
          entitledPageLimit: session.entitledPageLimit,
        }),
        expiresAt: session.expiresAt * 1000,
      },
      env,
      early.evidence,
    );
  } finally {
    // A refused or failed request waits for it too (earlyEvidence says why).
    await early.evidence;
  }
}

/**
 * Derive the non-secret D1 lookup entries (`{ kid, id }[]`, `origin`) for an
 * OIDC session cookie so a hibernating WebSocket attachment can re-check
 * revocation on alarm without storing the raw cookie token. Expected keyring
 * kids and context are re-verified from `env` on each 60 s re-check.
 */
export async function extractOidcSessionCheck(
  request: Request,
  env: PagesEnv,
): Promise<ServerSessionLookup | null> {
  const sessionEnv = env as unknown as ServerSessionEnvironment;
  return serverSessionLookup(sessionEnv, request);
}

/**
 * Re-check an OIDC session directly against `oidc_server_sessions` by its
 * derived lookup entries and current keyring/context. Returns
 * `{ principal, canWrite, expiresAt }` or throws a 401 `credential_expired`
 * refusal if the session was revoked, expired, retired, or no longer matches `env`.
 */
export async function revalidateOidcSession(
  sessionCheck: ServerSessionLookup,
  env: PagesEnv,
  nowMs: number = Date.now(),
): Promise<{ principal: string; canWrite: true; expiresAt: number }> {
  const sessionEnv = env as unknown as ServerSessionEnvironment;
  const session = await readServerAppSessionByLookup(
    sessionEnv,
    sessionCheck,
    Math.floor(nowMs / 1000),
  );
  if (!session)
    throw withAdmissionReason(
      new HttpError(401, "Sign in to Pages", "auth_required"),
      "credential_expired",
    );
  return {
    principal: session.principal,
    canWrite: true,
    expiresAt: session.expiresAt * 1000,
  };
}

/**
 * Self-account data only; never use this projection for collaborative presence.
 */
export function accountIdentity(identity: AuthenticatedPagesIdentity) {
  return {
    principal: identity.principal,
    display_name: identity.accountDisplayName ?? null,
    ...(identity.credentialKind === "api-key" &&
      identity.verifiedEmail && { email: identity.verifiedEmail }),
  };
}

export function requireWrite(identity: { canWrite?: boolean; credentialKind?: string }): void {
  if (!identity.canWrite)
    throw new HttpError(
      403,
      "This credential is read-only",
      identity.credentialKind === "oauth" ? "oauth_insufficient_scope" : undefined,
    );
}

/** Server failures whose fixed message tells the caller to retry the same
 * request. Every other 5xx keeps the generic message. */
/** Codes a refusal below 500 carries to the client as-is. The agent guide
 * lists every one of these. */
export const CLIENT_ERROR_CODES = Object.freeze([
  "auth_required",
  "invalid_api_key",
  "api_keys_unsupported",
  "invalid_kilo_token",
  "account_unavailable",
  "unknown_operation",
  "invalid_arguments",
  "invalid_file_download_url",
  "unsupported_file_download_host",
  "invalid_page_id",
  "page_not_found",
  "oauth_invalid_token",
  "oauth_insufficient_scope",
  "sharing_not_allowed",
  "nonce_conflict",
  "creation_conflict",
  "invalid_nonce",
  "invalid_revision",
  "operation_receipt_capacity",
  "pending_operation_capacity",
  "page_recovery_blocked",
  "page_trashed",
  "page_not_in_trash",
  "trash_capacity",
  "page_quota_exceeded",
  "purge_preview_required",
  "purge_preview_invalid",
  "invalid_edit_selector",
  "invalid_delete",
  "invalid_replace",
  "invalid_move",
  "table_column_mismatch",
  "replace_match_too_large",
  "invalid_comment_selector",
  "stale_revision",
  "edit_conflict",
  "resync_required",
  "image_not_found",
  "asset_not_found",
  "download_capability_invalid",
  "dataset_not_found",
  "invalid_source",
  "source_not_found",
  "stale_source",
  "modified_source",
  "invalid_view",
  "view_not_found",
  "invalid_read_selector",
  "stale_view",
  "unknown_source",
  "unknown_source_revision",
  "view_limit",
  "unknown_view",
  ...TABLE_ERROR_CODES,
  "document_conflict",
  "upload_capability_invalid",
  "upload_capability_expired",
  "render_unavailable",
  "render_link_invalid",
  "render_link_used",
  "render_link_limit",
  "render_session_invalid",
  "upload_mismatch",
  "invalid_presence_target",
  "presence_revision_changed",
  "presence_target_not_found",
  "progress_session_expired",
  "progress_capacity_exceeded",
  "progress_budget_exceeded",
  "invalid_cursor",
  "invalid_list_arguments",
  "company_email_proof_required",
  "organization_proof_required",
  "link_audience_set",
  "project_id_as_page_id",
  "page_id_as_project_id",
  "project_not_found",
  "project_pending",
  "project_capacity",
  "project_revision_conflict",
  "project_create_forbidden",
  "project_owner_quota_exceeded",
  "project_access_changed",
  "tool_renamed",
  "argument_renamed",
  "placement_mismatch",
  "agent_not_found",
  "agent_profile_limit",
  "invalid_agent_slug",
  "invalid_agent_icon",
  "invalid_avatar",
  "avatar_too_large",
  "avatar_not_found",
  "avatar_conflict",
  "parent_unavailable",
  "nesting_depth_exceeded",
  "project_content_protected",
  "page_has_children",
  "not_page_owner",
  "placement_cycle",
  "move_destination_required",
  "invalid_position",
  "position_sibling_unknown",
  "lifecycle_unsettled",
  "unsupported_schema_feature",
  "unsupported_markdown",
  "markdownless_node",
  "newer_content",
  "node_not_found",
  "wrong_address_kind",
  "nodes_would_join",
  "stored_form_unsupported",
  "document_format_unsupported",
  "comment_not_author",
  "comment_access_denied",
  "operation_pending",
  "invalid_tag",
  "tag_limit_exceeded",
  "invalid_agent_label",
  // Organization member search and picks (organization-members.ts).
  "member_search_unavailable",
  "member_not_found",
]);

export const RETRYABLE_SERVER_CODES = Object.freeze([
  "request_timeout",
  // A listing met a shared Page or owner Catalog that did not answer.
  "shared_page_unavailable",
  // Page tags live only in D1, which did not answer (a tag filter or write).
  "tags_unavailable",
  // Kilo could not check an agent token (kilo-token.ts).
  "sign_in_unavailable",
  // A view slot's release after a failed write hasn't finished
  // (view-lifecycle.ts `releasing`).
  "view_unavailable",
  // A Page a live table is on couldn't say what the caller may do (table-host.ts).
  "table_unavailable",
  // A Page's Project could not be read, so inherited access is unknown
  // (project-access.ts).
  "project_policy_unavailable",
  // Kilo couldn't search or confirm organization members
  // (organization-members.ts).
  "member_search_unavailable",
]);

const LOGGED_ERROR_TYPES = [
  "Error",
  "HttpError",
  "AuthError",
  "PermissionDenied",
  "AggregateError",
  "RuntimeError",
  "TypeError",
  "RangeError",
  "BackendError",
];

const errorType = (error: ErrorLike | null): string =>
  typeof error?.name === "string" && LOGGED_ERROR_TYPES.includes(error.name) ? error.name : "Error";

/**
 * Where an error was thrown, as function names from its top stack frames.
 * Names are code identifiers: no message, argument, path or line is kept.
 */
export function failureOrigin(error: unknown): string[] {
  const err = error && typeof error === "object" ? (error as ErrorLike) : null;

  const frames: string[] = [];
  // The stack starts with the message, which may span lines.
  const header = String(err?.message ?? "").split("\n").length;
  for (const line of String(err?.stack ?? "")
    .split("\n")
    .slice(header, header + 15)) {
    const match = /^\s*at (?:async |new )?([A-Za-z_$][\w$.]{0,63})(?:\s|$)/.exec(line);
    if (match && match[1] !== "async") frames.push(match[1]);
    if (frames.length === 3) break;
  }
  return frames;
}

/**
 * Bounded, content-free description of one error: its type, origin, and the
 * storage backend's operation/code enums when it is a BackendError.
 */
function failureShape(error: unknown) {
  const err = error && typeof error === "object" ? (error as ErrorLike) : null;
  const op = typeof err?.operation === "string" ? err.operation : "";
  const code = typeof err?.code === "string" ? err.code : "";
  return {
    errorType: errorType(err),
    origin: failureOrigin(error),
    ...(err?.name === "BackendError" &&
      /^[a-z-]{1,32}$/.test(op) &&
      /^[a-z-]{1,32}$/.test(code) && { backend: `${op}/${code}` }),
  };
}

// Structured categories only: provider exceptions can contain credentials or bodies.

export function logFailure(error: unknown, stage: string): void {
  const err = error && typeof error === "object" ? (error as ErrorLike) : null;
  const status =
    typeof err?.status === "number" ? err.status : err?.name === "AuthError" ? 401 : 500;
  const { errorType: name, ...shape } = failureShape(error);
  const errorsList = Array.isArray(err?.errors) ? err.errors : undefined;
  const inner = err?.cause ?? (err?.name === "AggregateError" ? errorsList?.[0] : undefined);
  const code = typeof err?.code === "string" ? err.code : "";
  console.error("[pages-native]", {
    service: "nteract-pages-native",
    event: "request.failed",
    stage,
    status,
    errorType: name,
    ...shape,
    ...(inner && typeof inner === "object" && { cause: failureShape(inner) }),
    ...(RETRYABLE_SERVER_CODES.includes(code) ? { reason: code } : {}),
    ...(code === "native_access_changed" ? { reason: code } : {}),
    timestamp: new Date().toISOString(),
  });
}

export function errorResponse(error: unknown, stage: string = "request"): Response {
  const err = error && typeof error === "object" ? (error as ErrorLike) : null;
  const status =
    typeof err?.status === "number" ? err.status : err?.name === "AuthError" ? 401 : 500;
  if (status >= 500) logFailure(error, stage);
  // A coded server failure keeps its message and code. It is retryable unless
  // the error says otherwise (a tokenless write's timeout: reconcile first).
  const code = typeof err?.code === "string" ? err.code : "";
  // A table's rate limit is a refusal that a wait lifts, so it says how long.
  const coded =
    (status >= 500 && RETRYABLE_SERVER_CODES.includes(code)) || code === "table_rate_limited";
  const retryable = coded && err?.retryable !== false;
  // A retryable failure may say how long to wait, in the body and as
  // Retry-After (whole seconds, never less than the body's wait).
  const rawRetryAfter = err?.retryAfterMs;
  const retryAfterMs =
    retryable &&
    typeof rawRetryAfter === "number" &&
    Number.isSafeInteger(rawRetryAfter) &&
    rawRetryAfter > 0
      ? rawRetryAfter
      : undefined;
  const details = err?.details && typeof err.details === "object" ? err.details : null;
  const unsupported =
    details?.unsupported && typeof details.unsupported === "object"
      ? (details.unsupported as Record<string, unknown>)
      : null;
  const limit = details?.limit;
  const count = details?.count;
  const currentRevision =
    typeof details?.current_revision === "string" ? details.current_revision : "";
  const commentRevision =
    typeof details?.comment_revision === "string" ? details.comment_revision : "";
  return Response.json(
    {
      error: status < 500 || coded ? err?.message : "Pages request failed",
      ...(coded && { code, retryable }),
      ...(retryAfterMs !== undefined && { retry_after_ms: retryAfterMs }),
      ...(CLIENT_ERROR_CODES.includes(code) && { code }),
      ...editRefusalFields(error),
      ...(code === "unsupported_markdown" &&
        unsupported && {
          unsupported: {
            construct: String(unsupported.construct).slice(0, 32),
            line: Number(unsupported.line) || 1,
            column: Number(unsupported.column) || 1,
            excerpt: String(unsupported.excerpt ?? "").slice(0, 80),
          },
        }),
      ...(["page_quota_exceeded", "trash_capacity", "table_quota_exceeded"].includes(code) &&
        typeof limit === "number" &&
        Number.isSafeInteger(limit) &&
        typeof count === "number" &&
        Number.isSafeInteger(count) && {
          limit,
          count,
        }),
      // The owner's limit, never how many Pages or tables they have.
      ...(["project_owner_quota_exceeded", "table_owner_quota_exceeded"].includes(code) &&
        typeof limit === "number" &&
        Number.isSafeInteger(limit) && { limit }),
      ...(code === "unsupported_schema_feature" &&
        Array.isArray(details?.features) && {
          unsupported_features: details.features.slice(0, 32).map((id) => String(id).slice(0, 64)),
        }),
      ...(code === "schema_unsupported" &&
        details?.document === "comments" && {
          document: "comments",
        }),
      // A refused source write names the source and its current revision,
      // null when the source doesn't exist.
      ...(["stale_source", "source_not_found", "modified_source"].includes(code) &&
        typeof details?.source_id === "string" && {
          source_id: details.source_id.slice(0, 64),
          source_revision:
            typeof details.source_revision === "string"
              ? details.source_revision.slice(0, 16)
              : null,
        }),
      ...(code === "modified_source" &&
        typeof details?.current_asset_id === "string" && {
          current_asset_id: details.current_asset_id.slice(0, 64),
          ...(details.upstream && typeof details.upstream === "object"
            ? { upstream: details.upstream }
            : {}),
        }),
      // A refused view write names the view and its current revision, null
      // when the view doesn't exist.
      ...(["stale_view", "view_not_found"].includes(code) &&
        typeof details?.view_id === "string" && {
          view_id: details.view_id.slice(0, 64),
          view_revision:
            typeof details.view_revision === "string" ? details.view_revision.slice(0, 16) : null,
        }),
      // The view cap and an unknown view name the Page's views, at most ten.
      ...(["view_limit", "unknown_view"].includes(code) &&
        Array.isArray(details?.view_ids) && {
          view_ids: details.view_ids.slice(0, 10).map((id) => String(id).slice(0, 64)),
        }),
      // A refused table write names what it was about: the row and column, the
      // columns or tables there are, and for cell_changed the cell's value now
      // (null when empty), so a person can choose without another read.
      ...(TABLE_ERROR_CODES.includes(code) && {
        ...Object.fromEntries(
          ["row_id", "column_id"].flatMap((key) =>
            typeof details?.[key] === "string" ? [[key, details[key].slice(0, 128)]] : [],
          ),
        ),
        ...Object.fromEntries(
          ["column_ids", "table_ids"].flatMap((key) => {
            const ids = details?.[key];
            return Array.isArray(ids)
              ? [[key, ids.slice(0, 64).map((id) => String(id).slice(0, 64))]]
              : [];
          }),
        ),
        ...(code === "cell_changed" && { current: details?.current ?? null }),
        ...(code === "table_changed" && { seq: Number(details?.seq) || 0 }),
      }),
      ...(code === "invalid_comment_selector" &&
        Number.isSafeInteger(details?.match_count) && {
          match_count: details?.match_count,
        }),
      // A thread batch is bounded to 100 IDs of at most 256 bytes each.
      ...(code === "invalid_comment_selector" &&
        Array.isArray(details?.not_found_thread_ids) && {
          not_found_thread_ids: details.not_found_thread_ids
            .slice(0, 100)
            .map((id) => String(id).slice(0, 256)),
        }),
      // Revision refusals name the live revision so the caller can rebuild
      // its request without another read: the Page's revision handle, and
      // the comments document's where the host knows it. Heads never leave.
      ...(["stale_revision", "edit_conflict", "resync_required"].includes(code) && {
        ...(Array.isArray(details?.conflicts) && {
          // The id the request named, never a block's key.
          conflicts: details.conflicts.slice(0, 10).map((item) => {
            const conflict =
              item && typeof item === "object" ? (item as Record<string, unknown>) : {};
            return {
              node_id: String(conflict.node_id ?? "").slice(0, 192),
              reason: String(conflict.reason ?? "Target changed").slice(0, 240),
            };
          }),
        }),
        ...(REVISION_PATTERN.test(currentRevision) && {
          current_revision: currentRevision,
        }),
        ...(REVISION_PATTERN.test(commentRevision) && {
          comment_revision: commentRevision,
        }),
      }),
    },
    {
      status,
      headers: {
        "cache-control": "no-store",
        ...(retryAfterMs !== undefined && {
          "retry-after": String(Math.ceil(retryAfterMs / 1000)),
        }),
      },
    },
  );
}

export function json(value: unknown, status: number = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

export async function readJson(request: Request): Promise<unknown> {
  if (!request.body) throw new HttpError(400, "JSON body required");
  let text;
  try {
    text = await readBoundedText(request.body, 1024 * 1024);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new HttpError(413, "Request is too large");
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}
