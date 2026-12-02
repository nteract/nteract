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
in deployed databases and browsers; changing one is a migration.

The token exchange and refresh flow that drives the store, including the
renewal that calls a `ServerSessionProvider`, lives in
`apps/notebook-cloud/src/server-oidc.ts`.

Pages imports `@nteract/session` as a workspace dependency. Its editor,
typecheck, build, and tests resolve the same package source through the
[Pages TypeScript configs](../../apps/pages/AGENTS.md#shared-source).

## OIDC signing algorithm migration

For the issuer configured by `NOTEBOOK_CLOUD_OIDC_ISSUER`, server sign-in and
OIDC bearer verification default to RS256. Before changing the issuer, verify
an ML-DSA-65 signed token on the target runtime. This requires native Web Crypto
support for RFC 9964 AKP public JWKs. Publish the new public key at least one
JWKS cache lifetime (five minutes) before signing with it. Configure
`NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS=RS256,ML-DSA-65` for the overlap.
Once issuance has switched and old tokens have expired (including clock
tolerance), set the value to `ML-DSA-65` to retire RSA for that issuer.
Dedicated sign-in adapters have their own issuer configuration.
