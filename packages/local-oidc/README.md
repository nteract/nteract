# @nteract/local-oidc

Dev-only OIDC issuer as a host-free package. It mints RS256 tokens for a
configured dev user so a local cloud shell can run the real OIDC verification
path without a live IdP.

This is a development identity source. The authorize endpoint auto-grants the
configured dev user with no login challenge, so any caller that reaches it walks
away with a valid token. Never mount it without an explicit dev gate. A
production host must route auth to a real IdP.

By default the signing key is ephemeral: it is generated per issuer instance
(per boot) and never persisted, so every restart rotates the keys.

Authorization codes are opaque, one-time grants bound to the authorize
request's `redirect_uri`. When a request includes PKCE, only S256 is
accepted and verified at token exchange; requests without PKCE remain supported
for local dev harnesses.

## Usage

```ts
import { createLocalOidcIssuer } from "@nteract/local-oidc";

const issuer = createLocalOidcIssuer({
  issuerUrl: "https://localhost:8787/local-oidc",
  clientId: "local-oidc-client",
  defaultTokenTtlSeconds: 60,
  users: [{ email: "dev@localhost", givenName: "Local", familyName: "Developer" }],
});

// In a dev-gated router, fall through when the path is not ours:
const response = await issuer.handle(request);
if (response) return response;
```

`handle(request)` serves the discovery document, JWKS, authorize, token,
userinfo, and end-session endpoints under the issuer mount path, and returns
`null` for anything outside it. `mintToken(claims, { ttlSeconds })` signs a token
directly, and `jwks()` returns the public key set for verification.

The authorize endpoint grants the first configured user. A request's
`login_hint=<email>` picks another, which is how scripts sign in as someone.
A person picks one at `<mount>/accounts`: the page lists the users, and
choosing one stores it in a `local_oidc_account_<port>` cookie that later authorize
requests from that browser use. A `login_hint` wins over the cookie. Pass
`?next=<path>` to go somewhere after the choice, such as the path that starts
the host's sign-in; only a path on the same origin is followed.

`handleLocalOidcRequest` mounts the issuer with `LOCAL_DEV_USERS`: the three
accounts tests sign in as, then more people for demos. The last has a handle
for a name.

Codes and the signing key live in a `LocalOidcStore`. The default,
`createMemoryLocalOidcStore()`, is private to one instance. When several
isolates serve one issuer URL, pass a shared `store`: a code issued by one
instance must redeem at another, and every instance must sign with the same key.
`takeAuthorizationCode` must remove and return a code in one atomic step, such
as SQL `DELETE ... RETURNING`.

The issuer only depends on web-standard `Request`/`Response`/`URL`/WebCrypto
(via `jose`), so the same handler runs under Workers, Deno, Bun, or a Node fetch
server.
