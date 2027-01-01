// A deployment whose STS grant no longer supplies the shared Kilo exchange
// secret. Nothing else changes: the gateway boots, a browser signs in, an
// agent token is exchanged and member search runs, and every Kilo call is
// proved with an STS service token minted for the scope that call needs.
// Sibling test: a deployment that still holds the secret and sets no scoped
// flag keeps using it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serverSessionCookieName } from "@nteract/session";
import { startLocalKiloHandoff } from "../scripts/fixtures/local-kilo-handoff.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { authenticate } from "./auth.ts";
import worker from "./index.ts";
import { kiloClient } from "./kilo-config.ts";
import { withPagesSecrets } from "./sts-secrets.ts";

const origin = "http://127.0.0.1:9481";
// The cookie name a local server at this origin uses.
const SESSION_COOKIE = serverSessionCookieName({
  NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
});
const audience = "pages-scoped-test";
const KEYRING = JSON.stringify({ active: "k1", keys: { k1: "s".repeat(32) } });
const EXCHANGE_SCOPE = "web:pages-auth.exchange";
const MEMBERS_SCOPE = "web:pages-auth.organization-members.read";
// One bearer per scope, so a call made with the other scope's token is found.
const SERVICE_TOKENS = Object.freeze({
  [EXCHANGE_SCOPE]: "scoped-exchange-bearer",
  [MEMBERS_SCOPE]: "scoped-directory-bearer",
});
const org = Object.freeze({ id: "org-scoped-1", name: "Scoped Guild" });
// Distinctive, so a call that carried it instead of a service token is found.
const RETIRED_SECRET = "retired-exchange-secret-0123456789";
const person = {
  id: "scoped-person",
  name: "Scoped Person",
  organizations: [{ ...org, role: "member" }],
};

/** A stand-in for the STS `SecretsBroker` binding: one bundle, and the token
 * bound to each requested scope, recorded. */
function broker(secrets) {
  const mints = [];
  return {
    mints,
    async getBundle() {
      return {
        status: "ok",
        stale: false,
        secrets: Object.fromEntries(
          Object.entries(secrets).map(([name, value]) => [name, { value }]),
        ),
      };
    },
    async mintTokens({ tokens }) {
      mints.push(...tokens);
      if (tokens.some(({ audience: who, scope }) => who !== "web" || !SERVICE_TOKENS[scope]))
        return { status: "denied", reason: "scope_not_granted" };
      return {
        status: "ok",
        tokens: tokens.map((token) => ({
          ...token,
          status: "issued",
          token: SERVICE_TOKENS[token.scope],
        })),
      };
    },
  };
}

/** The fake Kilo and the deployment that signs in through it. `secrets` is
 * what the STS grant holds; `env` is the Worker's own configuration. `env` is
 * live: a test may change it between requests, as an operator would. */
async function deployment(t, { secrets, env = {} }) {
  const kilo = await startLocalKiloHandoff({
    deployments: { [audience]: origin },
    secret: RETIRED_SECRET,
    memberSearch: true,
    serviceTokens: Object.entries(SERVICE_TOKENS).map(([scope, token]) => ({ token, scope })),
  });
  t.after(() => kilo.close());
  kilo.signIn(person);
  kilo.members(org.id, [{ id: "teammate-1", name: "Tess Teammate" }]);
  const sts = broker({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING, ...secrets });
  const configured = {
    DB: sqliteD1(t).open(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://issuer.example",
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "pages",
    PAGES_KILO_APP_URL: kilo.origin,
    PAGES_KILO_AUDIENCE: audience,
    STS: sts,
    ...env,
  };
  for (const method of ["info", "warn", "error", "log"]) t.mock.method(console, method, () => {});
  const at = (path, init) => new Request(new URL(path, origin), init);
  const call = (path, init) => worker.fetch(at(path, init), configured, { waitUntil() {} });
  /** A browser that starts a sign-in and reaches Kilo's callback, without
   * finishing it yet. */
  const begin = async () => {
    const started = await call("/api/auth/login?return_to=%2F");
    assert.equal(started.status, 302);
    const binding = started.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-pages_kilo_handoff="))
      .split(";", 1)[0];
    const atKilo = await fetch(started.headers.get("location"), { redirect: "manual" });
    assert.equal(atKilo.status, 302);
    return {
      enter: new URL(started.headers.get("location")),
      callback: atKilo.headers.get("location"),
      binding,
    };
  };
  const finish = ({ callback, binding }) => call(callback, { headers: { cookie: binding } });
  /** The browser's sign-in through Kilo, answered with its session cookie. */
  const signIn = async () => {
    const started = await begin();
    const done = await finish(started);
    assert.equal(done.status, 303);
    return {
      enter: started.enter,
      session: done.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${SESSION_COOKIE}=`))
        .split(";", 1)[0],
    };
  };
  return { kilo, sts, env: configured, at, call, begin, finish, signIn };
}

test("a deployment without the Kilo exchange secret serves health, signs in, exchanges agent tokens and searches members", async (t) => {
  const { kilo, sts, env, at, call, signIn } = await deployment(t, { secrets: {} });

  const health = await call("/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  // STS is authoritative: the grant has no secret, so the deployment has
  // none, and every Kilo call is scoped even with both flags unset.
  const secured = await withPagesSecrets(env);
  assert.equal(Object.hasOwn(secured, "PAGES_KILO_EXCHANGE_SECRET"), false);
  assert.equal(kiloClient(secured).exchange, "scoped");

  const signedIn = await signIn();
  assert.match(signedIn.enter.searchParams.get("state"), /^s1_[A-Za-z0-9_-]{43}$/);
  assert.ok(signedIn.enter.searchParams.get("challenge"));
  assert.equal(kilo.exchanges()[0].authorization, `Bearer ${SERVICE_TOKENS[EXCHANGE_SCOPE]}`);

  const found = await call("/api/organization-members", {
    method: "POST",
    headers: { cookie: signedIn.session, origin, "content-type": "application/json" },
    body: JSON.stringify({ organization_id: org.id, query: "tes" }),
  });
  const body = await found.json();
  assert.equal(found.status, 200, JSON.stringify(body));
  assert.deepEqual(
    body.members.map(({ name }) => name),
    ["Tess Teammate"],
  );
  assert.equal(kilo.memberCalls().at(-1).authorization, `Bearer ${SERVICE_TOKENS[MEMBERS_SCOPE]}`);

  const token = kilo.mintToken(person, { audience });
  const agent = await authenticate(
    at("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` } }),
    secured,
  );
  assert.equal(agent.principal, "user:kilo:scoped-person");
  assert.equal(agent.credentialKind, "kilo-token");

  // Each call named the deployment with the one scope Kilo admits for it, and
  // none carried the retired secret.
  assert.deepEqual(
    [...new Set(sts.mints.map(({ audience: who, scope }) => `${who} ${scope}`))].sort(),
    [`web ${EXCHANGE_SCOPE}`, `web ${MEMBERS_SCOPE}`],
  );
  for (const exchange of kilo.exchanges())
    assert.equal(exchange.authorization.includes(RETIRED_SECRET), false);
  for (const search of kilo.memberCalls())
    assert.equal(search.authorization.includes(RETIRED_SECRET), false);
});

test("a deployment that still holds the shared secret and sets no scoped flag keeps using it", async (t) => {
  const { kilo, sts, env, call, signIn } = await deployment(t, {
    secrets: { PAGES_KILO_EXCHANGE_SECRET: RETIRED_SECRET },
  });

  const secured = await withPagesSecrets(env);
  assert.equal(kiloClient(secured).exchange, "secret");

  const signedIn = await signIn();
  assert.match(signedIn.enter.searchParams.get("state"), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(signedIn.enter.searchParams.has("challenge"), false);
  assert.equal(kilo.exchanges()[0].authorization, `Bearer ${RETIRED_SECRET}`);

  const found = await call("/api/organization-members", {
    method: "POST",
    headers: { cookie: signedIn.session, origin, "content-type": "application/json" },
    body: JSON.stringify({ organization_id: org.id, query: "tes" }),
  });
  assert.equal(found.status, 200, JSON.stringify(await found.json()));
  assert.equal(kilo.memberCalls().at(-1).authorization, `Bearer ${RETIRED_SECRET}`);
  // No flag and a usable secret: this deployment minted nothing.
  assert.deepEqual(sts.mints, []);
});

test("a scoped callback finishes on an isolate whose bundle still lists the legacy secret", async (t) => {
  const { kilo, env, begin, finish } = await deployment(t, { secrets: {} });
  const started = await begin();
  assert.match(started.enter.searchParams.get("state"), /^s1_/);

  // A rolling retirement leaves an isolate reading a bundle that still carries
  // the secret for up to five minutes. That isolate would start a new sign-in
  // on the secret, but this handoff is already scoped by its state, its
  // browser binding and the challenge Kilo recorded, so it finishes scoped.
  env.STS = broker({
    NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
    PAGES_KILO_EXCHANGE_SECRET: RETIRED_SECRET,
  });
  assert.equal(kiloClient(await withPagesSecrets(env)).exchange, "secret");

  const done = await finish(started);
  assert.equal(done.status, 303);
  assert.equal(kilo.exchanges().at(-1).authorization, `Bearer ${SERVICE_TOKENS[EXCHANGE_SCOPE]}`);
});

test("a legacy sign-in already at Kilo finishes after scoped sign-in is turned on, and stops once the secret is retired", async (t) => {
  const { kilo, env, begin, finish } = await deployment(t, {
    secrets: { PAGES_KILO_EXCHANGE_SECRET: RETIRED_SECRET },
  });
  const first = await begin();
  const second = await begin();
  assert.match(first.enter.searchParams.get("state"), /^[A-Za-z0-9_-]{43}$/);

  // The operator turns scoped sign-in on while both people are at Kilo.
  env.PAGES_KILO_SCOPED_EXCHANGE = "true";
  const finished = await finish(first);
  assert.equal(finished.status, 303);
  assert.equal(kilo.exchanges().at(-1).authorization, `Bearer ${RETIRED_SECRET}`);
  // New sign-ins follow the flag.
  assert.match((await begin()).enter.searchParams.get("state"), /^s1_/);

  // Once the grant retires the secret, a legacy callback has no credential
  // left and is refused before Kilo is asked. A fresh binding reads its own
  // bundle, as the next isolate would.
  env.STS = broker({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING });
  const exchanges = kilo.exchanges().length;
  assert.equal((await finish(second)).status, 400);
  assert.equal(kilo.exchanges().length, exchanges);
});
