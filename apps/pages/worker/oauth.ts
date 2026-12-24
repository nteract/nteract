import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { BRAND_MARK_HTML, FAVICON_LINK } from "../shared/brand-mark.ts";
import { PRODUCT_NAME, tabTitle } from "../shared/product.ts";
import { STYLESHEET, THEME_SCRIPT } from "../shared/shell-assets.ts";
import { loadServerSession, readServerAppSession, serverOidcSessionStatus } from "@nteract/session";
import {
  issueConsent,
  consumeConsent,
  issueAuthorizationCode,
  exchangeAuthorizationCode,
  rotateRefreshToken,
  revokeOAuthToken,
  OAuthStoreError,
} from "./oauth-store.ts";
import { browserSessionOptions } from "./browser-account.ts";
import { authsuLegacyGrantsEnabled } from "./authsu-config.ts";
import { ADVERTISED_SCOPES, authsuResource } from "./authsu-resource.ts";
import { logAuthEvent } from "./auth-events.ts";
import { validPageLimit } from "./quota-rule-match.ts";
import { holdUntilSettled } from "./request-hold.ts";
import { forgetServerAppSession } from "./session-memo.ts";
import {
  OAuthError,
  boundedText,
  loopbackRedirect,
  metadataClient,
  metadataClientUrl,
  metadataEgressConfigured,
  namedClient,
  loopbackNameClash,
  redirectAllowed,
} from "./oauth-clients.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type CloudAppSession = import("@nteract/session").CloudAppSession;
export type ServerOidcEnvironment = import("@nteract/session").ServerOidcEnvironment;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;
export type ServerSessionProvider = import("@nteract/session").ServerSessionProvider;
export type ServerSessionRow = import("@nteract/session").ServerSessionRow;
export type OAuthClient = import("./oauth-clients.ts").OAuthClient;
export type OAuthAuthorizationRequest = import("./oauth-store.ts").OAuthAuthorizationRequest;
export type OAuthIdentityInput = import("./oauth-store.ts").OAuthIdentityInput;
export type WaitUntilContext = import("./request-hold.ts").WaitUntilContext;
export type OAuthRequestContext = {
  authorization?: { redirectUri: string; state?: string };
  cookie?: string | null;
  clientId?: string;
  grantType?: string;
};
export type CurrentSessionResult =
  | { response: Response; row?: undefined; session?: undefined; cookie?: undefined }
  | { response?: undefined; row: ServerSessionRow; session: CloudAppSession; cookie: string | null }
  | { response?: undefined; row: ServerSessionRow | null; session: null; cookie: string | null };

const READ = "pages:read";
const WRITE = "pages:write";
const SHARE = "pages:share";
const OFFLINE = "offline_access";
const GRANT_TYPES = ["authorization_code", "refresh_token"];
const MAX_INPUT_BYTES = 16_384;
/** Every path handleOAuth answers. The live tunnels admit exactly these
 * (scripts/deployment/routes.mjs oauthPaths). */
export const OAUTH_ROUTES = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/authorize",
  "/oauth/token",
  "/oauth/revoke",
]);
const PROTECTED_RESOURCE_ROUTES = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => HTML_ENTITIES[c] ?? c);

function response(
  body: BodyInit | null,
  { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

function json(body: unknown, status: number = 200): Response {
  return response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
/**
 * A Pages-styled HTML document. `body` is trusted markup; escape any input in
 * it.
 */
export function html(title: string, body: string, status: number = 200): Response {
  // img-src admits data: only, for the inlined tab icon and Pages header mark
  // (shared/brand-mark.ts). External URLs stay blocked so no OAuth client can
  // inject a logo onto the consent page.
  return response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(tabTitle(title))}</title>${FAVICON_LINK}<script src="${THEME_SCRIPT}"></script><link rel="stylesheet" href="${STYLESHEET}"></head><body><header class="app-header"><a class="brand" href="/">${BRAND_MARK_HTML}${escape(PRODUCT_NAME)}</a></header><main class="agent-setup"><h1>${escape(title)}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        "X-Frame-Options": "DENY",
        // Chromium sends Origin:null for form POSTs under no-referrer. Keep
        // same-origin consent requests verifiable without leaking cross-site.
        "Referrer-Policy": "same-origin",
      },
    },
  );
}

function authorizationResponse(
  request: Request,
  authorization: { redirectUri: string; state?: string },
  issuer: string,
  fields: Record<string, string>,
): Response {
  const url = new URL(authorization.redirectUri);
  for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value);
  if (authorization.state !== undefined) url.searchParams.set("state", authorization.state);
  url.searchParams.set("iss", issuer);
  if (request.method === "GET")
    return response(null, { status: 303, headers: { Location: url.href } });

  // End the consent POST here. Chromium applies form-action to the whole
  // redirect chain, including any redirects made by the client's callback.
  const title = fields.code
    ? "Access approved"
    : fields.error === "access_denied" && !fields.error_description
      ? "Connection canceled"
      : "Connection not completed";
  const page = html(
    title,
    `<p><a class="primary setup-action" rel="noreferrer" href="${escape(url.href)}">Return to ${escape(url.host)}</a></p>`,
  );
  page.headers.set("Referrer-Policy", "no-referrer");
  return page;
}

function methodResponse(allow: string): Response {
  return response(null, { status: 405, headers: { Allow: allow } });
}

const publicOrigin = (env: PagesEnv) =>
  pagesPublicOrigin(env as unknown as { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string });

/** RFC 9728 metadata. On a deployment that signs in with authsu, Pages is two
 * resources of authsu and the authorization server is authsu: clients take
 * their token from it, and Pages only checks it (authsu-resource.ts). The
 * app resource is the Pages public origin, which the bare well-known path
 * names. The MCP resource is `<origin>/mcp`, which `mcp` selects: RFC 9728
 * clients check `resource` against the URL they connect to, so the document
 * for `/mcp` must name it. Elsewhere Pages is its own authorization server,
 * and its resource is `/mcp` on both paths. Neither document advertises
 * `pages:share`: a person grants it (sharingChoice). */
export function oauthProtectedResourceMetadata(
  env: PagesEnv,
  { mcp = false }: { mcp?: boolean } = {},
) {
  const origin = publicOrigin(env);
  const authsu = authsuResource(env, { url: origin + "/" });
  if (authsu)
    return {
      resource: mcp ? authsu.mcpResource : authsu.resource,
      authorization_servers: [authsu.issuer],
      scopes_supported: [...ADVERTISED_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "Pages",
      resource_documentation: origin + "/connect",
    };
  return {
    resource: origin + "/mcp",
    authorization_servers: [origin],
    scopes_supported: [...ADVERTISED_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Pages",
    resource_documentation: origin + "/connect",
  };
}

export function oauthAuthorizationServerMetadata(env: PagesEnv) {
  const origin = publicOrigin(env);
  return {
    issuer: origin,
    authorization_endpoint: origin + "/oauth/authorize",
    token_endpoint: origin + "/oauth/token",
    revocation_endpoint: origin + "/oauth/revoke",
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [...ADVERTISED_SCOPES, OFFLINE],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: metadataEgressConfigured(env),
    service_documentation: origin + "/connect",
  };
}

/** The document a 401 challenge points `resource_metadata` at. An MCP client
 * checks the document's `resource` against the MCP URL, so `/mcp` points at the
 * path-specific document (`/.well-known/oauth-protected-resource/mcp`), which
 * names `<origin>/mcp` on an authsu deployment and on any other. The REST
 * routes (`/api/tools`, `/api/pages`) are not MCP: on an authsu deployment they
 * point at the bare document, which names the app resource (the origin). */
export function protectedResourceMetadataUrl(
  env: PagesEnv,
  { mcp = false }: { mcp?: boolean } = {},
): string {
  const origin = publicOrigin(env);
  const base = `${origin}/.well-known/oauth-protected-resource`;
  if (mcp) return `${base}/mcp`;
  return authsuResource(env, { url: origin + "/" }) ? base : `${base}/mcp`;
}

export function mcpAuthChallenge(env: PagesEnv, original: Response): Response {
  if (original.status !== 401) return original;
  const headers = new Headers(original.headers);
  // A scope hint here overrides the client's requested scopes in Kilo's MCP
  // SDK. Advertise capabilities in metadata and let consent enforce the request.
  headers.set(
    "WWW-Authenticate",
    `Bearer resource_metadata="${protectedResourceMetadataUrl(env, { mcp: true })}"`,
  );
  headers.set("Cache-Control", "no-store");
  return new Response(original.body, {
    status: original.status,
    statusText: original.statusText,
    headers,
  });
}

/** The RFC 6750 `WWW-Authenticate` value for a refused bearer token on the
 * authsu resource: `invalid_token` for a 401 and `insufficient_scope` for a
 * 403, each pointing `resource_metadata` at the document of the resource the
 * request reached: the MCP resource's for `/mcp` (`mcp`), the app resource's
 * for a REST route. A 403 names the `scopes` the route would take. */
export function authsuBearerChallenge(
  env: PagesEnv,
  status: number,
  scopes: readonly string[] = [],
  { mcp = false }: { mcp?: boolean } = {},
): string {
  const metadata = `resource_metadata="${protectedResourceMetadataUrl(env, { mcp })}"`;
  if (status === 401) return `Bearer ${metadata}, error="invalid_token"`;
  return `Bearer ${metadata}, error="insufficient_scope", scope="${scopes.join(" ")}"`;
}

/** `original` with the authsu challenge for its status, when it is a refusal
 * of an authsu bearer token: a 401, or a 403 the host coded
 * `oauth_insufficient_scope`. Any other response is returned as it is. */
export async function withAuthsuChallenge(
  env: PagesEnv,
  original: Response,
  { scopes, mcp = false }: { scopes?: readonly string[]; mcp?: boolean } = {},
): Promise<Response> {
  const insufficient =
    original.status === 403 &&
    (
      (await original
        .clone()
        .json()
        .catch(() => null)) as { code?: unknown } | null
    )?.code === "oauth_insufficient_scope";
  if (original.status !== 401 && !insufficient) return original;
  const headers = new Headers(original.headers);
  headers.set("WWW-Authenticate", authsuBearerChallenge(env, original.status, scopes, { mcp }));
  headers.set("Cache-Control", "no-store");
  return new Response(original.body, {
    status: original.status,
    statusText: original.statusText,
    headers,
  });
}

/**
 * The client a token or revocation request names. A metadata-document id is
 * checked for its form and for the deployment's admission as it is now, so a
 * grant issued to a client the deployment has since stopped admitting gets
 * `invalid_client`. These endpoints never fetch: the code or grant a request
 * presents was issued to one client id and matches no other.
 */
function requestClient(
  clientId: string,
  env: PagesEnv,
): (OAuthClient & { named: true }) | { id: string; named: false } {
  const origin = publicOrigin(env);
  const client = namedClient(clientId, origin, env);
  if (client) return client as OAuthClient & { named: true };
  if (metadataClientUrl(clientId, origin)) return { id: clientId, named: false };
  throw new OAuthError("invalid_client", "This OAuth client is not supported.");
}
function single(
  params: URLSearchParams,
  name: string,
  options?: { required?: true; max?: number },
): string;
function single(
  params: URLSearchParams,
  name: string,
  options: { required: false; max?: number },
): string | undefined;
function single(
  params: URLSearchParams,
  name: string,
  { required = true, max = 2048 }: { required?: boolean; max?: number } = {},
): string | undefined {
  const values = params.getAll(name);
  if (
    values.length > 1 ||
    (required && (values.length !== 1 || !values[0])) ||
    (values[0]?.length ?? 0) > max
  )
    throw new OAuthError("invalid_request", `Invalid ${name}.`);
  return values[0];
}

function scopeFor(value: string | undefined): string {
  const requested = new Set(value === undefined ? [READ] : value.split(" "));
  if (
    [...requested].some((scope) => ![READ, WRITE, SHARE, OFFLINE].includes(scope)) ||
    (!requested.has(READ) && !requested.has(WRITE))
  )
    throw new OAuthError(
      "invalid_scope",
      "Request pages:read, optionally pages:write, pages:share and offline_access.",
    );
  if (requested.has(WRITE)) requested.add(READ);
  return [READ, WRITE, SHARE, OFFLINE].filter((scope) => requested.has(scope)).join(" ");
}

/**
 * The consent screen's sharing choice for a requested scope, or null when the
 * request can't use one. A person decides sharing, so the box starts unchecked
 * whether or not the client asked for `pages:share`, and it is offered to any
 * client that may write. A read-only client sees it only if it asked, and then
 * can read who has access but change nothing.
 */
function sharingChoice(scope: string): { label: string; note: string } | null {
  const scopes = new Set(scope.split(" "));
  if (scopes.has(WRITE))
    return {
      label: "Also let this agent manage sharing",
      note: "It could add or remove people and change who can open your Pages and Projects. Adding someone to a Project gives them access to every Page in it. Leave this off to keep sharing to yourself, with the Share button.",
    };
  if (scopes.has(SHARE))
    return {
      label: "Also let this agent see sharing",
      note: "It could read who has access to your Pages and Projects, but not change it.",
    };
  return null;
}

/** The scope a person approved: what the client asked for, with `pages:share`
 * only if they checked the sharing box. */
function approvedScope(requested: string, allowSharing: boolean): string {
  if (allowSharing && !sharingChoice(requested))
    throw new OAuthError("invalid_request", "Start the connection again from your client.");
  const scopes = new Set(requested.split(" "));
  if (allowSharing) scopes.add(SHARE);
  else scopes.delete(SHARE);
  return [READ, WRITE, SHARE, OFFLINE].filter((scope) => scopes.has(scope)).join(" ");
}

function authorizationRequest(
  params: URLSearchParams,
  env: PagesEnv,
  context: OAuthRequestContext,
  client: OAuthClient,
): OAuthAuthorizationRequest {
  const redirectUri = single(params, "redirect_uri");
  const origin = publicOrigin(env);
  if (!redirectAllowed(client, redirectUri, origin)) {
    // On a local server the usual cause is a native client that listens on
    // the loopback name Pages itself uses. Say which name to run Pages on.
    const other = client.named ? null : loopbackNameClash(redirectUri, origin);
    throw new OAuthError(
      "invalid_request",
      other
        ? `This client listens on ${new URL(origin).hostname}, the name this local Pages server uses, so your browser would send it your Pages session. Run Pages on ${other} to connect it.`
        : "The callback does not match this client.",
    );
  }
  const state = single(params, "state", { required: false, max: 1024 });
  if (state === "") throw new OAuthError("invalid_request", "State must not be empty.");
  // Before anyone has chosen, an OAuth error is sent only to the exact callback
  // of a client Pages names, with a single bounded state. A callback from a
  // metadata document is one a stranger listed, so its failures stay on a
  // Pages page: the browser goes there only after Allow access or Cancel.
  if (client.named)
    context.authorization = { redirectUri, ...(state === undefined ? {} : { state }) };
  if (single(params, "response_type") !== "code")
    throw new OAuthError("unsupported_response_type", "Use the authorization code flow.");
  const mode = single(params, "response_mode", { required: false });
  if (mode !== undefined && mode !== "query")
    throw new OAuthError("invalid_request", "Use query response mode.");
  const resource = single(params, "resource");
  if (resource !== publicOrigin(env) + "/mcp")
    throw new OAuthError("invalid_target", "Request this Pages MCP resource.");
  const codeChallenge = single(params, "code_challenge", { max: 43 });
  if (
    single(params, "code_challenge_method") !== "S256" ||
    !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
  )
    throw new OAuthError("invalid_request", "An S256 PKCE challenge is required.");
  const scope = scopeFor(single(params, "scope", { required: false, max: 256 }));
  return {
    clientId: client.id,
    redirectUri,
    resource,
    codeChallenge,
    scope,
    ...(state === undefined ? {} : { state }),
  };
}

async function form(request: Request): Promise<URLSearchParams> {
  if (
    !/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get("content-type") ?? "")
  )
    throw new OAuthError("invalid_request", "Use an application/x-www-form-urlencoded request.");

  let text: string;
  try {
    text = await boundedText(request.body, MAX_INPUT_BYTES);
  } catch (error) {
    if (error instanceof RangeError)
      throw new OAuthError("invalid_request", "The request is too large.");
    throw error;
  }
  const params = new URLSearchParams(text);
  for (const key of params.keys()) single(params, key, { required: false, max: MAX_INPUT_BYTES });
  return params;
}

function publicClient(
  params: URLSearchParams,
  request: Request,
  env: PagesEnv,
): (OAuthClient & { named: true }) | { id: string; named: false } {
  if (
    request.headers.has("authorization") ||
    ["client_secret", "client_assertion", "client_assertion_type"].some((key) => params.has(key))
  )
    throw new OAuthError(
      "invalid_client",
      "This endpoint supports public clients with PKCE, without client credentials.",
    );
  return requestClient(single(params, "client_id"), env);
}
/**
 * The browser session on a consent request, renewed first if its proof
 * lapsed. `sessionProvider` returns the deployment's renewal provider, the
 * one every browser-session renewal uses (custom-providers.ts).
 */
async function currentSession(
  request: Request,
  env: PagesEnv,
  ctx: WaitUntilContext | null | undefined,
  sessionProvider: (() => ServerSessionProvider | undefined) | undefined,
): Promise<CurrentSessionResult> {
  const oidcEnv = env as unknown as ServerOidcEnvironment;
  const sessionEnv = env as unknown as ServerSessionEnvironment;
  const refreshed = await serverOidcSessionStatus(request, oidcEnv, async () => {}, {
    ...browserSessionOptions(env),
    provider: sessionProvider?.(),
    hold: (work) => holdUntilSettled(ctx, work),
  });
  await forgetServerAppSession(env, request);
  if (!refreshed.ok) return { response: refreshed };
  const now = Math.floor(Date.now() / 1000);
  const row = await loadServerSession(sessionEnv, request, now);
  const session = row ? await readServerAppSession(sessionEnv, request, now) : null;
  if (row && session && JSON.parse(row.session_json).principal !== session.principal)
    throw new OAuthError("access_denied", "Your sign-in changed. Start the connection again.", 403);
  if (row && session) return { row, session, cookie: refreshed.headers.get("set-cookie") };
  return { row, session: null, cookie: refreshed.headers.get("set-cookie") };
}

function withSessionCookie(result: Response, cookie: string | null | undefined): Response {
  if (cookie) result.headers.append("Set-Cookie", cookie);
  return result;
}

function consentIdentity(session: CloudAppSession): OAuthIdentityInput {
  return {
    principal: session.principal,
    displayName: session.displayName || session.principal,
    namespace: session.principalNamespace,
    emailProof: {
      provider: "app-session",
      principalNamespace: session.principalNamespace,
      identityVerifiedAt: session.identityVerifiedAt,
      verifiedEmailBinding: session.verifiedEmailBinding,
      verifiedEmailDomainBinding: session.verifiedEmailDomainBinding,
    },
    ...(validPageLimit(session.entitledPageLimit) && {
      entitledPageLimit: session.entitledPageLimit,
    }),
  };
}

function signInPage(request: Request, name: string): Response {
  const returnTo = "/oauth/authorize" + new URL(request.url).search;
  const login = "/api/auth/login?" + new URLSearchParams({ return_to: returnTo });
  return html(
    "Connect " + name,
    `<p>Sign in to Pages to review this connection. Your client will receive access only after you approve it.</p><p><a class="primary setup-action" href="${escape(login)}">Sign in</a></p>`,
  );
}
/**
 * Who is asking and where the browser goes next, as markup for the consent
 * screen. Both hosts come from validated values: the client id and the
 * callback checked for this request. A client Pages has no name for is headed
 * by the host of its id; the name its document gives is shown as a claim.
 */
function consentParties(client: OAuthClient, redirectUri: string, origin: string): string {
  const pages = `<strong>${escape(new URL(origin).host)}</strong>`;
  const host = `<strong>${escape(client.host)}</strong>`;
  const parts = [
    client.known
      ? `<p><strong>${escape(client.name)}</strong> (${escape(client.host)}) wants access to Pages at ${pages}.</p>`
      : `<p>${host} wants access to Pages at ${pages}.</p><p>Pages does not know this app.${client.declaredName === client.name ? "" : ` It calls itself \u201c${escape(client.declaredName)}\u201d.`} Allow access only if you trust ${host}.</p>`,
  ];
  const callback = new URL(redirectUri);
  if (callback.origin === new URL(origin).origin) return parts[0];
  parts.push(
    loopbackRedirect(redirectUri)
      ? `<p>Your browser will return to an app on this computer, at <strong>${escape(callback.host)}</strong>. Pages cannot tell which app is listening there. Allow access only if you started this connection yourself.</p>`
      : `<p>Your browser will return to <strong>${escape(callback.host)}</strong>.</p>`,
  );
  return parts.join("");
}

async function authorize(
  request: Request,
  env: PagesEnv,
  context: OAuthRequestContext,
  ctx: WaitUntilContext | null | undefined,
  sessionProvider: (() => ServerSessionProvider | undefined) | undefined,
): Promise<Response> {
  if (!["GET", "POST"].includes(request.method)) return methodResponse("GET, POST");
  const origin = publicOrigin(env);
  // Consent is an authenticated browser action. Public OAuth client requests to
  // the token endpoint never use cookies and have a different trust boundary.
  if (
    request.method === "POST" &&
    (request.headers.get("origin") !== origin ||
      request.headers.get("sec-fetch-site") === "cross-site")
  )
    throw new OAuthError(
      "access_denied",
      "Approve this connection from the Pages consent screen.",
      403,
    );

  let auth: { client: OAuthClient; request: OAuthAuthorizationRequest } | null = null;

  let current: CurrentSessionResult | undefined;
  if (request.method === "GET") {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) single(params, key, { required: false, max: MAX_INPUT_BYTES });
    const clientId = single(params, "client_id");
    let client = namedClient(clientId, origin, env);
    if (!client) {
      const url = metadataClientUrl(clientId, origin);
      if (!url) throw new OAuthError("invalid_client", "This OAuth client is not supported.");
      // A stranger chose this URL, so Pages fetches a document only for a
      // signed-in person. Until
      // then the request is unchecked and names no client.
      current = await currentSession(request, env, ctx, sessionProvider);
      if (current.response) return current.response;
      context.cookie = current.cookie;
      if (!current.session) return signInPage(request, "an app");
      client = await metadataClient(url, env);
    }
    auth = { client, request: authorizationRequest(params, env, context, client) };
  }
  current ??= await currentSession(request, env, ctx, sessionProvider);
  if (current.response) return current.response;
  context.cookie = current.cookie;
  if (!current.session) {
    if (request.method === "POST")
      return html(
        "Sign in again",
        "<p>Your sign-in expired. Return to the client and connect again.</p>",
        401,
      );
    return signInPage(request, (auth as { client: OAuthClient }).client.name);
  }
  const binding = { sessionId: current.row.id, principal: current.session.principal };
  if (request.method === "GET") {
    const resolvedAuth = auth as { client: OAuthClient; request: OAuthAuthorizationRequest };
    const consent = await issueConsent(env, {
      request: { ...resolvedAuth.request, allowRefresh: true },
      ...binding,
    });
    const scopes = new Set(resolvedAuth.request.scope.split(" "));
    const permissions = ["Read the Pages your account can access."];
    if (scopes.has(WRITE))
      permissions.push("Create Pages, edit or comment where allowed, and delete Pages you own.");
    permissions.push("Stay connected for up to 30 days. Disconnect anytime from Connected agents.");
    const sharing = sharingChoice(resolvedAuth.request.scope);
    const sharingField = sharing
      ? `<p><label><input type="checkbox" name="allow_sharing" value="yes" autocomplete="off" aria-describedby="sharing-note"> ${escape(sharing.label)}</label></p><p id="sharing-note">${escape(sharing.note)}</p>`
      : "";
    return html(
      `Connect ${resolvedAuth.client.name} to Pages`,
      `${consentParties(resolvedAuth.client, resolvedAuth.request.redirectUri, origin)}<p>Signed in as <strong>${escape(current.session.displayName || "your Pages account")}</strong>.</p><ul>${permissions.map((permission) => `<li>${escape(permission)}</li>`).join("")}</ul><form method="post" action="/oauth/authorize"><input type="hidden" name="consent_id" value="${escape(consent.consentId)}"><input type="hidden" name="csrf_token" value="${escape(consent.csrfToken)}">${sharingField}<button class="primary setup-action" name="decision" value="approve" type="submit">Allow access</button> <button name="decision" value="cancel" type="submit">Cancel</button></form>`,
    );
  }
  const params = await form(request);
  if (
    [...params.keys()].some(
      (key) => !["consent_id", "csrf_token", "decision", "allow_sharing"].includes(key),
    )
  )
    throw new OAuthError("invalid_request", "Start the connection again from your client.");
  const decision = single(params, "decision");
  if (!["approve", "cancel"].includes(decision))
    throw new OAuthError("invalid_request", "Choose Allow access or Cancel.");
  const sharing = single(params, "allow_sharing", { required: false, max: 8 });
  if (sharing !== undefined && sharing !== "yes")
    throw new OAuthError("invalid_request", "Start the connection again from your client.");
  const saved = await consumeConsent(env, {
    ...binding,
    consentId: single(params, "consent_id", { max: 256 }),
    csrfToken: single(params, "csrf_token", { max: 256 }),
  });
  if (!saved)
    throw new OAuthError(
      "access_denied",
      "This consent request expired or belongs to another sign-in. Start again.",
      403,
    );
  context.authorization = saved;
  const audit = {
    principal: current.session.principal,
    credential: "oauth",
    clientId: saved.clientId,
    scope: saved.scope,
  };
  if (decision === "cancel") {
    await logAuthEvent({ action: "oauth.consent_denied", ...audit });
    return authorizationResponse(request, saved, origin, { error: "access_denied" });
  }

  const scope = approvedScope(saved.scope, sharing === "yes");
  const granted = { ...audit, scope };
  let code: string;
  try {
    // The approving session must still exist when the code is written: a
    // sign-out everywhere after the session check above leaves no code.
    ({ code } = await issueAuthorizationCode(
      env,
      { ...saved, scope, identity: consentIdentity(current.session) },
      { sessionId: current.row.id },
    ));
  } catch (error) {
    if (error instanceof OAuthStoreError && error.error === "access_denied")
      throw new OAuthError("access_denied", "Your sign-in ended. Sign in and start again.", 403);
    throw error;
  }
  await logAuthEvent({ action: "oauth.consent_granted", ...granted });
  await logAuthEvent({ action: "oauth.code_issued", ...granted });
  return authorizationResponse(request, saved, origin, { code });
}

function tokenResource(params: URLSearchParams, env: PagesEnv, required: boolean): string {
  const expected = publicOrigin(env) + "/mcp";
  const resource = single(params, "resource", { required: false });
  if (resource === undefined && !required) return expected;
  if (!resource) throw new OAuthError("invalid_request", "Invalid resource.");
  if (resource !== expected)
    throw new OAuthError("invalid_target", "Request this Pages MCP resource.");
  return resource;
}

async function token(
  request: Request,
  env: PagesEnv,
  context: OAuthRequestContext,
  legacyOnly: boolean,
): Promise<Response> {
  if (request.method !== "POST") return methodResponse("POST");
  const params = await form(request);
  const client = publicClient(params, request, env);
  context.clientId = client.id;
  const grant = single(params, "grant_type");
  if (GRANT_TYPES.includes(grant)) context.grantType = grant;
  if (legacyOnly && grant !== "refresh_token")
    throw new OAuthError(
      "unsupported_grant_type",
      "Connect new agents through the current issuer.",
    );
  if (grant === "authorization_code") {
    const resource = tokenResource(params, env, true);
    const redirectUri = single(params, "redirect_uri");
    // A named client has one callback. A metadata-document client's code is
    // bound in the store to the callback it was issued for.
    if (client.named && !client.redirectUris.includes(redirectUri))
      throw new OAuthError("invalid_grant", "The authorization grant is invalid.");
    return json(
      await exchangeAuthorizationCode(env, {
        code: single(params, "code"),
        clientId: client.id,
        redirectUri,
        resource,
        codeVerifier: single(params, "code_verifier", { max: 128 }),
      }),
    );
  }
  if (grant === "refresh_token") {
    // RFC 8707 section 2 allows omitting `resource` on refresh; clients such as
    // Go's x/oauth2 do not send it. An explicit value still must match this
    // deployment's MCP endpoint, and the store checks it against the grant.
    const resource = tokenResource(params, env, false);
    const scope = single(params, "scope", { required: false, max: 256 });
    return json(
      await rotateRefreshToken(env, {
        refreshToken: single(params, "refresh_token"),
        clientId: client.id,
        resource,
        ...(scope === undefined ? {} : { scope: scopeFor(scope) }),
      }),
    );
  }
  throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

async function revoke(request: Request, env: PagesEnv): Promise<Response> {
  if (request.method !== "POST") return methodResponse("POST");
  const params = await form(request);
  const client = publicClient(params, request, env);
  await revokeOAuthToken(env, { token: single(params, "token"), clientId: client.id });
  return response(null);
}

/**
 * The OAuth routes, or null for another path. `sessionProvider` returns the
 * renewal provider for this deployment's browser sessions, as the gateway's
 * own session route uses.
 */
export async function handleOAuth(
  request: Request,
  env: PagesEnv,
  ctx?: WaitUntilContext | null | undefined,
  sessionProvider?: () => ServerSessionProvider | undefined,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!OAUTH_ROUTES.has(url.pathname)) {
    return url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/oauth-")
      ? json({ error: "not_found" }, 404)
      : null;
  }
  // Discovery always sends new clients to authsu. An opt-in transition keeps
  // the old token and revocation URLs usable for grants Pages already issued.
  const legacyOnly = authsuLegacyGrantsEnabled(env);
  if (
    !PROTECTED_RESOURCE_ROUTES.has(url.pathname) &&
    authsuResource(env, request) &&
    !(legacyOnly && (url.pathname === "/oauth/token" || url.pathname === "/oauth/revoke"))
  )
    return json({ error: "not_found" }, 404);

  const context: OAuthRequestContext = {};
  try {
    if (request.url.length > MAX_INPUT_BYTES)
      throw new OAuthError("invalid_request", "The request is too large.");
    if (url.pathname.startsWith("/.well-known/")) {
      if (!["GET", "HEAD"].includes(request.method)) return methodResponse("GET, HEAD");
      const result = json(
        url.pathname === "/.well-known/oauth-authorization-server"
          ? oauthAuthorizationServerMetadata(env)
          : oauthProtectedResourceMetadata(env, {
              mcp: url.pathname === "/.well-known/oauth-protected-resource/mcp",
            }),
      );
      result.headers.set("Access-Control-Allow-Origin", "*");
      return request.method === "HEAD" ? new Response(null, result) : result;
    }
    if (url.pathname === "/oauth/authorize")
      return withSessionCookie(
        await authorize(request, env, context, ctx, sessionProvider),
        context.cookie,
      );
    if (url.pathname === "/oauth/token") return await token(request, env, context, legacyOnly);
    return await revoke(request, env);
  } catch (error) {
    const known = error instanceof OAuthError || error instanceof OAuthStoreError;
    const code = known ? error.error : "server_error";
    const message =
      error instanceof OAuthError
        ? error.message
        : known
          ? "The authorization grant is invalid or expired. Connect again."
          : "Pages authorization is temporarily unavailable.";
    const status = error instanceof OAuthError ? error.status : known ? 400 : 503;
    // A refused token request is the only failure here without its own
    // grant event. The code is a fixed OAuth error name, never a message.
    if (url.pathname === "/oauth/token")
      await logAuthEvent({
        action: "oauth.token_refused",
        credential: "oauth",
        clientId: context.clientId,
        grantType: context.grantType,
        reason: code,
      });
    if (url.pathname === "/oauth/authorize" && context.authorization)
      return withSessionCookie(
        authorizationResponse(request, context.authorization, publicOrigin(env), {
          error: code,
          error_description: message,
        }),
        context.cookie,
      );
    return withSessionCookie(
      url.pathname === "/oauth/authorize"
        ? html(
            "Connection not completed",
            `<p>${escape(message)}</p><p><a href="/connect">Connection help</a></p>`,
            status,
          )
        : json({ error: code, error_description: message }, status),
      context.cookie,
    );
  }
}
