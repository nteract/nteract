# @nteract/session

Browser sign-in sessions that nteract notebooks and Pages share: the signing
keyring, the server session store, and the app session a request carries.

- `session-keyring.ts`: the keys behind app-session HMACs and sealed sign-in
  state, read from `NOTEBOOK_CLOUD_APP_SESSION_KEYS` or the single
  `NOTEBOOK_CLOUD_APP_SESSION_SECRET`.
- `oidc-token.ts` verifies signed ID tokens against the configured issuer and client. Hosted notebooks and Pages share its discovery and signing-key lookups.
- `oidc-session-store.ts`: the `oidc_login_transactions` and
  `oidc_server_sessions` tables (`OIDC_SESSION_SCHEMA`), session ids, sealing,
  idle and absolute expiry. Before saving a refresh, the store checks that
  the session id, generation, and lease value still match.
- `app-session.ts`: `CloudAppSession`, the signed app-session cookie, the
  server-session projection, and verified-email proof.
- `provider-session.ts`: sessions for sign-in methods that aren't OIDC (Kilo,
  Tailscale). `createServerSession` stores a `ServerSessionGrant` in the same
  rows and cookie as an OIDC session; a `ServerSessionProvider` renews it.
- `session-database.ts`: `SessionDatabase`, the part of a D1-style binding the
  store calls. A Workers `D1Database` satisfies it. `oidcDatabase` returns the
  caller's own binding type.

The package depends only on `@nteract/identity` and uses Web Crypto, so it runs
in Workers, Node and celld. Table, column, cookie and variable names are live
in deployed databases and browsers; changing one is a migration. Name the
session cookie with `serverSessionCookieName(env)`: it is
`SERVER_SESSION_COOKIE` on every deployment, and adds the port on a local
development server.

The token exchange and refresh flow that drives the store, including the
renewal that calls a `ServerSessionProvider`, lives in
`apps/notebook-cloud/src/server-oidc.ts`.

Pages imports `@nteract/session` as a workspace dependency. Its editor,
typecheck, build, and tests resolve the same package source through the
[Pages TypeScript configs](../../apps/pages/AGENTS.md#shared-source).

## OIDC signing algorithms

OIDC ID and access token verification defaults to `RS256` and rejects JWTs
longer than 16,384 characters (`MAX_OIDC_JWT_LENGTH`). Set
`NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS` to a comma-separated list of
`RS256`, `ML-DSA-65`, and `ML-DSA-87` for an issuer migrating to post-quantum
signatures (Pages' `authsu` adapter reads `PAGES_AUTHSU_SIGNING_ALGORITHMS`):

1. Confirm native Web Crypto support for RFC 9964 AKP public JWKs on the
   target runtime before enabling `ML-DSA-*`. Cloudflare Workers requires
   `compatibility_flags = ["webcrypto_modern_algorithms"]`; Node 24.7+ supports
   it natively. Unsupported runtimes fail closed with HTTP `503` before
   spending authorization codes or single-use refresh tokens.
2. Set `RS256,ML-DSA-65` (or `RS256,ML-DSA-87`) while the issuer publishes
   both keys with fresh `kid` values and rolls over. Remote JWKS misses
   trigger at most one refresh per 30 seconds per isolate. Toggling signing
   algorithms does not alter stored session or OAuth context hashes; setting
   the variable to an empty string fails closed with HTTP `503`.
3. Set `ML-DSA-65` (or `ML-DSA-87`) once the issuer retires RSA keys.
