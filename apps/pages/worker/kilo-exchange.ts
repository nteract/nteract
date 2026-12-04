/** What Pages asks of Kilo's web app to sign a person in: one page to send the
 * browser to, and one server-to-server call that trades the code Kilo sends
 * back, or a token Kilo minted for an agent, for the person it names.
 *
 * This file is the whole of that contract. Kilo keeps a fixed list of Pages
 * deployments, each under a name it calls an audience, and holds the address
 * of each one. Pages sends its audience and Kilo redirects only to
 * `KILO_CALLBACK_PATH` at the address it holds, so it never receives or trusts
 * an address or a path. Its code is signed, short lived and bound to the
 * audience and `state` it was minted for; it is not single use, so the
 * exchange sends both back. The answer is identity and the organizations the
 * account belongs to: Pages is never given a Kilo API token.
 *
 * That identity is the account's id, its name, and `verified_email`: the
 * account's primary address, which Kilo sends only when it holds proof the
 * account controls it. Pages reads it as the address an invitation can be
 * claimed with. It is optional, so an address Pages can't use as an
 * invitation address (inviteEmail in invite-email.ts) is treated as absent
 * and the sign-in goes ahead without one: an unusable value in the field
 * never locks a person out. The one exception is size: an answer over
 * `MAX_BODY_BYTES` (32 KiB) is refused before any field is read, whatever
 * makes it large. `organizations` is read the same way: entries Pages can't
 * use are dropped and never fail a sign-in (`kiloOrganizations`).
 * `member_search_proof` is optional too: Kilo's signed statement that this
 * person signed in to this deployment, which Pages keeps server-side and sends
 * back to search the person's organizations (kilo-directory.ts). Without
 * a usable one the sign-in goes ahead and search is off.
 * `directory.capabilities` lists what Kilo offers this deployment as an
 * organization directory (`member_search` today), read as strings and
 * otherwise kept as sent; an answer without it offers nothing. The rest of
 * the answer is not read.
 *
 * The module holds no state and logs nothing. Error messages are fixed text,
 * so a code, a secret, an address or a response body can't reach a log
 * through them. */
import { inviteEmail } from "./invite-email.ts";
import { BodyTooLargeError, readBoundedBytes } from "./http-safety.ts";
import { validProfilePictureUrl } from "./profile-pictures.ts";

export type KiloFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type KiloOrganization = { id: string; name: string };
export type KiloExchangeAccount = {
  id: string;
  name: string | null;
  imageUrl?: string | null;
  verifiedEmail?: string;
  organizations: KiloOrganization[];
  memberSearchProof?: string;
  directoryCapabilities: string[];
  refused?: undefined;
};
export type KiloCodeRefusal = { refused: "client" | "account" | "code" };
export type KiloTokenRefusal = { refused: "client" | "account" | "token" };
export type KiloCodeExchangeResult = KiloExchangeAccount | KiloCodeRefusal;
export type KiloTokenExchangeResult = KiloExchangeAccount | KiloTokenRefusal;

/** Where Pages sends a browser to sign in. Kilo checks its own session there. */
export const KILO_ENTER_PATH = "/pages-auth";
/** Where Kilo sends the browser back, on the Pages site the audience names. */
export const KILO_CALLBACK_PATH = "/api/auth/kilo/callback";
/** Where Pages trades a code for the person it names. */
export const KILO_EXCHANGE_PATH = "/api/pages-auth/exchange";

export const MAX_BODY_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MINT_TIMEOUT_MS = 5_000;
const MAX_ID_LENGTH = 255;
const MAX_NAME_LENGTH = 200;
/** The longest member search proof Pages keeps (fits ML-DSA-65/87 proofs). */
export const MAX_PROOF_LENGTH = 16 * 1024;
/** The most organizations Pages keeps from one answer, in Kilo's order. */
export const MAX_ORGANIZATIONS = 50;

/** Kilo didn't answer, or answered 429 or 5xx. Signing in again may work. */
export class KiloUnavailable extends Error {
  declare name;

  constructor() {
    super("Kilo is temporarily unavailable");
    this.name = "KiloUnavailable";
  }
}

/** Kilo answered with something this module doesn't accept: an unexpected
 * status, a redirect, a body over the limit, or a missing or malformed field. */
export class KiloProtocolError extends Error {
  declare name;

  constructor() {
    super("Kilo returned an invalid response");
    this.name = "KiloProtocolError";
  }
}

/**
 * The URL that starts a sign-in at Kilo. `audience` is Kilo's name for this
 * Pages deployment, which it checks against its list; `state` comes back
 * unchanged on the callback.
 */
export function kiloEnterUrl(
  appUrl: string | URL,
  { audience, state, challenge }: { audience: string; state: string; challenge?: string },
): string {
  const url = new URL(KILO_ENTER_PATH, appUrl);
  url.search = new URLSearchParams({
    audience,
    state,
    ...(challenge ? { challenge } : {}),
  }).toString();
  return url.href;
}

/**
 * The body of `response`, refused with `KiloProtocolError` past
 * `MAX_BODY_BYTES` and read as `KiloUnavailable` when the stream breaks off.
 * Shared with kilo-directory.ts, which reads Kilo's answers the same
 * way.
 */
export async function readLimited(response: Response): Promise<Uint8Array> {
  try {
    return await readBoundedBytes(response.body, MAX_BODY_BYTES);
  } catch (error) {
    // A body over the limit is Kilo's answer and is refused as one. A body
    // that stalls or breaks off is the network's.
    if (error instanceof BodyTooLargeError) throw new KiloProtocolError();
    throw new KiloUnavailable();
  }
}

const discard = async (response: Response) => {
  try {
    await response.body?.cancel();
  } catch {}
};

/**
 * Trades a sign-in code for the person it names.
 *
 * `secret` proves the call comes from this Pages deployment. `audience` and
 * `state` must be the ones the sign-in started with: Kilo's code is good only
 * for them, which is what makes a code copied out of a browser useless.
 *
 * Returns `{ id, name, verifiedEmail, organizations, memberSearchProof,
 * directoryCapabilities }`, with `name` null when the account has none,
 * `verifiedEmail`, normalized as an invitation stores it, left out when Kilo
 * sent no usable address, `organizations` as `kiloOrganizations` reads them,
 * `memberSearchProof` left out when Kilo sent none, and
 * `directoryCapabilities` as `kiloCapabilities` reads them; or `{ refused }`
 * when Kilo turned the
 * call down: `"client"` for a 401, which
 * means it didn't accept this deployment's secret or audience; `"account"` for
 * a 403, which means the account is gone or blocked; and `"code"` for any
 * other 4xx, which means the code is forged, stale, or for another sign-in.
 * A refusal is its status, whatever its body holds. Throws `KiloUnavailable`
 * or `KiloProtocolError` otherwise.
 */
export function exchangeKiloCode(
  fetcher: KiloFetcher,
  {
    appUrl,
    secret,
    code,
    audience,
    state,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  }: {
    appUrl: string | URL;
    secret: string;
    code: string;
    audience: string;
    state: string;
    timeoutMs?: number;
  },
): Promise<KiloCodeExchangeResult> {
  return exchange(
    fetcher,
    { appUrl, secret, body: { code, audience, state }, timeoutMs },
    "code",
  ) as Promise<KiloCodeExchangeResult>;
}

function releaseRpc(result: unknown): void {
  try {
    if (typeof result !== "object" || result === null) return;
    const dispose = Reflect.get(result, Symbol.dispose);
    if (typeof dispose === "function") dispose.call(result);
  } catch {
    // Releasing an RPC result never changes what was read.
  }
}

function withMintTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new KiloUnavailable()), timeoutMs);
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function exchangeScopedKiloCode(
  fetcher: KiloFetcher,
  binding: unknown,
  {
    appUrl,
    code,
    audience,
    state,
    origin,
    verifier,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    mintTimeoutMs = DEFAULT_MINT_TIMEOUT_MS,
  }: {
    appUrl: string | URL;
    code: string;
    audience: string;
    state: string;
    origin: string;
    verifier: string;
    timeoutMs?: number;
    mintTimeoutMs?: number;
  },
): Promise<KiloCodeExchangeResult> {
  const scope = "web:pages-auth.exchange";
  if (
    !binding ||
    typeof binding !== "object" ||
    !("mintTokens" in binding) ||
    typeof binding.mintTokens !== "function"
  )
    throw new KiloUnavailable();
  const mint = binding.mintTokens as (request: {
    tokens: Array<{ audience: string; scope: string }>;
  }) => Promise<unknown>;
  // Parse and dispose the RPC result in one promise, so a result that settles
  // after the deadline is still released and never starts the HTTP exchange.
  const attempt = Promise.resolve()
    .then(() => mint.call(binding, { tokens: [{ audience: "web", scope }] }))
    .then(
      (result) => {
        try {
          if (
            !result ||
            typeof result !== "object" ||
            !("status" in result) ||
            result.status !== "ok" ||
            !("tokens" in result) ||
            !Array.isArray(result.tokens) ||
            result.tokens.length !== 1
          )
            throw new KiloUnavailable();
          const entry: unknown = result.tokens[0];
          if (
            !entry ||
            typeof entry !== "object" ||
            !("status" in entry) ||
            entry.status !== "issued" ||
            !("scope" in entry) ||
            entry.scope !== scope ||
            !("audience" in entry) ||
            entry.audience !== "web" ||
            !("token" in entry) ||
            typeof entry.token !== "string" ||
            !/^[A-Za-z0-9._-]+$/.test(entry.token)
          )
            throw new KiloUnavailable();
          return entry.token;
        } finally {
          releaseRpc(result);
        }
      },
      () => {
        throw new KiloUnavailable();
      },
    );
  const token = await withMintTimeout(attempt, mintTimeoutMs);
  return exchange(
    fetcher,
    { appUrl, secret: token, body: { code, audience, state, origin, verifier }, timeoutMs },
    "code",
  ) as Promise<KiloCodeExchangeResult>;
}
/**
 * Trades a token Kilo minted for an agent for the person it names, at the
 * same endpoint as `exchangeKiloCode`. Kilo signs the token with a key Pages
 * doesn't hold and binds it to `audience`, so this call is the only check of
 * it.
 *
 * Returns what the code exchange does, or `{ refused }` only for
 * an answer that says what is wrong: `"token"` for a 400 whose `error` is
 * `invalid_token` (forged, expired, or for another deployment), `"account"`
 * for a 403 whose `error` is `account_unavailable`, and `"client"` for any
 * 401. A refusal of the token is kept by the caller, so any other 4xx, such
 * as `invalid_request` or a 404 while Kilo deploys, throws
 * `KiloProtocolError` and is never read as one. Kilo's body is read, within
 * the size limit, only to pick among these.
 */
export function exchangeKiloToken(
  fetcher: KiloFetcher,
  {
    appUrl,
    secret,
    token,
    audience,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  }: {
    appUrl: string | URL;
    secret: string;
    token: string;
    audience: string;
    timeoutMs?: number;
  },
): Promise<KiloTokenExchangeResult> {
  return exchange(
    fetcher,
    { appUrl, secret, body: { token, audience }, timeoutMs },
    "token",
  ) as Promise<KiloTokenExchangeResult>;
}

/**
 * The token exchange's 4xx: a refusal Kilo named, or `KiloProtocolError`.
 */
async function tokenRefusal(response: Response): Promise<KiloTokenRefusal> {
  const { status } = response;
  if (status === 401) {
    await discard(response);
    return { refused: "client" };
  }
  if (status !== 400 && status !== 403) {
    await discard(response);
    throw new KiloProtocolError();
  }

  let error: unknown;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(await readLimited(response))) as
      | Record<string, unknown>
      | null
      | undefined;
    error = parsed?.error;
  } catch (failure) {
    if (failure instanceof KiloUnavailable) throw failure;
    throw new KiloProtocolError();
  }
  if (status === 400 && error === "invalid_token") return { refused: "token" };
  if (status === 403 && error === "account_unavailable") return { refused: "account" };
  throw new KiloProtocolError();
}

/**
 * The organizations Kilo lists for the account, as `[{ id, name }]` in
 * Kilo's order and at most `MAX_ORGANIZATIONS` of them. An id is a non-empty
 * string of at most 255 characters with no surrounding space; a name is
 * trimmed to at most 200 and is the id when empty. An entry without a usable
 * id, and a repeat of an id, is dropped, and anything but an array is no
 * organizations: dropping can only remove access, so nothing here fails a
 * sign-in. Kilo's `role` is not read.
 */
export function kiloOrganizations(value: unknown): KiloOrganization[] {
  if (!Array.isArray(value)) return [];

  const organizations: Map<string, KiloOrganization> = new Map();
  for (const entry of value) {
    if (organizations.size === MAX_ORGANIZATIONS) break;
    const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    const id = record?.id;
    if (
      typeof id !== "string" ||
      !id ||
      id.length > MAX_ID_LENGTH ||
      id !== id.trim() ||
      organizations.has(id)
    )
      continue;
    const name =
      typeof record?.name === "string" ? record.name.trim().slice(0, MAX_NAME_LENGTH) : "";
    organizations.set(id, { id, name: name || id });
  }
  return [...organizations.values()];
}

/** The most capability names Pages reads from one answer, and the longest. */
const MAX_CAPABILITIES = 32;
const MAX_CAPABILITY_LENGTH = 64;

/**
 * What Kilo advertises it offers as an organization directory, from the
 * answer's `directory`: each name a non-empty string of at most 64
 * characters, once, in Kilo's order. Kilo sends an empty list while member
 * search is off. Anything else, including no `directory` at all, offers
 * nothing; Pages ignores names it doesn't know later
 * (organization-directory.ts).
 */
export function kiloCapabilities(directory: unknown): string[] {
  const names =
    directory && typeof directory === "object"
      ? (directory as Record<string, unknown>).capabilities
      : undefined;
  if (!Array.isArray(names)) return [];

  const kept: Set<string> = new Set();
  for (const name of names) {
    if (kept.size === MAX_CAPABILITIES) break;
    if (typeof name === "string" && name && name.length <= MAX_CAPABILITY_LENGTH) kept.add(name);
  }
  return [...kept];
}

async function exchange(
  fetcher: KiloFetcher,
  {
    appUrl,
    secret,
    body,
    timeoutMs,
  }: {
    appUrl: string | URL;
    secret: string;
    body: Record<string, string>;
    timeoutMs: number;
  },
  credential: "code" | "token",
): Promise<KiloCodeExchangeResult | KiloTokenExchangeResult> {
  let response: Response;
  try {
    response = await fetcher(new URL(KILO_EXCHANGE_PATH, appUrl), {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      // Inspected, never followed: the secret stays at the configured origin.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new KiloUnavailable();
  }
  const { status } = response;
  if (status === 429 || status >= 500) {
    await discard(response);
    throw new KiloUnavailable();
  }
  if (status >= 400 && credential === "token") return tokenRefusal(response);
  if (status >= 400) {
    await discard(response);
    return { refused: status === 401 ? "client" : status === 403 ? "account" : credential };
  }
  if (status !== 200) {
    await discard(response);
    throw new KiloProtocolError();
  }

  let answer: Record<string, unknown> | null | undefined;
  try {
    answer = JSON.parse(new TextDecoder().decode(await readLimited(response))) as
      | Record<string, unknown>
      | null
      | undefined;
  } catch (error) {
    if (error instanceof KiloUnavailable) throw error;
    throw new KiloProtocolError();
  }
  const user =
    answer?.user && typeof answer.user === "object"
      ? (answer.user as Record<string, unknown>)
      : null;
  const id = user?.id;
  if (typeof id !== "string" || !id || id.length > MAX_ID_LENGTH || id !== id.trim())
    throw new KiloProtocolError();
  const name = typeof user?.name === "string" ? user.name.trim().slice(0, MAX_NAME_LENGTH) : "";
  // Optional: a value that isn't a usable invitation address reads as no
  // address, never as a malformed answer.
  const verifiedEmail = inviteEmail(user?.verified_email);
  const validImageUrl = validProfilePictureUrl(user?.image_url);
  const imageUrl = validImageUrl ?? (user?.image_url === null ? null : undefined);
  const proof = answer?.member_search_proof;
  const memberSearchProof =
    typeof proof === "string" && proof && proof.length <= MAX_PROOF_LENGTH && !/\s/.test(proof)
      ? proof
      : null;
  return {
    id,
    name: name || null,
    ...(imageUrl !== undefined && { imageUrl }),
    ...(verifiedEmail && { verifiedEmail }),
    organizations: kiloOrganizations(answer?.organizations),
    ...(memberSearchProof && { memberSearchProof }),
    directoryCapabilities: kiloCapabilities(answer?.directory),
  };
}
