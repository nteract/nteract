// A deployment whose STS grant no longer supplies the shared Kilo exchange
// secret. Nothing else changes: the gateway boots, a browser signs in, an
// agent token is exchanged and member search runs, and every Kilo call is
// proved with an STS service token instead. Sibling test: a deployment that
// still holds the secret and sets no scoped flag keeps using it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SERVER_SESSION_COOKIE } from "@nteract/session";
import { startLocalKiloHandoff } from "../scripts/fixtures/local-kilo-handoff.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { authenticate } from "./auth.ts";
import worker from "./index.ts";
import { kiloClient } from "./kilo-config.ts";
import { withPagesSecrets } from "./sts-secrets.ts";

const origin = "http://127.0.0.1:9481";
const audience = "pages-scoped-test";
const KEYRING = JSON.stringify({ active: "k1", keys: { k1: "s".repeat(32) } });
const SERVICE_TOKEN = "local.scoped.service.token";
const org = Object.freeze({ id: "org-scoped-1", name: "Scoped Guild" });
// Distinctive, so a call that carried it instead of the service token is found.
const RETIRED_SECRET = "retired-exchange-secret-0123456789";
const person = {
  id: "scoped-person",
  name: "Scoped Person",
  organizations: [{ ...org, role: "member" }],
};

/** A stand-in for the STS `SecretsBroker` binding: one bundle, and one issued
 * token per request, recorded. */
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
      return {
        status: "ok",
        tokens: tokens.map((token) => ({ ...token, status: "issued", token: SERVICE_TOKEN })),
      };
    },
  };
}

/** The fake Kilo and the deployment that signs in through it. `secrets` is
 * what the STS grant holds; `env` is the Worker's own configuration. */
async function deployment(t, { secrets, env = {} }) {
  const kilo = await startLocalKiloHandoff({
    deployments: { [audience]: origin },
    secret: RETIRED_SECRET,
    memberSearch: true,
    serviceTokens: [SERVICE_TOKEN],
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
  /** The browser's sign-in through Kilo, answered with its session cookie. */
  const signIn = async () => {
    const started = await call("/api/auth/login?return_to=%2F");
    assert.equal(started.status, 302);
    const binding = started.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-pages_kilo_handoff="))
      .split(";", 1)[0];
    const atKilo = await fetch(started.headers.get("location"), { redirect: "manual" });
    assert.equal(atKilo.status, 302);
    const done = await call(atKilo.headers.get("location"), { headers: { cookie: binding } });
    assert.equal(done.status, 303);
    return {
      enter: new URL(started.headers.get("location")),
      session: done.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${SERVER_SESSION_COOKIE}=`))
        .split(";", 1)[0],
    };
  };
  return { kilo, sts, env: configured, at, call, signIn };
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
  assert.equal(kilo.exchanges()[0].authorization, `Bearer ${SERVICE_TOKEN}`);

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
  assert.equal(kilo.memberCalls().at(-1).authorization, `Bearer ${SERVICE_TOKEN}`);

  const token = kilo.mintToken(person, { audience });
  const agent = await authenticate(
    at("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` } }),
    secured,
  );
  assert.equal(agent.principal, "user:kilo:scoped-person");
  assert.equal(agent.credentialKind, "kilo-token");

  // Every call named the deployment with the scope Kilo admits, and none
  // carried the retired secret.
  assert.deepEqual(
    [...new Set(sts.mints.map(({ audience: who, scope }) => `${who} ${scope}`))].sort(),
    ["web web:pages-auth.exchange", "web web:pages-auth.organization-members.read"],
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
