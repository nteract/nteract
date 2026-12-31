import assert from "node:assert/strict";
import { test } from "node:test";
import { secretHash, serverSessionCookieName } from "@nteract/session";
import { startLocalKiloHandoff } from "../scripts/fixtures/local-kilo-handoff.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { forgetServerAppSession } from "./session-memo.ts";
import worker from "./index.ts";
import { browserAccountMenu } from "./browser-account.ts";
import { authenticate } from "./auth.ts";
import { KILO_MEMBERSHIP_SECONDS } from "./kilo-config.ts";
import { kiloOrganizations, MAX_ORGANIZATIONS } from "./kilo-exchange.ts";
import { handleKiloSignIn } from "./kilo-handoff.ts";
import {
  CACHE_MS,
  earlyEvidence,
  membershipRecord,
  organizationLeases,
  organizationProof,
  recordOrganizationMemberships,
  resetMembershipCache,
} from "./organization-memberships.ts";
import { exchangeAuthorizationCode, issueAuthorizationCode } from "./oauth-store.ts";
import { invitationMatches } from "./sharing.ts";

const origin = "http://127.0.0.1:9477";
// The cookie name a local server at this origin uses.
const SESSION_COOKIE = serverSessionCookieName({
  NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
});
const audience = "pages-test";
const secret = "kilo-exchange-fixture-secret-0123456789";
// Distinctive, so a log line that carried one would be found.
const sentinel = Object.freeze({ id: "org-sentinel-7f3a", name: "Sentinel Works 7f3a" });
const second = Object.freeze({ id: "org-second-91c2", name: "Second Guild 91c2" });
let people = 0;
const person = (organizations = [sentinel]) => ({
  id: `member-${++people}`,
  name: "Example Member",
  organizations: organizations.map((entry) => ({ ...entry, role: "member" })),
});
const principalOf = (account) => `user:kilo:${encodeURIComponent(account.id)}`;

async function fixture(t) {
  const kilo = await startLocalKiloHandoff({ deployments: { [audience]: origin }, secret });
  const env = {
    DB: sqliteD1(t).open(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_OIDC_ISSUER: "https://issuer.example",
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "pages",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "kilo-session-fixture-secret-".repeat(3),
    PAGES_KILO_APP_URL: kilo.origin,
    PAGES_KILO_AUDIENCE: audience,
    PAGES_KILO_EXCHANGE_SECRET: secret,
  };
  const lines = [];
  for (const method of ["info", "warn", "error", "log"])
    t.mock.method(console, method, (...args) =>
      lines.push(
        args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
      ),
    );
  t.after(() => kilo.close());
  resetMembershipCache();
  return { env, kilo, lines };
}

const request = (path, headers = {}) => new Request(new URL(path, origin), { headers });
const setCookie = (response, name) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";", 1)[0];

/** A browser sign-in through the fake Kilo; returns the session cookie. */
async function browserSignIn(env, kilo, account) {
  kilo.signIn(account);
  const started = await handleKiloSignIn(request("/api/auth/login"), env);
  const binding = setCookie(started, "__Host-pages_kilo_handoff");
  const atKilo = await fetch(started.headers.get("location"), { redirect: "manual" });
  const done = await handleKiloSignIn(
    request(atKilo.headers.get("location"), { cookie: binding }),
    env,
  );
  assert.equal(done.status, 303);
  return setCookie(done, SESSION_COOKIE);
}

/** A Pages OAuth access token whose consent snapshot names `account`. */
async function oauthToken(env, account) {
  const verifier = "v".repeat(43);
  const redirectUri = "https://chatgpt.com/connector_platform/oauth_redirect";
  const clientId = "https://chatgpt.com/oauth/client.json";
  const resource = `${origin}/mcp`;
  const { code } = await issueAuthorizationCode(env, {
    clientId,
    redirectUri,
    resource,
    scope: "pages:read pages:write",
    codeChallenge: await secretHash(verifier),
    identity: {
      principal: principalOf(account),
      namespace: "user:kilo",
      displayName: account.name,
    },
  });
  return (
    await exchangeAuthorizationCode(env, {
      code,
      clientId,
      redirectUri,
      resource,
      codeVerifier: verifier,
    })
  ).access_token;
}

const bearer = (token) => request("/mcp", { authorization: `Bearer ${token}` });
const named = (identity) => (identity.organizations ?? []).map(({ id, name }) => ({ id, name }));

test("Kilo's organizations are kept by id and name, in order, and never fail a sign-in", () => {
  assert.deepEqual(
    kiloOrganizations([
      { id: "a", name: " Alpha ", role: "owner" },
      { id: "b", name: "" },
      { id: "c" },
      { id: "a", name: "Again" },
      { id: " padded" },
      { id: "" },
      { id: 7, name: "Number" },
      null,
      "text",
      { id: "x".repeat(256) },
      { id: "x".repeat(255), name: "n".repeat(250) },
    ]),
    [
      { id: "a", name: "Alpha" },
      { id: "b", name: "b" },
      { id: "c", name: "c" },
      { id: "x".repeat(255), name: "n".repeat(200) },
    ],
  );
  for (const absent of [undefined, null, {}, "orgs", 3, { 0: { id: "a" } }])
    assert.deepEqual(kiloOrganizations(absent), []);
  const many = Array.from({ length: 60 }, (_, index) => ({ id: `org-${index}`, name: "N" }));
  const kept = kiloOrganizations([{ id: "" }, ...many]);
  assert.equal(kept.length, MAX_ORGANIZATIONS);
  assert.deepEqual(
    kept.map(({ id }) => id),
    many.slice(0, MAX_ORGANIZATIONS).map(({ id }) => id),
  );
});

test("an exchange answer with a missing or malformed organizations list still signs in", async (t) => {
  const { env, kilo } = await fixture(t);
  for (const organizations of [undefined, null, "none", [{ id: 4 }]]) {
    const account = person([]);
    kilo.respond((req, res) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ user: { id: account.id, name: account.name }, organizations })),
    );
    const cookie = await browserSignIn(env, kilo, account);
    const identity = await authenticate(request("/", { cookie }), env);
    assert.equal(identity.principal, principalOf(account));
    assert.equal(identity.organizations, undefined);
    assert.deepEqual((await membershipRecord(env, identity.principal)).organizations, []);
  }
});

test("the evidence record is replaced only by a report sent later", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:fenced";
  const at = Date.now();
  await recordOrganizationMemberships(env, principal, [sentinel], at);
  // A slow exchange sent earlier lands later: it changes nothing.
  await recordOrganizationMemberships(env, principal, [], at - 60_000);
  assert.deepEqual(await membershipRecord(env, principal), {
    organizations: [sentinel],
    verifiedAtMs: at,
  });
  // Another isolate's newer report wins over this isolate's older answer.
  await env.DB.prepare(
    "UPDATE pages_organization_memberships SET organizations = ?, verified_at_ms = ?",
  )
    .bind(JSON.stringify([second]), at + 120_000)
    .run();
  await recordOrganizationMemberships(env, principal, [], at + 60_000);
  assert.deepEqual((await membershipRecord(env, principal)).organizations, [second]);
  // A later report with other organizations always lands.
  await recordOrganizationMemberships(env, principal, [sentinel, second], at + 180_000);
  assert.deepEqual(await membershipRecord(env, principal), {
    organizations: [sentinel, second],
    verifiedAtMs: at + 180_000,
  });
});

const columnsOf = async (env, table) =>
  (await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()).results
    .map(({ name }) => name)
    .sort();
const versionsOf = async (env, table) =>
  (await env.DB.prepare(`SELECT version FROM ${table} ORDER BY version`).all()).results.map(
    ({ version }) => version,
  );
const EVIDENCE_COLUMNS = [
  "capabilities",
  "directory_credential",
  "organizations",
  "principal",
  "provider",
  "verified_at_ms",
];
const LEGACY_COLUMNS = ["organizations", "principal", "verified_at_ms"];

test("a fresh database gets the organization memberships table beside the legacy one", async (t) => {
  const { env } = await fixture(t);
  const at = Date.now();
  await recordOrganizationMemberships(env, "user:kilo:fresh", [sentinel], at);
  assert.deepEqual(await versionsOf(env, "pages_organization_schema"), [1, 2]);
  assert.deepEqual(await columnsOf(env, "pages_organization_memberships"), EVIDENCE_COLUMNS);
  // The legacy table, in its last shape, so the copy always has a source.
  assert.deepEqual(await versionsOf(env, "kilo_membership_schema"), [1, 2]);
  assert.deepEqual(await columnsOf(env, "kilo_memberships"), LEGACY_COLUMNS);
  assert.deepEqual(await membershipRecord(env, "user:kilo:fresh"), {
    organizations: [sentinel],
    verifiedAtMs: at,
  });
  const row = await env.DB.prepare(
    "SELECT provider FROM pages_organization_memberships WHERE principal = ?",
  )
    .bind("user:kilo:fresh")
    .first();
  assert.equal(row.provider, "kilo");
});

/** `pages_organization_memberships` as the build before this one leaves it. */
async function legacyDatabase(env, rows) {
  for (const sql of [
    `CREATE TABLE kilo_membership_schema (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`,
    `CREATE TABLE kilo_memberships (
      principal TEXT PRIMARY KEY,
      organizations TEXT NOT NULL,
      verified_at_ms INTEGER NOT NULL
    )`,
    `INSERT INTO kilo_membership_schema VALUES (1, 'memberships', '2026-11-11T00:00:00.000Z')`,
    `INSERT INTO kilo_membership_schema VALUES (2, 'memberships_by_millisecond', '2026-11-12T00:00:00.000Z')`,
  ])
    await env.DB.prepare(sql).run();
  for (const [principal, organizations, at] of rows)
    await env.DB.prepare("INSERT INTO kilo_memberships VALUES (?, ?, ?)")
      .bind(principal, JSON.stringify(organizations), at)
      .run();
}

test("evidence in the legacy table keeps counting after the deploy, and the copy runs once", async (t) => {
  const { env } = await fixture(t);
  const at = Date.now() - 60_000;
  await legacyDatabase(env, [
    ["user:kilo:carried", [sentinel], at],
    ["user:kilo:empty", [], at],
  ]);
  const carried = {
    principal: "user:kilo:carried",
    namespace: "user:kilo",
    expiresAt: at + 3_600_000,
  };
  assert.deepEqual(await membershipRecord(env, "user:kilo:carried"), {
    organizations: [sentinel],
    verifiedAtMs: at,
  });
  assert.deepEqual(
    (await organizationLeases(env, carried)).map(({ id }) => id),
    [sentinel.id],
    "a person holds their organization across the deploy",
  );
  assert.deepEqual(await membershipRecord(env, "user:kilo:empty"), {
    organizations: [],
    verifiedAtMs: at,
  });
  assert.deepEqual(await versionsOf(env, "pages_organization_schema"), [1, 2]);
  assert.deepEqual(await versionsOf(env, "kilo_membership_schema"), [1, 2]);
  // An older build still running writes the legacy table only; this build's
  // newer evidence isn't replaced by the copy running again elsewhere.
  await recordOrganizationMemberships(env, "user:kilo:carried", [second], at + 1000);
  await env.DB.prepare("UPDATE kilo_memberships SET organizations = ? WHERE principal = ?")
    .bind(JSON.stringify([]), "user:kilo:carried")
    .run();
  const again = await otherIsolate();
  await again.recordOrganizationMemberships(env, "user:kilo:other", [], at + 2000);
  assert.deepEqual((await again.membershipRecord(env, "user:kilo:carried")).organizations, [
    second,
  ]);
  assert.deepEqual(await stored(env, "user:kilo:carried"), [second]);
});

test("a database that ran only the seconds table drops its rows and takes millisecond evidence", async (t) => {
  const { env } = await fixture(t);
  // The first legacy migration as it shipped, with one row written under it.
  for (const sql of [
    `CREATE TABLE kilo_membership_schema (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`,
    `CREATE TABLE kilo_memberships (
      principal TEXT PRIMARY KEY,
      organizations TEXT NOT NULL,
      verified_at INTEGER NOT NULL
    )`,
    `INSERT INTO kilo_membership_schema VALUES (1, 'memberships', '2026-11-11T00:00:00.000Z')`,
  ])
    await env.DB.prepare(sql).run();
  await env.DB.prepare("INSERT INTO kilo_memberships VALUES (?, ?, ?)")
    .bind("user:kilo:upgraded", JSON.stringify([second]), Math.floor(Date.now() / 1000))
    .run();
  assert.equal(
    await membershipRecord(env, "user:kilo:upgraded"),
    null,
    "a seconds row is not evidence",
  );
  assert.deepEqual(await versionsOf(env, "kilo_membership_schema"), [1, 2]);
  assert.deepEqual(await columnsOf(env, "kilo_memberships"), LEGACY_COLUMNS);
  assert.deepEqual(await columnsOf(env, "pages_organization_memberships"), EVIDENCE_COLUMNS);
  const at = Date.now();
  await recordOrganizationMemberships(env, "user:kilo:upgraded", [sentinel], at);
  assert.deepEqual(await membershipRecord(env, "user:kilo:upgraded"), {
    organizations: [sentinel],
    verifiedAtMs: at,
  });
});

test("the capabilities column joins a table an earlier build made, and that build's writes still land", async (t) => {
  const { env } = await fixture(t);
  const at = Date.now() - 60_000;
  // The table as the build before this one leaves it: version 1 only.
  await legacyDatabase(env, []);
  for (const sql of [
    `CREATE TABLE pages_organization_schema (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`,
    `CREATE TABLE pages_organization_memberships (
      principal TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      organizations TEXT NOT NULL,
      verified_at_ms INTEGER NOT NULL,
      directory_credential TEXT
    )`,
    `INSERT INTO pages_organization_schema VALUES (1, 'organization_memberships', '2026-11-20T00:00:00.000Z')`,
  ])
    await env.DB.prepare(sql).run();
  await env.DB.prepare(
    "INSERT INTO pages_organization_memberships VALUES ('user:kilo:earlier', 'kilo', ?, ?, 'proof')",
  )
    .bind(JSON.stringify([sentinel]), at)
    .run();
  assert.deepEqual(await membershipRecord(env, "user:kilo:earlier"), {
    organizations: [sentinel],
    verifiedAtMs: at,
  });
  assert.deepEqual(await versionsOf(env, "pages_organization_schema"), [1, 2]);
  assert.deepEqual(await columnsOf(env, "pages_organization_memberships"), EVIDENCE_COLUMNS);
  const read = () =>
    env.DB.prepare("SELECT capabilities FROM pages_organization_memberships WHERE principal = ?")
      .bind("user:kilo:earlier")
      .first();
  assert.equal((await read()).capabilities, "[]", "an earlier row advertises nothing");
  // The earlier build's own insert, which names no capabilities, still runs.
  await env.DB.prepare(
    `INSERT INTO pages_organization_memberships
      (principal, provider, organizations, verified_at_ms, directory_credential)
    VALUES ('user:kilo:beside', 'kilo', '[]', ?, NULL)`,
  )
    .bind(at)
    .run();
  const beside = await env.DB.prepare(
    "SELECT capabilities FROM pages_organization_memberships WHERE principal = 'user:kilo:beside'",
  ).first();
  assert.equal(beside.capabilities, "[]");
  // Running the migrations again changes nothing.
  const again = await otherIsolate();
  await again.recordOrganizationMemberships(env, "user:kilo:earlier", [sentinel], at + 1000, "p", [
    "member_search",
  ]);
  assert.deepEqual(await versionsOf(env, "pages_organization_schema"), [1, 2]);
  assert.equal((await read()).capabilities, '["member_search"]');
});

const advertised = async (env, principal) =>
  JSON.parse(
    (
      await env.DB.prepare(
        "SELECT capabilities FROM pages_organization_memberships WHERE principal = ?",
      )
        .bind(principal)
        .first()
    ).capabilities,
  );

test("capabilities follow the newest exchange, unknown names drop, and a tie never turns one on", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:capable";
  const at = Date.now();
  await recordOrganizationMemberships(env, principal, [sentinel], at, null, [
    "future_thing",
    "member_search",
    "member_search",
    7,
  ]);
  assert.deepEqual(await advertised(env, principal), ["member_search"]);
  // An older exchange changes nothing.
  await recordOrganizationMemberships(env, principal, [sentinel], at - 1, null, []);
  assert.deepEqual(await advertised(env, principal), ["member_search"]);
  // The same answer in the same millisecond keeps it; a different one clears it.
  await recordOrganizationMemberships(env, principal, [sentinel], at, null, ["member_search"]);
  assert.deepEqual(await advertised(env, principal), ["member_search"]);
  await recordOrganizationMemberships(env, principal, [sentinel], at, null, []);
  assert.deepEqual(await advertised(env, principal), []);
  await recordOrganizationMemberships(env, principal, [sentinel], at, null, ["member_search"]);
  assert.deepEqual(await advertised(env, principal), [], "a tie never turns it back on");
  // A newer exchange replaces it either way.
  await recordOrganizationMemberships(env, principal, [sentinel], at + 1, null, ["member_search"]);
  assert.deepEqual(await advertised(env, principal), ["member_search"]);
  await recordOrganizationMemberships(env, principal, [sentinel], at + 2);
  assert.deepEqual(await advertised(env, principal), []);
});

test("a row another directory wrote is not evidence here", async (t) => {
  const { env } = await fixture(t);
  const at = Date.now();
  await recordOrganizationMemberships(env, "user:kilo:elsewhere", [sentinel], at);
  await env.DB.prepare(
    "UPDATE pages_organization_memberships SET provider = 'other' WHERE principal = ?",
  )
    .bind("user:kilo:elsewhere")
    .run();
  const fresh = await otherIsolate();
  assert.equal(await fresh.membershipRecord(env, "user:kilo:elsewhere"), null);
});

/** A second isolate: its own copy of the module, so its own cache. */
const otherIsolate = () => import(`./organization-memberships.ts?isolate=${Math.random()}`);
const stored = async (env, principal) => {
  const row = await env.DB.prepare(
    "SELECT organizations FROM pages_organization_memberships WHERE principal = ?",
  )
    .bind(principal)
    .first();
  return JSON.parse(row.organizations);
};

test("a newer exchange's empty answer wins over another isolate's listing, whatever this isolate cached", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:interleaved";
  const a = await otherIsolate();
  const b = await otherIsolate();
  const at = Date.now();
  // A caches an empty set; B records an exchange that lists the organization.
  await a.recordOrganizationMemberships(env, principal, [], at);
  assert.deepEqual((await a.membershipRecord(env, principal)).organizations, []);
  await b.recordOrganizationMemberships(env, principal, [sentinel], at + 1000);
  // A newer exchange reaches A and lists none: it must be written.
  await a.recordOrganizationMemberships(env, principal, [], at + 2000);
  assert.deepEqual(await stored(env, principal), []);
  a.resetMembershipCache();
  assert.deepEqual((await a.membershipRecord(env, principal)).organizations, []);
  // An exchange sent between the two but delivered last changes nothing.
  await b.recordOrganizationMemberships(env, principal, [sentinel], at + 1500);
  b.resetMembershipCache();
  assert.deepEqual((await b.membershipRecord(env, principal)).organizations, []);
});

test("the fence orders exchanges by the millisecond, and a tie never adds an organization", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:subsecond";
  const second0 = Math.floor(Date.now() / 1000) * 1000;
  await recordOrganizationMemberships(env, principal, [sentinel], second0 + 100);
  await recordOrganizationMemberships(env, principal, [], second0 + 800);
  assert.deepEqual(await stored(env, principal), [], "a later answer in the same second wins");
  const tie = second0 + 5000;
  await recordOrganizationMemberships(env, principal, [sentinel, second], tie);
  await recordOrganizationMemberships(env, principal, [sentinel, second], tie);
  assert.deepEqual(
    await stored(env, principal),
    [sentinel, second],
    "the same answer written twice changes nothing",
  );
  await recordOrganizationMemberships(
    env,
    principal,
    [second, { id: "org-third", name: "Third" }],
    tie,
  );
  assert.deepEqual(await stored(env, principal), [], "two answers in one millisecond: none");
  resetMembershipCache();
  assert.deepEqual(await membershipRecord(env, principal), {
    organizations: [],
    verifiedAtMs: tie,
  });
  await recordOrganizationMemberships(env, principal, [second], tie + 1);
  assert.deepEqual(await stored(env, principal), [second], "the next exchange sets it again");
});

test("one answer is stored as one text, whatever its key order; another order is another answer", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:serialized";
  const at = Date.now();
  await recordOrganizationMemberships(env, principal, [sentinel, second], at);
  // Kilo's entries carry other keys, in any order. Only id then name is kept.
  await recordOrganizationMemberships(
    env,
    principal,
    [
      { role: "owner", name: sentinel.name, id: sentinel.id },
      { name: second.name, id: second.id },
    ],
    at,
  );
  assert.deepEqual(await stored(env, principal), [sentinel, second], "the same text: no change");
  await recordOrganizationMemberships(env, principal, [second, sentinel], at);
  assert.deepEqual(
    await stored(env, principal),
    [],
    "the same organizations in another order differ, and a differing tie holds none",
  );
});

test("a stored value the reader can't use counts as no organizations on a tie, and a later answer replaces it", async (t) => {
  const { env } = await fixture(t);
  const unusable = {
    "not JSON": "[{not json",
    "a JSON object": JSON.stringify({ id: sentinel.id, name: sentinel.name }),
    "an array holding a non-object": JSON.stringify([sentinel, sentinel.id]),
    "an array holding an entry without a string id": JSON.stringify([sentinel, { id: 7 }]),
  };
  const at = Date.now();
  for (const [label, value] of Object.entries(unusable)) {
    const principal = `user:kilo:${encodeURIComponent(label)}`;
    const corrupt = () =>
      env.DB.prepare(
        "UPDATE pages_organization_memberships SET organizations = ? WHERE principal = ?",
      )
        .bind(value, principal)
        .run();
    await recordOrganizationMemberships(env, principal, [sentinel], at);
    await corrupt();
    assert.equal(await membershipRecord(env, principal), null, `${label}: the reader skips it`);
    // The answer lists the organization the unusable value names, but its
    // text differs from the stored text, so the tie holds none.
    await recordOrganizationMemberships(env, principal, [sentinel], at);
    assert.deepEqual(
      await membershipRecord(env, principal),
      { organizations: [], verifiedAtMs: at },
      `${label}: a tie drops every organization and doesn't throw`,
    );
    await corrupt();
    await recordOrganizationMemberships(env, principal, [sentinel], at + 1);
    assert.deepEqual(
      await membershipRecord(env, principal),
      { organizations: [sentinel], verifiedAtMs: at + 1 },
      `${label}: a later answer replaces it`,
    );
  }
});

test("every exchange writes, even with an unchanged answer", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:rewrites";
  const writes = t.mock.method(env.DB, "prepare");
  const inserts = () =>
    writes.mock.calls.filter(({ arguments: [sql] }) =>
      sql.startsWith("INSERT INTO pages_organization_memberships "),
    ).length;
  const at = Date.now();
  for (const offset of [0, 1000, 2000])
    await recordOrganizationMemberships(env, principal, [sentinel], at + offset);
  assert.equal(inserts(), 3);
});

test("a leased agent token writes its exchange's evidence once, not once per request", async (t) => {
  const { env, kilo } = await fixture(t);
  const writes = t.mock.method(env.DB, "prepare");
  const inserts = () =>
    writes.mock.calls.filter(({ arguments: [sql] }) =>
      sql.startsWith("INSERT INTO pages_organization_memberships "),
    ).length;
  const account = person([sentinel]);
  const token = kilo.mintToken(account, { audience });
  for (let request = 0; request < 3; request++) await authenticate(bearer(token), env);
  assert.equal(kilo.exchanges().length, 1);
  assert.equal(inserts(), 1);
  await authenticate(bearer(kilo.mintToken(account, { audience, claims: { n: 1 } })), env);
  assert.equal(inserts(), 2, "a new exchange writes again, even with the same answer");
});

/** Makes the next `count` evidence writes fail as an unreachable D1 would,
 * 50 ms after they start so concurrent requests meet them in flight, and
 * counts every evidence write attempted. */
function failEvidenceWrites(t, env, count) {
  const prepare = env.DB.prepare.bind(env.DB);
  let failures = count;
  let attempts = 0;
  t.mock.method(env.DB, "prepare", (sql) => {
    if (!sql.startsWith("INSERT INTO pages_organization_memberships ")) return prepare(sql);
    attempts++;
    if (failures-- > 0)
      return {
        bind: () => ({
          run: () =>
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("D1 is unreachable")), 50),
            ),
        }),
      };
    return prepare(sql);
  });
  return () => attempts;
}

test("a read that overlapped a write in this isolate is not cached", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:overlapped";
  const at = Date.now();
  await recordOrganizationMemberships(env, principal, [sentinel, second], at - 1000);
  resetMembershipCache();
  // The next read takes the row as it is now and returns it only on release,
  // as a D1 read that started before a write and answers after it would.
  const prepare = env.DB.prepare.bind(env.DB);
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let hold = true;
  t.mock.method(env.DB, "prepare", (sql) => {
    const statement = prepare(sql);
    if (!hold || !sql.startsWith("SELECT organizations")) return statement;
    hold = false;
    return {
      bind: (...values) => ({
        first: async () => {
          const row = await statement.bind(...values).first();
          await released;
          return row;
        },
      }),
    };
  });
  const before = membershipRecord(env, principal);
  // Let the read reach D1 before the write starts.
  await new Promise((resolve) => setTimeout(resolve, 10));
  await recordOrganizationMemberships(env, principal, [sentinel], at);
  release();
  assert.deepEqual((await before).organizations, [sentinel, second], "it answers as it read");
  assert.deepEqual(
    await membershipRecord(env, principal),
    { organizations: [sentinel], verifiedAtMs: at },
    "the next read goes to D1, not to what the overlapping read saw",
  );
});

/** Resolves once `ready()` holds, polling on this test's own timer; rejects
 * after `ms` so a request that never gets there fails the test. */
async function until(ready, ms, what) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test("each request on a leased answer writes for itself until one write succeeds", async (t) => {
  const { env, kilo } = await fixture(t);
  const account = person([sentinel]);
  // An older exchange listed an organization the new answer leaves out.
  await recordOrganizationMemberships(env, principalOf(account), [second], Date.now() - 5000);
  // Each evidence write waits for the test to settle it: the first fails, the
  // ones after it run against D1.
  const prepare = env.DB.prepare.bind(env.DB);
  const pending = [];
  let inFlight = 0;
  let mostInFlight = 0;
  t.mock.method(env.DB, "prepare", (sql) => {
    if (!sql.startsWith("INSERT INTO pages_organization_memberships ")) return prepare(sql);
    const statement = prepare(sql);
    return {
      bind: (...values) => ({
        run: async () => {
          const attempt = pending.length;
          let settle;
          const settled = new Promise((resolve) => (settle = resolve));
          pending.push(settle);
          mostInFlight = Math.max(mostInFlight, ++inFlight);
          try {
            await settled;
            if (attempt === 0) throw new Error("D1 is unreachable");
            return await statement.bind(...values).run();
          } finally {
            inFlight--;
          }
        },
      }),
    };
  });
  const token = kilo.mintToken(account, { audience });
  // Either request can reach D1 first. Make the first request own the
  // write that fails before starting the second request on the same lease.
  const first = authenticate(bearer(token), env);
  await until(() => pending.length === 1, 2000, "the first request's write");
  const requests = Promise.allSettled([first, authenticate(bearer(token), env)]);
  // The first write stays pending until the second request has started its
  // own: a request that waited on the first one's write would never get here.
  await until(() => pending.length === 2, 2000, "the second request's own write");
  assert.equal(mostInFlight, 2, "both writes were in flight at once");
  pending[0]();
  pending[1]();
  const [failed, written] = await requests;
  assert.equal(failed.status, "rejected", "the request whose write failed doesn't go on");
  const { status, code, retryable } = failed.reason;
  assert.deepEqual(
    { status, code, retryable },
    { status: 503, code: "sign_in_unavailable", retryable: true },
  );
  assert.equal(written.status, "fulfilled", "the other request's own write succeeded");
  assert.deepEqual(named(written.value), [sentinel]);
  const third = await authenticate(bearer(token), env);
  assert.equal(pending.length, 2, "a request after a successful write writes nothing");
  assert.deepEqual(named(third), [sentinel]);
  assert.equal(kilo.exchanges().length, 1, "every request used the one lease");
});

test("a browser sign-in whose evidence write fails gets a retryable failure page and no session", async (t) => {
  const { env, kilo } = await fixture(t);
  const account = person([sentinel]);
  failEvidenceWrites(t, env, 1);
  kilo.signIn(account);
  const started = await handleKiloSignIn(request("/api/auth/login"), env);
  const binding = setCookie(started, "__Host-pages_kilo_handoff");
  const atKilo = await fetch(started.headers.get("location"), { redirect: "manual" });
  const failed = await handleKiloSignIn(
    request(atKilo.headers.get("location"), { cookie: binding }),
    env,
  );
  assert.equal(failed.status, 503);
  assert.equal(setCookie(failed, SESSION_COOKIE), undefined);
  assert.match(await failed.text(), /Try again/);
  const cookie = await browserSignIn(env, kilo, account);
  const identity = await authenticate(request("/whoami", { cookie }), env);
  assert.deepEqual(named(identity), [sentinel]);
});

test("a browser cookie, a Pages OAuth token and a Kilo agent token carry the same organizations", async (t) => {
  const { env, kilo } = await fixture(t);
  const account = person([sentinel, second]);
  const cookie = await browserSignIn(env, kilo, account);
  const browser = await authenticate(request("/", { cookie }), env);
  const agent = await authenticate(bearer(await oauthToken(env, account)), env);
  const token = await authenticate(bearer(kilo.mintToken(account, { audience })), env);
  for (const identity of [browser, agent, token]) {
    assert.equal(identity.principal, principalOf(account));
    assert.deepEqual(named(identity), [sentinel, second]);
    for (const lease of identity.organizations) {
      assert.equal(lease.namespace, "user:kilo");
      assert.ok(lease.expiresAt <= identity.expiresAt);
    }
  }
  // Kilo was asked once for the sign-in and once for the token; the OAuth
  // identity read the evidence they left.
  assert.equal(kilo.exchanges().length, 2);
});

test("an OAuth agent loses its person's organizations when the evidence ages out, and regains them after a new exchange", async (t) => {
  const { env, kilo } = await fixture(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const account = person([sentinel]);
  // The person's last exchange was nearly eight hours ago.
  const sentAt = clock - KILO_MEMBERSHIP_SECONDS * 1000 + 5000;
  await recordOrganizationMemberships(env, principalOf(account), account.organizations, sentAt);
  const access = await oauthToken(env, account);
  const fresh = await authenticate(bearer(access), env);
  assert.deepEqual(named(fresh), [sentinel]);
  assert.equal(fresh.organizations[0].expiresAt, sentAt + KILO_MEMBERSHIP_SECONDS * 1000);
  clock += 6000;
  const aged = await authenticate(bearer(access), env);
  assert.equal(aged.organizations, undefined);
  assert.deepEqual(await organizationProof(env, aged, [sentinel.id, "org-other"]), {
    [sentinel.id]: "expired",
    "org-other": "missing",
  });
  // The person's agent token exchange renews the evidence for every credential.
  await authenticate(bearer(kilo.mintToken(account, { audience, claims: { n: 1 } })), env);
  const renewed = await authenticate(bearer(access), env);
  assert.deepEqual(named(renewed), [sentinel]);
  // A later exchange that no longer lists it removes it, for every credential
  // within one cache window.
  clock += 1000;
  const left = { ...account, organizations: [] };
  await authenticate(bearer(kilo.mintToken(left, { audience, claims: { n: 2 } })), env);
  clock += CACHE_MS;
  assert.equal((await authenticate(bearer(access), env)).organizations, undefined);
});

test("only a Kilo identity on a deployment that reports organizations holds a lease", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:leases";
  const now = Date.now();
  await recordOrganizationMemberships(env, principal, [sentinel], now);
  const identity = { principal, namespace: "user:kilo", expiresAt: now + 60_000 };
  assert.deepEqual(await organizationLeases(env, identity, now), [
    { ...sentinel, namespace: "user:kilo", expiresAt: now + 60_000 },
  ]);
  for (const [other, otherEnv] of [
    [{ ...identity, namespace: "user:anaconda" }, env],
    [{ ...identity, principal: "user:kilox:leases" }, env],
    [{ ...identity, expiresAt: now }, env],
    [identity, { ...env, PAGES_KILO_APP_URL: undefined }],
  ])
    assert.deepEqual(await organizationLeases(otherEnv, other, now), []);
});

test("no organization id or name reaches a log line", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const account = person([sentinel, second]);
  const cookie = await browserSignIn(env, kilo, account);
  await authenticate(request("/", { cookie }), env);
  await authenticate(bearer(kilo.mintToken(account, { audience })), env);
  await authenticate(bearer(await oauthToken(env, account)), env);
  const logged = lines.join("\n");
  for (const value of [sentinel.id, sentinel.name, second.id, second.name])
    assert.equal(logged.includes(value), false, value);
  const accepted = lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .find((event) => event?.action === "kilo_token.accepted");
  assert.equal(accepted.organizations, 2);
});

test("one Kilo sign-in gives both an email proof and organization leases, in a browser and to an agent token", async (t) => {
  const { env, kilo } = await fixture(t);
  const account = { ...person([sentinel]), verifiedEmail: "Member@Example.TEST" };
  const invite = (identity) => ({
    email: "member@example.test",
    namespace: identity.namespace,
    expiresAt: Date.now() + 60_000,
  });
  const cookie = await browserSignIn(env, kilo, account);
  const browser = await authenticate(request("/", { cookie }), env);
  assert.ok(Number.isSafeInteger(browser.emailProof.identityVerifiedAt));
  assert.equal(await invitationMatches(browser, invite(browser), env), true);
  assert.deepEqual(named(browser), [sentinel]);
  const agent = await authenticate(bearer(kilo.mintToken(account, { audience })), env);
  assert.equal(agent.verifiedEmail, "member@example.test");
  assert.equal(await invitationMatches(agent, invite(agent), env), true);
  assert.deepEqual(named(agent), [sentinel]);
});

test("the private browser menu shows organization names or the signed-in person's verified email", async (t) => {
  const { env, kilo, lines } = await fixture(t);
  const account = { ...person([sentinel, second]), verifiedEmail: "member@example.test" };
  const cookie = await browserSignIn(env, kilo, account);
  const status = async (cookie) => {
    const response = await worker.fetch(request("/api/auth/session", { cookie }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  };
  const member = await status(cookie);
  assert.deepEqual(member.accountMenu, { organizations: [sentinel.name, second.name] });
  assert.ok(!JSON.stringify(member).includes(account.verifiedEmail));
  const another = { ...person([]), verifiedEmail: "another@example.test" };
  const personalCookie = await browserSignIn(env, kilo, another);
  const personal = await status(personalCookie);
  const foreign = await worker.fetch(
    request("/api/auth/session", { cookie: personalCookie, origin: "https://elsewhere.test" }),
    env,
  );
  assert.equal(foreign.status, 403);
  assert.ok(!(await foreign.text()).includes(another.verifiedEmail));
  assert.deepEqual(personal.accountMenu, { email: another.verifiedEmail, organizations: [] });
  assert.deepEqual(Object.keys(personal.identity).sort(), ["displayName", "driver", "principal"]);
  assert.deepEqual((await status(await browserSignIn(env, kilo, person([])))).accountMenu, {
    organizations: [],
  });
  const hidden = person([{ id: "org-hidden", name: "org-hidden" }]);
  assert.equal(
    (await status(await browserSignIn(env, kilo, hidden))).accountMenu?.organizations,
    undefined,
  );
  const links = [{ label: "Profile", href: "https://app.example/profile" }];
  env.PAGES_ACCOUNT_LINKS = links;
  const configured = await status(cookie);
  assert.deepEqual(configured.accountMenu, { organizations: [sentinel.name, second.name], links });
  assert.equal(configured.identity.links, undefined);
  assert.deepEqual((await status(personalCookie)).accountMenu, {
    email: another.verifiedEmail,
    organizations: [],
    links,
  });
  env.PAGES_ACCOUNT_LINKS = "{";
  assert.deepEqual((await status(cookie)).accountMenu, member.accountMenu);
  assert.ok(!lines.join("\n").includes(another.verifiedEmail));
});

test("only the browser session reads the account menu: a bearer credential gets neither field", async (t) => {
  const { env, kilo } = await fixture(t);
  env.PAGES_ACCOUNT_LINKS = [{ label: "Profile", href: "https://app.example/profile" }];
  const session = (headers) => worker.fetch(request("/api/auth/session", headers), env);
  const member = { ...person([sentinel]), verifiedEmail: "member@example.test" };
  const personal = { ...person([]), verifiedEmail: "personal@example.test" };
  for (const account of [member, personal]) {
    const cookie = await browserSignIn(env, kilo, account);
    const browser = await authenticate(request("/api/auth/session", { cookie }), env);
    const shown = await browserAccountMenu(request("/", { cookie }), env, browser);
    assert.ok(shown.accountMenu.organizations || shown.accountMenu.email);
    // The same person's identity under any other credential, beside the same
    // cookie: the menu answers the credential kind, not the principal.
    for (const credentialKind of ["oauth", "kilo-token", "api-key"])
      assert.deepEqual(
        await browserAccountMenu(request("/", { cookie }), env, { ...browser, credentialKind }),
        {},
      );
    // Tokens scoped to the agent routes are refused before the session answer.
    for (const token of [await oauthToken(env, account), kilo.mintToken(account, { audience })]) {
      const authorization = `Bearer ${token}`;
      for (const headers of [{ authorization }, { authorization, cookie }]) {
        const response = await session(headers);
        assert.equal(response.status, 403);
        const text = await response.text();
        assert.ok(!text.includes(account.verifiedEmail));
        assert.ok(!text.includes(sentinel.name));
      }
    }
  }
});

test("each write also lands in the legacy table, without the credential, so a rollback reads current evidence", async (t) => {
  const { env } = await fixture(t);
  const at = Date.now() - 60_000;
  await legacyDatabase(env, [["user:kilo:removed", [sentinel], at]]);
  const legacy = async () => ({
    ...(await env.DB.prepare(
      "SELECT organizations, verified_at_ms FROM kilo_memberships WHERE principal = ?",
    )
      .bind("user:kilo:removed")
      .first()),
  });
  // Removed from the organization: this build records [] in both tables.
  await recordOrganizationMemberships(env, "user:kilo:removed", [], at + 1000, "credential-x");
  assert.deepEqual(await legacy(), { organizations: "[]", verified_at_ms: at + 1000 });
  assert.deepEqual(await columnsOf(env, "kilo_memberships"), LEGACY_COLUMNS);
  // The same fence: an earlier answer changes neither.
  await recordOrganizationMemberships(env, "user:kilo:removed", [sentinel], at + 500);
  assert.deepEqual(await legacy(), { organizations: "[]", verified_at_ms: at + 1000 });
  assert.deepEqual((await membershipRecord(env, "user:kilo:removed")).organizations, []);
});

test("a removal an older build records during a rollback holds after rolling forward", async (t) => {
  const { env } = await fixture(t);
  const principal = "user:kilo:rolled-back";
  const at = Date.now() - 60_000;
  const holder = { principal, namespace: "user:kilo", expiresAt: at + 3_600_000 };
  await recordOrganizationMemberships(env, principal, [sentinel], at, "credential-1");
  // Rolled back: the older build's exchange removes the organization in the
  // legacy table only, with the statement that build runs.
  await env.DB.prepare(
    `INSERT INTO kilo_memberships (principal, organizations, verified_at_ms) VALUES (?, ?, ?)
    ON CONFLICT (principal) DO UPDATE SET organizations = excluded.organizations,
      verified_at_ms = excluded.verified_at_ms
    WHERE excluded.verified_at_ms >= kilo_memberships.verified_at_ms`,
  )
    .bind(principal, "[]", at + 1000)
    .run();
  // Rolled forward: a fresh isolate reads the newer legacy answer.
  const forward = await otherIsolate();
  assert.deepEqual(await forward.membershipRecord(env, principal), {
    organizations: [],
    verifiedAtMs: at + 1000,
  });
  assert.deepEqual(await forward.organizationLeases(env, holder), []);
  assert.equal(
    await forward.directoryCredential(env, holder),
    null,
    "the older build's exchange carried no credential",
  );
  // The person's next exchange through this build is newest again.
  await forward.recordOrganizationMemberships(
    env,
    principal,
    [sentinel],
    at + 2000,
    "credential-2",
  );
  assert.deepEqual(
    (await forward.organizationLeases(env, holder)).map(({ id }) => id),
    [sentinel.id],
  );
  assert.equal(await forward.directoryCredential(env, holder), "credential-2");
});

/** Forget what this isolate remembers of `cookie`'s session and of everyone's
 * evidence, as when a request reaches an isolate that has served neither. */
async function forget(env, cookie) {
  await forgetServerAppSession(env, request("/", { cookie }));
  resetMembershipCache();
}

/** Every D1 read from now on, in `sent`. Each waits on `gate(sql)` before it
 * reaches the database. */
function watchReads(t, env, gate = () => {}) {
  const sent = [];
  const prepare = env.DB.prepare.bind(env.DB);
  const wrap = (sql, statement) => ({
    bind: (...values) => wrap(sql, statement.bind(...values)),
    ...Object.fromEntries(
      ["first", "all", "run"].map((method) => [
        method,
        async () => {
          sent.push(sql);
          await gate(sql);
          return statement[method]();
        },
      ]),
    ),
  });
  const mocked = t.mock.method(env.DB, "prepare", (sql) => wrap(sql, prepare(sql)));
  return { sent, stop: () => mocked.mock.restore() };
}
const readsSession = (sql) => sql.startsWith("SELECT * FROM oidc_server_sessions");
const readsEvidence = (sql) => /FROM pages_organization_memberships WHERE principal/.test(sql);

test("a browser request reads its session and its organizations in one round trip", async (t) => {
  const { env, kilo } = await fixture(t);
  const cookie = await browserSignIn(env, kilo, person([sentinel]));
  await forget(env, cookie);

  // Neither read is answered until both are out.
  let watch;
  watch = watchReads(t, env, () =>
    until(() => watch.sent.length === 2, 2000, "the other read to start"),
  );
  const identity = await authenticate(request("/", { cookie }), env);
  assert.deepEqual(
    identity.organizations.map(({ id }) => id),
    [sentinel.id],
  );
  assert.equal(watch.sent.filter(readsSession).length, 1);
  assert.equal(watch.sent.filter(readsEvidence).length, 1);

  // Both are remembered, the evidence as an ordinary read's would be.
  await authenticate(request("/", { cookie }), env);
  assert.equal(watch.sent.length, 2);
});

test("organizations read early count only once the session does", async (t) => {
  const { env, kilo } = await fixture(t);
  const cookie = await browserSignIn(env, kilo, person([sentinel]));
  await forget(env, cookie);
  env.DB.sqlite.prepare("UPDATE oidc_server_sessions SET idle_expires_at = 1").run();

  let answered = false;
  const { sent } = watchReads(t, env, async (sql) => {
    if (!readsEvidence(sql)) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
    answered = true;
  });
  await assert.rejects(authenticate(request("/", { cookie }), env), {
    status: 401,
    code: "auth_required",
  });
  assert.equal(sent.filter(readsEvidence).length, 1);
  assert.ok(answered, "the refusal waits for the read it started");
});

test("a failed early read falls back to the ordinary one", async (t) => {
  const { env, kilo } = await fixture(t);
  const cookie = await browserSignIn(env, kilo, person([sentinel]));
  await forget(env, cookie);
  let failed = false;
  const { sent } = watchReads(t, env, (sql) => {
    if (failed || !readsEvidence(sql)) return;
    failed = true;
    throw new Error("injected D1 outage");
  });
  const identity = await authenticate(request("/", { cookie }), env);
  assert.equal(identity.organizations.length, 1);
  assert.equal(sent.filter(readsEvidence).length, 2);
});

test("an early read is used only for the person it names, and never past a write", async (t) => {
  const { env, kilo } = await fixture(t);
  const account = person([sentinel]);
  const cookie = await browserSignIn(env, kilo, account);
  const [{ id }] = env.DB.rows("SELECT id FROM oidc_server_sessions");
  const other = "user:kilo:someone-else";
  const at = Date.now();
  await recordOrganizationMemberships(env, other, [second], at);

  await forget(env, cookie);
  const early = earlyEvidence(env, [id]);
  assert.equal((await early).row.principal, principalOf(account));
  assert.deepEqual((await membershipRecord(env, other, at, early)).organizations, [second]);

  // A report that lands after the early read is what the request sees.
  const before = earlyEvidence(env, [id]);
  await before;
  await recordOrganizationMemberships(env, principalOf(account), [second], at + 60_000);
  assert.deepEqual((await membershipRecord(env, principalOf(account), at, before)).organizations, [
    second,
  ]);

  assert.equal(await earlyEvidence(env, ["no-such-session"]), null);
  assert.equal(await earlyEvidence(env, []), null);
});
