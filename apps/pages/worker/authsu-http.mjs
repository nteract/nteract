// @ts-check
import { BodyTooLargeError, readBoundedText } from "./http-safety.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {{ access_token: string; expires_in: number; scope: string }} AuthsuDirectoryToken
 */

const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

/** authsu's endpoints could not be reached, or answered 429 or 5xx. Signing in
 * again may work. */
export class AuthsuUnavailable extends Error {
  /** @param {number} [status] */
  constructor(status) {
    super("authsu is temporarily unavailable");
    this.name = "AuthsuUnavailable";
    /** @type {number | undefined} */
    this.status = status;
  }
}
/** authsu answered with something this module doesn't accept. */
export class AuthsuProtocolError extends Error {
  /** @param {string} [message] */
  constructor(message = "authsu returned an invalid response") {
    super(message);
    this.name = "AuthsuProtocolError";
  }
}
/**
 * @param {Response} response
 * @returns {Promise<string>}
 */
export async function readLimited(response) {
  try {
    return await readBoundedText(response.body, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new AuthsuProtocolError();
    throw new AuthsuUnavailable();
  }
}

/** Cancels an unread response body so its stream does not linger.
 * @param {Response | null | undefined} response
 * @returns {Promise<void>}
 */
export async function discardBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {}
}

/** A request to authsu. Redirects are refused: a code, a verifier or a
 * refresh token must stay at the endpoint discovery named.
 * @param {typeof fetch} fetcher
 * @param {string | URL} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export async function authsuFetch(fetcher, url, init = {}) {
  let response;
  try {
    response = await fetcher(url, {
      ...init,
      headers: { Accept: "application/json", ...init.headers },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new AuthsuUnavailable();
  }
  if (response.status >= 300 && response.status < 400) {
    await discardBody(response);
    throw new AuthsuProtocolError();
  }
  return response;
}

/** The `client_id` Pages authenticates a token exchange with. It is authsu's
 * name for the app (its `audience.AppClientID`), not the URL of the client
 * metadata document that identifies Pages' public sign-in client. */
export const AUTHSU_APP_CLIENT_ID = "app.susu.dev";

const GRANT_TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const TOKEN_TYPE_ACCESS = "urn:ietf:params:oauth:token-type:access_token";
/** What the one exchange Pages makes asks for, and all authsu will issue. */
export const EXCHANGE_SCOPE = "org:read directory:read";
const EXCHANGE_SCOPES = new Set(EXCHANGE_SCOPE.split(" "));
const MIN_CLIENT_SECRET_LENGTH = 32;
const MAX_CLIENT_SECRET_LENGTH = 256;
// What authsu's `ParseClientSecret` takes: visible ASCII, no space.
const CLIENT_SECRET = /^[\x21-\x7e]+$/u;

/** `PAGES_AUTHSU_CLIENT_SECRET` as authsu will accept it, or null when it is
 * unset or unusable. Either way the directory is off and sign-in is
 * unaffected, so a bad value never breaks signing in.
 * @param {PagesEnv | null | undefined} env
 * @returns {string | null}
 */
export function authsuClientSecret(env) {
  const secret = env?.PAGES_AUTHSU_CLIENT_SECRET;
  return typeof secret === "string" &&
    secret.length >= MIN_CLIENT_SECRET_LENGTH &&
    secret.length <= MAX_CLIENT_SECRET_LENGTH &&
    CLIENT_SECRET.test(secret)
    ? secret
    : null;
}

/** HTTP Basic client authentication (RFC 6749 section 2.3.1): the id and the
 * secret are form-urlencoded, joined by a colon and base64 encoded. Only this
 * form is used: authsu takes no `client_secret` body parameter and no
 * `client_assertion`.
 * @param {string} secret
 * @returns {string}
 */
function basicAuthorization(secret) {
  /** @param {string} value */
  const form = (value) => encodeURIComponent(value).replace(/%20/g, "+");
  const bytes = new TextEncoder().encode(`${form(AUTHSU_APP_CLIENT_ID)}:${form(secret)}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

/** Exchanges a user's app access token for a short-lived token for authsu's
 * own API (RFC 8693), as the app client. Returns `{ access_token, expires_in,
 * scope }` for a response that is entirely what the request asked for.
 *
 * Throws `AuthsuUnavailable` for a failure a retry may clear (a network error,
 * 429 or 5xx, including the 503 authsu gives while it has no secret
 * configured), and `AuthsuProtocolError` for anything else: a refusal
 * (`invalid_client`, `invalid_grant`, `invalid_target`, `invalid_scope`) or a
 * response that does not validate. Neither message nor error carries a token
 * or the secret.
 * @param {typeof fetch} fetcher
 * @param {string} issuer
 * @param {string} secret
 * @param {string} subjectToken
 * @returns {Promise<AuthsuDirectoryToken>}
 */
export async function exchangeForDirectoryToken(fetcher, issuer, secret, subjectToken) {
  const response = await authsuFetch(fetcher, `${issuer}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicAuthorization(secret),
    },
    body: new URLSearchParams({
      grant_type: GRANT_TOKEN_EXCHANGE,
      subject_token: subjectToken,
      subject_token_type: TOKEN_TYPE_ACCESS,
      audience: issuer,
      scope: EXCHANGE_SCOPE,
    }),
  });
  if (response.status === 429 || response.status >= 500) {
    await discardBody(response);
    throw new AuthsuUnavailable(response.status);
  }
  if (!response.ok) {
    await discardBody(response);
    throw new AuthsuProtocolError();
  }
  /** @type {Record<string, unknown> | null} */
  let value;
  try {
    const parsed = JSON.parse(await readLimited(response));
    value =
      parsed && typeof parsed === "object" ? /** @type {Record<string, unknown>} */ (parsed) : null;
  } catch (error) {
    if (error instanceof AuthsuUnavailable) throw error;
    throw new AuthsuProtocolError();
  }
  const scope = typeof value?.scope === "string" ? value.scope : "";
  const scopes = scope ? scope.split(" ") : [];
  if (
    !value ||
    typeof value.access_token !== "string" ||
    !value.access_token ||
    value.issued_token_type !== TOKEN_TYPE_ACCESS ||
    String(value.token_type).toLowerCase() !== "bearer" ||
    typeof value.expires_in !== "number" ||
    !Number.isSafeInteger(value.expires_in) ||
    value.expires_in <= 0 ||
    // The issued scope is a subset of what was asked for, never more.
    scopes.length === 0 ||
    new Set(scopes).size !== scopes.length ||
    scopes.some((name) => !EXCHANGE_SCOPES.has(name)) ||
    value.refresh_token !== undefined ||
    value.id_token !== undefined
  )
    throw new AuthsuProtocolError();
  return { access_token: value.access_token, expires_in: value.expires_in, scope };
}
