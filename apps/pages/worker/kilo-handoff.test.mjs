import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  readServerAppSession,
  serverSessionCookieName,
  ServerSessionGrantRejected,
} from "@nteract/session";
import { startLocalKiloHandoff } from "../scripts/fixtures/local-kilo-handoff.mjs";
import { authenticate } from "./auth.ts";
import worker from "./index.ts";
import { kiloSignIn } from "./kilo-config.ts";
import { DEFAULT_MINT_TIMEOUT_MS } from "./kilo-exchange.ts";
import { handleKiloSignIn, kiloSessionProvider } from "./kilo-handoff.ts";
import { lookupProfilePictures, recordProfilePicture } from "./profile-pictures.ts";
import { PROFILE_NAMESPACE, profileSubjectKey, readProfiles } from "./profiles-store.ts";
import { world } from "./projects-fixture.mjs";
import { newCommentsDoc } from "../model/comments-test-support.mjs";

const origin = "http://127.0.0.1:9477";
// The cookie name a local server at this origin uses.
const SESSION_COOKIE = serverSessionCookieName({
  NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
});
const audience = "pages-test";
const secret = "kilo-exchange-fixture-secret-0123456789";
const user = { id: "person:one", email: "person@example.test", name: "Example Person" };
const BINDING = "__Host-pages_kilo_handoff";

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
  const kilo = await startLocalKiloHandoff({ deployments: { [audience]: origin }, secret });
  kilo.signIn(user);
  const env = {
    DB: new SqliteD1(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://issuer.example",
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "pages",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "kilo-session-fixture-secret-".repeat(3),
    PAGES_KILO_APP_URL: kilo.origin,
    PAGES_KILO_AUDIENCE: audience,
    PAGES_KILO_EXCHANGE_SECRET: secret,
    ...extra,
  };
  const lines = [];
  const restore = t.mock.method(console, "info", (line) => lines.push(String(line)));
  t.after(async () => {
    restore.mock.restore();
    await kilo.close();
    env.DB.sqlite.close();
  });
  return { env, kilo, lines };
}
const request = (path, { method = "GET", cookie, headers = {}, body } = {}) =>
  new Request(new URL(path, origin), {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...headers },
    ...(body !== undefined ? { body } : {}),
  });
const setCookieHeader = (response, name) =>
  response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
const setCookie = (response, name) => setCookieHeader(response, name)?.split(";", 1)[0];
const rows = (env) => env.DB.sqlite.prepare("SELECT * FROM kilo_handoffs").all();
const reasons = (lines) =>
  lines.map((line) => JSON.parse(line)).filter((event) => event.action === "sign_in.failed");

/** Starts a sign-in in a browser holding `cookie`, and returns its binding
 * cookie and the address at Kilo it was sent to. */
async function begin(env, { returnTo = "/pages", cookie } = {}) {
  const response = await handleKiloSignIn(
    request(`/api/auth/login?return_to=${encodeURIComponent(returnTo)}`, { cookie }),
    env,
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const cookieHeader = setCookieHeader(response, BINDING);
  assert.match(
    cookieHeader,
    /^__Host-pages_kilo_handoff=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=None$/,
  );
  return { cookie: setCookie(response, BINDING), enter: response.headers.get("location") };
}
/** What Kilo's page does for a signed-in browser: the callback address. */
async function throughKilo(enter) {
  const response = await fetch(enter, { redirect: "manual" });
  assert.equal(response.status, 302);
  return response.headers.get("location");
}
const callback = (env, address, cookie) => handleKiloSignIn(request(address, { cookie }), env);
async function sessionOf(env, response) {
  const cookie = setCookie(response, SESSION_COOKIE);
  if (!cookie) return null;
  return readServerAppSession(env, request("/", { cookie }), Math.floor(Date.now() / 1000));
}

test("a new isolate checks both sign-in schemas at once, and times the session answer", async (t) => {
  const { env } = await fixture(t);
  const started = await begin(env);
  const done = await callback(env, await throughKilo(started.enter), started.cookie);
  const cookie = setCookie(done, SESSION_COOKIE);
  const events = [];
  // A new binding object is a new isolate to the schema checks.
  const { sqlite } = env.DB;
  env.DB = Object.assign(new SqliteD1(), {
    sqlite,
    prepare(sql) {
      const name = sql.includes("sqlite_master")
        ? "session schema"
        : sql.includes("FROM kilo_membership_schema")
          ? "organization schema"
          : null;
      const wrap = (statement) => ({
        ...statement,
        bind: (...values) => wrap(statement.bind(...values)),
        first: async () => {
          if (name) events.push(`${name} asked`);
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (name) events.push(`${name} answered`);
          return statement.first();
        },
      });
      return wrap(SqliteD1.prototype.prepare.call({ sqlite }, sql));
    },
  });
  const session = (headers) =>
    worker.fetch(request("/api/auth/session", headers), env, { waitUntil() {} });
  const response = await session({ cookie });
  assert.ok((await response.json()).identity);
  assert.deepEqual(events.slice(0, 2).sort(), [
    "organization schema asked",
    "session schema asked",
  ]);
  assert.match(response.headers.get("server-timing"), /setup;dur=.*status;dur=/);
  // An answer about nobody carries no timings.
  assert.equal((await session({})).headers.get("server-timing"), null);
});

test("scoped callbacks keep invalid attempts from consuming the browser handoff", async (t) => {
  const serviceBearer = "local.scoped.fixture";
  let mintCount = 0;
  const { env, kilo } = await fixture(t, {
    PAGES_KILO_SCOPED_EXCHANGE: "true",
    STS: {
      async mintTokens({ tokens }) {
        mintCount++;
        const [claim] = tokens;
        if (
          tokens.length !== 1 ||
          claim.audience !== "web" ||
          claim.scope !== "web:pages-auth.exchange"
        )
          return { status: "invalid_request" };
        return { status: "ok", tokens: [{ ...claim, status: "issued", token: serviceBearer }] };
      },
    },
  });
  const started = await begin(env);
  const enter = new URL(started.enter);
  const state = enter.searchParams.get("state");
  const challenge = enter.searchParams.get("challenge");
  assert.match(state, /^s1_[A-Za-z0-9_-]{43}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  const address = new URL(await throughKilo(started.enter));
  assert.deepEqual([...address.searchParams.keys()].sort(), ["code", "state"]);
  const wrongOrigin = new URL(address);
  wrongOrigin.port = "9478";
  assert.equal((await callback(env, wrongOrigin.href, started.cookie)).status, 400);
  assert.equal((await callback(env, address.href)).status, 400);
  assert.equal(mintCount, 0);
  assert.equal(rows(env).length, 1);

  kilo.respond((_req, res) => res.writeHead(400).end());
  assert.equal((await callback(env, address.href, started.cookie)).status, 400);
  assert.equal(rows(env).length, 1);

  const validCode = address.searchParams.get("code");
  kilo.respond((req, res, body) => {
    const accepted =
      req.headers.authorization === `Bearer ${serviceBearer}` &&
      body.code === validCode &&
      body.audience === audience &&
      body.origin === origin &&
      body.state === state &&
      createHash("sha256").update(body.verifier).digest("base64url") === challenge;
    res.writeHead(accepted ? 200 : 400).end(
      JSON.stringify({
        user: { id: user.id, name: user.name },
        organizations: [{ id: "org-one", name: "One" }],
      }),
    );
  });
  const response = await callback(env, address.href, started.cookie);
  assert.equal(response.status, 303);
  assert.ok(await sessionOf(env, response));
  assert.deepEqual(rows(env), []);
  const replay = await callback(env, address.href, started.cookie);
  assert.equal(replay.status, 400);
  assert.equal(mintCount, 2);
});

test("scoped callbacks return 503 when STS minting stalls, dispose late results, and never call Kilo", async (t) => {
  const mintStarted = Promise.withResolvers();
  const mintResult = Promise.withResolvers();
  let exchangeRequests = 0;
  const { env, kilo, lines } = await fixture(t, {
    PAGES_KILO_SCOPED_EXCHANGE: "true",
    STS: {
      mintTokens() {
        mintStarted.resolve();
        return mintResult.promise;
      },
    },
  });
  const started = await begin(env, { returnTo: "/p/abc" });
  const address = new URL(await throughKilo(started.enter));
  kilo.respond((_req, res) => {
    exchangeRequests++;
    res.writeHead(200).end(JSON.stringify({ user: { id: user.id, name: user.name } }));
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = callback(env, address.href, started.cookie);
    await mintStarted.promise;
    t.mock.timers.tick(DEFAULT_MINT_TIMEOUT_MS);

    const response = await pending;
    assert.equal(response.status, 503);
    assert.equal(setCookie(response, SESSION_COOKIE), undefined);
    assert.equal(reasons(lines)[0].reason, "kilo_unavailable");
    assert.match(await response.text(), /href="\/api\/auth\/login\?return_to=%2Fp%2Fabc"/);
    assert.equal(rows(env).length, 1);
    assert.equal(exchangeRequests, 0);
    assert.equal(kilo.exchanges().length, 0);

    let disposed = 0;
    mintResult.resolve({
      status: "ok",
      tokens: [
        {
          audience: "web",
          scope: "web:pages-auth.exchange",
          status: "issued",
          token: "late.scoped.fixture",
        },
      ],
      [Symbol.dispose]() {
        disposed++;
      },
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.equal(disposed, 1);
    assert.equal(exchangeRequests, 0);
    assert.equal(kilo.exchanges().length, 0);
  } finally {
    t.mock.timers.reset();
  }
});

test("a sign-in that starts and ends in one browser makes a session without an email", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const started = await begin(env, { returnTo: "/p/abc?view=1#top" });
  const enter = new URL(started.enter);
  assert.equal(enter.origin + enter.pathname, `${kilo.origin}/pages-auth`);
  assert.equal(enter.searchParams.get("audience"), audience);
  assert.deepEqual([...enter.searchParams.keys()].sort(), ["audience", "state"]);
  assert.match(started.cookie, /^__Host-pages_kilo_handoff=[A-Za-z0-9_-]{43}$/);
  const address = await throughKilo(started.enter);
  const response = await callback(env, address, started.cookie);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/p/abc?view=1#top");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const session = await sessionOf(env, response);
  assert.equal(session.principal, "user:kilo:person%3Aone");
  assert.equal(session.displayName, "Example Person");
  assert.equal(JSON.stringify(session).includes(user.email), false);
  assert.deepEqual(rows(env), []);
  const state = enter.searchParams.get("state");
  assert.deepEqual(kilo.exchanges(), [{ authorization: `Bearer ${secret}`, audience, state }]);
  const logged = lines.join("\n");
  const code = new URL(address).searchParams.get("code");
  for (const value of [state, code, secret, user.email, started.cookie.split("=")[1]])
    assert.equal(logged.includes(value), false);
});

/** Records each D1 read or write as it starts and ends, taking `ms` each. */
function traced(env, ms) {
  const events = [];
  const prepare = env.DB.prepare.bind(env.DB);
  const wrap = (sql, statement) => ({
    ...statement,
    bind: (...values) => wrap(sql, statement.bind(...values)),
    ...Object.fromEntries(
      ["first", "all", "run"].map((method) => [
        method,
        async () => {
          events.push({ at: "start", sql });
          await new Promise((resolve) => setTimeout(resolve, ms));
          try {
            return await statement[method]();
          } finally {
            events.push({ at: "end", sql });
          }
        },
      ]),
    ),
  });
  env.DB.prepare = (sql) => wrap(sql, prepare(sql));
  return events;
}
const STORE_SCHEMAS =
  /FROM (kilo_membership_schema|pages_organization_schema|pages_profile_pictures_schema|pages_profiles_schema)/;

test("the stores' schema checks run while Kilo's answer is out", async (t) => {
  const { env } = await fixture(t);
  // One sign-in writes the schemas; a new binding then checks them again.
  const first = await begin(env);
  await callback(env, await throughKilo(first.enter), first.cookie);
  const { sqlite } = env.DB;
  env.DB = Object.assign(new SqliteD1(), { sqlite });
  const started = await begin(env);
  const address = await throughKilo(started.enter);
  const trace = traced(env, 2);
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args) => {
    trace.push({ at: "asked" });
    const answer = await real(...args);
    await new Promise((resolve) => setTimeout(resolve, 60));
    trace.push({ at: "answered" });
    return answer;
  });
  const signedIn = await callback(env, address, started.cookie);
  const events = [...trace];
  assert.equal(signedIn.status, 303);
  assert.ok(await sessionOf(env, signedIn));
  const answered = events.findIndex(({ at }) => at === "answered");
  const checks = events.flatMap(({ at, sql }, i) =>
    at === "end" && STORE_SCHEMAS.test(sql) ? [i] : [],
  );
  assert.equal(checks.length, 4, "two membership schemas, pictures', and profiles'");
  assert.ok(Math.max(...checks) < answered, "none is left for after the answer");
  const after = events.slice(answered).filter(({ at }) => at === "start");
  assert.equal(after.filter(({ sql }) => /pages_organization_memberships/.test(sql)).length, 1);
  assert.match(after.at(-1).sql, /INSERT/, "the session is written last");
  assert.equal(
    events.filter(({ at }) => at === "start").length,
    events.filter(({ at }) => at === "end").length,
  );
});

test("signing in creates the person's Catalog, without making them wait for it", async (t) => {
  const { env } = await fixture(t);
  const opened = [];
  let sessionWritten = false;
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    if (sql.startsWith("INSERT INTO oidc_server_sessions")) sessionWritten = true;
    return prepare(sql);
  };
  let release;
  const slow = new Promise((resolve) => (release = resolve));
  env.CATALOGS = {
    getByName: (principal) => ({
      async fetch(sent) {
        opened.push([principal, new URL(sent.url).pathname, sessionWritten]);
        await slow;
        return Response.json({ ok: true });
      },
    }),
  };
  const held = [];
  const ctx = { waitUntil: (work) => held.push(work) };
  const visit = (address, cookie) => worker.fetch(request(address, { cookie }), env, ctx);

  const { cookie, enter } = await begin(env);
  assert.deepEqual(opened, [], "starting a sign-in names nobody");
  const address = await throughKilo(enter);
  const refused = await visit(address);
  assert.equal(await sessionOf(env, refused), null);

  const again = await begin(env, { cookie });
  const signedIn = await visit(await throughKilo(again.enter), again.cookie);
  const session = await sessionOf(env, signedIn);
  assert.ok(session, "answered while the Catalog was still opening");
  assert.ok(sessionWritten);
  release();
  await Promise.all(held);
  assert.deepEqual(
    opened,
    [[session.principal, "/internal/open", false]],
    "once, before the session is written",
  );
});

test("a refused callback waits for the schema checks it started", async (t) => {
  const { env, kilo } = await fixture(t);
  const started = await begin(env);
  const address = await throughKilo(started.enter);
  kilo.respond((_req, res) => res.writeHead(410).end("gone"));
  const events = traced(env, 40);
  const refused = await callback(env, address, started.cookie);
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.get("server-timing"), null, "a refusal carries no timings");
  assert.ok(events.some(({ sql }) => STORE_SCHEMAS.test(sql)));
  const count = (name) => events.filter(({ at }) => at === name).length;
  assert.equal(count("start"), count("end"), "no check is still running");
});

test("a finished sign-in reports its phases, unless the deployment turns timings off", async (t) => {
  for (const off of [false, true]) {
    const { env } = await fixture(t, off ? { PAGES_SERVER_TIMING: "off" } : {});
    const started = await begin(env);
    const signedIn = await callback(env, await throughKilo(started.enter), started.cookie);
    assert.equal(signedIn.status, 303);
    const names = signedIn.headers
      .get("server-timing")
      ?.split(", ")
      .map((metric) => metric.split(";")[0]);
    assert.deepEqual(
      names?.sort(),
      off
        ? undefined
        : [
            "signin_account",
            "signin_exchange",
            "signin_handoff",
            "signin_schema",
            "signin_session",
            "total",
          ],
    );
  }
});

test("a callback that reaches another browser signs nobody in and ends that sign-in", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const other = await begin(env);
  for (const cookie of [undefined, other.cookie, `${other.cookie}; ${other.cookie}`]) {
    lines.length = 0;
    const started = await begin(env);
    const address = await throughKilo(started.enter);
    const refused = await callback(env, address, cookie);
    assert.equal(refused.status, 400);
    assert.equal(reasons(lines)[0].reason, "binding_mismatch");
    assert.equal(setCookie(refused, SESSION_COOKIE), undefined);
    assert.equal(refused.headers.get("referrer-policy"), "no-referrer");
    assert.equal(refused.headers.get("cache-control"), "no-store");
    assert.equal((await refused.text()).includes(new URL(address).searchParams.get("code")), false);
    // The address that browser was left holding is no use to the one that
    // started the sign-in.
    const carriedBack = await callback(env, address, started.cookie);
    assert.equal(carriedBack.status, 400);
    assert.equal(setCookie(carriedBack, SESSION_COOKIE), undefined);
  }
  assert.equal(kilo.exchanges().length, 0);
});

test("a callback is taken once, by one of two requests that carry it", async (t) => {
  const { env, kilo } = await fixture(t);
  const started = await begin(env);
  const address = await throughKilo(started.enter);
  const answers = await Promise.all([
    callback(env, address, started.cookie),
    callback(env, address, started.cookie),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [303, 400]);
  assert.equal(kilo.exchanges().length, 1);
  const done = answers.find((answer) => answer.status === 303);
  // The same callback again, from the browser that now has the session.
  const again = await callback(
    env,
    address,
    `${started.cookie}; ${setCookie(done, SESSION_COOKIE)}`,
  );
  assert.equal(again.status, 303);
  assert.equal(again.headers.get("location"), "/");
  assert.equal(setCookie(again, SESSION_COOKIE), undefined);
  assert.equal(kilo.exchanges().length, 1);
});

test("a sign-in started in a second tab doesn't break the one in the first", async (t) => {
  const { env } = await fixture(t);
  const first = await begin(env, { returnTo: "/p/one" });
  const second = await begin(env, { returnTo: "/p/two", cookie: first.cookie });
  assert.equal(second.cookie, first.cookie);
  assert.notEqual(
    new URL(first.enter).searchParams.get("state"),
    new URL(second.enter).searchParams.get("state"),
  );
  for (const [started, landing] of [
    [second, "/p/two"],
    [first, "/p/one"],
  ]) {
    const response = await callback(env, await throughKilo(started.enter), first.cookie);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), landing);
  }
});

test("a sign-in left longer than its deadline can't finish", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const started = await begin(env);
  const address = await throughKilo(started.enter);
  const abandoned = await begin(env, { cookie: started.cookie });
  env.DB.sqlite
    .prepare("UPDATE kilo_handoffs SET expires_at = ?")
    .run(Math.floor(Date.now() / 1000));
  const refused = await callback(env, address, started.cookie);
  assert.equal(refused.status, 400);
  assert.equal(reasons(lines)[0].reason, "handoff_expired");
  assert.equal(kilo.exchanges().length, 0);
  // The next sign-in clears out the one nobody came back for.
  assert.ok(abandoned.enter);
  assert.equal(rows(env).length, 1);
  await begin(env);
  assert.equal(rows(env).length, 1);
});

test("only a path on this site is kept as the place to land", async (t) => {
  const { env } = await fixture(t);
  for (const [asked, landing] of [
    ["/p/abc", "/p/abc"],
    ["https://evil.example/p", "/"],
    ["//evil.example", "/"],
    ["/\t/evil.example", "/"],
    ["/a/..//evil.example", "/"],
    ["/\\evil.example", "/"],
    ["/api/auth/login", "/"],
    ["/api/auth/kilo/callback?code=x", "/"],
    ["/oidc", "/"],
    ["p/abc", "/"],
  ]) {
    const started = await begin(env, { returnTo: asked });
    const response = await callback(env, await throughKilo(started.enter), started.cookie);
    assert.equal(response.headers.get("location"), landing, asked);
  }
});

test("a callback that isn't one Kilo sends is refused before the row is touched", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const started = await begin(env);
  const address = new URL(await throughKilo(started.enter));
  const state = address.searchParams.get("state");
  const code = address.searchParams.get("code");
  const path = "/api/auth/kilo/callback";
  for (const [query, cookie, reason] of [
    [`?state=${state}`, started.cookie, "callback_malformed"],
    [`?code=${code}`, started.cookie, "callback_malformed"],
    [`?code=${code}&state=short`, started.cookie, "callback_malformed"],
    [`?code=${code}&state=${state}&state=${state}`, started.cookie, "callback_malformed"],
    [`?code=${code}&code=${code}&state=${state}`, started.cookie, "callback_malformed"],
    [`?code=${"c".repeat(2049)}&state=${state}`, started.cookie, "callback_malformed"],
    [`?error=access_denied&state=${state}`, started.cookie, "provider_error"],
  ]) {
    lines.length = 0;
    const refused = await callback(env, path + query, cookie);
    assert.equal(refused.status, 400, query);
    assert.equal(reasons(lines)[0].reason, reason, query);
  }
  assert.equal(rows(env).length, 1);
  assert.equal(kilo.exchanges().length, 0);
});

test("a Kilo that refuses, fails or answers badly ends the sign-in without a session", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const json = (status, value) => (req, res) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  for (const [answer, status, reason] of [
    [json(500, {}), 503, "kilo_unavailable"],
    [json(429, {}), 503, "kilo_unavailable"],
    [json(400, { error: "bad_code" }), 400, "exchange_refused_code"],
    [(req, res) => res.writeHead(410).end("gone"), 400, "exchange_refused_code"],
    [json(401, {}), 503, "exchange_refused_client"],
    [json(200, { user: { name: "No Id" } }), 502, "kilo_protocol_error"],
    [json(200, { user: { id: "" } }), 502, "kilo_protocol_error"],
    [(req, res) => res.writeHead(200).end("not json"), 502, "kilo_protocol_error"],
    [
      (req, res) => res.writeHead(302, { location: "https://evil.example/" }).end(),
      502,
      "kilo_protocol_error",
    ],
    [json(200, { user: { id: "x".repeat(17 * 1024) } }), 502, "kilo_protocol_error"],
  ]) {
    lines.length = 0;
    const started = await begin(env, { returnTo: "/p/abc" });
    const address = await throughKilo(started.enter);
    kilo.respond(answer);
    const failed = await callback(env, address, started.cookie);
    assert.equal(failed.status, status, reason);
    assert.equal(setCookie(failed, SESSION_COOKIE), undefined);
    assert.equal(reasons(lines)[0].reason, reason);
    assert.match(await failed.text(), /href="\/api\/auth\/login\?return_to=%2Fp%2Fabc"/);
    // Nothing is kept to resume from.
    assert.deepEqual(rows(env), []);
  }
});

test("a code from one sign-in can't finish another", async (t) => {
  const { env, kilo } = await fixture(t);
  const started = await begin(env);
  const address = await throughKilo(started.enter);
  // Someone who got hold of that code presents it under a sign-in of their own.
  const theirs = await begin(env);
  const forged = new URL(await throughKilo(theirs.enter));
  forged.searchParams.set("code", new URL(address).searchParams.get("code"));
  const refused = await callback(env, forged.href, theirs.cookie);
  assert.equal(refused.status, 400);
  assert.equal(setCookie(refused, SESSION_COOKIE), undefined);
  assert.equal(kilo.exchanges().at(-1).state, forged.searchParams.get("state"));
  // The sign-in the code belongs to still finishes.
  assert.equal((await callback(env, address, started.cookie)).status, 303);
});

test("an account Kilo has blocked is not signed in", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  kilo.signIn({ ...user, blocked: true });
  const started = await begin(env);
  const refused = await callback(env, await throughKilo(started.enter), started.cookie);
  assert.equal(refused.status, 403);
  assert.equal(setCookie(refused, SESSION_COOKIE), undefined);
  assert.equal(reasons(lines)[0].reason, "exchange_refused_account");
});

test("a deployment whose secret Kilo doesn't accept signs nobody in", async (t) => {
  const { env } = await fixture(t, { PAGES_KILO_EXCHANGE_SECRET: "another-secret-".repeat(4) });
  const started = await begin(env);
  const failed = await callback(env, await throughKilo(started.enter), started.cookie);
  assert.equal(failed.status, 503);
  assert.equal(setCookie(failed, SESSION_COOKIE), undefined);
});

test("sign-in starts only from this site with GET, and callback rejects unsupported methods", async (t) => {
  const { env } = await fixture(t);
  for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }]) {
    const refused = await handleKiloSignIn(request("/api/auth/login", { headers }), env);
    assert.equal(refused.status, 403);
  }
  assert.equal(
    (await handleKiloSignIn(request("/api/auth/login", { method: "POST" }), env)).status,
    405,
  );
  for (const method of ["PUT", "DELETE", "PATCH"])
    assert.equal(
      (await handleKiloSignIn(request("/api/auth/kilo/callback", { method }), env)).status,
      405,
    );
  assert.deepEqual(rows(env), []);
  assert.equal(await handleKiloSignIn(request("/api/auth/session"), env), null);
});

test("POST callback completes legacy and scoped sign-ins through the gateway", async (t) => {
  const { env, kilo } = await fixture(t);
  const started = await begin(env, { returnTo: "/p/post-legacy?tab=1#sec" });
  const address = new URL(await throughKilo(started.enter));
  const formBody = new URLSearchParams({
    code: address.searchParams.get("code"),
    state: address.searchParams.get("state"),
  }).toString();

  // Route through worker.fetch to confirm gateway.ts does not block cross-site POST callback.
  const response = await worker.fetch(
    request("/api/auth/kilo/callback", {
      method: "POST",
      cookie: started.cookie,
      headers: {
        origin: kilo.origin,
        "sec-fetch-site": "cross-site",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
      body: formBody,
    }),
    env,
  );
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/p/post-legacy?tab=1#sec");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const session = await sessionOf(env, response);
  assert.equal(session.principal, "user:kilo:person%3Aone");
  assert.deepEqual(rows(env), []);

  // Scoped exchange via POST callback.
  const serviceBearer = "local.scoped.post.fixture";
  const scoped = await fixture(t, {
    PAGES_KILO_SCOPED_EXCHANGE: "true",
    STS: {
      async mintTokens({ tokens }) {
        const [claim] = tokens;
        return { status: "ok", tokens: [{ ...claim, status: "issued", token: serviceBearer }] };
      },
    },
  });
  const scopedStart = await begin(scoped.env, { returnTo: "/p/post-scoped" });
  const scopedEnter = new URL(scopedStart.enter);
  const scopedState = scopedEnter.searchParams.get("state");
  const scopedChallenge = scopedEnter.searchParams.get("challenge");
  const scopedAddress = new URL(await throughKilo(scopedStart.enter));
  const scopedCode = scopedAddress.searchParams.get("code");
  scoped.kilo.respond((req, res, body) => {
    const accepted =
      req.headers.authorization === `Bearer ${serviceBearer}` &&
      body.code === scopedCode &&
      body.audience === audience &&
      body.origin === origin &&
      body.state === scopedState &&
      createHash("sha256").update(body.verifier).digest("base64url") === scopedChallenge;
    res.writeHead(accepted ? 200 : 400).end(
      JSON.stringify({
        user: { id: user.id, name: user.name },
        organizations: [{ id: "org-one", name: "One" }],
      }),
    );
  });
  const scopedResponse = await handleKiloSignIn(
    request("/api/auth/kilo/callback", {
      method: "POST",
      cookie: scopedStart.cookie,
      headers: {
        origin: scoped.kilo.origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: scopedCode, state: scopedState }).toString(),
    }),
    scoped.env,
  );
  assert.equal(scopedResponse.status, 303);
  assert.equal(scopedResponse.headers.get("location"), "/p/post-scoped");
  assert.equal(scopedResponse.headers.get("cache-control"), "no-store");
  assert.equal(scopedResponse.headers.get("referrer-policy"), "no-referrer");
  assert.ok(await sessionOf(scoped.env, scopedResponse));
  assert.deepEqual(rows(scoped.env), []);
});

test("POST callback rejects bad Origin, non-form Content-Type, oversized body, and query-only params", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const started = await begin(env);
  const address = new URL(await throughKilo(started.enter));
  const state = address.searchParams.get("state");
  const code = address.searchParams.get("code");
  const validBody = new URLSearchParams({ code, state }).toString();

  // Wrong Origin (cross-site attacker or null) is rejected with 403.
  for (const badOrigin of ["https://evil.example", "null", ""]) {
    lines.length = 0;
    const refused = await handleKiloSignIn(
      request("/api/auth/kilo/callback", {
        method: "POST",
        cookie: started.cookie,
        headers: {
          origin: badOrigin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: validBody,
      }),
      env,
    );
    assert.equal(refused.status, 403, `origin=${badOrigin}`);
    assert.equal(refused.headers.get("cache-control"), "no-store");
    assert.equal(refused.headers.get("referrer-policy"), "no-referrer");
    assert.equal(reasons(lines)[0].reason, "callback_origin_mismatch", `origin=${badOrigin}`);
  }

  // Non-form Content-Type is rejected with 400.
  for (const contentType of [undefined, "application/json", "text/plain", "multipart/form-data"]) {
    lines.length = 0;
    const refused = await handleKiloSignIn(
      request("/api/auth/kilo/callback", {
        method: "POST",
        cookie: started.cookie,
        headers: {
          origin: kilo.origin,
          ...(contentType ? { "content-type": contentType } : {}),
        },
        body: validBody,
      }),
      env,
    );
    assert.equal(refused.status, 400, `content-type=${contentType}`);
    assert.equal(reasons(lines)[0].reason, "callback_malformed", `content-type=${contentType}`);
  }

  // Oversized body (> 16 KiB) is rejected with 400.
  lines.length = 0;
  const oversized = await handleKiloSignIn(
    request("/api/auth/kilo/callback", {
      method: "POST",
      cookie: started.cookie,
      headers: {
        origin: kilo.origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `${validBody}&pad=${"a".repeat(16 * 1024)}`,
    }),
    env,
  );
  assert.equal(oversized.status, 400);
  assert.equal(reasons(lines)[0].reason, "callback_malformed");

  // Query-string-only code/state with empty POST body is rejected with 400.
  lines.length = 0;
  const queryOnly = await handleKiloSignIn(
    request(
      `/api/auth/kilo/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      {
        method: "POST",
        cookie: started.cookie,
        headers: {
          origin: kilo.origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "",
      },
    ),
    env,
  );
  assert.equal(queryOnly.status, 400);
  assert.equal(reasons(lines)[0].reason, "callback_malformed");

  // None of the rejected POST attempts consumed the handoff row or called Kilo.
  assert.equal(rows(env).length, 1);
  assert.equal(kilo.exchanges().length, 0);

  // The same handoff still succeeds via POST with valid body.
  const ok = await handleKiloSignIn(
    request("/api/auth/kilo/callback", {
      method: "POST",
      cookie: started.cookie,
      headers: {
        origin: kilo.origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: validBody,
    }),
    env,
  );
  assert.equal(ok.status, 303);
  assert.ok(await sessionOf(env, ok));
});

test("a deployment without the setting has no Kilo routes, and a bad setting throws", async (t) => {
  const { env } = await fixture(t);
  const off = { ...env, PAGES_KILO_APP_URL: undefined };
  assert.equal(await handleKiloSignIn(request("/api/auth/login"), off), null);
  assert.equal(kiloSessionProvider(off, request("/")), undefined);
  for (const bad of [
    { PAGES_KILO_APP_URL: "http://kilo.example" },
    { PAGES_KILO_APP_URL: "https://kilo.example/path" },
    { PAGES_KILO_APP_URL: "https://user@kilo.example" },
    { PAGES_KILO_APP_URL: "not a url" },
    { PAGES_KILO_AUDIENCE: undefined },
    { PAGES_KILO_AUDIENCE: "" },
    { PAGES_KILO_AUDIENCE: "pages test" },
    { PAGES_KILO_EXCHANGE_SECRET: undefined },
    { PAGES_KILO_EXCHANGE_SECRET: "too-short" },
    { NOTEBOOK_CLOUD_LOCAL_OIDC: undefined },
  ])
    assert.throws(() => kiloSignIn({ ...env, ...bad }, request("/")), /misconfigured/);
  assert.equal(
    kiloSignIn({ ...env, PAGES_KILO_APP_URL: "https://kilo.example/" }, request("/")).appUrl,
    "https://kilo.example",
  );
});

test("an agent token names the person a browser sign-in names", async (t) => {
  const { env, kilo } = await fixture(t);
  const started = await begin(env);
  const session = await sessionOf(
    env,
    await callback(env, await throughKilo(started.enter), started.cookie),
  );
  const token = kilo.mintToken(user, { audience });
  const agent = await authenticate(
    request("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` } }),
    env,
  );
  assert.equal(agent.principal, session.principal);
  assert.equal(agent.displayName, session.displayName);
  assert.equal(agent.namespace, session.principalNamespace);
  assert.equal(agent.credentialKind, "kilo-token");
});

test("OAuth consent ends a lapsing Kilo session and asks for sign-in, without the OIDC token endpoint", async (t) => {
  // Kilo deployments name no OIDC issuer. A renewal at consent must go to the
  // Kilo provider, which ends the session, not to the OIDC refresh path.
  const { env } = await fixture(t, {
    NOTEBOOK_CLOUD_OIDC_ISSUER: undefined,
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: undefined,
  });
  const started = await begin(env);
  const signedIn = await callback(env, await throughKilo(started.enter), started.cookie);
  const cookie = signedIn.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${SESSION_COOKIE}=`))
    .split(";", 1)[0];
  const now = Math.floor(Date.now() / 1000);
  env.DB.sqlite.prepare("UPDATE oidc_server_sessions SET access_expires_at = ?").run(now + 30);
  const params = new URLSearchParams({
    client_id: "pages-kilo",
    redirect_uri: "http://127.0.0.1:19876/mcp/oauth/callback",
    response_type: "code",
    resource: `${origin}/mcp`,
    code_challenge: "c".repeat(43),
    code_challenge_method: "S256",
    scope: "pages:read",
    state: "client-state",
  });
  const screen = await worker.fetch(request(`/oauth/authorize?${params}`, { cookie }), env);
  assert.equal(screen.status, 200);
  assert.match(await screen.text(), /Sign in to Pages to review this connection/);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM oidc_server_sessions").get().n, 0);
});

test("a Kilo session is never renewed", async (t) => {
  const { env } = await fixture(t);
  const provider = kiloSessionProvider(env, request("/"));
  await assert.rejects(
    provider.refresh({ kind: "kilo-handoff", appUrl: env.PAGES_KILO_APP_URL, userId: user.id }),
    ServerSessionGrantRejected,
  );
});

test("Kilo sign-in threads image_url into session accountMenu.picture and D1 cache, clears on null, and leaves cache intact when omitted", async (t) => {
  const { env, kilo } = await fixture(t);
  const picture = "https://lh3.googleusercontent.com/a/example-person";
  const signInWith = async (account) => {
    kilo.signIn(account);
    const started = await begin(env);
    const signedIn = await callback(env, await throughKilo(started.enter), started.cookie);
    assert.equal(signedIn.status, 303);
    return setCookie(signedIn, SESSION_COOKIE);
  };

  // Sign-in with image_url persists avatarUrl in session + accountMenu.picture + D1 cache + pages_profiles.
  const org = { id: "org_kilo_1", name: "Kilo Team" };
  const cookie = await signInWith({ ...user, imageUrl: picture, organizations: [org] });
  const authSession = await worker.fetch(request("/api/auth/session", { cookie }), env);
  assert.equal(authSession.status, 200);
  const body = await authSession.json();
  const principal = body.identity.principal;
  assert.equal(body.accountMenu?.picture, picture);
  assert.equal((await lookupProfilePictures(env.DB, [principal])).get(principal), picture);

  const userKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, principal);
  const orgKey = await profileSubjectKey(PROFILE_NAMESPACE.ORG, org.id);
  let stored = await readProfiles(env.DB, [
    { namespace: PROFILE_NAMESPACE.USER, subjectId: principal },
    { namespace: PROFILE_NAMESPACE.ORG, subjectId: org.id },
  ]);
  assert.equal(stored.get(userKey)?.displayName, user.name);
  assert.equal(stored.get(userKey)?.imageUrl, picture);
  assert.equal(stored.get(userKey)?.version, 1);
  assert.equal(stored.get(orgKey)?.displayName, org.name);
  assert.equal(stored.get(orgKey)?.version, 1);

  // Sign-in when Kilo omits image_url is a clean no-op and keeps the cached directory picture.
  const cookieNoField = await signInWith({ ...user });
  const noFieldSession = await (
    await worker.fetch(request("/api/auth/session", { cookie: cookieNoField }), env)
  ).json();
  assert.equal(noFieldSession.accountMenu?.picture, undefined);
  assert.equal((await lookupProfilePictures(env.DB, [principal])).get(principal), picture);
  stored = await readProfiles(env.DB, [
    { namespace: PROFILE_NAMESPACE.USER, subjectId: principal },
  ]);
  assert.equal(stored.get(userKey)?.imageUrl, picture);
  assert.equal(stored.get(userKey)?.version, 1);

  // Sign-in with explicit image_url: null clears the cached picture and bumps pages_profiles version.
  await signInWith({ ...user, imageUrl: null });
  assert.equal((await lookupProfilePictures(env.DB, [principal])).size, 0);
  stored = await readProfiles(env.DB, [
    { namespace: PROFILE_NAMESPACE.USER, subjectId: principal },
  ]);
  assert.equal(stored.get(userKey)?.imageUrl, null);
  assert.equal(stored.get(userKey)?.version, 2);
});

test("Kilo comment-author-pictures serves cached pictures only for visible comment authors on the Page", async (t) => {
  const w = await world(t, { kilo: {} });
  const pagesOrigin = w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
  Object.assign(w.env, {
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "kilo-session-fixture-secret-".repeat(3),
  });
  const pageEnv = w.env;
  w.kilo.signIn({ ...user, imageUrl: "https://avatars.example/owner.png" });
  const start = await handleKiloSignIn(
    new Request(new URL("/api/auth/login?return_to=%2Fpages", pagesOrigin)),
    pageEnv,
  );
  const bindCookie = setCookie(start, BINDING);
  const kiloAnswer = await fetch(start.headers.get("location"), { redirect: "manual" });
  const signedIn = await handleKiloSignIn(
    new Request(kiloAnswer.headers.get("location"), { headers: { cookie: bindCookie } }),
    pageEnv,
  );
  assert.equal(signedIn.status, 303);
  const cookie = setCookie(signedIn, serverSessionCookieName(pageEnv));
  const browserHeaders = {
    cookie,
    origin: pagesOrigin,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
  const created = await worker.fetch(
    new Request(new URL("/api/tools", pagesOrigin), {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        operation: "create_page",
        arguments: { title: "Avatars", markdown: "Hello world", nonce: w.key() },
      }),
    }),
    pageEnv,
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { page_id } = await created.json();

  // Seed a visible human comment on the Page's comments doc and cache pictures for commenter + stranger.
  const host = w.page(page_id);
  host.commentsUuid = crypto.randomUUID();
  const comments = newCommentsDoc(host.commentsUuid);
  comments.threads["thr-1"] = {
    id: "thr-1",
    state: "open",
    created_at: Date.now(),
    messages: [
      {
        id: "msg-1",
        author: { principal: "user:kilo:commenter", display_name: "Colleague" },
        body: "Looks good",
        created_at: Date.now(),
      },
    ],
  };
  host.commentsHandle = { doc: () => comments };
  await recordProfilePicture(
    pageEnv.DB,
    "user:kilo:commenter",
    "https://avatars.example/commenter.png",
  );
  await recordProfilePicture(
    pageEnv.DB,
    "user:kilo:stranger",
    "https://avatars.example/stranger.png",
  );

  const res = await worker.fetch(
    new Request(new URL(`/api/pages/${page_id}/comment-author-pictures`, pagesOrigin), {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        principals: ["user:kilo:commenter", "user:kilo:stranger", "user:kilo:nobody"],
      }),
    }),
    pageEnv,
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), {
    pictures: { "user:kilo:commenter": "https://avatars.example/commenter.png" },
  });
});

test("Kilo browser handoff preserves optional page_limit on the server session and identity", async (t) => {
  const { env, kilo } = await fixture(t);
  kilo.signIn({ ...user, pageLimit: 1200 });
  const started = await begin(env);
  const done = await callback(env, await throughKilo(started.enter), started.cookie);
  assert.equal(done.status, 303);
  const session = await sessionOf(env, done);
  assert.equal(session?.entitledPageLimit, 1200);
  const sessionCookie = setCookie(done, SESSION_COOKIE);
  const identity = await authenticate(request("/whoami", { cookie: sessionCookie }), env);
  assert.equal(identity.entitledPageLimit, 1200);
});
