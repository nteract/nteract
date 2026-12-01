import assert from "node:assert/strict";
import { CookieJar } from "jsdom";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openServerSecret, readServerAppSession, SERVER_SESSION_COOKIE } from "@nteract/session";
import { world } from "./projects-fixture.mjs";
import worker from "./index.mjs";
import { ServerSessionGrantRejected } from "@nteract/session";
import { startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { identityProvider } from "../identity-provider.mjs";
import {
  authsuClientDocument,
  authsuIdentity,
  authsuPicture,
  authsuSignIn,
  AUTHSU_CLIENT_PATH,
} from "./authsu-config.mjs";
import {
  authsuClientDocumentResponse,
  authsuSessionProvider,
  handleAuthsuSignIn,
} from "./authsu-signin.mjs";
import { browserSessionProvider, handleProviderDocument } from "./custom-providers.mjs";
import { handleOAuth } from "./oauth.mjs";
import { authenticate } from "./auth.mjs";
import { AUTHSU_ORGANIZATION_NAME, authsuDirectory } from "./authsu-directory.mjs";
import {
  organizationDirectory,
  organizationLeases,
  organizationProof,
  resetMembershipCache,
} from "./organization-memberships.mjs";
import { issueAuthorizationCode, exchangeAuthorizationCode } from "./oauth-store.mjs";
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

test("authsu pictures stay on the configured issuer", () => {
  const issuer = "https://auth.example";
  for (const bad of [
    undefined,
    {},
    "not a URL",
    "http://auth.example/p.jpg",
    "https://elsewhere.example/p.jpg",
    "https://user@auth.example/p",
    "blob:https://auth.example/one",
  ])
    assert.equal(authsuPicture(issuer, bad), null);
  assert.equal(authsuPicture(issuer, issuer + "/p.jpg"), issuer + "/p.jpg");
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

test("only a transaction created before per-state cookies can finish with the shared cookie", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const secret = started.cookie.split("=")[1];
  const legacyCookie = `${LEGACY_BINDING}=${secret}`;
  const freshCallback = await callback(f, await throughAuthsu(started.authorize), legacyCookie);
  assert.equal(freshCallback.status, 400);
  assert.equal(reasons(f.lines).at(-1).reason, "binding_mismatch");
  assert.equal(f.authsu.exchanges().length, 0);

  const old = await begin(f);
  // Before the switch the row held the bare hash of the shared cookie.
  f.env.DB.sqlite
    .prepare("UPDATE authsu_login_transactions SET binding_hash = ?")
    .run(await secretHash(secret));
  const completed = await callback(f, await throughAuthsu(old.authorize), legacyCookie);
  assert.equal(completed.status, 303);
  assert.ok(await sessionOf(f, completed));
  assert.equal(setCookie(completed, LEGACY_BINDING), undefined);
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
    [`?error=access_denied&state=${state}`, "provider_error"],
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
  const { client, ...oldBundle } = refreshBundle(f);
  const provider = authsuSessionProvider(f.env, f.request("/"));
  await assert.rejects(provider.refresh(oldBundle), ServerSessionGrantRejected);
  assert.equal(f.authsu.exchanges().length, 0);
});

test("a renewal keeps the name and profile picture authsu gave at sign-in", async (t) => {
  const f = await fixture(t);
  const picture = `${f.authsu.origin}/api/pictures/one`;
  f.authsu.claims((claims) => ({ ...claims, picture }));
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?, retry_after = 0")
    .run(Math.floor(Date.now() / 1000) + 5);
  const status = await worker.fetch(f.request("/api/auth/session", { cookie }), f.env);
  const body = await status.json();
  assert.equal(body.identity.displayName, "Ada");
  assert.equal(body.accountMenu.picture, picture);
  assert.equal(body.identity.picture, undefined);
  assert.equal(f.authsu.exchanges().filter((e) => e.grant_type === "refresh_token").length, 1);
  // The renewed session still names the person, not their principal.
  const renewed = await sessionOf(f, {
    headers: { getSetCookie: () => status.headers.getSetCookie() },
  });
  assert.equal(renewed.displayName, "Ada");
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
  f.authsu.respond(answer(token({ sub: person.id, name: "Ada" })));
  const grant = await provider.refresh(bundle);
  assert.equal(grant.bundle.refreshToken, "susu_rt_next");
  assert.equal(grant.identity.principal, `user:authsu:${encodeURIComponent(person.id)}`);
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
  assert.equal((await provider.refresh(bundle)).identity.principal, grant.identity.principal);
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
      /misconfigured/,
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
    /misconfigured/,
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
    { PAGES_AUTHSU_RESOURCE: "https://different.example.test/" },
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

test("the OAuth authorize route renews an authsu session through authsu, not generic OIDC", async (t) => {
  const f = await fixture(t);
  const started = await begin(f);
  const done = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const cookie = setCookie(done, SERVER_SESSION_COOKIE);
  f.env.DB.sqlite
    .prepare("UPDATE oidc_server_sessions SET access_expires_at = ?, retry_after = 0")
    .run(Math.floor(Date.now() / 1000) + 5);
  // The same call the gateway makes for /oauth/authorize, with the provider
  // the gateway selects. Without it the session check reaches for an OIDC
  // issuer this deployment doesn't have and answers 503.
  const response = await handleOAuth(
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
  const text = await response.clone().text();
  assert.doesNotMatch(text, /renewal is temporarily unavailable/);
  assert.notEqual(response.status, 503, text);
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
  // A sign-in without directory consent offers no picker.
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
  const env = { ...f.env, PAGES_SIGNED_OUT_HOME: "sign-in" };
  const visit = (cookie) =>
    worker.fetch(
      new Request(f.origin + "/", {
        headers: { accept: "text/html", ...(cookie ? { cookie } : {}) },
      }),
      env,
    );
  const guest = await visit();
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.get("location"), "/api/auth/login?return_to=%2Fpages");
  assert.match(guest.headers.get("cache-control"), /no-store/);
  const started = await begin(f);
  const completed = await callback(f, await throughAuthsu(started.authorize), started.cookie);
  const returning = await visit(setCookie(completed, SERVER_SESSION_COOKIE));
  assert.equal(returning.status, 302);
  assert.equal(returning.headers.get("location"), "/pages");
});

test("a directory pick grants viewer on one Page to one enrolled account", async (t) => {
  const first = { id: "0190a0b0-0000-7000-8000-00000000a001", name: "River Park", orgId };
  const second = { ...first, id: "0190a0b0-0000-7000-8000-00000000a002" };
  const f = await fixture(
    t,
    { PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:passkey" },
    { directoryMembers: [first, second] },
  );
  const w = await world(t, { authsu: f.env });
  f.env.DB = w.env.DB;
  const owner = await signInWithOrg(f);
  const call = async (cookie, path, body) => {
    const response = await worker.fetch(
      new Request(new URL(path, f.origin), {
        method: body ? "POST" : "GET",
        headers: { cookie, origin: f.origin, "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      }),
      w.env,
    );
    return { status: response.status, data: await response.json() };
  };
  const tool = (cookie, operation, args) =>
    call(cookie, "/api/tools", { operation, arguments: args });
  const create = async (title) => {
    const r = await tool(owner, "create_page", { title, nonce: w.key() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.page_id;
  };
  const page = await create("Walkthrough");
  const sibling = await create("Private notes");
  const search = (query) =>
    call(owner, "/api/organization-members", { organization_id: orgId, query });
  assert.deepEqual((await search("Unknown")).data, { members: [] });
  assert.deepEqual(
    (await search("River")).data.members.map((m) => [m.name, m.account_id]),
    [
      [first.name, first.id],
      [second.name, second.id],
    ],
  );
  const renewed = await renew(f, owner);
  assert.equal(renewed.identity.principal, `user:passkey:${person.id}`);
  const path = `/api/access?page=${page}`;
  const ledger = await call(owner, path);
  assert.equal(ledger.data.memberSearch, true);
  const grant = (member_id) =>
    call(owner, path, {
      action: "grant_organization_member",
      organization_id: orgId,
      member_id,
      role: "viewer",
      expected_revision: ledger.data.access.revision,
      nonce: w.key(),
    });
  f.authsu.revoke(first.id);
  assert.equal((await grant(first.id)).data.code, "member_not_found");
  const granted = await grant(second.id);
  assert.equal(granted.status, 200, JSON.stringify(granted.data));
  assert.deepEqual(
    granted.data.members.map((m) => [m.principal, m.role]),
    [[`user:passkey:${second.id}`, "viewer"]],
  );
  const reader = await signInWithOrg(f, second);
  assert.equal((await tool(reader, "read_page", { page_id: page })).status, 200);
  const edit = await tool(reader, "edit_page", {
    page_id: page,
    nonce: w.key(),
    revision: await w.revision(page),
    operations: [{ op: "set_title", title: "Updated" }],
  });
  assert.equal(edit.status, 403, JSON.stringify(edit.data));
  const privateSibling = await tool(reader, "read_page", { page_id: sibling });
  assert.equal(privateSibling.status, 403, JSON.stringify(privateSibling.data));
  assert.equal((await call(owner, `/api/access?page=${sibling}`)).data.members.length, 0);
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
    `/oidc?error=access_denied&state=${providerErrState}`,
    providerErr.cookie,
  );
  assert.equal(providerErrWithCookie.status, 400);
  assert.equal(reasons(f.lines).at(-1).reason, "provider_error");
  clearsCookie(providerErrWithCookie, providerErr.cookie);
  const providerErrNoCookie = await callback(
    f,
    `/oidc?error=access_denied&state=${providerErrState}`,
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

test("initial code exchange omitting unchanged scope still grants directory access when discovery advertised it", async (t) => {
  const colleague = { id: "0190a0b0-0000-7000-8000-00000000a00a", name: "Dana Cruz", orgId };
  const f = await fixture(t, {}, { directoryMembers: [colleague] });
  f.authsu.signIn(withOrg);
  resetMembershipCache();
  const started = await begin(f);
  const address = await throughAuthsu(started.authorize);
  const nonce = new URL(started.authorize).searchParams.get("nonce");
  const now = Math.floor(Date.now() / 1000);
  f.authsu.respond((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        token_type: "Bearer",
        access_token: "initial-omitted-scope-token",
        refresh_token: "susu_rt_initial_omitted_scope",
        expires_in: 900,
        id_token: f.authsu.sign({
          iss: f.authsu.origin,
          aud: f.origin + AUTHSU_CLIENT_PATH,
          sub: withOrg.id,
          name: withOrg.name,
          email: withOrg.email,
          oid: orgId,
          nonce,
          iat: now,
          exp: now + 300,
        }),
      }),
    ),
  );
  const done = await callback(f, address, started.cookie);
  assert.equal(done.status, 303);
  const stored = f.env.DB.sqlite
    .prepare("SELECT directory_credential, capabilities FROM pages_organization_memberships")
    .get();
  assert.ok(stored.directory_credential, "directory credential sealed when scope omitted");
  assert.deepEqual(JSON.parse(stored.capabilities), ["member_search"]);
  const sessionRow = f.env.DB.sqlite.prepare("SELECT * FROM oidc_server_sessions").get();
  const bundle = await openServerSecret(
    f.env,
    sessionRow.sealed,
    `session:${sessionRow.id}:${sessionRow.context}`,
  );
  assert.equal(bundle.directoryScope, true);
});

test("refresh omitting unchanged scope preserves directory access, while explicit scope without it drops it", async (t) => {
  const colleague = { id: "0190a0b0-0000-7000-8000-00000000a009", name: "Sam Lee", orgId };
  const f = await fixture(t, {}, { directoryMembers: [colleague] });
  const cookie = await signInWithOrg(f);
  const checkPicker = async () => {
    const response = await worker.fetch(
      new Request(new URL("/api/organization-members", f.origin), {
        method: "POST",
        headers: { cookie, origin: f.origin, "content-type": "application/json" },
        body: JSON.stringify({ organization_id: orgId, query: "Sam" }),
      }),
      f.env,
    );
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await checkPicker()).body.members.length, 1);

  // Refresh #1 omits `scope` per RFC 6749 §5.1: directory access stays active.
  f.authsu.respond((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        token_type: "Bearer",
        access_token: "refreshed-omitted-scope-token",
        refresh_token: "susu_rt_omitted_scope",
        expires_in: 900,
      }),
    ),
  );
  assert.ok((await renew(f, cookie)).identity);
  const afterOmitted = f.env.DB.sqlite
    .prepare("SELECT directory_credential, capabilities FROM pages_organization_memberships")
    .get();
  assert.ok(afterOmitted.directory_credential, "directory credential preserved on omitted scope");
  assert.deepEqual(JSON.parse(afterOmitted.capabilities), ["member_search"]);

  // Refresh #2 explicitly omits directory:read from `scope`: directory access is dropped.
  f.authsu.respond((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        token_type: "Bearer",
        access_token: "refreshed-narrowed-token",
        refresh_token: "susu_rt_narrowed",
        expires_in: 900,
        scope: "openid profile",
      }),
    ),
  );
  assert.ok((await renew(f, cookie)).identity);
  const afterDropped = f.env.DB.sqlite
    .prepare("SELECT directory_credential, capabilities FROM pages_organization_memberships")
    .get();
  assert.equal(afterDropped.directory_credential, null);
  assert.deepEqual(JSON.parse(afterDropped.capabilities), []);

  // Refresh #3 omits `scope` after it was dropped: directory access stays dropped.
  f.authsu.respond((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        token_type: "Bearer",
        access_token: "refreshed-still-dropped-token",
        refresh_token: "susu_rt_still_dropped",
        expires_in: 900,
      }),
    ),
  );
  assert.ok((await renew(f, cookie)).identity);
  const afterStillDropped = f.env.DB.sqlite
    .prepare("SELECT directory_credential, capabilities FROM pages_organization_memberships")
    .get();
  assert.equal(afterStillDropped.directory_credential, null);
  assert.deepEqual(JSON.parse(afterStillDropped.capabilities), []);
});
