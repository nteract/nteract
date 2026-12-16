/** Service tokens Pages mints at Kilo's STS binding for the calls it makes to
 * Kilo's web app.
 *
 * The binding issues one short-lived token per requested `{ audience, scope }`
 * pair. A result this module cannot read, a refusal, or a stall past the
 * deadline is `KiloUnavailable`; the token never reaches a log or an error
 * message. The minted token is an opaque credential with a fixed shape, so a
 * caller may put it in an `Authorization: Bearer` header and nowhere else. */

export const DEFAULT_MINT_TIMEOUT_MS = 5_000;

/** Kilo or its STS broker didn't answer, answered 429 or 5xx, refused the
 * mint, or returned an unreadable answer. */
export class KiloUnavailable extends Error {
  declare name;

  constructor() {
    super("Kilo is temporarily unavailable");
    this.name = "KiloUnavailable";
  }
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

type MintBinding = {
  mintTokens(
    request: { tokens: Array<{ audience: string; scope: string }> },
    proof?: string,
  ): Promise<unknown>;
};

const SAFE_REASON = /^[a-z0-9_]{1,64}$/;

function logMintFailure(
  { audience, scope }: { audience: string; scope: string },
  reason: string,
  extra?: { deniedReason?: string },
): void {
  try {
    console.warn(
      JSON.stringify({
        service: "nteract-pages-native",
        event: "pages.sts.v1",
        action: "token_mint.failed",
        audience,
        scope,
        reason,
        ...(extra?.deniedReason ? { denied_reason: extra.deniedReason } : {}),
        timestamp: new Date().toISOString(),
      }),
    );
  } catch {
    // Logging never blocks settling or disposing a mint attempt.
  }
}

function asMintBinding(binding: unknown): MintBinding | null {
  // Cloudflare Workers RPC service bindings expose methods through the Proxy
  // `get` trap and return `false` for the `in` operator, so probe the callable
  // property directly.
  if (typeof (binding as { mintTokens?: unknown } | null | undefined)?.mintTokens !== "function")
    return null;
  return binding as MintBinding;
}

/** True when `binding` exposes the broker's mint entrypoint, so a deployment
 * can prove its Kilo calls with service tokens. */
export function canMintServiceTokens(binding: unknown): boolean {
  return asMintBinding(binding) !== null;
}

function withMintTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new KiloUnavailable());
    onTimeout();
  }, timeoutMs);
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Mints one service token for `{ audience, scope }` (fixed deployment
 * constants, never request input), or throws `KiloUnavailable`. The RPC result
 * is parsed and disposed in one promise, so a result that settles after the
 * deadline is still released. */
export async function mintServiceToken(
  binding: unknown,
  { audience, scope }: { audience: string; scope: string },
  timeoutMs = DEFAULT_MINT_TIMEOUT_MS,
): Promise<string> {
  const target = { audience, scope };
  let logged = false;
  const logOnce = (reason: string, extra?: { deniedReason?: string }) => {
    if (logged) return;
    logged = true;
    logMintFailure(target, reason, extra);
  };
  const mintBinding = asMintBinding(binding);
  if (!mintBinding) {
    logOnce("binding_missing");
    throw new KiloUnavailable();
  }
  const attempt = Promise.resolve()
    .then(() => mintBinding.mintTokens({ tokens: [{ audience, scope }] }))
    .then(
      (result) => {
        try {
          if (!result || typeof result !== "object") {
            logOnce("invalid_response");
            throw new KiloUnavailable();
          }
          const status: unknown = Reflect.get(result, "status");
          if (status !== "ok") {
            const coded =
              status === "unavailable" ||
              status === "identity_rejected" ||
              status === "invalid_request"
                ? `sts_${status}`
                : "invalid_response";
            logOnce(coded);
            throw new KiloUnavailable();
          }
          const tokens: unknown = Reflect.get(result, "tokens");
          if (!Array.isArray(tokens) || tokens.length !== 1) {
            logOnce("invalid_response");
            throw new KiloUnavailable();
          }
          const entry: unknown = tokens[0];
          if (!entry || typeof entry !== "object") {
            logOnce("invalid_response");
            throw new KiloUnavailable();
          }
          const entryStatus: unknown = Reflect.get(entry, "status");
          if (entryStatus === "denied") {
            const rawReason: unknown = Reflect.get(entry, "reason");
            const deniedReason =
              typeof rawReason === "string" && SAFE_REASON.test(rawReason) ? rawReason : undefined;
            logOnce("token_denied", { deniedReason });
            throw new KiloUnavailable();
          }
          const entryScope: unknown = Reflect.get(entry, "scope");
          const entryAudience: unknown = Reflect.get(entry, "audience");
          const token: unknown = Reflect.get(entry, "token");
          if (
            entryStatus !== "issued" ||
            entryScope !== scope ||
            entryAudience !== audience ||
            typeof token !== "string" ||
            !/^[A-Za-z0-9._-]+$/.test(token)
          ) {
            logOnce("invalid_response");
            throw new KiloUnavailable();
          }
          return token;
        } catch (error) {
          if (error instanceof KiloUnavailable) throw error;
          logOnce("invalid_response");
          throw new KiloUnavailable();
        } finally {
          releaseRpc(result);
        }
      },
      () => {
        logOnce("rpc_rejected");
        throw new KiloUnavailable();
      },
    );
  return withMintTimeout(attempt, timeoutMs, () => logOnce("timeout"));
}
