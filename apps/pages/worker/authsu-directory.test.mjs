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
