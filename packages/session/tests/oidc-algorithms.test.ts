// @vitest-environment node
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it, vi } from "vite-plus/test";
import {
  AuthError,
  MAX_OIDC_JWT_LENGTH,
  OIDC_SESSION_SCHEMA,
  authenticateOidcRequest,
  beginServerOidcLogin,
  parseOidcSigningAlgorithms,
  resetOidcSigningAlgorithmSupportCache,
  serverOidcSessionStatus,
  serverSessionContext,
  verifyOidcIdToken,
  verifyOidcJwtSignature,
  type IdentityEnvironment,
  type OidcSigningAlgorithm,
  type ServerOidcEnvironment,
  type SessionDatabase,
  type SessionDatabaseStatement,
  type SessionDatabaseValue,
} from "../src/index.ts";
import { insertServerSession } from "../src/provider-session.ts";

type SqliteValue = string | number | null | Uint8Array;
interface SqliteStatement {
  get(...values: SqliteValue[]): Record<string, unknown> | undefined;
  run(...values: SqliteValue[]): { changes: number | bigint };
}
interface SqliteConnection {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => SqliteConnection;
};

const ISSUER = "https://auth.example.test";
const CLIENT_ID = "client-1";
const NONCE = "nonce-1";
const NOW = 1_770_000_000;
const APP_SESSION_SECRET = "a".repeat(64);

const b64 = (value: Uint8Array | string) => Buffer.from(value).toString("base64url");

async function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: CryptoKey,
  algorithm: AlgorithmIdentifier,
): Promise<string> {
  const input = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(algorithm, key, new TextEncoder().encode(input));
  return `${input}.${b64(new Uint8Array(signature))}`;
}

function idTokenClaims(overrides: Record<string, unknown> = {}) {
  return {
    iss: ISSUER,
    sub: "alice",
    aud: CLIENT_ID,
    iat: NOW - 30,
    exp: NOW + 300,
    nonce: NONCE,
    ...overrides,
  };
}

function accessTokenClaims(overrides: Record<string, unknown> = {}) {
  return {
    iss: ISSUER,
    sub: "alice",
    aud: CLIENT_ID,
    client_id: CLIENT_ID,
    token_use: "access",
    iat: Math.floor(Date.now() / 1000) - 30,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  };
}

function sqliteSessionDatabase(): SessionDatabase {
  const db = new DatabaseSync(":memory:");
  for (const statement of OIDC_SESSION_SCHEMA) db.exec(statement);
  const wrap = (
    query: string,
    params: readonly SessionDatabaseValue[],
  ): SessionDatabaseStatement => ({
    bind: (...values) => wrap(query, values),
    first: async <T>() => {
      const row = db.prepare(query).get(...(params as SqliteValue[])) as T | undefined;
      return row ?? null;
    },
    run: async () => {
      const result = db.prepare(query).run(...(params as SqliteValue[]));
      return { meta: { changes: Number(result.changes) } };
    },
  });
  return {
    prepare: (query) => wrap(query, []),
  };
}

function envWith(
  keys: Record<string, unknown>[],
  signingAlgorithms?: string,
  issuer = ISSUER,
): IdentityEnvironment {
  return {
    NOTEBOOK_CLOUD_OIDC_ISSUER: issuer,
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: CLIENT_ID,
    NOTEBOOK_CLOUD_OIDC_JWKS_JSON: JSON.stringify({ keys }),
    ...(signingAlgorithms !== undefined
      ? { NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS: signingAlgorithms }
      : {}),
  };
}

describe("OIDC signing algorithm policy", () => {
  it("parses default RS256, trims and deduplicates, and fails closed on invalid values", () => {
    assert.deepEqual(parseOidcSigningAlgorithms(undefined), ["RS256"]);
    assert.deepEqual(parseOidcSigningAlgorithms("RS256, ML-DSA-65 , ML-DSA-87, RS256"), [
      "RS256",
      "ML-DSA-65",
      "ML-DSA-87",
    ]);
    for (const invalid of ["", "   ", "RS256,", "RS256,none", "HS256", "ES256", "ES384", "EdDSA"]) {
      assert.throws(
        () => parseOidcSigningAlgorithms(invalid),
        (error: unknown) => error instanceof AuthError && error.status === 503,
        invalid,
      );
    }
  });

  it("enforces algorithm allowlist, JWT length cap, and RSA private key rejection", async () => {
    const rsa = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const rsaJwk = { ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)), kid: "rsa-1" };
    const rsaPrivateJwk = {
      ...(await crypto.subtle.exportKey("jwk", rsa.privateKey)),
      kid: "rsa-1",
    };
    const token = await signJwt(
      { alg: "RS256", kid: "rsa-1", typ: "JWT" },
      idTokenClaims(),
      rsa.privateKey,
      "RSASSA-PKCS1-v1_5",
    );

    const verified = await verifyOidcIdToken(envWith([rsaJwk]), token, {
      nonce: NONCE,
      nowSeconds: NOW,
    });
    assert.equal(verified.sub, "alice");

    for (const invalid of ["", "RS256,none", "HS256", "ES384"]) {
      await assert.rejects(
        verifyOidcIdToken(envWith([rsaJwk], invalid), token, { nonce: NONCE, nowSeconds: NOW }),
        (error: unknown) => error instanceof AuthError && error.status === 503,
        invalid,
      );
    }

    await assert.rejects(
      verifyOidcIdToken(envWith([rsaJwk], "ML-DSA-65"), token, { nonce: NONCE, nowSeconds: NOW }),
      (error: unknown) =>
        error instanceof AuthError &&
        error.status === 401 &&
        error.message === "OIDC token signing algorithm is not allowed",
    );

    await assert.rejects(
      verifyOidcIdToken(envWith([rsaPrivateJwk]), token, { nonce: NONCE, nowSeconds: NOW }),
      (error: unknown) =>
        error instanceof AuthError &&
        error.status === 401 &&
        error.message === "OIDC signing key was not found",
    );

    const huge = `${b64(JSON.stringify({ alg: "RS256" }))}.${b64("{}")}.${"A".repeat(MAX_OIDC_JWT_LENGTH)}`;
    await assert.rejects(
      verifyOidcIdToken(envWith([rsaJwk]), huge, { nonce: NONCE, nowSeconds: NOW }),
      (error: unknown) =>
        error instanceof AuthError &&
        error.status === 401 &&
        error.message === "OIDC token exceeds maximum length",
    );
  });

  it("supports ML-DSA-65 and ML-DSA-87 overlap, retirement, access tokens, and AKP hardening", async (ctx) => {
    const mldsaAlgs: Exclude<OidcSigningAlgorithm, "RS256">[] = ["ML-DSA-65", "ML-DSA-87"];
    const rsa = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const rsaJwk = { ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)), kid: "rsa-1" };
    const rsaIdToken = await signJwt(
      { alg: "RS256", kid: "rsa-1", typ: "JWT" },
      idTokenClaims(),
      rsa.privateKey,
      "RSASSA-PKCS1-v1_5",
    );

    for (const alg of mldsaAlgs) {
      let pq: CryptoKeyPair;
      try {
        pq = (await crypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
      } catch (error) {
        if (error instanceof DOMException && error.name === "NotSupportedError") {
          ctx.skip();
          return;
        }
        throw error;
      }
      const pq2 = (await crypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
      const pqJwk = { ...(await crypto.subtle.exportKey("jwk", pq.publicKey)), kid: "pq-1" };
      const pqPrivateJwk = {
        ...(await crypto.subtle.exportKey("jwk", pq.privateKey)),
        kid: "pq-1",
      };
      const pq2Jwk = { ...(await crypto.subtle.exportKey("jwk", pq2.publicKey)), kid: "pq-2" };

      const pqIdToken = await signJwt(
        { alg, kid: "pq-1", typ: "JWT" },
        idTokenClaims(),
        pq.privateKey,
        alg,
      );
      const pqAccessToken = await signJwt(
        { alg, kid: "pq-1", typ: "at+jwt" },
        accessTokenClaims(),
        pq.privateKey,
        alg,
      );

      // Default RS256 rejects ML-DSA-*.
      await assert.rejects(
        verifyOidcIdToken(envWith([rsaJwk, pqJwk]), pqIdToken, { nonce: NONCE, nowSeconds: NOW }),
        (error: unknown) => error instanceof AuthError && error.status === 401,
        `${alg} rejected under default RS256`,
      );

      // Overlap accepts both RS256 and ML-DSA-* (with whitespace around comma).
      const overlap = envWith([rsaJwk, pqJwk], `RS256, ${alg}`);
      assert.equal(
        (await verifyOidcIdToken(overlap, rsaIdToken, { nonce: NONCE, nowSeconds: NOW })).sub,
        "alice",
      );
      assert.equal(
        (await verifyOidcIdToken(overlap, pqIdToken, { nonce: NONCE, nowSeconds: NOW })).sub,
        "alice",
      );

      // Access-token bearer path verifies ML-DSA-*.
      const bearerIdentity = await authenticateOidcRequest(
        new Request("https://cloud.test/api/session", {
          headers: { Authorization: `Bearer ${pqAccessToken}` },
        }),
        envWith([pqJwk], alg),
      );
      assert.equal(bearerIdentity.principal, "user:oidc:alice");

      // Retirement accepts only ML-DSA-* and rejects RS256.
      const retired = envWith([rsaJwk, pqJwk], alg);
      assert.equal(
        (await verifyOidcIdToken(retired, pqIdToken, { nonce: NONCE, nowSeconds: NOW })).sub,
        "alice",
      );
      await assert.rejects(
        verifyOidcIdToken(retired, rsaIdToken, { nonce: NONCE, nowSeconds: NOW }),
        (error: unknown) => error instanceof AuthError && error.status === 401,
      );

      // RFC 9964 AKP checks: missing alg, empty pub, and priv-bearing JWKs are ignored.
      const { alg: _omitted, ...missingAlg } = pqJwk;
      for (const badKey of [missingAlg, { ...pqJwk, pub: "" }, pqPrivateJwk]) {
        await assert.rejects(
          verifyOidcIdToken(envWith([badKey], alg), pqIdToken, { nonce: NONCE, nowSeconds: NOW }),
          (error: unknown) =>
            error instanceof AuthError &&
            error.status === 401 &&
            error.message === "OIDC signing key was not found",
        );
      }

      // Multi-key AKP JWKS requires `kid` to prevent unauthenticated CPU amplification.
      const noKidToken = await signJwt({ alg, typ: "JWT" }, idTokenClaims(), pq.privateKey, alg);
      assert.equal(
        (
          await verifyOidcIdToken(envWith([pqJwk], alg), noKidToken, {
            nonce: NONCE,
            nowSeconds: NOW,
          })
        ).sub,
        "alice",
      );
      await assert.rejects(
        verifyOidcIdToken(envWith([pqJwk, pq2Jwk], alg), noKidToken, {
          nonce: NONCE,
          nowSeconds: NOW,
        }),
        (error: unknown) =>
          error instanceof AuthError &&
          error.status === 401 &&
          error.message === "OIDC signing key identifier is required",
      );

      // A malformed key ahead of a valid key with the same kid does not DoS verification.
      const malformedSameKid = { kty: "AKP", alg, pub: "not-valid-length", kid: "pq-1" };
      assert.equal(
        (
          await verifyOidcIdToken(envWith([malformedSameKid, pqJwk], alg), pqIdToken, {
            nonce: NONCE,
            nowSeconds: NOW,
          })
        ).sub,
        "alice",
      );

      // Wrong signing key fails with signature-invalid 401.
      await assert.rejects(
        verifyOidcIdToken(envWith([{ ...pq2Jwk, kid: "pq-1" }], alg), pqIdToken, {
          nonce: NONCE,
          nowSeconds: NOW,
        }),
        (error: unknown) =>
          error instanceof AuthError &&
          error.status === 401 &&
          error.message === "OIDC token signature is invalid",
      );
    }
  });

  it("enforces AKP JWK selection rules on any Node version without skipping", async () => {
    resetOidcSigningAlgorithmSupportCache();
    const fakeKey = {} as CryptoKey;
    const importSpy = vi.spyOn(crypto.subtle, "importKey").mockResolvedValue(fakeKey);
    const verifySpy = vi.spyOn(crypto.subtle, "verify").mockResolvedValue(false);
    try {
      const token = `${b64(JSON.stringify({ alg: "ML-DSA-65", kid: "pq-1" }))}.${b64(JSON.stringify(idTokenClaims()))}.${b64("sig")}`;
      const noKidToken = `${b64(JSON.stringify({ alg: "ML-DSA-65" }))}.${b64(JSON.stringify(idTokenClaims()))}.${b64("sig")}`;
      const validAkp = { kty: "AKP", alg: "ML-DSA-65", pub: "A".repeat(2603), kid: "pq-1" };
      const secondAkp = { kty: "AKP", alg: "ML-DSA-65", pub: "B".repeat(2603), kid: "pq-2" };

      for (const badKey of [
        { kty: "AKP", pub: "A".repeat(2603), kid: "pq-1" },
        { kty: "AKP", alg: "ML-DSA-87", pub: "A".repeat(2603), kid: "pq-1" },
        { kty: "AKP", alg: "ML-DSA-65", pub: "", kid: "pq-1" },
        { kty: "AKP", alg: "ML-DSA-65", pub: "A".repeat(2603), priv: "secret", kid: "pq-1" },
        { kty: "RSA", alg: "ML-DSA-65", n: "abc", e: "AQAB", kid: "pq-1" },
      ]) {
        await assert.rejects(
          verifyOidcJwtSignature(token, {
            issuer: ISSUER,
            clientId: CLIENT_ID,
            jwksJson: JSON.stringify({ keys: [badKey] }),
            signingAlgorithms: "ML-DSA-65",
          }),
          (error: unknown) =>
            error instanceof AuthError &&
            error.status === 401 &&
            error.message === "OIDC signing key was not found",
        );
      }

      // Multi-key AKP JWKS without `kid` fails with 401 before calling verify.
      await assert.rejects(
        verifyOidcJwtSignature(noKidToken, {
          issuer: ISSUER,
          clientId: CLIENT_ID,
          jwksJson: JSON.stringify({ keys: [validAkp, secondAkp] }),
          signingAlgorithms: "ML-DSA-65",
        }),
        (error: unknown) =>
          error instanceof AuthError &&
          error.status === 401 &&
          error.message === "OIDC signing key identifier is required",
      );
      assert.equal(verifySpy.mock.calls.length, 0);
    } finally {
      importSpy.mockRestore();
      verifySpy.mockRestore();
      resetOidcSigningAlgorithmSupportCache();
    }
  });

  it("maps NotSupportedError and DataError probes to 503 and fails server OIDC before spending refresh tokens", async () => {
    resetOidcSigningAlgorithmSupportCache();
    const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    const originalFetch = globalThis.fetch;

    const spy = vi.spyOn(crypto.subtle, "importKey").mockImplementation((async (
      format: KeyFormat,
      keyData: JsonWebKey | BufferSource,
      algorithm: AlgorithmIdentifier,
      extractable: boolean,
      keyUsages: readonly KeyUsage[],
    ) => {
      if (algorithm === "ML-DSA-65") {
        const err = new Error("ML-DSA-65 is unavailable");
        err.name = "NotSupportedError";
        throw err;
      }
      if (algorithm === "ML-DSA-87") {
        const err = new Error("AKP JWK format rejected");
        err.name = "DataError";
        throw err;
      }
      return originalImportKey(
        format as "jwk",
        keyData as JsonWebKey,
        algorithm,
        extractable,
        keyUsages,
      );
    }) as typeof crypto.subtle.importKey);

    try {
      for (const alg of ["ML-DSA-65", "ML-DSA-87"] as const) {
        const pubLen = alg === "ML-DSA-65" ? 2603 : 3456;
        const fakePqToken = `${b64(JSON.stringify({ alg, kid: "pq-1" }))}.${b64(JSON.stringify(idTokenClaims()))}.${b64("sig")}`;
        await assert.rejects(
          verifyOidcJwtSignature(fakePqToken, {
            issuer: ISSUER,
            clientId: CLIENT_ID,
            jwksJson: JSON.stringify({
              keys: [{ kty: "AKP", alg, pub: "A".repeat(pubLen), kid: "pq-1" }],
            }),
            signingAlgorithms: alg,
          }),
          (error: unknown) =>
            error instanceof AuthError &&
            error.status === 503 &&
            error.message === "OIDC signing algorithm is unavailable in this runtime",
          alg,
        );
      }

      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error("unexpected provider network call");
      }) as typeof fetch;

      const db = sqliteSessionDatabase();
      const origin = "https://pages.example.test";
      const serverEnv: ServerOidcEnvironment = {
        DB: db,
        NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
        NOTEBOOK_CLOUD_APP_SESSION_SECRET: APP_SESSION_SECRET,
        NOTEBOOK_CLOUD_OIDC_ISSUER: ISSUER,
        NOTEBOOK_CLOUD_OIDC_CLIENT_ID: CLIENT_ID,
        NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS: "RS256,ML-DSA-65",
      };

      const loginLogs: Record<string, unknown>[] = [];
      const loginRes = await beginServerOidcLogin(
        new Request(`${origin}/api/auth/login`),
        serverEnv,
        { log: (_level, _event, fields) => loginLogs.push(fields) },
      );
      assert.equal(loginRes.status, 503);
      assert.equal(fetchCalls, 0);
      assert.equal(loginLogs.at(-1)?.reason, "token_signing_algorithm_unavailable");

      const nowSec = Math.floor(Date.now() / 1000);
      const cookieHeader = await insertServerSession(
        serverEnv,
        db,
        serverSessionContext(serverEnv, origin),
        nowSec,
        {
          identity: {
            principal: "user:oidc:alice",
            operator: "browser",
            actorLabel: "user:oidc:alice/browser",
            scope: "owner",
            metadata: {
              provider: "oidc",
              transport: "host-session-cookie",
              principalNamespace: "user:oidc",
            },
          },
          expiresAt: nowSec - 10,
          bundle: { refreshToken: "rt-single-use", nonce: NONCE, subject: "alice" },
        },
        {},
      );
      const cookiePair = cookieHeader.split(";")[0]!;
      const refreshLogs: Record<string, unknown>[] = [];
      const statusRes = await serverOidcSessionStatus(
        new Request(`${origin}/api/auth/session`, { headers: { Cookie: cookiePair } }),
        serverEnv,
        async () => {},
        { log: (_level, _event, fields) => refreshLogs.push(fields) },
      );
      assert.equal(statusRes.status, 503);
      assert.equal(
        fetchCalls,
        0,
        "must not spend rotating refresh token when runtime lacks ML-DSA",
      );
      assert.equal(refreshLogs.at(-1)?.reason, "token_signing_algorithm_unavailable");
    } finally {
      spy.mockRestore();
      globalThis.fetch = originalFetch;
      resetOidcSigningAlgorithmSupportCache();
    }
  });

  it("refreshes remote JWKS once on unknown kid, preserves cache on outage, and respects cooldown", async () => {
    const rsaParams = {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    };
    const k1 = await crypto.subtle.generateKey(rsaParams, true, ["sign", "verify"]);
    const k2 = await crypto.subtle.generateKey(rsaParams, true, ["sign", "verify"]);

    const issuer = `https://rotate-${Date.now()}.example.test`;
    const jwk1 = { ...(await crypto.subtle.exportKey("jwk", k1.publicKey)), kid: "k1" };
    const jwk2 = { ...(await crypto.subtle.exportKey("jwk", k2.publicKey)), kid: "k2" };

    let jwksFetches = 0;
    let activeKeys = [jwk1];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return new Response(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks.json` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === `${issuer}/jwks.json`) {
        jwksFetches += 1;
        return new Response(JSON.stringify({ keys: activeKeys }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const env: IdentityEnvironment = {
        NOTEBOOK_CLOUD_OIDC_ISSUER: issuer,
        NOTEBOOK_CLOUD_OIDC_CLIENT_ID: CLIENT_ID,
      };
      const token1 = await signJwt(
        { alg: "RS256", kid: "k1", typ: "JWT" },
        idTokenClaims({ iss: issuer }),
        k1.privateKey,
        "RSASSA-PKCS1-v1_5",
      );
      assert.equal(
        (await verifyOidcIdToken(env, token1, { nonce: NONCE, nowSeconds: NOW })).sub,
        "alice",
      );
      assert.equal(jwksFetches, 1);

      // Issuer rotates to k2; warm JWKS cache misses k2 and refetches once.
      activeKeys = [jwk1, jwk2];
      const token2 = await signJwt(
        { alg: "RS256", kid: "k2", typ: "JWT" },
        idTokenClaims({ iss: issuer }),
        k2.privateKey,
        "RSASSA-PKCS1-v1_5",
      );
      assert.equal(
        (await verifyOidcIdToken(env, token2, { nonce: NONCE, nowSeconds: NOW })).sub,
        "alice",
      );
      assert.equal(jwksFetches, 2);

      // An unknown kid within the 30s cooldown window does not trigger another JWKS fetch.
      const unknownKidToken = await signJwt(
        { alg: "RS256", kid: "k-unknown", typ: "JWT" },
        idTokenClaims({ iss: issuer }),
        k2.privateKey,
        "RSASSA-PKCS1-v1_5",
      );
      await assert.rejects(
        verifyOidcIdToken(env, unknownKidToken, { nonce: NONCE, nowSeconds: NOW }),
        (error: unknown) =>
          error instanceof AuthError &&
          error.status === 401 &&
          error.message === "OIDC signing key was not found",
      );
      assert.equal(jwksFetches, 2);

      // A failing miss-refetch leaves the healthy cached JWKS intact with no extra fetch on retry.
      const outageIssuer = `https://outage-${Date.now()}.example.test`;
      let outageJwksFetches = 0;
      let failOutageJwks = false;
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `${outageIssuer}/.well-known/openid-configuration`) {
          return new Response(
            JSON.stringify({ issuer: outageIssuer, jwks_uri: `${outageIssuer}/jwks.json` }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === `${outageIssuer}/jwks.json`) {
          outageJwksFetches += 1;
          if (failOutageJwks) return new Response("upstream down", { status: 503 });
          return new Response(JSON.stringify({ keys: [jwk1] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return prevFetch(input);
      }) as typeof fetch;

      const outageEnv: IdentityEnvironment = {
        NOTEBOOK_CLOUD_OIDC_ISSUER: outageIssuer,
        NOTEBOOK_CLOUD_OIDC_CLIENT_ID: CLIENT_ID,
      };
      const goodOutageToken = await signJwt(
        { alg: "RS256", kid: "k1", typ: "JWT" },
        idTokenClaims({ iss: outageIssuer }),
        k1.privateKey,
        "RSASSA-PKCS1-v1_5",
      );
      const missOutageToken = await signJwt(
        { alg: "RS256", kid: "missing", typ: "JWT" },
        idTokenClaims({ iss: outageIssuer }),
        k1.privateKey,
        "RSASSA-PKCS1-v1_5",
      );
      assert.equal(
        (await verifyOidcIdToken(outageEnv, goodOutageToken, { nonce: NONCE, nowSeconds: NOW }))
          .sub,
        "alice",
      );
      assert.equal(outageJwksFetches, 1);

      failOutageJwks = true;
      await assert.rejects(
        verifyOidcIdToken(outageEnv, missOutageToken, { nonce: NONCE, nowSeconds: NOW }),
        (error: unknown) =>
          error instanceof AuthError &&
          error.status === 401 &&
          error.message === "OIDC signing key was not found",
      );
      assert.equal(outageJwksFetches, 2);

      // Healthy cached k1 still verifies with no extra fetch despite the failed miss-refetch.
      assert.equal(
        (await verifyOidcIdToken(outageEnv, goodOutageToken, { nonce: NONCE, nowSeconds: NOW }))
          .sub,
        "alice",
      );
      assert.equal(outageJwksFetches, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves serverSessionContext when NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS changes", () => {
    const origin = "https://pages.example.test";
    const base: ServerOidcEnvironment = {
      NOTEBOOK_CLOUD_OIDC_ISSUER: ISSUER,
      NOTEBOOK_CLOUD_OIDC_CLIENT_ID: CLIENT_ID,
    };
    const overlap: ServerOidcEnvironment = {
      ...base,
      NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS: "RS256,ML-DSA-65",
    };
    const retired: ServerOidcEnvironment = {
      ...base,
      NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS: "ML-DSA-87",
    };
    assert.equal(serverSessionContext(overlap, origin), serverSessionContext(base, origin));
    assert.equal(serverSessionContext(retired, origin), serverSessionContext(base, origin));
  });
});
