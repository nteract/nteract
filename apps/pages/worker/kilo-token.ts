/** A token Kilo mints for one of its agents, presented to Pages as
 * `Authorization: Bearer <token>`.
 *
 * Kilo signs the token with a key Pages never holds, binds it to this
 * deployment's audience and gives it a few minutes of life. Pages can't check
 * it, so it asks Kilo: the same server-to-server exchange the browser
 * sign-in uses (kilo-exchange.ts), with the token in place of a code and the
 * deployment's credential in the bearer: its shared secret, or an STS service
 * token when it holds no secret or `PAGES_KILO_SCOPED_EXCHANGE` is on. Kilo's
 * answer is the person, and the identity built from it is the one the browser
 * sign-in builds (kilo-config.ts).
 *
 * Unverified claims select the check, never the identity: a JWT for this
 * deployment with `tokenPurpose: delegated-workload`, or a UTS `at+jwt` for
 * this deployment's audience (`PAGES_KILO_AUDIENCE`) with `<audience>:tools.use`.
 * Every other bearer, and every bearer on a deployment without Kilo sign-in, is
 * left to the paths in auth.ts.
 *
 * A token Kilo accepted is leased in this isolate (kilo-token-lease.ts) until
 * its own `exp` less a clock allowance, for no longer than its own lifetime
 * from the exchange and never longer than `MAX_LEASE_MS`; `iat` and `exp`
 * are read only after Kilo accepted it. A token Kilo accepted that gets no
 * lease still authorizes its own request. An account Kilo blocks keeps
 * working here until its lease ends. Only Kilo's explicit refusal of a token
 * is kept for repeats of it (`REMEMBER_REFUSAL_MS`); any other answer is a
 * retryable 503 and is never kept. A
 * bounded number of exchanges run at once and a bounded number of tokens is
 * kept, so tokens nobody has seen can't crowd out tokens in use: past either
 * bound a new token gets 503 `sign_in_unavailable` without an exchange.
 *
 * The token is sent to Kilo's exchange and nowhere else. It is never logged,
 * stored or put in an error; the lease is keyed by its SHA-256. Errors carry
 * fixed text only. The leased account carries the address Kilo verified, when
 * it sent one, and the identity presents it as `verifiedEmail`, as an API key
 * does: it claims invitations to that address for as long as the lease. It is
 * never logged. */
import { withAdmissionReason } from "./admission-reasons.ts";
import { logAuthEvent } from "./auth-events.ts";
import { kiloIdentity, kiloSignIn } from "./kilo-config.ts";
import {
  exchangeKiloToken,
  exchangeScopedKiloToken,
  KiloProtocolError,
  KiloUnavailable,
} from "./kilo-exchange.ts";
import { kiloTokenLease, leaseEnd } from "./kilo-token-lease.ts";
import { brokerMintBinding } from "./sts-broker-auth.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type KiloSignInConfig = import("./kilo-config.ts").KiloSignInConfig;
export type KiloOrganization = import("./kilo-exchange.ts").KiloOrganization;
export type KiloTokenSelection = {
  config: KiloSignInConfig;
  claims: Record<string, unknown>;
  uts: boolean;
  /** The STS binding a scoped exchange mints its service token from; absent
   * when the exchange sends the deployment's shared secret. */
  sts?: unknown;
};
export type KiloTokenAccount = Readonly<{
  id: string;
  name: string | null;
  verifiedEmail?: string;
  pageLimit?: number;
  organizations: KiloOrganization[];
  memberSearchProof?: string;
  directoryCapabilities: string[];
  verifiedAt: number;
  until: number;
}>;

/** The `tokenPurpose` Kilo gives a token minted for an agent. */
export const KILO_TOKEN_PURPOSE = "delegated-workload";
/** The longest token Kilo mints (fits ML-DSA-65/87 JWTs). A longer bearer is not a Kilo token. */
export const MAX_KILO_TOKEN_LENGTH = 16 * 1024;
/** Asymmetric signing algorithms accepted by the UTS `at+jwt` classifier. */
export const UTS_SIGNING_ALGORITHMS: ReadonlySet<string> = new Set([
  "EdDSA",
  "ML-DSA-65",
  "ML-DSA-87",
]);
const JWT = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const UTS_TOOLS_SCOPE_SUFFIX = ":tools.use";

/**
 * How long Kilo's refusal of a token answers repeats of it without an
 * exchange: an invalid token can't become valid, and an account Kilo blocks
 * is asked about again soon. Nothing else Kilo answers is kept.
 */
export const REMEMBER_REFUSAL_MS: Readonly<Record<string, number>> = Object.freeze({
  invalid_kilo_token: 5 * 60 * 1000,
  account_unavailable: 30 * 1000,
});

/** How long the identity of a request whose token Kilo accepted but Pages
 * doesn't lease stays valid, from Kilo's answer. The token isn't kept: the
 * next request exchanges it again. */
export const UNLEASED_VALIDITY_MS = 30 * 1000;

// One request waits at most this long, past the exchange's own 10 s timeout,
// so a waiter can still use an answer that comes in just in time.

const lease: import("./kilo-token-lease.ts").KiloTokenLease<KiloTokenAccount> = kiloTokenLease({
  holdMs: 15_000,
  busy: (reason) => unavailable(reason),
  rememberFor: (failure) => {
    const code =
      failure && typeof failure === "object" && "code" in failure ? failure.code : undefined;
    return typeof code === "string" ? (REMEMBER_REFUSAL_MS[code] ?? 0) : 0;
  },
}) as import("./kilo-token-lease.ts").KiloTokenLease<KiloTokenAccount>;

function unverifiedJsonObject(segment: string): Record<string, unknown> | null {
  try {
    const text = atob(segment.replaceAll("-", "+").replaceAll("_", "/"));
    const claims = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(text, (char) => char.charCodeAt(0)),
      ),
    );
    return claims && typeof claims === "object" && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The claims of a JWT, read without checking its signature, or null for a
 * bearer that isn't a JWT with a JSON object payload. Never throws.
 */
export function unverifiedClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string" || token.length > MAX_KILO_TOKEN_LENGTH) return null;
  const match = JWT.exec(token);
  return match ? unverifiedJsonObject(match[1]) : null;
}

/**
 * The exchange recipient and lease inputs for a Kilo agent token. The
 * authenticated exchange, not this classifier, verifies the token.
 */
export function kiloToken(
  env: PagesEnv | null | undefined,
  request: Request,
  token: string,
): KiloTokenSelection | null {
  if (!env?.PAGES_KILO_APP_URL) return null;
  const claims = unverifiedClaims(token);
  if (typeof claims?.aud !== "string") return null;
  const config = kiloSignIn(env, request);
  if (!config || claims.aud !== config.audience) return null;
  const header =
    claims.scope === `${config.audience}${UTS_TOOLS_SCOPE_SUFFIX}`
      ? unverifiedJsonObject(token.slice(0, token.indexOf(".")))
      : null;
  const uts =
    typeof header?.alg === "string" &&
    UTS_SIGNING_ALGORITHMS.has(header.alg) &&
    header.typ === "at+jwt";
  if (!uts && claims.tokenPurpose !== KILO_TOKEN_PURPOSE) return null;
  return {
    config,
    claims,
    uts,
    ...(config.exchange === "scoped" ? { sts: brokerMintBinding(env) } : {}),
  };
}

const unavailable = (reason: string) => {
  void logAuthEvent({ action: "kilo_token.refused", credential: "kilo-token", reason });
  return withAdmissionReason(
    Object.assign(new Error("Kilo sign-in is unavailable. Retry the request."), {
      status: 503,
      code: "sign_in_unavailable",
      retryable: true,
    }),
    "credential_unverified",
  );
};

const refused = (status: number, code: string, message: string, reason: string) => {
  void logAuthEvent({ action: "kilo_token.refused", credential: "kilo-token", reason });
  return withAdmissionReason(
    Object.assign(new Error(message), { status, code }),
    "credential_invalid",
  );
};

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The Kilo account `token` names, as `{ id, name, verifiedEmail,
 * organizations, memberSearchProof, directoryCapabilities, verifiedAt,
 * until }`, with `verifiedEmail` and `memberSearchProof` only when Kilo sent
 * usable ones, `verifiedAt` when the exchange was sent, and `until` when this
 * request's identity stops being valid: the end of the isolate's lease, or
 * `UNLEASED_VALIDITY_MS` after Kilo answered when there is no lease. Throws a
 * coded error when Kilo refuses it (401 `invalid_kilo_token`, 403
 * `account_unavailable`) or can't answer (503 `sign_in_unavailable`,
 * retryable).
 */
export async function kiloTokenAccount(
  { config, claims, uts, sts }: KiloTokenSelection,
  token: string,
): Promise<KiloTokenAccount> {
  const key = await digest(`${config.appUrl}\u0000${config.audience}\u0000${token}`);
  return lease.resolve(key, async () => {
    const sentAt = Date.now();
    let answer;
    try {
      answer =
        config.exchange === "scoped"
          ? await exchangeScopedKiloToken(fetch, sts, {
              appUrl: config.appUrl,
              token,
              audience: config.audience,
            })
          : await exchangeKiloToken(fetch, {
              appUrl: config.appUrl,
              secret: config.secret,
              token,
              audience: config.audience,
            });
    } catch (error) {
      if (error instanceof KiloUnavailable) throw unavailable("kilo_unavailable");
      if (error instanceof KiloProtocolError) throw unavailable("kilo_protocol_error");
      throw unavailable("exchange_failed");
    }
    if (answer.refused === "client") throw unavailable("exchange_refused_client");
    if (answer.refused === "account")
      throw refused(
        403,
        "account_unavailable",
        "This Kilo account can't use Pages",
        "exchange_refused_account",
      );
    if (answer.refused === "token")
      throw refused(
        401,
        "invalid_kilo_token",
        "Kilo did not accept this token. Mint a new Kilo token for this Pages deployment and send it as Authorization: Bearer",
        "exchange_refused_token",
      );
    if (answer.refused) throw unavailable("kilo_protocol_error");
    const settledAt = Date.now();
    // How long the isolate keeps the token, possibly not at all, and how long
    // the identity this request carries is valid: Kilo accepted the token,
    // so it authorizes its own request either way.
    const until = leaseEnd(claims, { sentAt, settledAt });
    // An unleased UTS identity must not outlive its verified access token.
    const requestUntil = until ?? settledAt + UNLEASED_VALIDITY_MS;
    const expiresAt = uts ? Math.min(requestUntil, Number(claims.exp) * 1000) : requestUntil;
    if (uts && !(expiresAt > settledAt))
      throw refused(401, "invalid_kilo_token", "The Kilo token expired", "token_expired");

    const value: KiloTokenAccount = Object.freeze({
      id: answer.id,
      name: answer.name,
      ...(answer.verifiedEmail && { verifiedEmail: answer.verifiedEmail }),
      ...(answer.pageLimit !== undefined && { pageLimit: answer.pageLimit }),
      // What the exchange said about the account's organizations, and when
      // it was sent: the evidence auth.ts records (organization-memberships.ts).
      organizations: answer.organizations,
      // Recorded beside them and never read from here again.
      ...(answer.memberSearchProof && { memberSearchProof: answer.memberSearchProof }),
      directoryCapabilities: answer.directoryCapabilities,
      verifiedAt: sentAt,
      until: expiresAt,
    });
    void logAuthEvent({
      action: "kilo_token.accepted",
      credential: "kilo-token",
      principal: kiloIdentity(config, answer).principal,
      organizations: answer.organizations.length,
    });
    return { value, until };
  });
}
