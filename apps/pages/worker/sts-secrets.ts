// The four runtime secrets this Worker reads, by their STS bundle names.
//
// On the Cloudflare deployment these come from the `STS` service binding
// (`service: "sts"`, entrypoint `SecretsBroker`, `props.caller` naming this
// Worker). The binding's bundle grants exactly these names; the deployment
// holds no copy of them. Once `STS` is bound, every read comes from the
// bundle and a failed bundle fails the request: no value is read from a
// Worker secret or var as a fallback.
//
// A deployment without the binding (celld, local tests) keeps its configured
// vars, the same way `@nteract/session` treats an absent keyring: the source
// selection is the deployment's shape, never a per-read fallback.

/** The exact names the Pages workload is granted. */
export const PAGES_SECRET_NAMES = [
  "NOTEBOOK_CLOUD_APP_SESSION_KEYS",
  "PAGES_KILO_EXCHANGE_SECRET",
  "PAGES_SLACK_BOT_TOKEN",
  "PAGES_SLACK_SIGNING_SECRET",
] as const;

export type PagesSecretName = (typeof PAGES_SECRET_NAMES)[number];

/** The STS entrypoint as a consumer's service binding exposes it. */
export type BundleBinding = {
  getBundle(request: { ifNoneMatch?: string }): Promise<unknown>;
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const ATTEMPT_TIMEOUT_MS = 5_000;

/** A bundle this Worker cannot read. It never carries a secret value. */
export class PagesSecretsError extends Error {
  constructor(reason: string) {
    super(`Pages secrets are unavailable: ${reason}`);
    this.name = "PagesSecretsError";
  }
}

type Loaded = {
  pending: Promise<Map<PagesSecretName, string>> | null;
  values: Map<PagesSecretName, string> | null;
  expiresAt: number;
};

/** One loaded bundle per STS binding, shared by every request and Durable
 * Object in the isolate. A failed load is dropped so the next read retries. */
const loaded = new WeakMap<BundleBinding, Loaded>();

/** True when this deployment reads its secrets over STS. */
export function stsBound(env: object): env is { STS: BundleBinding } {
  if (!Object.hasOwn(env, "STS")) return false;
  const sts: unknown = Reflect.get(env, "STS");
  return (
    typeof sts === "object" &&
    sts !== null &&
    !Array.isArray(sts) &&
    typeof Reflect.get(sts, "getBundle") === "function"
  );
}

/** Fails closed: an unknown name is a programming error, not a miss. */
function assertName(name: string): asserts name is PagesSecretName {
  if (!(PAGES_SECRET_NAMES as readonly string[]).includes(name))
    throw new TypeError(`unknown Pages secret name: ${name}`);
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new PagesSecretsError("bundle timed out")),
    ATTEMPT_TIMEOUT_MS,
  );
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function release(result: unknown): void {
  try {
    if (typeof result !== "object" || result === null) return;
    const dispose = Reflect.get(result, Symbol.dispose);
    if (typeof dispose === "function") dispose.call(result);
  } catch {
    // Releasing an RPC result never changes what was read.
  }
}

/** Validates the bundle's shape and returns the granted names it carries. A
 * name the policy grants but the manager does not hold is simply absent. */
function valuesOf(result: unknown): Map<PagesSecretName, string> {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new PagesSecretsError(`bundle returned ${typeof result}`);
  }
  if (Reflect.get(result, "status") !== "ok") {
    throw new PagesSecretsError(`bundle returned ${String(Reflect.get(result, "status"))}`);
  }
  const secrets: unknown = Reflect.get(result, "secrets");
  if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets))
    throw new PagesSecretsError("bundle secrets are not an object");
  const values = new Map<PagesSecretName, string>();
  for (const name of PAGES_SECRET_NAMES) {
    if (!Object.hasOwn(secrets, name)) continue;
    const secret: unknown = Reflect.get(secrets, name);
    if (typeof secret !== "object" || secret === null || Array.isArray(secret))
      throw new PagesSecretsError(`bundle entry ${name} is not a secret`);
    const value: unknown = Reflect.get(secret, "value");
    if (typeof value !== "string")
      throw new PagesSecretsError(`bundle entry ${name} is not a secret`);
    values.set(name, value);
  }
  return values;
}

function readBundle(binding: BundleBinding): Promise<Map<PagesSecretName, string>> {
  let entry = loaded.get(binding);
  if (entry === undefined) {
    entry = { pending: null, values: null, expiresAt: 0 };
    loaded.set(binding, entry);
  }
  if (entry.pending !== null) return entry.pending;
  if (entry.values !== null && Date.now() < entry.expiresAt) return Promise.resolve(entry.values);
  entry.pending = withTimeout(Promise.resolve().then(() => binding.getBundle({})))
    .then(
      (result) => {
        try {
          return valuesOf(result);
        } finally {
          release(result);
        }
      },
      (error: unknown) => {
        // A transport failure names no secret; keep the reason generic.
        throw error instanceof PagesSecretsError
          ? error
          : new PagesSecretsError("bundle request failed");
      },
    )
    .then((values) => {
      entry.values = values;
      entry.expiresAt = Date.now() + CACHE_TTL_MS;
      return values;
    })
    .finally(() => {
      entry.pending = null;
    });
  // A rejected attempt must not poison the isolate: the next request retries.
  entry.pending.catch(() => {
    entry.values = null;
    entry.expiresAt = 0;
  });
  return entry.pending;
}

/** Reads one named secret from the STS bundle, or undefined when the
 * deployment has no binding or the policy grants no value for the name. */
export async function readPagesSecret(
  env: object,
  name: string,
): Promise<string | undefined> {
  assertName(name);
  if (!stsBound(env)) return undefined;
  return (await readBundle(env.STS)).get(name);
}

/** `env` with the four names replaced by the STS bundle. A name the bundle
 * does not carry is removed even when `env` held a value, so no consumer can
 * fall back to the deployment's copy. No binding returns `env` unchanged. */
export async function withPagesSecrets<T extends object>(env: T): Promise<T> {
  if (!stsBound(env)) return env;
  const values = await readBundle(env.STS);
  const secured: T = Object.assign({}, env);
  for (const name of PAGES_SECRET_NAMES) {
    if (values.has(name))
      Object.defineProperty(secured, name, {
        value: values.get(name),
        configurable: true,
        enumerable: true,
        writable: true,
      });
    else Reflect.deleteProperty(secured, name);
  }
  return secured;
}
