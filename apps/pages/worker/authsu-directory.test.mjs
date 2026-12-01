import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authsuDirectory,
  DIRECTORY_CREDENTIAL,
  directoryCredentialStep,
  exchangeDirectoryCredential,
  sealDirectoryAccess,
} from "./authsu-directory.mjs";
import { authsuClientSecret, exchangeForDirectoryToken } from "./authsu-http.mjs";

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

test("sealDirectoryAccess seals only a token whose answer names directory:read", async () => {
  const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: "directory-test-secret-".repeat(3) };
  const config = { issuer: "https://auth.example" };
  const principal = "user:authsu:owner";
  const organizationId = "0190a0b0-0000-7000-8000-00000000a001";
  const base = { access_token: "tok", expires_in: 900 };
  const now = Date.now();
  // The app resource's token carries no directory scope, and an answer that
  // omits `scope` is no evidence of one.
  assert.equal(await sealDirectoryAccess(env, config, principal, organizationId, base, now), null);
  for (const scope of ["openid profile", "", null, {}])
    assert.equal(
      await sealDirectoryAccess(env, config, principal, organizationId, { ...base, scope }, now),
      null,
      `scope ${JSON.stringify(scope)} must not open the directory`,
    );
  assert.ok(
    await sealDirectoryAccess(
      env,
      config,
      principal,
      organizationId,
      { ...base, scope: "openid profile directory:read" },
      now,
    ),
  );
});

const SECRET = "directory-client-secret-0123456789abcdef";
const response = (overrides = {}) => ({
  access_token: "exchanged-token",
  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
  token_type: "Bearer",
  expires_in: 300,
  scope: "org:read directory:read",
  ...overrides,
});

test("the exchange is an RFC 8693 request with HTTP Basic client authentication only", async () => {
  const issuer = "https://auth.example";
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    return Response.json(response());
  };
  const issued = await exchangeForDirectoryToken(fetcher, issuer, SECRET, "user-app-token");
  assert.deepEqual(issued, {
    access_token: "exchanged-token",
    expires_in: 300,
    scope: "org:read directory:read",
  });
  const [{ url, init }] = calls;
  assert.equal(url, `${issuer}/oauth/token`);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(
    init.headers.Authorization,
    `Basic ${Buffer.from(`app.susu.dev:${SECRET}`).toString("base64")}`,
  );
  const form = Object.fromEntries(init.body);
  assert.deepEqual(form, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: "user-app-token",
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    audience: issuer,
    scope: "org:read directory:read",
  });
  assert.ok(!init.body.toString().includes(SECRET));
});

test("Basic credentials are form-urlencoded before base64, as RFC 6749 says", async () => {
  let header;
  const fetcher = async (_url, init) => {
    header = init.headers.Authorization;
    return Response.json(response());
  };
  const secret = "a b+c/d:e%f&g=h~i!j*k(l)m'n;o@p#q$r,s?t[u]v{w}x";
  await exchangeForDirectoryToken(fetcher, "https://auth.example", secret, "t");
  const [id, value] = Buffer.from(header.slice("Basic ".length), "base64").toString().split(":");
  assert.equal(id, "app.susu.dev");
  assert.equal(decodeURIComponent(value.replaceAll("+", " ")), secret);
  assert.ok(!value.includes(" "));
});

test("the client secret is 32 to 256 visible ASCII characters, or the directory is off", () => {
  const ok = ["a".repeat(32), "a".repeat(256), "!".repeat(40), "~".repeat(40), SECRET];
  for (const secret of ok)
    assert.equal(authsuClientSecret({ PAGES_AUTHSU_CLIENT_SECRET: secret }), secret);
  for (const secret of [
    undefined,
    null,
    "",
    7,
    "a".repeat(31),
    "a".repeat(257),
    `${"a".repeat(40)} `,
    ` ${"a".repeat(40)}`,
    `${"a".repeat(20)} ${"a".repeat(20)}`,
    `${"a".repeat(40)}\n`,
    `${"a".repeat(40)}é`,
  ])
    assert.equal(authsuClientSecret({ PAGES_AUTHSU_CLIENT_SECRET: secret }), null, String(secret));
  assert.equal(authsuClientSecret(undefined), null);
});

test("an exchange answer is accepted only if it is entirely what was asked for", async () => {
  const ask = (answer, status = 200) =>
    exchangeForDirectoryToken(
      async () => (status === 200 ? Response.json(answer) : new Response(null, { status })),
      "https://auth.example",
      SECRET,
      "t",
    );
  assert.equal((await ask(response())).scope, "org:read directory:read");
  assert.equal((await ask(response({ scope: "directory:read" }))).scope, "directory:read");
  assert.equal((await ask(response({ token_type: "bearer" }))).expires_in, 300);
  for (const bad of [
    null,
    [],
    "x",
    response({ access_token: undefined }),
    response({ access_token: 1 }),
    response({ access_token: "" }),
    response({ issued_token_type: undefined }),
    response({ issued_token_type: "urn:ietf:params:oauth:token-type:refresh_token" }),
    response({ token_type: undefined }),
    response({ token_type: "DPoP" }),
    response({ expires_in: undefined }),
    response({ expires_in: 0 }),
    response({ expires_in: -1 }),
    response({ expires_in: 2.5 }),
    response({ expires_in: "300" }),
    response({ scope: undefined }),
    response({ scope: "" }),
    response({ scope: "org:read  directory:read" }),
    response({ scope: "org:read org:read" }),
    response({ scope: "org:read admin" }),
    response({ scope: "openid" }),
    response({ scope: ["org:read"] }),
    response({ refresh_token: "r" }),
    response({ id_token: "i" }),
  ])
    await assert.rejects(ask(bad), { name: "AuthsuProtocolError" }, JSON.stringify(bad));
  for (const status of [400, 401, 403, 404])
    await assert.rejects(ask(null, status), { name: "AuthsuProtocolError" }, String(status));
  for (const status of [429, 500, 503])
    await assert.rejects(ask(null, status), { name: "AuthsuUnavailable" }, String(status));
  await assert.rejects(
    exchangeForDirectoryToken(
      async () => {
        throw new Error("network");
      },
      "https://auth.example",
      SECRET,
      "t",
    ),
    { name: "AuthsuUnavailable" },
  );
  await assert.rejects(
    exchangeForDirectoryToken(
      async () => new Response(null, { status: 307, headers: { location: "https://x.example" } }),
      "https://auth.example",
      SECRET,
      "t",
    ),
    { name: "AuthsuProtocolError" },
  );
  await assert.rejects(
    exchangeForDirectoryToken(
      async () => new Response("x".repeat(70_000)),
      "https://auth.example",
      SECRET,
      "t",
    ),
    { name: "AuthsuProtocolError" },
  );
});

test("the credential state machine settles on the answer of the one exchange", () => {
  const { disabled, exchanging, sealed, unavailable, refused } = DIRECTORY_CREDENTIAL;
  assert.equal(directoryCredentialStep(undefined, { type: "start", enabled: false }), disabled);
  assert.equal(directoryCredentialStep(undefined, { type: "start", enabled: true }), exchanging);
  assert.equal(directoryCredentialStep(exchanging, { type: "issued" }), sealed);
  assert.equal(directoryCredentialStep(exchanging, { type: "unreachable" }), unavailable);
  assert.equal(directoryCredentialStep(exchanging, { type: "rejected" }), refused);
  // Every settled state is final, and an event that doesn't apply changes nothing.
  for (const state of [disabled, sealed, unavailable, refused])
    for (const type of ["start", "issued", "unreachable", "rejected"])
      assert.equal(directoryCredentialStep(state, { type, enabled: true }), state);
  assert.equal(directoryCredentialStep(undefined, { type: "issued" }), undefined);
  assert.equal(directoryCredentialStep(exchanging, { type: "start", enabled: true }), exchanging);
});

test("exchangeDirectoryCredential seals the exchanged token and reports its scope", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(String(line)));
  const issuer = "https://auth.example";
  const env = {
    PAGES_AUTHSU_URL: issuer,
    PAGES_AUTHSU_CLIENT_SECRET: SECRET,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "directory-test-secret-".repeat(3),
  };
  const principal = "user:authsu:owner";
  const organizationId = "0190a0b0-0000-7000-8000-00000000a001";
  let calls = 0;
  let answer = () => Response.json(response());
  const fetcher = async () => {
    calls++;
    return answer();
  };
  const run = (overrides = {}, subject = "app-token", id = organizationId) =>
    exchangeDirectoryCredential(
      { ...env, ...overrides },
      { issuer },
      principal,
      id,
      subject,
      fetcher,
    );
  const ok = await run();
  assert.equal(ok.directoryScope, true);
  assert.equal(ok.expiresIn, 300);
  assert.ok(ok.credential && !ok.credential.includes("exchanged-token"));
  // The scope reflects what the exchange says: an answer without directory:read seals nothing.
  answer = () => Response.json(response({ scope: "org:read" }));
  assert.deepEqual(await run(), { credential: null, directoryScope: false, expiresIn: null });
  answer = () => Response.json(response());
  // Nothing is sent without a secret, an organization or a subject.
  calls = 0;
  for (const none of [
    await run({ PAGES_AUTHSU_CLIENT_SECRET: undefined }),
    await run({}, "app-token", null),
    await run({}, null),
  ])
    assert.deepEqual(none, { credential: null, directoryScope: false, expiresIn: null });
  assert.equal(calls, 0);
  // A refusal or an outage is no credential, and never an error.
  for (const failing of [
    () => new Response(null, { status: 401 }),
    () => new Response(null, { status: 503 }),
    () => Response.json({}),
  ]) {
    answer = failing;
    assert.deepEqual(await run(), { credential: null, directoryScope: false, expiresIn: null });
  }
  // Each failure leaves one line naming the state, and nothing that identifies
  // a person, a token or the secret.
  // (an org:read-only answer, 401, 503 and an empty body: refused, refused,
  // unavailable, refused)
  assert.deepEqual(
    warnings.map((line) => JSON.parse(line).state),
    ["refused", "refused", "unavailable", "refused"],
  );
  assert.ok(warnings.every((line) => !line.includes(SECRET) && !line.includes("app-token")));
  // A sealing failure is not hidden as an authsu outage.
  answer = () => Response.json(response());
  await assert.rejects(run({ NOTEBOOK_CLOUD_APP_SESSION_SECRET: undefined }));
});

test("a set but malformed client secret logs disabled; an unset one stays quiet", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(String(line)));
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return Response.json(response());
  };
  const run = (secret) =>
    exchangeDirectoryCredential(
      { PAGES_AUTHSU_URL: "https://auth.example", PAGES_AUTHSU_CLIENT_SECRET: secret },
      { issuer: "https://auth.example" },
      "user:authsu:owner",
      "0190a0b0-0000-7000-8000-00000000a001",
      "app-token",
      fetcher,
    );
  const malformed = `${SECRET}\n`;
  for (const secret of [undefined, "", malformed, "short"])
    assert.deepEqual(await run(secret), {
      credential: null,
      directoryScope: false,
      expiresIn: null,
    });
  assert.equal(calls, 0);
  assert.deepEqual(
    warnings.map((line) => JSON.parse(line)),
    [
      {
        event: "pages.authsu.directory_credential",
        state: "disabled",
        reason: "client_secret_unusable",
      },
      {
        event: "pages.authsu.directory_credential",
        state: "disabled",
        reason: "client_secret_unusable",
      },
    ],
  );
  assert.ok(warnings.every((line) => !line.includes(SECRET)));
});
