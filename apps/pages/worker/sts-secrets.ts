// The four runtime secrets this Worker reads, by their STS bundle names.
//
// On the Cloudflare deployment these come from the `STS` service binding
// (`service: "sts"`, entrypoint `SecretsBroker`, `props.caller` naming this
// Worker). The binding's bundle grants exactly these names; the deployment
// holds no copy of them. `PAGES_SECRETS_SOURCE=sts` makes that binding
// required: a missing binding or a failed bundle fails the request instead of
// reading a Worker secret or var as a fallback.
//
// Without the selector, the deployment uses its configured vars even if the
// binding is present. A failed STS read never falls back to those vars.

import { assertSessionKeyring } from "@nteract/session";

/** The exact names the Pages workload is granted. */
const PAGES_SECRET_NAMES = [
  "NOTEBOOK_CLOUD_APP_SESSION_KEYS",
  "PAGES_KILO_EXCHANGE_SECRET",
  "PAGES_SLACK_BOT_TOKEN",
  "PAGES_SLACK_SIGNING_SECRET",
] as const;

type PagesSecretName = (typeof PAGES_SECRET_NAMES)[number];

/** The STS entrypoint as a consumer's service binding exposes it. */
export type BundleBinding = {
  getBundle(request: { ifNoneMatch?: string }): Promise<unknown>;
};

const SESSION_KEYS_NAME = "NOTEBOOK_CLOUD_APP_SESSION_KEYS";
const SOURCE_VAR = "PAGES_SECRETS_SOURCE";
const CACHE_TTL_MS = 5 * 60 * 1000;
const ATTEMPT_TIMEOUT_MS = 5_000;

/** A bundle this Worker cannot read. It never carries a secret value. */
export class PagesSecretsError extends Error {
  constructor(reason: string) {
    super(`Pages secrets are unavailable: ${reason}`);
    this.name = "PagesSecretsError";
  }
}

type Cached = { values: Map<PagesSecretName, string>; expiresAt: number };
type Source = { kind: "local" } | { kind: "sts"; binding: BundleBinding };

/** A resolved bundle per STS binding, shared by every request and Durable
 * Object in the isolate. Only values and their expiry live here: an in-flight
 * RPC belongs to the request that started it and is never cached. */
const loaded = new WeakMap<BundleBinding, Cached>();

function isBundleBinding(value: unknown): value is BundleBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof Reflect.get(value, "getBundle") === "function"
  );
}

function stsBinding(env: object): BundleBinding | null {
  if (!Object.hasOwn(env, "STS")) return null;
  const binding: unknown = Reflect.get(env, "STS");
  return isBundleBinding(binding) ? binding : null;
}

/** Fails closed: `sts` without the binding or an unknown selector refuses
 * every read instead of guessing a source. */
function secretsSource(env: object): Source {
  const selector: unknown = Object.hasOwn(env, SOURCE_VAR)
    ? Reflect.get(env, SOURCE_VAR)
    : undefined;
  if (selector === undefined) return { kind: "local" };
  if (selector === "sts") {
    const binding = stsBinding(env);
    if (binding === null)
      throw new PagesSecretsError(`${SOURCE_VAR} is "sts" but the STS binding is missing`);
    return { kind: "sts", binding };
  }
  throw new PagesSecretsError(`${SOURCE_VAR} is not a supported value`);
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

/** Validates the bundle's shape; optional integration names may be absent. */
type Parsed = { values: Map<PagesSecretName, string>; stale: boolean };

function valuesOf(result: unknown): Parsed {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new PagesSecretsError("bundle failed");
  }
  const status: unknown = Reflect.get(result, "status");
  if (status !== "ok") {
    // Only the contract's two failure statuses are named; anything else stays
    // a bounded generic failure so a peer value never reaches a log.
    if (status === "denied" || status === "unavailable") {
      throw new PagesSecretsError(`bundle returned ${status}`);
    }
    throw new PagesSecretsError("bundle failed");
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
  // A bundle the manager had to serve from its last-known copy is not safe
  // for a keyring: a rotation may already have moved it past that copy.
  return { values, stale: Reflect.get(result, "stale") !== false };
}

/** Parses and disposes the RPC result in one promise, so a result that
 * settles after the deadline is still released. */
function parseAttempt(binding: BundleBinding): Promise<Parsed> {
  return Promise.resolve()
    .then(() => binding.getBundle({}))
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
    );
}

function readBundle(binding: BundleBinding): Promise<Cached> {
  const cached = loaded.get(binding);
  if (cached !== undefined && Date.now() < cached.expiresAt) return Promise.resolve(cached);
  return withTimeout(parseAttempt(binding)).then(({ values, stale }) => {
    if (stale) throw new PagesSecretsError("bundle is stale");
    const keyring = values.get(SESSION_KEYS_NAME);
    if (!keyring) throw new PagesSecretsError("bundle session keyring is missing");
    try {
      assertSessionKeyring({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: keyring });
    } catch {
      throw new PagesSecretsError("bundle session keyring is invalid");
    }
    const snapshot = { values, expiresAt: Date.now() + CACHE_TTL_MS };
    loaded.set(binding, snapshot);
    return snapshot;
  });
}

function applyBundle<T extends object>(env: T, { values }: Cached): T {
  const secured: T = Object.assign({}, env);
  Reflect.deleteProperty(secured, "NOTEBOOK_CLOUD_APP_SESSION_SECRET");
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

/** Replaces the named secrets with the broker's values, removing missing
 * optional values and the legacy single signing secret. Local mode keeps `env`. */
export async function withPagesSecrets<T extends object>(env: T): Promise<T> {
  const source = secretsSource(env);
  if (source.kind === "local") return env;
  return applyBundle(env, await readBundle(source.binding));
}

/** Start the request-owned read at admission; its queue slot consumes the result. */
export function prepareQueuedPagesSecrets<T extends object>(
  env: T,
): (() => Promise<T>) | undefined {
  if (!Object.hasOwn(env, SOURCE_VAR)) return undefined;
  const pending = (async () => {
    const source = secretsSource(env);
    if (source.kind === "local") return null;
    return { binding: source.binding, bundle: await readBundle(source.binding) };
  })();
  // Refusal can arrive before the queued handler starts.
  void pending.catch(() => {});
  return async () => {
    const prepared = await pending;
    if (prepared === null) return env;
    const { binding, bundle } = prepared;
    return applyBundle(env, Date.now() < bundle.expiresAt ? bundle : await readBundle(binding));
  };
}
