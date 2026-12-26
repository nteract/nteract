import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  APP_CLIENT_ID,
  APP_CLIENT_SECRET,
  startLocalAuthsu,
} from "../scripts/fixtures/local-authsu.mjs";
import { authenticate } from "./auth.ts";
import { handleOAuth, oauthProtectedResourceMetadata } from "./oauth.ts";
import {
  AUTHSU_APP_SCOPES,
  AuthsuActorInvalid,
  AuthsuIntrospectionUnavailable,
  AuthsuNotConfigured,
  authsuResource,
  introspectAccessToken,
  isAuthsuAccessToken,
  scopesFor,
} from "./authsu-resource.ts";
import {
  AuthsuConfigError,
  authsuConfigFailure,
  authsuIdentity,
  authsuLegacyGrantsEnabled,
  authsuOAuthMode,
} from "./authsu-config.ts";
import { membershipRecord, resetMembershipCache } from "./organization-memberships.ts";
import worker from "./index.ts";

const origin = "https://app.example";
const ada = { id: "0190a0b0-c0d0-7e0f-8a0b-0c0d0e0f1011", name: "Ada", orgId: "org-ada" };

class SqliteD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }
  prepare(sql) {
    const build = (values = []) => ({
      bind: (...next) => build(next),
      first: async () => this.sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ success: true, results: this.sqlite.prepare(sql).all(...values) }),
      run: async () => ({
        success: true,
        meta: { changes: Number(this.sqlite.prepare(sql).run(...values).changes) },
      }),
    });
    return build();
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const result = [];
      for (const statement of statements) result.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

async function fixture(t, extra = {}) {
  const authsu = await startLocalAuthsu({ appOrigin: origin, appClientSecret: APP_CLIENT_SECRET });
  resetMembershipCache();
  const env = {
    DB: new SqliteD1(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-resource-fixture-secret-".repeat(3),
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: APP_CLIENT_SECRET,
    ...extra,
  };
  const quiet = t.mock.method(console, "info", () => {});
  t.after(async () => {
    quiet.mock.restore();
    await authsu.close();
    env.DB.sqlite.close();
  });
  const config = authsuResource(env, new Request(`${origin}/`));
  return { env, authsu, config };
}

function call(token, { path = "/mcp", method = "POST", headers = {}, body } = {}) {
  const post = method === "POST";
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      ...(post && { "Content-Type": "application/json" }),
      Accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    ...(post && { body: JSON.stringify(body ?? { jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
  });
}
const mcp = call;
const rest = (token, path = "/api/pages", extra = {}) =>
  call(token, { path, method: "GET", ...extra });

const expectedMetadata = (f) => ({
  resource: origin,
  authorization_servers: [f.authsu.origin],
  scopes_supported: ["pages:read", "pages:write"],
  bearer_methods_supported: ["header"],
  resource_name: "Pages",
  resource_documentation: `${origin}/connect`,
});

test("protected resource metadata names the Pages origin and authsu as the authorization server", async (t) => {
  const f = await fixture(t);
  const expected = expectedMetadata(f);
  assert.deepEqual(oauthProtectedResourceMetadata(f.env), expected);
  // A token may carry pages:share; the metadata doesn't invite a client to ask.
  assert.deepEqual(AUTHSU_APP_SCOPES, ["pages:read", "pages:write", "pages:share"]);
  const response = await handleOAuth(
    new Request(origin + "/.well-known/oauth-protected-resource"),
    f.env,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await response.json(), expected);
});

test("the /mcp metadata document names the MCP URL as the resource", async (t) => {
  const f = await fixture(t);
  // RFC 9728: a client connecting to <origin>/mcp compares `resource` with
  // that URL, so this document must not say the bare origin.
  const expected = { ...expectedMetadata(f), resource: `${origin}/mcp` };
  assert.deepEqual(oauthProtectedResourceMetadata(f.env, { mcp: true }), expected);
  const response = await handleOAuth(
    new Request(origin + "/.well-known/oauth-protected-resource/mcp"),
    f.env,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await response.json(), expected);
  assert.deepEqual(authsuResource(f.env, { url: origin + "/" }).mcpResource, `${origin}/mcp`);
});

test("a deployment without authsu keeps Pages as its own authorization server", async () => {
  const env = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin };
  assert.deepEqual(oauthProtectedResourceMetadata(env).authorization_servers, [origin]);
  assert.equal(oauthProtectedResourceMetadata(env).resource, `${origin}/mcp`);
  assert.equal(
    (await handleOAuth(new Request(`${origin}/.well-known/oauth-authorization-server`), env))
      .status,
    200,
  );
});

test("an authsu deployment serves no authorization server endpoints of its own", async (t) => {
  const f = await fixture(t);
  for (const [method, path] of [
    ["GET", "/.well-known/oauth-authorization-server"],
    ["GET", "/oauth/authorize"],
    ["POST", "/oauth/token"],
    ["POST", "/oauth/revoke"],
  ]) {
    const response = await handleOAuth(new Request(origin + path, { method }), f.env);
    assert.equal(response.status, 404, `${method} ${path}`);
  }
});

test("unauthenticated /mcp is challenged with the MCP resource's metadata", async (t) => {
  const f = await fixture(t);
  t.mock.method(globalThis, "fetch", () => assert.fail("a challenge must stay local"));
  const response = await worker.fetch(
    mcp(undefined, {
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
    }),
    f.env,
  );
  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get("www-authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
  );
});

test("introspection is authenticated by HTTP Basic as the app client, for the app resource", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.appToken(ada, { scope: "pages:read pages:write", agentId: "agent-7" });
  const identity = await authenticate(mcp(token), f.env);
  const asked = f.authsu.introspections();
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.keys(asked[0]).sort(), ["headers", "token"], "no resource parameter");
  assert.equal(asked[0].token, token);
  assert.match(asked[0].headers["content-type"], /^application\/x-www-form-urlencoded/);
  const basic = Buffer.from(
    asked[0].headers.authorization.replace(/^Basic /, ""),
    "base64",
  ).toString();
  assert.equal(basic, `${APP_CLIENT_ID}:${APP_CLIENT_SECRET}`);
  // The person's own principal, the one a browser sign-in makes.
  assert.equal(
    identity.principal,
    authsuIdentity({ namespace: "user:authsu" }, { sub: ada.id }).principal,
  );
  assert.equal(identity.namespace, "user:authsu");
  assert.equal(identity.credentialKind, "oauth");
  assert.equal(identity.canWrite, true);
  assert.equal(identity.canShare, false);
  assert.ok(identity.expiresAt > Date.now());
  // The organization is recorded as evidence for the person.
  const record = await membershipRecord(f.env, identity.principal);
  assert.deepEqual(
    record.organizations.map(({ id }) => id),
    [ada.orgId],
  );
});

test("without a usable client secret nothing is asked and no token is accepted", async (t) => {
  for (const secret of [undefined, "", "short", `${"a".repeat(31)}`, `${"a b".repeat(20)}`]) {
    const f = await fixture(t, { PAGES_AUTHSU_CLIENT_SECRET: secret });
    const lines = [];
    t.mock.method(console, "info", (line) => lines.push(String(line)));
    const { token } = f.authsu.appToken(ada, { agentId: "agent-7", scope: "pages:read" });
    await assert.rejects(
      authenticate(mcp(token), f.env),
      { status: 503, code: "sign_in_unavailable", retryable: true },
      String(secret),
    );
    await assert.rejects(introspectAccessToken(f.config, token, { env: f.env }), (error) => {
      assert.ok(error instanceof AuthsuNotConfigured);
      return true;
    });
    assert.equal(f.authsu.introspections().length, 0, "authsu is never asked");
    // The log names the cause without the value: an unset secret is a
    // deployment that never configured it, a set one that authsu would never
    // accept is a mistake (as for the directory exchange).
    const reasons = lines.map((line) => JSON.parse(line).reason).filter(Boolean);
    const expected = secret ? "authsu_client_secret_unusable" : "authsu_not_configured";
    assert.ok(reasons.includes(expected), `${String(secret)}: ${reasons}`);
    assert.ok(lines.every((line) => !secret || !line.includes(secret)));
  }
});

test("a wrong or rotated secret is authsu refusing Pages, a retryable 503, never a verdict", async (t) => {
  const f = await fixture(t, { PAGES_AUTHSU_CLIENT_SECRET: "x".repeat(40) });
  const { token } = f.authsu.appToken(ada, { agentId: "agent-7", scope: "pages:read" });
  await assert.rejects(authenticate(mcp(token), f.env), {
    status: 503,
    code: "sign_in_unavailable",
    retryable: true,
  });
  // authsu answered 401 invalid_client; the token is not called invalid.
  assert.equal(f.authsu.introspections().length, 1);
});

test("an issuer without its own secret answers 503 and the token is not accepted", async (t) => {
  const authsu = await startLocalAuthsu({ appOrigin: origin });
  t.after(() => authsu.close());
  const env = {
    DB: new SqliteD1(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: APP_CLIENT_SECRET,
  };
  const { token } = authsu.appToken(ada, { agentId: "agent-7", scope: "pages:read" });
  await assert.rejects(authenticate(mcp(token), env), { status: 503, code: "sign_in_unavailable" });
  env.DB.sqlite.close();
});

test("a token for another audience is invalid: authsu's own resource, a foreign origin", async (t) => {
  const f = await fixture(t);
  // authsu answers inactive for a token it did not issue for the app.
  for (const resource of [f.authsu.origin, `${origin}/api`, "https://other.example"]) {
    const other = f.authsu.appToken(ada, { resource, agentId: "a", scope: "pages:read" });
    await assert.rejects(authenticate(mcp(other.token), f.env), {
      status: 401,
      code: "oauth_invalid_token",
    });
  }
  // And one authsu wrongly calls active for another audience is refused too.
  const { token } = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  for (const aud of [
    `${origin}/mcp/`,
    `${origin}/mcp/x`,
    "https://other.example",
    "https://other.example/mcp",
    `${origin}/`,
    undefined,
  ]) {
    f.authsu.respondIntrospection((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          active: true,
          sub: ada.id,
          act: { sub: "a" },
          scope: "pages:read",
          aud,
          iss: f.authsu.origin,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      ),
    );
    await assert.rejects(
      authenticate(mcp(token), f.env),
      { status: 401, code: "oauth_invalid_token" },
      String(aud),
    );
  }
});

test("a token for the MCP resource is accepted on every agent route like one for the app resource", async (t) => {
  const f = await fixture(t);
  const app = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read pages:write" });
  const forMcp = f.authsu.appToken(ada, {
    resource: `${origin}/mcp`,
    agentId: "a",
    scope: "pages:read pages:write",
  });
  for (const path of ["/mcp", "/api/tools", "/api/pages"]) {
    const viaApp = await authenticate(call(app.token, { path }), f.env);
    const viaMcp = await authenticate(call(forMcp.token, { path }), f.env);
    assert.equal(viaMcp.credentialKind, "oauth", path);
    assert.equal(viaMcp.principal, viaApp.principal, path);
    assert.equal(viaMcp.canRead, viaApp.canRead, path);
    assert.equal(viaMcp.canWrite, viaApp.canWrite, path);
  }
  // Revoking it ends it, as for any authsu token.
  forMcp.revoke();
  await assert.rejects(authenticate(mcp(forMcp.token), f.env), {
    status: 401,
    code: "oauth_invalid_token",
  });
});

test("a revoked grant, a revoked account and an expired token are refused with 401", async (t) => {
  const f = await fixture(t);
  const revoked = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  await authenticate(mcp(revoked.token), f.env);
  revoked.revoke();
  await assert.rejects(authenticate(mcp(revoked.token), f.env), {
    status: 401,
    code: "oauth_invalid_token",
  });
  const account = f.authsu.appToken({ ...ada, id: "gone" }, { agentId: "a", scope: "pages:read" });
  await authenticate(mcp(account.token), f.env);
  f.authsu.revoke("gone");
  await assert.rejects(authenticate(mcp(account.token), f.env), { status: 401 });
  const short = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read", seconds: -1 });
  await assert.rejects(authenticate(mcp(short.token), f.env), { status: 401 });
});

test("every request asks authsu again, so revoking takes effect at once", async (t) => {
  const f = await fixture(t);
  const { token, revoke } = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  await authenticate(mcp(token), f.env);
  await authenticate(mcp(token), f.env);
  assert.equal(f.authsu.introspections().length, 2);
  revoke();
  await assert.rejects(authenticate(mcp(token), f.env), { status: 401 });
  assert.equal(f.authsu.introspections().length, 3);
});

test("a bearer that isn't shaped like an authsu token is never sent to authsu", async (t) => {
  const f = await fixture(t);
  for (const bad of ["susu_at_short", "susu_key_" + "a".repeat(43), "susu_at_" + "!".repeat(43)])
    assert.equal(isAuthsuAccessToken(bad), false, bad);
  await assert.rejects(authenticate(mcp("susu_at_short"), f.env), { status: 401 });
  assert.equal(f.authsu.introspections().length, 0);
});

test("scopes map to read, write and share", () => {
  const holds = (...names) => new Set(names);
  assert.deepEqual(scopesFor(holds("pages:read")), {
    canRead: true,
    canWrite: false,
    canShare: false,
  });
  assert.deepEqual(scopesFor(holds("pages:read", "pages:write", "pages:share")), {
    canRead: true,
    canWrite: true,
    canShare: true,
  });
  // Write does not imply read.
  assert.equal(scopesFor(holds("pages:write")).canRead, false);
  // Names outside the app resource grant nothing, the retired `mcp:` pair included.
  assert.deepEqual(scopesFor(holds("mcp:read", "mcp:write", "profile")), {
    canRead: false,
    canWrite: false,
    canShare: false,
  });
});

test("every agent route takes the same pages:* scopes", async (t) => {
  const f = await fixture(t);
  const writer = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read pages:write" });
  const reader = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  for (const path of [
    "/mcp",
    "/api/pages",
    "/api/tools",
    "/api/pages/p/tags/t",
    "/internal/catalog",
    "/internal/tool",
    "/whoami",
  ]) {
    const method = path === "/whoami" ? "GET" : "POST";
    assert.equal((await authenticate(call(writer.token, { path, method }), f.env)).canWrite, true);
    assert.equal((await authenticate(call(reader.token, { path, method }), f.env)).canWrite, false);
  }
});

test("read-only tokens cannot write, and a token with no Pages scope is refused", async (t) => {
  const f = await fixture(t);
  const reader = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  assert.equal((await authenticate(mcp(reader.token), f.env)).canWrite, false);
  const readerRest = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  assert.equal((await authenticate(rest(readerRest.token), f.env)).canWrite, false);
  const writeOnly = f.authsu.appToken(ada, { agentId: "a", scope: "pages:write" });
  await assert.rejects(authenticate(mcp(writeOnly.token), f.env), {
    status: 403,
    code: "oauth_insufficient_scope",
  });
  const unrelated = f.authsu.appToken(ada, { agentId: "a", scope: "profile org:read" });
  await assert.rejects(authenticate(mcp(unrelated.token), f.env), {
    status: 403,
    code: "oauth_insufficient_scope",
  });
});

test("pages:share is canShare, and the sharing hops need it", async (t) => {
  const f = await fixture(t);
  const sharer = f.authsu.appToken(ada, {
    agentId: "a",
    scope: "pages:read pages:write pages:share",
  });
  assert.equal((await authenticate(rest(sharer.token), f.env)).canShare, true);
  assert.equal((await authenticate(mcp(sharer.token), f.env)).canShare, true);
  const noShare = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read pages:write" });
  assert.equal((await authenticate(rest(noShare.token), f.env)).canShare, false);
  assert.equal((await authenticate(mcp(noShare.token), f.env)).canShare, false);
  // The sharing hops need the scope before anything else.
  for (const path of ["/internal/access", "/internal/space/access"]) {
    await assert.rejects(
      authenticate(call(noShare.token, { path }), f.env),
      { status: 403, code: "oauth_insufficient_scope", message: /sharing/ },
      path,
    );
    assert.equal((await authenticate(call(sharer.token, { path }), f.env)).canShare, true, path);
  }
});

test("an authsu token reaches the agent routes and nothing else", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read pages:read" });
  for (const path of ["/api/sync", "/api/connect", "/api/auth/grants", "/api/pages/x/assets"]) {
    await assert.rejects(authenticate(call(token, { path }), f.env), {
      status: 403,
      reason: "credential_scope",
    });
  }
  assert.equal(f.authsu.introspections().length, 0, "refused before authsu is asked");
  for (const path of [
    "/mcp",
    "/internal/catalog",
    "/internal/tool",
    "/api/tools",
    "/api/pages",
    "/api/agents",
    "/api/agents/x",
    "/api/agents/x/avatar",
  ])
    assert.equal((await authenticate(call(token, { path }), f.env)).credentialKind, "oauth", path);
});

test("an insufficient scope is a 403 with a WWW-Authenticate challenge on every route", async (t) => {
  const f = await fixture(t);
  const noScope = f.authsu.appToken(ada, { agentId: "a", scope: "profile org:read" });
  const metadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
  const mcpMetadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
  const onMcp = await worker.fetch(mcp(noScope.token), f.env);
  assert.equal(onMcp.status, 403);
  assert.equal(
    onMcp.headers.get("www-authenticate"),
    `Bearer ${mcpMetadata}, error="insufficient_scope", scope="pages:read"`,
  );
  const onRest = await worker.fetch(rest(noScope.token, "/api/pages"), f.env);
  assert.equal(onRest.status, 403);
  assert.equal(
    onRest.headers.get("www-authenticate"),
    `Bearer ${metadata}, error="insufficient_scope", scope="pages:read"`,
  );
  assert.equal(onRest.headers.get("cache-control"), "no-store");
  // An invalid token on a REST route points at the same document.
  const dead = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  dead.revoke();
  const invalid = await worker.fetch(rest(dead.token, "/api/pages"), f.env);
  assert.equal(invalid.status, 401);
  assert.equal(
    invalid.headers.get("www-authenticate"),
    `Bearer ${metadata}, error="invalid_token"`,
  );
});

test("an authsu outage is a retryable 503, never a verdict on the token", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  for (const answer of [
    (_req, res) => res.writeHead(500).end("boom"),
    (_req, res) => res.writeHead(302, { location: "https://evil.example/" }).end(),
    (_req, res) => res.writeHead(200).end("not json"),
    (_req, res) => res.writeHead(200).end(JSON.stringify({ active: "yes" })),
    (_req, res) => res.writeHead(200).end(JSON.stringify([])),
    (_req, res) => res.writeHead(200).end("x".repeat(64 * 1024)),
  ]) {
    f.authsu.respondIntrospection(answer);
    await assert.rejects(authenticate(mcp(token), f.env), {
      status: 503,
      code: "sign_in_unavailable",
      retryable: true,
    });
  }
  // The token was fine all along.
  assert.equal((await authenticate(mcp(token), f.env)).credentialKind, "oauth");
});

test("an active answer that doesn't match the question is not trusted", async (t) => {
  const f = await fixture(t);
  const base = {
    active: true,
    sub: ada.id,
    act: { sub: "a" },
    scope: "pages:read",
    aud: origin,
    iss: f.authsu.origin,
    exp: Math.floor(Date.now() / 1000) + 300,
  };
  for (const answer of [
    { ...base, iss: "https://elsewhere.example" },
    { ...base, sub: "" },
    { ...base, sub: undefined },
    { ...base, exp: Math.floor(Date.now() / 1000) - 1 },
    { ...base, exp: undefined },
  ]) {
    f.authsu.respondIntrospection((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer)),
    );
    await assert.rejects(
      introspectAccessToken(f.config, "susu_at_" + "a".repeat(43), { env: f.env }),
      (error) => {
        assert.ok(error instanceof AuthsuIntrospectionUnavailable);
        return true;
      },
    );
  }
});

const liveAnswer = (f, extra) => ({
  active: true,
  sub: ada.id,
  scope: "pages:read pages:write",
  aud: origin,
  iss: f.authsu.origin,
  exp: Math.floor(Date.now() / 1000) + 300,
  ...extra,
});
const answerWith = (f, body) =>
  f.authsu.respondIntrospection((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body)),
  );

test("a grant the user holds (no act) is the person alone: admitted, with no actor", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.appToken(ada, { scope: "pages:read pages:write" });
  const answer = await introspectAccessToken(f.config, token, { env: f.env });
  assert.equal(answer.active, true);
  assert.equal(answer.actorId, null);
  const identity = await authenticate(mcp(token), f.env);
  assert.equal("actor" in identity, false);
  assert.equal(identity.canWrite, true);
  // The host's label for it: a bearer credential, not an agent.
  assert.equal(identity.driver, "API");
  assert.equal(
    identity.principal,
    authsuIdentity({ namespace: "user:authsu" }, { sub: ada.id }).principal,
  );
});

test("an agent-held grant has an actor, and an act that names no agent is refused", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.appToken(ada, { scope: "pages:read" });
  // `act` present but unusable is not the person alone, and a retry can't repair it.
  for (const act of [
    {},
    { sub: "" },
    { sub: 7 },
    { sub: null },
    "agent-1",
    ["agent-1"],
    { sub: "x".repeat(257) },
    null,
    // The old extension member is not an actor.
    { agent_id: "agent-1" },
  ]) {
    const body = liveAnswer(f, { act, agent_id: "agent-1" });
    answerWith(f, body);
    await assert.rejects(
      introspectAccessToken(f.config, token, { env: f.env }),
      (error) => {
        assert.ok(error instanceof AuthsuActorInvalid, JSON.stringify(act));
        assert.ok(!(error instanceof AuthsuIntrospectionUnavailable));
        return true;
      },
      JSON.stringify(act),
    );
    answerWith(f, body);
    await assert.rejects(
      authenticate(mcp(token), f.env),
      { status: 401, code: "oauth_invalid_token", reason: "credential_invalid" },
      JSON.stringify(act),
    );
    answerWith(f, body);
    const response = await worker.fetch(mcp(token), f.env);
    assert.equal(response.status, 401, JSON.stringify(act));
    assert.match(response.headers.get("www-authenticate"), /^Bearer resource_metadata="/);
  }
});

test("a missing organization doesn't make a live token unusable, and the actor is act.sub", async (t) => {
  const f = await fixture(t);
  answerWith(f, {
    active: true,
    sub: ada.id,
    act: { sub: "agent-7", act: { sub: "earlier-actor" } },
    // The old extension member is not read.
    agent_id: "agent-old",
    scope: "pages:read pages:write pages:share openid profile org:read",
    aud: origin,
    iss: f.authsu.origin,
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  const answer = await introspectAccessToken(f.config, "susu_at_" + "a".repeat(43), { env: f.env });
  assert.equal(answer.active, true);
  assert.equal(answer.actorId, "agent-7");
  assert.equal("agentId" in answer, false);
  assert.equal(answer.organizationId, null);
  // Only the scopes the app resource defines are kept.
  assert.deepEqual([...answer.scopes].sort(), ["pages:read", "pages:share", "pages:write"]);
});

test("authsu act.sub cannot spoof another provider or overflow ACTOR_ID_LIMIT", async (t) => {
  const f = await fixture(t);
  const spoofed = f.authsu.appToken(ada, {
    scope: "pages:read pages:write",
    agentId: "agent:kilo:victim",
  });
  const identity = await authenticate(mcp(spoofed.token), f.env);
  assert.deepEqual(identity.actor, { id: "agent:authsu:agent%3Akilo%3Avictim" });

  const oversized = f.authsu.appToken(ada, {
    scope: "pages:read pages:write",
    agentId: "a".repeat(250),
  });
  await assert.rejects(authenticate(mcp(oversized.token), f.env), {
    status: 401,
    code: "actor_invalid",
  });
});

test("the agent authsu names is the identity's actor, and the person stays the principal", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.appToken(ada, { scope: "pages:read pages:write", agentId: "agent-7" });
  const identity = await authenticate(mcp(token), f.env);
  assert.deepEqual(identity.actor, { id: "agent:authsu:agent-7" });
  assert.equal(identity.driver, "Agent");
  assert.equal(
    identity.principal,
    authsuIdentity({ namespace: "user:authsu" }, { sub: ada.id }).principal,
  );
  // Two agents of one person are two actors under one principal.
  const other = f.authsu.appToken(ada, { scope: "pages:read pages:write", agentId: "agent-8" });
  const second = await authenticate(mcp(other.token), f.env);
  assert.deepEqual(second.actor, { id: "agent:authsu:agent-8" });
  assert.equal(second.principal, identity.principal);
  // The same person holding the grant themselves is the principal, no actor.
  const own = f.authsu.appToken(ada, { scope: "pages:read pages:write" });
  const person = await authenticate(mcp(own.token), f.env);
  assert.equal(person.actor, undefined);
  assert.equal(person.principal, identity.principal);
});

test("what the client says about itself never sets or changes the actor", async (t) => {
  const f = await fixture(t);
  const headers = {
    "x-pages-agent": "agent-99",
    "x-pages-agent-icon": "mic",
    "x-pages-actor": "agent-99",
    "x-pages-driver": "Browser",
  };
  const agent = f.authsu.appToken(ada, { scope: "pages:read pages:write", agentId: "agent-7" });
  const spoofed = await authenticate(mcp(agent.token, { headers }), f.env);
  assert.deepEqual(spoofed.actor, { id: "agent:authsu:agent-7" });
  // The header is the client's word: it is not read, not kept, and the driver
  // is the host's label for an agent token.
  assert.equal(spoofed.agent, undefined);
  assert.equal(spoofed.agentIcon, undefined);
  assert.equal(spoofed.driver, "Agent");
  assert.equal(spoofed.clientProvenance, undefined);
  // Nor can it make a user-held grant an agent.
  const own = f.authsu.appToken(ada, { scope: "pages:read pages:write" });
  const person = await authenticate(mcp(own.token, { headers }), f.env);
  assert.equal(person.actor, undefined);
  assert.equal(person.driver, "API");
});

test("the gateway answers an invalid token with the reconnect challenge", async (t) => {
  const f = await fixture(t);
  const { token, revoke } = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  revoke();
  const response = await worker.fetch(mcp(token), f.env);
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /^Bearer resource_metadata="/);
});

/** The tool names `tools/list` returned over the gateway for `token`. */
async function listedToolNames(f, token) {
  const response = await worker.fetch(mcp(token), f.env);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).result.tools.map((tool) => tool.name);
}

const SHARE_TOOLS = ["get_access", "manage_access"];

test("tools/list shows the sharing tools only to an authsu token that holds pages:share", async (t) => {
  const f = await fixture(t);
  for (const scope of ["pages:read", "pages:read pages:write"]) {
    const { token } = f.authsu.appToken(ada, { agentId: "a", scope });
    const names = await listedToolNames(f, token);
    assert.ok(names.includes("read_page"), scope);
    for (const name of SHARE_TOOLS) assert.ok(!names.includes(name), `${scope} lists ${name}`);
    assert.equal((await authenticate(mcp(token), f.env)).canShare, false, scope);
  }
  // pages:share alone neither reads nor lists: share does not imply read.
  const shareOnly = f.authsu.appToken(ada, { agentId: "a", scope: "pages:share" });
  await assert.rejects(authenticate(mcp(shareOnly.token), f.env), {
    status: 403,
    code: "oauth_insufficient_scope",
  });
  for (const scope of ["pages:read pages:share", "pages:read pages:write pages:share"]) {
    const { token } = f.authsu.appToken(ada, { agentId: "a", scope });
    const names = await listedToolNames(f, token);
    for (const name of SHARE_TOOLS) assert.ok(names.includes(name), `${scope} omits ${name}`);
    assert.equal((await authenticate(mcp(token), f.env)).canShare, true, scope);
  }
});

test("calling a hidden sharing tool without pages:share is challenged for pages:share, and a write-only grant can't share", async (t) => {
  const f = await fixture(t);
  const call = async (scope, name, args) => {
    const { token } = f.authsu.appToken(ada, { agentId: "a", scope });
    const response = await worker.fetch(
      mcp(token, {
        body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
      }),
      f.env,
    );
    return (await response.json()).result;
  };
  const args = { page_id: "33333333-3333-4333-8333-333333333333" };
  // Hidden from the list but still callable, so the refusal carries the
  // challenge a client reconnects with: the scopes the tool needs, pages:share
  // among them.
  const read = await call("pages:read pages:write", "get_access", args);
  assert.equal(read.isError, true);
  assert.match(read.structuredContent.error, /Share button in the browser/);
  const challenge = read._meta["mcp/www_authenticate"][0];
  assert.match(challenge, /error="insufficient_scope"/);
  assert.match(challenge, /scope="pages:read pages:share"/);
  assert.ok(
    challenge.includes(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`),
  );
  const manage = await call("pages:read pages:write", "manage_access", {
    ...args,
    action: "invite",
    email: "a@example.com",
    role: "viewer",
    expected_revision: 1,
    nonce: "n1",
  });
  assert.equal(manage.isError, true);
  assert.match(
    manage._meta["mcp/www_authenticate"][0],
    /scope="pages:read pages:write pages:share"/,
  );
});

test("an unusable authsu setting answers a named 500 before any token is read, not a retryable 503", async (t) => {
  const f = await fixture(t);
  const { token } = f.authsu.appToken(ada, { agentId: "a", scope: "pages:read" });
  const logged = t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", () => assert.fail("a misconfigured deployment asks no one"));
  for (const bad of [
    { PAGES_AUTHSU_URL: "not a url" },
    { PAGES_AUTHSU_URL: "http://auth.example" },
    { PAGES_AUTHSU_RESOURCE: "https://elsewhere.example" },
    { PAGES_AUTHSU_OAUTH_MODE: "bogus-mode" },
  ]) {
    const response = await worker.fetch(mcp(token), { ...f.env, ...bad });
    // A setting only the operator can repair is a 500 that names the setting
    // in the log. A 503 `sign_in_unavailable` is for an authsu outage, which a
    // client retries; retrying this one never helps.
    assert.equal(response.status, 500, JSON.stringify(bad));
    assert.equal((await response.json()).code, "server_misconfigured");
  }
  const events = logged.mock.calls.map((call) => call.arguments[1]?.event);
  assert.deepEqual(events, Array(4).fill("config.authsu_invalid"));
  assert.match(logged.mock.calls.at(-1).arguments[1]?.reason, /PAGES_AUTHSU_OAUTH_MODE/);
  assert.ok(!logged.mock.calls.at(-1).arguments[1]?.reason.includes("bogus-mode"));
  assert.equal(f.authsu.introspections().length, 0);
});

test("PAGES_AUTHSU_OAUTH_MODE=pages keeps Pages OAuth active and refuses authsu bearer tokens locally", async (t) => {
  const f = await fixture(t, { PAGES_AUTHSU_OAUTH_MODE: "pages" });
  assert.equal(authsuOAuthMode(f.env), "pages");
  assert.equal(authsuResource(f.env, new Request(`${origin}/`)), null);
  assert.equal(authsuLegacyGrantsEnabled(f.env), false);

  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const response = await handleOAuth(new Request(origin + path), f.env);
    assert.equal(response.status, 200, path);
    const body = await response.json();
    assert.equal(body.resource, `${origin}/mcp`, path);
    assert.deepEqual(body.authorization_servers, [origin], path);
  }
  const asMetadata = await handleOAuth(
    new Request(`${origin}/.well-known/oauth-authorization-server`),
    f.env,
  );
  assert.equal(asMetadata.status, 200);
  assert.equal((await asMetadata.json()).issuer, origin);

  const { token } = f.authsu.appToken(ada, { agentId: "agent-7", scope: "pages:read pages:write" });
  const refused = await worker.fetch(mcp(token), f.env);
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).code, "api_keys_unsupported");
  assert.equal(
    refused.headers.get("www-authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
  );
  assert.equal(f.authsu.introspections().length, 0);
});

test("PAGES_AUTHSU_OAUTH_MODE=transition authenticates authsu tokens while keeping protected resource metadata on authsu", async (t) => {
  const f = await fixture(t, { PAGES_AUTHSU_OAUTH_MODE: "transition" });
  assert.equal(authsuOAuthMode(f.env), "transition");
  assert.equal(authsuLegacyGrantsEnabled(f.env), true);

  const bare = await handleOAuth(
    new Request(`${origin}/.well-known/oauth-protected-resource`),
    f.env,
  );
  assert.deepEqual(await bare.json(), expectedMetadata(f));
  const mcpMeta = await handleOAuth(
    new Request(`${origin}/.well-known/oauth-protected-resource/mcp`),
    f.env,
  );
  assert.deepEqual(await mcpMeta.json(), { ...expectedMetadata(f), resource: `${origin}/mcp` });

  const { token } = f.authsu.appToken(ada, { agentId: "agent-7", scope: "pages:read pages:write" });
  const listed = await listedToolNames(f, token);
  assert.ok(listed.includes("read_page"));
  assert.equal(f.authsu.introspections().length, 1);
});

test("PAGES_AUTHSU_OAUTH_MODE validates eagerly and accepts only authsu, pages, or transition", async (t) => {
  const f = await fixture(t);
  for (const [value, expected] of [
    [undefined, "authsu"],
    ["", "authsu"],
    ["  ", "authsu"],
    ["authsu", "authsu"],
    ["pages", "pages"],
    ["transition", "transition"],
  ]) {
    const env = { ...f.env, PAGES_AUTHSU_OAUTH_MODE: value };
    assert.equal(authsuOAuthMode(env), expected, String(value));
    assert.equal(authsuConfigFailure(env), null, String(value));
  }
  for (const invalid of ["page", "PAGES", "legacy", "true", 1]) {
    const env = { ...f.env, PAGES_AUTHSU_OAUTH_MODE: invalid };
    assert.throws(() => authsuOAuthMode(env), AuthsuConfigError, String(invalid));
    assert.throws(
      () => authsuResource(env, new Request(`${origin}/`)),
      AuthsuConfigError,
      String(invalid),
    );
    assert.throws(() => authsuLegacyGrantsEnabled(env), AuthsuConfigError, String(invalid));
    assert.equal(authsuConfigFailure(env)?.status, 500, String(invalid));
  }
  // Ignored when authsu sign-in is off.
  assert.equal(
    authsuConfigFailure({ ...f.env, PAGES_AUTHSU_URL: undefined, PAGES_AUTHSU_OAUTH_MODE: "bad" }),
    null,
  );
});
