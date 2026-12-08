/**
 * Render links: a capability that lets a browser with no session read one
 * Page, read-only, for at most ten minutes (docs/adr/pages-render-links.md).
 *
 * Two calls mint a link, and only for an agent credential (canIssueRenderLink).
 * When an agent saves a Page view with `edit_page` `set_view`, the Page host
 * signs a link capability with its own key (operation-journal.ts
 * signCapability) and adds `preview: { url, expires_at, hint }` to the response,
 * aiming at `/render/<page_id>?view=<view_id>#t=<token>`. When an agent calls
 * `read_page` with `render: "link"`, the host answers `{ kind: "render_link",
 * page_id, url, expires_at, hint }`, aiming at `/render/<page_id>#t=<token>`
 * for the whole Page, or at one view with `view_id`. The token is only ever in
 * the fragment, so no request carries it in a URL.
 *
 * The browser posts the token once to `POST /render/<page_id>/session`. The
 * host records the token's id (`host/render-link/<jti>`) and answers a second
 * capability, the render session, which the gateway sets as the
 * `__Secure-pages_render` cookie on `/render/<page_id>/`. The two purposes
 * never stand in for each other, nor for an asset upload or download
 * capability. A second exchange of the same link is refused.
 *
 * Every use rebuilds the minter's identity from the claims, read-only, with
 * credential kind `render-capability`, and the host runs its usual access
 * check on it. An OAuth grant is rechecked on every use. Removing the minter
 * from the Page ends the render at the next request; an API key or Kilo
 * agent token revoked after minting is not seen here (the host never holds
 * it), so its links live out their expiry, as a download URL does.
 *
 * The render routes never call authenticate() and read no credential but the
 * render capability. renderVerdict is the pure decision on a verified
 * payload, consumeRenderLink the pure decision on an exchange, and
 * renderOriginRefusal the pure decision on a request's origin.
 */
import { withAdmissionReason } from "./admission-reasons.ts";
import { HttpError } from "./auth.ts";
import { ISSUING_KINDS } from "./asset-uploads.ts";
import type {
  IssuingCredentialKind,
  PagesDurableObjectStorage,
  PagesIdentity,
} from "./asset-uploads.ts";
import { openCapability, signCapability } from "./operation-journal.ts";
import { base64 } from "../shared/base64.ts";

/** How long a render link and its session work: ten minutes at most, and no
 * longer than the minting credential's own lease. */
export const RENDER_LINK_TTL_MS = 10 * 60 * 1000;
/** The credential kind of an identity a render capability stands for. */
export const RENDER_CREDENTIAL = "render-capability";
/** The cookie that holds a render session. Its path scopes it to one Page's
 * render routes, so it never rides on a viewer or `/mcp` request. */
export const RENDER_COOKIE = "__Secure-pages_render";
/** The Page host routes the gateway's render hops reach, and the only ones
 * that read a render capability. */
export const RENDER_SESSION_PATH = "/internal/render/session";
export const RENDER_CONNECT_PATH = "/internal/render/connect";
export const RENDER_ASSET_PATH = "/internal/render/asset";
export const RENDER_SYNC_PATH = "/internal/render/sync";
export const RENDER_HOST_PATHS: readonly string[] = Object.freeze([
  RENDER_SESSION_PATH,
  RENDER_CONNECT_PATH,
  RENDER_ASSET_PATH,
  RENDER_SYNC_PATH,
]);
/** The link token on the exchange hop. The gateway sets it from the request
 * body; a client header of this name never reaches the host. */
export const RENDER_LINK_HEADER = "x-pages-render-link";
/** The candidate session tokens on the connect, asset and sync hops, comma
 * separated. The gateway sets it from the render cookies. */
export const RENDER_SESSION_HEADER = "x-pages-render";
/**
 * Consumed link ids: `host/render-link/<jti>` → `{ principal, exp }`.
 * Normative in the Page host's own storage: nothing else records which links
 * were opened, and nothing can rebuild the list. An id is kept until its
 * link expires; an exchange deletes expired ids. A purge clears the prefix.
 */
export const RENDER_LINK_PREFIX = "host/render-link/";
/** Live consumed ids one minting principal, and one Page, may hold. A Page
 * holds at most ten views, so an agent that opens each several times stays
 * inside them. The owner's `principal` ids are reserved: everyone else
 * shares `page - principal`, so readers can't lock the owner's agent out,
 * as connectionCapacity keeps the owner's sockets (index.ts). */
export const RENDER_LINK_LIMITS = Object.freeze({ principal: 64, page: 512 });
/** The most cookie values a render route tries. */
export const RENDER_COOKIE_VALUES = 8;
/** The longest token a render route reads. A capability is never longer
 * (operation-journal.ts openCapability). */
const RENDER_TOKEN_MAX = 4096;

const LINK = Object.freeze({ purpose: "pages-render-link-v1", prefix: "pr1" });
const SESSION = Object.freeze({ purpose: "pages-render-session-v1", prefix: "prs1" });
/** 16 random bytes, base64url without padding. */
const JTI = /^[A-Za-z0-9_-]{22}$/;
/** What a capability token can hold: `<prefix>.<payload>.<signature>`. */
const TOKEN_CHARACTERS = /^[A-Za-z0-9._-]+$/;

/** Whether `value` can be a token with `prefix`: the bound on what a render
 * route reads, or sends a Page host, before any signature is checked. */
const tokenShaped = (value: unknown, prefix: string): value is string =>
  typeof value === "string" &&
  value.length <= RENDER_TOKEN_MAX &&
  value.startsWith(`${prefix}.`) &&
  TOKEN_CHARACTERS.test(value);

/** Whether `value` can be a render link token. */
export const renderLinkShaped = (value: unknown): value is string =>
  tokenShaped(value, LINK.prefix);

/** The claims a render link and its session both carry. A session repeats
 * its link's claims, `jti` and `exp` included, under its own purpose. */
export type RenderClaims = {
  page: string;
  principal: string;
  namespace?: string;
  domain?: string;
  domain_exp?: number;
  kind: IssuingCredentialKind;
  grant?: string;
  iat: number;
  exp: number;
  jti: string;
};
export type RenderVerdict = "valid" | "expired" | "invalid";
export type ConsumeVerdict = "consumed" | "used" | "principal_limit" | "page_limit";

/** On only when `PAGES_RENDER_LINKS` is `true`. Default off. The gateway and
 * the Page hosts read the same value, so no host honours a render route on a
 * deployment with the feature off. */
export function renderLinksEnabled(
  env: { PAGES_RENDER_LINKS?: unknown } | null | undefined,
): boolean {
  const raw = env?.PAGES_RENDER_LINKS;
  return typeof raw === "string" && raw.trim() === "true";
}

/** Whether `identity` can mint a render link: an agent credential (API key,
 * OAuth connection or Kilo agent token), not a browser session or capability. */
export const canIssueRenderLink = (identity: Pick<PagesIdentity, "credentialKind">): boolean =>
  typeof identity.credentialKind === "string" && ISSUING_KINDS.has(identity.credentialKind);

/** The refusal for a credential `canIssueRenderLink` turns away. */
export const renderLinkIneligible = () =>
  new HttpError(
    403,
    "Only an agent credential (an API key, an OAuth connection or a Kilo agent token) makes render links. A browser session opens the Page itself and needs none.",
    "access_denied",
  );

/** `image` is `read_page`'s `render: "image"`, which no deployment serves. */
export const renderUnavailable = (image = false) =>
  new HttpError(
    404,
    image
      ? 'This deployment has no renderer, so render: "image" is unavailable. Use render: "link" and open the URL in a browser.'
      : "Render links are off on this deployment.",
    "render_unavailable",
  );
/** One refusal for a malformed, forged, expired or foreign link: verifying
 * needs the Page's own key, so they look the same. */
export const renderLinkRefusal = () =>
  new HttpError(
    401,
    "This render link is invalid or expired. For a new link, retry the set_view edit or call read_page with render again.",
    "render_link_invalid",
  );
export const renderLinkUsed = () =>
  new HttpError(
    409,
    "This render link was already opened, and a link opens once. For a new link, retry the set_view edit or call read_page with render again.",
    "render_link_used",
  );
export const renderLinkLimit = () =>
  new HttpError(
    429,
    "Too many render links are open for this Page. One frees up when it expires, ten minutes after it was made at most.",
    "render_link_limit",
  );
export const renderSessionRefusal = () =>
  new HttpError(
    401,
    "No render session for this Page. For a new link, retry the set_view edit or call read_page with render again, and open it.",
    "render_session_invalid",
  );

/**
 * The decision on a payload this Page signed: `valid`, `expired`, or
 * `invalid` (malformed, or for another Page). Pure: the signature, the OAuth
 * grant and Page access are checked around it.
 */
export function renderVerdict(
  claims: unknown,
  { pageId, now }: { pageId?: string; now: number },
): RenderVerdict {
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) return "invalid";
  const { page, principal, namespace, kind, grant, iat, exp, jti, domain, domain_exp } =
    claims as Record<string, unknown>;
  if (
    typeof pageId !== "string" ||
    page !== pageId ||
    typeof principal !== "string" ||
    !principal ||
    principal.length > 1024 ||
    (namespace !== undefined && (typeof namespace !== "string" || namespace.length > 512)) ||
    (domain !== undefined &&
      (namespace === undefined ||
        typeof domain !== "string" ||
        domain.length > 253 ||
        typeof domain_exp !== "number" ||
        !Number.isSafeInteger(domain_exp) ||
        typeof exp !== "number" ||
        domain_exp > exp)) ||
    (domain === undefined && domain_exp !== undefined) ||
    typeof kind !== "string" ||
    !ISSUING_KINDS.has(kind) ||
    (kind === "oauth") !== (typeof grant === "string" && grant.length > 0) ||
    typeof jti !== "string" ||
    !JTI.test(jti) ||
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat) ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    exp <= iat ||
    exp - iat > RENDER_LINK_TTL_MS
  )
    return "invalid";
  return now < exp ? "valid" : "expired";
}

/** The claims of a link token valid for this Page now, or null. Signature,
 * purpose and verdict only: the OAuth grant is `verifyRenderLink`'s. */
export async function screenRenderLink(
  storage: PagesDurableObjectStorage,
  token: unknown,
  { pageId, now }: { pageId?: string; now: number },
): Promise<RenderClaims | null> {
  const claims = await openCapability(storage, token, LINK);
  return renderVerdict(claims, { pageId, now }) === "valid" ? (claims as RenderClaims) : null;
}

/** The claims of the first candidate session token valid for this Page now,
 * or null. A sibling subdomain can set a cookie of the same name; it never
 * opens, so it can't hide the real one. With `jti`, only the session that
 * carries that id counts. */
export async function screenRenderSession(
  storage: PagesDurableObjectStorage,
  candidates: readonly string[],
  { pageId, now, jti }: { pageId?: string; now: number; jti?: string },
): Promise<RenderClaims | null> {
  for (const token of candidates.slice(0, RENDER_COOKIE_VALUES)) {
    const claims = await openCapability(storage, token, SESSION);
    if (jti !== undefined && claims?.jti !== jti) continue;
    if (renderVerdict(claims, { pageId, now }) === "valid") return claims as RenderClaims;
  }
  return null;
}

async function liveGrant(
  claims: RenderClaims | null,
  grantActive: (grant: string) => Promise<boolean>,
): Promise<RenderClaims | null> {
  if (!claims) return null;
  if (claims.kind === "oauth" && !(await grantActive(claims.grant as string))) return null;
  return claims;
}

/** A link token's claims for an exchange, its OAuth grant rechecked. */
export async function verifyRenderLink(
  storage: PagesDurableObjectStorage,
  token: unknown,
  pageId: string | undefined,
  grantActive: (grant: string) => Promise<boolean>,
  now = Date.now(),
): Promise<RenderClaims> {
  const claims = await liveGrant(
    await screenRenderLink(storage, token, { pageId, now }),
    grantActive,
  );
  if (!claims) throw renderLinkRefusal();
  return claims;
}

/** A render session's claims for a connect, asset read or socket, its OAuth
 * grant rechecked. With `jti`, only the session that carries that id counts
 * (a socket's renewal). */
export async function verifyRenderSession(
  storage: PagesDurableObjectStorage,
  candidates: readonly string[],
  pageId: string | undefined,
  grantActive: (grant: string) => Promise<boolean>,
  now = Date.now(),
  jti?: string,
): Promise<RenderClaims> {
  const claims = await liveGrant(
    await screenRenderSession(storage, candidates, { pageId, now, jti }),
    grantActive,
  );
  if (!claims) throw renderSessionRefusal();
  return claims;
}

/**
 * The identity a verified render capability stands for: its minter's
 * principal (and namespace), read-only, until the capability expires. A
 * capability that names a company domain carries it as `domainEvidence`,
 * which domain-access.ts turns into a lease while the deployment still
 * allows the domain. It decides nothing itself; the Page's record decides
 * access.
 */
export function renderIdentity(claims: RenderClaims) {
  return Object.freeze({
    principal: claims.principal,
    ...(claims.namespace !== undefined && { namespace: claims.namespace }),
    ...(claims.domain !== undefined && {
      domainEvidence: Object.freeze({
        domain: claims.domain,
        expiresAt: claims.domain_exp as number,
      }),
    }),
    displayName: claims.principal,
    accountDisplayName: null,
    driver: "API",
    canWrite: false,
    credentialKind: RENDER_CREDENTIAL,
    expiresAt: claims.exp,
  });
}

const base64url = (bytes: Uint8Array) =>
  base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * Sign a render link for `identity` on this Page, after the caller's read
 * check. `exp` is ten minutes away, or the credential's own lease when that
 * comes first: an OAuth token's or a Kilo agent token's. An API key
 * identity's `expiresAt` is the life of its verification, not a lease, so it
 * does not bound the link.
 *
 * The domain claim is the minter's company domain lease, copied when it is
 * for the minter's own namespace. It ends at the lease's expiry; for an API
 * key, at `verifiedEmailUntil`, when the verified email stops being evidence
 * (domain-access.ts), and with no such time there is no claim.
 */
export async function issueRenderLink(
  storage: PagesDurableObjectStorage,
  {
    pageId,
    viewId,
    identity,
    origin,
    now = Date.now(),
  }: {
    pageId: string;
    viewId?: string;
    identity: PagesIdentity;
    origin: string;
    now?: number;
  },
) {
  if (!canIssueRenderLink(identity)) throw renderLinkIneligible();
  const kind = identity.credentialKind as IssuingCredentialKind;
  if (kind === "oauth" && (typeof identity.grantId !== "string" || !identity.grantId))
    throw new Error("OAuth identity has no grant");
  const lease = kind === "api-key" ? Infinity : identity.expiresAt;
  if (typeof lease !== "number") throw new Error("A leased credential has no expiry");
  const exp = Math.floor(Math.min(now + RENDER_LINK_TTL_MS, lease));
  if (!Number.isSafeInteger(exp) || exp <= now) throw renderLinkRefusal();
  const domain = identity.domainAccess;
  const deadline = kind === "api-key" ? identity.verifiedEmailUntil : domain?.expiresAt;
  // Whole milliseconds, as `exp` is: renderVerdict takes integers only.
  const domainExp =
    typeof deadline === "number" && Number.isFinite(deadline)
      ? Math.floor(Math.min(deadline, exp))
      : NaN;
  const claims: RenderClaims = {
    page: pageId,
    principal: identity.principal,
    kind,
    iat: now,
    exp,
    jti: base64url(crypto.getRandomValues(new Uint8Array(16))),
    ...(identity.namespace !== undefined && { namespace: identity.namespace }),
    ...(kind === "oauth" && { grant: identity.grantId as string }),
    ...(typeof identity.namespace === "string" &&
      domain &&
      typeof domain.domain === "string" &&
      domain.namespace === identity.namespace &&
      Number.isSafeInteger(domainExp) &&
      domainExp > now && {
        domain: domain.domain,
        domain_exp: domainExp,
      }),
  };
  const token = await signCapability(storage, { ...LINK, payload: claims });
  return {
    url: `${origin}/render/${pageId}${viewId === undefined ? "" : `?view=${encodeURIComponent(viewId)}`}#t=${token}`,
    expires_at: new Date(exp).toISOString(),
    hint:
      viewId === undefined
        ? "Open this one-time link in your own browser to check what the saved Page draws."
        : "Open this one-time link in your own browser to check what the saved view drew.",
  };
}

/**
 * The decision on exchanging a link, from the consumed ids stored now
 * (`RENDER_LINK_PREFIX` keys and their values). Pure. An id still stored is
 * `used`, expired or not. Otherwise the live ids count against the limits:
 * the minter's own, then, for a minter other than the Page's `owner`, the
 * ids every principal but the owner holds, which share `page - principal`.
 * The owner's ids count against its own limit only. `expired` lists the
 * keys to delete, whatever the verdict. A value this code did not write
 * counts as live against the shared limit and is never deleted.
 */
export function consumeRenderLink(
  stored: Iterable<[string, unknown]>,
  claims: Pick<RenderClaims, "jti" | "principal" | "exp">,
  owner: string,
  now: number,
): { verdict: ConsumeVerdict; expired: string[] } {
  const expired: string[] = [];
  let used = false,
    principal = 0,
    others = 0;
  for (const [key, value] of stored) {
    if (key === RENDER_LINK_PREFIX + claims.jti) used = true;
    const entry = value as { principal?: unknown; exp?: unknown } | null | undefined;
    const readable =
      !!entry &&
      typeof entry === "object" &&
      typeof entry.principal === "string" &&
      typeof entry.exp === "number" &&
      Number.isSafeInteger(entry.exp);
    if (readable && (entry.exp as number) <= now) {
      expired.push(key);
      continue;
    }
    if (readable && entry.principal === claims.principal) principal++;
    if (!readable || entry.principal !== owner) others++;
  }
  const verdict: ConsumeVerdict = used
    ? "used"
    : principal >= RENDER_LINK_LIMITS.principal
      ? "principal_limit"
      : claims.principal !== owner &&
          others >= RENDER_LINK_LIMITS.page - RENDER_LINK_LIMITS.principal
        ? "page_limit"
        : "consumed";
  return { verdict, expired };
}

/** Durable Object storage deletes at most this many keys in one call. */
const DELETE_BATCH = 128;

/**
 * Exchange a verified link for a render session, once. The caller runs it in
 * the Page host's admission queue, so exchanges never interleave. The id is
 * durable (`storage.sync`) before the session is signed: a crash after that
 * leaves the link used and no session issued, so a link opens at most once.
 */
export async function exchangeRenderLink(
  storage: PagesDurableObjectStorage,
  claims: RenderClaims,
  owner: string,
  now = Date.now(),
): Promise<{ session: string; expires_at: string }> {
  const { verdict, expired } = consumeRenderLink(
    await storage.list({ prefix: RENDER_LINK_PREFIX }),
    claims,
    owner,
    now,
  );
  for (let index = 0; index < expired.length; index += DELETE_BATCH)
    await storage.delete(expired.slice(index, index + DELETE_BATCH));
  if (verdict === "used") throw renderLinkUsed();
  if (verdict !== "consumed") throw renderLinkLimit();
  await storage.put(RENDER_LINK_PREFIX + claims.jti, {
    principal: claims.principal,
    exp: claims.exp,
  });
  if (typeof storage.sync !== "function") throw new TypeError("Storage does not support sync()");
  await storage.sync();
  return {
    session: await signCapability(storage, { ...SESSION, payload: { ...claims } }),
    expires_at: new Date(claims.exp).toISOString(),
  };
}

/** The path a render session cookie is set on: one Page's render routes. */
export const renderCookiePath = (pageId: string): string => `/render/${pageId}/`;

/** The `Set-Cookie` value for a render session on `pageId`, alive for the
 * whole seconds left before `expiresAt`, and at least one. */
export function renderSessionCookie(
  pageId: string,
  token: string,
  expiresAt: number,
  now = Date.now(),
): string {
  const maxAge = Math.max(1, Math.floor((expiresAt - now) / 1000));
  return `${RENDER_COOKIE}=${token}; Path=${renderCookiePath(pageId)}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

/**
 * Every value of the render cookie in a `Cookie` header, in order, that can
 * be a render session token: at most `RENDER_COOKIE_VALUES` of them. A link
 * token or any other value never reaches a Page host. A duplicate name is
 * expected (a sibling subdomain can set one), so each is kept for the route
 * to try.
 */
export function renderCookieValues(header: string | null): string[] {
  const values: string[] = [];
  for (const part of (header ?? "").split(";")) {
    const pair = part.trim();
    if (!pair.startsWith(`${RENDER_COOKIE}=`)) continue;
    const value = pair.slice(RENDER_COOKIE.length + 1);
    if (!tokenShaped(value, SESSION.prefix)) continue;
    values.push(value);
    if (values.length === RENDER_COOKIE_VALUES) break;
  }
  return values;
}

/** The candidate session tokens a gateway hop carries. */
export const renderSessionCandidates = (request: Request): string[] =>
  (request.headers.get(RENDER_SESSION_HEADER) ?? "")
    .split(",")
    .filter((value) => value.length > 0)
    .slice(0, RENDER_COOKIE_VALUES);

/**
 * The refusal for a render request another origin started, or null. Pure.
 * An `Origin` must be this Pages origin, and a `Sec-Fetch-Site` must be
 * `same-origin`: `same-site` is refused, since `SameSite` does not stop a
 * sibling subdomain. The exchange and a socket upgrade need the `Origin`: a
 * browser always sends one on both, and a WebSocket has no CORS to stop
 * another origin reading its answers. A read with neither header is a
 * client that holds the cookie without a browser's fetch metadata.
 */
export function renderOriginRefusal(request: Request, publicOrigin: string): HttpError | null {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const read =
    (request.method === "GET" || request.method === "HEAD") &&
    request.headers.get("upgrade") === null;
  if (
    (origin !== null && origin !== publicOrigin) ||
    (site !== null && site !== "same-origin") ||
    (!read && origin !== publicOrigin)
  )
    return withAdmissionReason(new HttpError(403, "Use this Pages origin"), "origin_rejected");
  return null;
}
