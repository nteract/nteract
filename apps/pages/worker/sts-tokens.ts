/** Service tokens Pages mints at Kilo's STS binding for the calls it makes to
 * Kilo's web app.
 *
 * The binding issues one short-lived token per requested `{ audience, scope }`
 * pair. A result this module cannot read, a refusal, or a stall past the
 * deadline is `KiloUnavailable`; the token never reaches a log or an error
 * message. The minted token is an opaque credential with a fixed shape, so a
 * caller may put it in an `Authorization: Bearer` header and nowhere else. */

export const DEFAULT_MINT_TIMEOUT_MS = 5_000;

/** Kilo or its STS broker didn't answer, or answered 429 or 5xx. Trying again
 * may work. */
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

function withMintTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new KiloUnavailable()), timeoutMs);
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Mints one service token for `{ audience, scope }`, or throws
 * `KiloUnavailable`. The RPC result is parsed and disposed in one promise, so
 * a result that settles after the deadline is still released. */
export async function mintServiceToken(
  binding: unknown,
  { audience, scope }: { audience: string; scope: string },
  timeoutMs = DEFAULT_MINT_TIMEOUT_MS,
): Promise<string> {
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
  const attempt = Promise.resolve()
    .then(() => mint.call(binding, { tokens: [{ audience, scope }] }))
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
            entry.audience !== audience ||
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
  return withMintTimeout(attempt, timeoutMs);
}
