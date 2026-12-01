import assert from "node:assert/strict";
import { test } from "node:test";
import { authsuDirectory, sealDirectoryAccess } from "./authsu-directory.mjs";

test("only an unexpired directory grant for this issuer, account and organization reaches authsu", async () => {
  const issuer = "https://auth.example";
  const env = {
    PAGES_AUTHSU_URL: issuer,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "directory-test-secret-".repeat(3),
  };
  const principal = "user:authsu:owner";
  const organizationId = "0190a0b0-0000-7000-8000-00000000a001";
  const memberId = "0190a0b0-0000-7000-8000-00000000a002";
  const tokens = {
    access_token: "fixture-access",
    expires_in: 900,
    scope: "openid profile directory:read",
  };
  const seal = (overrides = {}, now = Date.now()) =>
    sealDirectoryAccess(
      env,
      { issuer },
      principal,
      organizationId,
      { ...tokens, ...overrides },
      now,
    );
  for (const scope of [null, {}, "openid profile", "directory:reader"])
    assert.equal(await seal({ scope }), null);
  const input = { principal, organizationId, memberId, credential: await seal() };
  assert.ok(!input.credential.includes(tokens.access_token));
  const calls = [];
  let response = () => Response.json({ members: [] });
  const fetcher = (url, init) => {
    calls.push({ url, init });
    return response();
  };
  const directory = authsuDirectory(env, fetcher);
  for (const override of [
    { principal: "user:authsu:other" },
    { organizationId: memberId },
    { credential: await seal({}, Date.now() - 901000) },
  ])
    assert.deepEqual(await directory.resolve({ ...input, ...override }), { refused: "credential" });
  assert.deepEqual(
    await authsuDirectory({ ...env, PAGES_AUTHSU_URL: "https://other.example" }, fetcher).resolve(
      input,
    ),
    { refused: "credential" },
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(await directory.resolve(input), { member: null });
  const [{ url, init }] = calls;
  assert.equal(url, `${issuer}/api/org/${organizationId}/directory`);
  assert.equal(init.headers.authorization, "Bearer fixture-access");
  assert.equal(init.redirect, "manual");
  assert.deepEqual(JSON.parse(init.body), { memberId });
  for (const picture of [
    undefined,
    "https://elsewhere.example/one",
    issuer + "/api/pictures/one",
  ]) {
    response = () => Response.json({ members: [{ id: memberId, name: "Ada", picture }] });
    const { member } = await directory.resolve(input);
    assert.equal(member.imageUrl, picture?.startsWith(issuer) ? picture : null);
  }
  for (const body of [
    {},
    { members: [{ id: organizationId, name: "Wrong person" }] },
    { members: [{ id: memberId, name: "hidden@example.test" }] },
  ]) {
    response = () => Response.json(body);
    await assert.rejects(directory.resolve(input), { name: "DirectoryProtocolError" });
  }
  response = () =>
    new Response(null, { status: 307, headers: { location: "https://other.example" } });
  await assert.rejects(directory.resolve(input), { name: "DirectoryUnavailable" });
  response = () => new Response(null, { status: 401 });
  assert.deepEqual(await directory.resolve(input), { refused: "credential" });
});

test("misconfigured PAGES_AUTHSU_URL surfaces DirectoryUnavailable instead of TypeError", async () => {
  const issuer = "https://auth.example";
  const secret = "directory-test-secret-".repeat(3);
  const principal = "user:authsu:owner";
  const organizationId = "0190a0b0-0000-7000-8000-00000000a001";
  const memberId = "0190a0b0-0000-7000-8000-00000000a002";
  const credential = await sealDirectoryAccess(
    { NOTEBOOK_CLOUD_APP_SESSION_SECRET: secret },
    { issuer },
    principal,
    organizationId,
    { access_token: "fixture-access", expires_in: 900, scope: "openid directory:read" },
    Date.now(),
  );
  const fetcher = () => {
    throw new Error("should not fetch when issuer is misconfigured");
  };
  for (const PAGES_AUTHSU_URL of [
    undefined,
    "not a url",
    "http://auth.example",
    "https://auth.example/path",
  ]) {
    const directory = authsuDirectory(
      { PAGES_AUTHSU_URL, NOTEBOOK_CLOUD_APP_SESSION_SECRET: secret },
      fetcher,
    );
    await assert.rejects(
      directory.resolve({ principal, organizationId, memberId, credential }),
      { name: "DirectoryUnavailable" },
      String(PAGES_AUTHSU_URL),
    );
  }
});

test("429 Retry-After is validated and capped at 3600 seconds and non-200 bodies are cancelled", async () => {
  const issuer = "https://auth.example";
  const env = {
    PAGES_AUTHSU_URL: issuer,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "directory-test-secret-".repeat(3),
  };
  const principal = "user:authsu:owner";
  const organizationId = "0190a0b0-0000-7000-8000-00000000a001";
  const memberId = "0190a0b0-0000-7000-8000-00000000a002";
  const credential = await sealDirectoryAccess(
    env,
    { issuer },
    principal,
    organizationId,
    { access_token: "fixture-access", expires_in: 900, scope: "openid directory:read" },
    Date.now(),
  );
  const input = { principal, organizationId, memberId, credential };
  let nextResponse;
  const directory = authsuDirectory(env, async () => nextResponse);
  for (const [header, expected] of [
    ["30", 30_000],
    ["9999", 3_600_000],
    ["99999", undefined],
    ["0", undefined],
    ["-5", undefined],
    ["Wed, 21 Oct 2026 07:28:00 GMT", undefined],
    [null, undefined],
  ]) {
    let canceled = false;
    nextResponse = {
      ok: false,
      status: 429,
      headers: new Headers(header === null ? {} : { "retry-after": header }),
      body: {
        cancel: async () => {
          canceled = true;
        },
      },
    };
    await assert.rejects(
      directory.resolve(input),
      (error) => error.name === "DirectoryRateLimited" && error.retryAfterMs === expected,
      String(header),
    );
    assert.equal(canceled, true, `body canceled for retry-after=${header}`);
  }
});

test("sealDirectoryAccess honors inheritedDirectoryScope only when scope is omitted", async () => {
  const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: "directory-test-secret-".repeat(3) };
  const config = { issuer: "https://auth.example" };
  const principal = "user:authsu:owner";
  const organizationId = "0190a0b0-0000-7000-8000-00000000a001";
  const base = { access_token: "tok", expires_in: 900 };
  const now = Date.now();
  assert.equal(await sealDirectoryAccess(env, config, principal, organizationId, base, now), null);
  assert.ok(
    await sealDirectoryAccess(env, config, principal, organizationId, base, now, {
      inheritedDirectoryScope: true,
    }),
  );
  for (const scope of ["openid profile", "", null, {}]) {
    assert.equal(
      await sealDirectoryAccess(env, config, principal, organizationId, { ...base, scope }, now, {
        inheritedDirectoryScope: true,
      }),
      null,
      `explicit scope ${JSON.stringify(scope)} must drop directory access`,
    );
  }
});
