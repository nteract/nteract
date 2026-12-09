import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BEARER_AUTH_TOKEN_PROTOCOL_PREFIX,
  AuthError,
  DEV_AUTH_TOKEN_PROTOCOL_PREFIX,
  NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL,
  allowsBlobUpload,
  allowsExecutionRequestSubmit,
  authenticateAnonymousViewer,
  authenticateDevRequest,
  authenticateRequest,
  authenticateRequestWithProviders,
  isAnonymousViewer,
  parseActorLabel,
  parseScope,
  principalForDevUser,
  readTrustedIdentity,
  rewriteActorLabelPrincipal,
  stampTrustedIdentity,
  validateOperator,
  validatePrincipal,
  verifyOidcIdToken,
} from "../src/identity.ts";
import { base64Url, oidcTokenFixture } from "./oidc-jwt-fixture.ts";

describe("OIDC ID token verification", () => {
  const now = Math.floor(Date.now() / 1000);
  const nonce = "server-login-nonce";
  const subject = "alice";
  const claims = { iat: now, exp: now + 300, nonce };

  it("verifies login claims without accepting arbitrary profile fields", async () => {
    const fixture = await oidcTokenFixture({
      subject,
      extraPayload: {
        ...claims,
        name: "Alice",
        email: "alice@example.com",
        email_verified: true,
        picture: { unsafe: "not a URL string" },
        custom: "not exposed",
      },
    });
    const result = await verifyOidcIdToken(fixture.env, fixture.token, { nonce, nowSeconds: now });
    assert.deepEqual(result, {
      iss: fixture.env.NOTEBOOK_CLOUD_OIDC_ISSUER,
      aud: fixture.env.NOTEBOOK_CLOUD_OIDC_CLIENT_ID,
      sub: subject,
      ...claims,
      name: "Alice",
      email: "alice@example.com",
      email_verified: true,
    });
  });

  it("passes through only the extension claims the caller names, and only as strings", async () => {
    const fixture = await oidcTokenFixture({
      subject,
      extraPayload: { ...claims, oid: " org-1 ", custom: "not exposed", sub2: "x" },
    });
    const named = await verifyOidcIdToken(fixture.env, fixture.token, {
      nonce,
      nowSeconds: now,
      extensionClaims: ["oid", "absent"],
    });
    assert.deepEqual(named.extensionClaims, { oid: " org-1 " });
    assert.equal("custom" in named, false);
    assert.equal("absent" in named, false);
    assert.equal(named.iss, fixture.env.NOTEBOOK_CLOUD_OIDC_ISSUER);
    const typed = await oidcTokenFixture({ subject, extraPayload: { ...claims, oid: { a: 1 } } });
    const rejected = await verifyOidcIdToken(typed.env, typed.token, {
      nonce,
      nowSeconds: now,
      extensionClaims: ["oid"],
    });
    assert.deepEqual(rejected.extensionClaims, {});
  });

  it("requires the client audience independently of accepted resource audiences", async () => {
    const fixture = await oidcTokenFixture({
      subject,
      audience: "resource-api",
      extraPayload: claims,
    });
    await assert.rejects(
      verifyOidcIdToken(
        { ...fixture.env, NOTEBOOK_CLOUD_OIDC_AUDIENCE: "resource-api" },
        fixture.token,
        { nonce, nowSeconds: now },
      ),
      /ID token audience is invalid/,
    );
  });

  it("rejects invalid signatures, issuers, authorized parties and token roles", async () => {
    const invalid = [
      { excludeMatchingKey: true },
      { tokenIssuer: "https://other-issuer.example" },
      { authorizedParty: "other-client" },
      { audience: ["notebook-cloud-oidc-client", "resource-api"] },
      { extraPayload: { ...claims, token_use: "access" } },
      { extraPayload: { ...claims, token_use: "refresh" } },
    ];
    for (const options of invalid) {
      const fixture = await oidcTokenFixture({ subject, extraPayload: claims, ...options });
      await assert.rejects(
        verifyOidcIdToken(fixture.env, fixture.token, { nonce, nowSeconds: now }),
        AuthError,
      );
    }
    const fixture = await oidcTokenFixture({
      subject,
      audience: ["notebook-cloud-oidc-client", "resource-api"],
      authorizedParty: "notebook-cloud-oidc-client",
      extraPayload: claims,
    });
    assert.equal((await verifyOidcIdToken(fixture.env, fixture.token, { nonce })).sub, subject);
  });

  it("rejects missing, expired, future, malformed and inconsistent timestamps", async () => {
    for (const invalid of [
      { iat: undefined },
      { iat: "123" },
      { iat: now + 61 },
      { iat: -1 },
      { exp: now - 61 },
      { exp: "123" },
      { exp: now - 1, iat: now },
      { nbf: "123" },
      { nbf: now + 61 },
    ]) {
      const fixture = await oidcTokenFixture({ subject, extraPayload: { ...claims, ...invalid } });
      await assert.rejects(
        verifyOidcIdToken(fixture.env, fixture.token, { nonce, nowSeconds: now }),
        AuthError,
      );
    }
  });

  it("requires initial nonce and checks any nonce returned on refresh", async () => {
    for (const returnedNonce of [undefined, "wrong", 123]) {
      const fixture = await oidcTokenFixture({
        subject,
        extraPayload: { ...claims, nonce: returnedNonce },
      });
      await assert.rejects(verifyOidcIdToken(fixture.env, fixture.token, { nonce }), /nonce/);
      if (returnedNonce !== undefined) {
        await assert.rejects(
          verifyOidcIdToken(fixture.env, fixture.token, {
            nonce,
            allowMissingNonce: true,
            subject,
          }),
          /nonce/,
        );
      } else {
        assert.equal(
          (
            await verifyOidcIdToken(fixture.env, fixture.token, {
              nonce,
              allowMissingNonce: true,
              subject,
            })
          ).sub,
          subject,
        );
      }
    }
    const fixture = await oidcTokenFixture({ subject, extraPayload: claims });
    await assert.rejects(verifyOidcIdToken(fixture.env, fixture.token), /nonce/);
    assert.equal(
      (
        await verifyOidcIdToken(fixture.env, fixture.token, {
          nonce,
          allowMissingNonce: true,
          subject,
        })
      ).sub,
      subject,
    );
    await assert.rejects(
      verifyOidcIdToken(fixture.env, fixture.token, { nonce, subject: "different-user" }),
      /subject/,
    );
  });

  it("rejects absent, blank and non-string subjects", async () => {
    for (const invalidSubject of [undefined, " ", 123]) {
      const fixture = await oidcTokenFixture({ extraPayload: { ...claims, sub: invalidSubject } });
      await assert.rejects(verifyOidcIdToken(fixture.env, fixture.token, { nonce }), /subject/);
    }
  });
});

describe("dev identity", () => {
  it("uses explicit anonymous viewer auth when no dev credential is presented", () => {
    const identity = authenticateRequest(
      new Request("https://cloud.test/n/demo/sync?viewer_session=session/a"),
    );

    assert.deepEqual(identity, {
      principal: "anonymous:session%2Fa",
      operator: "browser:session%2Fa",
      actorLabel: "anonymous:session%2Fa/browser:session%2Fa",
      scope: "viewer",
      metadata: {
        provider: "anonymous",
        transport: "anonymous",
        principalNamespace: "anonymous",
        displayName: "Anonymous",
      },
    });
    assert.equal(isAnonymousViewer(identity), true);
  });

  it("keeps dev auth explicit instead of treating anonymous viewers as system actors", () => {
    const anonymous = authenticateAnonymousViewer(
      new Request("https://cloud.test/n/demo/sync?viewer_session=anon-1"),
    );
    const dev = authenticateRequest(
      new Request("http://localhost:8787/n/demo/sync?user=anonymous&operator=desktop:a"),
      { DEPLOYMENT_ENV: "development" },
    );

    assert.equal(anonymous.principal, "anonymous:anon-1");
    assert.equal(dev.principal, "user:dev:anonymous");
    assert.equal(anonymous.principal.startsWith("system"), false);
  });

  it("does not treat a bare scope parameter as dev authentication", () => {
    const identity = authenticateRequest(
      new Request("https://cloud.test/n/demo/sync?scope=viewer&viewer_session=anon-scope"),
      { DEPLOYMENT_ENV: "prototype" },
    );

    assert.equal(identity.actorLabel, "anonymous:anon-scope/browser:anon-scope");
    assert.equal(identity.scope, "viewer");
  });

  it("maps X-User and X-Operator into a layered actor label", () => {
    const request = new Request("https://cloud.test/n/demo/sync", {
      headers: {
        "X-User": "kyle@example.com",
        "X-Operator": "desktop:test-session",
        "X-Scope": "editor",
      },
    });

    const identity = authenticateDevRequest(request);

    assert.deepEqual(identity, {
      principal: "user:dev:kyle%40example.com",
      operator: "desktop:test-session",
      actorLabel: "user:dev:kyle%40example.com/desktop:test-session",
      scope: "editor",
      metadata: {
        provider: "dev",
        transport: "loopback-dev",
        principalNamespace: "user:dev",
        displayName: "kyle@example.com",
      },
    });
  });

  it("supports browser query params for the local viewer harness", () => {
    const request = new Request(
      "http://localhost:8787/n/demo/sync?user=alice&operator=agent:codex:s1&scope=owner",
    );

    const identity = authenticateRequest(request, { DEPLOYMENT_ENV: "prototype" });

    assert.equal(identity.actorLabel, "user:dev:alice/agent:codex:s1");
    assert.equal(identity.scope, "owner");
  });

  it("rejects remote dev credentials unless the prototype admin token is presented out of band", () => {
    const request = new Request(
      "https://cloud.test/n/demo/sync?user=alice&operator=desktop:a&scope=owner",
    );

    assert.throws(
      () => authenticateRequest(request, { DEPLOYMENT_ENV: "prototype" }),
      (error) => error instanceof AuthError && error.status === 401,
    );

    assert.throws(
      () => authenticateRequest(request, { DEPLOYMENT_ENV: "development" }),
      (error) => error instanceof AuthError && error.status === 401,
    );

    const queryToken = new Request(
      "https://cloud.test/n/demo/sync?user=alice&operator=desktop:a&scope=owner&dev_token=secret",
    );
    assert.throws(
      () =>
        authenticateRequest(queryToken, {
          DEPLOYMENT_ENV: "prototype",
          NOTEBOOK_CLOUD_DEV_TOKEN: "secret",
        }),
      (error) => error instanceof AuthError && error.status === 401,
    );

    const devProtocol = `${DEV_AUTH_TOKEN_PROTOCOL_PREFIX}${base64Url("secret")}`;
    const websocketProtocolToken = authenticateRequest(
      new Request("https://cloud.test/n/demo/sync?user=alice&operator=desktop:a&scope=owner", {
        headers: {
          "Sec-WebSocket-Protocol": `${devProtocol}, ${NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL}`,
        },
      }),
      { DEPLOYMENT_ENV: "prototype", NOTEBOOK_CLOUD_DEV_TOKEN: "secret" },
    );
    assert.equal(websocketProtocolToken.actorLabel, "user:dev:alice/desktop:a");
    assert.equal(websocketProtocolToken.scope, "owner");
    assert.equal(websocketProtocolToken.webSocketProtocol, NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL);
    const stamped = stampTrustedIdentity(
      new Request("https://cloud.test/n/demo/sync", {
        headers: {
          "Sec-WebSocket-Protocol": devProtocol,
        },
      }),
      websocketProtocolToken,
    );
    assert.equal(stamped.headers.get("Sec-WebSocket-Protocol"), NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL);
    assert.equal(readTrustedIdentity(stamped).webSocketProtocol, NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL);
  });

  it("does not let DEPLOYMENT_ENV=development bypass deployed dev auth", () => {
    const queryCredential = new Request(
      "https://cloud.test/n/demo/sync?user=alice&operator=desktop:a&scope=owner",
    );
    const headerCredential = new Request("https://cloud.test/n/demo/sync", {
      headers: {
        "X-User": "alice",
        "X-Operator": "desktop:a",
        "X-Scope": "owner",
      },
    });

    for (const request of [queryCredential, headerCredential]) {
      assert.throws(
        () => authenticateRequest(request, { DEPLOYMENT_ENV: "development" }),
        (error) => error instanceof AuthError && error.status === 401,
      );
    }
  });

  it("accepts remote dev token from headers and rejects same-prefix guesses", () => {
    const rejected = new Request("https://cloud.test/n/demo/sync?user=alice", {
      headers: {
        "X-Notebook-Cloud-Dev-Token": "secret-guess",
      },
    });
    assert.throws(
      () =>
        authenticateRequest(rejected, {
          DEPLOYMENT_ENV: "prototype",
          NOTEBOOK_CLOUD_DEV_TOKEN: "secret-token",
        }),
      (error) => error instanceof AuthError && error.status === 401,
    );

    const accepted = new Request("https://cloud.test/n/demo/sync?user=alice", {
      headers: {
        "X-Notebook-Cloud-Dev-Token": "secret-token",
      },
    });
    assert.equal(
      authenticateRequest(accepted, {
        DEPLOYMENT_ENV: "prototype",
        NOTEBOOK_CLOUD_DEV_TOKEN: "secret-token",
      }).principal,
      "user:dev:alice",
    );
  });

  it("allows dev credentials from loopback during wrangler local development", () => {
    const identity = authenticateRequest(
      new Request("http://127.0.0.1:8787/n/demo/sync?user=alice&operator=desktop:a"),
      { DEPLOYMENT_ENV: "prototype" },
    );

    assert.equal(identity.actorLabel, "user:dev:alice/desktop:a");
  });

  it("rejects loopback request headers unless local dev explicitly trusts them", () => {
    assert.throws(
      () =>
        authenticateRequest(
          new Request("https://notebooks.example.com/n/demo/sync?user=alice&operator=desktop:a", {
            headers: {
              "CF-Connecting-IP": "127.0.0.1",
            },
          }),
          { DEPLOYMENT_ENV: "prototype" },
        ),
      (error) => error instanceof AuthError && error.status === 401,
    );
  });

  it("allows dev credentials from trusted Wrangler local requests behind a custom-domain URL", () => {
    const identity = authenticateRequest(
      new Request("https://notebooks.example.com/n/demo/sync?user=alice&operator=desktop:a", {
        headers: {
          "CF-Connecting-IP": "127.0.0.1",
        },
      }),
      { DEPLOYMENT_ENV: "prototype", NOTEBOOK_CLOUD_TRUST_LOOPBACK_HEADERS: "true" },
    );

    assert.equal(identity.actorLabel, "user:dev:alice/desktop:a");
  });

  it("selects only the non-sensitive app protocol for browser localStorage auth", () => {
    const protocol = `${DEV_AUTH_TOKEN_PROTOCOL_PREFIX}${base64Url("local-dev-token")}`;
    const identity = authenticateRequest(
      new Request("http://127.0.0.1:8787/n/demo/sync?user=alice&scope=owner", {
        headers: {
          "Sec-WebSocket-Protocol": `${protocol}, ${NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL}`,
        },
      }),
      { DEPLOYMENT_ENV: "prototype" },
    );

    assert.equal(identity.principal, "user:dev:alice");
    assert.equal(identity.scope, "owner");
    assert.equal(identity.webSocketProtocol, NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL);
  });

  it("strips dev-token WebSocket subprotocols when no app protocol is offered", () => {
    const protocol = `${DEV_AUTH_TOKEN_PROTOCOL_PREFIX}${base64Url("local-dev-token")}`;
    const identity = authenticateRequest(
      new Request("http://127.0.0.1:8787/n/demo/sync?user=alice&scope=owner", {
        headers: {
          "Sec-WebSocket-Protocol": protocol,
        },
      }),
      { DEPLOYMENT_ENV: "prototype" },
    );

    assert.equal(identity.principal, "user:dev:alice");
    assert.equal(identity.webSocketProtocol, undefined);
    assert.equal(
      stampTrustedIdentity(
        new Request("http://127.0.0.1:8787/n/demo/sync", {
          headers: { "Sec-WebSocket-Protocol": protocol },
        }),
        identity,
      ).headers.has("Sec-WebSocket-Protocol"),
      false,
    );
  });

  it("defaults missing dev scope to viewer", () => {
    const identity = authenticateDevRequest(
      new Request("https://cloud.test/n/demo/sync?user=anonymous&operator=desktop:a"),
    );

    assert.equal(identity.scope, "viewer");
  });

  it("stamps and reads trusted upstream identity headers", () => {
    const request = new Request("https://cloud.test/n/demo/sync?user=alice&operator=desktop:a");
    const identity = authenticateDevRequest(request);
    const stamped = stampTrustedIdentity(request, identity);

    assert.deepEqual(readTrustedIdentity(stamped), identity);
  });

  it("sanitizes optional trusted metadata headers", () => {
    const request = new Request(
      "https://cloud.test/n/demo/sync?user=Alice%0D%0ASet-Cookie&operator=desktop:a",
    );
    const identity = authenticateDevRequest(request);
    const stamped = stampTrustedIdentity(request, identity);

    assert.equal(stamped.headers.get("x-nteract-display-name"), "Alice Set-Cookie");
    assert.equal(readTrustedIdentity(stamped).metadata.displayName, "Alice Set-Cookie");
  });

  it("rewrites presence actor principal while preserving the operator suffix", () => {
    const identity = authenticateDevRequest(
      new Request("https://cloud.test/n/demo/sync?user=alice&operator=desktop:a"),
    );

    assert.equal(
      rewriteActorLabelPrincipal("user:dev:mallory/agent:codex:s2", identity),
      "user:dev:alice/agent:codex:s2",
    );
    assert.equal(rewriteActorLabelPrincipal("desktop:b", identity), "user:dev:alice/desktop:b");
  });

  it("validates the same principal and operator shape as nteract-identity", () => {
    for (const value of ["system", "system:anonymous", "local:kylekelley", "user:anaconda:550e"]) {
      assert.doesNotThrow(() => validatePrincipal(value));
    }
    for (const value of ["", "local", "local:", ":alice", "local/foo"]) {
      assert.throws(() => validatePrincipal(value));
    }
    for (const value of ["desktop:7f3a", "agent:codex:s2", "runtime:py-3.12-s4"]) {
      assert.doesNotThrow(() => validateOperator(value));
    }
    for (const value of ["", ":claude:s1", "agent/claude:s1"]) {
      assert.throws(() => validateOperator(value));
    }
  });

  it("parses actor labels and scopes explicitly", () => {
    assert.deepEqual(parseActorLabel("user:dev:alice/desktop:a"), {
      value: "user:dev:alice/desktop:a",
      principal: "user:dev:alice",
      operator: "desktop:a",
    });
    assert.equal(parseScope("runtime_peer"), "runtime_peer");
    assert.throws(() => parseScope("admin"), /unknown connection scope/);
  });

  it("keeps execution request scope distinct from edit and blob upload scope", () => {
    assert.equal(allowsExecutionRequestSubmit("owner"), true);
    assert.equal(allowsExecutionRequestSubmit("editor"), false);
    assert.equal(allowsExecutionRequestSubmit("runtime_peer"), false);
    assert.equal(allowsExecutionRequestSubmit("viewer"), false);
    assert.equal(allowsBlobUpload("editor"), false);
    assert.equal(allowsBlobUpload("runtime_peer"), true);
    assert.equal(allowsBlobUpload("owner"), true);
    assert.equal(allowsBlobUpload("viewer"), false);
  });

  it("percent-encodes dev principal components", () => {
    assert.equal(
      principalForDevUser("alice/bob@example.com"),
      "user:dev:alice%2Fbob%40example.com",
    );
  });
});

describe("Anaconda API key identity", () => {
  it("validates Anaconda API key bearer tokens through whoami", async (t) => {
    const now = 1_800_000_000_000;
    t.mock.method(Date, "now", () => now);
    const token = anacondaApiKeyToken();
    const calls: Array<{ url: string; authorization: string | null; userAgent: string | null }> =
      [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      calls.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
        userAgent: request.headers.get("user-agent"),
      });
      return jsonResponse(
        anacondaWhoami({
          userId: "fdb3dc7d-c369-4a39-bf7d-e35b77a0bdd0",
          email: "rgbkrk@gmail.com",
          firstName: "Kyle",
          lastName: "Kelley",
          scopes: ["cloud:read", "cloud:write"],
        }),
      );
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/topic-viz/sync?operator=agent:runt-publish&scope=owner", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      anacondaApiKeyEnv(),
    );

    assert.deepEqual(identity, {
      principal: "user:anaconda:fdb3dc7d-c369-4a39-bf7d-e35b77a0bdd0",
      operator: "agent:runt-publish",
      actorLabel: "user:anaconda:fdb3dc7d-c369-4a39-bf7d-e35b77a0bdd0/agent:runt-publish",
      scope: "owner",
      metadata: {
        provider: "anaconda-api-key",
        transport: "api-key-bearer",
        principalNamespace: "user:anaconda",
        displayName: "Kyle Kelley",
        email: "rgbkrk@gmail.com",
        emailVerified: true,
        emailVerifiedUntil: now + 60_000,
      },
    });
    assert.deepEqual(calls, [
      {
        url: "https://anaconda.com/api/auth/sessions/whoami",
        authorization: `Bearer ${token}`,
        userAgent: "nteract-notebook-cloud/1.0",
      },
    ]);
  });

  it("routes explicit API-key bearer tokens ahead of OIDC bearer handling", async (t) => {
    const token = anacondaApiKeyToken({ sub: "api-key-token-subject" });
    const { env: oidcEnv } = await oidcTokenFixture({ subject: "browser-user" });
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse(
        anacondaWhoami({
          userId: "api-key-user",
          scopes: ["cloud:write"],
        }),
      ),
    );

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/topic-viz/sync?operator=agent:runt-publish&scope=owner", {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Notebook-Cloud-Auth-Provider": "anaconda-api-key",
        },
      }),
      {
        ...oidcEnv,
        ...anacondaApiKeyEnv(),
      },
    );

    assert.equal(identity.actorLabel, "user:anaconda:api-key-user/agent:runt-publish");
    assert.equal(identity.metadata.provider, "anaconda-api-key");
  });

  it("auto-routes API-key-shaped bearer tokens even when OIDC auth is configured", async (t) => {
    const token = anacondaApiKeyToken({ sub: "api-key-token-subject" });
    const { env: oidcEnv } = await oidcTokenFixture({ subject: "browser-user" });
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse(
        anacondaWhoami({
          userId: "api-key-user",
          scopes: ["cloud:write"],
        }),
      ),
    );

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/topic-viz/sync?operator=agent:runt-publish&scope=owner", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      {
        ...oidcEnv,
        ...anacondaApiKeyEnv(),
      },
    );

    assert.equal(identity.actorLabel, "user:anaconda:api-key-user/agent:runt-publish");
    assert.equal(identity.metadata.provider, "anaconda-api-key");
  });

  it("does not shape-sniff API-key tokens when API-key validation is not configured", async (t) => {
    const token = anacondaApiKeyToken({ sub: "api-key-token-subject" });
    const { env: oidcEnv } = await oidcTokenFixture({ subject: "browser-user" });
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("Anaconda whoami should not be called without API-key configuration");
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request(
            "https://cloud.test/n/topic-viz/sync?operator=agent:runt-publish&scope=owner",
            {
              headers: {
                Authorization: `Bearer ${token}`,
              },
            },
          ),
          oidcEnv,
        ),
      (error) =>
        (error instanceof AuthError &&
          error.status === 401 &&
          /signature|issuer/.test(error.message)) ||
        (error instanceof DOMException && /Invalid character/.test(error.message)),
    );
  });

  it("keeps issuer-bearing OIDC tokens on the OIDC path even with an API-key version claim", async (t) => {
    const { env: oidcEnv, token } = await oidcTokenFixture({
      extraPayload: { ver: "api:1" },
      subject: "browser-user",
    });
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("Anaconda whoami should not be called for OIDC tokens");
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/topic-viz/sync?operator=browser:tab&scope=viewer", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      {
        ...oidcEnv,
        ...anacondaApiKeyEnv(),
      },
    );

    assert.equal(identity.actorLabel, "user:anaconda:browser-user/browser:tab");
    assert.equal(identity.metadata.provider, "oidc");
  });

  it("caches successful API key whoami lookups during publish batches", async (t) => {
    const token = anacondaApiKeyToken();
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      calls.push(request.headers.get("authorization") ?? "");
      return jsonResponse(
        anacondaWhoami({
          userId: "cached-api-key-user",
          scopes: ["cloud:write"],
        }),
      );
    });

    const first = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/topic-viz/runtime-snapshots/latest?scope=owner", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      anacondaApiKeyEnv(),
    );
    const second = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/topic-viz/blobs/blob-a?scope=owner", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      anacondaApiKeyEnv(),
    );

    assert.equal(first.principal, "user:anaconda:cached-api-key-user");
    assert.equal(second.principal, "user:anaconda:cached-api-key-user");
    assert.deepEqual(calls, [`Bearer ${token}`]);
  });

  it("reports when a cached API key email stops being current", async (t) => {
    const start = 1_800_000_000_000;
    let clock = start;
    t.mock.method(Date, "now", () => clock);
    const token = anacondaApiKeyToken();
    let lookups = 0;
    t.mock.method(globalThis, "fetch", async () => {
      lookups += 1;
      return jsonResponse(
        anacondaWhoami({
          userId: "until-api-key-user",
          email: "until@example.com",
          scopes: ["cloud:read"],
        }),
      );
    });
    const verify = async () =>
      (
        await authenticateRequestWithProviders(
          new Request("https://cloud.test/n/topic-viz/sync?scope=viewer", {
            headers: { Authorization: `Bearer ${token}` },
          }),
          anacondaApiKeyEnv(),
        )
      ).metadata.emailVerifiedUntil;

    // Calls answered from one lookup report that lookup's deadline.
    assert.equal(await verify(), start + 60_000);
    clock = start + 59_000;
    assert.equal(await verify(), start + 60_000);
    assert.equal(lookups, 1);
    // A call after it looks the account up again and reports a later one.
    clock = start + 61_000;
    assert.equal(await verify(), start + 121_000);
    assert.equal(lookups, 2);
  });

  describe("an API key email's deadline is the lookup that answered it", () => {
    const start = 1_800_000_000_000;
    const whoami = (userId: string) =>
      jsonResponse(
        anacondaWhoami({ userId, email: `${userId}@example.com`, scopes: ["cloud:read"] }),
      );
    const deadline = async (token: string) =>
      (
        await authenticateRequestWithProviders(
          new Request("https://cloud.test/n/topic-viz/sync?scope=viewer", {
            headers: { Authorization: `Bearer ${token}` },
          }),
          anacondaApiKeyEnv(),
        )
      ).metadata.emailVerifiedUntil;

    it("for a caller that joined a lookup in flight", async (t) => {
      let clock = start;
      t.mock.method(Date, "now", () => clock);
      const token = anacondaApiKeyToken();
      let lookups = 0;
      let started!: () => void;
      const fetchStarted = new Promise<void>((resolve) => (started = resolve));
      let answer!: (response: Response) => void;
      t.mock.method(globalThis, "fetch", () => {
        lookups += 1;
        started();
        return new Promise<Response>((resolve) => (answer = resolve));
      });
      const first = deadline(token);
      await fetchStarted;
      // A second caller arrives a second later and waits on the same lookup.
      clock = start + 1_000;
      const joined = deadline(token);
      answer(whoami("in-flight-user"));
      assert.equal(await first, start + 60_000);
      assert.equal(await joined, start + 60_000);
      assert.equal(lookups, 1);
    });

    it("after a failed attempt, from the retry", async (t) => {
      let clock = start;
      t.mock.method(Date, "now", () => clock);
      const token = anacondaApiKeyToken();
      let lookups = 0;
      t.mock.method(globalThis, "fetch", async () => {
        lookups += 1;
        return lookups === 1 ? new Response("unavailable", { status: 503 }) : whoami("retry-user");
      });
      await assert.rejects(() => deadline(token), { status: 503 });
      clock = start + 10_000;
      assert.equal(await deadline(token), start + 70_000);
      assert.equal(lookups, 2);
    });

    it("after eviction, from a new lookup", async (t) => {
      let clock = start;
      t.mock.method(Date, "now", () => clock);
      const token = anacondaApiKeyToken({ sub: "evicted-api-key-subject" });
      let lookups = 0;
      t.mock.method(globalThis, "fetch", async () => {
        lookups += 1;
        return whoami(`evicted-user-${lookups}`);
      });
      assert.equal(await deadline(token), start + 60_000);
      // More keys than ANACONDA_API_KEY_CACHE_MAX_ENTRIES push it out.
      clock = start + 1_000;
      for (let index = 0; index < 300; index += 1)
        await deadline(anacondaApiKeyToken({ sub: `evicting-api-key-${index}` }));
      clock = start + 2_000;
      assert.equal(await deadline(token), start + 62_000);
      assert.equal(lookups, 302);
    });
  });

  it("bounds successful API key whoami cache entries", async (t) => {
    const { env: oidcEnv } = await oidcTokenFixture({ subject: "browser-user" });
    const firstToken = anacondaApiKeyToken({ sub: "first-api-key-subject" });
    let firstTokenLookups = 0;
    let totalLookups = 0;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      totalLookups += 1;
      if (request.headers.get("authorization") === `Bearer ${firstToken}`) {
        firstTokenLookups += 1;
      }
      return jsonResponse(
        anacondaWhoami({
          userId: `api-key-user-${totalLookups}`,
          scopes: ["cloud:write"],
        }),
      );
    });

    const env = {
      ...oidcEnv,
      ...anacondaApiKeyEnv(),
    };
    const authenticateToken = (token: string) =>
      authenticateRequestWithProviders(
        new Request("https://cloud.test/n/topic-viz/sync?operator=agent:runt-publish&scope=owner", {
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Notebook-Cloud-Auth-Provider": "anaconda-api-key",
          },
        }),
        env,
      );

    await authenticateToken(firstToken);
    for (let index = 0; index < 300; index += 1) {
      await authenticateToken(anacondaApiKeyToken({ sub: `api-key-token-${index}` }));
    }
    await authenticateToken(firstToken);

    assert.equal(firstTokenLookups, 2);
    assert.equal(totalLookups, 302);
  });

  it("rejects API keys without write scope for owner requests", async (t) => {
    const token = anacondaApiKeyToken();
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse(
        anacondaWhoami({
          userId: "read-only-user",
          scopes: ["cloud:read"],
        }),
      ),
    );

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request(
            "https://cloud.test/n/topic-viz/sync?operator=agent:runt-publish&scope=owner",
            {
              headers: {
                Authorization: `Bearer ${token}`,
              },
            },
          ),
          anacondaApiKeyEnv(),
        ),
      (error) =>
        error instanceof AuthError &&
        error.status === 403 &&
        /scopes do not allow/.test(error.message),
    );
  });

  it("accepts read-scoped API keys for viewer requests", async (t) => {
    const token = anacondaApiKeyToken();
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse(
        anacondaWhoami({
          userId: "read-only-user",
          scopes: ["cloud:read"],
        }),
      ),
    );

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/topic-viz/sync?operator=browser:viewer&scope=viewer", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      anacondaApiKeyEnv(),
    );

    assert.equal(identity.actorLabel, "user:anaconda:read-only-user/browser:viewer");
    assert.equal(identity.scope, "viewer");
  });

  it("rejects API-key-shaped bearer tokens when API key auth is not configured", async () => {
    const token = anacondaApiKeyToken();

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/topic-viz/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          {},
        ),
      (error) =>
        error instanceof AuthError &&
        error.status === 503 &&
        /API key auth is not configured/.test(error.message),
    );
  });

  it("rejects non-API-key Anaconda whoami responses", async (t) => {
    const token = anacondaApiKeyToken();
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse(
        anacondaWhoami({
          source: "oauth",
          userId: "oauth-user",
          scopes: ["cloud:write"],
        }),
      ),
    );

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/topic-viz/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          anacondaApiKeyEnv(),
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /not an API key/.test(error.message),
    );
  });

  it("maps upstream Anaconda validation failures to auth failures", async (t) => {
    const token = anacondaApiKeyToken();
    t.mock.method(globalThis, "fetch", async () => new Response("invalid", { status: 401 }));

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/topic-viz/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          anacondaApiKeyEnv(),
        ),
      (error) =>
        error instanceof AuthError &&
        error.status === 401 &&
        /validation failed/.test(error.message),
    );
  });

  it("maps an Anaconda rate limit or outage to 503, not a rejected key", async (t) => {
    for (const status of [429, 500, 502, 503]) {
      const token = anacondaApiKeyToken();
      t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status }));
      await assert.rejects(
        () =>
          authenticateRequestWithProviders(
            new Request("https://cloud.test/n/topic-viz/sync", {
              headers: { Authorization: `Bearer ${token}` },
            }),
            anacondaApiKeyEnv(),
          ),
        (error) =>
          error instanceof AuthError &&
          error.status === 503 &&
          /validation is unavailable/.test(error.message),
        String(status),
      );
      t.mock.restoreAll();
    }
  });
});

describe("OIDC identity", () => {
  it("validates direct OIDC bearer tokens and maps sub to a namespaced principal", async () => {
    const { env, token } = await oidcTokenFixture({
      subject: "user/123",
      email: "alice@example.com",
      extraPayload: {
        email_verified: true,
        picture: "https://profiles.example/alice.png",
      },
      name: "Alice Demo",
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?operator=desktop:a&scope=editor", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      env,
    );

    assert.deepEqual(identity, {
      principal: "user:anaconda:user%2F123",
      operator: "desktop:a",
      actorLabel: "user:anaconda:user%2F123/desktop:a",
      scope: "editor",
      metadata: {
        provider: "oidc",
        transport: "oidc-bearer",
        principalNamespace: "user:anaconda",
        displayName: "Alice Demo",
        avatarUrl: "https://profiles.example/alice.png",
        email: "alice@example.com",
        emailVerified: true,
      },
    });
  });

  it("uses standard OIDC profile claims and browser operators for web sessions", async () => {
    const { env, token } = await oidcTokenFixture({
      email: "alice@example.com",
      extraPayload: {
        email_verified: true,
        family_name: "Example",
        given_name: "Alice",
        preferred_username: "alice-demo",
      },
      subject: "alice-subject",
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?viewer_session=tab/session&scope=editor", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      env,
    );

    assert.equal(identity.operator, "browser:tab%2Fsession");
    assert.equal(identity.actorLabel, "user:anaconda:alice-subject/browser:tab%2Fsession");
    assert.equal(identity.metadata.displayName, "Alice Example");
    assert.equal(identity.metadata.avatarUrl, undefined);
    assert.equal(identity.metadata.email, "alice@example.com");
    assert.equal(identity.metadata.emailVerified, true);
  });

  it("falls back through preferred username and email for OIDC profile labels", async () => {
    const { env, token } = await oidcTokenFixture({
      email: "alice@example.com",
      extraPayload: {
        email_verified: true,
        preferred_username: "alice-demo",
      },
      subject: "alice-subject",
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?scope=viewer", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      env,
    );

    assert.match(identity.operator, /^browser:/);
    assert.equal(identity.metadata.displayName, "alice-demo");
    assert.equal(identity.metadata.email, "alice@example.com");
  });

  for (const redirectedPhase of ["discovery", "JWKS"] as const) {
    it(`rejects ${redirectedPhase} redirects without requesting an untrusted destination`, async (t) => {
      for (const status of [301, 302, 303, 307, 308]) {
        const issuer = `https://${crypto.randomUUID()}.issuer.test`;
        const { env, token } = await oidcTokenFixture({ subject: "alice", tokenIssuer: issuer });
        const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
        const jwksUrl = `${issuer}/keys.json`;
        const requests: string[] = [];
        let repaired = false;
        const fetchMock = t.mock.method(
          globalThis,
          "fetch",
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            requests.push(url);
            assert.equal(
              init?.redirect,
              "manual",
              "celld must return rather than follow a redirect",
            );
            assert.equal(
              new Headers(init?.headers).get("User-Agent"),
              "nteract-notebook-cloud/1.0",
            );
            assert.ok(url === discoveryUrl || url === jwksUrl);
            const discovery = url === discoveryUrl;
            const body = discovery
              ? JSON.stringify({ issuer, jwks_uri: jwksUrl })
              : env.NOTEBOOK_CLOUD_OIDC_JWKS_JSON;
            const redirect =
              !repaired && (redirectedPhase === "discovery" ? discovery : !discovery);
            return new Response(body, {
              status: redirect ? status : 200,
              headers: {
                "Content-Type": "application/json",
                ...(redirect ? { Location: "https://untrusted.test/keys" } : {}),
              },
            });
          },
        );
        const authenticate = () =>
          authenticateRequestWithProviders(
            new Request("https://cloud.test/api/n", {
              headers: { Authorization: `Bearer ${token}` },
            }),
            {
              ...env,
              NOTEBOOK_CLOUD_OIDC_ISSUER: issuer,
              NOTEBOOK_CLOUD_OIDC_JWKS_JSON: undefined,
            },
          );
        await assert.rejects(
          authenticate(),
          (error: unknown) =>
            error instanceof AuthError &&
            error.status === 503 &&
            error.message === `OIDC ${redirectedPhase} fetch failed: ${status}`,
        );
        assert.deepEqual(
          requests,
          redirectedPhase === "discovery" ? [discoveryUrl] : [discoveryUrl, jwksUrl],
        );
        repaired = true;
        assert.equal(
          (await authenticate()).principal,
          "user:anaconda:alice",
          "a rejected redirect must not poison the metadata cache",
        );
        fetchMock.mock.restore();
      }
    });
  }

  it("fetches remote OIDC JWKS with Anaconda-compatible headers", async (t) => {
    const { env, token } = await oidcTokenFixture({ subject: "remote-jwks-user" });
    const calls: Array<{ accept: string | null; url: string; userAgent: string | null }> = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      calls.push({
        accept: request.headers.get("accept"),
        url: request.url,
        userAgent: request.headers.get("user-agent"),
      });
      if (request.url.endsWith("/.well-known/openid-configuration")) {
        return Response.json({
          issuer: env.NOTEBOOK_CLOUD_OIDC_ISSUER,
          jwks_uri: `${env.NOTEBOOK_CLOUD_OIDC_ISSUER}/.well-known/jwks.json`,
        });
      }
      return new Response(env.NOTEBOOK_CLOUD_OIDC_JWKS_JSON, {
        headers: { "Content-Type": "application/json" },
      });
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?operator=browser:tab", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      {
        ...env,
        NOTEBOOK_CLOUD_OIDC_JWKS_JSON: undefined,
      },
    );

    assert.equal(identity.actorLabel, "user:anaconda:remote-jwks-user/browser:tab");
    assert.deepEqual(calls, [
      {
        accept: "application/json",
        url: "https://auth.stage.anaconda.com/api/auth/.well-known/openid-configuration",
        userAgent: "nteract-notebook-cloud/1.0",
      },
      {
        accept: "application/json",
        url: "https://auth.stage.anaconda.com/api/auth/.well-known/jwks.json",
        userAgent: "nteract-notebook-cloud/1.0",
      },
    ]);
  });

  it("accepts browser OIDC tokens through bearer subprotocols without echoing credentials", async () => {
    const { env, token } = await oidcTokenFixture({ subject: "alice" });
    const protocol = `${BEARER_AUTH_TOKEN_PROTOCOL_PREFIX}${base64Url(token)}`;

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?operator=browser:tab&scope=viewer", {
        headers: {
          "Sec-WebSocket-Protocol": `other-proto, ${protocol}, ${NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL}`,
        },
      }),
      env,
    );

    assert.equal(identity.actorLabel, "user:anaconda:alice/browser:tab");
    assert.equal(identity.metadata.provider, "oidc");
    assert.equal(identity.metadata.transport, "oidc-subprotocol");
    assert.equal(identity.webSocketProtocol, NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL);
  });

  it("rejects OIDC credentials when OIDC env is partially configured", async () => {
    const { env, token } = await oidcTokenFixture({ subject: "alice" });

    for (const partialEnv of [
      { NOTEBOOK_CLOUD_OIDC_ISSUER: env.NOTEBOOK_CLOUD_OIDC_ISSUER },
      { NOTEBOOK_CLOUD_OIDC_REQUIRED_CLIENT_ID: "preview-a" },
    ]) {
      await assert.rejects(
        () =>
          authenticateRequestWithProviders(
            new Request("https://cloud.test/n/demo/sync", {
              headers: {
                Authorization: `Bearer ${token}`,
              },
            }),
            partialEnv,
          ),
        (error) =>
          error instanceof AuthError &&
          error.status === 503 &&
          /not fully configured/.test(error.message),
      );
    }
  });

  it("rejects OIDC tokens with the wrong audience", async () => {
    const { env, token } = await oidcTokenFixture({
      audience: "wrong-audience",
      subject: "alice",
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /audience/.test(error.message),
    );
  });

  it("rejects refresh and ID tokens presented as access bearer credentials", async () => {
    for (const tokenUse of ["refresh", "id"]) {
      const { env, token } = await oidcTokenFixture({
        subject: "alice",
        extraPayload: { token_use: tokenUse },
      });

      await assert.rejects(
        () =>
          authenticateRequestWithProviders(
            new Request("https://cloud.test/n/demo/sync", {
              headers: {
                Authorization: `Bearer ${token}`,
              },
            }),
            env,
          ),
        (error) =>
          error instanceof AuthError &&
          error.status === 401 &&
          /not an access token/.test(error.message),
      );
    }
  });

  it("accepts OIDC tokens with a configured resource audience", async () => {
    const { env, token } = await oidcTokenFixture({
      audience: "anaconda",
      subject: "alice",
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?operator=browser:tab", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      {
        ...env,
        NOTEBOOK_CLOUD_OIDC_AUDIENCE: "anaconda",
      },
    );

    assert.equal(identity.actorLabel, "user:anaconda:alice/browser:tab");
    assert.equal(identity.metadata.transport, "oidc-bearer");
  });

  it("binds a shared resource audience to an optional OAuth client for HTTP and WebSocket auth", async () => {
    for (const transport of ["bearer", "websocket"]) {
      for (const clientId of ["preview-a", "preview-b", undefined]) {
        const { env, token } = await oidcTokenFixture({
          audience: "preview-resource",
          subject: "alice",
          extraPayload: clientId ? { client_id: clientId } : {},
        });
        const headers = new Headers();
        if (transport === "bearer") {
          headers.set("Authorization", `Bearer ${token}`);
        } else {
          headers.set(
            "Sec-WebSocket-Protocol",
            `${NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL}, ${BEARER_AUTH_TOKEN_PROTOCOL_PREFIX}${base64Url(token)}`,
          );
        }
        const authenticate = () =>
          authenticateRequestWithProviders(
            new Request("https://cloud.test/n/demo/sync", { headers }),
            {
              ...env,
              NOTEBOOK_CLOUD_OIDC_AUDIENCE: "preview-resource",
              NOTEBOOK_CLOUD_OIDC_REQUIRED_CLIENT_ID: "preview-a",
            },
          );
        if (clientId === "preview-a") {
          const identity = await authenticate();
          assert.equal(identity.metadata.provider, "oidc");
        } else {
          await assert.rejects(
            authenticate,
            (error) =>
              error instanceof AuthError &&
              error.status === 401 &&
              /client is invalid/.test(error.message),
          );
        }
      }
    }
  });

  it("accepts OIDC tokens matching any configured migration audience", async () => {
    const { env, token } = await oidcTokenFixture({
      audience: "notebook-cloud-oidc-client",
      subject: "alice",
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?operator=browser:tab", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      {
        ...env,
        NOTEBOOK_CLOUD_OIDC_AUDIENCE: "anaconda, notebook-cloud-oidc-client",
      },
    );

    assert.equal(identity.actorLabel, "user:anaconda:alice/browser:tab");
  });

  it("rejects OIDC tokens with the wrong issuer", async () => {
    const { env, token } = await oidcTokenFixture({
      subject: "alice",
      tokenIssuer: "https://evil.example.test",
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) => error instanceof AuthError && error.status === 401 && /issuer/.test(error.message),
    );
  });

  it("rejects expired OIDC tokens", async () => {
    const { env, token } = await oidcTokenFixture({
      expiresInSeconds: -300,
      subject: "alice",
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /expired/.test(error.message),
    );
  });

  it("rejects not-yet-valid OIDC tokens", async () => {
    const { env, token } = await oidcTokenFixture({
      notBeforeSecondsFromNow: 300,
      subject: "alice",
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /not valid yet/.test(error.message),
    );
  });

  it("rejects OIDC tokens without a subject", async () => {
    const { env, token } = await oidcTokenFixture({ subject: null });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /missing sub/.test(error.message),
    );
  });

  it("rejects OIDC tokens with oversized subjects", async () => {
    const { env, token } = await oidcTokenFixture({
      subject: "a".repeat(257),
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /sub is too long/.test(error.message),
    );
  });

  it("rejects OIDC tokens with invalid signatures", async () => {
    const { env, token } = await oidcTokenFixture({ subject: "alice" });
    const parts = token.split(".");
    const signature = parts[2];
    assert.ok(signature);
    const tamperedSignature = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
    const tamperedToken = `${parts[0]}.${parts[1]}.${tamperedSignature}`;

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${tamperedToken}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /signature/.test(error.message),
    );
  });

  it("rejects OIDC tokens signed by unpublished keys", async () => {
    const { env, token } = await oidcTokenFixture({
      excludeMatchingKey: true,
      includeUnmatchedKey: true,
      subject: "alice",
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /signing key/.test(error.message),
    );
  });

  it("rejects non-RS256 OIDC tokens before signature validation", async () => {
    const { env, token } = await oidcTokenFixture({
      algorithm: "HS256",
      subject: "alice",
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError &&
        error.status === 401 &&
        /signing algorithm is not allowed/.test(error.message),
    );
  });

  it("rejects multi-audience OIDC tokens without a matching authorized party", async () => {
    const { env, token } = await oidcTokenFixture({
      audience: ["notebook-cloud-oidc-client", "other-client"],
      subject: "alice",
    });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError &&
        error.status === 401 &&
        /authorized party/.test(error.message),
    );
  });

  it("accepts multi-audience OIDC tokens with a matching authorized party", async () => {
    const { env, token } = await oidcTokenFixture({
      audience: ["notebook-cloud-oidc-client", "other-client"],
      authorizedParty: "notebook-cloud-oidc-client",
      subject: "alice",
    });

    const identity = await authenticateRequestWithProviders(
      new Request("https://cloud.test/n/demo/sync?operator=browser:tab", {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
      env,
    );

    assert.equal(identity.actorLabel, "user:anaconda:alice/browser:tab");
  });

  it("rejects OIDC tokens with extra JWT segments", async () => {
    const { env, token } = await oidcTokenFixture({ subject: "alice" });

    await assert.rejects(
      () =>
        authenticateRequestWithProviders(
          new Request("https://cloud.test/n/demo/sync", {
            headers: {
              Authorization: `Bearer ${token}.extra`,
            },
          }),
          env,
        ),
      (error) =>
        error instanceof AuthError && error.status === 401 && /must be a JWT/.test(error.message),
    );
  });
});

function anacondaApiKeyEnv(): {
  NOTEBOOK_CLOUD_ANACONDA_API_KEY_PRINCIPAL_NAMESPACE: string;
  NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: string;
} {
  return {
    NOTEBOOK_CLOUD_ANACONDA_API_KEY_PRINCIPAL_NAMESPACE: "user:anaconda",
    NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: "https://anaconda.com/api/auth/sessions/whoami",
  };
}

function anacondaApiKeyToken(payload: Record<string, unknown> = {}): string {
  return [
    base64Url(JSON.stringify({ alg: "RS256", kid: "api-key-test", typ: "JWT" })),
    base64Url(
      JSON.stringify({ jti: crypto.randomUUID(), kid: "api-key-test", ver: "api:1", ...payload }),
    ),
    "signature",
  ].join(".");
}

function anacondaWhoami(options: {
  email?: string;
  firstName?: string;
  lastName?: string;
  scopes: string[];
  source?: string;
  userId: string;
}): unknown {
  return {
    passport: {
      user_id: options.userId,
      profile: {
        email: options.email ?? "user@example.com",
        first_name: options.firstName ?? "",
        last_name: options.lastName ?? "",
      },
      scopes: options.scopes,
      source: options.source ?? "api_key",
    },
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: {
      "Content-Type": "application/json",
    },
  });
}
