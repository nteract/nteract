import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthFixture } from "../auth-fixtures.mjs";
import {
  agentLabel,
  authenticate,
  bearerDriver,
  requireSameOrigin,
  readJson,
  errorResponse,
  logFailure,
} from "./auth.ts";
import worker from "./index.ts";

test("whoami returns only verified self-account data and credential capability", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  for (const canWrite of [true, false]) {
    const token = fixture.apiKey({ scopes: [canWrite ? "cloud:write" : "cloud:read"] });
    const response = await worker.fetch(
      new Request("https://pages.invalid/whoami?email=forged", {
        headers: {
          authorization: `Bearer ${token}`,
          "x-principal": "forged",
          "x-pages-verified-email": "forged@example.invalid",
          "x-notebook-cloud-display-name": "Forged Name",
          "x-scope": "editor",
        },
      }),
      fixture.env,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      account: {
        principal: `user:anaconda-fixture:${fixture.subject}`,
        display_name: "Fixture Person",
        email: "fixture@example.invalid",
      },
      credential: { kind: "api-key", can_write: canWrite },
    });
  }
});

test("whoami leaves absent profile fields unknown", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", async (...args) => {
    const body = await (await fixture.fetch(...args)).json();
    delete body.passport.profile;
    return Response.json(body);
  });
  const response = await worker.fetch(
    new Request("https://pages.invalid/whoami", {
      headers: { authorization: `Bearer ${fixture.apiKey()}` },
    }),
    fixture.env,
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).account, {
    principal: `user:anaconda-fixture:${fixture.subject}`,
    display_name: null,
  });
});

test("whoami rejects missing or invalid credentials, preserves outages and rejects other methods", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  t.mock.method(console, "error", () => {});
  for (const [token, status] of [
    [undefined, 401],
    [fixture.apiKey({ status: 401 }), 401],
    [fixture.apiKey({ status: 503 }), 503],
    [fixture.apiKey({ status: 429 }), 503],
  ]) {
    const response = await worker.fetch(
      new Request("https://pages.invalid/whoami", {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
      fixture.env,
    );
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(Object.hasOwn(await response.json(), "account"), false);
  }
  for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
    const response = await worker.fetch(
      new Request("https://pages.invalid/whoami", { method }),
      fixture.env,
    );
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "GET");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("API keys use production scope checks and ignore claimed account/operator headers", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  const request = (token) =>
    new Request("https://pages.invalid/api/connect?page=test", {
      headers: {
        authorization: `Bearer ${token}`,
        "x-pages-driver": "ChatGPT",
        "x-principal": "system:admin",
        "x-scope": "editor",
        "x-operator": "administrator",
        "x-notebook-cloud-principal": "system:admin",
      },
    });
  const identity = await authenticate(request(fixture.apiKey()), fixture.env);
  assert.equal(identity.principal, `user:anaconda-fixture:${fixture.subject}`);
  assert.equal(identity.displayName, "Fixture Person");
  assert.equal(identity.driver, "ChatGPT");
  assert.equal(identity.canWrite, true);
  const reader = await authenticate(
    request(fixture.apiKey({ scopes: ["cloud:read"] })),
    fixture.env,
  );
  assert.equal(reader.canWrite, false);
  await assert.rejects(
    authenticate(request(fixture.apiKey({ scopes: [] })), fixture.env),
    /scopes do not allow/,
  );
});

test("an API key can't present itself as a person in the browser", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  const token = fixture.apiKey();
  const as = (headers, query = "") =>
    authenticate(
      new Request(`https://pages.invalid/api/connect?page=test${query}`, {
        headers: { authorization: `Bearer ${token}`, ...headers },
      }),
      fixture.env,
    );
  for (const label of ["Browser", " browser ", "BROWSER"])
    assert.equal((await as({ "x-pages-driver": label })).driver, "API", label);
  assert.equal((await as({}, "&driver=Browser")).driver, "API");
  assert.equal((await as({})).driver, "API");
  assert.equal((await as({ "x-pages-driver": "Kilo" })).driver, "Kilo");
  assert.equal((await as({ "x-pages-driver": "Browser extension" })).driver, "Browser extension");
  // The agent label is a separate field and doesn't change the driver.
  const agent = await as({ "x-pages-driver": "Browser", "x-pages-agent": "release agent" });
  assert.equal(agent.driver, "API");
  assert.equal(agent.agent, "release agent");
  assert.equal(bearerDriver("Browser"), "API");
  assert.equal(bearerDriver("Mobile"), "Mobile");
});

test("API-key invitation identity comes from provider whoami and configured namespace, never caller claims", async (t) => {
  const fixture = await createAuthFixture();
  const verified = fixture.apiKey({ claimedSubject: "spoofed-subject" });
  const noEmail = fixture.apiKey();
  const rejected = fixture.apiKey({ status: 401 });
  const forwarded = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const headers = new Headers(options?.headers);
    forwarded.push(headers);
    const response = await fixture.fetch(url, options);
    if (!response.ok) return response;
    const body = await response.json();
    if (headers.get("authorization") === `Bearer ${noEmail}`) delete body.passport.profile.email;
    else body.passport.profile.email = "  provider@example.invalid  ";
    // Namespace is deployment configuration, even if the provider response
    // contains an extra field with that name.
    body.passport.principalNamespace = "untrusted-response-namespace";
    return Response.json(body);
  });
  const request = (token) =>
    new Request(
      "https://pages.invalid/api/auth/session?principal=spoofed:subject&namespace=spoofed&email=attacker@example.invalid",
      {
        headers: {
          authorization: `Bearer ${token}`,
          "x-pages-driver": "ChatGPT",
          "x-principal": "spoofed:subject",
          "x-principal-namespace": "spoofed",
          "x-notebook-cloud-principal": "spoofed:subject",
          "x-notebook-cloud-principal-namespace": "spoofed",
          "x-notebook-cloud-email": "attacker@example.invalid",
          "x-pages-verified-email": "attacker@example.invalid",
          "x-email-verified": "true",
          "x-email-proof": "attacker-proof",
        },
      },
    );
  const identity = await authenticate(request(verified), fixture.env);
  assert.equal(identity.principal, `user:anaconda-fixture:${fixture.subject}`);
  assert.equal(identity.namespace, "user:anaconda-fixture");
  assert.equal(identity.verifiedEmail, "provider@example.invalid");
  assert.equal(identity.emailProof, undefined);
  assert.equal(identity.credentialKind, "api-key");
  const missingEmail = await authenticate(request(noEmail), fixture.env);
  assert.equal(missingEmail.namespace, "user:anaconda-fixture");
  assert.equal(
    missingEmail.verifiedEmail,
    undefined,
    "caller claims cannot supply a missing provider email",
  );
  await assert.rejects(authenticate(request(rejected), fixture.env), /validation failed/);
  assert.equal(forwarded.length, 3, "each key is checked with the provider");
  for (const headers of forwarded) {
    assert.deepEqual([...headers.keys()].sort(), ["authorization", "user-agent"]);
    assert.ok(
      [verified, noEmail, rejected].some(
        (token) => headers.get("authorization") === `Bearer ${token}`,
      ),
    );
  }
  const response = await worker.fetch(request(verified), fixture.env);
  assert.equal(response.status, 200);
  const projection = await response.json();
  assert.deepEqual(projection.identity, {
    principal: identity.principal,
    displayName: identity.displayName,
    driver: "ChatGPT",
  });
  for (const privateField of [
    "verifiedEmail",
    "email",
    "emailProof",
    "verifiedEmailBinding",
    "namespace",
  ])
    assert.equal(Object.hasOwn(projection.identity, privateField), false);
  assert.equal(JSON.stringify(projection).includes("provider@example.invalid"), false);
  assert.equal(JSON.stringify(projection).includes("attacker-proof"), false);
});

test("an MCP session id becomes an account-scoped presence tag, never the raw id", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  const request = (session, path = "/mcp") =>
    new Request(`https://pages.invalid${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fixture.apiKey()}`,
        ...(session !== undefined && { "mcp-session-id": session }),
      },
    });
  const a = await authenticate(request("11111111-2222-4333-8444-555555555555"), fixture.env);
  const b = await authenticate(request("66666666-7777-4888-9999-000000000000"), fixture.env);
  const again = await authenticate(request("11111111-2222-4333-8444-555555555555"), fixture.env);
  assert.match(a.session, /^[0-9a-f]{16}$/);
  assert.equal(again.session, a.session, "stable per session");
  assert.notEqual(b.session, a.session, "distinct per session");
  assert.ok(!a.session.includes("1111"), "never the raw id");
  const none = await authenticate(request(undefined), fixture.env);
  assert.equal(none.session, undefined);
  for (const bad of ["short", "has space here!", "x".repeat(200)])
    await assert.rejects(authenticate(request(bad), fixture.env), /Invalid MCP session id/);
  // Internal forwards from /mcp keep the session.
  const forwarded = await authenticate(
    request("11111111-2222-4333-8444-555555555555", "/internal/tool"),
    fixture.env,
  );
  assert.equal(forwarded.session, a.session);
  // Other public routes ignore the header, even a malformed one.
  for (const path of ["/api/tools", "/api/connect?page=test"]) {
    const ignored = await authenticate(request("not valid!", path), fixture.env);
    assert.equal(ignored.session, undefined, path);
  }
});

test("a blank agent label means no label, so an unset {env:...} template still connects", () => {
  const request = (value) =>
    new Request("https://pages.test/mcp", {
      headers: value === undefined ? {} : { "x-pages-agent": value },
    });
  assert.equal(agentLabel(request()), undefined);
  assert.equal(agentLabel(request("")), undefined);
  assert.equal(agentLabel(request("   ")), undefined);
  assert.equal(agentLabel(request(" release agent ")), "release agent");
  assert.equal(agentLabel(request("x".repeat(80))), "x".repeat(80));
  assert.throws(() => agentLabel(request("x".repeat(81))), {
    status: 400,
    code: "invalid_agent_label",
    message:
      "The X-Pages-Agent label is at most 80 characters, with no control characters; this one has 81",
  });
  assert.throws(() => agentLabel(request("a\tb")), { code: "invalid_agent_label" });
});

test("cookie writes and WebSocket upgrades require same-origin, API keys never permit foreign Origin", () => {
  const env = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" };
  assert.throws(
    () =>
      requireSameOrigin(
        new Request("https://pages.invalid/api/tools", {
          method: "POST",
          headers: { cookie: "some-session" },
        }),
        env,
      ),
    /Origin is required/,
  );
  assert.throws(
    () =>
      requireSameOrigin(
        new Request("https://pages.invalid/api/sync", {
          headers: { cookie: "some-session", upgrade: "websocket", origin: "https://evil.invalid" },
        }),
        env,
      ),
    /Pages origin/,
  );
  assert.throws(
    () =>
      requireSameOrigin(
        new Request("https://pages.invalid/api/tools", {
          method: "POST",
          headers: { authorization: "Bearer key", origin: "https://evil.invalid" },
        }),
        env,
      ),
    /Pages origin/,
  );
  requireSameOrigin(
    new Request("https://pages.invalid/api/tools", {
      method: "POST",
      headers: { authorization: "Bearer key" },
    }),
    env,
  );
});

test("a JSON tool call with no credential at all is 401 auth_required; a cookie without Origin stays 403", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  const env = { ...fixture.env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" };
  const call = async (headers) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ operation: "list_pages", arguments: {} }),
      }),
      env,
    );
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual(await call({}), {
    status: 401,
    body: {
      error: "Send Authorization: Bearer <Anaconda API key>; see https://pages.invalid/connect",
      code: "auth_required",
    },
  });
  // The cookie is the ambient credential the Origin check guards.
  assert.deepEqual(await call({ cookie: "session=x" }), {
    status: 403,
    body: { error: "Origin is required", code: "access_denied" },
  });
  assert.equal((await call({ origin: "https://evil.invalid" })).status, 403);
  // A signed-out browser sends Origin and reaches sign-in.
  assert.deepEqual(await call({ origin: "https://pages.invalid" }), {
    status: 401,
    body: { error: "Sign in to Pages", code: "auth_required" },
  });
});

test("the /connect link comes from the configured origin, never the request", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  const call = async (env, authorization) => {
    const response = await worker.fetch(
      new Request("https://attacker.invalid/api/tools", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization && { authorization }),
        },
        body: JSON.stringify({ operation: "list_pages", arguments: {} }),
      }),
      env,
    );
    return (await response.json()).error;
  };
  const rejected = `Bearer ${fixture.apiKey({ status: 401 })}`;
  const configured = { ...fixture.env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" };
  assert.match(await call(configured), /see https:\/\/pages\.invalid\/connect$/);
  assert.match(await call(configured, rejected), /at https:\/\/pages\.invalid\/connect$/);
  const unconfigured = { ...fixture.env };
  delete unconfigured.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
  for (const message of [await call(unconfigured), await call(unconfigured, rejected)]) {
    assert.match(message, / \/connect$/);
    assert.doesNotMatch(message, /attacker/);
  }
});

test("an Anaconda rate limit or outage is a server failure, not invalid_api_key", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  t.mock.method(console, "error", () => {});
  const env = { ...fixture.env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" };
  for (const status of [429, 503]) {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fixture.apiKey({ status })}`,
        },
        body: JSON.stringify({ operation: "list_pages", arguments: {} }),
      }),
      env,
    );
    assert.equal(response.status, 503, String(status));
    const body = await response.json();
    assert.notEqual(body.code, "invalid_api_key", String(status));
    assert.doesNotMatch(body.error, /create a new one/, String(status));
  }
});

test("JSON tool refusals carry a code: rejected key, unknown operation, bad arguments, bad page_id", async (t) => {
  const fixture = await createAuthFixture();
  t.mock.method(globalThis, "fetch", fixture.fetch);
  const env = { ...fixture.env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" };
  const call = async (body, token = fixture.apiKey()) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env,
    );
    return { status: response.status, body: await response.json() };
  };
  const rejected = await call(
    { operation: "list_pages", arguments: {} },
    fixture.apiKey({ status: 401 }),
  );
  assert.equal(rejected.status, 401);
  assert.equal(rejected.body.code, "invalid_api_key");
  assert.match(rejected.body.error, /^Anaconda API key validation failed\. /);
  assert.match(rejected.body.error, /https:\/\/pages\.invalid\/connect$/);

  const unknown = await call({ operation: "list_everything", arguments: {} });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, "unknown_operation");
  assert.match(unknown.body.error, /^Unknown operation `list_everything`\. Valid operations: /);
  for (const name of [
    "list_pages",
    "read_page",
    "create_page",
    "create_project",
    "list_projects",
    "move_page",
  ])
    assert.ok(unknown.body.error.includes(name), name);
  assert.doesNotMatch(unknown.body.error, /_space/);
  assert.equal((await call({ arguments: {} })).body.code, "unknown_operation");

  const invalid = await call({ operation: "list_pages", arguments: [] });
  assert.deepEqual(invalid, {
    status: 400,
    body: { error: "arguments must be a JSON object", code: "invalid_arguments" },
  });

  const badId = await call({ operation: "read_page", arguments: { page_id: "not-a-page" } });
  assert.deepEqual(badId, {
    status: 400,
    body: { error: "Invalid page_id", code: "invalid_page_id" },
  });

  // A refusal without its own code gets one from its HTTP status, as an MCP
  // result does: a malformed body, and an argument check that names no code.
  const malformed = await worker.fetch(
    new Request("https://pages.invalid/api/tools", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fixture.apiKey()}` },
      body: "{",
    }),
    env,
  );
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "Invalid JSON", code: "invalid_request" });
  const badImport = await call({
    operation: "create_page_asset_upload",
    arguments: { page_id: crypto.randomUUID(), file: {} },
  });
  assert.equal(badImport.status, 400);
  assert.equal(badImport.body.code, "invalid_request");
  assert.match(
    badImport.body.error,
    /file takes the download_url and file_id your client supplied/,
  );
  assert.match(badImport.body.error, /without file and POST the bytes/);
  const mixed = await call({
    operation: "create_page_asset_upload",
    arguments: { page_id: crypto.randomUUID(), file: {}, size: 1 },
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.code, "invalid_arguments");
  assert.deepEqual(
    await call({ operation: "import_page_image", arguments: { page_id: crypto.randomUUID() } }),
    {
      status: 400,
      body: {
        error: "`import_page_image` was renamed `create_page_asset_upload`",
        code: "tool_renamed",
      },
    },
  );
  // A caller that polled for comments is sent to the comment queue.
  assert.deepEqual(await call({ operation: "list_comment_activity", arguments: {} }), {
    status: 400,
    body: {
      error: "`list_comment_activity` was renamed `list_page_comments`",
      code: "tool_renamed",
    },
  });
});

test("JSON API bounds body memory and rejects malformed input", async () => {
  await assert.rejects(
    readJson(new Request("https://pages.invalid/", { method: "POST", body: "x" })),
    /Invalid JSON/,
  );
  await assert.rejects(
    readJson(
      new Request("https://pages.invalid/", { method: "POST", body: "x".repeat(1024 * 1024 + 1) }),
    ),
    /too large/,
  );
});

test("server diagnostics identify the boundary without exposing provider errors or credentials", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const failure = Object.assign(new Error("provider body contains secret-token"), {
    name: "AuthError",
    status: 503,
  });
  const response = errorResponse(failure, "gateway");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Pages request failed" });
  assert.equal(logs[0][1].stage, "gateway");
  assert.equal(logs[0][1].errorType, "AuthError");
  assert.equal(logs[0][1].status, 503);
  assert.equal(JSON.stringify(logs).includes("secret-token"), false);
  errorResponse(Object.assign(new Error("Sign in"), { status: 401 }), "page");
  assert.equal(logs.length, 1, "ordinary denied HTTP requests are not server failures");
  logFailure(
    Object.assign(new Error("token"), { name: "sensitive-token-name", status: 403 }),
    "native-admission",
  );
  assert.equal(logs[1][1].errorType, "Error");
  assert.equal(JSON.stringify(logs).includes("token"), false);
  logFailure(
    Object.assign(Error("private principal and token"), {
      status: 503,
      code: "native_access_changed",
    }),
    "native-admission",
  );
  assert.equal(logs[2][1].reason, "native_access_changed");
  logFailure(
    Object.assign(Error("private body"), {
      status: 503,
      code: "private-token-value",
    }),
    "native-admission",
  );
  assert.equal(logs[3][1].reason, undefined);
  assert.equal(JSON.stringify(logs).includes("private"), false);
});

test("an unexpected 500 logs where it was thrown, without its message", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  class BackendError extends Error {
    constructor(operation, code, message) {
      super(message);
      Object.assign(this, { name: "BackendError", operation, code });
    }
  }
  function reservedUnion() {
    // A multi-line message must not be read as stack frames.
    throw new BackendError("store", "conflict", "secret page text\n    at leakedName (x:1:1)");
  }
  function reserveRecords() {
    reservedUnion();
  }
  let thrown;
  try {
    reserveRecords();
  } catch (error) {
    thrown = new AggregateError([error], "Accepted bridge mutations failed");
  }
  const response = errorResponse(thrown, "page");
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Pages request failed" });
  const [, record] = logs[0];
  assert.equal(record.errorType, "AggregateError");
  assert.deepEqual(record.cause.origin.slice(0, 2), ["reservedUnion", "reserveRecords"]);
  assert.equal(record.cause.errorType, "BackendError");
  assert.equal(record.cause.backend, "store/conflict");
  assert.ok(record.origin.length <= 3);
  const text = JSON.stringify(logs);
  assert.equal(text.includes("secret"), false);
  assert.equal(text.includes("leakedName"), false);
  assert.equal(text.includes("Accepted bridge"), false);
  // Thrown non-objects still produce a bounded record instead of a second failure.
  assert.equal(errorResponse(undefined, "page").status, 500);
  assert.equal(logs[1][1].errorType, "Error");
});

test("retryable server failures tell the caller to repeat the same request", async (t) => {
  t.mock.method(console, "error", () => {});
  const timeout = Object.assign(Error("This request took too long; retry it"), {
    status: 503,
    code: "request_timeout",
  });
  const response = errorResponse(timeout, "page");
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, "request_timeout");
  assert.equal(body.retryable, true);
  assert.match(body.error, /retry it/);
  // Other server failures keep the generic message.
  const hidden = errorResponse(Object.assign(Error("private"), { status: 503, code: "x" }));
  assert.deepEqual(await hidden.json(), { error: "Pages request failed" });
});

test("passage-conflict transport exposes only bounded recovery addresses", async () => {
  const error = Object.assign(Error("Target changed"), {
    status: 409,
    code: "edit_conflict",
    details: {
      current_heads: ["a".repeat(64)],
      current_revision: "r3",
      comment_revision: "c2; not a handle",
      conflicts: Array.from({ length: 20 }, () => ({
        node_id: "b".repeat(200),
        block_id: "a block key",
        reason: "Changed".repeat(100),
        markdown: "Do not leak arbitrary fields",
      })),
      private: "hidden",
    },
  });
  const response = errorResponse(error);
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.code, "edit_conflict");
  assert.equal(body.conflicts.length, 10);
  assert.deepEqual(Object.keys(body.conflicts[0]).sort(), ["node_id", "reason"]);
  assert.equal(body.conflicts[0].node_id.length, 192);
  assert.equal(body.conflicts[0].reason.length, 240);
  // Revisions leave as handles, and only well-formed ones; heads never do.
  assert.equal(body.current_revision, "r3");
  assert.equal(body.comment_revision, undefined);
  assert.equal(body.current_heads, undefined);
  assert.equal(body.conflicts[0].markdown, undefined);
  assert.equal(body.private, undefined);
});

test("a Kilo deployment refuses every non-OAuth bearer before any outbound request", async (t) => {
  const fixture = await createAuthFixture();
  const outbound = [];
  t.mock.method(globalThis, "fetch", async (...args) => {
    outbound.push(String(args[0]?.url ?? args[0]));
    return fixture.fetch(...args);
  });
  const env = {
    ...fixture.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    PAGES_KILO_APP_URL: "https://kilo.invalid",
  };
  const call = async (headers) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ operation: "list_pages", arguments: {} }),
      }),
      env,
    );
    return { status: response.status, body: await response.json() };
  };
  // A key the keyed provider would accept, and a token no provider knows.
  for (const token of [fixture.apiKey(), "kilo-cli-token", "a.b.c"]) {
    const refused = await call({ authorization: `Bearer ${token}` });
    assert.equal(refused.status, 401, token);
    assert.equal(refused.body.code, "api_keys_unsupported", token);
    assert.match(refused.body.error, /does not accept API keys/);
    assert.match(refused.body.error, /OAuth; see https:\/\/pages\.invalid\/connect$/);
    assert.doesNotMatch(refused.body.error, new RegExp(token.replace(/\./g, "\\.")));
  }
  // Refusals ahead of the key check keep their own codes.
  const upload = await call({ authorization: "Bearer pu1.token" });
  assert.equal(upload.body.code, "upload_capability_invalid");
  for (const token of ["pr1.token", "prs1.token"]) {
    const render = await call({ authorization: `Bearer ${token}` });
    assert.equal(render.status, 401, token);
    assert.equal(render.body.code, "render_link_invalid", token);
    assert.match(render.body.error, /opens in a browser/);
  }
  // A Pages OAuth token is handled by its own branch, never the key check.
  const oauth = await call({ authorization: "Bearer pages_not-a-grant" });
  assert.equal(oauth.status, 403);
  assert.notEqual(oauth.body.code, "api_keys_unsupported");
  const missing = await call({});
  assert.equal(missing.status, 401);
  assert.equal(missing.body.code, "auth_required");
  assert.match(missing.body.error, /no API keys/);
  assert.doesNotMatch(missing.body.error, /Bearer/);
  assert.deepEqual(outbound, [], "no request left the deployment");
});

test("a bearer on a Kilo deployment is refused with the key-verifier fixture left untouched", async (t) => {
  const fixture = await createAuthFixture();
  const verifier = t.mock.method(globalThis, "fetch", () => {
    throw Error("A Kilo deployment must not contact an account service");
  });
  const env = { ...fixture.env, PAGES_KILO_APP_URL: "https://kilo.invalid" };
  await assert.rejects(
    authenticate(
      new Request("https://pages.invalid/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${fixture.apiKey()}` },
      }),
      env,
    ),
    { status: 401, code: "api_keys_unsupported" },
  );
  assert.equal(verifier.mock.callCount(), 0);
});
