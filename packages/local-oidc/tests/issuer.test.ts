// @vitest-environment node
// This package is host-free web-standard code with no DOM needs. The node
// environment keeps jose's WebCrypto and Uint8Array in one realm; the repo's
// default jsdom environment splits them and breaks JWT signing.
import { describe, expect, it } from "vitest";
import * as jose from "jose";
import {
  createLocalOidcIssuer,
  createMemoryLocalOidcStore,
  type LocalOidcIssuer,
  type LocalOidcOptions,
  type LocalOidcStore,
} from "../src/index";

const ISSUER_URL = "http://localhost:9911/local-oidc";
const CLIENT_ID = "local-oidc-client";
const REDIRECT_URI = "http://localhost:5173/oidc";

function makeIssuer(overrides: Partial<LocalOidcOptions> = {}): LocalOidcIssuer {
  return createLocalOidcIssuer({
    issuerUrl: ISSUER_URL,
    users: [{ email: "dev@localhost", givenName: "Local", familyName: "Developer" }],
    ...overrides,
  });
}

function expectResponse(response: Response | null): Response {
  if (response === null) {
    throw new Error("expected the issuer to handle this request");
  }
  return response;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readJson(response: Response): Promise<any> {
  return JSON.parse(await response.text());
}

async function verifierFor(
  issuer: LocalOidcIssuer,
): Promise<ReturnType<typeof jose.createLocalJWKSet>> {
  return jose.createLocalJWKSet(await issuer.jwks());
}

function tokenRequest(fields: Record<string, string>): Request {
  return new Request(`${ISSUER_URL}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

async function authorizeCode(
  issuer: LocalOidcIssuer,
  fields: Record<string, string> = {},
): Promise<string> {
  const url = new URL(`${ISSUER_URL}/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  for (const [key, value] of Object.entries(fields)) {
    url.searchParams.set(key, value);
  }
  const response = expectResponse(await issuer.handle(new Request(url)));
  const location = new URL(response.headers.get("location") ?? "");
  const code = location.searchParams.get("code");
  if (!code) {
    throw new Error("authorize did not return a code");
  }
  return code;
}

async function exchangeCode(
  issuer: LocalOidcIssuer,
  code: string,
  fields: Record<string, string> = {},
): Promise<Response> {
  return expectResponse(
    await issuer.handle(
      tokenRequest({
        grant_type: "authorization_code",
        code,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        ...fields,
      }),
    ),
  );
}

async function exchange(issuer: LocalOidcIssuer): Promise<Record<string, string>> {
  const code = await authorizeCode(issuer);
  const response = await exchangeCode(issuer, code);
  return readJson(response);
}

async function expectOAuthError(response: Response, error: string): Promise<void> {
  expect(response.status).toBe(400);
  const body = await readJson(response);
  expect(body.error).toBe(error);
}

async function pkceChallenge(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return jose.base64url.encode(new Uint8Array(digest));
}

describe("createLocalOidcIssuer", () => {
  it("serves a discovery document that points at its own endpoints", async () => {
    const issuer = makeIssuer();
    const response = expectResponse(
      await issuer.handle(new Request(`${ISSUER_URL}/.well-known/openid-configuration`)),
    );
    expect(response.status).toBe(200);
    const doc = await readJson(response);
    expect(doc.issuer).toBe(ISSUER_URL);
    expect(doc.jwks_uri).toBe(`${ISSUER_URL}/.well-known/jwks.json`);
    expect(doc.authorization_endpoint).toBe(`${ISSUER_URL}/authorize`);
    expect(doc.token_endpoint).toBe(`${ISSUER_URL}/token`);
    expect(doc.userinfo_endpoint).toBe(`${ISSUER_URL}/userinfo`);
    expect(doc.response_types_supported).toContain("code");
    expect(doc.id_token_signing_alg_values_supported).toContain("RS256");
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("returns null for paths outside the issuer mount", async () => {
    const issuer = makeIssuer();
    const response = await issuer.handle(new Request("http://localhost:9911/somewhere/else"));
    expect(response).toBeNull();
  });

  it("publishes a single RS256 signing key in its JWKS", async () => {
    const issuer = makeIssuer();
    const response = expectResponse(
      await issuer.handle(new Request(`${ISSUER_URL}/.well-known/jwks.json`)),
    );
    expect(response.status).toBe(200);
    const jwks = await readJson(response);
    expect(jwks.keys).toHaveLength(1);
    const [key] = jwks.keys;
    expect(key.kty).toBe("RSA");
    expect(key.alg).toBe("RS256");
    expect(key.use).toBe("sig");
    expect(typeof key.kid).toBe("string");
    // The public JWKS must never leak private key material.
    expect(key.d).toBeUndefined();
  });

  it("auto-grants the dev user through authorize, code, and token exchange", async () => {
    const issuer = makeIssuer();
    const url = new URL(`${ISSUER_URL}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("state", "xyz");

    const authorizeResponse = expectResponse(await issuer.handle(new Request(url)));
    expect(authorizeResponse.status).toBe(302);
    const location = new URL(authorizeResponse.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get("state")).toBe("xyz");
    const code = location.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokenResponse = expectResponse(
      await issuer.handle(
        tokenRequest({
          grant_type: "authorization_code",
          code: code ?? "",
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
        }),
      ),
    );
    expect(tokenResponse.status).toBe(200);
    const tokens = await readJson(tokenResponse);
    expect(tokens.token_type).toBe("Bearer");
    expect(typeof tokens.access_token).toBe("string");
    expect(typeof tokens.id_token).toBe("string");
    expect(typeof tokens.refresh_token).toBe("string");

    const { payload, protectedHeader } = await jose.jwtVerify(
      tokens.access_token,
      await verifierFor(issuer),
      { issuer: ISSUER_URL, audience: CLIENT_ID },
    );
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload.iss).toBe(ISSUER_URL);
    expect(payload.aud).toBe(CLIENT_ID);
    expect(payload.email).toBe("dev@localhost");
    expect(payload.sub).toBe("dev@localhost");
    expect(payload.given_name).toBe("Local");
    expect(payload.name).toBe("Local Developer");
  });

  it("rejects authorization code reuse", async () => {
    const issuer = makeIssuer();
    const code = await authorizeCode(issuer);
    const firstResponse = await exchangeCode(issuer, code);
    expect(firstResponse.status).toBe(200);

    const reusedResponse = await exchangeCode(issuer, code);
    await expectOAuthError(reusedResponse, "invalid_grant");
  });

  it("issues nonce-bound ID tokens for the client separately from resource access tokens", async () => {
    const issuer = makeIssuer({ audience: "notebook-resource" });
    const nonce = "test-login-nonce";
    const code = await authorizeCode(issuer, { nonce });
    const tokens = await readJson(await exchangeCode(issuer, code));
    const verify = await verifierFor(issuer);
    const id = await jose.jwtVerify(tokens.id_token, verify, {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    const access = await jose.jwtVerify(tokens.access_token, verify, {
      issuer: ISSUER_URL,
      audience: "notebook-resource",
    });
    expect(id.payload.nonce).toBe(nonce);
    expect(id.payload.sub).toBe(access.payload.sub);
    expect(id.payload.token_use).toBe("id");
    expect(access.payload.token_use).toBe("access");
    expect(access.payload.nonce).toBeUndefined();
    expect(tokens.id_token).not.toBe(tokens.access_token);

    const refreshed = await readJson(
      expectResponse(
        await issuer.handle(
          tokenRequest({
            grant_type: "refresh_token",
            client_id: CLIENT_ID,
            refresh_token: tokens.refresh_token,
          }),
        ),
      ),
    );
    const refreshedId = await jose.jwtVerify(refreshed.id_token, verify, {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    expect(refreshedId.payload.nonce).toBe(nonce);
    expect(refreshedId.payload.sub).toBe(id.payload.sub);
  });

  it("does not issue a nonce when the authorization request omitted it", async () => {
    const issuer = makeIssuer();
    const tokens = await exchange(issuer);
    expect(jose.decodeJwt(tokens.id_token).nonce).toBeUndefined();
  });

  it("rejects ID tokens at userinfo and refresh even when resource and client audiences match", async () => {
    const issuer = makeIssuer();
    const tokens = await exchange(issuer);
    const response = expectResponse(
      await issuer.handle(
        new Request(`${ISSUER_URL}/userinfo`, {
          headers: { authorization: `Bearer ${tokens.id_token}` },
        }),
      ),
    );
    expect(response.status).toBe(401);
    await expectOAuthError(
      expectResponse(
        await issuer.handle(
          tokenRequest({
            grant_type: "refresh_token",
            client_id: CLIENT_ID,
            refresh_token: tokens.id_token,
          }),
        ),
      ),
      "invalid_grant",
    );
  });

  it("rejects an unknown authorization code", async () => {
    const issuer = makeIssuer();
    const response = await exchangeCode(issuer, "garbage-code");
    await expectOAuthError(response, "invalid_grant");
  });

  it("rejects an expired authorization code", async () => {
    const issuer = makeIssuer({ authorizationCodeTtlSeconds: 0 });
    const code = await authorizeCode(issuer);
    const response = await exchangeCode(issuer, code);
    await expectOAuthError(response, "invalid_grant");
  });

  it("requires client_id for authorization code exchange", async () => {
    const issuer = makeIssuer();
    const code = await authorizeCode(issuer);
    const response = expectResponse(
      await issuer.handle(
        tokenRequest({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
        }),
      ),
    );
    await expectOAuthError(response, "invalid_client");
  });

  it("rejects a redirect_uri that differs from the authorize request", async () => {
    const issuer = makeIssuer();
    const code = await authorizeCode(issuer);
    const wrongRedirectResponse = await exchangeCode(issuer, code, {
      redirect_uri: "http://localhost:5173/other-oidc",
    });
    await expectOAuthError(wrongRedirectResponse, "invalid_grant");

    const consumedResponse = await exchangeCode(issuer, code);
    await expectOAuthError(consumedResponse, "invalid_grant");
  });

  it("verifies an S256 PKCE authorization code exchange", async () => {
    const issuer = makeIssuer();
    const verifier = "correct-horse-battery-staple";
    const code = await authorizeCode(issuer, {
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: "S256",
    });
    const response = await exchangeCode(issuer, code, { code_verifier: verifier });
    expect(response.status).toBe(200);
    const tokens = await readJson(response);
    expect(typeof tokens.access_token).toBe("string");
  });

  it("rejects an incorrect S256 PKCE verifier", async () => {
    const issuer = makeIssuer();
    const code = await authorizeCode(issuer, {
      code_challenge: await pkceChallenge("expected-verifier"),
      code_challenge_method: "S256",
    });
    const response = await exchangeCode(issuer, code, { code_verifier: "wrong-verifier" });
    await expectOAuthError(response, "invalid_grant");
  });

  it("requires a verifier when the authorization code stored a PKCE challenge", async () => {
    const issuer = makeIssuer();
    const code = await authorizeCode(issuer, {
      code_challenge: await pkceChallenge("expected-verifier"),
      code_challenge_method: "S256",
    });
    const response = await exchangeCode(issuer, code);
    await expectOAuthError(response, "invalid_grant");
  });

  it("rejects plain PKCE challenges at authorize", async () => {
    const issuer = makeIssuer();
    const url = new URL(`${ISSUER_URL}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", "plain-verifier");
    url.searchParams.set("code_challenge_method", "plain");

    const response = expectResponse(await issuer.handle(new Request(url)));
    await expectOAuthError(response, "invalid_request");
  });

  it("keeps the no-PKCE authorization code flow working", async () => {
    const issuer = makeIssuer();
    const code = await authorizeCode(issuer);
    const response = await exchangeCode(issuer, code);
    expect(response.status).toBe(200);
    const tokens = await readJson(response);
    expect(typeof tokens.access_token).toBe("string");
  });

  it("returns profile claims from userinfo for a valid access token", async () => {
    const issuer = makeIssuer();
    const tokens = await exchange(issuer);
    const response = expectResponse(
      await issuer.handle(
        new Request(`${ISSUER_URL}/userinfo`, {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        }),
      ),
    );
    expect(response.status).toBe(200);
    const info = await readJson(response);
    expect(info.sub).toBe("dev@localhost");
    expect(info.email).toBe("dev@localhost");
    expect(info.given_name).toBe("Local");
  });

  it("rejects userinfo without a bearer token", async () => {
    const issuer = makeIssuer();
    const response = expectResponse(await issuer.handle(new Request(`${ISSUER_URL}/userinfo`)));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("mints short-lived tokens that a verifier rejects once they lapse", async () => {
    // TTL is generous enough that "valid now" cannot race a slow CI machine
    // between mint and verify; expiry is asserted deterministically by advancing
    // the verifier's clock past the lifetime rather than by real elapsed time.
    const ttlSeconds = 60;
    const issuer = makeIssuer({ defaultTokenTtlSeconds: ttlSeconds });
    const token = await issuer.mintToken({ sub: "dev@localhost", email: "dev@localhost" });
    const verify = await verifierFor(issuer);

    await expect(
      jose.jwtVerify(token, verify, { issuer: ISSUER_URL, audience: CLIENT_ID }),
    ).resolves.toBeDefined();

    await expect(
      jose.jwtVerify(token, verify, {
        issuer: ISSUER_URL,
        audience: CLIENT_ID,
        currentDate: new Date(Date.now() + (ttlSeconds + 60) * 1000),
      }),
    ).rejects.toMatchObject({ code: "ERR_JWT_EXPIRED" });
  });

  it("honors a per-call ttl override in mintToken", async () => {
    const overrideTtlSeconds = 60;
    const issuer = makeIssuer({ defaultTokenTtlSeconds: 3600 });
    const token = await issuer.mintToken(
      { sub: "svc", email: "svc@localhost" },
      { ttlSeconds: overrideTtlSeconds },
    );
    const { payload } = await jose.jwtVerify(token, await verifierFor(issuer), {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(overrideTtlSeconds);
  });

  it("mintToken signs a token that verifies against the published JWKS", async () => {
    const issuer = makeIssuer();
    const token = await issuer.mintToken({
      sub: "svc",
      email: "svc@localhost",
      scope: "cloud:write",
    });
    const { payload, protectedHeader } = await jose.jwtVerify(token, await verifierFor(issuer), {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    const jwks = await issuer.jwks();
    expect(protectedHeader.kid).toBe(jwks.keys[0].kid);
    expect(payload.iss).toBe(ISSUER_URL);
    expect(payload.aud).toBe(CLIENT_ID);
    expect(payload.scope).toBe("cloud:write");
  });

  it("re-mints tokens through the refresh_token grant", async () => {
    const issuer = makeIssuer();
    const first = await exchange(issuer);
    const response = expectResponse(
      await issuer.handle(
        tokenRequest({
          grant_type: "refresh_token",
          refresh_token: first.refresh_token,
          client_id: CLIENT_ID,
        }),
      ),
    );
    expect(response.status).toBe(200);
    const next = await readJson(response);
    expect(typeof next.access_token).toBe("string");
    const { payload } = await jose.jwtVerify(next.access_token, await verifierFor(issuer), {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    expect(payload.email).toBe("dev@localhost");
  });

  it("stamps token_use so access and refresh tokens are distinguishable", async () => {
    const issuer = makeIssuer();
    const tokens = await exchange(issuer);
    const verify = await verifierFor(issuer);
    const { payload: access } = await jose.jwtVerify(tokens.access_token, verify, {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    const { payload: refresh } = await jose.jwtVerify(tokens.refresh_token, verify, {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    expect(access.token_use).toBe("access");
    expect(refresh.token_use).toBe("refresh");
  });

  it("rejects an access token presented at the refresh_token grant", async () => {
    const issuer = makeIssuer();
    const tokens = await exchange(issuer);
    const response = expectResponse(
      await issuer.handle(
        tokenRequest({
          grant_type: "refresh_token",
          refresh_token: tokens.access_token,
          client_id: CLIENT_ID,
        }),
      ),
    );
    await expectOAuthError(response, "invalid_grant");
  });

  it("rejects a refresh token presented to userinfo", async () => {
    const issuer = makeIssuer();
    const tokens = await exchange(issuer);
    const response = expectResponse(
      await issuer.handle(
        new Request(`${ISSUER_URL}/userinfo`, {
          headers: { authorization: `Bearer ${tokens.refresh_token}` },
        }),
      ),
    );
    expect(response.status).toBe(401);
  });

  it("generates a fresh signing key per issuer instance", async () => {
    const first = await makeIssuer().jwks();
    const second = await makeIssuer().jwks();
    expect(first.keys[0].kid).not.toBe(second.keys[0].kid);
  });

  it("redeems a code at a second instance that shares the store", async () => {
    const store = createMemoryLocalOidcStore();
    const first = makeIssuer({ store });
    const second = makeIssuer({ store });
    const code = await authorizeCode(first);

    const response = await exchangeCode(second, code);
    expect(response.status).toBe(200);
    const tokens = await readJson(response);
    // Both instances sign with the store's key, so either one's JWKS verifies.
    const { payload } = await jose.jwtVerify(tokens.id_token, await verifierFor(first), {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    expect(payload.email).toBe("dev@localhost");
    expect((await first.jwks()).keys[0].kid).toBe((await second.jwks()).keys[0].kid);
  });

  it("rejects a second redemption of a shared code at either instance", async () => {
    const store = createMemoryLocalOidcStore();
    const first = makeIssuer({ store });
    const second = makeIssuer({ store });
    const code = await authorizeCode(first);

    const [a, b] = await Promise.all([exchangeCode(first, code), exchangeCode(second, code)]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    await expectOAuthError(a.status === 400 ? a : b, "invalid_grant");
    await expectOAuthError(await exchangeCode(first, code), "invalid_grant");
  });

  it("does not redeem a code at an instance with its own store", async () => {
    const code = await authorizeCode(makeIssuer());
    await expectOAuthError(await exchangeCode(makeIssuer(), code), "invalid_grant");
  });

  it("signs with the key a shared store returns, generating only when it has none", async () => {
    let generated = 0;
    const memory = createMemoryLocalOidcStore();
    const store: LocalOidcStore = {
      ...memory,
      signingKey: (generate) =>
        memory.signingKey(() => {
          generated++;
          return generate();
        }),
    };
    // Concurrent first callers may each generate, but the first key saved wins.
    const [a, b] = await Promise.all([makeIssuer({ store }).jwks(), makeIssuer({ store }).jwks()]);
    expect(a.keys[0].kid).toBe(b.keys[0].kid);
    expect(a.keys[0].d).toBeUndefined();
    const afterFirst = generated;
    expect(afterFirst).toBeGreaterThanOrEqual(1);
    const c = await makeIssuer({ store }).jwks();
    expect(c.keys[0].kid).toBe(a.keys[0].kid);
    expect(generated).toBe(afterFirst);
  });

  it("does not let a hung key generation block a later caller of the memory store", async () => {
    const store = createMemoryLocalOidcStore();
    const hung = store.signingKey(() => new Promise(() => {}));
    let hungSettled = false;
    void hung.then(() => (hungSettled = true));
    const { privateKey } = await jose.generateKeyPair("RS256", { extractable: true });
    const jwk = await jose.exportJWK(privateKey);
    // The later caller runs its own generation instead of awaiting the hung one.
    expect(await store.signingKey(async () => jwk)).toBe(jwk);
    expect(hungSettled).toBe(false);
    // The settled key is cached for every later caller.
    expect(
      await store.signingKey(async () => {
        throw new Error("a saved key must not regenerate");
      }),
    ).toBe(jwk);
  });

  it("does not cache a failed key generation in the memory store", async () => {
    const store = createMemoryLocalOidcStore();
    await expect(
      store.signingKey(async () => {
        throw new Error("generation failed");
      }),
    ).rejects.toThrow("generation failed");
    const { privateKey } = await jose.generateKeyPair("RS256", { extractable: true });
    const jwk = await jose.exportJWK(privateKey);
    expect(await store.signingKey(async () => jwk)).toBe(jwk);
  });

  it("keeps the first saved key when concurrent generations settle out of order", async () => {
    const store = createMemoryLocalOidcStore();
    let releaseSlow!: (jwk: jose.JWK) => void;
    const slow = store.signingKey(() => new Promise((resolve) => (releaseSlow = resolve)));
    const fastKey = { kty: "RSA", n: "fast", e: "AQAB" };
    expect(await store.signingKey(async () => fastKey)).toBe(fastKey);
    releaseSlow({ kty: "RSA", n: "slow", e: "AQAB" });
    expect(await slow).toBe(fastKey);
  });

  it("rejects a non-loopback redirect_uri at authorize", async () => {
    const issuer = makeIssuer();
    const url = new URL(`${ISSUER_URL}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", "https://evil.example.com/callback");
    const response = expectResponse(await issuer.handle(new Request(url)));
    expect(response.status).toBe(400);
  });

  it("rejects an unknown client_id at authorize", async () => {
    const issuer = makeIssuer();
    const url = new URL(`${ISSUER_URL}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", "someone-else");
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    const response = expectResponse(await issuer.handle(new Request(url)));
    expect(response.status).toBe(400);
  });

  describe("the accounts page", () => {
    const users = [
      { email: "first@localhost", givenName: "First", familyName: "<One>" },
      { email: "second@localhost", givenName: "Second" },
    ];
    const authorize = () => {
      const url = new URL(`${ISSUER_URL}/authorize`);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", CLIENT_ID);
      url.searchParams.set("redirect_uri", REDIRECT_URI);
      return url;
    };
    const grantedEmail = async (issuer: ReturnType<typeof makeIssuer>, request: Request) => {
      const granted = expectResponse(await issuer.handle(request));
      const code = new URL(granted.headers.get("location") ?? "").searchParams.get("code");
      const token = expectResponse(
        await issuer.handle(
          tokenRequest({
            grant_type: "authorization_code",
            code: code ?? "",
            client_id: CLIENT_ID,
            redirect_uri: REDIRECT_URI,
          }),
        ),
      );
      const body = (await token.json()) as { access_token: string };
      return jose.decodeJwt(body.access_token).email;
    };

    it("lists every dev user, escaped, and marks the one this browser signs in as", async () => {
      const issuer = makeIssuer({ users });
      const page = expectResponse(
        await issuer.handle(new Request(`${ISSUER_URL}/accounts?next=/api/auth/login`)),
      );
      expect(page.headers.get("content-type")).toContain("text/html");
      const html = await page.text();
      expect(html).toContain("First &lt;One&gt;");
      expect(html).toContain(
        'href="accounts/choose?email=second%40localhost&amp;next=%2Fapi%2Fauth%2Flogin"',
      );
      // No choice yet: the default is current.
      expect(html).toMatch(/email=first%40localhost[^>]*aria-current="true"/);
      expect(html).not.toMatch(/email=second%40localhost[^>]*aria-current/);
    });

    it("remembers a choice in a cookie, which later sign-ins use", async () => {
      const issuer = makeIssuer({ users });
      const chosen = expectResponse(
        await issuer.handle(
          new Request(`${ISSUER_URL}/accounts/choose?email=SECOND@localhost&next=/api/auth/login`),
        ),
      );
      expect(chosen.status).toBe(302);
      expect(chosen.headers.get("location")).toBe("/api/auth/login");
      const cookie = (chosen.headers.get("set-cookie") ?? "").split(";")[0];
      expect(cookie).toBe("local_oidc_account_9911=second%40localhost");

      expect(await grantedEmail(issuer, new Request(authorize()))).toBe("first@localhost");
      const withCookie = { headers: { cookie: `other=1; ${cookie}` } };
      expect(await grantedEmail(issuer, new Request(authorize(), withCookie))).toBe(
        "second@localhost",
      );
      // A login_hint on the request wins over the browser's choice.
      const hinted = authorize();
      hinted.searchParams.set("login_hint", "first@localhost");
      expect(await grantedEmail(issuer, new Request(hinted, withCookie))).toBe("first@localhost");
      const page = expectResponse(
        await issuer.handle(new Request(`${ISSUER_URL}/accounts`, withCookie)),
      );
      expect(await page.text()).toMatch(/email=second%40localhost[^>]*aria-current="true"/);
    });

    it("refuses an unknown user, and never redirects off this origin", async () => {
      const issuer = makeIssuer({ users });
      const unknown = expectResponse(
        await issuer.handle(new Request(`${ISSUER_URL}/accounts/choose?email=nobody@localhost`)),
      );
      expect(unknown.status).toBe(400);
      expect(unknown.headers.get("set-cookie")).toBeNull();
      for (const next of ["https://example.com/", "//example.com/", "/\\example.com", "login"]) {
        const chosen = expectResponse(
          await issuer.handle(
            new Request(
              `${ISSUER_URL}/accounts/choose?email=second@localhost&next=${encodeURIComponent(next)}`,
            ),
          ),
        );
        expect(chosen.headers.get("location")).toBe("../accounts");
      }
      // A request a page on another site made chooses nothing.
      for (const site of ["cross-site", "same-site", "none"]) {
        const foreign = expectResponse(
          await issuer.handle(
            new Request(`${ISSUER_URL}/accounts/choose?email=second@localhost`, {
              headers: { "sec-fetch-site": site },
            }),
          ),
        );
        expect(foreign.status).toBe(403);
        expect(foreign.headers.get("set-cookie")).toBeNull();
      }
      const own = expectResponse(
        await issuer.handle(
          new Request(`${ISSUER_URL}/accounts/choose?email=second@localhost`, {
            headers: { "sec-fetch-site": "same-origin" },
          }),
        ),
      );
      expect(own.status).toBe(302);
      // A choice made on another port's server is not this server's.
      const otherPort = { headers: { cookie: "local_oidc_account_9894=second%40localhost" } };
      expect(await grantedEmail(issuer, new Request(authorize(), otherPort))).toBe(
        "first@localhost",
      );
      // A cookie that names nobody falls back to the default user.
      const stale = { headers: { cookie: "local_oidc_account_9911=gone%40localhost" } };
      expect(await grantedEmail(issuer, new Request(authorize(), stale))).toBe("first@localhost");
    });
  });

  it("selects a configured user by login_hint", async () => {
    const issuer = makeIssuer({
      users: [{ email: "first@localhost" }, { email: "second@localhost", givenName: "Second" }],
    });
    const url = new URL(`${ISSUER_URL}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("login_hint", "second@localhost");
    const authorizeResponse = expectResponse(await issuer.handle(new Request(url)));
    const code = new URL(authorizeResponse.headers.get("location") ?? "").searchParams.get("code");

    const tokenResponse = expectResponse(
      await issuer.handle(
        tokenRequest({
          grant_type: "authorization_code",
          code: code ?? "",
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
        }),
      ),
    );
    const tokens = await readJson(tokenResponse);
    const { payload } = await jose.jwtVerify(tokens.access_token, await verifierFor(issuer), {
      issuer: ISSUER_URL,
      audience: CLIENT_ID,
    });
    expect(payload.email).toBe("second@localhost");
  });
});
