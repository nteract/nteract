// Dev-only mount for the @nteract/local-oidc issuer.
//
// The worker serves the issuer under the fixed `/dev/oidc/*` mount only when
// `NOTEBOOK_CLOUD_LOCAL_OIDC === "true"`. When the flag is off, or when the
// request path is outside that fixed mount, the handler returns null and the
// request falls through to the ordinary 404 or real route handler. Turning the
// flag on stands up a full OIDC provider that auto-grants a fixed dev user,
// letting a local cloud shell run the real OIDC verification and renewal paths
// without a live IdP. `NOTEBOOK_CLOUD_LOCAL_OIDC_DELAY_MS` is intentionally
// dev-gated here so local e2e can simulate a hung issuer without adding any
// production route surface.
//
// The issuer is built lazily on first request and cached for the worker's boot,
// keyed by its resolved issuer URL. That URL is NOTEBOOK_CLOUD_OIDC_ISSUER when
// set, so the token `iss` claim is exactly what the worker's OIDC verifier and
// the viewer's auth config point at; it falls back to the request origin plus
// the mount path when unconfigured. Requests are still accepted only at the
// fixed mount, then mapped to the configured issuer URL path before they reach
// the issuer. The var is preferred rather than the raw request origin because
// wrangler dev serves the worker under its configured route host, so the request
// origin is not the loopback origin the browser and verifier use. By default its
// codes and RS256 key are in memory (see packages/local-oidc), so a worker
// restart rotates the key and invalidates every previously issued token. A host
// that runs more than one isolate passes a shared `store` instead.

import {
  createLocalOidcIssuer,
  type LocalOidcIssuer,
  type LocalOidcStore,
  type LocalOidcUser,
} from "./issuer";

export interface LocalOidcMountEnvironment {
  NOTEBOOK_CLOUD_LOCAL_OIDC?: string;
  NOTEBOOK_CLOUD_LOCAL_OIDC_TTL_SECONDS?: string;
  NOTEBOOK_CLOUD_LOCAL_OIDC_DELAY_MS?: string;
  NOTEBOOK_CLOUD_OIDC_ISSUER?: string;
  NOTEBOOK_CLOUD_OIDC_CLIENT_ID?: string;
}

export const NOTEBOOK_CLOUD_LOCAL_OIDC_MOUNT_PATH = "/dev/oidc";
export const NOTEBOOK_CLOUD_LOCAL_OIDC_CLIENT_ID = "local-oidc-client";
export const NOTEBOOK_CLOUD_LOCAL_OIDC_DEFAULT_TTL_SECONDS = 300;

// The dev identities every mounted issuer grants, so local multi-user flows
// (sharing, presence, cross-user gating) run against one issuer. The first
// is the default. A sign-in picks another by `login_hint=<email>` on the
// authorize request, or by the choice a browser made on the accounts page
// (`<mount>/accounts`). The first three are the ones tests sign in as; the
// rest are people to fill a demo with. The last has a handle for a name,
// which a host that shows only real names leaves unnamed.
export const LOCAL_DEV_USERS: readonly LocalOidcUser[] = Object.freeze([
  { email: "dev@localhost", givenName: "Local", familyName: "Developer" },
  { email: "alice@localhost", givenName: "Alice", familyName: "Example" },
  { email: "bob@localhost", givenName: "Bob", familyName: "Example" },
  { email: "dana@localhost", givenName: "Dana", familyName: "Okafor" },
  { email: "priya@localhost", givenName: "Priya", familyName: "Raman" },
  { email: "sam@localhost", givenName: "Sam", familyName: "Whitlock" },
  { email: "ines@localhost", givenName: "Ines", familyName: "Duarte" },
  { email: "quietfox7@localhost", name: "quietfox7" },
]);

// One issuer instance per store and resolved issuer URL, held for the worker's
// boot. Every restart starts with an empty cache; with the default store that
// also means a fresh signing key.
const issuersByUrl = new Map<string, LocalOidcIssuer>();
const issuersByStore = new WeakMap<LocalOidcStore, Map<string, LocalOidcIssuer>>();

export interface LocalOidcRequestOptions {
  /** Shared codes and signing key for every isolate serving this issuer. */
  store?: LocalOidcStore;
}

export function localOidcEnabled(env: LocalOidcMountEnvironment): boolean {
  return env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true";
}

/**
 * Serve a `/dev/oidc/*` request from the mounted issuer, or return null when the
 * flag is off or the path is outside the mount so the caller falls through to
 * its normal not-found handling.
 */
export async function handleLocalOidcRequest(
  request: Request,
  env: LocalOidcMountEnvironment,
  options: LocalOidcRequestOptions = {},
): Promise<Response | null> {
  if (!localOidcEnabled(env)) {
    return null;
  }
  const url = new URL(request.url);
  if (!isLocalOidcMountPath(url.pathname)) {
    return null;
  }
  // Delay only the token endpoint: discovery and authorize stay fast so a
  // sign-in reaches the callback, then the code exchange hangs - the
  // production shape a slow issuer produces and the one the callback's
  // timeout recovery exists for.
  if (url.pathname.endsWith("/token")) {
    await delayLocalOidcRequest(env);
  }
  const issuerUrl = localOidcIssuerUrl(env, request);
  return localOidcIssuer(env, issuerUrl, options.store).handle(
    requestForIssuerPath(request, url, issuerUrl),
  );
}

function localOidcIssuerUrl(env: LocalOidcMountEnvironment, request: Request): string {
  return (
    env.NOTEBOOK_CLOUD_OIDC_ISSUER?.trim() ||
    `${new URL(request.url).origin}${NOTEBOOK_CLOUD_LOCAL_OIDC_MOUNT_PATH}`
  );
}

function localOidcIssuer(
  env: LocalOidcMountEnvironment,
  issuerUrl: string,
  store?: LocalOidcStore,
): LocalOidcIssuer {
  let cache = issuersByUrl;
  if (store) {
    cache = issuersByStore.get(store) ?? new Map();
    issuersByStore.set(store, cache);
  }
  const cached = cache.get(issuerUrl);
  if (cached) {
    return cached;
  }
  const issuer = createLocalOidcIssuer({
    issuerUrl,
    clientId: env.NOTEBOOK_CLOUD_OIDC_CLIENT_ID?.trim() || NOTEBOOK_CLOUD_LOCAL_OIDC_CLIENT_ID,
    defaultTokenTtlSeconds: localOidcTtlSeconds(env),
    users: [...LOCAL_DEV_USERS],
    store,
  });
  cache.set(issuerUrl, issuer);
  return issuer;
}

function isLocalOidcMountPath(pathname: string): boolean {
  return (
    pathname === NOTEBOOK_CLOUD_LOCAL_OIDC_MOUNT_PATH ||
    pathname.startsWith(`${NOTEBOOK_CLOUD_LOCAL_OIDC_MOUNT_PATH}/`)
  );
}

// The issuer routes by the pathname of its configured issuer URL, but requests
// are only ever accepted at the fixed mount; translate the mount-relative path
// onto the issuer's path so both agree. Identity under the default config,
// where the issuer URL's path IS the mount path.
function requestForIssuerPath(request: Request, url: URL, issuerUrl: string): Request {
  const rewritten = new URL(url);
  const issuerPath = new URL(issuerUrl).pathname.replace(/\/+$/, "");
  const suffix =
    url.pathname === NOTEBOOK_CLOUD_LOCAL_OIDC_MOUNT_PATH
      ? ""
      : url.pathname.slice(NOTEBOOK_CLOUD_LOCAL_OIDC_MOUNT_PATH.length);
  rewritten.pathname = `${issuerPath}${suffix}` || "/";
  return new Request(rewritten, request);
}

function localOidcTtlSeconds(env: LocalOidcMountEnvironment): number {
  const raw = env.NOTEBOOK_CLOUD_LOCAL_OIDC_TTL_SECONDS?.trim();
  if (!raw) {
    return NOTEBOOK_CLOUD_LOCAL_OIDC_DEFAULT_TTL_SECONDS;
  }
  const parsed = Number(raw);
  // The minted token must outlive the verifier's 60s expiry skew, otherwise a
  // freshly rotated token reads as already expired. Ignore a nonsensical value
  // and keep the safe default rather than mint tokens that never verify.
  if (!Number.isInteger(parsed) || parsed < 120) {
    return NOTEBOOK_CLOUD_LOCAL_OIDC_DEFAULT_TTL_SECONDS;
  }
  return parsed;
}

function localOidcDelayMs(env: LocalOidcMountEnvironment): number {
  const raw = env.NOTEBOOK_CLOUD_LOCAL_OIDC_DELAY_MS?.trim();
  if (!raw) {
    return 0;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return parsed;
}

function delayLocalOidcRequest(env: LocalOidcMountEnvironment): Promise<void> {
  const delayMs = localOidcDelayMs(env);
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}
