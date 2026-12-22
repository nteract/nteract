// The runtime secrets this Worker reads from the `STS` service binding, by
// their bundle names.
//
// A deployment that binds `STS` (`service: "sts"`, entrypoint
// `SecretsBroker`, `props.caller` naming this Worker) holds no copy of them:
// the binding is the authority, and a bundle that lacks a required name fails the
// request instead of reading a Worker secret or var as a fallback. A
// deployment without the binding (`celld`, lab1, local tests) keeps `env`
// unchanged, byte for byte.

import { assertSessionKeyring } from "@nteract/session";
import {
  BROKER_CALLER,
  brokerCaller,
  brokerCallerProof,
  brokerProofKey,
} from "./sts-broker-auth.ts";

/** The exact names the Pages STS grant covers. Only the session keyring is
 * required: a deployment retires the shared Kilo exchange secret from its
 * grant when it moves every Kilo call to STS tokens (kilo-config.ts), and
 * Pages then proves those calls with the `STS` binding it already has. */
const CORE_SECRET_NAMES = ["NOTEBOOK_CLOUD_APP_SESSION_KEYS"] as const;
/** The shared Kilo exchange secret, while the grant still supplies it. */
const EXCHANGE_SECRET_NAMES = ["PAGES_KILO_EXCHANGE_SECRET"] as const;
const SLACK_SECRET_NAMES = ["PAGES_SLACK_BOT_TOKEN", "PAGES_SLACK_SIGNING_SECRET"] as const;

const PAGES_SECRET_NAMES = [
  ...CORE_SECRET_NAMES,
  ...EXCHANGE_SECRET_NAMES,
  ...SLACK_SECRET_NAMES,
] as const;

type PagesSecretName = (typeof PAGES_SECRET_NAMES)[number];

/** The STS entrypoint as a consumer's service binding exposes it. */
export type BundleBinding = {
  getBundle(request: { ifNoneMatch?: string }, proof?: string): Promise<unknown>;
};

const SESSION_KEYS_NAME = "NOTEBOOK_CLOUD_APP_SESSION_KEYS";
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_STALE_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const ATTEMPT_TIMEOUT_MS = 5_000;
const COLD_RETRY_DELAY_MS = 200;
const COLD_RETRY_MAX_HINT_SECONDS = 1;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A bundle the timeout or a transport failure ended, as opposed to a shape
 * this build cannot read. Only this outcome may serve the last good bundle. */
const TIMED_OUT = Symbol("sts-secrets-timed-out");

type UnavailableFailure = {
  kind: "unavailable";
  retryAfterSeconds?: number;
};

/** A bundle this Worker cannot read. It never carries a secret value. */
export class PagesSecretsError extends Error {
  readonly transient: boolean;
  readonly retryAfterSeconds?: number;
  constructor(reason: string, options?: { transient?: boolean; retryAfterSeconds?: number }) {
    super(`Pages secrets are unavailable: ${reason}`);
    this.name = "PagesSecretsError";
    this.transient = options?.transient === true;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

type Cached = {
  etag?: string;
  values: Map<PagesSecretName, string>;
  fetchedAt: number;
  expiresAt: number;
};

/** A resolved bundle per STS binding, shared by every request and Durable
 * Object in the isolate. Only values and their expiry live here: an in-flight
 * RPC belongs to the request that started it and is never cached. */
type Admission = { bundle: Cached; useUntil: number };
type BindingState = { issued: number; confirmed: number; bundle?: Cached };
const loaded = new WeakMap<BundleBinding, BindingState>();

/** True when this deployment reads its Pages secrets from STS. */
export function hasSts(env: object | null | undefined): env is { STS: BundleBinding } {
  return (
    typeof (env as { STS?: { getBundle?: unknown } } | null | undefined)?.STS?.getBundle ===
    "function"
  );
}

function stsBinding(env: object): BundleBinding | null {
  if (!("STS" in env)) return null;
  if (!hasSts(env)) throw new PagesSecretsError("invalid STS binding");
  return Reflect.get(env, "STS") as BundleBinding;
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(TIMED_OUT), ATTEMPT_TIMEOUT_MS);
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

type Attempt =
  | {
      kind: "ok";
      etag?: string;
      stale: boolean;
      fetchedAt?: number;
      values: Map<PagesSecretName, string>;
    }
  | { kind: "not_modified"; etag: unknown; stale: boolean; fetchedAt?: number }
  | { kind: "denied" }
  | { kind: "unavailable"; retryAfterSeconds?: number; transport?: boolean };

function parseFetchedAt(value: unknown): number | undefined {
  if (typeof value !== "string" || !ISO_8601_RE.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseRetryAfterSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.ceil(value), 3600);
}

/** Validates the bundle's shape. Only names, never values, reach an error. */
function parseResult(result: unknown): Attempt {
  if (typeof result !== "object" || result === null || Array.isArray(result))
    throw new PagesSecretsError("bundle failed");
  const status: unknown = Reflect.get(result, "status");
  if (status === "denied") return { kind: "denied" };
  if (status === "unavailable") {
    return {
      kind: "unavailable",
      retryAfterSeconds: parseRetryAfterSeconds(Reflect.get(result, "retryAfterSeconds")),
    };
  }
  // STS sets `stale: true` when its upstream secret-manager refresh failed or
  // aged past two refresh intervals while continuing to serve the last-known
  // bundle. `settle()` admits stale copies only within `MAX_STALE_MS`.
  const stale = Reflect.get(result, "stale") !== false;
  const fetchedAt = parseFetchedAt(Reflect.get(result, "fetchedAt"));
  if (status === "not_modified")
    return { kind: "not_modified", etag: Reflect.get(result, "etag"), stale, fetchedAt };
  if (status !== "ok") throw new PagesSecretsError("bundle failed");

  const secrets: unknown = Reflect.get(result, "secrets");
  if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets))
    throw new PagesSecretsError("bundle secrets are not an object");
  const missing: unknown = Reflect.get(result, "missing");
  const lackingNames = Array.isArray(missing) ? missing : [];
  // The one optional name whose presence is the grant's own decision: an
  // absent key retires the shared secret (kilo-config.ts), while a key the
  // grant supplies with no value is a fault. Reading the two alike would let
  // a broken grant retire the secret silently.
  for (const name of EXCHANGE_SECRET_NAMES) {
    if (!Object.hasOwn(secrets, name) || lackingNames.includes(name)) continue;
    const entry: unknown = Reflect.get(secrets, name);
    const value: unknown =
      typeof entry === "object" && entry !== null && !Array.isArray(entry)
        ? Reflect.get(entry, "value")
        : undefined;
    if (typeof value !== "string" || value === "")
      throw new PagesSecretsError(`bundle ${name} has no value`);
  }
  const values = new Map<PagesSecretName, string>();
  for (const name of PAGES_SECRET_NAMES) {
    const entry: unknown = Object.hasOwn(secrets, name) ? Reflect.get(secrets, name) : undefined;
    const value: unknown =
      typeof entry === "object" && entry !== null && !Array.isArray(entry)
        ? Reflect.get(entry, "value")
        : undefined;
    if (!lackingNames.includes(name) && typeof value === "string" && value !== "")
      values.set(name, value);
  }
  const lacking = CORE_SECRET_NAMES.filter((name) => !values.has(name));
  if (lacking.length) throw new PagesSecretsError(`bundle lacks ${lacking.join(", ")}`);
  const etag: unknown = Reflect.get(result, "etag");
  return {
    kind: "ok",
    etag: typeof etag === "string" && etag.length > 0 ? etag : undefined,
    stale,
    fetchedAt,
    values,
  };
}

/** Parses and disposes the RPC result in one promise, so a result that
 * settles after the deadline is still released. A transport failure names no
 * secret and is one more `unavailable` bundle. A proof key appends a fresh
 * caller proof; without one the RPC keeps its single argument. */
function parseAttempt(
  binding: BundleBinding,
  proofKey: string | undefined,
  caller: string,
  ifNoneMatch?: string,
): Promise<Attempt> {
  return Promise.resolve()
    .then(async () => {
      const request = ifNoneMatch === undefined ? {} : { ifNoneMatch };
      if (proofKey === undefined) return binding.getBundle(request);
      return binding.getBundle(
        request,
        await brokerCallerProof(proofKey, "getBundle", undefined, caller),
      );
    })
    .then(
      (result) => {
        try {
          return parseResult(result);
        } finally {
          release(result);
        }
      },
      (): Attempt => ({ kind: "unavailable", transport: true }),
    );
}

/** The last good bundle while it is younger than the stale budget; null once
 * it is too old to hold a keyring. */
function lastGood(cached: Cached | undefined): Cached | null {
  if (cached === undefined) return null;
  return Date.now() - cached.fetchedAt >= MAX_STALE_MS ? null : cached;
}

function resolveFetchedAt(
  stale: boolean,
  reportedFetchedAt: number | undefined,
  fallbackFetchedAt: number | undefined,
  now: number,
): number {
  if (reportedFetchedAt !== undefined && reportedFetchedAt > now + MAX_CLOCK_SKEW_MS) {
    throw new PagesSecretsError("bundle timestamp is in the future");
  }
  if (!stale) {
    return reportedFetchedAt !== undefined ? Math.min(now, reportedFetchedAt) : now;
  }
  const baseline = reportedFetchedAt ?? fallbackFetchedAt;
  if (baseline === undefined) {
    throw new PagesSecretsError("bundle is stale", { transient: true });
  }
  const clamped = Math.min(now, baseline);
  if (now - clamped >= MAX_STALE_MS) {
    throw new PagesSecretsError("bundle is stale", { transient: true });
  }
  return clamped;
}

function settle(
  cached: Cached | undefined,
  attempt: Exclude<Attempt, { kind: "unavailable" }>,
): Cached {
  const now = Date.now();
  switch (attempt.kind) {
    case "denied":
      throw new PagesSecretsError("bundle returned denied");
    case "not_modified": {
      if (cached === undefined) throw new PagesSecretsError("bundle not modified without a copy");
      if (!cached.etag || attempt.etag !== cached.etag)
        throw new PagesSecretsError("bundle validator mismatch");
      const fetchedAt = resolveFetchedAt(attempt.stale, attempt.fetchedAt, cached.fetchedAt, now);
      return {
        ...cached,
        fetchedAt,
        expiresAt: Math.min(now + CACHE_TTL_MS, fetchedAt + MAX_STALE_MS),
      };
    }
    case "ok": {
      const keyring = attempt.values.get(SESSION_KEYS_NAME);
      if (keyring === undefined) throw new PagesSecretsError("bundle session keyring is missing");
      try {
        assertSessionKeyring({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: keyring });
      } catch {
        throw new PagesSecretsError("bundle session keyring is invalid");
      }
      // A fresh `ok` replaces the bundle, so a stale `ok` must carry its own
      // ISO-8601 `fetchedAt` rather than borrowing a previous bundle's age.
      const fetchedAt = resolveFetchedAt(attempt.stale, attempt.fetchedAt, undefined, now);
      return {
        etag: attempt.etag,
        values: attempt.values,
        fetchedAt,
        expiresAt: Math.min(now + CACHE_TTL_MS, fetchedAt + MAX_STALE_MS),
      };
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldColdRetry(attempt: Extract<Attempt, { kind: "unavailable" }>): boolean {
  if (attempt.transport) return true;
  return (
    attempt.retryAfterSeconds !== undefined &&
    attempt.retryAfterSeconds <= COLD_RETRY_MAX_HINT_SECONDS
  );
}

function isUnavailableFailure(error: unknown): error is UnavailableFailure {
  return (
    typeof error === "object" && error !== null && Reflect.get(error, "kind") === "unavailable"
  );
}

async function readBundle(binding: BundleBinding, env: object): Promise<Admission> {
  let proofKey: string | undefined;
  let caller: string = BROKER_CALLER;
  try {
    proofKey = brokerProofKey(env);
    if (proofKey !== undefined) caller = brokerCaller(env);
  } catch (error) {
    throw new PagesSecretsError(
      error instanceof Error ? error.message : "STS_BROKER_CALLER_HMAC_KEY is malformed",
    );
  }
  let state = loaded.get(binding);
  if (!state) {
    state = { issued: 0, confirmed: 0 };
    loaded.set(binding, state);
  }
  const cached = state.bundle;
  if (cached && Date.now() < cached.expiresAt)
    return { bundle: cached, useUntil: cached.expiresAt };
  const sequence = ++state.issued;
  try {
    let attempt = await withTimeout(parseAttempt(binding, proofKey, caller, cached?.etag));
    // Without a cached bundle to fall back on, absorb a single transient RPC
    // error or short cold-fill hint (`retryAfterSeconds <= 1`) before failing.
    if (attempt.kind === "unavailable" && cached === undefined && shouldColdRetry(attempt)) {
      await delay(COLD_RETRY_DELAY_MS);
      const concurrent = state.bundle;
      if (concurrent && Date.now() < concurrent.expiresAt) {
        return { bundle: concurrent, useUntil: concurrent.expiresAt };
      }
      attempt = await withTimeout(parseAttempt(binding, proofKey, caller, undefined));
    }
    if (attempt.kind === "unavailable") {
      throw {
        kind: "unavailable",
        retryAfterSeconds: attempt.retryAfterSeconds,
      } satisfies UnavailableFailure;
    }
    const bundle = settle(cached, attempt);
    if (sequence >= state.confirmed) {
      state.confirmed = sequence;
      state.bundle = bundle;
    }
  } catch (error) {
    const unavailable = isUnavailableFailure(error);
    if (error !== TIMED_OUT && !unavailable) {
      if (sequence >= state.confirmed) {
        state.confirmed = sequence;
        delete state.bundle;
      }
      throw error instanceof PagesSecretsError ? error : new PagesSecretsError("bundle failed");
    }
    const fallback = lastGood(state.bundle);
    if (fallback) {
      // This request already waited for STS. Its queued handler may use the
      // outage allowance without extending the shared cache or its stale limit.
      return {
        bundle: fallback,
        useUntil: Math.min(Date.now() + CACHE_TTL_MS, fallback.fetchedAt + MAX_STALE_MS),
      };
    }
    throw new PagesSecretsError(
      error === TIMED_OUT ? "bundle timed out" : "bundle returned unavailable",
      {
        transient: true,
        retryAfterSeconds: unavailable ? error.retryAfterSeconds : undefined,
      },
    );
  }
  // An overlapping request may already have observed rotation or denial.
  const current = lastGood(state.bundle);
  if (!current) throw new PagesSecretsError("bundle is no longer current");
  return { bundle: current, useUntil: current.expiresAt };
}

function applyBundle<T extends object>(env: T, binding: BundleBinding, bundle: Cached): T {
  const team = Reflect.get(env, "PAGES_SLACK_TEAM_ID");
  const slackEnabled = typeof team === "string" && team.length > 0;
  // A cached bundle accepted by a Slack-off request must not admit a Slack-on one.
  if (slackEnabled) {
    const missing = SLACK_SECRET_NAMES.filter((name) => !bundle.values.has(name));
    if (missing.length) {
      const state = loaded.get(binding);
      if (state?.bundle === bundle) delete state.bundle; // Retry after the grant is fixed.
      throw new PagesSecretsError(`bundle lacks ${missing.join(", ")}`);
    }
  }
  const secured: T = Object.assign({}, env);
  Reflect.deleteProperty(secured, "NOTEBOOK_CLOUD_APP_SESSION_SECRET");
  // STS is the authority on the exchange secret too: a deployment that binds
  // it never falls back to a copy of its own, and a grant that omits the name
  // leaves the deployment with none (kilo-config.ts).
  Reflect.deleteProperty(secured, "PAGES_KILO_EXCHANGE_SECRET");
  if (!slackEnabled) {
    for (const name of SLACK_SECRET_NAMES) Reflect.deleteProperty(secured, name);
  }
  // An optional name the grant omits is left absent, not set to undefined: a
  // deployment without the Kilo exchange secret signs in with STS tokens.
  for (const name of slackEnabled
    ? PAGES_SECRET_NAMES
    : [...CORE_SECRET_NAMES, ...EXCHANGE_SECRET_NAMES]) {
    const value = bundle.values.get(name);
    if (value === undefined) continue;
    Object.defineProperty(secured, name, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
  return secured;
}

/** Replaces the STS-governed secrets with the broker's values. A
 * deployment without the binding keeps `env` unchanged. */
export async function withPagesSecrets<T extends object>(env: T): Promise<T> {
  const binding = stsBinding(env);
  if (binding === null) return env;
  return applyBundle(env, binding, (await readBundle(binding, env)).bundle);
}

/** Start the request-owned read at admission; its queue slot consumes the result. */
export function prepareQueuedPagesSecrets<T extends object>(
  env: T,
): (() => Promise<T>) | undefined {
  if (!hasSts(env)) return "STS" in env ? () => withPagesSecrets(env) : undefined;
  const binding = env.STS;
  const pending = readBundle(binding, env);
  // Refusal can arrive before the queued handler starts.
  void pending.catch(() => {});
  return async () => {
    const { bundle, useUntil } = await pending;
    return applyBundle(
      env,
      binding,
      loaded.get(binding)?.bundle === bundle && Date.now() < useUntil
        ? bundle
        : (await readBundle(binding, env)).bundle,
    );
  };
}
