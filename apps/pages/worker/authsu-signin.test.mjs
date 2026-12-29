import assert from "node:assert/strict";
import { CookieJar } from "jsdom";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openServerSecret, readServerAppSession, SERVER_SESSION_COOKIE } from "@nteract/session";
import { world } from "./projects-fixture.mjs";
import { nodeAddresses } from "../model/addresses.ts";
import { newCommentsDoc } from "../model/comments-test-support.mjs";
import worker from "./index.ts";
import { ServerSessionGrantRejected } from "@nteract/session";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { identityProvider } from "../identity-provider.ts";
import {
  authsuClientDocument,
  authsuConfigFailure,
  authsuIdentity,
  authsuSignIn,
  AuthsuConfigError,
  AUTHSU_CLIENT_PATH,
} from "./authsu-config.ts";
import {
  authsuClientDocumentResponse,
  authsuSessionProvider,
  handleAuthsuSignIn,
} from "./authsu-signin.ts";
import { browserSessionProvider, handleProviderDocument } from "./custom-providers.ts";
import { handleOAuth } from "./oauth.ts";
import { authenticate } from "./auth.ts";
import { authsuProfilePictures } from "./authsu-profile-pictures.ts";
import {
  PROFILE_NAMESPACE,
  profileSubjectKey,
  readProfiles,
  upsertProfile,
} from "./profiles-store.ts";
import { AUTHSU_ORGANIZATION_NAME, authsuDirectory } from "./authsu-directory.ts";
import {
  organizationDirectory,
  organizationLeases,
  organizationProof,
  resetMembershipCache,
} from "./organization-memberships.ts";
import { issueAuthorizationCode, exchangeAuthorizationCode } from "./oauth-store.ts";
import { secretHash } from "@nteract/session";

const LEGACY_BINDING = "__Host-pages_authsu_login";
const person = {
  id: "0190a0b0-c0d0-7e0f-8a0b-0c0d0e0f1011",
  name: "Ada",
  email: "ada@example.test",
};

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

/** Pages' own client document, served from its own address as the gateway
 * serves it, so the fake authsu fetches what authsu would. */
async function startPagesDocument(getEnv) {
  const server = createServer((req, res) => {
    const env = getEnv();
    const config = authsuSignIn(env, new Request(`http://127.0.0.1:${server.address().port}/`));
    if (req.url === AUTHSU_CLIENT_PATH)
      return res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(authsuClientDocument(config)));
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function fixture(t, extra = {}, issuerOptions) {
  const authsu = await startLocalAuthsu(issuerOptions);
  authsu.signIn(person);
  let env;
  const pages = await startPagesDocument(() => env);
  const origin = `http://127.0.0.1:${pages.address().port}`;
  const db = new SqliteD1();
  env = {
    DB: db,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-session-fixture-secret-".repeat(3),
    PAGES_AUTHSU_URL: authsu.origin,
    ...extra,
  };
  const lines = [];
  const restore = t.mock.method(console, "info", (line) => lines.push(String(line)));
  t.after(async () => {
    restore.mock.restore();
    await authsu.close();
    await new Promise((resolve) => pages.close(resolve));
    db.sqlite.close();
  });
  const request = (path, { method = "GET", cookie } = {}) =>
    new Request(new URL(path, origin), { method, headers: cookie ? { cookie } : {} });
  return { env, authsu, lines, origin, request };
}

const setCookie = (response, name) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";", 1)[0];
const reasons = (lines) =>
  lines.map((line) => JSON.parse(line)).filter((event) => event.action === "sign_in.failed");
const rows = (env) => env.DB.sqlite.prepare("SELECT * FROM authsu_login_transactions").all();

test("a cold login holds both schema attempts on the gateway request, a warm login holds neither", async (t) => {
  const f = await fixture(t);
  const holds = [];
  const ctx = { waitUntil: (work) => holds.push(work) };
  const login = () => worker.fetch(f.request("/api/auth/login"), f.env, ctx);
  assert.equal((await login()).status, 302);
  assert.equal(holds.length, 2);
  await Promise.all(holds);
  holds.length = 0;
  assert.equal((await login()).status, 302);
  assert.equal(holds.length, 0);
});

async function begin(f, { returnTo = "/pages", cookie } = {}) {
  const response = await handleAuthsuSignIn(
    f.request(`/api/auth/login?return_to=${encodeURIComponent(returnTo)}`, { cookie }),
    f.env,
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return {
    cookie: response.headers.getSetCookie()[0].split(";", 1)[0],
    authorize: response.headers.get("location"),
    response,
  };
}
/** What authsu does for a browser it has a session for: the callback address. */
async function throughAuthsu(authorize) {
  const response = await fetch(authorize, { redirect: "manual" });
  assert.equal(response.status, 302, await response.clone().text());
  return response.headers.get("location");
}
const callback = (f, address, cookie) => handleAuthsuSignIn(f.request(address, { cookie }), f.env);
async function sessionOf(f, response) {
  const cookie = setCookie(response, SERVER_SESSION_COOKIE);
  if (!cookie) return null;
  return readServerAppSession(f.env, f.request("/", { cookie }), Math.floor(Date.now() / 1000));
}

test("the authorize request asks for what authsu's contract takes", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const url = new URL(started.authorize);
  assert.equal(url.origin + url.pathname, `${f.authsu.origin}/oauth/authorize`);
  const p = url.searchParams;
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("client_id"), `${f.origin}${AUTHSU_CLIENT_PATH}`);
  assert.equal(p.get("redirect_uri"), `${f.origin}/oidc`);
  assert.equal(p.get("scope"), "openid email profile offline_access");
  assert.equal(p.get("resource"), f.origin);
  assert.equal(p.getAll("resource").length, 1);
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.match(p.get("state"), /^[A-Za-z0-9_-]{43}$/);
  assert.match(p.get("nonce"), /^[A-Za-z0-9_-]{43}$/);
  assert.match(started.cookie, /^__Host-pages_authsu_login_[A-Za-z0-9_-]{43}=[A-Za-z0-9_-]{43}$/);
});

test("a sign-in that starts and ends in one browser makes a session for the person", async (t) => {
  const f = await fixture(t);
  const started = await begin(f, { returnTo: "/p/abc?view=1#top" });
  const address = await throughAuthsu(started.authorize);
  const response = await callback(f, address, started.cookie);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/p/abc?view=1#top");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const session = await sessionOf(f, response);
  assert.equal(session.principal, `user:authsu:${encodeURIComponent(person.id)}`);
  assert.equal(session.displayName, "Ada");
  assert.deepEqual(rows(f.env), []);
  assert.equal(
    setCookie(response, started.cookie.split("=")[0]),
    started.cookie.split("=")[0] + "=",
  );
  // Pages stored no access token and no address in the clear.
  const stored = JSON.stringify(
    f.env.DB.sqlite.prepare("SELECT * FROM oidc_server_sessions").all(),
  );
  assert.equal(stored.includes(person.email), false);
  assert.equal(stored.includes("susu_at_"), false);
  assert.equal(stored.includes("susu_rt_"), false);
});

test("an address authsu reports is never treated as verified", async (t) => {
  const f = await fixture(t);
  f.authsu.claims((claims) => ({ ...claims, email_verified: true }));
  const started = await begin(f);
  const response = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const session = await sessionOf(f, response);
  assert.equal(session.emailProof, undefined);
  assert.equal(
    authsuIdentity(authsuSignIn(f.env, f.request("/")), {
      sub: "u",
      email: "a@b.test",
      email_verified: true,
    }).metadata.emailVerified,
    false,
    "the issuer accepts unverified addresses",
  );
  const identity = authsuIdentity(authsuSignIn(f.env, f.request("/")), {
    sub: "u",
    email: "a@b.test",
    email_verified: false,
  });
  assert.equal(identity.metadata.emailVerified, false);
  assert.equal(identityProvider(f.env).verifiedEmail, false);
});

test("a callback that reaches another browser signs nobody in and ends that sign-in", async (t) => {
  const f = await fixture(t);
  const other = await begin(f);
  for (const cookie of [undefined, other.cookie, `${other.cookie}; ${other.cookie}`]) {
    f.lines.length = 0;
    const started = await begin(f);
    const address = await throughAuthsu(started.authorize);
    const refused = await callback(f, address, cookie);
    assert.equal(refused.status, 400);
    assert.equal(reasons(f.lines)[0].reason, "binding_mismatch");
    assert.equal(setCookie(refused, SERVER_SESSION_COOKIE), undefined);
    assert.equal(refused.headers.get("referrer-policy"), "no-referrer");
    // The address that browser was left holding is no use to the one that
    // started the sign-in.
    const carriedBack = await callback(f, address, started.cookie);
    assert.equal(carriedBack.status, 400);
    assert.equal(setCookie(carriedBack, SERVER_SESSION_COOKIE), undefined);
  }
  assert.equal(f.authsu.exchanges().length, 0);
});

test("a callback is taken once, by one of two requests that carry it", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const address = await throughAuthsu(started.authorize);
  const answers = await Promise.all([
    callback(f, address, started.cookie),
    callback(f, address, started.cookie),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [303, 400]);
  assert.equal(f.authsu.exchanges().length, 1);
  const done = answers.find((answer) => answer.status === 303);
  const again = await callback(
    f,
    address,
    `${started.cookie}; ${setCookie(done, SERVER_SESSION_COOKIE)}`,
  );
  assert.equal(again.status, 303);
  assert.equal(again.headers.get("location"), "/");
  assert.equal(f.authsu.exchanges().length, 1);
});

test("three overlapping first and subsequent visits each keep their own login cookie", async (t) => {
  const f = await fixture(t);
  const [first, second] = await Promise.all([
    begin(f, { returnTo: "/p/first" }),
    begin(f, { returnTo: "/p/second" }),
  ]);

  // The third tab starts after the first reply, but before the second arrives.
  const jar = new CookieJar();
  const site = f.origin.replace("http:", "https:");
  const storeCookies = (response) => {
    for (const value of response.headers.getSetCookie()) jar.setCookieSync(value, site);
  };
  storeCookies(first.response);
  const third = await begin(f, { returnTo: "/p/third", cookie: jar.getCookieStringSync(site) });
  storeCookies(third.response);
  storeCookies(second.response);
  const before = jar.getCookiesSync(site);
  assert.equal(before.length, 3);
  for (const cookie of before) {
    assert.ok(cookie.key.startsWith("__Host-"));
    assert.ok(cookie.secure && cookie.httpOnly && cookie.hostOnly);
    assert.equal(cookie.path, "/");
    assert.equal(cookie.sameSite, "lax");
    assert.equal(cookie.maxAge, 600);
  }
  for (const [started, landing] of [
    [third, "/p/third"],
    [second, "/p/second"],
    [first, "/p/first"],
  ]) {
    const result = await callback(
      f,
      await throughAuthsu(started.authorize),
      jar.getCookieStringSync(site),
    );
    assert.equal(result.status, 303);
    assert.equal(result.headers.get("location"), landing);
    assert.ok(await sessionOf(f, result));
    storeCookies(result);
  }
  assert.deepEqual(rows(f.env), []);
  assert.equal(f.authsu.exchanges().length, 3);
  assert.deepEqual(
    jar.getCookiesSync(site).map((cookie) => cookie.key),
    [SERVER_SESSION_COOKIE],
  );
});

test("a superseded authsu callback leaves the newer browser session untouched", async (t) => {
  const f = await fixture(t);
  const older = await begin(f, { returnTo: "/p/older" });
  const olderCallback = await throughAuthsu(older.authorize);
  const newer = await begin(f, { returnTo: "/p/newer", cookie: older.cookie });
  const newerCallback = await throughAuthsu(newer.authorize);

  // Consent was older first; the newer tab exchanges its code first.
  const done = await callback(f, newerCallback, `${older.cookie}; ${newer.cookie}`);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get("location"), "/p/newer");
  const sessionCookie = setCookie(done, SERVER_SESSION_COOKIE);
  const sessionRequest = f.request("/", { cookie: sessionCookie });
  const now = Math.floor(Date.now() / 1000);
  const session = await readServerAppSession(f.env, sessionRequest, now);
  assert.equal(session.principal, `user:authsu:${encodeURIComponent(person.id)}`);

  const stale = await callback(f, olderCallback, `${older.cookie}; ${sessionCookie}`);
  assert.equal(stale.status, 400);
  assert.equal(reasons(f.lines).at(-1).reason, "code_refused");
  assert.match(await stale.text(), /Try again/);
  assert.equal(setCookie(stale, SERVER_SESSION_COOKIE), undefined);
  const olderCookieName = older.cookie.split("=")[0];
  assert.deepEqual(stale.headers.getSetCookie(), [
    `${olderCookieName}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
  ]);
  assert.deepEqual(await readServerAppSession(f.env, sessionRequest, now), session);
  assert.deepEqual(rows(f.env), []);
});

test("shared non-scoped binding cookies and unprefixed binding hashes are refused", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const secret = started.cookie.split("=")[1];
  const legacyCookie = `${LEGACY_BINDING}=${secret}`;
  const freshCallback = await callback(f, await throughAuthsu(started.authorize), legacyCookie);
  assert.equal(freshCallback.status, 400);
  assert.equal(reasons(f.lines).at(-1).reason, "binding_mismatch");
  assert.equal(f.authsu.exchanges().length, 0);

  const old = await begin(f);
  f.env.DB.sqlite
    .prepare("UPDATE authsu_login_transactions SET binding_hash = ?")
    .run(await secretHash(secret));
  const refused = await callback(f, await throughAuthsu(old.authorize), legacyCookie);
  assert.equal(refused.status, 400);
  assert.equal(reasons(f.lines).at(-1).reason, "binding_mismatch");
  assert.equal(f.authsu.exchanges().length, 0);
});

test("a sign-in left longer than its deadline can't finish", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const address = await throughAuthsu(started.authorize);
  f.env.DB.sqlite
    .prepare("UPDATE authsu_login_transactions SET expires_at = ?")
    .run(Math.floor(Date.now() / 1000));
  const refused = await callback(f, address, started.cookie);
  assert.equal(refused.status, 400);
  assert.equal(reasons(f.lines)[0].reason, "transaction_expired");
  assert.equal(f.authsu.exchanges().length, 0);
});

test("only a path on this site is kept as the place to land", async (t) => {
  const f = await fixture(t);
  for (const [asked, landing] of [
    ["/p/abc", "/p/abc"],
    ["https://evil.example/p", "/"],
    ["//evil.example", "/"],
    ["/\t/evil.example", "/"],
    ["/a/..//evil.example", "/"],
    ["/\\evil.example", "/"],
    ["/api/auth/login", "/"],
    ["/oidc?code=x", "/"],
    ["p/abc", "/"],
  ]) {
    const started = await begin(f, { returnTo: asked });
    const response = await callback(f, await throughAuthsu(started.authorize), started.cookie);
    assert.equal(response.headers.get("location"), landing, asked);
  }
});

test("a callback that isn't one authsu sends is refused before the row is touched", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const address = new URL(await throughAuthsu(started.authorize));
  const state = address.searchParams.get("state");
  const code = address.searchParams.get("code");
  for (const [query, reason] of [
    [`?state=${state}`, "callback_malformed"],
    [`?code=${code}`, "callback_malformed"],
    [`?code=${code}&state=short`, "callback_malformed"],
    [`?code=${code}&state=${state}&state=${state}`, "callback_malformed"],
    [`?code=${code}&code=${code}&state=${state}`, "callback_malformed"],
    [`?code=${"c".repeat(2049)}&state=${state}`, "callback_malformed"],
    [`?error=server_error&state=${state}`, "provider_error"],
    [`?code=${code}&state=${state}&iss=https%3A%2F%2Fevil.example`, "issuer_mismatch"],
  ]) {
    f.lines.length = 0;
    const refused = await callback(f, `/oidc${query}`, started.cookie);
    assert.equal(refused.status, 400, query);
    assert.equal(reasons(f.lines)[0].reason, reason, query);
  }
  assert.equal(rows(f.env).length, 1);
  assert.equal(f.authsu.exchanges().length, 0);
});

test("an authsu that refuses, fails or answers badly ends the sign-in without a session", async (t) => {
  const f = await fixture(t);
  const json = (status, value) => (req, res) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const ok = { access_token: "a", token_type: "Bearer", expires_in: 900 };
  for (const [answer, status, reason] of [
    [json(500, {}), 503, "authsu_unavailable"],
    [json(429, {}), 503, "authsu_unavailable"],
    [json(400, { error: "invalid_grant" }), 400, "code_refused"],
    [json(400, { error: "invalid_client" }), 502, "authsu_protocol_error"],
    [json(200, { ...ok, token_type: "mac" }), 502, "authsu_protocol_error"],
    [json(200, { ...ok, expires_in: 0 }), 502, "authsu_protocol_error"],
    [json(200, { ...ok, refresh_token: "refresh" }), 502, "authsu_protocol_error"],
    ...[undefined, "", "  "].map((refresh_token) => [
      json(200, { ...ok, id_token: "unused", refresh_token }),
      502,
      "authsu_protocol_error",
    ]),
    [(req, res) => res.writeHead(200).end("not json"), 502, "authsu_protocol_error"],
    [
      (req, res) => res.writeHead(302, { location: "https://evil.example/" }).end(),
      502,
      "authsu_protocol_error",
    ],
  ]) {
    f.lines.length = 0;
    const started = await begin(f, { returnTo: "/p/abc" });
    const address = await throughAuthsu(started.authorize);
    f.authsu.respond(answer);
    const failed = await callback(f, address, started.cookie);
    assert.equal(failed.status, status, reason);
    assert.equal(setCookie(failed, SERVER_SESSION_COOKIE), undefined);
    assert.equal(reasons(f.lines)[0].reason, reason);
    assert.match(await failed.text(), /href="\/api\/auth\/login\?return_to=%2Fp%2Fabc"/);
    assert.deepEqual(rows(f.env), []);
  }
});

function refreshBundle(f) {
  const { clientId, resource, namespace } = authsuSignIn(f.env, f.request("/"));
  return {
    kind: "authsu",
    issuer: f.authsu.origin,
    subject: person.id,
    refreshToken: "r",
    client: { clientId, resource, namespace },
  };
}

test("the issuer must return a positive integer lifetime in seconds", async (t) => {
  const f = await fixture(t);
  const provider = authsuSessionProvider(f.env, f.request("/"));
  const bundle = refreshBundle(f);
  for (const expires_in of [1, 1.5, 0, -1, "900", Number.MAX_SAFE_INTEGER + 1]) {
    f.authsu.respond((_request, response) =>
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          token_type: "Bearer",
          access_token: "a",
          refresh_token: "next",
          expires_in,
        }),
      ),
    );
    if (expires_in === 1)
      assert.equal((await provider.refresh(bundle)).bundle.refreshToken, "next");
    else await assert.rejects(provider.refresh(bundle), { name: "AuthsuProtocolError" });
  }
});

test("an ID token that fails any check signs nobody in", async (t) => {
  const f = await fixture(t);
  const clientId = `${f.origin}${AUTHSU_CLIENT_PATH}`;
  for (const [name, rewrite] of [
    ["issuer", (c) => ({ ...c, iss: "https://evil.example" })],
    ["audience", (c) => ({ ...c, aud: "https://other.example/client.json" })],
    ["nonce", (c) => ({ ...c, nonce: "x".repeat(43) })],
    ["expiry", (c) => ({ ...c, exp: c.iat - 3600, iat: c.iat - 7200 })],
    ["subject", (c) => ({ ...c, sub: "" })],
  ]) {
    f.lines.length = 0;
    const started = await begin(f);
    const address = await throughAuthsu(started.authorize);
    f.authsu.claims(rewrite);
    const failed = await callback(f, address, started.cookie);
    assert.equal(failed.status, 403, name);
    assert.equal(setCookie(failed, SERVER_SESSION_COOKIE), undefined, name);
    assert.equal(reasons(f.lines)[0].reason, "id_token_invalid", name);
  }
  // A token signed by another key is refused too.
  const started = await begin(f);
  const address = await throughAuthsu(started.authorize);
  f.authsu.respond((req, res) => {
    const forged = `${f.authsu.sign({ iss: f.authsu.origin, sub: "x", aud: clientId, iat: 1, exp: 2 }).split(".").slice(0, 2).join(".")}.AAAA`;
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        access_token: "a",
        token_type: "Bearer",
        expires_in: 900,
        refresh_token: "refresh",
        id_token: forged,
      }),
    );
  });
  assert.equal((await callback(f, address, started.cookie)).status, 403);
});

test("the session renews with the refresh token, which rotates once only", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  // Make the proof due, then check the session as the gateway does.
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?")
    .run(Math.floor(Date.now() / 1000) + 5);
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  assert.equal(status.status, 200);
  const body = await status.json();
  assert.ok(body.identity);
  const refreshes = f.authsu.exchanges().filter((e) => e.grant_type === "refresh_token");
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0].client_id, `${f.origin}${AUTHSU_CLIENT_PATH}`);
  // The spent token is gone from the row: its replacement is sealed in.
  const after = f.env.DB.sqlite.prepare("SELECT access_expires_at FROM oidc_server_sessions").get();
  assert.ok(after.access_expires_at > Math.floor(Date.now() / 1000) + 600);
});

test("each renewal spends the token the last one returned", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  const due = () =>
    f.env.DB.sqlite
      .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?, retry_after = 0")
      .run(Math.floor(Date.now() / 1000) + 5);
  const renew = async () => {
    due();
    const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
    return (await status.json()).identity;
  };
  assert.ok(await renew());
  assert.ok(await renew(), "the second renewal presents the token the first one returned");
  assert.ok(await renew());
  const spent = f.authsu.exchanges().filter((e) => e.grant_type === "refresh_token");
  assert.equal(spent.length, 3);
  assert.equal(new Set(spent.map((e) => e.refresh_token)).size, 3, "no token is presented twice");
});

test("a session ends at its next renewal once authsu ends the grant", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  f.authsu.revoke(person.id);
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?")
    .run(Math.floor(Date.now() / 1000) + 5);
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  assert.equal((await status.json()).identity, null);
  assert.equal(f.env.DB.sqlite.prepare("SELECT * FROM oidc_server_sessions").all().length, 0);
});

test("a session the provider didn't issue is not renewed", async (t) => {
  const f = await fixture(t);
  const provider = authsuSessionProvider(f.env, f.request("/"));
  for (const bundle of [
    {},
    { kind: "kilo-handoff" },
    { kind: "authsu", issuer: "https://other.example", subject: "s", refreshToken: "r" },
    { kind: "authsu", issuer: f.authsu.origin, subject: "s" },
    { kind: "authsu", issuer: f.authsu.origin, refreshToken: "r" },
  ])
    await assert.rejects(provider.refresh(bundle), { name: "Error" });
  assert.equal(f.authsu.exchanges().length, 0);
});

test("a stored session from before client binding requires a fresh sign-in", async (t) => {
  const f = await fixture(t);
  const { client: _client, ...oldBundle } = refreshBundle(f);
  const provider = authsuSessionProvider(f.env, f.request("/"));
  await assert.rejects(provider.refresh(oldBundle), ServerSessionGrantRejected);
  assert.equal(f.authsu.exchanges().length, 0);
});

test("a renewal keeps the name and profile picture authsu gave at sign-in", async (t) => {
  const f = await fixture(t);
  const links = [
    { label: "Account", href: "https://example.org/account" },
    { label: "Profile and keys", href: "https://example.org/profile" },
  ];
  f.env.PAGES_ACCOUNT_LINKS = JSON.stringify(links);
  const picture = `${f.authsu.origin}/api/pictures/one`;
  f.authsu.claims((claims) => ({ ...claims, picture }));
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const principal = principalFor(person);
  assert.equal((await authsuProfilePictures(f.env, [principal])).get(principal), picture);
  const profileKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, principal);
  let storedProfile = (
    await readProfiles(f.env.DB, [{ namespace: PROFILE_NAMESPACE.USER, subjectId: principal }])
  ).get(profileKey);
  assert.equal(storedProfile?.displayName, "Ada");
  assert.equal(storedProfile?.version, 1);
  // Seed a public HTTPS avatar to verify that an authsu sign-in without a picture clears it.
  await upsertProfile(
    f.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: principal,
      imageUrl: "https://avatars.example/ada.png",
    },
    Date.now(),
  );
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?, retry_after = 0")
    .run(Math.floor(Date.now() / 1000) + 5);
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  const body = await status.json();
  assert.equal(body.identity.displayName, "Ada");
  assert.equal(body.accountMenu.picture, picture);
  assert.deepEqual(body.accountMenu.links, links);
  assert.equal(body.identity.picture, undefined);
  assert.equal((await authsuProfilePictures(f.env, [principal])).get(principal), picture);
  assert.equal(f.authsu.exchanges().filter((e) => e.grant_type === "refresh_token").length, 1);
  // The renewed session still names the person, not their principal.
  const renewed = await sessionOf(f, {
    headers: { getSetCookie: () => status.headers.getSetCookie() },
  });
  assert.equal(renewed.displayName, "Ada");
  f.authsu.claims((claims) => claims);
  const nextLogin = await begin(f);
  const nextDone = await callback(f, await throughAuthsu(nextLogin.authorize), nextLogin.cookie);
  assert.equal(nextDone.status, 303);
  assert.equal((await authsuProfilePictures(f.env, [principal])).has(principal), false);
  storedProfile = (
    await readProfiles(f.env.DB, [{ namespace: PROFILE_NAMESPACE.USER, subjectId: principal }])
  ).get(profileKey);
  assert.equal(storedProfile?.displayName, "Ada");
  assert.equal(storedProfile?.imageUrl, null);
  assert.equal(storedProfile?.version, 3);
});

test("a renewal whose ID token names another person ends the session", async (t) => {
  const f = await fixture(t);
  const provider = authsuSessionProvider(f.env, f.request("/"));
  const clientId = `${f.origin}${AUTHSU_CLIENT_PATH}`;
  const token = (claims) =>
    f.authsu.sign({
      iss: f.authsu.origin,
      aud: clientId,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
      ...claims,
    });
  const answer = (id_token) => (req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        access_token: "a",
        token_type: "Bearer",
        expires_in: 900,
        refresh_token: "susu_rt_next",
        id_token,
      }),
    );
  const bundle = refreshBundle(f);
  // The same person: the grant carries the rotated token.
  const picture = f.authsu.origin + "/api/pictures/renewed";
  f.authsu.respond(answer(token({ sub: person.id, name: "Ada", picture })));
  const grant = await provider.refresh(bundle);
  assert.equal(grant.bundle.refreshToken, "susu_rt_next");
  assert.equal(grant.identity.principal, `user:authsu:${encodeURIComponent(person.id)}`);
  assert.equal(
    (await authsuProfilePictures(f.env, [grant.identity.principal])).get(grant.identity.principal),
    picture,
  );
  // A refresh may repeat the stored nonce or omit it. A nonce without a match is refused.
  const nonce = "n".repeat(43);
  for (const [held, returned, accepts] of [
    [nonce, nonce, true],
    [nonce, undefined, true],
    [nonce, "other", false],
    [undefined, nonce, false],
  ]) {
    f.authsu.respond(answer(token({ sub: person.id, nonce: returned })));
    const result = provider.refresh({ ...bundle, nonce: held });
    if (accepts) assert.equal((await result).bundle.nonce, held);
    else await assert.rejects(result, ServerSessionGrantRejected);
  }
  // Another person's token is refused as an identity, not retried as an outage.
  f.authsu.respond(answer(token({ sub: "someone-else" })));
  await assert.rejects(provider.refresh(bundle), ServerSessionGrantRejected);
  // A refresh with no ID token names the person the session already holds.
  f.authsu.respond(answer(undefined));
  assert.equal(
    (await provider.refresh({ ...bundle, profile: { picture } })).identity.principal,
    grant.identity.principal,
  );
  assert.equal(
    (await authsuProfilePictures(f.env, [grant.identity.principal])).has(grant.identity.principal),
    false,
  );
});

test("authsu sign-in is off unless the deployment names authsu", async (t) => {
  const f = await fixture(t, { PAGES_AUTHSU_URL: undefined });
  assert.equal(await handleAuthsuSignIn(f.request("/api/auth/login"), f.env), null);
  assert.equal(authsuSessionProvider(f.env, f.request("/")), undefined);
  assert.equal(identityProvider(f.env).id, "anaconda");
});

test("a deployment's authsu address must be a bare https origin", async (t) => {
  const f = await fixture(t);
  for (const bad of [
    "not a url",
    "http://auth.example",
    "https://auth.example/path",
    "https://user:pw@auth.example",
    "ftp://auth.example",
  ])
    assert.throws(
      () => authsuSignIn({ ...f.env, PAGES_AUTHSU_URL: bad }, f.request("/")),
      AuthsuConfigError,
      bad,
    );
  // Plain http is for the loopback test issuer only.
  assert.throws(
    () =>
      authsuSignIn(
        {
          ...f.env,
          NOTEBOOK_CLOUD_LOCAL_OIDC: undefined,
          PAGES_AUTHSU_URL: "http://localhost:8787",
        },
        f.request("/"),
      ),
    AuthsuConfigError,
  );
  assert.equal(
    authsuSignIn(
      {
        ...f.env,
        PAGES_AUTHSU_URL: "https://auth.example.test",
        NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example.test",
      },
      f.request("/"),
    ).clientId,
    "https://pages.example.test/oauth/client.json",
  );
});

test("an unusable authsu setting fails every request with a log naming the setting", async (t) => {
  const f = await fixture(t);
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args));
  const pages = { ...f.env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example.test" };
  const elsewhere = { PAGES_AUTHSU_RESOURCE: "https://elsewhere.example" };
  for (const fine of [
    pages,
    { ...pages, PAGES_AUTHSU_RESOURCE: "https://pages.example.test" },
    { PAGES_AUTHSU_URL: undefined, ...elsewhere },
    // Without a configured origin there is nothing to compare at the entry.
    { ...f.env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: undefined, ...elsewhere },
    // Errors that are not an authsu setting are left to the request.
    { ...pages, PAGES_KILO_APP_URL: "https://kilo.example" },
    { ...pages, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "not a url", ...elsewhere },
  ])
    assert.equal(authsuConfigFailure(fine), null);
  assert.equal(logged.length, 0);
  for (const [env, setting] of [
    [{ ...pages, ...elsewhere }, "PAGES_AUTHSU_RESOURCE"],
    [{ ...pages, PAGES_AUTHSU_URL: "https://auth.example/path" }, "PAGES_AUTHSU_URL"],
  ]) {
    const response = authsuConfigFailure(env);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: "Pages is misconfigured",
      code: "server_misconfigured",
    });
    const [, line] = logged.at(-1);
    assert.equal(line.event, "config.authsu_invalid");
    assert.match(line.reason, new RegExp(setting));
    assert.ok(!line.reason.includes("elsewhere.example") && !line.reason.includes("/path"));
  }
  assert.equal(logged.length, 2);
});

test("an authsu deployment uses one provider for browser sign-in and account capabilities", () => {
  for (const other of [
    { PAGES_KILO_APP_URL: "https://kilo.example" },
    { PAGES_TAILSCALE_LOGINS: "member@example.test" },
  ]) {
    const env = { PAGES_AUTHSU_URL: "https://auth.example.test", ...other };
    assert.throws(() => identityProvider(env), /Choose one Pages sign-in provider/);
    assert.throws(
      () => browserSessionProvider(env, new Request("https://pages.example.test")),
      /Choose one Pages sign-in provider/,
    );
    assert.throws(() => organizationDirectory(env), /Choose one Pages sign-in provider/);
  }
});

test("the callback spends its verifier only for the issuer and client that started sign-in", async (t) => {
  for (const change of [
    { PAGES_AUTHSU_URL: "https://other.example.test" },
    { PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:different" },
  ]) {
    const f = await fixture(t);
    const started = await begin(f);
    const address = new URL(await throughAuthsu(started.authorize));
    address.searchParams.delete("iss");
    Object.assign(f.env, change);
    assert.equal((await callback(f, address.href, started.cookie)).status, 400);
    assert.equal(f.authsu.exchanges().length, 0);
  }
});

test("a sealed authsu refresh bundle belongs to its client, resource and namespace", async (t) => {
  const f = await fixture(t, { PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:custom" });
  const config = authsuSignIn(f.env, f.request("/"));
  const provider = authsuSessionProvider(f.env, f.request("/"));
  const client = {
    clientId: config.clientId,
    resource: config.resource,
    namespace: config.namespace,
  };
  for (const changed of [
    { clientId: "https://other.example/client.json" },
    { resource: "https://other.example" },
    { namespace: "user:other" },
  ]) {
    await assert.rejects(
      provider.refresh({
        kind: "authsu",
        issuer: config.issuer,
        subject: person.id,
        refreshToken: "r",
        client: { ...client, ...changed },
      }),
      ServerSessionGrantRejected,
    );
  }
  assert.equal(f.authsu.exchanges().length, 0);
  const started = await begin(f);
  const completed = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  assert.equal((await sessionOf(f, completed)).principal, "user:custom:" + person.id);
});

test("the client document names one public client and the one callback", async (t) => {
  const f = await fixture(t);
  const document = authsuClientDocument(authsuSignIn(f.env, f.request("/")));
  assert.deepEqual(document, {
    client_id: `${f.origin}/oauth/client.json`,
    client_name: "Pages",
    redirect_uris: [`${f.origin}/oidc`],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
});

test("an authsu whose endpoints leave its own origin is refused", async (t) => {
  const f = await fixture(t);
  f.authsu.respond((req, res) => res.writeHead(500).end());
  const response = await handleAuthsuSignIn(f.request("/api/auth/login"), {
    ...f.env,
    PAGES_AUTHSU_URL: "http://127.0.0.1:9",
  });
  assert.equal(response.status, 503);
  assert.equal(reasons(f.lines)[0].reason, "discovery_failed");
});

test("only GET reaches the sign-in routes", async (t) => {
  const f = await fixture(t);
  for (const path of ["/api/auth/login", "/oidc"]) {
    const refused = await handleAuthsuSignIn(f.request(path, { method: "POST" }), f.env);
    assert.equal(refused.status, 405);
  }
  assert.equal(await handleAuthsuSignIn(f.request("/api/auth/session"), f.env), null);
});

test("the Pages provider description for authsu holds what the guide and connect page read", () => {
  const provider = identityProvider({ PAGES_AUTHSU_URL: "https://auth.example.test" });
  assert.equal(provider.id, "authsu");
  assert.equal(provider.label, "authsu");
  assert.equal(provider.apiKey, null);
  assert.deepEqual(provider.companyDomains, []);
  assert.equal(provider.organizations, true);
  assert.equal(provider.verifiedEmail, false);
});

test("the OAuth authorize route is disabled under authsu while session status renews through authsu", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?, retry_after = 0")
    .run(Math.floor(Date.now() / 1000) + 5);
  const oauthResponse = await handleOAuth(
    f.request(
      "/oauth/authorize?" +
        new URLSearchParams({
          response_type: "code",
          client_id: "pages-kilo",
          redirect_uri: "http://127.0.0.1:19876/mcp/oauth/callback",
          resource: `${f.origin}/mcp`,
          code_challenge: "a".repeat(43),
          code_challenge_method: "S256",
          state: "s",
        }),
      { cookie },
    ),
    f.env,
    { waitUntil() {} },
    () => browserSessionProvider(f.env, f.request("/")),
  );
  assert.equal(oauthResponse.status, 404);
  const sessionResponse = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  assert.equal(sessionResponse.status, 200);
  assert.equal(f.authsu.exchanges().filter((e) => e.grant_type === "refresh_token").length, 1);
});

test("an unavailable token endpoint during a renewal doesn't end the session", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?, retry_after = 0")
    .run(Math.floor(Date.now() / 1000) - 1);
  f.authsu.respond((_req, res) => res.writeHead(503).end());
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  assert.equal(status.status, 503);
  assert.equal(
    f.env.DB.sqlite.prepare("SELECT count(*) AS n FROM oidc_server_sessions").get().n,
    1,
  );
});

test("the client document hook answers only GET on its path, and only for authsu", async (t) => {
  const f = await fixture(t);
  const ok = handleProviderDocument(f.request(AUTHSU_CLIENT_PATH), f.env);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).client_id, `${f.origin}${AUTHSU_CLIENT_PATH}`);
  assert.equal(
    handleProviderDocument(f.request(AUTHSU_CLIENT_PATH, { method: "POST" }), f.env),
    null,
  );
  assert.equal(handleProviderDocument(f.request("/oauth/other.json"), f.env), null);
  assert.equal(
    authsuClientDocumentResponse(f.request(AUTHSU_CLIENT_PATH), {
      ...f.env,
      PAGES_AUTHSU_URL: undefined,
    }),
    null,
  );
});

// --- organization (the `oid` claim) -----------------------------------------

const orgId = "0190a0b0-0000-7000-8000-00000000a0a0";
const withOrg = { ...person, orgId };
const principalFor = (account) => `user:authsu:${encodeURIComponent(account.id)}`;
const leaseNames = (identity) =>
  (identity.organizations ?? []).map(({ id, name }) => ({ id, name }));

async function signInWithOrg(f, account = withOrg) {
  f.authsu.signIn(account);
  resetMembershipCache();
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  assert.equal(done.status, 303);
  return setCookie(done, SERVER_SESSION_COOKIE);
}
const dueForRenewal = (f) =>
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?, retry_after = 0")
    .run(Math.floor(Date.now() / 1000) + 5);
async function renew(f, cookie) {
  dueForRenewal(f);
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  return status.json();
}

test("sign-in never asks for an authsu scope, whatever the issuer advertises", async (t) => {
  const f = await fixture(t, {}, { directoryMembers: [{ id: "m", name: "Dana Cruz", orgId }] });
  // Discovery offers directory:read, as an issuer that serves the directory does.
  const discovery = await (
    await fetch(`${f.authsu.origin}/.well-known/openid-configuration`)
  ).json();
  assert.ok(discovery.scopes_supported.includes("directory:read"));
  const started = await begin(f);
  const scope = new URL(started.authorize).searchParams.get("scope").split(" ");
  assert.deepEqual(scope.toSorted(), ["email", "offline_access", "openid", "profile"]);
  assert.ok(!scope.includes("directory:read"));
  // The app's own scopes are not requested either: authsu's per-resource
  // defaults cover what Pages holds, and the session is Pages' authorization.
  assert.ok(!scope.some((name) => /^(pages|mcp|org|directory):/.test(name)));
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  assert.equal(done.status, 303);
  assert.equal(f.authsu.authorizations().at(-1).scope, "openid email profile offline_access");
});

test("the code and refresh exchanges name the same resource as the authorize request", async (t) => {
  const f = await fixture(t);
  const cookie = await signInWithOrg(f);
  const authorized = f.authsu.authorizations().at(-1);
  assert.equal(authorized.resource, f.origin);
  const [code] = f.authsu.exchanges();
  assert.equal(code.grant_type, "authorization_code");
  assert.equal(code.resource, f.origin);
  assert.ok((await renew(f, cookie)).identity);
  const refresh = f.authsu.exchanges().at(-1);
  assert.equal(refresh.grant_type, "refresh_token");
  assert.equal(refresh.resource, f.origin);
});

test("a sign-in for another audience is refused by authsu and starts no session", async (t) => {
  // A deployment whose Pages origin authsu doesn't know as the app resource
  // gets `invalid_target`. The fake knows the app by the client id's origin, so
  // authorize it with a resource that isn't that origin.
  const f = await fixture(t);
  const started = await begin(f);
  const url = new URL(started.authorize);
  for (const resource of [
    null,
    "https://other.example",
    `${f.origin}/`,
    `${f.origin}/mcp/`,
    `${f.origin}/api`,
    f.origin.replace("127.0.0.1", "localhost"),
  ]) {
    if (resource === null) url.searchParams.delete("resource");
    else url.searchParams.set("resource", resource);
    const refused = await fetch(url, { redirect: "manual" });
    assert.equal(refused.status, 302);
    const back = new URL(refused.headers.get("location"));
    assert.equal(back.searchParams.get("error"), "invalid_target", String(resource));
    assert.equal(back.searchParams.has("code"), false);
    // Pages turns that callback into a failed sign-in, not a session.
    const response = await callback(f, back.href, started.cookie);
    assert.equal(response.status, 400);
    assert.equal(await sessionOf(f, response), null);
    assert.equal(reasons(f.lines).at(-1).reason, "provider_error");
    // The refusal spent the transaction, so begin another for the next case.
    Object.assign(started, await begin(f));
    url.search = new URL(started.authorize).search;
  }
  assert.equal(f.authsu.exchanges().length, 0);
});

test("authsu's own scopes are invalid at the app resource, as at the real issuer", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const url = new URL(started.authorize);
  const answer = async (scope) => {
    url.searchParams.set("scope", scope);
    const response = await fetch(url, { redirect: "manual" });
    assert.equal(response.status, 302);
    return new URL(response.headers.get("location")).searchParams;
  };
  for (const scope of [
    "openid directory:read",
    "openid email profile offline_access directory:read",
    "openid org:read",
    "openid profile openid",
    "openid  profile",
    "openid",
    "",
  ])
    assert.equal((await answer(scope)).get("error"), "invalid_scope", JSON.stringify(scope));
  // The vocabulary the app resource does define is accepted.
  assert.ok((await answer("openid profile pages:read pages:write")).get("code"));
  assert.ok((await answer("openid email profile offline_access")).get("code"));
});

test("the token endpoint refuses a resource that isn't the grant's, and spends nothing", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const address = new URL(await throughAuthsu(started.authorize));
  const verifier = (
    await openServerSecret(
      f.env,
      f.env.DB.sqlite.prepare("SELECT sealed, state_hash FROM authsu_login_transactions").get()
        .sealed,
      `authsu-login:${f.env.DB.sqlite.prepare("SELECT state_hash FROM authsu_login_transactions").get().state_hash}`,
    )
  ).verifier;
  const config = authsuSignIn(f.env, f.request("/"));
  const post = (params) =>
    fetch(`${f.authsu.origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
  const code = {
    grant_type: "authorization_code",
    client_id: config.clientId,
    code: address.searchParams.get("code"),
    redirect_uri: config.callback,
    code_verifier: verifier,
  };
  const wrong = await post({ ...code, resource: "https://other.example" });
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error, "invalid_target");
  // The resource is optional at the token endpoint, and a matching one works.
  // (The refused attempt consumed the code, as a code is single use.)
  const gone = await post({ ...code, resource: config.resource });
  assert.equal(gone.status, 400);
  assert.equal((await gone.json()).error, "invalid_grant");

  // A refresh with the wrong resource leaves the token good.
  const cookie = await signInWithOrg(f);
  const bundleRow = f.env.DB.sqlite.prepare("SELECT * FROM oidc_server_sessions").get();
  const bundle = await openServerSecret(
    f.env,
    bundleRow.sealed,
    `session:${bundleRow.id}:${bundleRow.context}`,
  );
  const refresh = {
    grant_type: "refresh_token",
    client_id: config.clientId,
    refresh_token: bundle.refreshToken,
  };
  const refused = await post({ ...refresh, resource: "https://other.example" });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error, "invalid_target");
  assert.equal((await post({ ...refresh, resource: config.resource })).status, 200);
  assert.ok(cookie);
});

test("an authsu that refuses the audience or scope fails the sign-in as a protocol error", async (t) => {
  for (const error of ["invalid_target", "invalid_scope"]) {
    const f = await fixture(t);
    const started = await begin(f);
    const address = await throughAuthsu(started.authorize);
    f.authsu.respond((_req, res) =>
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error })),
    );
    const response = await callback(f, address, started.cookie);
    assert.equal(response.status, 502, error);
    assert.equal(reasons(f.lines).at(-1).reason, "authsu_protocol_error");
    assert.equal(await sessionOf(f, response), null);
  }
});

test("authsu reports organizations, through its own directory", async (t) => {
  const f = await fixture(t);
  assert.equal(identityProvider(f.env).organizations, true);
  const directory = organizationDirectory(f.env);
  assert.equal(directory.provider, "authsu");
  assert.equal(directory.namespace, "user:authsu");
  assert.deepEqual(directory.memberships({ organizationId: orgId }), {
    organizations: [{ id: orgId, name: AUTHSU_ORGANIZATION_NAME }],
    credential: null,
    capabilities: [],
  });
  // A name is never taken from the account: evidence holds the placeholder.
  assert.equal(
    directory.memberships({ organizationId: orgId, organizationName: "Acme" }).organizations[0]
      .name,
    AUTHSU_ORGANIZATION_NAME,
  );
  // An account authsu named no usable organization for holds none.
  for (const organizationId of [undefined, "", "  ", 7, "x".repeat(200)])
    assert.deepEqual(directory.memberships({ organizationId }).organizations, []);
  // A sign-in without a directory credential offers no picker.
  assert.deepEqual(authsuDirectory(f.env).memberships({}).capabilities, []);
  await assert.rejects(directory.search({}), { name: "DirectoryUnavailable" });
  await assert.rejects(directory.resolve({}), { name: "DirectoryUnavailable" });
});

test("a sign-in turns the oid claim into one organization lease for the browser", async (t) => {
  const f = await fixture(t);
  const cookie = await signInWithOrg(f);
  const identity = await authenticate(f.request("/", { cookie }), f.env);
  assert.equal(identity.principal, principalFor(withOrg));
  assert.deepEqual(leaseNames(identity), [{ id: orgId, name: AUTHSU_ORGANIZATION_NAME }]);
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  const body = await status.json();
  assert.deepEqual(body.accountMenu.organizations, [AUTHSU_ORGANIZATION_NAME]);
  assert.equal(body.identity.organizations, undefined);
  assert.ok(!JSON.stringify(body).includes(orgId));
  const [lease] = identity.organizations;
  assert.equal(lease.namespace, "user:authsu");
  assert.ok(lease.expiresAt <= identity.expiresAt);
  assert.deepEqual(await organizationProof(f.env, identity, [orgId, "other"]), {
    [orgId]: "verified",
    other: "missing",
  });
});

test("the organization id is kept in the sealed session bundle and never in the session identity", async (t) => {
  const f = await fixture(t);
  await signInWithOrg(f);
  const row = f.env.DB.sqlite.prepare("SELECT * FROM oidc_server_sessions").get();
  assert.doesNotMatch(JSON.stringify(row.session_json), new RegExp(orgId));
  const bundle = await openServerSecret(f.env, row.sealed, `session:${row.id}:${row.context}`);
  assert.equal(bundle.profile.oid, orgId);
  assert.equal(bundle.nonce, f.authsu.authorizations()[0].nonce);
  // No name is kept either: authsu's token carries only the id.
  assert.equal("orgName" in bundle.profile, false);
  assert.equal("accessToken" in bundle, false, "the session bundle contains no access token");
  assert.doesNotMatch(
    JSON.stringify(f.env.DB.sqlite.prepare("SELECT * FROM pages_organization_memberships").all()),
    /Ada/,
  );
});

test("a renewal, which brings no ID token, keeps the organization and renews its evidence", async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const cookie = await signInWithOrg(f);
  const before = f.env.DB.sqlite
    .prepare("SELECT verified_at_ms FROM pages_organization_memberships")
    .get();
  clock += 20 * 60 * 1000;
  resetMembershipCache();
  assert.ok((await renew(f, cookie)).identity);
  const after = f.env.DB.sqlite
    .prepare("SELECT verified_at_ms FROM pages_organization_memberships")
    .get();
  assert.ok(after.verified_at_ms > before.verified_at_ms, "the renewal wrote fresh evidence");
  const identity = await authenticate(f.request("/", { cookie }), f.env);
  assert.deepEqual(leaseNames(identity), [{ id: orgId, name: AUTHSU_ORGANIZATION_NAME }]);
  assert.equal(f.authsu.exchanges().filter((e) => e.grant_type === "refresh_token").length, 1);
});

test("a membership write outage preserves the rotated grant and the previous evidence expiry", async (t) => {
  const f = await fixture(t);
  const cookie = await signInWithOrg(f);
  const sql = f.env.DB.sqlite;
  const evidence = () =>
    sql.prepare("SELECT verified_at_ms FROM pages_organization_memberships").get().verified_at_ms;
  const expired = Date.now() - (organizationDirectory(f.env).evidenceSeconds + 5) * 1000;
  sql.prepare("UPDATE pages_organization_memberships SET verified_at_ms = ?").run(expired);
  sql.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON pages_organization_memberships
    BEGIN SELECT RAISE(FAIL, 'membership write unavailable'); END`);
  assert.equal((await renew(f, cookie)).identity.principal, principalFor(person));
  assert.equal(evidence(), expired);
  assert.deepEqual(leaseNames(await authenticate(f.request("/", { cookie }), f.env)), []);

  sql.exec("DROP TRIGGER unavailable");
  assert.equal((await renew(f, cookie)).identity.principal, principalFor(person));
  assert.ok(evidence() > expired);
  assert.deepEqual(leaseNames(await authenticate(f.request("/", { cookie }), f.env)), [
    { id: orgId, name: AUTHSU_ORGANIZATION_NAME },
  ]);
  const spent = f.authsu.exchanges().filter((exchange) => exchange.grant_type === "refresh_token");
  assert.equal(spent.length, 2);
  assert.notEqual(spent[0].refresh_token, spent[1].refresh_token);
});

test("a changed or removed membership that cannot be stored ends the renewing session", async (t) => {
  const f = await fixture(t);
  for (const next of ["different", undefined]) {
    const cookie = await signInWithOrg(f);
    const now = Math.floor(Date.now() / 1000);
    f.authsu.respond((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          token_type: "Bearer",
          access_token: "a",
          refresh_token: "rotated",
          expires_in: 900,
          id_token: f.authsu.sign({
            iss: f.authsu.origin,
            aud: f.origin + AUTHSU_CLIENT_PATH,
            sub: person.id,
            iat: now,
            exp: now + 300,
            oid: next,
          }),
        }),
      ),
    );
    f.env.DB.sqlite.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON pages_organization_memberships
      BEGIN SELECT RAISE(FAIL, 'membership write unavailable'); END`);
    assert.equal((await renew(f, cookie)).identity, null);
    assert.equal(
      f.env.DB.sqlite.prepare("SELECT count(*) AS n FROM oidc_server_sessions").get().n,
      0,
    );
    f.env.DB.sqlite.exec("DROP TRIGGER unavailable");
  }
});

test("a successful rotation with no usable replacement ends the spent grant", async (t) => {
  const f = await fixture(t);
  for (const refresh_token of [undefined, "", "  "]) {
    const cookie = await signInWithOrg(f);
    f.authsu.respond((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          token_type: "Bearer",
          access_token: "a",
          expires_in: 900,
          refresh_token,
        }),
      ),
    );
    assert.equal((await renew(f, cookie)).identity, null);
    assert.equal(
      f.env.DB.sqlite.prepare("SELECT count(*) AS n FROM oidc_server_sessions").get().n,
      0,
    );
  }
});

test("a Pages OAuth agent holds its person's organization from the evidence, with no field in its grant", async (t) => {
  const f = await fixture(t);
  await signInWithOrg(f);
  const verifier = "v".repeat(43);
  const redirectUri = "https://chatgpt.com/connector_platform/oauth_redirect";
  const clientId = "https://chatgpt.com/oauth/client.json";
  const resource = `${f.origin}/mcp`;
  const { code } = await issueAuthorizationCode(f.env, {
    clientId,
    redirectUri,
    resource,
    scope: "pages:read pages:write",
    codeChallenge: await secretHash(verifier),
    // consentIdentity (oauth.mjs) names the person and nothing about an organization.
    identity: { principal: principalFor(withOrg), namespace: "user:authsu", displayName: "Ada" },
  });
  const { access_token } = await exchangeAuthorizationCode(f.env, {
    code,
    clientId,
    redirectUri,
    resource,
    codeVerifier: verifier,
  });
  const agent = await authenticate(
    new Request(`${f.origin}/mcp`, { headers: { authorization: `Bearer ${access_token}` } }),
    f.env,
  );
  assert.equal(agent.credentialKind, "oauth");
  assert.deepEqual(leaseNames(agent), [{ id: orgId, name: AUTHSU_ORGANIZATION_NAME }]);
  assert.equal(agent.organizations[0].namespace, "user:authsu");
});

test("an account whose ID token has no oid holds no organization, and still signs in", async (t) => {
  const f = await fixture(t);
  const cookie = await signInWithOrg(f, person);
  const identity = await authenticate(f.request("/", { cookie }), f.env);
  assert.equal(identity.principal, principalFor(person));
  assert.equal(identity.organizations, undefined);
});

test("a malformed oid claim is ignored, not trusted", async (t) => {
  const f = await fixture(t);
  f.authsu.signIn(withOrg);
  f.authsu.claims((claims) => ({ ...claims, oid: { id: orgId } }));
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  assert.equal(done.status, 303);
  const identity = await authenticate(
    f.request("/", { cookie: setCookie(done, SERVER_SESSION_COOKIE) }),
    f.env,
  );
  assert.equal(identity.organizations, undefined);
});

test("organization evidence that can't be stored fails the sign-in with no session", async (t) => {
  const f = await fixture(t);
  f.authsu.signIn(withOrg);
  const started = await begin(f);
  const address = await throughAuthsu(started.authorize);
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = (sql) => {
    if (/INSERT INTO pages_organization_memberships/.test(sql)) throw new Error("d1 down");
    return prepare(sql);
  };
  const done = await callback(f, address, started.cookie);
  assert.equal(done.status, 503);
  assert.equal(setCookie(done, SERVER_SESSION_COOKIE), undefined);
});

test("a person's evidence ends with the evidence window, and a lease never outlives its credential", async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const cookie = await signInWithOrg(f);
  const identity = await authenticate(f.request("/", { cookie }), f.env);
  const seconds = organizationDirectory(f.env).evidenceSeconds;
  // The session proof (15 minutes) ends long before the evidence (hours).
  assert.ok(seconds * 1000 > identity.expiresAt - clock);
  assert.equal((await organizationLeases(f.env, identity, clock))[0].expiresAt, identity.expiresAt);
  clock += seconds * 1000 + 1;
  resetMembershipCache();
  const stale = { ...identity, expiresAt: clock + 60_000 };
  assert.deepEqual(await organizationLeases(f.env, stale, clock), []);
  assert.deepEqual(await organizationProof(f.env, stale, [orgId], clock), { [orgId]: "expired" });
});

test("private home starts sign-in for guests and opens Pages for a returning session", async (t) => {
  const f = await fixture(t);
  const env = {
    ...f.env,
    PAGES_SIGNED_OUT_HOME: "sign-in",
    ASSETS: {
      fetch: () =>
        new Response("<html><head></head><body>Library shell</body></html>", {
          headers: { "content-type": "text/html" },
        }),
    },
  };
  const visit = (cookie) =>
    worker.fetch(
      new Request(f.origin + "/", {
        headers: { accept: "text/html", ...(cookie ? { cookie } : {}) },
      }),
      env,
    );
  const guest = await visit();
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.get("location"), "/api/auth/login?return_to=%2F");
  assert.match(guest.headers.get("cache-control"), /no-store/);
  const started = await begin(f, { returnTo: "/" });
  const completed = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  assert.equal(completed.headers.get("location"), "/");
  const returning = await visit(setCookie(completed, SERVER_SESSION_COOKIE));
  assert.equal(returning.status, 200);
  assert.equal(returning.headers.get("location"), null);
  assert.match(await returning.text(), /Library shell/);
  assert.equal(returning.headers.get("cache-control"), "private, no-store");
  assert.match(returning.headers.get("vary"), /Cookie/);
  assert.equal((await visit(`${SERVER_SESSION_COOKIE}=invalid`)).status, 302);
});

function browserRoutes(f, w) {
  const call = async (cookie, path, body, headers = {}) => {
    const response = await worker.fetch(
      new Request(new URL(path, f.origin), {
        method: body ? "POST" : "GET",
        headers: {
          ...(cookie && { cookie }),
          origin: f.origin,
          "content-type": "application/json",
          ...headers,
        },
        ...(body && { body: JSON.stringify(body) }),
      }),
      w.env,
    );
    return {
      status: response.status,
      data: response.status === 204 ? null : await response.json(),
    };
  };
  const tool = (cookie, operation, args, headers) =>
    call(cookie, "/api/tools", { operation, arguments: args }, headers);
  return { call, tool };
}

test("dashboard previews require the owner's browser session and hide unavailable Pages", async (t) => {
  const f = await fixture(t);
  const w = await world(t, { authsu: f.env });
  f.env.DB = w.env.DB;
  const owner = await signInWithOrg(f);
  const other = await signInWithOrg(f, { ...withOrg, id: "0190a0b0-0000-7000-8000-00000000a002" });
  const { call, tool } = browserRoutes(f, w);
  const created = await tool(owner, "create_page", {
    title: "Personal notes",
    markdown: "Private",
    nonce: w.key(),
  });
  assert.equal(created.status, 200);
  const route = (id) => `/api/pages/${id}/open-preview`;
  const path = route(created.data.page_id);
  assert.equal((await call(null, path, {})).status, 401);
  assert.equal((await call(owner, path, {}, { origin: "https://other.invalid" })).status, 403);
  const denied = await call(other, path, {});
  assert.deepEqual(denied, { status: 204, data: null });
  assert.deepEqual(await call(other, route(crypto.randomUUID()), {}), denied);
  const result = await call(owner, path, {});
  assert.equal(result.status, 200);
  assert.equal(result.data.preview.title, "Personal notes");
  assert.equal(result.data.page_id, created.data.page_id);
});

test("comment pictures are limited to readable Pages and their visible human authors", async (t) => {
  const second = { ...withOrg, id: "0190a0b0-0000-7000-8000-00000000a002" };
  const f = await fixture(t);
  const w = await world(t, { authsu: f.env });
  f.env.DB = w.env.DB;
  const picture = f.authsu.origin + "/api/pictures/owner";
  f.authsu.claims((claims) => ({ ...claims, picture }));
  const owner = await signInWithOrg(f);
  const reader = await signInWithOrg(f, second);
  const { call, tool } = browserRoutes(f, w);
  const created = await tool(owner, "create_page", {
    title: "Discussion",
    markdown: "Hello",
    nonce: w.key(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const page = created.data.page_id;
  const pictures = (cookie, principals) =>
    call(cookie, `/api/pages/${page}/comment-author-pictures`, { principals });
  const who = principalFor(person);
  const asked = [who, principalFor(second)];
  assert.equal((await pictures(null, asked)).status, 401);
  assert.equal((await pictures(reader, [])).status, 403);
  assert.equal((await pictures(owner, Array(51).fill(who))).status, 400);
  assert.deepEqual((await pictures(owner, asked)).data, { pictures: {} });
  const access = `/api/access?page=${page}`;
  const grant = await call(owner, access, {
    action: "set_role",
    principal: principalFor(second),
    role: "viewer",
    expected_revision: (await call(owner, access)).data.access.revision,
    nonce: w.key(),
  });
  assert.equal(grant.status, 200, JSON.stringify(grant.data));
  // The Project fixture stubs the transport and opens just the Page document.
  const host = w.page(page);
  host.commentsUuid = crypto.randomUUID();
  let comments = newCommentsDoc(host.commentsUuid);
  host.commentsHandle = {
    doc: () => comments,
    async update(fn) {
      comments = fn(comments);
    },
    broadcast() {},
  };
  const doc = host.handle.doc();
  const node_id = nodeAddresses(doc, Object.keys(doc.blocks)[0])[0];
  const comment = (args, headers) =>
    tool(owner, "manage_page_comment", { page_id: page, nonce: w.key(), ...args }, headers);
  const add = { action: "add", node_id, body: "Hello" };
  const agent = await comment(add, { "x-pages-driver": "Assistant" });
  assert.equal(agent.status, 200, JSON.stringify(agent.data));
  assert.deepEqual((await pictures(reader, asked)).data, { pictures: {} });
  const human = await comment(add);
  assert.equal(human.status, 200, JSON.stringify(human.data));
  assert.deepEqual((await pictures(reader, asked)).data, { pictures: { [who]: picture } });
  const { thread_id, message_id } = human.data.result;
  const deleted = await comment({ action: "delete_message", thread_id, message_id });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.deepEqual((await pictures(reader, asked)).data, { pictures: {} });
});

test("failed authsu callbacks clear their per-state login cookie once observed or consumed", async (t) => {
  const f = await fixture(t);
  const clearsCookie = (response, cookie) => {
    const name = cookie.split("=")[0];
    assert.ok(
      response.headers
        .getSetCookie()
        .some((header) => header.startsWith(`${name}=;`) && header.includes("Max-Age=0")),
      `expected ${name} to be cleared: ${JSON.stringify(response.headers.getSetCookie())}`,
    );
  };

  // Expired transaction clears the per-state cookie.
  const expired = await begin(f);
  const expiredAddress = await throughAuthsu(expired.authorize);
  f.env.DB.sqlite
    .prepare("UPDATE authsu_login_transactions SET expires_at = ?")
    .run(Math.floor(Date.now() / 1000));
  const expiredRes = await callback(f, expiredAddress, expired.cookie);
  assert.equal(expiredRes.status, 400);
  clearsCookie(expiredRes, expired.cookie);

  // Provider token failure clears the per-state cookie.
  const failedToken = await begin(f);
  const failedTokenAddress = await throughAuthsu(failedToken.authorize);
  f.authsu.respond((_req, res) => res.writeHead(500).end());
  const failedTokenRes = await callback(f, failedTokenAddress, failedToken.cookie);
  assert.equal(failedTokenRes.status, 503);
  clearsCookie(failedTokenRes, failedToken.cookie);

  // Replay of a missing transaction still clears the cookie when the browser sent it.
  const missingRes = await callback(f, failedTokenAddress, failedToken.cookie);
  assert.equal(missingRes.status, 400);
  clearsCookie(missingRes, failedToken.cookie);

  // A missing transaction without the cookie emits no Set-Cookie.
  const noCookieRes = await callback(f, failedTokenAddress, undefined);
  assert.equal(noCookieRes.status, 400);
  assert.deepEqual(noCookieRes.headers.getSetCookie(), []);

  // provider_error clears the per-state cookie when present, and emits none when absent.
  const providerErr = await begin(f);
  const providerErrState = new URL(providerErr.authorize).searchParams.get("state");
  const providerErrWithCookie = await callback(
    f,
    `/oidc?error=server_error&state=${providerErrState}`,
    providerErr.cookie,
  );
  assert.equal(providerErrWithCookie.status, 400);
  assert.equal(reasons(f.lines).at(-1).reason, "provider_error");
  clearsCookie(providerErrWithCookie, providerErr.cookie);
  const providerErrNoCookie = await callback(
    f,
    `/oidc?error=server_error&state=${providerErrState}`,
    undefined,
  );
  assert.equal(providerErrNoCookie.status, 400);
  assert.deepEqual(providerErrNoCookie.headers.getSetCookie(), []);

  // A failure thrown after lookup (e.g. session persistence error) still clears the cookie.
  const sessionFail = await begin(f);
  const sessionFailAddress = await throughAuthsu(sessionFail.authorize);
  const origPrepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = (sql) => {
    if (/INSERT INTO oidc_server_sessions/.test(sql)) throw new Error("session write failed");
    return origPrepare(sql);
  };
  const sessionFailRes = await callback(f, sessionFailAddress, sessionFail.cookie);
  f.env.DB.prepare = origPrepare;
  assert.equal(sessionFailRes.status, 503);
  assert.equal(setCookie(sessionFailRes, SERVER_SESSION_COOKIE), undefined);
  clearsCookie(sessionFailRes, sessionFail.cookie);
});

const CLIENT_SECRET = "pages-authsu-client-secret-fixture-0123456789";
const colleague = { id: "0190a0b0-0000-7000-8000-00000000a00a", name: "Dana Cruz", orgId };
const directoryFixture = (t, extra = {}, issuer = {}) =>
  fixture(
    t,
    { PAGES_AUTHSU_CLIENT_SECRET: CLIENT_SECRET, ...extra },
    { directoryMembers: [colleague], appClientSecret: CLIENT_SECRET, ...issuer },
  );
const storedMembership = (f) =>
  f.env.DB.sqlite
    .prepare(
      "SELECT organizations, directory_credential, capabilities FROM pages_organization_memberships",
    )
    .get();
async function sessionBundle(f) {
  const row = f.env.DB.sqlite.prepare("SELECT * FROM oidc_server_sessions").get();
  return openServerSecret(f.env, row.sealed, `session:${row.id}:${row.context}`);
}
const exchangesOf = (f) =>
  f.authsu
    .exchanges()
    .filter((e) => e.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange");
const searchAs = (f, cookie, query = "Dana") =>
  worker.fetch(
    new Request(new URL("/api/organization-members", f.origin), {
      method: "POST",
      headers: { cookie, origin: f.origin, "content-type": "application/json" },
      body: JSON.stringify({ organization_id: orgId, query }),
    }),
    f.env,
  );

test("sign-in trades its access token for a directory credential and member search works", async (t) => {
  const f = await directoryFixture(t);
  const cookie = await signInWithOrg(f);
  // One exchange, as the app client, for authsu's own API, from the access
  // token the code exchange just returned.
  const [asked] = exchangesOf(f);
  assert.equal(exchangesOf(f).length, 1);
  assert.equal(asked.subject_token_type, "urn:ietf:params:oauth:token-type:access_token");
  assert.equal(asked.audience, f.authsu.origin);
  assert.equal(asked.scope, "org:read directory:read");
  assert.ok(asked.subject_token.startsWith("susu_at_"));
  // HTTP Basic alone: no secret, client id or assertion in the body.
  for (const name of ["client_secret", "client_id", "client_assertion", "client_assertion_type"])
    assert.equal(name in asked, false, name);
  assert.equal(
    asked.authorization,
    `Basic ${Buffer.from(`app.susu.dev:${CLIENT_SECRET}`).toString("base64")}`,
  );
  const stored = storedMembership(f);
  assert.deepEqual(JSON.parse(stored.capabilities), ["member_search"]);
  assert.ok(stored.directory_credential);
  // Neither access token is persisted: the credential is sealed and opaque.
  assert.ok(!stored.directory_credential.includes(asked.subject_token));
  const bundle = await sessionBundle(f);
  assert.equal(bundle.directoryScope, true);
  assert.ok(!JSON.stringify(bundle).includes(asked.subject_token));
  assert.ok(!JSON.stringify(bundle).includes("access"));
  const answer = await searchAs(f, cookie);
  assert.equal(answer.status, 200);
  assert.deepEqual(
    (await answer.json()).members.map((m) => m.name),
    ["Dana Cruz"],
  );
});

test("the exchange needs the client secret: a wrong one leaves the directory off and sign-in intact", async (t) => {
  const f = await directoryFixture(t, { PAGES_AUTHSU_CLIENT_SECRET: "x".repeat(40) });
  const cookie = await signInWithOrg(f);
  assert.equal(exchangesOf(f).length, 1);
  const stored = storedMembership(f);
  // The organization is recorded; there is no credential and so no search.
  assert.deepEqual(
    JSON.parse(stored.organizations).map((o) => o.id),
    [orgId],
  );
  assert.equal(stored.directory_credential, null);
  assert.deepEqual(JSON.parse(stored.capabilities), []);
  assert.equal("directoryScope" in (await sessionBundle(f)), false);
  assert.notEqual((await searchAs(f, cookie)).status, 200);
  assert.ok((await renew(f, cookie)).identity, "the session still renews");
});

test("without PAGES_AUTHSU_CLIENT_SECRET the directory is off and nothing is exchanged", async (t) => {
  for (const secret of [
    undefined,
    "",
    "short",
    `${"a".repeat(31)}`,
    "a".repeat(257),
    `${"a".repeat(31)} `,
    `${"a".repeat(31)}\u00e9`,
  ]) {
    const f = await directoryFixture(t, { PAGES_AUTHSU_CLIENT_SECRET: secret });
    const cookie = await signInWithOrg(f);
    assert.equal(exchangesOf(f).length, 0, JSON.stringify(secret));
    const stored = storedMembership(f);
    assert.equal(stored.directory_credential, null);
    assert.deepEqual(JSON.parse(stored.capabilities), []);
    assert.equal("directoryScope" in (await sessionBundle(f)), false);
    assert.ok((await renew(f, cookie)).identity);
    assert.equal(exchangesOf(f).length, 0);
  }
});

test("a renewal exchanges the fresh access token again, and the old credential is replaced", async (t) => {
  const f = await directoryFixture(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const cookie = await signInWithOrg(f);
  const first = storedMembership(f).directory_credential;
  clock += 20 * 60 * 1000;
  resetMembershipCache();
  assert.ok((await renew(f, cookie)).identity);
  const [signIn, renewal] = exchangesOf(f);
  assert.equal(exchangesOf(f).length, 2);
  // The subject is the access token the refresh response brought.
  assert.notEqual(renewal.subject_token, signIn.subject_token);
  assert.ok(renewal.subject_token.startsWith("susu_at_"));
  const second = storedMembership(f).directory_credential;
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal((await sessionBundle(f)).directoryScope, true);
  assert.equal((await searchAs(f, cookie)).status, 200);
});

test("a renewal whose exchange fails keeps the session, renews the evidence and leaves no credential until the next", async (t) => {
  const f = await directoryFixture(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  await signInWithOrg(f);
  const evidence = () =>
    f.env.DB.sqlite.prepare("SELECT verified_at_ms FROM pages_organization_memberships").get()
      .verified_at_ms;
  const signedInAt = evidence();
  assert.ok(storedMembership(f).directory_credential);
  // authsu is briefly down for the exchange only: the refresh itself works.
  let down = true;
  const hooked = (url, init) =>
    down && String(init?.body).includes("token-exchange")
      ? Promise.resolve(new Response(null, { status: 503 }))
      : fetch(url, init);
  const provider = authsuSessionProvider(f.env, f.request("/"), hooked);
  const bundle = await sessionBundle(f);
  clock += 10 * 60 * 1000;
  const first = await provider.refresh(bundle);
  assert.ok(first.identity);
  assert.ok(evidence() > signedInAt, "the organization evidence was renewed");
  assert.equal(storedMembership(f).directory_credential, null);
  assert.deepEqual(JSON.parse(storedMembership(f).capabilities), []);
  assert.equal("directoryScope" in first.bundle, false);
  assert.ok(first.bundle.refreshToken !== bundle.refreshToken, "the rotated token is kept");
  // With no credential the proof is bounded by authsu's access token alone.
  assert.equal(first.expiresAt, Math.floor(clock / 1000) + 900);
  down = false;
  clock += 10 * 60 * 1000;
  const second = await provider.refresh(first.bundle);
  assert.equal(second.bundle.directoryScope, true);
  assert.ok(storedMembership(f).directory_credential);
});

test("a session with a directory credential is renewed before the credential ends", async (t) => {
  const f = await directoryFixture(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const cookie = await signInWithOrg(f);
  const row = () =>
    f.env.DB.sqlite.prepare("SELECT access_expires_at FROM oidc_server_sessions").get();
  // The exchanged token lives five minutes and nothing re-exchanges it between
  // renewals, so the session's proof is no longer than that. Renewal starts two
  // minutes before the proof ends, so the credential is replaced before it lapses.
  assert.equal(row().access_expires_at, Math.floor(clock / 1000) + 300);
  assert.equal((await searchAs(f, cookie)).status, 200);
  clock += 4 * 60 * 1000;
  assert.equal((await searchAs(f, cookie)).status, 200);
  // A request near the end of the proof renews it and the credential with it.
  resetMembershipCache();
  const before = storedMembership(f).directory_credential;
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  assert.ok((await status.json()).identity);
  assert.notEqual(storedMembership(f).directory_credential, before);
  assert.equal(row().access_expires_at, Math.floor(clock / 1000) + 300);
  clock += 4 * 60 * 1000;
  assert.equal((await searchAs(f, cookie)).status, 200);
});

test("an exchange the issuer refuses or answers wrongly leaves no credential", async (t) => {
  const body =
    (value, status = 200) =>
    (_req, res) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const good = {
    access_token: "susu_at_x",
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "Bearer",
    expires_in: 300,
    scope: "org:read directory:read",
  };
  const cases = {
    invalid_client: body({ error: "invalid_client" }, 401),
    invalid_target: body({ error: "invalid_target" }, 400),
    invalid_scope: body({ error: "invalid_scope" }, 400),
    invalid_grant: body({ error: "invalid_grant" }, 400),
    "a 5xx": body({}, 503),
    "no access_token": body({ ...good, access_token: undefined }),
    "an empty access_token": body({ ...good, access_token: "" }),
    "the wrong issued_token_type": body({
      ...good,
      issued_token_type: "urn:ietf:params:oauth:token-type:jwt",
    }),
    "a missing issued_token_type": body({ ...good, issued_token_type: undefined }),
    "a non-bearer token_type": body({ ...good, token_type: "mac" }),
    "a zero lifetime": body({ ...good, expires_in: 0 }),
    "a fractional lifetime": body({ ...good, expires_in: 1.5 }),
    "a string lifetime": body({ ...good, expires_in: "300" }),
    "a scope outside the allow-list": body({ ...good, scope: "org:read directory:read admin" }),
    "a scope without directory:read": body({ ...good, scope: "org:read" }),
    "a repeated scope": body({ ...good, scope: "org:read org:read" }),
    "an empty scope": body({ ...good, scope: "" }),
    "no scope": body({ ...good, scope: undefined }),
    "a refresh token": body({ ...good, refresh_token: "susu_rt_x" }),
    "an ID token": body({ ...good, id_token: "a.b.c" }),
    "not JSON": (_req, res) => res.writeHead(200).end("nope"),
  };
  for (const [name, answer] of Object.entries(cases)) {
    const f = await directoryFixture(t);
    f.authsu.signIn(withOrg);
    const started = await begin(f);
    const address = await throughAuthsu(started.authorize);
    // The code exchange reaches the fixture; the token exchange is answered as
    // the case describes, by the next token request's override.
    const fetcher = (url, init) => {
      if (String(init?.body).includes("token-exchange")) f.authsu.respond(answer);
      return fetch(url, init);
    };
    const done = await handleAuthsuSignIn(
      f.request(address, { cookie: started.cookie }),
      f.env,
      fetcher,
    );
    assert.equal(done.status, 303, name);
    const stored = storedMembership(f);
    assert.equal(stored.directory_credential, null, name);
    assert.deepEqual(JSON.parse(stored.capabilities), [], name);
    assert.equal("directoryScope" in (await sessionBundle(f)), false, name);
  }
});

test("the fixture issues exchanged tokens only to the app client, for a live app token", async (t) => {
  const f = await directoryFixture(t);
  await signInWithOrg(f);
  const subject = exchangesOf(f)[0].subject_token;
  const basic = (id, secret) =>
    `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
  const post = (params, authorization = basic("app.susu.dev", CLIENT_SECRET)) =>
    fetch(`${f.authsu.origin}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(authorization ? { authorization } : {}),
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: subject,
        subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
        audience: f.authsu.origin,
        scope: "org:read directory:read",
        ...params,
      }),
    });
  const refused = async (response, status, error) => {
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, error);
  };
  assert.equal((await post({})).status, 200);
  for (const authorization of [
    null,
    basic("app.susu.dev", "wrong".repeat(10)),
    basic("other-client", CLIENT_SECRET),
  ]) {
    const response = await post({}, authorization);
    assert.equal(response.headers.get("www-authenticate"), 'Basic realm="authsu"');
    await refused(response, 401, "invalid_client");
  }
  await refused(await post({ client_secret: CLIENT_SECRET }, null), 401, "invalid_client");
  // Basic is strict standard base64, as authsu reads it.
  const strict = Buffer.from(`app.susu.dev:${CLIENT_SECRET}`).toString("base64url");
  if (strict !== Buffer.from(`app.susu.dev:${CLIENT_SECRET}`).toString("base64"))
    await refused(await post({}, `Basic ${strict}`), 401, "invalid_client");
  await refused(
    await post({}, `Basic ${basic("app.susu.dev", CLIENT_SECRET).slice(6)}!`),
    401,
    "invalid_client",
  );
  // authsu's order: audience before scope before the subject itself.
  await refused(
    await post({ audience: "https://other.example", scope: "admin", subject_token: "susu_at_x" }),
    400,
    "invalid_target",
  );
  await refused(await post({ scope: "admin", subject_token: "susu_at_x" }), 400, "invalid_scope");
  await refused(
    await post({
      requested_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: "susu_at_x",
    }),
    400,
    "invalid_request",
  );
  await refused(await post({ client_assertion: "x" }), 400, "invalid_request");
  await refused(await post({ audience: "https://other.example" }), 400, "invalid_target");
  await refused(await post({ audience: `${f.origin}` }), 400, "invalid_target");
  for (const scope of ["admin", "org:read pages:read", "org:read org:read", ""])
    await refused(await post({ scope }), 400, "invalid_scope");
  await refused(await post({ subject_token: "susu_at_unknown" }), 400, "invalid_grant");
  await refused(await post({ subject_token: "susu_rt_not_an_access_token" }), 400, "invalid_grant");
  f.authsu.revoke(withOrg.id);
  await refused(await post({}), 400, "invalid_grant");
});

test("an issuer whose app client secret is unusable answers 503, not invalid_client", async (t) => {
  const f = await directoryFixture(t, {}, { appClientSecret: "too short" });
  await signInWithOrg(f);
  const answer = await fetch(`${f.authsu.origin}/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: exchangesOf(f)[0].authorization,
    },
    body: new URLSearchParams(exchangesOf(f)[0]),
  });
  assert.equal(answer.status, 503);
  assert.equal(storedMembership(f).directory_credential, null);
});

test("the directory route takes exchanged tokens only, never the app token", async (t) => {
  const f = await directoryFixture(t);
  await signInWithOrg(f);
  const subject = exchangesOf(f)[0].subject_token;
  const ask = (token) =>
    fetch(`${f.authsu.origin}/api/org/${orgId}/directory`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "Dana" }),
    });
  assert.equal((await ask(subject)).status, 401);
  assert.equal((await ask("susu_at_unknown")).status, 401);
});

test("PAGES_AUTHSU_SIGNING_ALGORITHMS validates eagerly and enforces algorithm policy", async (t) => {
  const f = await fixture(t);
  for (const invalid of ["", "ES384", "RS256,none", "HS256"]) {
    const env = { ...f.env, PAGES_AUTHSU_SIGNING_ALGORITHMS: invalid };
    assert.throws(() => authsuSignIn(env, f.request("/")), AuthsuConfigError, invalid);
    const failed = authsuConfigFailure(env);
    assert.equal(failed?.status, 500, invalid);
  }
  assert.equal(
    authsuConfigFailure({ ...f.env, PAGES_AUTHSU_SIGNING_ALGORITHMS: "RS256,ML-DSA-65" }),
    null,
  );
  // Requiring ML-DSA-65 fails closed with 503 on runtimes without ML-DSA-65
  // Web Crypto, or rejects the local RS256 fixture ID token during callback.
  const pqEnv = { ...f.env, PAGES_AUTHSU_SIGNING_ALGORITHMS: "ML-DSA-65" };
  const startResponse = await handleAuthsuSignIn(
    f.request("/api/auth/login?return_to=%2Fpages"),
    pqEnv,
  );
  if (startResponse.status === 503) {
    assert.equal(reasons(f.lines).at(-1)?.reason, "signing_algorithm_unavailable");
    return;
  }
  assert.equal(startResponse.status, 302);
  const done = await callback(
    { ...f, env: pqEnv },
    await throughAuthsu(startResponse.headers.get("location")),
    startResponse.headers.getSetCookie()[0].split(";", 1)[0],
  );
  assert.equal(done.status, 403);
  assert.equal(reasons(f.lines).at(-1)?.reason, "id_token_invalid");
});

function denial(started) {
  const authorize = new URL(started.authorize);
  const url = new URL(authorize.searchParams.get("redirect_uri"));
  url.searchParams.set("error", "access_denied");
  url.searchParams.set("state", authorize.searchParams.get("state"));
  url.searchParams.set("iss", authorize.origin);
  return url.href;
}

test("cancelling keeps each shared destination and consumes only its own transaction", async (t) => {
  const f = await fixture(t);
  const destinations = ["/p/first?view=compact#passage", "/p/second", "/"];
  const started = await Promise.all(destinations.map((returnTo) => begin(f, { returnTo })));
  const cookie = started.map((entry) => entry.cookie).join("; ");
  for (const [index, entry] of started.entries()) {
    const response = await callback(f, denial(entry), cookie);
    assert.equal(response.status, 303);
    assert.equal(
      response.headers.get("location"),
      destinations[index] === "/" ? "/pages" : destinations[index],
    );
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(setCookie(response, SERVER_SESSION_COOKIE), undefined);
    assert.match(response.headers.getSetCookie().join(";"), /Max-Age=0/i);
    assert.equal(rows(f.env).length, destinations.length - index - 1);
    assert.equal((await callback(f, denial(entry), cookie)).status, 400);
  }
  assert.equal(f.authsu.exchanges().length, 0);
});

test("cancellation cannot recover a destination without its browser binding", async (t) => {
  const f = await fixture(t);
  const other = await begin(f);
  for (const cookie of [undefined, other.cookie]) {
    const started = await begin(f, { returnTo: "/p/private#passage" });
    const response = await callback(f, denial(started), cookie);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
    assert.equal(reasons(f.lines).at(-1).reason, "binding_mismatch");
    assert.doesNotMatch(await response.text(), /private|passage/);
    assert.equal((await callback(f, denial(started), started.cookie)).status, 400);
  }
  assert.equal(f.authsu.exchanges().length, 0);
});

test("expired and malformed cancellations cannot redirect or exchange a code", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  for (const mutate of [
    (url) => url.searchParams.delete("state"),
    (url) => url.searchParams.append("state", url.searchParams.get("state")),
    (url) => url.searchParams.append("error", "access_denied"),
    (url) => url.searchParams.set("code", "not-a-code"),
    (url) => url.searchParams.set("iss", "https://another-issuer.example"),
    (url) => url.searchParams.append("iss", "https://another-issuer.example"),
  ]) {
    const url = new URL(denial(started));
    mutate(url);
    const response = await callback(f, url.href, started.cookie);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
    assert.equal(rows(f.env).length, 1);
  }
  f.env.DB.sqlite.exec("UPDATE authsu_login_transactions SET expires_at = 0");
  assert.equal((await callback(f, denial(started), started.cookie)).status, 400);
  assert.equal(reasons(f.lines).at(-1).reason, "transaction_expired");
  assert.equal(f.authsu.exchanges().length, 0);
});

test("cancellation refuses unreadable or changed-deployment transactions", async (t) => {
  const { sealServerSecret } = await import("@nteract/session");
  const f = await fixture(t);
  for (const field of ["sealed", "issuer", "client"]) {
    const started = await begin(f, { returnTo: "/p/private" });
    const [row] = rows(f.env);
    let sealed = "unreadable";
    if (field !== "sealed") {
      const transaction = await openServerSecret(
        f.env,
        row.sealed,
        `authsu-login:${row.state_hash}`,
      );
      if (field === "issuer") transaction.issuer = "https://another-issuer.example";
      else transaction.client.namespace = "another-deployment";
      sealed = await sealServerSecret(f.env, transaction, `authsu-login:${row.state_hash}`);
    }
    f.env.DB.sqlite
      .prepare("UPDATE authsu_login_transactions SET sealed = ? WHERE state_hash = ?")
      .run(sealed, row.state_hash);
    const response = await callback(f, denial(started), started.cookie);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
    assert.equal(
      reasons(f.lines).at(-1).reason,
      field === "sealed" ? "transaction_unreadable" : "deployment_changed",
    );
    assert.equal(rows(f.env).length, 0);
  }
  assert.equal(f.authsu.exchanges().length, 0);
});

test("authsu sign-in propagates optional pages_page_limit through sessions and renewals", async (t) => {
  const f = await fixture(t);
  f.authsu.claims((claims) => ({ ...claims, pages_page_limit: 750 }));
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  assert.equal(done.status, 303);
  const sessionCookie = setCookie(done, SERVER_SESSION_COOKIE);
  const session = await readServerAppSession(
    f.env,
    f.request("/", { cookie: sessionCookie }),
    Math.floor(Date.now() / 1000),
  );
  assert.equal(session?.entitledPageLimit, 750);
  const identity = await authenticate(f.request("/whoami", { cookie: sessionCookie }), f.env);
  assert.equal(identity.entitledPageLimit, 750);

  // Refresh without an ID token preserves the stored pages_page_limit from the sealed profile.
  const [stored] = f.env.DB.sqlite
    .prepare("SELECT id, context, sealed FROM oidc_server_sessions")
    .all();
  const bundle = await openServerSecret(
    f.env,
    stored.sealed,
    `session:${stored.id}:${stored.context}`,
  );
  const provider = authsuSessionProvider(f.env, f.request("/api/auth/session"));
  const renewed = await provider.refresh(bundle);
  assert.equal(renewed.identity.metadata.entitledPageLimit, 750);

  // Invalid pages_page_limit is silently ignored and never blocks sign-in.
  const f2 = await fixture(t);
  f2.authsu.claims((claims) => ({ ...claims, pages_page_limit: "invalid" }));
  const started2 = await begin(f2);
  const done2 = await callback(f2, await throughAuthsu(started2.authorize), started2.cookie);
  assert.equal(done2.status, 303);
  const session2 = await readServerAppSession(
    f2.env,
    f2.request("/", { cookie: setCookie(done2, SERVER_SESSION_COOKIE) }),
    Math.floor(Date.now() / 1000),
  );
  assert.equal("entitledPageLimit" in session2, false);
});
