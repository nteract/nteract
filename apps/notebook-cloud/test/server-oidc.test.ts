import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { describe, it, type TestContext } from "node:test";
import { createLocalOidcIssuer } from "@nteract/local-oidc";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  D1Value,
  Env,
} from "../src/cloudflare-types.ts";
import {
  readCloudAppSession,
  appSessionAccountKey,
  appSessionConnectionIdentity,
  appSessionHasFreshVerifiedEmailDomain,
  NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS,
  readServerAppSession,
  sealServerSecret,
  openServerSecret,
  revokeServerSessionsFor,
  SERVER_SESSION_COOKIE,
} from "@nteract/session";
import {
  beginServerOidcLogin,
  completeServerOidcLogin,
  createServerSession,
  deleteServerOidcSession,
  renewalStep,
  serverOidcSessionStatus,
  ServerOidcIdentityRejected,
  ServerSessionGrantRejected,
  type ServerOidcAuthEvent,
  type RenewalStep,
  type ServerOidcEnvironment,
  type ServerSessionGrant,
  type ServerSessionProvider,
} from "../src/server-oidc.ts";
import { AuthError, type AuthenticatedConnection } from "../src/identity.ts";

// The repository's Node 20 type definitions predate node:sqlite, while the
// Node 22 test runtime provides it. This adapter executes actual SQLite SQL;
// it deliberately does not interpret the application's query strings.
type SqliteValue = string | number | null | Uint8Array;
interface SqliteStatement {
  all(...values: SqliteValue[]): Record<string, unknown>[];
  get(...values: SqliteValue[]): Record<string, unknown> | undefined;
  run(...values: SqliteValue[]): { changes: number | bigint };
}
interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => SqliteConnection;
};

class SqliteD1 implements D1Database {
  readonly sqlite = new DatabaseSync(":memory:");
  afterNextRead?: () => Promise<void>;
  prepare(sql: string): D1PreparedStatement {
    return new SqliteD1Statement(this.sqlite.prepare(sql), [], async () => {
      const afterRead = this.afterNextRead;
      this.afterNextRead = undefined;
      await afterRead?.();
    });
  }
  async exec(sql: string): Promise<D1Result> {
    this.sqlite.exec(sql);
    return { success: true, meta: {} };
  }
  async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.sqlite.exec("BEGIN");
    try {
      const results: D1Result<T>[] = [];
      for (const statement of statements) results.push(await statement.run<T>());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

class SqliteD1Statement implements D1PreparedStatement {
  constructor(
    private readonly statement: SqliteStatement,
    private readonly values: SqliteValue[] = [],
    private readonly afterRead?: () => Promise<void>,
  ) {}
  bind(...values: D1Value[]): D1PreparedStatement {
    return new SqliteD1Statement(
      this.statement,
      values.map((value) =>
        typeof value === "boolean"
          ? Number(value)
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : value,
      ),
      this.afterRead,
    );
  }
  async first<T>(column?: string): Promise<T | null> {
    const row = this.statement.get(...this.values);
    await this.afterRead?.();
    return ((column ? row?.[column] : row) as T | undefined) ?? null;
  }
  async run<T>(): Promise<D1Result<T>> {
    const result = this.statement.run(...this.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
  async all<T>(): Promise<D1Result<T>> {
    return { success: true, results: this.statement.all(...this.values) as T[], meta: {} };
  }
}

const ORIGIN = "https://pr-9000.preview.example";
const CLIENT_ID = "server-oidc-test-client";
const CLIENT_SECRET = "server-only-test-client-secret";
const LOGIN_COOKIE = "__Host-nteract_cloud_oidc_login";
const nowSeconds = () => Math.floor(Date.now() / 1000);
const noopProfile = async () => {};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function cookieFrom(response: Response, name: string): string {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie, `response must set ${name}`);
  return cookie.split(";", 1)[0]!;
}

function hasSessionCookie(response: Response): boolean {
  return response.headers
    .getSetCookie()
    .some(
      (cookie) => cookie.startsWith(`${SERVER_SESSION_COOKIE}=`) && !cookie.includes("Max-Age=0"),
    );
}

async function fixture(
  t: TestContext,
  options: { publicClient?: boolean; tokenTtlSeconds?: number } = {},
) {
  const db = new SqliteD1();
  const issuerUrl = `https://issuer-${crypto.randomUUID()}.example/auth`;
  const issuer = createLocalOidcIssuer({
    issuerUrl,
    clientId: CLIENT_ID,
    audience: "notebook-resource",
    users: { sub: "alice", email: "alice@example.com", name: "Alice" },
    allowRedirectUri: (uri) => uri === `${ORIGIN}/oidc`,
    defaultTokenTtlSeconds: options.tokenTtlSeconds ?? 300,
  });
  const env: Env = {
    NOTEBOOK_ROOMS: {
      idFromName: () => {
        throw new Error("auth must not access notebook rooms");
      },
      get: () => {
        throw new Error("auth must not access notebook rooms");
      },
    },
    DB: db,
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
    NOTEBOOK_CLOUD_OIDC_ISSUER: issuerUrl,
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: CLIENT_ID,
    NOTEBOOK_CLOUD_OIDC_AUDIENCE: "notebook-resource",
    NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: "user:test",
    NOTEBOOK_CLOUD_OIDC_JWKS_JSON: JSON.stringify(await issuer.jwks()),
    ...(options.publicClient ? {} : { NOTEBOOK_CLOUD_OIDC_CLIENT_SECRET: CLIENT_SECRET }),
    NOTEBOOK_CLOUD_OIDC_TOKEN_AUTH_METHOD: options.publicClient ? "none" : "client_secret_basic",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "test-session-encryption-key-with-at-least-32-bytes",
  };
  const originalFetch = globalThis.fetch;
  const calls: { grant: string; form: URLSearchParams; authorization: string | null }[] = [];
  const secrets: string[] = [CLIENT_SECRET, env.NOTEBOOK_CLOUD_APP_SESSION_SECRET!];
  const refreshTokens = new Map<string, string>();
  let refreshFailure: "unavailable" | "invalid_grant" | "auth_required" | undefined;
  let refreshGate:
    | { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> }
    | undefined;
  let tamperVerifier = false;
  let transformTokens: ((tokens: Record<string, string | number>) => Promise<void>) | undefined;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(
      new URL(request.url).origin,
      new URL(issuerUrl).origin,
      "unexpected network request",
    );
    assert.equal(init?.redirect, "manual", "provider requests must not follow redirects");
    assert.equal(request.headers.get("User-Agent"), "nteract-notebook-cloud/1.0");
    assert.equal(request.headers.get("Accept"), "application/json");
    if (new URL(request.url).pathname.endsWith("/token")) {
      const form = new URLSearchParams(await request.text());
      const grant = form.get("grant_type") ?? "";
      calls.push({
        grant,
        form: new URLSearchParams(form),
        authorization: request.headers.get("Authorization"),
      });
      assert.equal(
        request.headers.get("Authorization"),
        options.publicClient ? null : `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`,
      );
      assert.equal(form.get("client_secret"), null);
      if (grant === "refresh_token") {
        if (refreshGate) {
          refreshGate.entered.resolve();
          await refreshGate.release.promise;
        }
        if (refreshFailure === "unavailable")
          return new Response("provider unavailable", { status: 503 });
        if (refreshFailure === "auth_required")
          return Response.json({ error: { code: "auth_required" } }, { status: 403 });
        const opaque = form.get("refresh_token") ?? "";
        const providerToken = refreshTokens.get(opaque);
        if (refreshFailure === "invalid_grant" || !providerToken) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        // Consume the old grant before responding, as a rotating provider does.
        refreshTokens.delete(opaque);
        form.set("refresh_token", providerToken);
      }
      if (tamperVerifier) form.set("code_verifier", "a-different-verifier");
      const response = await issuer.handle(
        new Request(request.url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form,
        }),
      );
      assert.ok(response);
      if (!response.ok) return response;
      const tokens = (await response.json()) as Record<string, string | number>;
      const opaque = `provider-refresh-${crypto.randomUUID()}`;
      refreshTokens.set(opaque, String(tokens.refresh_token));
      tokens.refresh_token = opaque;
      secrets.push(String(tokens.access_token), String(tokens.id_token), opaque);
      await transformTokens?.(tokens);
      return Response.json(tokens);
    }
    const response = await issuer.handle(request);
    assert.ok(response);
    return response;
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.sqlite.close();
  });

  const request = (path = "/api/auth/session", cookie?: string) =>
    new Request(`${ORIGIN}${path}`, {
      headers: { ...(cookie ? { Cookie: cookie } : {}), Origin: ORIGIN },
    });
  const start = async (returnTo = "/n/test?mode=edit") => {
    const response = await beginServerOidcLogin(
      request(`/api/auth/login?return_to=${encodeURIComponent(returnTo)}`),
      env,
    );
    assert.equal(response.status, 302);
    const authorizationUrl = new URL(response.headers.get("Location")!);
    const cookie = cookieFrom(response, LOGIN_COOKIE);
    return { response, authorizationUrl, cookie };
  };
  const authorize = async (url: URL) => {
    const response = await issuer.handle(new Request(url));
    assert.ok(response);
    assert.equal(response.status, 302);
    return new URL(response.headers.get("Location")!);
  };
  const finish = (url: URL, cookie?: string, targetEnv = env) =>
    completeServerOidcLogin(
      new Request(url, {
        headers: cookie ? { Cookie: cookie } : {},
      }),
      targetEnv,
      noopProfile,
    );
  const login = async () => {
    const started = await start();
    const callback = await authorize(started.authorizationUrl);
    const response = await finish(callback, started.cookie);
    assert.equal(response.status, 303);
    return {
      ...started,
      callback,
      completed: response,
      sessionCookie: cookieFrom(response, SERVER_SESSION_COOKIE),
    };
  };
  const countRows = () =>
    Number(db.sqlite.prepare("SELECT count(*) AS n FROM oidc_server_sessions").get()!.n);
  const expireAccess = (remainingSeconds = 30) => {
    const expiry = nowSeconds() + remainingSeconds;
    db.sqlite
      .prepare(
        "UPDATE oidc_server_sessions SET access_expires_at = ?, session_json = json_set(session_json, '$.expiresAt', ?)",
      )
      .run(expiry, expiry);
  };
  return {
    env,
    db,
    calls,
    secrets,
    request,
    start,
    authorize,
    finish,
    login,
    countRows,
    expireAccess,
    mintToken: issuer.mintToken,
    setTokenTransform(transform: typeof transformTokens) {
      transformTokens = transform;
    },
    setRefreshFailure(value: typeof refreshFailure) {
      refreshFailure = value;
    },
    setTamperVerifier() {
      tamperVerifier = true;
    },
    gateRefresh() {
      refreshGate = { entered: deferred(), release: deferred() };
      return refreshGate;
    },
  };
}

describe("renewalStep", () => {
  const now = 1_000_000;
  const valid = now + 30;
  const expired = now - 1;
  const cases: [string, Parameters<typeof renewalStep>[0], RenewalStep][] = [
    [
      "unleased, proof valid",
      { access_expires_at: valid, lease: null, lease_until: 0, retry_after: 0 },
      "claim",
    ],
    [
      "unleased, proof expired",
      { access_expires_at: expired, lease: null, lease_until: 0, retry_after: 0 },
      "claim",
    ],
    [
      "unleased, proof ends this second",
      { access_expires_at: now, lease: null, lease_until: 0, retry_after: 0 },
      "claim",
    ],
    [
      "lease lapsed, proof valid",
      { access_expires_at: valid, lease: "l", lease_until: now - 1, retry_after: 0 },
      "end_abandoned",
    ],
    [
      "lease lapsed, proof expired",
      { access_expires_at: expired, lease: "l", lease_until: now - 1, retry_after: 0 },
      "end_abandoned",
    ],
    [
      "lease ends this second, proof valid",
      { access_expires_at: valid, lease: "l", lease_until: now, retry_after: 0 },
      "end_abandoned",
    ],
    [
      "lease live, proof valid",
      { access_expires_at: valid, lease: "l", lease_until: now + 1, retry_after: 0 },
      "keep_current",
    ],
    [
      "lease live, proof expired",
      { access_expires_at: expired, lease: "l", lease_until: now + 1, retry_after: 0 },
      "wait_for_owner",
    ],
    [
      "lease live, proof ends this second",
      { access_expires_at: now, lease: "l", lease_until: now + 1, retry_after: 0 },
      "wait_for_owner",
    ],
    [
      "backoff, proof valid",
      { access_expires_at: valid, lease: null, lease_until: 0, retry_after: now + 1 },
      "keep_current",
    ],
    [
      "backoff, proof expired",
      { access_expires_at: expired, lease: null, lease_until: 0, retry_after: now + 1 },
      "unavailable",
    ],
    [
      "backoff, proof ends this second",
      { access_expires_at: now, lease: null, lease_until: 0, retry_after: now + 1 },
      "unavailable",
    ],
    [
      "backoff ends this second, proof valid",
      { access_expires_at: valid, lease: null, lease_until: 0, retry_after: now },
      "claim",
    ],
    [
      "backoff ends this second, proof expired",
      { access_expires_at: expired, lease: null, lease_until: 0, retry_after: now },
      "claim",
    ],
    [
      "backoff and lapsed lease, proof valid",
      { access_expires_at: valid, lease: "l", lease_until: now, retry_after: now + 1 },
      "end_abandoned",
    ],
    [
      "backoff and live lease, proof expired",
      { access_expires_at: expired, lease: "l", lease_until: now + 1, retry_after: now + 1 },
      "unavailable",
    ],
  ];
  for (const [name, row, step] of cases)
    it(`${name}: ${step}`, () => assert.equal(renewalStep(row, now), step));
});

describe("server OIDC with SQLite persistence", { concurrency: false }, () => {
  it("logs only static reasons for rejected provider identity proofs", async (t) => {
    const f = await fixture(t);
    const records: Record<string, unknown>[] = [];
    t.mock.method(console, "warn", (_prefix: unknown, record: Record<string, unknown>) => {
      records.push(record);
    });
    for (const reason of [
      "id_token_missing",
      "id_token_nonce_invalid",
      "id_token_audience_invalid",
      "id_token_issuer_invalid",
      "id_token_expiry_invalid",
      "token_subject_mismatch",
      "token_signature_invalid",
    ]) {
      const started = await f.start();
      const nonce = started.authorizationUrl.searchParams.get("nonce")!;
      const sensitiveSubject = "private-provider-subject";
      f.setTokenTransform(async (tokens) => {
        if (reason === "id_token_missing") {
          delete tokens.id_token;
          return;
        }
        if (reason === "token_signature_invalid") {
          const pieces = String(tokens.id_token).split(".");
          pieces[2] = (pieces[2]!.startsWith("A") ? "B" : "A") + pieces[2]!.slice(1);
          tokens.id_token = pieces.join(".");
          return;
        }
        tokens.id_token = await f.mintToken(
          {
            sub: reason === "token_subject_mismatch" ? sensitiveSubject : "alice",
            aud: reason === "id_token_audience_invalid" ? "wrong-private-client" : CLIENT_ID,
            nonce: reason === "id_token_nonce_invalid" ? "wrong-private-nonce" : nonce,
            ...(reason === "id_token_issuer_invalid"
              ? { iss: "https://private-issuer.example" }
              : {}),
          },
          { ttlSeconds: reason === "id_token_expiry_invalid" ? -180 : 300 },
        );
      });
      const callback = await f.authorize(started.authorizationUrl);
      assert.equal((await f.finish(callback, started.cookie)).status, 400);
      const record = records.at(-1)!;
      assert.equal(record.event, "auth.server_callback.failed");
      assert.equal(record.phase, "identity_validation");
      assert.equal(record.kind, "validation_or_storage");
      assert.equal(record.reason, reason);
      assert.equal(f.countRows(), 0);
      const logged = JSON.stringify(record);
      for (const secret of [
        ...f.secrets,
        nonce,
        sensitiveSubject,
        callback.href,
        "wrong-private-client",
        "wrong-private-nonce",
        "https://private-issuer.example",
      ])
        assert.equal(logged.includes(secret), false);
    }
  });

  it("classifies a UserInfo subject rejection without logging its response claims", async (t) => {
    const f = await fixture(t);
    f.env.NOTEBOOK_CLOUD_OIDC_USERINFO = "true";
    const records: Record<string, unknown>[] = [];
    t.mock.method(console, "warn", (_prefix: unknown, record: Record<string, unknown>) => {
      records.push(record);
    });
    const original = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname.endsWith("/userinfo")
        ? Response.json({ sub: "private-different-subject", email: "private-person@example.com" })
        : original(input, init),
    );
    const started = await f.start();
    const callback = await f.authorize(started.authorizationUrl);
    assert.equal((await f.finish(callback, started.cookie)).status, 400);
    const record = records.at(-1)!;
    assert.equal(record.phase, "identity_validation");
    assert.equal(record.reason, "userinfo_subject_invalid");
    assert.equal(f.countRows(), 0);
    assert.doesNotMatch(
      JSON.stringify(record),
      /private-different-subject|private-person@example.com/,
    );
  });

  it("never logs arbitrary exception messages or matches a secret-bearing message prefix", async (t) => {
    const f = await fixture(t);
    const records: Record<string, unknown>[] = [];
    t.mock.method(console, "warn", (_prefix: unknown, record: Record<string, unknown>) => {
      records.push(record);
    });
    const privateText = "token=private-bearer profile=private-person@example.com";
    for (const error of [
      new Error(`OIDC ID token nonce is invalid: ${privateText}`),
      new AuthError(`OIDC token contains invalid JSON: ${privateText}`, 401),
    ]) {
      const started = await f.start();
      const callback = await f.authorize(started.authorizationUrl);
      const response = await completeServerOidcLogin(
        new Request(callback, { headers: { Cookie: started.cookie } }),
        f.env,
        async () => {
          throw error;
        },
      );
      assert.equal(response.status, 400);
      const record = records.at(-1)!;
      assert.equal(record.phase, "session_storage");
      assert.equal(
        record.reason,
        error instanceof AuthError ? "oidc_auth_validation_failed" : undefined,
      );
      assert.equal(JSON.stringify(record).includes(privateText), false);
      assert.equal(JSON.stringify(record).includes(error.message), false);
      assert.equal(f.countRows(), 0);
    }
  });

  it("rejects discovery redirects and returns a readable private error", async (t) => {
    const f = await fixture(t);
    const redirected = t.mock.method(
      globalThis,
      "fetch",
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(init?.redirect, "manual");
        return new Response(null, {
          status: 302,
          headers: { Location: "https://untrusted.example/" },
        });
      },
    );
    const response = await beginServerOidcLogin(f.request("/api/auth/oidc/login"), f.env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Content-Type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Location"), null);
    assert.equal(response.headers.get("Set-Cookie"), null);
    assert.equal(redirected.mock.callCount(), 1);
    assert.equal(
      f.db.sqlite.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get()!.n,
      0,
    );
  });

  it("never forwards code-exchange credentials through a provider redirect", async (t) => {
    const f = await fixture(t);
    const started = await f.start();
    const callback = await f.authorize(started.authorizationUrl);
    const original = globalThis.fetch;
    let exchanges = 0;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith("/token")) {
        exchanges += 1;
        assert.equal(init?.redirect, "manual");
        assert.ok(new Headers(init?.headers).get("Authorization"));
        return new Response(null, {
          status: 307,
          headers: { Location: "https://untrusted.example/token" },
        });
      }
      return original(input, init);
    });
    const response = await f.finish(callback, started.cookie);
    assert.equal(response.status, 400);
    assert.equal(hasSessionCookie(response), false);
    assert.equal(response.headers.get("Location"), null);
    assert.equal(exchanges, 1);
    assert.equal(f.countRows(), 0);
  });

  it("completes PKCE login and reads the same identity through the app session gate", async (t) => {
    const f = await fixture(t);
    const login = await f.login();
    assert.equal(login.authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(login.authorizationUrl.searchParams.get("redirect_uri"), `${ORIGIN}/oidc`);
    assert.ok(login.authorizationUrl.searchParams.get("nonce"));
    assert.equal(login.completed.headers.get("Location"), "/n/test?mode=edit");
    assert.equal(login.completed.headers.get("Cache-Control"), "no-store");
    assert.equal(login.completed.headers.get("Referrer-Policy"), "no-referrer");
    const tokenRequest = f.calls.find((call) => call.grant === "authorization_code")!;
    const verifier = tokenRequest.form.get("code_verifier")!;
    const challenge = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    assert.equal(login.authorizationUrl.searchParams.get("code_challenge"), challenge);
    assert.equal(
      f.db.sqlite.prepare("SELECT count(*) AS n FROM oidc_login_transactions").get()!.n,
      0,
    );
    const request = f.request(undefined, login.sessionCookie);
    const identity = await readCloudAppSession(f.env, request);
    assert.equal(identity?.principal, "user:test:alice");
    assert.equal(identity?.displayName, "Alice");
    const status = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.equal(body.session.cache_key, identity?.cacheKey);
    assert.equal(body.session.display_name, "Alice");
    assert.deepEqual(Object.keys(body.session).sort(), [
      "cache_key",
      "display_name",
      "expires_at",
      "provider",
    ]);
    assert.equal(f.calls.length, 1, "reading a fresh session never exchanges tokens again");

    const visible =
      [login.completed.headers, status.headers]
        .map((headers) => JSON.stringify([...headers]))
        .join("\n") + JSON.stringify(body);
    for (const secret of [...f.secrets, verifier]) assert.equal(visible.includes(secret), false);
    const row = f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    for (const secret of f.secrets) assert.equal(JSON.stringify(row).includes(secret), false);
    assert.match(login.completed.headers.get("Set-Cookie")!, /HttpOnly; Secure; SameSite=Lax/);
    assert.doesNotMatch(login.completed.headers.get("Set-Cookie")!, /Domain=/i);
  });

  it("negotiates a canonical account key without catalog initialization on a cold binding", async (t) => {
    const f = await fixture(t);
    const login = await f.login();
    for (const migration of [
      "0001_initial",
      "0003_notebook_acl",
      "0004_notebook_acl_public_check",
      "0007_principal_account_links",
    ]) {
      f.db.sqlite.exec(
        await readFile(new URL(`../migrations/${migration}.sql`, import.meta.url), "utf8"),
      );
    }
    f.db.sqlite
      .prepare(
        "INSERT INTO principal_account_links (transport_principal,canonical_principal,provider) VALUES (?,?,'oidc')",
      )
      .run("user:test:alice", "account:test:alice");
    f.db.sqlite
      .prepare(
        "INSERT INTO notebooks (id,owner_principal,latest_revision_id) VALUES ('historical-private','account:test:alice','published-revision')",
      )
      .run();
    const queries: string[] = [];
    const coldEnv = {
      ...f.env,
      DB: {
        prepare(sql: string) {
          queries.push(sql);
          return f.db.prepare(sql);
        },
        exec: f.db.exec.bind(f.db),
        batch: f.db.batch.bind(f.db),
      },
    };
    const request = f.request(undefined, login.sessionCookie);
    request.headers.set("X-Nteract-Session-Account-Key", "1");
    const session = await readCloudAppSession(f.env, request);
    assert.ok(session);
    const expected = await appSessionAccountKey(f.env, session, "account:test:alice");
    const first = await serverOidcSessionStatus(request, coldEnv, noopProfile);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).session.account_key, expected);
    assert.equal(
      f.db.sqlite
        .prepare("SELECT count(*) AS n FROM notebook_acl WHERE subject_kind='public'")
        .get()!.n,
      0,
    );
    const catalogQueries = queries.filter(
      (sql) => !sql.includes("oidc_server_sessions") && !sql.includes("oidc_login_transactions"),
    );
    assert.equal(catalogQueries.length, 1);
    assert.match(catalogQueries[0]!, /^SELECT canonical_principal\s+FROM principal_account_links/);
    f.expireAccess();
    const second = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal((await second.json()).session.account_key, expected);
    f.db.sqlite
      .prepare("UPDATE principal_account_links SET canonical_principal='account:test:other'")
      .run();
    const switched = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.notEqual((await switched.json()).session.account_key, expected);
  });

  it("falls back only for an absent account-link table and fails closed on storage outages", async (t) => {
    const f = await fixture(t);
    const login = await f.login();
    const request = f.request(undefined, login.sessionCookie);
    request.headers.set("X-Nteract-Session-Account-Key", "1");
    const session = await readCloudAppSession(f.env, request);
    assert.ok(session);
    const response = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(response.status, 200);
    assert.equal(
      (await response.json()).session.account_key,
      await appSessionAccountKey(f.env, session),
    );
    assert.equal(
      f.db.sqlite
        .prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='principal_account_links'")
        .get()!.n,
      0,
    );
    const originalPrepare = f.db.prepare.bind(f.db);
    t.mock.method(f.db, "prepare", (sql: string) => {
      if (sql.includes("principal_account_links")) throw new Error("D1 unavailable");
      return originalPrepare(sql);
    });
    assert.equal((await serverOidcSessionStatus(request, f.env, noopProfile)).status, 503);
    const legacy = await serverOidcSessionStatus(
      f.request(undefined, login.sessionCookie),
      f.env,
      noopProfile,
    );
    assert.equal(legacy.status, 200, "legacy status does not depend on the catalog");
    assert.equal("account_key" in (await legacy.json()).session, false);
  });

  it("rejects wrong state, missing or wrong browser cookies and callback replay", async (t) => {
    const f = await fixture(t);
    const started = await f.start();
    const callback = await f.authorize(started.authorizationUrl);
    const wrongState = new URL(callback);
    wrongState.searchParams.set("state", "a".repeat(43));
    for (const [url, cookie] of [
      [wrongState, started.cookie],
      [callback, undefined],
      [callback, `${LOGIN_COOKIE}=wrong-browser`],
    ] as const) {
      const response = await f.finish(url, cookie);
      assert.equal(response.status, 400);
      assert.equal(hasSessionCookie(response), false);
    }
    assert.equal(f.calls.length, 0, "unbound callbacks never reach token exchange");
    assert.equal((await f.finish(callback, started.cookie)).status, 303);
    assert.equal((await f.finish(callback, started.cookie)).status, 400);
    assert.equal(f.calls.length, 1);
    assert.equal(f.countRows(), 1);
  });

  it("rejects expired transactions, duplicate state and callbacks on another preview", async (t) => {
    const f = await fixture(t);
    const started = await f.start();
    const callback = await f.authorize(started.authorizationUrl);
    const duplicate = new URL(callback);
    duplicate.searchParams.append("state", callback.searchParams.get("state")!);
    assert.equal((await f.finish(duplicate, started.cookie)).status, 400);
    assert.equal(
      (
        await f.finish(callback, started.cookie, {
          ...f.env,
          NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://another.preview.example",
        })
      ).status,
      400,
    );
    f.db.sqlite.prepare("UPDATE oidc_login_transactions SET expires_at = ?").run(nowSeconds() - 1);
    assert.equal((await f.finish(callback, started.cookie)).status, 400);
    assert.equal(f.calls.length, 0);
    assert.equal(f.countRows(), 0);
  });

  it("renders a refused callback as an HTML page and logs only its coded reason", async (t) => {
    const f = await fixture(t);
    const records: Record<string, unknown>[] = [];
    t.mock.method(console, "warn", (_prefix: unknown, record: Record<string, unknown>) => {
      records.push(record);
    });
    const started = await f.start();
    const callback = await f.authorize(started.authorizationUrl);
    const providerError = new URL(callback);
    providerError.searchParams.set("error", "access_denied");
    const malformed = new URL(callback);
    malformed.searchParams.delete("code");
    for (const [url, cookie, reason] of [
      [providerError, started.cookie, "provider_error"],
      [malformed, started.cookie, "callback_malformed"],
      // Sign-in started in another browser context, such as an in-app browser.
      [callback, undefined, "login_binding_missing"],
      [callback, `${LOGIN_COOKIE}=${"b".repeat(43)}`, "login_transaction_missing"],
    ] as const) {
      const response = await f.finish(url, cookie);
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("Content-Type"), "text/html; charset=utf-8");
      assert.equal(response.headers.get("Content-Disposition"), null);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(hasSessionCookie(response), false);
      const body = await response.text();
      assert.match(body, /^<!doctype html>/);
      assert.match(body, /<a href="\/api\/auth\/oidc\/login">Sign in again<\/a>/);
      assert.match(body, /<a href="\/">Return to the notebook site<\/a>/);
      for (const secret of [reason, callback.searchParams.get("state")!, "access_denied"])
        assert.equal(body.includes(secret), false, `the page must not reveal ${secret}`);
      assert.deepEqual(
        {
          phase: records.at(-1)!.phase,
          kind: records.at(-1)!.kind,
          reason: records.at(-1)!.reason,
        },
        { phase: "callback_transaction", kind: "callback_rejected", reason },
      );
    }
    assert.equal(f.calls.length, 0, "refused callbacks never reach token exchange");
    const custom = await completeServerOidcLogin(new Request(callback), f.env, noopProfile, {
      failurePage: ({ status, accountRejected }) =>
        new Response(`custom ${accountRejected}`, { status }),
    });
    assert.equal(custom.status, 400);
    assert.equal(await custom.text(), "custom false");
    assert.match(custom.headers.getSetCookie().join("\n"), /Max-Age=0/);
    assert.equal(
      (await f.finish(callback, started.cookie)).status,
      303,
      "refusals that never matched the transaction leave it usable",
    );
    const denied = await f.start();
    const deniedResponse = await completeServerOidcLogin(
      new Request(await f.authorize(denied.authorizationUrl), {
        headers: { Cookie: denied.cookie },
      }),
      f.env,
      async () => {
        throw new ServerOidcIdentityRejected();
      },
    );
    assert.equal(deniedResponse.status, 403);
    assert.equal(deniedResponse.headers.get("Content-Type"), "text/html; charset=utf-8");
    assert.match(await deniedResponse.text(), /cannot access this application/);
  });

  it("reports sign-in and session outcomes to an optional audit listener", async (t) => {
    const f = await fixture(t);
    t.mock.method(console, "warn", () => {});
    const events: ServerOidcAuthEvent[] = [];
    const onAuthEvent = (event: ServerOidcAuthEvent) => events.push(event);
    const started = await f.start();
    const callback = await f.authorize(started.authorizationUrl);
    // A refused callback, then the same transaction completing.
    const refused = await completeServerOidcLogin(new Request(callback), f.env, noopProfile, {
      onAuthEvent,
    });
    assert.equal(refused.status, 400);
    const completed = await completeServerOidcLogin(
      new Request(callback, { headers: { Cookie: started.cookie } }),
      f.env,
      noopProfile,
      {
        onAuthEvent: (event) => {
          onAuthEvent(event);
          throw new Error("a listener failure never changes sign-in");
        },
      },
    );
    assert.equal(completed.status, 303);
    assert.equal(hasSessionCookie(completed), true);
    // The provider then refuses the session's refresh.
    const request = f.request(undefined, cookieFrom(completed, SERVER_SESSION_COOKIE));
    f.expireAccess();
    f.setRefreshFailure("invalid_grant");
    const status = await serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    assert.equal((await status.json()).session, null);
    assert.deepEqual(events, [
      {
        type: "sign_in_failed",
        phase: "callback_transaction",
        kind: "callback_rejected",
        reason: "login_binding_missing",
        outcome: "failure_page",
      },
      { type: "sign_in", principal: "user:test:alice" },
      { type: "session_expired", principal: "user:test:alice", reason: "refresh_rejected" },
    ]);
    const text = JSON.stringify(events);
    for (const secret of [...f.secrets, callback.searchParams.get("state")!, started.cookie])
      assert.equal(text.includes(secret), false);
  });

  it("reports an abandoned refresh lease once as an expired session", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    const gate = f.gateRefresh();
    const stalledOwner = serverOidcSessionStatus(request, f.env, noopProfile);
    await gate.entered.promise;
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET lease_until = ?").run(nowSeconds() - 1);
    const sessionId = String(f.db.sqlite.prepare("SELECT id FROM oidc_server_sessions").get()!.id);
    const records: Record<string, unknown>[] = [];
    t.mock.method(console, "warn", (_prefix: unknown, record: Record<string, unknown>) => {
      records.push(record);
    });
    const events: ServerOidcAuthEvent[] = [];
    const onAuthEvent = (event: ServerOidcAuthEvent) => events.push(event);
    await serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    await serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    gate.release.resolve();
    await stalledOwner;
    assert.deepEqual(events, [
      { type: "session_expired", principal: "user:test:alice", reason: "lease_abandoned" },
    ]);
    const expired = records.filter((record) => record.event === "auth.server_session.expired");
    assert.equal(expired.length, 1);
    const { timestamp, ...fields } = expired[0]!;
    assert.equal(typeof timestamp, "string");
    assert.deepEqual(fields, {
      service: "nteract-notebook-cloud",
      event: "auth.server_session.expired",
      phase: "refresh",
      kind: "lease_abandoned",
    });
    const logged = JSON.stringify(records);
    for (const secret of [...f.secrets, sessionId, sessionCookie.split("=")[1]!, "alice"])
      assert.equal(logged.includes(secret), false);
  });

  it("sends an already signed-in browser home when a used callback arrives again", async (t) => {
    const f = await fixture(t);
    const login = await f.login();
    const replay = (cookie: string, homePath?: string) =>
      completeServerOidcLogin(
        new Request(login.callback, { headers: { Cookie: cookie } }),
        f.env,
        noopProfile,
        homePath ? { homePath } : {},
      );
    for (const [cookie, homePath, location] of [
      [`${login.cookie}; ${login.sessionCookie}`, undefined, "/"],
      [login.sessionCookie, "/pages", "/pages"],
      [login.sessionCookie, "https://attacker.example/", "/"],
    ] as const) {
      const response = await replay(cookie, homePath);
      assert.equal(response.status, 303);
      assert.equal(response.headers.get("Location"), location);
      assert.equal(hasSessionCookie(response), false, "a replay never mints a session");
    }
    assert.equal(f.calls.length, 1);
    assert.equal(f.countRows(), 1);
    // Without a live session the same replay is a failure, not a redirect.
    assert.equal((await replay(login.cookie)).status, 400);
    await deleteServerOidcSession(f.request(undefined, login.sessionCookie), f.env);
    assert.equal((await replay(login.sessionCookie)).status, 400);
  });

  it("enforces provider PKCE and signed ID-token nonce rather than trusting the callback", async (t) => {
    const f = await fixture(t);
    const nonceAttempt = await f.start();
    nonceAttempt.authorizationUrl.searchParams.set("nonce", "attacker-nonce");
    const nonceResponse = await f.finish(
      await f.authorize(nonceAttempt.authorizationUrl),
      nonceAttempt.cookie,
    );
    assert.equal(nonceResponse.status, 400);
    assert.equal(f.countRows(), 0);
    const pkceAttempt = await f.start();
    const callback = await f.authorize(pkceAttempt.authorizationUrl);
    f.setTamperVerifier();
    assert.equal((await f.finish(callback, pkceAttempt.cookie)).status, 400);
    assert.equal(f.countRows(), 0);
    assert.equal(
      (await f.finish(callback, pkceAttempt.cookie)).status,
      400,
      "failed exchange consumes the transaction",
    );
  });

  it("rejects foreign login origins and refuses external or auth-loop return URLs", async (t) => {
    const f = await fixture(t);
    for (const headers of [
      new Headers({ Origin: "https://attacker.example" }),
      new Headers({ "Sec-Fetch-Site": "cross-site" }),
    ]) {
      const response = await beginServerOidcLogin(
        new Request(`${ORIGIN}/api/auth/login`, { headers }),
        f.env,
      );
      assert.equal(response.status, 403);
    }
    for (const returnTo of [
      "https://attacker.example",
      "//attacker.example",
      "/\\attacker.example",
      "/oidc",
      "/api/auth/login",
    ]) {
      const started = await f.start(returnTo);
      const response = await f.finish(await f.authorize(started.authorizationUrl), started.cookie);
      assert.equal(response.status, 303);
      assert.equal(response.headers.get("Location"), "/");
    }
  });

  it("serializes concurrent refresh and stores the provider's rotated refresh token", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const original = await readCloudAppSession(f.env, request);
    f.expireAccess();
    const gate = f.gateRefresh();
    const first = serverOidcSessionStatus(request, f.env, noopProfile);
    await gate.entered.promise;
    const second = serverOidcSessionStatus(request, f.env, noopProfile);
    gate.release.resolve();
    const responses = await Promise.all([first, second]);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).session.cache_key, original?.cacheKey);
    }
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
    f.expireAccess();
    assert.equal((await serverOidcSessionStatus(request, f.env, noopProfile)).status, 200);
    const refreshes = f.calls.filter((call) => call.grant === "refresh_token");
    assert.equal(refreshes.length, 2);
    assert.notEqual(
      refreshes[0]!.form.get("refresh_token"),
      refreshes[1]!.form.get("refresh_token"),
    );
    assert.equal(
      f.db.sqlite.prepare("SELECT generation FROM oidc_server_sessions").get()!.generation,
      2,
    );
  });

  it("holds a renewal from its lease claim until it saves the renewed grant", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const row = () => f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    const before = row();
    f.expireAccess();
    const gate = f.gateRefresh();
    const held: Promise<unknown>[] = [];
    const status = serverOidcSessionStatus(request, f.env, noopProfile, {
      hold: (work) => held.push(work),
    });
    await gate.entered.promise;
    assert.equal(held.length, 1, "the renewal is held before the provider answers");
    const settled = { done: false };
    void held[0]!.then(() => (settled.done = true));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled.done, false, "the hold is pending while the provider answers");
    assert.ok(row().lease, "the renewal holds the lease while it runs");
    gate.release.resolve();
    assert.equal(await held[0], undefined);
    const after = row();
    assert.equal(after.lease, null);
    assert.equal(after.generation, Number(before.generation) + 1);
    assert.notEqual(after.sealed, before.sealed, "the row holds the renewed grant");
    assert.ok(Number(after.access_expires_at) > nowSeconds() + 30);
    assert.equal((await status).status, 200);
    assert.equal(held.length, 1);
  });

  it("holds a failed renewal until it releases the lease, and the hold never rejects", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    f.setRefreshFailure("unavailable");
    const gate = f.gateRefresh();
    const held: Promise<unknown>[] = [];
    const status = serverOidcSessionStatus(request, f.env, noopProfile, {
      hold: (work) => held.push(work),
    });
    await gate.entered.promise;
    assert.equal(held.length, 1);
    gate.release.resolve();
    assert.equal(await held[0], undefined, "a failed renewal still fulfils its hold");
    const row = f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    assert.equal(row.lease, null);
    assert.equal(row.lease_until, 0);
    assert.ok(Number(row.retry_after) > nowSeconds());
    await status;
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
  });

  it("logout during an in-flight refresh cannot recreate the revoked session", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    const gate = f.gateRefresh();
    const pending = serverOidcSessionStatus(request, f.env, noopProfile);
    await gate.entered.promise;
    const logout = await deleteServerOidcSession(request, f.env);
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("Set-Cookie")!, /Max-Age=0/);
    assert.equal(await readCloudAppSession(f.env, request), null);
    gate.release.resolve();
    const completed = await pending;
    assert.equal(completed.status, 200);
    assert.equal((await completed.json()).session, null);
    assert.equal(hasSessionCookie(completed), false);
    assert.equal(f.countRows(), 0);
    assert.equal(await readCloudAppSession(f.env, request), null);
  });

  it("requires sign-in after an expired refresh lease and discards a late owner's response", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    const gate = f.gateRefresh();
    const stalledOwner = serverOidcSessionStatus(request, f.env, noopProfile);
    await gate.entered.promise;
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET lease_until = ?").run(nowSeconds() - 1);
    const afterCrash = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(afterCrash.status, 200);
    assert.equal((await afterCrash.json()).session, null);
    assert.equal(f.countRows(), 0);
    gate.release.resolve();
    const lateResponse = await stalledOwner;
    assert.equal(lateResponse.status, 200);
    assert.equal((await lateResponse.json()).session, null);
    assert.equal(f.countRows(), 0);
    assert.equal(
      f.calls.filter((call) => call.grant === "refresh_token").length,
      1,
      "an expired lease must never retry the possibly consumed refresh token",
    );
  });

  it("never lets a reader with a pre-lease snapshot take over a lease that lapsed since", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    const events: ServerOidcAuthEvent[] = [];
    const onAuthEvent = (event: ServerOidcAuthEvent) => events.push(event);
    // The stale reader loads the row while it has no lease, then stalls.
    const read = deferred();
    const resume = deferred();
    f.db.afterNextRead = async () => {
      read.resolve();
      await resume.promise;
    };
    const staleReader = serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    await read.promise;
    // The owner claims the lease and is held inside the provider exchange
    // until its lease has lapsed.
    const ownerGate = f.gateRefresh();
    const owner = serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    await ownerGate.entered.promise;
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET lease_until = ?").run(nowSeconds() - 1);
    // The owner still waits on its own gate; a second exchange would enter
    // this one. Hold the owner until the stale reader has answered or
    // exchanged, so the owner's write cannot decide the outcome first.
    const takeoverGate = f.gateRefresh();
    resume.resolve();
    await Promise.race([staleReader, takeoverGate.entered.promise]);
    takeoverGate.release.resolve();
    ownerGate.release.resolve();
    const [staleResponse, lateResponse] = await Promise.all([staleReader, owner]);
    assert.equal(
      f.calls.filter((call) => call.grant === "refresh_token").length,
      1,
      "a lapsed lease must never be taken over by a reader that did not see it",
    );
    for (const response of [staleResponse, lateResponse]) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).session, null);
      assert.equal(hasSessionCookie(response), false);
    }
    assert.equal(f.countRows(), 0);
    assert.deepEqual(events, [
      { type: "session_expired", principal: "user:test:alice", reason: "lease_abandoned" },
    ]);
  });

  // In both tests the owner's lease has lapsed, but it saves its renewal in
  // the gap between another request's read of the row and that request's
  // delete. The delete misses, and the other request must answer with the
  // renewed session, not sign the browser out of it.
  it("keeps a renewal its late owner saved after a new request read the lapsed lease", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    const events: ServerOidcAuthEvent[] = [];
    const onAuthEvent = (event: ServerOidcAuthEvent) => events.push(event);
    const gate = f.gateRefresh();
    const owner = serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    await gate.entered.promise;
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET lease_until = ?").run(nowSeconds() - 1);
    f.db.afterNextRead = async () => {
      gate.release.resolve();
      await owner;
    };
    const response = await serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).session);
    assert.equal(hasSessionCookie(response), true);
    assert.ok((await (await owner).json()).session);
    assert.equal(f.countRows(), 1);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
    assert.deepEqual(events, []);
  });

  it("keeps a renewal its late owner saved after a waiting request read the lapsed lease", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    const events: ServerOidcAuthEvent[] = [];
    const onAuthEvent = (event: ServerOidcAuthEvent) => events.push(event);
    const gate = f.gateRefresh();
    const owner = serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    await gate.entered.promise;
    // Only a check whose proof has expired waits for the owner.
    f.expireAccess(-1);
    // The waiter first reads a live lease. The lease lapses before its claim,
    // and the owner saves right after the waiter's next read.
    f.db.afterNextRead = async () => {
      f.db.sqlite.prepare("UPDATE oidc_server_sessions SET lease_until = ?").run(nowSeconds() - 1);
      f.db.afterNextRead = async () => {
        gate.release.resolve();
        await owner;
      };
    };
    const response = await serverOidcSessionStatus(request, f.env, noopProfile, { onAuthEvent });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).session);
    assert.equal(hasSessionCookie(response), true);
    assert.ok((await (await owner).json()).session);
    assert.equal(f.countRows(), 1);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
    assert.deepEqual(events, []);
  });

  it("rejects ciphertext swapped between login transactions or session records", async (t) => {
    const f = await fixture(t);
    const first = await f.start();
    await f.start();
    const transactions = f.db.sqlite
      .prepare("SELECT state_hash, sealed FROM oidc_login_transactions ORDER BY rowid")
      .all();
    f.db.sqlite
      .prepare("UPDATE oidc_login_transactions SET sealed = ? WHERE state_hash = ?")
      .run(String(transactions[1]!.sealed), String(transactions[0]!.state_hash));
    const callback = await f.authorize(first.authorizationUrl);
    assert.equal((await f.finish(callback, first.cookie)).status, 400);
    assert.equal(f.calls.length, 0, "bad ciphertext is rejected before any code exchange");
    assert.equal(f.countRows(), 0);

    const login = await f.login();
    await f.login();
    const sessions = f.db.sqlite
      .prepare("SELECT id, sealed FROM oidc_server_sessions ORDER BY rowid")
      .all();
    f.db.sqlite
      .prepare("UPDATE oidc_server_sessions SET sealed = ? WHERE id = ?")
      .run(String(sessions[1]!.sealed), String(sessions[0]!.id));
    f.expireAccess(-1);
    const request = f.request(undefined, login.sessionCookie);
    // A seal bound to another row never opens here: the session ends cleanly.
    const status = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(status.status, 200);
    assert.equal((await status.json()).session, null);
    assert.match(status.headers.get("Set-Cookie")!, /Max-Age=0/);
    assert.equal(await readCloudAppSession(f.env, request), null);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 0);
    assert.equal(f.countRows(), 1, "only the tampered row is removed");
  });

  it("rejects encrypted login and refresh credentials with a different deployment key", async (t) => {
    const f = await fixture(t);
    const wrongKey = {
      ...f.env,
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: "different-deployment-key-with-at-least-32-bytes",
    };
    const started = await f.start();
    const callback = await f.authorize(started.authorizationUrl);
    assert.equal((await f.finish(callback, started.cookie, wrongKey)).status, 400);
    assert.equal(f.calls.length, 0);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    assert.ok(await readCloudAppSession(f.env, request));
    assert.equal(await readCloudAppSession(wrongKey, request), null);
    const signedOut = await serverOidcSessionStatus(request, wrongKey, noopProfile);
    assert.equal(signedOut.status, 200);
    assert.equal((await signedOut.json()).session, null);
    assert.match(signedOut.headers.get("Set-Cookie")!, /Max-Age=0/);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 0);
    assert.equal(f.countRows(), 1, "key mismatch does not destroy the recoverable session record");
  });

  it("keeps sessions, refresh and logout working across a keyring rotation", async (t) => {
    const f = await fixture(t);
    const legacy = f.env.NOTEBOOK_CLOUD_APP_SESSION_SECRET!;
    const next = "rotated-session-key-with-at-least-thirty-two-bytes";
    // A session from the single-secret configuration: bare `iv.ct` seal, k1 id.
    const old = await f.login();
    const before = f.db.sqlite.prepare("SELECT id, sealed FROM oidc_server_sessions").get()!;
    assert.equal(String(before.sealed).split(".").length, 2);

    const rotated: Env = {
      ...f.env,
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({
        active: "k2",
        keys: { k1: legacy, k2: next },
      }),
    };
    const oldRequest = f.request(undefined, old.sessionCookie);
    assert.ok(await readCloudAppSession(rotated, oldRequest), "a k1 session still reads");

    // Refresh reseals the bundle under k2 and keeps the row's k1 id.
    f.expireAccess();
    const refreshed = await serverOidcSessionStatus(oldRequest, rotated, noopProfile);
    assert.equal(refreshed.status, 200);
    assert.ok((await refreshed.json()).session);
    const after = f.db.sqlite.prepare("SELECT id, sealed FROM oidc_server_sessions").get()!;
    assert.equal(after.id, before.id);
    assert.match(String(after.sealed), /^k2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    // A new sign-in under the keyring uses k2 for the id and the seal.
    const fresh = await (async () => {
      const started = await f.start();
      const callback = await f.authorize(started.authorizationUrl);
      const response = await f.finish(callback, started.cookie, rotated);
      assert.equal(response.status, 303);
      return cookieFrom(response, SERVER_SESSION_COOKIE);
    })();
    const freshRequest = f.request(undefined, fresh);
    assert.ok(await readCloudAppSession(rotated, freshRequest));
    assert.equal(
      await readCloudAppSession(f.env, freshRequest),
      null,
      "the single k1 secret can't find a k2 session id",
    );

    // Logout finds the old row by its k1 id.
    assert.equal((await deleteServerOidcSession(oldRequest, rotated)).status, 200);
    assert.equal(f.countRows(), 1);
    assert.equal(await readCloudAppSession(rotated, oldRequest), null);

    // After retiring k1 the k2 session survives.
    const retired = {
      ...f.env,
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({ active: "k2", keys: { k2: next } }),
    };
    assert.ok(await readCloudAppSession(retired, freshRequest));
  });

  it("keeps a late owner's renewal when the reader can't open the seal it replaced", async (t) => {
    const f = await fixture(t);
    const legacy = f.env.NOTEBOOK_CLOUD_APP_SESSION_SECRET!;
    const next = "rotated-session-key-with-at-least-thirty-two-bytes";
    const withKeys = (active: string, keys: Record<string, string>): Env => ({
      ...f.env,
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({ active, keys }),
    });
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    // The row keeps its k1 id and is resealed under k2.
    f.expireAccess();
    const rotated = withKeys("k2", { k1: legacy, k2: next });
    assert.equal((await serverOidcSessionStatus(request, rotated, noopProfile)).status, 200);
    const sealed = () =>
      String(f.db.sqlite.prepare("SELECT sealed FROM oidc_server_sessions").get()!.sealed);
    assert.match(sealed(), /^k2\./);
    // A rollback in progress: the owner holds both keys and seals under k1,
    // and the reader holds k1 alone. The reader reads the owner's lapsed
    // lease over the k2 seal, and the owner saves before the reader's delete.
    f.expireAccess();
    const gate = f.gateRefresh();
    const owner = serverOidcSessionStatus(
      request,
      withKeys("k1", { k1: legacy, k2: next }),
      noopProfile,
    );
    await gate.entered.promise;
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET lease_until = ?").run(nowSeconds() - 1);
    f.db.afterNextRead = async () => {
      gate.release.resolve();
      await owner;
    };
    const events: ServerOidcAuthEvent[] = [];
    const response = await serverOidcSessionStatus(
      request,
      withKeys("k1", { k1: legacy }),
      noopProfile,
      { onAuthEvent: (event) => events.push(event) },
    );
    assert.match(sealed(), /^k1\./);
    assert.equal(response.status, 200);
    assert.ok((await response.json()).session);
    assert.equal(hasSessionCookie(response), true);
    assert.equal(f.countRows(), 1);
    assert.deepEqual(events, []);
  });

  it("refuses sealed credentials under an unknown kid and a malformed keyring", async (t) => {
    const f = await fixture(t);
    const legacy = f.env.NOTEBOOK_CLOUD_APP_SESSION_SECRET!;
    const keyring = {
      ...f.env,
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({ active: "k1", keys: { k1: legacy } }),
    };
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET sealed = 'k9.' || sealed").run();
    f.expireAccess(-1);
    const events: ServerOidcAuthEvent[] = [];
    const status = await serverOidcSessionStatus(request, keyring, noopProfile, {
      onAuthEvent: (event) => events.push(event),
    });
    assert.equal(status.status, 200, "an unopenable refresh token is a sign-out, not an outage");
    assert.equal((await status.json()).session, null);
    assert.match(status.headers.get("Set-Cookie")!, /Max-Age=0/);
    assert.equal(f.countRows(), 0);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, "session_expired");
    assert.equal(events[0]!.type === "session_expired" && events[0]!.reason, "seal_unreadable");
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 0);

    const malformed = {
      ...f.env,
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({ active: "k2", keys: { k1: legacy } }),
    };
    await assert.rejects(readCloudAppSession(malformed, request), /active must name a kid/);
  });

  it("renews an OIDC session whose token lifetime is a fraction of a second", async (t) => {
    const f = await fixture(t);
    f.setTokenTransform(async (tokens) => {
      tokens.expires_in = 250.5;
    });
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    const renewed = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(renewed.status, 200);
    assert.ok((await renewed.json()).session);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
    assert.equal(f.countRows(), 1);
  });

  it("supports public PKCE clients without transmitting a client secret", async (t) => {
    const f = await fixture(t, { publicClient: true });
    const { sessionCookie } = await f.login();
    assert.equal(f.env.NOTEBOOK_CLOUD_OIDC_CLIENT_SECRET, undefined);
    const request = f.request(undefined, sessionCookie);
    assert.equal((await readCloudAppSession(f.env, request))?.principal, "user:test:alice");
    f.expireAccess();
    assert.equal((await serverOidcSessionStatus(request, f.env, noopProfile)).status, 200);
    assert.equal(f.calls.length, 2);
    for (const call of f.calls) {
      assert.equal(call.authorization, null);
      assert.equal(call.form.get("client_secret"), null);
      assert.equal(call.form.get("client_id"), CLIENT_ID);
    }
    assert.ok(f.calls[0]!.form.get("code_verifier"));
  });

  it("preserves the row on provider 503 but never authorizes an expired access proof", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    f.setRefreshFailure("unavailable");
    const records: Record<string, unknown>[] = [];
    t.mock.method(console, "warn", (_prefix: unknown, record: Record<string, unknown>) => {
      records.push(record);
    });
    // The proof still has 30 seconds: the check answers with it.
    const unavailable = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(unavailable.status, 200);
    assert.ok((await unavailable.json()).session);
    assert.equal(hasSessionCookie(unavailable), true);
    assert.deepEqual(
      records.map(({ event, phase, kind, provider_status }) => ({
        event,
        phase,
        kind,
        provider_status,
      })),
      [
        {
          event: "auth.server_session.failed",
          phase: "session_renewal",
          kind: "provider_unavailable",
          // The provider's own answer, so a log tells its outage from ours.
          provider_status: 503,
        },
      ],
    );
    assert.equal(f.countRows(), 1);
    assert.ok(
      await readCloudAppSession(f.env, request),
      "still-valid proof survives a temporary outage",
    );
    f.expireAccess(-1);
    assert.equal(await readCloudAppSession(f.env, request), null);
    assert.equal((await serverOidcSessionStatus(request, f.env, noopProfile)).status, 503);
    assert.equal(
      f.calls.filter((call) => call.grant === "refresh_token").length,
      1,
      "retry backoff prevents another provider call",
    );
    f.setRefreshFailure(undefined);
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET retry_after = 0").run();
    const recovered = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(recovered.status, 200);
    assert.ok((await recovered.json()).session);
    assert.ok(await readCloudAppSession(f.env, request));
  });

  it("keeps transient profile storage failures retryable", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const failingProfile = async () => {
      throw new Error("temporary profile store failure");
    };
    f.expireAccess();
    // The proof still has 30 seconds: the check answers with it.
    const response = await serverOidcSessionStatus(
      f.request(undefined, sessionCookie),
      f.env,
      failingProfile,
    );
    assert.equal(response.status, 200);
    assert.ok((await response.json()).session);
    assert.equal(f.countRows(), 1);
    const row = f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    assert.equal(row.lease, null);
    assert.ok(Number(row.retry_after) > nowSeconds(), "the failure is retried after a backoff");
  });

  it("refuses a check whose proof expired while the profile store fails, retryably", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    f.expireAccess(-1);
    const response = await serverOidcSessionStatus(
      f.request(undefined, sessionCookie),
      f.env,
      async () => {
        throw new Error("temporary profile store failure");
      },
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "15");
    assert.equal(f.countRows(), 1);
    assert.equal(response.headers.get("Set-Cookie"), null);
  });

  it("answers a check whose proof is valid at once while another request renews", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const row = () => f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    const before = row();
    f.expireAccess();
    // The waiter's check renews idle time, so it writes the row.
    f.db.sqlite
      .prepare("UPDATE oidc_server_sessions SET idle_expires_at = ?")
      .run(nowSeconds() + 3600);
    const gate = f.gateRefresh();
    const owner = serverOidcSessionStatus(request, f.env, noopProfile);
    await gate.entered.promise;
    // The owner stays gated, so a check that waited for it would poll for ten
    // seconds and answer 503.
    const waiter = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(waiter.status, 200);
    assert.ok((await waiter.json()).session);
    assert.equal(hasSessionCookie(waiter), true);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
    const touched = row();
    assert.ok(Number(touched.idle_expires_at) > nowSeconds() + 3600, "the waiter touched the row");
    assert.equal(touched.generation, before.generation);
    assert.ok(touched.lease, "the touch leaves the owner's lease");
    gate.release.resolve();
    const renewed = await owner;
    assert.equal(renewed.status, 200);
    assert.ok((await renewed.json()).session);
    const after = row();
    assert.equal(after.generation, Number(before.generation) + 1, "the owner's save succeeds");
    assert.equal(after.lease, null);
    assert.ok(Number(after.access_expires_at) > nowSeconds() + 30);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
  });

  it("makes a check whose proof expired wait for the owner's renewal", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const before = f.db.sqlite.prepare("SELECT generation FROM oidc_server_sessions").get()!;
    f.expireAccess();
    const gate = f.gateRefresh();
    const owner = serverOidcSessionStatus(request, f.env, noopProfile);
    await gate.entered.promise;
    f.expireAccess(-1);
    const waiter = serverOidcSessionStatus(request, f.env, noopProfile);
    const waiting = { settled: false };
    void waiter.then(() => (waiting.settled = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(waiting.settled, false, "the check waits while the owner renews");
    gate.release.resolve();
    const [ownerResponse, waiterResponse] = await Promise.all([owner, waiter]);
    for (const response of [ownerResponse, waiterResponse]) {
      assert.equal(response.status, 200);
      assert.ok((await response.json()).session);
    }
    assert.equal(
      f.db.sqlite.prepare("SELECT generation FROM oidc_server_sessions").get()!.generation,
      Number(before.generation) + 1,
    );
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
  });

  it("answers a check in backoff whose proof is valid without asking the provider", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET retry_after = ?").run(nowSeconds() + 15);
    const response = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(response.status, 200);
    assert.ok((await response.json()).session);
    assert.equal(hasSessionCookie(response), true);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 0);
  });

  it("extends active idle sessions with long access tokens without refreshing their identity proof", async (t) => {
    const f = await fixture(t, { tokenTtlSeconds: 12 * 60 * 60 });
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const original = await readCloudAppSession(f.env, request);
    assert.ok(original);
    assert.ok(original.identityVerifiedAt);
    assert.ok(original.verifiedEmailDomainBinding);
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        f.env,
        appSessionConnectionIdentity(original, "browser:test", "viewer"),
        "example.com",
      ),
      true,
    );
    const originalRow = f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    const nearIdleExpiry = Number(originalRow.idle_expires_at) - 30;
    t.mock.method(Date, "now", () => nearIdleExpiry * 1000);

    assert.ok(await readCloudAppSession(f.env, request));
    assert.equal(
      f.db.sqlite.prepare("SELECT idle_expires_at FROM oidc_server_sessions").get()!
        .idle_expires_at,
      originalRow.idle_expires_at,
      "the common authorization read must not slide idle expiry",
    );
    const response = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(response.status, 200);
    const body = await response.json();
    const updated = await readCloudAppSession(f.env, request);
    assert.ok(updated);
    assert.equal(updated.expiresAt, nearIdleExpiry + 6 * 60 * 60);
    assert.equal(body.session.expires_at, updated.expiresAt);
    assert.equal(updated.cacheKey, original.cacheKey);
    assert.equal(updated.issuedAt, original.issuedAt);
    assert.equal(updated.identityVerifiedAt, original.identityVerifiedAt);
    assert.equal(updated.verifiedEmailBinding, original.verifiedEmailBinding);
    assert.equal(updated.verifiedEmailDomainBinding, original.verifiedEmailDomainBinding);
    const proofExpiry = original.identityVerifiedAt + NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS;
    const stillActive = await readCloudAppSession(f.env, request, proofExpiry);
    assert.ok(stillActive);
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        f.env,
        appSessionConnectionIdentity(stillActive, "browser:test", "viewer"),
        "example.com",
        proofExpiry,
      ),
      false,
    );
    assert.equal(
      f.calls.length,
      1,
      "an unexpired long-lived access token needs no provider exchange",
    );
    assert.equal(
      f.db.sqlite.prepare("SELECT idle_expires_at FROM oidc_server_sessions").get()!
        .idle_expires_at,
      nearIdleExpiry + 6 * 60 * 60,
    );
  });

  it("bounds idle extension by absolute expiry and cannot resurrect an already idle-expired session", async (t) => {
    const f = await fixture(t, { tokenTtlSeconds: 12 * 60 * 60 });
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const originalRow = f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    let current = Number(originalRow.idle_expires_at) - 30;
    t.mock.method(Date, "now", () => current * 1000);
    const absoluteExpiry = current + 300;
    f.db.sqlite
      .prepare("UPDATE oidc_server_sessions SET absolute_expires_at = ?")
      .run(absoluteExpiry);
    const renewed = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(renewed.status, 200);
    assert.equal((await renewed.json()).session.expires_at, absoluteExpiry);
    assert.equal(
      f.db.sqlite.prepare("SELECT idle_expires_at FROM oidc_server_sessions").get()!
        .idle_expires_at,
      absoluteExpiry,
    );

    // Restore a later absolute bound to distinguish idle expiry from absolute expiry.
    f.db.sqlite
      .prepare("UPDATE oidc_server_sessions SET absolute_expires_at = ?")
      .run(absoluteExpiry + 3600);
    current = absoluteExpiry + 1;
    assert.equal(await readCloudAppSession(f.env, request), null);
    const expired = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(expired.status, 200);
    assert.equal((await expired.json()).session, null);
    assert.equal(hasSessionCookie(expired), false);
    assert.equal(
      f.db.sqlite.prepare("SELECT idle_expires_at FROM oidc_server_sessions").get()!
        .idle_expires_at,
      absoluteExpiry,
    );
    assert.equal(f.calls.length, 1);
  });

  it("does not renew or restore a session when logout races an idle extension", async (t) => {
    const f = await fixture(t, { tokenTtlSeconds: 12 * 60 * 60 });
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const row = f.db.sqlite.prepare("SELECT idle_expires_at FROM oidc_server_sessions").get()!;
    t.mock.method(Date, "now", () => (Number(row.idle_expires_at) - 30) * 1000);
    const read = deferred();
    const resume = deferred();
    f.db.afterNextRead = async () => {
      read.resolve();
      await resume.promise;
    };
    const pending = serverOidcSessionStatus(request, f.env, noopProfile);
    await read.promise;
    assert.equal((await deleteServerOidcSession(request, f.env)).status, 200);
    assert.equal(f.countRows(), 0);
    resume.resolve();
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).session, null);
    assert.equal(hasSessionCookie(response), false);
    assert.equal(await readCloudAppSession(f.env, request), null);
    assert.equal(f.countRows(), 0);
    assert.equal(f.calls.length, 1);
  });

  it("revokes every session one principal holds here and no other session", async (t) => {
    const f = await fixture(t);
    const first = await f.login();
    const second = await f.login();
    const { session_json: sessionJson } = f.db.sqlite
      .prepare("SELECT session_json FROM oidc_server_sessions LIMIT 1")
      .get()! as { session_json: string };
    const principal = (JSON.parse(sessionJson) as { principal: string }).principal;
    const copy = (id: string, set: string) =>
      f.db.sqlite
        .prepare(`INSERT INTO oidc_server_sessions
          (id, context, session_json, sealed, access_expires_at, idle_expires_at, absolute_expires_at)
          SELECT ?, ${set} FROM oidc_server_sessions LIMIT 1`)
        .run(id);
    // Another account here, and the same account at another deployment.
    copy(
      "other-account",
      "context, json_set(session_json, '$.principal', 'user:other'), sealed, access_expires_at, idle_expires_at, absolute_expires_at",
    );
    copy(
      "other-deployment",
      "'elsewhere', session_json, sealed, access_expires_at, idle_expires_at, absolute_expires_at",
    );
    assert.equal(f.countRows(), 4);
    assert.equal(await revokeServerSessionsFor(f.env, principal, ORIGIN), 2);
    for (const login of [first, second])
      assert.equal(
        await readCloudAppSession(f.env, f.request(undefined, login.sessionCookie)),
        null,
      );
    assert.deepEqual(
      f.db.sqlite
        .prepare("SELECT id FROM oidc_server_sessions ORDER BY id")
        .all()
        .map((row) => row.id),
      ["other-account", "other-deployment"],
    );
    assert.equal(await revokeServerSessionsFor(f.env, principal, ORIGIN), 0);
    const plan = f.db.sqlite
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM oidc_server_sessions WHERE json_extract(session_json, '$.principal') = ?",
      )
      .all("x")
      .map((row) => String(row.detail))
      .join(" ");
    assert.match(plan, /oidc_session_principal/);
  });

  it("does not restore a session when revoke-by-principal races an idle extension", async (t) => {
    const f = await fixture(t, { tokenTtlSeconds: 12 * 60 * 60 });
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    const row = f.db.sqlite
      .prepare("SELECT idle_expires_at, session_json FROM oidc_server_sessions")
      .get()!;
    const principal = (JSON.parse(String(row.session_json)) as { principal: string }).principal;
    t.mock.method(Date, "now", () => (Number(row.idle_expires_at) - 30) * 1000);
    const read = deferred();
    const resume = deferred();
    f.db.afterNextRead = async () => {
      read.resolve();
      await resume.promise;
    };
    const pending = serverOidcSessionStatus(request, f.env, noopProfile);
    await read.promise;
    assert.equal(await revokeServerSessionsFor(f.env, principal, ORIGIN), 1);
    resume.resolve();
    const response = await pending;
    assert.equal((await response.json()).session, null);
    assert.equal(await readCloudAppSession(f.env, request), null);
    assert.equal(f.countRows(), 0);
  });

  it("treats Anaconda auth_required as rejected refresh authority rather than a temporary outage", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    f.expireAccess();
    f.setRefreshFailure("auth_required");
    const response = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).session, null);
    assert.equal(f.countRows(), 0);
    assert.equal(await readCloudAppSession(f.env, request), null);
    assert.equal(hasSessionCookie(response), false);
    assert.equal(f.calls.filter((call) => call.grant === "refresh_token").length, 1);
  });

  it("revokes rejected refresh grants and rejects origin/client/issuer session transplantation", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    const request = f.request(undefined, sessionCookie);
    for (const difference of [
      { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pr-9001.preview.example" },
      { NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "another-client" },
      { NOTEBOOK_CLOUD_OIDC_ISSUER: "https://different-issuer.example" },
    ])
      assert.equal(await readCloudAppSession({ ...f.env, ...difference }, request), null);
    f.expireAccess();
    f.setRefreshFailure("invalid_grant");
    const response = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).session, null);
    assert.equal(f.countRows(), 0);
    assert.equal(await readCloudAppSession(f.env, request), null);
  });

  it("refuses duplicate session cookies and expired absolute or idle sessions", async (t) => {
    const f = await fixture(t);
    const { sessionCookie } = await f.login();
    assert.equal(
      await readCloudAppSession(f.env, f.request(undefined, `${sessionCookie}; ${sessionCookie}`)),
      null,
    );
    const request = f.request(undefined, sessionCookie);
    const now = nowSeconds();
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET idle_expires_at = ?").run(now - 1);
    assert.equal(await readCloudAppSession(f.env, request), null);
    f.db.sqlite
      .prepare("UPDATE oidc_server_sessions SET idle_expires_at = ?, absolute_expires_at = ?")
      .run(now + 300, now - 1);
    assert.equal(await readCloudAppSession(f.env, request), null);
    const status = await serverOidcSessionStatus(request, f.env, noopProfile);
    assert.equal((await status.json()).session, null);
    assert.equal(f.calls.length, 1);
  });
});

describe("server sessions from a sign-in that is not OIDC", { concurrency: false }, () => {
  const PRINCIPAL = "user:pair:alice";
  const identityFor = (
    displayName = "Alice",
    metadata: Partial<AuthenticatedConnection["metadata"]> = {},
  ): AuthenticatedConnection => ({
    principal: PRINCIPAL,
    operator: "browser",
    actorLabel: `${PRINCIPAL}/browser`,
    scope: "owner",
    metadata: {
      provider: "oidc",
      transport: "host-session-cookie",
      principalNamespace: "user:pair",
      displayName,
      ...metadata,
    },
  });

  // A deployment with no OIDC issuer or client. Any network request fails the
  // test: the provider is the only way a session reaches the outside.
  function providerFixture(t: TestContext) {
    const db = new SqliteD1();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("a provider session must not use the OIDC endpoints");
    };
    t.after(() => {
      globalThis.fetch = originalFetch;
      db.sqlite.close();
    });
    const env: ServerOidcEnvironment = {
      DB: db,
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: "test-session-encryption-key-with-at-least-32-bytes",
    };
    const refreshed: Record<string, unknown>[] = [];
    let outcome: "grant" | "rejected" | "identity_rejected" | "unavailable" = "grant";
    let gate: {
      entered: ReturnType<typeof deferred>;
      release: ReturnType<typeof deferred>;
    } | null = null;
    const provider: ServerSessionProvider = {
      async refresh(bundle) {
        refreshed.push(bundle);
        if (gate) {
          gate.entered.resolve();
          await gate.release.promise;
        }
        if (outcome === "rejected") throw new ServerSessionGrantRejected();
        if (outcome === "identity_rejected") throw new ServerOidcIdentityRejected();
        if (outcome === "unavailable") throw new Error("provider is down: secret-detail");
        return {
          identity: identityFor("Alice Renewed"),
          expiresAt: nowSeconds() + 300,
          bundle: { kind: "pair", refreshToken: `rotated-${refreshed.length}` },
        };
      },
    };
    const request = (cookie?: string) =>
      new Request(`${ORIGIN}/api/auth/session`, {
        headers: { ...(cookie ? { Cookie: cookie } : {}), Origin: ORIGIN },
      });
    const grant = (overrides: Partial<ServerSessionGrant> = {}): ServerSessionGrant => ({
      identity: identityFor(),
      expiresAt: nowSeconds() + 300,
      bundle: { kind: "pair", refreshToken: "first-refresh-token" },
      ...overrides,
    });
    const signIn = async () =>
      (await createServerSession(request(), env, grant())).split(";", 1)[0]!;
    const countRows = () =>
      Number(db.sqlite.prepare("SELECT count(*) AS n FROM oidc_server_sessions").get()!.n);
    const expireAccess = (remainingSeconds = 30) => {
      const expiry = nowSeconds() + remainingSeconds;
      db.sqlite
        .prepare(
          "UPDATE oidc_server_sessions SET access_expires_at = ?, session_json = json_set(session_json, '$.expiresAt', ?)",
        )
        .run(expiry, expiry);
    };
    return {
      env,
      db,
      provider,
      refreshed,
      request,
      grant,
      signIn,
      countRows,
      expireAccess,
      setOutcome(value: typeof outcome) {
        outcome = value;
      },
      gateRefresh() {
        gate = { entered: deferred(), release: deferred() };
        return gate;
      },
    };
  }

  it("ends tagged grants before generic OIDC can contact the issuer, including old session rows", async (t) => {
    const f = await fixture(t);
    for (const legacy of [false, true]) {
      const login = await f.login();
      const row = f.db.sqlite.prepare("SELECT id, context FROM oidc_server_sessions").get()!;
      const context = JSON.stringify([
        f.env.NOTEBOOK_CLOUD_OIDC_ISSUER,
        f.env.NOTEBOOK_CLOUD_OIDC_CLIENT_ID,
        ORIGIN,
      ]);
      assert.equal(row.context, context);
      const fresh = f.db.sqlite.prepare("SELECT sealed FROM oidc_server_sessions").get()!;
      assert.ok(
        (
          await openServerSecret<{ subject: string }>(
            f.env,
            String(fresh.sealed),
            `session:${row.id}:${context}`,
          )
        ).subject,
      );
      if (legacy)
        f.db.sqlite
          .prepare(
            "UPDATE oidc_server_sessions SET session_json = json_remove(session_json, '$.bundleKind')",
          )
          .run();
      const bundle = { kind: "custom", refreshToken: "synthetic-existing-grant" };
      f.db.sqlite
        .prepare("UPDATE oidc_server_sessions SET context = ?, sealed = ?")
        .run(context, await sealServerSecret(f.env, bundle, `session:${row.id}:${context}`));
      f.expireAccess();
      const calls = t.mock.method(globalThis, "fetch", () => {
        throw new Error("unexpected issuer request");
      });
      try {
        const response = await serverOidcSessionStatus(
          f.request(undefined, login.sessionCookie),
          f.env,
          noopProfile,
        );
        assert.equal((await response.json()).session, null);
        assert.equal(calls.mock.callCount(), 0);
        assert.equal(f.countRows(), 0);
      } finally {
        calls.mock.restore();
      }
    }
  });

  it("starts a session the app session gate reads, with the credential only in the sealed bundle", async (t) => {
    const f = providerFixture(t);
    const events: ServerOidcAuthEvent[] = [];
    const setCookie = await createServerSession(f.request(), f.env, f.grant(), {
      onAuthEvent: (event) => events.push(event),
    });
    assert.match(setCookie, /; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
    const cookie = setCookie.split(";", 1)[0]!;
    const session = await readServerAppSession(f.env, f.request(cookie), nowSeconds());
    assert.equal(session?.principal, PRINCIPAL);
    assert.equal(session?.principalNamespace, "user:pair");
    assert.equal(session?.displayName, "Alice");
    // Nothing verified the email, so the session carries no email proof.
    assert.equal(session?.identityVerifiedAt, undefined);
    assert.equal(session?.verifiedEmailBinding, undefined);
    assert.deepEqual(events, [{ type: "sign_in", principal: PRINCIPAL }]);
    const row = f.db.sqlite.prepare("SELECT * FROM oidc_server_sessions").get()!;
    assert.equal(JSON.stringify(row).includes("first-refresh-token"), false);
    assert.equal(JSON.stringify(row).includes(cookie.split("=")[1]!), false);

    const status = await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).session.display_name, "Alice");
    assert.equal(f.refreshed.length, 0, "a fresh session is not refreshed");
  });

  it("refuses a grant that is already expired and a deployment without session keys", async (t) => {
    const f = providerFixture(t);
    for (const expiresAt of [nowSeconds() - 1, nowSeconds(), Number.NaN, 1.5])
      await assert.rejects(
        createServerSession(f.request(), f.env, f.grant({ expiresAt })),
        /already expired/,
      );
    await assert.rejects(
      createServerSession(
        f.request(),
        { ...f.env, NOTEBOOK_CLOUD_APP_SESSION_SECRET: undefined },
        f.grant(),
      ),
      /not configured/,
    );
    await assert.rejects(
      createServerSession(f.request(), { ...f.env, DB: undefined }, f.grant()),
      /not configured/,
    );
    // Each refusal comes before any storage: the session table was never made.
    assert.throws(() => f.countRows(), /no such table/);
  });

  it("renews through the provider once under the lease and stores the bundle it returns", async (t) => {
    const f = providerFixture(t);
    const cookie = await f.signIn();
    f.expireAccess();
    const gate = f.gateRefresh();
    const first = serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    await gate.entered.promise;
    const second = serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    gate.release.resolve();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal((await a.json()).session.display_name, "Alice Renewed");
    assert.deepEqual(f.refreshed, [{ kind: "pair", refreshToken: "first-refresh-token" }]);

    // The next renewal hands the provider the bundle the last one returned.
    f.expireAccess();
    const again = await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    assert.equal(again.status, 200);
    assert.deepEqual(f.refreshed[1], { kind: "pair", refreshToken: "rotated-1" });
    assert.equal(f.countRows(), 1);
  });

  it("renews a bundle of the provider's own shape, with no refreshToken field", async (t) => {
    const f = providerFixture(t);
    const seen: Record<string, unknown>[] = [];
    const provider: ServerSessionProvider = {
      async refresh(bundle) {
        seen.push(bundle);
        return f.grant({ bundle: { ticket: `ticket-${seen.length + 1}` } });
      },
    };
    const cookie = (
      await createServerSession(f.request(), f.env, f.grant({ bundle: { ticket: "ticket-1" } }))
    ).split(";", 1)[0]!;
    for (let round = 0; round < 2; round++) {
      f.expireAccess();
      const response = await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
        provider,
      });
      assert.equal(response.status, 200);
      assert.ok((await response.json()).session);
    }
    assert.deepEqual(seen, [{ ticket: "ticket-1" }, { ticket: "ticket-2" }]);
  });

  it("ends the session when the provider rejects its grant or the application refuses the account", async (t) => {
    for (const [outcome, reason, status] of [
      ["rejected", "refresh_rejected", 200],
      ["identity_rejected", "identity_rejected", 403],
    ] as const) {
      const f = providerFixture(t);
      const cookie = await f.signIn();
      f.expireAccess();
      f.setOutcome(outcome);
      const events: ServerOidcAuthEvent[] = [];
      const response = await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
        provider: f.provider,
        onAuthEvent: (event) => events.push(event),
      });
      assert.equal(response.status, status);
      if (status === 200) assert.equal((await response.json()).session, null);
      assert.equal(hasSessionCookie(response), false);
      assert.equal(f.countRows(), 0);
      assert.deepEqual(events, [{ type: "session_expired", principal: PRINCIPAL, reason }]);
      assert.equal(await readServerAppSession(f.env, f.request(cookie), nowSeconds()), null);
    }
  });

  it("keeps the row when the provider fails, without extending an expired proof or logging the failure", async (t) => {
    const f = providerFixture(t);
    const cookie = await f.signIn();
    f.expireAccess();
    f.setOutcome("unavailable");
    const logged: string[] = [];
    t.mock.method(console, "warn", (...values: unknown[]) => logged.push(JSON.stringify(values)));
    t.mock.method(console, "log", (...values: unknown[]) => logged.push(JSON.stringify(values)));
    const unavailable = await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    // The proof still has 30 seconds: the check answers with the stored session.
    assert.equal(unavailable.status, 200);
    assert.equal((await unavailable.json()).session.display_name, "Alice");
    assert.equal(f.countRows(), 1);
    assert.equal(logged.join("\n").includes("secret-detail"), false);
    // Backoff: the provider is not asked again inside the retry window.
    await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, { provider: f.provider });
    assert.equal(f.refreshed.length, 1);
    f.expireAccess(-1);
    assert.equal(await readServerAppSession(f.env, f.request(cookie), nowSeconds()), null);

    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET retry_after = 0").run();
    f.setOutcome("grant");
    const recovered = await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).session.display_name, "Alice Renewed");
  });

  it("does not delete a session it cannot open because the deployment lost its session key", async (t) => {
    const f = providerFixture(t);
    const cookie = await f.signIn();
    f.expireAccess();
    const response = await serverOidcSessionStatus(
      f.request(cookie),
      { ...f.env, NOTEBOOK_CLOUD_APP_SESSION_SECRET: undefined },
      noopProfile,
      { provider: f.provider },
    );
    assert.equal(response.status, 503);
    assert.equal(f.countRows(), 1);
    assert.equal(f.refreshed.length, 0);
  });

  it("refuses a renewed grant with no usable expiry before the profile callback sees it", async (t) => {
    const f = providerFixture(t);
    const cookie = await f.signIn();
    for (const expiresAt of [nowSeconds() - 5, Number.NaN, nowSeconds() + 0.5]) {
      // An expired proof: a valid one is answered as it is (renewalStep).
      f.expireAccess(-1);
      f.db.sqlite.prepare("UPDATE oidc_server_sessions SET retry_after = 0").run();
      const synced: string[] = [];
      const response = await serverOidcSessionStatus(
        f.request(cookie),
        f.env,
        async (identity) => void synced.push(identity.principal),
        { provider: { refresh: async () => ({ ...f.grant(), expiresAt }) } },
      );
      assert.equal(response.status, 503);
      assert.deepEqual(synced, []);
      assert.equal(f.countRows(), 1);
    }
  });

  it("ends the session when a renewal names another principal or namespace", async (t) => {
    for (const identity of [
      { ...identityFor("Bob"), principal: "user:pair:bob", actorLabel: "user:pair:bob/browser" },
      identityFor("Alice", { principalNamespace: "user:other" }),
    ]) {
      const f = providerFixture(t);
      const cookie = await f.signIn();
      f.expireAccess();
      const synced: string[] = [];
      const events: ServerOidcAuthEvent[] = [];
      const response = await serverOidcSessionStatus(
        f.request(cookie),
        f.env,
        async (seen) => void synced.push(seen.principal),
        {
          provider: { refresh: async () => f.grant({ identity }) },
          onAuthEvent: (event) => events.push(event),
        },
      );
      assert.equal(response.status, 200);
      assert.equal((await response.json()).session, null);
      assert.deepEqual(synced, [], "another account's profile is never synchronized");
      assert.equal(f.countRows(), 0);
      assert.deepEqual(events, [
        { type: "session_expired", principal: PRINCIPAL, reason: "refresh_rejected" },
      ]);
    }
  });

  it("starts a session only for a principal that sign-out-everywhere can name", async (t) => {
    const f = providerFixture(t);
    const named = (principal: string, principalNamespace = "user:pair") =>
      f.grant({ identity: { ...identityFor("Alice", { principalNamespace }), principal } });
    for (const grant of [named(""), named("p".repeat(513)), named(PRINCIPAL, "")])
      await assert.rejects(
        createServerSession(f.request(), f.env, grant),
        /names no usable principal/,
      );
    const longest = "p".repeat(512);
    await createServerSession(f.request(), f.env, named(longest));
    assert.equal(await revokeServerSessionsFor(f.env, longest, ORIGIN), 1);
  });

  it("refuses a bundle that would not survive sealing, at sign-in and at renewal", async (t) => {
    const f = providerFixture(t);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const malformed = [undefined, null, [], "token", circular, { count: 1n }] as unknown as Record<
      string,
      unknown
    >[];
    for (const bundle of malformed)
      await assert.rejects(
        createServerSession(f.request(), f.env, f.grant({ bundle })),
        /not a JSON record/,
      );
    const cookie = await f.signIn();
    const stored = () =>
      f.db.sqlite.prepare("SELECT sealed, generation FROM oidc_server_sessions").get();
    const before = stored();
    for (const bundle of malformed) {
      // An expired proof: a valid one is answered as it is (renewalStep).
      f.expireAccess(-1);
      f.db.sqlite.prepare("UPDATE oidc_server_sessions SET retry_after = 0").run();
      const synced: string[] = [];
      const response = await serverOidcSessionStatus(
        f.request(cookie),
        f.env,
        async (identity) => void synced.push(identity.principal),
        { provider: { refresh: async () => f.grant({ bundle }) } },
      );
      assert.equal(response.status, 503);
      assert.deepEqual(synced, []);
      assert.deepEqual(stored(), before, "the usable bundle is still the one stored");
    }
    // The session still renews once the provider answers properly.
    f.expireAccess();
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET retry_after = 0").run();
    const renewed = await serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    assert.equal(renewed.status, 200);
    assert.deepEqual(f.refreshed, [{ kind: "pair", refreshToken: "first-refresh-token" }]);
  });

  it("does not store a grant that lapsed while the profile callback ran", async (t) => {
    const f = providerFixture(t);
    const cookie = await f.signIn();
    // An expired proof: a valid one is answered as it is (renewalStep).
    f.expireAccess(-1);
    const stored = () =>
      f.db.sqlite.prepare("SELECT sealed, generation FROM oidc_server_sessions").get();
    const before = stored();
    const realNow = Date.now;
    t.after(() => {
      Date.now = realNow;
    });
    const response = await serverOidcSessionStatus(
      f.request(cookie),
      f.env,
      async () => {
        // The callback outlasts the grant: the clock is past its expiry on return.
        Date.now = () => realNow() + 10_000;
      },
      { provider: { refresh: async () => f.grant({ expiresAt: nowSeconds() + 5 }) } },
    );
    Date.now = realNow;
    assert.equal(response.status, 503);
    assert.deepEqual(stored(), before);
  });

  it("logout during a provider refresh cannot recreate the session", async (t) => {
    const f = providerFixture(t);
    const cookie = await f.signIn();
    f.expireAccess();
    const gate = f.gateRefresh();
    const pending = serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, {
      provider: f.provider,
    });
    await gate.entered.promise;
    await deleteServerOidcSession(f.request(cookie), f.env);
    gate.release.resolve();
    const response = await pending;
    assert.equal((await response.json()).session, null);
    assert.equal(f.countRows(), 0);
  });

  it("ends a session whose provider refresh outlasted its lease, without a second refresh", async (t) => {
    const f = providerFixture(t);
    const cookie = await f.signIn();
    f.expireAccess();
    const events: ServerOidcAuthEvent[] = [];
    const options = {
      provider: f.provider,
      onAuthEvent: (event: ServerOidcAuthEvent) => events.push(event),
    };
    // The stale reader loads the row while it has no lease, then stalls.
    const read = deferred();
    const resume = deferred();
    f.db.afterNextRead = async () => {
      read.resolve();
      await resume.promise;
    };
    const staleReader = serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, options);
    await read.promise;
    const ownerGate = f.gateRefresh();
    const owner = serverOidcSessionStatus(f.request(cookie), f.env, noopProfile, options);
    await ownerGate.entered.promise;
    f.db.sqlite.prepare("UPDATE oidc_server_sessions SET lease_until = ?").run(nowSeconds() - 1);
    // The owner still waits on its own gate; a second refresh would enter
    // this one. Hold the owner until the stale reader has answered or
    // refreshed, so the owner's write cannot decide the outcome first.
    const takeoverGate = f.gateRefresh();
    resume.resolve();
    await Promise.race([staleReader, takeoverGate.entered.promise]);
    takeoverGate.release.resolve();
    ownerGate.release.resolve();
    const [staleResponse, lateResponse] = await Promise.all([staleReader, owner]);
    assert.deepEqual(f.refreshed, [{ kind: "pair", refreshToken: "first-refresh-token" }]);
    for (const response of [staleResponse, lateResponse]) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).session, null);
    }
    assert.equal(f.countRows(), 0);
    assert.deepEqual(events, [
      { type: "session_expired", principal: PRINCIPAL, reason: "lease_abandoned" },
    ]);
  });
});
