import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY,
  NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
  OidcHttpError,
  OidcNetworkError,
  OidcTimeoutError,
  beginOidcLogin,
  buildOidcAuthorizationUrl,
  completeOidcRedirect,
  normalizeOidcAuthConfig,
  oidcDiscoveryUrl,
  peekOidcReturnUrl,
  readStoredOidcToken,
  refreshStoredOidcToken,
  storedOidcTokenNeedsRefresh,
  type CloudOidcAuthConfig,
  type CloudOidcRequestState,
  type CloudOidcStorage,
} from "../viewer/oidc-auth.ts";

const authConfig: CloudOidcAuthConfig = {
  issuer: "https://auth.stage.anaconda.com/api/auth",
  clientId: "client-id",
  redirectUri: "https://notebooks.example.com/oidc",
  scope: "openid email profile offline_access",
};

describe("cloud OIDC browser auth", () => {
  it("normalizes complete runtime OIDC config", () => {
    assert.deepEqual(
      normalizeOidcAuthConfig({
        issuer: " https://auth.stage.anaconda.com/api/auth ",
        clientId: " client-id ",
        providerLabel: " Anaconda ",
        redirectUri: " https://notebooks.example.com/oidc ",
      }),
      {
        issuer: "https://auth.stage.anaconda.com/api/auth",
        clientId: "client-id",
        providerLabel: "Anaconda",
        redirectUri: "https://notebooks.example.com/oidc",
        scope: "openid email profile offline_access",
      },
    );
    assert.equal(normalizeOidcAuthConfig({ issuer: authConfig.issuer }), null);
  });

  it("retains the server flow while leaving the browser default unchanged", () => {
    assert.equal(normalizeOidcAuthConfig({ ...authConfig, flow: "server" })?.flow, "server");
    assert.equal(normalizeOidcAuthConfig(authConfig)?.flow, undefined);
  });

  it("starts server login without reading storage, writing tokens, or contacting the provider", async () => {
    const fail = () => {
      assert.fail("server login must not access browser token storage or fetch the provider");
    };
    const url = await beginOidcLogin(
      { ...authConfig, flow: "server" },
      {
        currentUrl: "https://notebooks.example.com/n/demo/Notebook?mode=edit#cell-123",
        storage: { getItem: fail, setItem: fail, removeItem: fail },
        fetchImpl: fail,
      },
    );
    assert.equal(url.origin, "https://notebooks.example.com");
    assert.equal(url.pathname, "/api/auth/oidc/login");
    assert.equal(url.searchParams.get("return_to"), "/n/demo/Notebook?mode=edit#cell-123");
    assert.deepEqual([...url.searchParams.keys()], ["return_to"]);
  });

  it("rejects off-origin and protocol-relative server-login return destinations", async () => {
    for (const currentUrl of [
      "https://other.test/n/demo",
      "//other.test/n/demo",
      "https://notebooks.example.com//other.test/n/demo",
      "https://notebooks.example.com/\\\\other.test/n/demo",
      "javascript:alert(1)",
    ]) {
      const url = await beginOidcLogin(
        { ...authConfig, flow: "server" },
        { currentUrl, storage: new MemoryStorage() },
      );
      assert.equal(url.origin, "https://notebooks.example.com");
      assert.equal(url.searchParams.get("return_to"), "/", currentUrl);
    }
  });

  it("rejects browser callback exchange and refresh for server OIDC sessions", async () => {
    const fail = () => {
      assert.fail("server sessions must not access browser token storage or provider endpoints");
    };
    const storage = { getItem: fail, setItem: fail, removeItem: fail };
    const config = { ...authConfig, flow: "server" as const };
    await assert.rejects(
      completeOidcRedirect(config, {
        callbackUrl: "https://notebooks.example.com/oidc?code=code&state=state",
        storage,
        fetchImpl: fail,
      }),
      /must be completed by the server/,
    );
    await assert.rejects(
      refreshStoredOidcToken(config, { storage, fetchImpl: fail }),
      /do not use browser token refresh/,
    );
  });

  it("builds the provider discovery URL under the issuer path", () => {
    assert.equal(
      oidcDiscoveryUrl("https://auth.stage.anaconda.com/api/auth/"),
      "https://auth.stage.anaconda.com/api/auth/.well-known/openid-configuration",
    );
  });

  it("builds an Authorization Code + PKCE login URL", () => {
    const requestState: CloudOidcRequestState = {
      challenge: "challenge",
      verifier: "verifier",
      state: "state-123",
      returnUrl: "https://notebooks.example.com/n/demo/example",
    };

    const url = buildOidcAuthorizationUrl(
      authConfig,
      {
        authorizationEndpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
        tokenEndpoint: "https://auth.stage.anaconda.com/api/auth/token",
      },
      requestState,
    );

    assert.equal(url.searchParams.get("client_id"), "client-id");
    assert.equal(url.searchParams.get("code_challenge"), "challenge");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("redirect_uri"), "https://notebooks.example.com/oidc");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("state"), "state-123");
    assert.equal(url.searchParams.get("scope"), "openid email profile offline_access");
    assert.equal(url.searchParams.get("login_hint"), null);
  });

  it("adds login_hint to the authorize URL only when one is provided", () => {
    const requestState: CloudOidcRequestState = {
      challenge: "challenge",
      verifier: "verifier",
      state: "state-123",
      returnUrl: "https://notebooks.example.com/n/demo",
    };
    const endpoints = {
      authorizationEndpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
      tokenEndpoint: "https://auth.stage.anaconda.com/api/auth/token",
    };
    assert.equal(
      buildOidcAuthorizationUrl(
        authConfig,
        endpoints,
        requestState,
        "bob@localhost",
      ).searchParams.get("login_hint"),
      "bob@localhost",
    );
    assert.equal(
      buildOidcAuthorizationUrl(authConfig, endpoints, requestState).searchParams.get("login_hint"),
      null,
    );
  });

  it("forwards a URL login_hint to authorize only for the local dev issuer", async () => {
    const discovery = (issuerOrigin: string): typeof fetch =>
      (async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/.well-known/openid-configuration")) {
          return new Response(
            JSON.stringify({
              authorization_endpoint: `${issuerOrigin}/authorize`,
              token_endpoint: `${issuerOrigin}/token`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

    // Local dev issuer: the worker set localOidc, so the hint is forwarded and a
    // non-default dev identity can be selected.
    const devUrl = await beginOidcLogin(
      {
        issuer: "http://127.0.0.1:45626/dev/oidc",
        clientId: "local-oidc-client",
        redirectUri: "http://127.0.0.1:45626/oidc",
        scope: "openid profile email",
        localOidc: true,
      },
      {
        currentUrl: "http://127.0.0.1:45626/n?login_hint=alice@localhost",
        storage: new MemoryStorage(),
        fetchImpl: discovery("http://127.0.0.1:45626/dev/oidc"),
      },
    );
    assert.equal(devUrl.searchParams.get("login_hint"), "alice@localhost");

    // Production issuer (no localOidc marker): the URL param must NOT reach the
    // real IdP.
    const prodUrl = await beginOidcLogin(authConfig, {
      currentUrl: "https://notebooks.example.com/n?login_hint=alice@localhost",
      storage: new MemoryStorage(),
      fetchImpl: discovery("https://auth.stage.anaconda.com/api/auth"),
    });
    assert.equal(prodUrl.searchParams.get("login_hint"), null);

    // A production issuer whose URL merely CONTAINS "/dev/oidc" as a path
    // substring must still not forward: forwarding keys on the server-set
    // localOidc flag, not on parsing the issuer string.
    const lookalikeUrl = await beginOidcLogin(
      {
        issuer: "https://auth.anaconda.com/tenants/dev/oidc/api/auth",
        clientId: "client-id",
        redirectUri: "https://notebooks.example.com/oidc",
        scope: "openid profile email",
      },
      {
        currentUrl: "https://notebooks.example.com/n?login_hint=alice@localhost",
        storage: new MemoryStorage(),
        fetchImpl: discovery("https://auth.anaconda.com/tenants/dev/oidc/api/auth"),
      },
    );
    assert.equal(lookalikeUrl.searchParams.get("login_hint"), null);
  });

  it("carries the server-set localOidc dev flag through normalization", () => {
    const base = {
      issuer: authConfig.issuer,
      clientId: "client-id",
      redirectUri: "https://x/oidc",
    };
    assert.equal(
      normalizeOidcAuthConfig({ ...base, localOidc: "true" } as unknown as CloudOidcAuthConfig)
        ?.localOidc,
      true,
    );
    assert.equal(normalizeOidcAuthConfig(base)?.localOidc, undefined);
  });

  it("exchanges a valid callback for stored tokens and a same-origin return URL", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY,
      JSON.stringify({
        challenge: "challenge",
        verifier: "verifier",
        state: "state-123",
        returnUrl: "https://notebooks.example.com/n/private-demo",
      } satisfies CloudOidcRequestState),
    );
    const accessToken = jwt({
      sub: "anaconda-user-123",
      email: "alice@example.com",
      email_verified: true,
      name: "Alice",
    });
    const seenRequests: string[] = [];

    const result = await completeOidcRedirect(authConfig, {
      callbackUrl: "https://notebooks.example.com/oidc?code=code-123&state=state-123",
      storage,
      fetchImpl: async (input, init) => {
        const url = String(input);
        seenRequests.push(url);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return Response.json({
            authorization_endpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
            token_endpoint: "https://auth.stage.anaconda.com/api/auth/token",
          });
        }
        assert.equal(url, "https://auth.stage.anaconda.com/api/auth/token");
        assert.equal(init?.method, "POST");
        assert.match(String(init?.body), /grant_type=authorization_code/);
        assert.match(String(init?.body), /code=code-123/);
        assert.match(String(init?.body), /code_verifier=verifier/);
        return Response.json({
          access_token: accessToken,
          expires_in: 3600,
          refresh_token: "refresh-secret",
        });
      },
    });

    assert.deepEqual(seenRequests, [
      "https://auth.stage.anaconda.com/api/auth/.well-known/openid-configuration",
      "https://auth.stage.anaconda.com/api/auth/token",
    ]);
    assert.equal(result.returnUrl, "/n/private-demo");
    assert.equal(result.token.claims.sub, "anaconda-user-123");
    assert.equal(result.token.refreshToken, "refresh-secret");
    assert.equal(storage.getItem(NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY), null);
    assert.equal(readStoredOidcToken(storage).token?.accessToken, accessToken);
  });

  it("refreshes stored OIDC tokens before falling back to anonymous auth", async () => {
    const storage = new MemoryStorage();
    const oldAccessToken = jwt({
      sub: "anaconda-user-123",
      email: "alice@example.com",
      email_verified: true,
      name: "Alice",
    });
    const refreshedAccessToken = jwt({
      sub: "anaconda-user-123",
      email: "alice@example.com",
      email_verified: true,
      name: "Alice Updated",
    });
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: oldAccessToken,
        refreshToken: "refresh-secret",
        expiresAt: 100,
        claims: {
          sub: "anaconda-user-123",
          email: "alice@example.com",
          email_verified: true,
          name: "Alice",
        },
      }),
    );
    const seenRequests: string[] = [];

    assert.equal(storedOidcTokenNeedsRefresh(storage, 100), true);

    const token = await refreshStoredOidcToken(authConfig, {
      storage,
      nowSeconds: 200,
      fetchImpl: async (input, init) => {
        const url = String(input);
        seenRequests.push(url);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return Response.json({
            authorization_endpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
            token_endpoint: "https://auth.stage.anaconda.com/api/auth/token",
          });
        }
        assert.equal(url, "https://auth.stage.anaconda.com/api/auth/token");
        assert.equal(init?.method, "POST");
        const body = new URLSearchParams(String(init?.body));
        assert.equal(body.get("client_id"), "client-id");
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("refresh_token"), "refresh-secret");
        assert.equal(body.get("scope"), "openid email profile offline_access");
        return Response.json({
          access_token: refreshedAccessToken,
          expires_in: 300,
          refresh_token: "rotated-refresh-secret",
        });
      },
    });

    assert.deepEqual(seenRequests, [
      "https://auth.stage.anaconda.com/api/auth/.well-known/openid-configuration",
      "https://auth.stage.anaconda.com/api/auth/token",
    ]);
    assert.equal(token.accessToken, refreshedAccessToken);
    assert.equal(token.refreshToken, "rotated-refresh-secret");
    assert.equal(token.expiresAt, 500);
    assert.equal(token.claims.name, "Alice Updated");
    assert.equal(storedOidcTokenNeedsRefresh(storage, 450), true);
    assert.equal(storedOidcTokenNeedsRefresh(storage, 100), false);
    assert.equal(readStoredOidcToken(storage, 100).token?.accessToken, refreshedAccessToken);
  });

  it("carries the status through a token-refresh HTTP failure instead of a generic Error", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: jwt({ sub: "anaconda-user-123" }),
        refreshToken: "refresh-secret",
        expiresAt: 100,
        claims: { sub: "anaconda-user-123" },
      }),
    );

    await assert.rejects(
      () =>
        refreshStoredOidcToken(authConfig, {
          storage,
          nowSeconds: 200,
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith("/.well-known/openid-configuration")) {
              return discoveryResponse();
            }
            return new Response("service unavailable", { status: 503 });
          },
        }),
      (error) => {
        assert.ok(error instanceof OidcHttpError);
        assert.equal(error.status, 503);
        assert.equal(error.phase, "token-exchange");
        return true;
      },
    );
  });

  it("reclassifies a dropped connection while reading the token response body as a network failure", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: jwt({ sub: "anaconda-user-123" }),
        refreshToken: "refresh-secret",
        expiresAt: 100,
        claims: { sub: "anaconda-user-123" },
      }),
    );

    await assert.rejects(
      () =>
        refreshStoredOidcToken(authConfig, {
          storage,
          nowSeconds: 200,
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith("/.well-known/openid-configuration")) {
              return discoveryResponse();
            }
            // A response that resolved (status 200, headers present) but whose
            // body stream drops mid-read - indistinguishable to the caller
            // from never getting a response, per `readOidcJsonBody`.
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new TypeError("terminated"));
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        }),
      (error) => {
        assert.ok(error instanceof OidcNetworkError);
        assert.equal(error.phase, "token-exchange");
        return true;
      },
    );
  });

  it("treats expired non-refreshable OIDC tokens as unusable without invalidating auth", () => {
    const storage = new MemoryStorage();
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: jwt({ sub: "anaconda-user-expired", name: "Expired User" }),
        refreshToken: null,
        expiresAt: 100,
        claims: { sub: "anaconda-user-expired", name: "Expired User" },
      }),
    );

    const stored = readStoredOidcToken(storage, 200);

    assert.equal(stored.token, null);
    assert.equal(stored.problem, null);
    assert.equal(stored.expired, true);
    assert.equal(stored.expiredClaims?.name, "Expired User");
    assert.equal(storedOidcTokenNeedsRefresh(storage, 200), false);
  });

  it("coalesces concurrent refreshes for the same stored OIDC session", async () => {
    const storage = new MemoryStorage();
    const refreshedAccessToken = jwt({ sub: "anaconda-user-123", name: "Alice Refreshed" });
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: jwt({ sub: "anaconda-user-123", name: "Alice" }),
        refreshToken: "refresh-secret",
        expiresAt: 100,
        claims: { sub: "anaconda-user-123", name: "Alice" },
      }),
    );
    let discoveryRequests = 0;
    let tokenRequests = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) {
        discoveryRequests += 1;
        return Response.json({
          authorization_endpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
          token_endpoint: "https://auth.stage.anaconda.com/api/auth/token",
        });
      }
      tokenRequests += 1;
      return Response.json({
        access_token: refreshedAccessToken,
        expires_in: 300,
      });
    };

    const [first, second] = await Promise.all([
      refreshStoredOidcToken(authConfig, { storage, fetchImpl, nowSeconds: 200 }),
      refreshStoredOidcToken(authConfig, { storage, fetchImpl, nowSeconds: 200 }),
    ]);

    assert.equal(first.accessToken, refreshedAccessToken);
    assert.equal(second.accessToken, refreshedAccessToken);
    assert.equal(discoveryRequests, 1);
    assert.equal(tokenRequests, 1);
  });

  it("preserves refresh token and profile claims when refresh responses omit them", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: jwt({
          sub: "anaconda-user-123",
          email: "alice@example.com",
          given_name: "Alice",
          name: "Alice Example",
        }),
        refreshToken: "refresh-secret",
        expiresAt: 100,
        claims: {
          sub: "anaconda-user-123",
          email: "alice@example.com",
          email_verified: true,
          given_name: "Alice",
          name: "Alice Example",
        },
      }),
    );

    const token = await refreshStoredOidcToken(authConfig, {
      storage,
      nowSeconds: 200,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return Response.json({
            authorization_endpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
            token_endpoint: "https://auth.stage.anaconda.com/api/auth/token",
          });
        }
        return Response.json({
          access_token: jwt({ sub: "anaconda-user-123" }),
          expires_in: 300,
        });
      },
    });

    assert.equal(token.refreshToken, "refresh-secret");
    assert.equal(token.claims.email, "alice@example.com");
    assert.equal(token.claims.given_name, "Alice");
    assert.equal(token.claims.name, "Alice Example");
  });

  it("rejects refresh responses for a different subject without replacing stored tokens", async () => {
    const storage = new MemoryStorage();
    const oldAccessToken = jwt({ sub: "anaconda-user-123", name: "Alice" });
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY,
      JSON.stringify({
        accessToken: oldAccessToken,
        refreshToken: "refresh-secret",
        expiresAt: 100,
        claims: { sub: "anaconda-user-123", name: "Alice" },
      }),
    );

    await assert.rejects(
      () =>
        refreshStoredOidcToken(authConfig, {
          storage,
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith("/.well-known/openid-configuration")) {
              return Response.json({
                authorization_endpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
                token_endpoint: "https://auth.stage.anaconda.com/api/auth/token",
              });
            }
            return Response.json({
              access_token: jwt({ sub: "anaconda-user-456" }),
              expires_in: 300,
            });
          },
        }),
      /different subject/,
    );

    assert.equal(readStoredOidcToken(storage, 0).token?.accessToken, oldAccessToken);
  });

  it("rejects callback state mismatches without storing token material", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY,
      JSON.stringify({
        challenge: "challenge",
        verifier: "verifier",
        state: "state-123",
        returnUrl: "https://notebooks.example.com/n/private-demo",
      } satisfies CloudOidcRequestState),
    );

    await assert.rejects(
      () =>
        completeOidcRedirect(authConfig, {
          callbackUrl: "https://notebooks.example.com/oidc?code=code-123&state=wrong",
          storage,
          fetchImpl: async () => {
            throw new Error("fetch should not be called");
          },
        }),
      /state does not match/,
    );
    assert.equal(storage.getItem(NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY), null);
  });

  it("times out stalled discovery without storing token material", async () => {
    const storage = storageWithRequestState();
    const seenSignals: AbortSignal[] = [];

    await assert.rejects(
      () =>
        completeOidcRedirect(authConfig, {
          callbackUrl: "https://notebooks.example.com/oidc?code=code-123&state=state-123",
          storage,
          fetchImpl: stalledFetch(seenSignals),
          timeoutSignal: microtaskTimeoutSignal,
        }),
      (error) => {
        assert.ok(error instanceof OidcTimeoutError);
        assert.equal(error.phase, "discovery");
        return true;
      },
    );

    assert.equal(storage.getItem(NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY), null);
    assert.equal(seenSignals.length, 1);
  });

  it("times out stalled token exchanges while keeping the request state retryable", async () => {
    const storage = storageWithRequestState();
    const seenSignals: AbortSignal[] = [];

    await assert.rejects(
      () =>
        completeOidcRedirect(authConfig, {
          callbackUrl: "https://notebooks.example.com/oidc?code=code-123&state=state-123",
          storage,
          fetchImpl: async (input, init) => {
            seenSignals.push(init?.signal as AbortSignal);
            const url = String(input);
            if (url.endsWith("/.well-known/openid-configuration")) {
              return discoveryResponse();
            }
            return waitForAbort(init?.signal);
          },
          timeoutSignal: microtaskTimeoutSignal,
        }),
      (error) => {
        assert.ok(error instanceof OidcTimeoutError);
        assert.equal(error.phase, "token-exchange");
        return true;
      },
    );

    assert.equal(storage.getItem(NOTEBOOK_CLOUD_OIDC_TOKEN_STORAGE_KEY), null);
    assert.notEqual(storage.getItem(NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY), null);
    assert.equal(seenSignals.length, 2);
  });

  it("passes timeout signals to both discovery and token fetches", async () => {
    const storage = storageWithRequestState();
    const accessToken = jwt({ sub: "anaconda-user-123", name: "Alice" });
    const seenSignals: unknown[] = [];

    await completeOidcRedirect(authConfig, {
      callbackUrl: "https://notebooks.example.com/oidc?code=code-123&state=state-123",
      storage,
      fetchImpl: async (input, init) => {
        seenSignals.push(init?.signal);
        const url = String(input);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return discoveryResponse();
        }
        return Response.json({
          access_token: accessToken,
          expires_in: 3600,
        });
      },
      timeoutSignal: stableTimeoutSignal,
    });

    assert.equal(seenSignals.length, 2);
    assert.ok(seenSignals.every((signal) => signal instanceof AbortSignal));
  });

  it("times out login-start discovery before storing a PKCE request", async () => {
    const storage = new MemoryStorage();
    const seenSignals: AbortSignal[] = [];

    await assert.rejects(
      () =>
        beginOidcLogin(authConfig, {
          currentUrl: "https://notebooks.example.com/n/private-demo",
          storage,
          fetchImpl: stalledFetch(seenSignals),
          timeoutSignal: microtaskTimeoutSignal,
        }),
      (error) => {
        assert.ok(error instanceof OidcTimeoutError);
        assert.equal(error.phase, "discovery");
        return true;
      },
    );

    assert.equal(storage.getItem(NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY), null);
    assert.equal(seenSignals.length, 1);
  });

  it("peeks the stored OIDC return URL only from a valid request state", () => {
    const storage = new MemoryStorage();

    assert.equal(peekOidcReturnUrl(storage), null);

    storage.setItem(NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY, "{not json");
    assert.equal(peekOidcReturnUrl(storage), null);

    storage.setItem(
      NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY,
      JSON.stringify({
        challenge: "challenge",
        verifier: "verifier",
        state: "state-123",
        returnUrl: "https://notebooks.example.com/n/private-demo",
      } satisfies CloudOidcRequestState),
    );
    assert.equal(peekOidcReturnUrl(storage), "https://notebooks.example.com/n/private-demo");
  });
});

class MemoryStorage implements CloudOidcStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

function jwt(payload: Record<string, unknown>): string {
  return `${base64UrlJson({ alg: "none" })}.${base64UrlJson(payload)}.signature`;
}

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function storageWithRequestState(): MemoryStorage {
  const storage = new MemoryStorage();
  storage.setItem(
    NOTEBOOK_CLOUD_OIDC_REQUEST_STORAGE_KEY,
    JSON.stringify({
      challenge: "challenge",
      verifier: "verifier",
      state: "state-123",
      returnUrl: "https://notebooks.example.com/n/private-demo",
    } satisfies CloudOidcRequestState),
  );
  return storage;
}

function discoveryResponse(): Response {
  return Response.json({
    authorization_endpoint: "https://auth.stage.anaconda.com/api/auth/authorize",
    token_endpoint: "https://auth.stage.anaconda.com/api/auth/token",
  });
}

function stalledFetch(seenSignals: AbortSignal[]): typeof fetch {
  return async (_input, init) => {
    seenSignals.push(init?.signal as AbortSignal);
    return waitForAbort(init?.signal);
  };
}

function waitForAbort(signal: AbortSignal | null | undefined): Promise<Response> {
  assert.ok(signal);
  return new Promise<Response>((_resolve, reject) => {
    const rejectTimeout = () => reject(new DOMException("The request timed out.", "TimeoutError"));
    if (signal.aborted) {
      rejectTimeout();
      return;
    }
    signal.addEventListener("abort", rejectTimeout, { once: true });
  });
}

function microtaskTimeoutSignal(): AbortSignal {
  const controller = new AbortController();
  queueMicrotask(() => controller.abort(new DOMException("Timed out.", "TimeoutError")));
  return controller.signal;
}

function stableTimeoutSignal(): AbortSignal {
  return new AbortController().signal;
}
