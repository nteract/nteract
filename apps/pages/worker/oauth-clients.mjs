// @ts-check
/** Which OAuth clients may ask a person for access to `/mcp`, and what Pages
 * calls them.
 *
 * Two kinds of public client are admitted, both with PKCE and no secret:
 *
 * - A client Pages names itself: a fixed id with one exact callback.
 * - A client that names itself with a client ID metadata document: its id is
 *   an `https` URL, and the JSON document at that URL lists its callbacks.
 *   Admission proves only that the request names a callback the owner of that
 *   URL listed. A signed-in person still has to approve the consent screen,
 *   which shows the URL's host.
 *
 * Every valid metadata URL is admitted. Product names below are display hints,
 * never an access policy. The Cloudflare package supplies a public-only HTTPS fetch boundary
 * (DEPLOYMENT.md, Outbound requests). Other runtimes must supply their own. URL spelling alone
 * cannot prevent a public DNS name from resolving to a private address.
 *
 * There is no dynamic registration and no client secret. */

import { BodyTooLargeError, isLoopbackHost, readBoundedText } from "./http-safety.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {{
 *   id: string;
 *   name: string;
 *   host: string;
 *   declaredName?: string;
 *   redirectUris: string[];
 *   named: boolean;
 *   known: boolean;
 * }} OAuthClient
 */

export const CHATGPT_CLIENT = "https://chatgpt.com/oauth/client.json";
// Codex publishes a distinct client metadata document with its loopback callback.
export const CODEX_CLIENT = "https://chatgpt.com/oauth/codex/client.json";
export const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
export const KILO_REDIRECT = "http://127.0.0.1:19876/mcp/oauth/callback";

const LOCAL_TEST_CLIENT = "pages-local-e2e";
// The draft recommends reading at most 5 kilobytes of a metadata document.
const MAX_METADATA_BYTES = 5120;
const MAX_CLIENT_ID_LENGTH = 256;
const MAX_REDIRECT_URIS = 32;
const MAX_CACHED_CLIENTS = 64;
const MAX_METADATA_FETCHES = 16;
/** Mutable so tests can shorten them. `fetch` bounds one read of a metadata
 * document, headers and body. `wait` bounds how long a request waits for
 * another request's fetch of the same client id; `poll` is the interval of
 * its own timer. */
export const metadataFetchTimeouts = { fetch: 5000, wait: 10_000, poll: 5 };
// How long past its timeout a fetch still holds its client id. A fetch that
// never settles, because its request was dropped, frees the id after this.
const FETCH_HOLD_SLACK_MS = 1000;
// A driver label longer than this is refused elsewhere (auth.mjs driverLabel).
const MAX_DRIVER_LENGTH = 80;
// The supported HTTP callback hosts for native clients.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
// Names that never belong to a public site: reserved for local networks,
// tests and other resolvers. A document host must not end in one.
const PRIVATE_SUFFIXES = new Set([
  "alt",
  "arpa",
  "corp",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localhost",
  "onion",
  "test",
]);
/** Display names for familiar clients. Metadata URLs need no entry here to
 * connect; their document still has to pass the same validation. */
const CLIENT_NAMES = new Map([
  ["pages-chatgpt", "ChatGPT"],
  [CHATGPT_CLIENT, "ChatGPT"],
  [CODEX_CLIENT, "Codex"],
  ["pages-kilo", "Kilo"],
  ["https://kilo.ai/docs/oauth/kilo/client.json", "Kilo"],
  [LOCAL_TEST_CLIENT, "Local test client"],
  ["https://claude.ai/oauth/mcp-oauth-client-metadata", "Claude"],
  ["https://claude.ai/oauth/claude-code-client-metadata", "Claude Code"],
]);

/** A refusal an OAuth endpoint answers with: `error` is the OAuth error code. */
export class OAuthError extends Error {
  /**
   * @param {string} error
   * @param {string} message
   * @param {number} [status]
   */
  constructor(error, message, status = 400) {
    super(message);
    this.error = error;
    this.status = status;
  }
}

/**
 * @param {string} hostname
 * @returns {boolean}
 */
function publicHostname(hostname) {
  if (hostname.length > 253) return false;
  const labels = hostname.split(".");
  const last = labels.at(-1);
  // The URL parser has already lowercased the host, encoded it as punycode and
  // rewritten every numeric form of an IPv4 address as dotted decimal, so an
  // alphabetic last label rules out IP literals. IPv6 literals have brackets.
  return (
    labels.length >= 2 &&
    last !== undefined &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /[a-z]/.test(last) &&
    !PRIVATE_SUFFIXES.has(last)
  );
}

/** The URL of a client id that names a metadata document Pages will fetch, or
 * null. The id must already be in the form the URL parser writes, because it
 * is compared as a string with the document's own `client_id`: `https`, the
 * default port, a path, and no credentials, query, fragment or dot segments.
 * The host must be a public DNS name. `origin` is this deployment's public
 * origin: a document on the Pages host itself would pass as Pages.
 * @param {unknown} clientId
 * @param {string} [origin]
 * @returns {URL | null}
 */
export function metadataClientUrl(clientId, origin) {
  if (typeof clientId !== "string" || clientId.length > MAX_CLIENT_ID_LENGTH) return null;
  /** @type {URL} */
  let url;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (
    url.href !== clientId ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname === "/" ||
    /[?#]/.test(clientId) ||
    !publicHostname(url.hostname) ||
    (origin !== undefined && url.hostname === new URL(origin).hostname)
  )
    return null;
  return url;
}

/** The Cloudflare package sets this alongside global_fetch_strictly_public
 * as required deployment configuration. On another runtime, the operator must
 * establish equivalent public-only HTTPS fetching first. It is not a client
 * policy or a DNS preflight, and the string alone cannot provide a boundary.
 * @param {PagesEnv | null | undefined} env
 * @returns {boolean}
 */
export function metadataEgressConfigured(env) {
  return env?.PAGES_OAUTH_METADATA_EGRESS === "public-https";
}

/** The name a person knows a client by, in the account's "Connected agents"
 * list and wherever a stored grant is described. A metadata-document client
 * Pages has no name for is called by the host of its id, never by the name it
 * gives itself.
 * @param {string} clientId
 * @returns {string}
 */
export function oauthClientName(clientId) {
  return CLIENT_NAMES.get(clientId) ?? metadataClientUrl(clientId)?.hostname ?? "Unknown client";
}

/** The driver label for requests made with a grant, when the client sends
 * none of its own.
 * @param {string} clientId
 * @returns {string}
 */
export function oauthDriverName(clientId) {
  const name = clientId === LOCAL_TEST_CLIENT ? null : oauthClientName(clientId);
  return name && name !== "Unknown client" && name.length <= MAX_DRIVER_LENGTH ? name : "MCP";
}

/** The client id an auth event records: a recognized id in full, the host of
 * any other metadata-document id, or "unknown". A stranger chooses the rest of
 * such a URL, so it stays out of the log.
 * @param {unknown} clientId
 * @returns {string | undefined}
 */
export function loggedClientId(clientId) {
  if (clientId === undefined) return undefined;
  if (typeof clientId === "string" && CLIENT_NAMES.has(clientId)) return clientId;
  return metadataClientUrl(clientId)?.hostname ?? "unknown";
}

/** A client Pages names itself, with its one exact callback, or null.
 * @param {string} clientId
 * @param {string} origin
 * @param {PagesEnv} env
 * @returns {OAuthClient | null}
 */
export function namedClient(clientId, origin, env) {
  /**
   * @param {string} site
   * @param {string} redirectUri
   * @returns {OAuthClient}
   */
  const named = (site, redirectUri) => ({
    id: clientId,
    name: CLIENT_NAMES.get(clientId) ?? clientId,
    host: new URL(site).host,
    redirectUris: [redirectUri],
    named: true,
    known: true,
  });
  if (clientId === "pages-chatgpt") return named("https://chatgpt.com/", CHATGPT_REDIRECT);
  if (clientId === "pages-kilo") return named("https://kilo.ai/", KILO_REDIRECT);
  if (
    clientId === LOCAL_TEST_CLIENT &&
    env.PAGES_E2E_ONLY === "true" &&
    env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" &&
    isLoopbackHost(new URL(origin).hostname)
  )
    return named(origin, origin + "/oauth/test/callback");
  return null;
}

/**
 * @param {unknown} value
 * @returns {URL | null}
 */
function redirectUrl(value) {
  if (typeof value !== "string" || !value || value.length > 2048 || value.includes("#"))
    return null;
  /** @type {URL} */
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // Keep the supported callback path alphabet the same for every client.
  if (url.username || url.password || !/^[A-Za-z0-9._~%/+=@:-]*$/.test(url.pathname)) return null;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) ? url : null;
}

/** Whether a callback is on the person's own computer, where any local
 * program can listen for it.
 * @param {string} redirectUri
 * @returns {boolean}
 */
export function loopbackRedirect(redirectUri) {
  return redirectUrl(redirectUri)?.protocol === "http:";
}

/** Whether `client` may be sent back to `redirectUri`. A callback is `https`
 * or loopback `http`, has a supported path, and must be one
 * the client lists, compared as a string.
 * The one exception is the port of a loopback callback (RFC 8252 section
 * 7.3): a native app binds whichever port is free, so its listed callback
 * matches on scheme, host, path and query alone. A metadata-document client
 * is never sent to the Pages hostname, on any port. The consent screen would
 * show a destination the person already trusts, and the browser would send
 * the Pages session cookie there: a cookie belongs to a hostname, not to a
 * port. That holds on a loopback origin too, where the callback would be
 * another program on the same computer (`loopbackNameClash`).
 * @param {Pick<OAuthClient, "named" | "redirectUris">} client
 * @param {string} redirectUri
 * @param {string} origin
 * @returns {boolean}
 */
export function redirectAllowed(client, redirectUri, origin) {
  if (client.named) return client.redirectUris.includes(redirectUri);
  const url = redirectUrl(redirectUri);
  if (!url || url.hostname === new URL(origin).hostname) return false;
  if (client.redirectUris.includes(redirectUri)) return true;
  if (url.protocol !== "http:") return false;
  return client.redirectUris.some((listed) => {
    const candidate = redirectUrl(listed);
    return (
      candidate?.protocol === "http:" &&
      candidate.hostname === url.hostname &&
      candidate.pathname === url.pathname &&
      candidate.search === url.search
    );
  });
}

/** The loopback name Pages is not using, when Pages runs on a loopback origin
 * and `redirectUri` is a callback on that origin's hostname; otherwise null.
 * `redirectAllowed` refuses such a callback. A local server reaches that
 * client by running under the other name, so the two do not share cookies.
 * @param {string} redirectUri
 * @param {string} origin
 * @returns {"127.0.0.1" | "localhost" | null}
 */
export function loopbackNameClash(redirectUri, origin) {
  const url = redirectUrl(redirectUri);
  const pages = new URL(origin);
  if (!url || pages.protocol !== "http:" || !LOOPBACK_HOSTS.has(pages.hostname)) return null;
  if (url.hostname !== pages.hostname) return null;
  return pages.hostname === "localhost" ? "127.0.0.1" : "localhost";
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function displayName(value) {
  // Control and format characters (bidirectional overrides, zero-width
  // joiners) could reorder or hide text beside the name on the consent screen.
  if (typeof value !== "string" || value.length > 128 || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  return value.trim() || null;
}

/** The client a fetched metadata document describes, or an `invalid_client`
 * refusal. The document must name the URL it was fetched from, list its
 * callbacks, and describe a public client using the authorization code flow.
 * `grant_types` and `response_types` default as RFC 7591 says when absent.
 * @param {URL} url
 * @param {unknown} metadata
 * @returns {OAuthClient}
 */
export function clientFromMetadata(url, metadata) {
  const record =
    metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
      ? /** @type {Record<string, unknown>} */ (metadata)
      : null;
  const methods = record?.token_endpoint_auth_methods_supported;
  const declaredName = displayName(record?.client_name);
  /**
   * @param {unknown} value
   * @param {string} required
   * @returns {boolean}
   */
  const lists = (value, required) =>
    value === undefined || (Array.isArray(value) && value.includes(required));
  if (
    record === null ||
    record.client_id !== url.href ||
    !declaredName ||
    "client_secret" in record ||
    !Array.isArray(record.redirect_uris) ||
    !record.redirect_uris.length ||
    record.redirect_uris.length > MAX_REDIRECT_URIS ||
    record.redirect_uris.some((uri) => typeof uri !== "string") ||
    !lists(record.grant_types, "authorization_code") ||
    !lists(record.response_types, "code") ||
    // ChatGPT's document names a signed-assertion method first and lists
    // "none" among the methods it supports. Either form declares a client
    // that works without a secret.
    !(
      record.token_endpoint_auth_method === "none" ||
      (Array.isArray(methods) && methods.includes("none"))
    )
  )
    throw new OAuthError(
      "invalid_client",
      `The client information at ${url.hostname} does not describe a client Pages can connect.`,
    );
  const name = CLIENT_NAMES.get(url.href);
  return {
    id: url.href,
    name: name ?? url.hostname,
    host: url.host,
    // The document's own name for the client. The consent screen shows it as
    // a claim, and only for a client Pages has no name for.
    declaredName,
    redirectUris: /** @type {string[]} */ (record.redirect_uris),
    named: false,
    known: name !== undefined,
  };
}

/** A body's text, read up to `limit` bytes. A longer body is a RangeError.
 * When `signal` aborts, the read stops with the signal's reason, whether or
 * not the runtime ties the body to the signal that fetched it, and without
 * waiting for the body's cancellation to finish.
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {number} limit
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
export async function boundedText(body, limit, signal) {
  try {
    return await readBoundedText(body, limit, { signal, fatal: true });
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new RangeError("Body too large");
    throw error;
  }
}

/** When a fetched document stops being fresh, in milliseconds: its max-age
 * less its age, capped at five minutes, or one minute when it names none.
 * Zero means do not keep it.
 * @param {Headers} headers
 * @returns {number}
 */
function metadataFreshUntil(headers) {
  const directives = (headers.get("cache-control") ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase());
  if (directives.some((part) => /^(?:no-store|no-cache|private)(?:=|$)/.test(part))) return 0;
  const maxAges = directives.filter((part) => /^max-age(?:=|$)/.test(part));
  const seconds = maxAges.length ? maxAges[0].match(/^max-age=(?:"(\d+)"|(\d+))$/) : null;
  if (maxAges.length > 1 || (maxAges.length && !seconds)) return 0;
  const lifetime = Math.min(300, seconds ? Number(seconds[1] ?? seconds[2]) : 60);
  const ageHeader = headers.get("age");
  if (ageHeader !== null && !/^\d+$/.test(ageHeader)) return 0;
  const date = Date.parse(headers.get("date") ?? "");
  const age = Math.max(
    Number(ageHeader ?? 0),
    Number.isFinite(date) ? (Date.now() - date) / 1000 : 0,
    0,
  );
  return Date.now() + Math.max(0, lifetime - age) * 1000;
}

/**
 * @param {URL} url
 * @returns {Promise<{ client: OAuthClient; freshUntil: number }>}
 */
async function fetchClient(url) {
  /** @type {unknown} */
  let metadata;
  /** @type {number} */
  let freshUntil;
  try {
    // The URL is one a stranger chose. Redirects are not followed, so the
    // request goes only to the host that was checked, and nothing but the
    // parsed document leaves this function.
    const signal = AbortSignal.timeout(metadataFetchTimeouts.fetch);
    const fetched = await fetch(url.href, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (
      fetched.status !== 200 ||
      !/^application\/(?:[a-z0-9.-]+\+)?json(?:;|$)/i.test(
        fetched.headers.get("content-type") ?? "",
      )
    ) {
      await fetched.body?.cancel();
      throw Error("Unusable metadata");
    }
    freshUntil = metadataFreshUntil(fetched.headers);
    metadata = JSON.parse(await boundedText(fetched.body, MAX_METADATA_BYTES, signal));
  } catch {
    throw new OAuthError(
      "temporarily_unavailable",
      `Pages could not read the client information at ${url.hostname}. Try again.`,
      503,
    );
  }
  return { client: clientFromMetadata(url, metadata), freshUntil };
}

// Validated documents, shared by every request in an isolate and keyed by
// client id. Only a document that passed validation is kept, and only while
// it is fresh. Both maps are bounded: a stranger chooses the keys.
/** @type {Map<string, { client: OAuthClient; freshUntil: number }>} */
const cachedClients = new Map();
// Client ids being fetched, each with the time its fetch stops holding it.
// This holds no promise: see `metadataClient`.
/** @type {Map<string, { until: number }>} */
const fetchingClients = new Map();

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** @param {string} message */
const busy = (message) => new OAuthError("temporarily_unavailable", message, 503);

/**
 * @param {string} id
 * @param {OAuthClient} client
 * @param {number} freshUntil
 */
function keepClient(id, client, freshUntil) {
  const now = Date.now();
  if (freshUntil <= now) return;
  for (const [key, entry] of cachedClients) if (entry.freshUntil <= now) cachedClients.delete(key);
  // A Map keeps insertion order, so the first key is the oldest entry.
  if (cachedClients.size >= MAX_CACHED_CLIENTS) {
    const oldest = cachedClients.keys().next().value;
    if (oldest !== undefined) cachedClients.delete(oldest);
  }
  cachedClients.set(id, { client, freshUntil });
}

/** The client a metadata document describes. `url` comes from
 * `metadataClientUrl`.
 *
 * One request fetches a client id at a time, and no request awaits a promise
 * another request created: celld 0.6.3 would resume the waiter inside the
 * fetching request and drop its later work when that request responds
 * (isolate-setup.mjs). The request that starts a fetch awaits it. Another
 * request for the same id waits on its own timer until that fetch is over,
 * then reads the cache, or fetches for itself when nothing was kept (a failed
 * fetch, or a document that says not to store it).
 * @param {URL} url
 * @param {PagesEnv | null | undefined} env
 * @returns {Promise<OAuthClient>}
 */
export async function metadataClient(url, env) {
  // Check before consulting the shared cache too. A differently configured
  // request must never borrow a previous deployment's successful fetch.
  if (!metadataEgressConfigured(env))
    throw new OAuthError(
      "temporarily_unavailable",
      "OAuth client metadata fetching is not configured. Ask the Pages operator to configure public-only HTTPS egress.",
      503,
    );
  const id = url.href;
  const giveUp = Date.now() + metadataFetchTimeouts.wait;
  for (;;) {
    const now = Date.now();
    const cached = cachedClients.get(id);
    if (cached && cached.freshUntil > now) return cached.client;
    cachedClients.delete(id);
    const held = fetchingClients.get(id);
    if (held === undefined || now >= held.until) break;
    if (now >= giveUp) throw busy(`Pages is still reading ${url.hostname}. Try again.`);
    await sleep(metadataFetchTimeouts.poll);
  }
  // Claimed below in the same synchronous step as the check above.
  const now = Date.now();
  for (const [key, entry] of fetchingClients) if (now >= entry.until) fetchingClients.delete(key);
  if (fetchingClients.size >= MAX_METADATA_FETCHES)
    throw busy("Pages is checking too many clients at once. Try again.");
  const hold = { until: now + metadataFetchTimeouts.fetch + FETCH_HOLD_SLACK_MS };
  fetchingClients.set(id, hold);
  try {
    const { client, freshUntil } = await fetchClient(url);
    keepClient(id, client, freshUntil);
    return client;
  } finally {
    // A fetch that outlived its hold leaves a newer request's claim alone.
    if (fetchingClients.get(id) === hold) fetchingClients.delete(id);
  }
}
