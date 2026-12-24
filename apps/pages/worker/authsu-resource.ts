/** Pages as an OAuth resource server of authsu.
 *
 * Browser sign-in (authsu-signin.ts) is one flow: Pages is the trusted public
 * client of authsu and receives a grant for the app resource, which is the
 * Pages public origin. This module is the other: an MCP or REST client gets
 * its token from authsu directly, for `resource=<origin>` or, for an MCP
 * client, `resource=<origin>/mcp`, and presents it here as
 * `Authorization: Bearer susu_at_...`. Pages is then only a resource server.
 * Pages keeps no grant for authsu tokens. Its old token and revoke routes
 * can stay available during a transition for Pages-issued grants only.
 *
 * authsu access tokens are opaque and read live, so Pages can't verify one
 * itself. It asks authsu, with `POST <issuer>/oauth/introspect` (RFC 7662),
 * authenticating as the app client by HTTP Basic (client id `app.susu.dev`,
 * secret `PAGES_AUTHSU_CLIENT_SECRET`): the same credential, and the same
 * header, as the directory token exchange (authsu-http.ts). authsu answers
 * for the app and MCP resources and names no `resource` parameter; every token
 * that is not a live access token for either is `{"active": false}`. Revoking
 * a grant, an agent or an account therefore ends access at the next request,
 * and Pages keeps no answer between requests. Without a usable secret Pages
 * cannot ask, and a token is never accepted: that is a 503, not a verdict on
 * the token.
 *
 * An active answer is `{ sub, act?, oid, scope, client_id, exp, iat, aud, iss
 * }`. `sub` is the user, who the request speaks for. `act` is the actor claim
 * of RFC 8693 section 4.1, present only when an agent holds the grant: its
 * `sub` is the agent acting for the user. A grant the user holds (no `act`) is
 * the person using the app, and is admitted as the person alone with no actor.
 * An `act` that is present but not a usable `{ sub }` is refused
 * (`AuthsuActorInvalid`, a 401): a credential that claims an agent and names
 * none never degrades to the person. The access check runs as the user, as for
 * a browser session: the principal is the one a sign-in makes
 * (authsu-config.ts), so a person and their agents share one principal and
 * the sharing Pages already holds for it. The agent, when there is one, is
 * carried beside it as the actor, so what the request writes is attributed to
 * both.
 *
 * Scopes are Pages' own, the same three its OAuth server issues:
 * `pages:read`, `pages:write` and `pages:share`. `scope` is what the token
 * still carries after authsu narrowed it by what the resource defines and, for
 * an agent, by what the agent allows. Write does not imply read. Scopes only
 * narrow what the person may do; they never add to it.
 *
 * Everything that isn't a clear, well-formed `active: true` fails closed: an
 * inactive answer is a 401 so the client reconnects, and an authsu outage is a
 * retryable 503 that never reads as a verdict on the token. An active answer
 * for another audience, issuer or expiry is authsu failing the question, not a
 * good token. */

import {
  AUTHSU_PAGE_LIMIT_CLAIM,
  authsuOAuthMode,
  authsuPrincipalNamespace,
  authsuSignIn,
} from "./authsu-config.ts";
import { authsuOrganizationId } from "./authsu-directory.ts";
import { authsuClientSecret, basicAuthorization } from "./authsu-http.ts";
import { validPageLimit } from "./quota-rule-match.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

export type AuthsuResourceConfig = {
  issuer: string;
  origin: string;
  resource: string;
  mcpResource: string;
  introspectionEndpoint: string;
  namespace: string;
};

export type AuthsuIntrospectionResult =
  | { active: false }
  | {
      active: true;
      subject: string;
      actorId: string | null;
      organizationId: string | null;
      clientId: string | null;
      scopes: Set<string>;
      expiresAt: number;
      pageLimit?: number;
    };

/** The tag authsu puts on an OAuth access token (`susu_at_<43 characters>`). */
export const AUTHSU_ACCESS_TOKEN = /^susu_at_[A-Za-z0-9_-]{43}$/;
/** Where authsu answers introspection, under its issuer. */
export const AUTHSU_INTROSPECT_PATH = "/oauth/introspect";
/** The scopes of the Pages app resource: the ones Pages' own OAuth server
 * issues, so a token means the same on every route. */
export const AUTHSU_PAGES_READ_SCOPE = "pages:read";
export const AUTHSU_PAGES_WRITE_SCOPE = "pages:write";
export const AUTHSU_PAGES_SHARE_SCOPE = "pages:share";
export const AUTHSU_APP_SCOPES: readonly string[] = Object.freeze([
  AUTHSU_PAGES_READ_SCOPE,
  AUTHSU_PAGES_WRITE_SCOPE,
  AUTHSU_PAGES_SHARE_SCOPE,
]);

/** The scopes the resource metadata advertises. A client that asks for every
 * advertised scope must not ask for sharing, so `pages:share` is accepted from
 * a token but not advertised. */
export const ADVERTISED_SCOPES: readonly string[] = Object.freeze([
  AUTHSU_PAGES_READ_SCOPE,
  AUTHSU_PAGES_WRITE_SCOPE,
]);

/** What a token may do, from the scopes it carries: `{ canRead, canWrite,
 * canShare }`. Write does not imply read, as for a Pages OAuth grant: a token
 * with only `pages:write` reads nothing. */
export function scopesFor(scopes: ReadonlySet<string>): {
  canRead: boolean;
  canWrite: boolean;
  canShare: boolean;
} {
  return {
    canRead: scopes.has(AUTHSU_PAGES_READ_SCOPE),
    canWrite: scopes.has(AUTHSU_PAGES_WRITE_SCOPE),
    canShare: scopes.has(AUTHSU_PAGES_SHARE_SCOPE),
  };
}

const INTROSPECT_TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 8 * 1024;
const MAX_ID_LENGTH = 256;
const MAX_SCOPE_LENGTH = 512;

/** authsu couldn't answer, or answered with something this module doesn't
 * accept. The token's validity is unknown. */
export class AuthsuIntrospectionUnavailable extends Error {
  reason: string;

  constructor(reason: string = "unavailable") {
    super("authsu is temporarily unavailable");
    this.name = "AuthsuIntrospectionUnavailable";
    this.reason = reason;
  }
}

/** Pages has no usable `PAGES_AUTHSU_CLIENT_SECRET`, so it cannot authenticate
 * to authsu's introspection endpoint. The token's validity is unknown and it
 * is never accepted: callers answer a retryable 503, as for an outage. */
export class AuthsuNotConfigured extends Error {
  constructor() {
    super("authsu introspection is not configured");
    this.name = "AuthsuNotConfigured";
  }
}

/** authsu said a token is active and carries an actor claim (`act`), but the
 * claim does not name a usable agent (`act.sub`). The credential is refused:
 * a token that claims an agent and names none is never admitted as the person
 * alone. (An answer with no `act` at all is a grant the user holds, and is
 * not this error.) */
export class AuthsuActorInvalid extends Error {
  constructor() {
    super("The credential does not name a usable agent");
    this.name = "AuthsuActorInvalid";
  }
}

/** The app resource authsu issues tokens for on this deployment: the Pages
 * public origin. authsu's audience table holds the same string and compares it
 * whole. Browser sign-in and REST clients use it. */
export const authsuAppResource = (config: { origin: string }): string => config.origin;

/** The MCP resource: `<origin>/mcp`, a second identifier in authsu's audience
 * table. An MCP client names the URL it connects to as the RFC 8707 `resource`
 * and checks it against the `resource` of the protected resource metadata
 * (RFC 9728), so the `/mcp` document must name this string, not the origin.
 * authsu issues the token with this audience, and Pages accepts it on every
 * agent route, as it does a token for the app resource. */
export const authsuMcpResource = (config: { origin: string }): string => `${config.origin}/mcp`;

/** Whether `aud` is an audience authsu issues for this deployment's Pages: the
 * app resource or the MCP resource, compared whole. */
export const isPagesAudience = (
  config: Pick<AuthsuResourceConfig, "resource" | "mcpResource">,
  aud: unknown,
): boolean => aud === config.resource || aud === config.mcpResource;

/** This deployment's authsu resource-server settings, or null when it doesn't
 * use authsu for agent OAuth. The same `PAGES_AUTHSU_URL` checks as sign-in apply,
 * and a set but unusable value throws. */
export function authsuResource(
  env: PagesEnv,
  request: Pick<Request, "url">,
): AuthsuResourceConfig | null {
  const config = authsuSignIn(env, request);
  if (!config || authsuOAuthMode(env) === "pages") return null;
  return {
    issuer: config.issuer,
    origin: config.origin,
    resource: authsuAppResource(config),
    mcpResource: authsuMcpResource(config),
    introspectionEndpoint: `${config.issuer}${AUTHSU_INTROSPECT_PATH}`,
    namespace: authsuPrincipalNamespace(env),
  };
}

/** Whether `token` has the form of an authsu access token. A bearer that
 * doesn't is never sent to authsu. */
export const isAuthsuAccessToken = (token: unknown): token is string =>
  typeof token === "string" && AUTHSU_ACCESS_TOKEN.test(token);

async function readBounded(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) {
        try {
          await reader.cancel();
        } catch {}
        throw new AuthsuIntrospectionUnavailable("answer_too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof AuthsuIntrospectionUnavailable) throw error;
    throw new AuthsuIntrospectionUnavailable("read_failed");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : null;

/** The agent id in an actor claim (`{ sub }`, RFC 8693 section 4.1), or null
 * when the claim is not that shape. Nested actors (`act.act`, the chain of
 * earlier actors) are not part of authsu's contract and are ignored. */
function actorSubject(act: unknown): string | null {
  if (!act || typeof act !== "object" || Array.isArray(act)) return null;
  return text((act as Record<string, unknown>).sub, MAX_ID_LENGTH);
}

/** The scopes in an introspection answer, as a set limited to the ones the
 * app resource defines. Anything else in the string (the OpenID Connect words,
 * a name from another resource) is ignored: it is not Pages' to grant. */
function appScopes(scope: unknown): Set<string> {
  const listed = text(scope, MAX_SCOPE_LENGTH)?.split(" ") ?? [];
  return new Set(listed.filter((name) => AUTHSU_APP_SCOPES.includes(name)));
}

/** What `token` means, as `{ active: false }` or `{ active: true, subject,
 * actorId, organizationId, clientId, scopes, expiresAt }` (`expiresAt` in
 * milliseconds). `actorId` is `act.sub`, the agent that holds the grant, and
 * is null for a grant the user holds (no `act`). Throws
 * `AuthsuNotConfigured` when Pages has no client secret to ask with, and
 * `AuthsuIntrospectionUnavailable` when authsu can't be asked or answers with
 * something unusable.
 *
 * An answer that says `active: true` is checked against the question. One for
 * an audience other than the app resource (the Pages origin) or the MCP
 * resource (`<origin>/mcp`) is not a token for Pages and comes back
 * `{ active: false }`. Its issuer must be the configured one, its subject a
 * usable id, and its expiry still ahead; one that fails any of those is
 * treated as authsu failing, never as the token being good. Then an `act` that
 * is present must name a usable agent, or `AuthsuActorInvalid` is thrown. The
 * token is sent to `introspectionEndpoint` and nowhere else, redirects are
 * refused, and neither it, the secret nor the answer is logged or put in an
 * error. */
export async function introspectAccessToken(
  config: AuthsuResourceConfig,
  token: string,
  {
    env,
    fetcher = fetch,
    now = Date.now,
  }: { env?: PagesEnv; fetcher?: typeof fetch; now?: () => number } = {},
): Promise<AuthsuIntrospectionResult> {
  // Without a usable secret nothing can be asked, so nothing is accepted.
  const secret = authsuClientSecret(env);
  if (!secret) throw new AuthsuNotConfigured();
  let response: Response;
  try {
    response = await fetcher(config.introspectionEndpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: basicAuthorization(secret),
      },
      // authsu answers for the app and MCP resources; the request names none.
      body: new URLSearchParams({ token }),
      redirect: "manual",
      signal: AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
    });
  } catch {
    throw new AuthsuIntrospectionUnavailable("unreachable");
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    // A 4xx or 503 is authsu refusing the question itself (a rotated secret,
    // an issuer without its secret configured, a request that is malformed),
    // which no client can repair by reconnecting, so it is an outage and not a
    // verdict on the token.
    throw new AuthsuIntrospectionUnavailable(`status_${response.status}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBounded(response));
  } catch (error) {
    if (error instanceof AuthsuIntrospectionUnavailable) throw error;
    throw new AuthsuIntrospectionUnavailable("invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new AuthsuIntrospectionUnavailable("invalid_answer");
  const answer = parsed as Record<string, unknown>;
  if (answer.active === false) return { active: false };
  if (answer.active !== true) throw new AuthsuIntrospectionUnavailable("invalid_answer");
  const subject = text(answer.sub, MAX_ID_LENGTH);
  const expiresAt =
    typeof answer.exp === "number" && Number.isSafeInteger(answer.exp) ? answer.exp * 1000 : null;
  // A token for another audience is not a token for Pages, whoever issued it:
  // it is refused as invalid so the client reconnects and asks for the app or
  // MCP resource. authsu's own answer for this endpoint is always one of the
  // two, so this guards a misconfigured or foreign issuer, never a good token.
  if (!isPagesAudience(config, answer.aud)) return { active: false };
  if (!subject || answer.iss !== config.issuer || expiresAt === null || expiresAt <= now())
    throw new AuthsuIntrospectionUnavailable("answer_mismatch");
  // Checked after the answer is known to be authsu's for this question: the
  // token is live and for this resource. No `act` is a grant the user holds.
  // An `act` that is there but names no agent is not the person alone.
  let actorId: string | null = null;
  if (answer.act !== undefined && answer.act !== null) {
    actorId = actorSubject(answer.act);
    if (!actorId) throw new AuthsuActorInvalid();
  } else if (answer.act === null) throw new AuthsuActorInvalid();
  const pageLimit = validPageLimit(answer[AUTHSU_PAGE_LIMIT_CLAIM])
    ? (answer[AUTHSU_PAGE_LIMIT_CLAIM] as number)
    : undefined;
  return {
    active: true,
    subject,
    actorId,
    organizationId: authsuOrganizationId(answer) ?? null,
    clientId: text(answer.client_id, 2048),
    scopes: appScopes(answer.scope),
    expiresAt,
    ...(pageLimit !== undefined && { pageLimit }),
  };
}
