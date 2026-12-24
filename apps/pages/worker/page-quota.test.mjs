import assert from "node:assert/strict";
import { test } from "node:test";
import { createServerAppSession } from "@nteract/session";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import worker, { Catalog } from "./index.ts";
import { migrateSchema } from "./d1-schema.ts";
import { listAll } from "./catalog.ts";
import {
  QUOTA_MIGRATIONS,
  DEFAULT_PAGE_QUOTA,
  MAX_PAGE_QUOTA,
  defaultPageQuota,
  invalidatePageQuotaCache,
  migrateQuotaRules,
  normalizeRuleMatch,
  pageQuotaBounds,
  quotaRefusal,
  resetPageQuotaCache,
  resolvePageQuota,
} from "./page-quota.ts";

const now = 1_800_000_000_000;
const namespace = "user:anaconda";
const sessionEnv = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
  NOTEBOOK_CLOUD_APP_SESSION_SECRET: "quota-proof-fixture-secret-".repeat(2),
  NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: namespace,
};

class Storage {
  values = new Map();
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "object") {
      for (const [name, entry] of Object.entries(key))
        this.values.set(name, structuredClone(entry));
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    if (Array.isArray(key))
      return key.map((name) => this.values.delete(name)).filter(Boolean).length;
    return this.values.delete(key);
  }
  async sync() {}
  async list({ prefix = "", startAfter, limit = Infinity } = {}) {
    return new Map(
      [...this.values]
        .filter(([key]) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(0, limit)
        .map(([key, value]) => [key, structuredClone(value)]),
    );
  }
}

/** A D1 with the quota schema and `rules` as [kind, value, limit] rows. */
async function rulesDb(t, rules = []) {
  const db = sqliteD1(t, "pages-quota-").open();
  await migrateQuotaRules(db);
  for (const [kind, value, limit, updatedAt = 1] of rules)
    db.sqlite
      .prepare(
        "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(kind, value, limit, updatedAt);
  return db;
}

const apiKeyIdentity = (email, principal = "user:anaconda:api") => ({
  principal,
  credentialKind: "api-key",
  canWrite: true,
  expiresAt: now + 60_000,
  ...(email !== undefined && { verifiedEmail: email }),
});

const kiloTokenIdentity = (email, principal = "user:kilo:agent") => ({
  principal,
  credentialKind: "kilo-token",
  canWrite: true,
  expiresAt: now + 60_000,
  ...(email !== undefined && { verifiedEmail: email }),
});

/** A browser identity whose proof binds `email`, as auth.mjs builds it. */
async function browserIdentity(
  email,
  { verified = true, principal = `${namespace}:browser` } = {},
) {
  const session = await createServerAppSession(
    sessionEnv,
    {
      principal,
      metadata: { provider: "oidc", principalNamespace: namespace, email, emailVerified: verified },
    },
    "quota-session",
    now / 1000 + 60,
    now / 1000,
  );
  return {
    principal,
    credentialKind: "oidc",
    canWrite: true,
    expiresAt: now + 60_000,
    emailProof: {
      provider: "app-session",
      principalNamespace: namespace,
      identityVerifiedAt: session.identityVerifiedAt,
      verifiedEmailBinding: session.verifiedEmailBinding,
      verifiedEmailDomainBinding: session.verifiedEmailDomainBinding,
    },
  };
}

test("the target default is 250 unless PAGES_DEFAULT_PAGE_QUOTA sets another", () => {
  assert.equal(DEFAULT_PAGE_QUOTA, 250);
  assert.equal(defaultPageQuota({}), 250);
  assert.equal(defaultPageQuota({ PAGES_DEFAULT_PAGE_QUOTA: "1000" }), 1000);
  assert.equal(defaultPageQuota({ PAGES_DEFAULT_PAGE_QUOTA: " 0 " }), 0);
  for (const malformed of ["-1", "1e3", "ten", "12.5", String(MAX_PAGE_QUOTA + 1)])
    assert.equal(defaultPageQuota({ PAGES_DEFAULT_PAGE_QUOTA: malformed }), 250, malformed);
});

test("rule values normalize as invite emails and lowercase domains", () => {
  assert.equal(normalizeRuleMatch("email", " RGBKRK@Gmail.com "), "rgbkrk@gmail.com");
  assert.equal(normalizeRuleMatch("domain", " Anaconda.COM "), "anaconda.com");
  for (const [kind, value] of [
    ["email", "not an email"],
    ["domain", "@anaconda.com"],
    ["domain", "anaconda..com"],
    ["domain", "*.anaconda.com"],
    ["phone", "anaconda.com"],
  ])
    assert.equal(normalizeRuleMatch(kind, value), null, `${kind} ${value}`);
});

test("the table refuses unknown kinds and negative limits", async (t) => {
  const db = await rulesDb(t);
  const insert = (kind, limit) =>
    db.sqlite
      .prepare(
        "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES (?, 'x.com', ?, 1)",
      )
      .run(kind, limit);
  assert.throws(() => insert("phone", 10), /CHECK/);
  assert.throws(() => insert("domain", -1), /CHECK/);
  insert("domain", 0);
  // Migrating again changes nothing.
  await migrateQuotaRules(db);
  assert.deepEqual(db.rows("SELECT version, name FROM pages_quota_schema"), [
    { version: 1, name: "quota_rules" },
    { version: 2, name: "principal_quota_rules" },
  ]);
});

test("upgrading an existing quota table preserves its limits and operator notes", async (t) => {
  const db = sqliteD1(t, "pages-quota-").open();
  await migrateSchema(db, {
    table: "pages_quota_schema",
    migrations: QUOTA_MIGRATIONS.slice(0, 1),
  });
  db.sqlite.exec(`INSERT INTO pages_quota_rules VALUES
    ('email', 'a@example.com', 0, 'paused', 123), ('domain', 'example.com', 750, NULL, 99)`);
  const rows = () => db.rows("SELECT * FROM pages_quota_rules ORDER BY match_kind");
  const before = rows();
  await migrateQuotaRules(db);
  assert.deepEqual(rows(), before);
});

test("one principal rule covers every credential, even without email proof", async (t) => {
  const principal = "user:kilo:SameUser";
  const db = await rulesDb(t, [
    ["principal", principal, 0],
    ["email", "member@example.com", 1000],
    ["domain", "example.com", 800],
  ]);
  for (const identity of [
    apiKeyIdentity("member@example.com", principal),
    ...["oidc", "oauth", "kilo-token"].map((credentialKind) => ({ credentialKind, principal })),
  ]) {
    assert.deepEqual(await resolvePageQuota({ DB: db }, identity, now), {
      limit: 0,
      source: "principal",
    });
  }
  for (const other of ["user:kilo:sameuser", "user:other:SameUser"])
    assert.equal((await resolvePageQuota({ DB: db }, { principal: other }, now)).limit, 250);
});

test("an exact verified email beats its domain, which beats the default", async (t) => {
  const db = await rulesDb(t, [
    ["domain", "anaconda.com", 500],
    ["email", "rgbkrk@gmail.com", 1000],
    ["email", "lead@anaconda.com", 2000],
  ]);
  const env = { DB: db };
  const cases = [
    ["rgbkrk@gmail.com", { limit: 1000, source: "email" }],
    ["lead@anaconda.com", { limit: 2000, source: "email" }],
    ["someone@anaconda.com", { limit: 500, source: "domain" }],
    // The domain compares lowercased, however the provider spelled it.
    [" Someone@ANACONDA.com ", { limit: 500, source: "domain" }],
    ["RGBKRK@GMAIL.COM", { limit: 1000, source: "email" }],
    ["someone@gmail.com", { limit: 250, source: "default" }],
    // Only the exact domain matches: no subdomains or suffixes.
    ["someone@eng.anaconda.com", { limit: 250, source: "default" }],
    ["someone@notanaconda.com", { limit: 250, source: "default" }],
  ];
  for (const [email, expected] of cases)
    assert.deepEqual(await resolvePageQuota(env, apiKeyIdentity(email), now), expected, email);
});

test("browser and OAuth proofs match rules through their verified-email bindings", async (t) => {
  const db = await rulesDb(t, [
    ["domain", "anaconda.com", 500],
    ["email", "rgbkrk@gmail.com", 1000],
  ]);
  const env = { ...sessionEnv, DB: db };
  const resolve = async (email, options) =>
    resolvePageQuota(env, await browserIdentity(email, options), now);
  assert.deepEqual(await resolve("rgbkrk@gmail.com"), { limit: 1000, source: "email" });
  assert.deepEqual(await resolve("Person@Anaconda.com"), { limit: 500, source: "domain" });
  assert.deepEqual(await resolve("person@gmail.com"), { limit: 250, source: "default" });
  // The provider didn't verify this email, so the session binds nothing.
  assert.deepEqual(await resolve("rgbkrk@gmail.com", { verified: false }), {
    limit: 250,
    source: "default",
  });
  // An OAuth grant carries the same proof.
  const oauth = { ...(await browserIdentity("person@anaconda.com")), credentialKind: "oauth" };
  assert.deepEqual(await resolvePageQuota(env, oauth, now), { limit: 500, source: "domain" });
  // A proof bound to one principal proves nothing for another.
  const borrowed = {
    ...(await browserIdentity("rgbkrk@gmail.com")),
    principal: `${namespace}:other`,
  };
  assert.deepEqual(await resolvePageQuota(env, borrowed, now), { limit: 250, source: "default" });
});

test("kilo-token identities match email and domain quota rules only when verifiedEmail is present", async (t) => {
  const db = await rulesDb(t, [
    ["domain", "kilo.example", 500],
    ["email", "paused@kilo.example", 0],
    ["email", "member@gmail.com", 1000],
  ]);
  const env = { DB: db };
  assert.deepEqual(await resolvePageQuota(env, kiloTokenIdentity("paused@kilo.example"), now), {
    limit: 0,
    source: "email",
  });
  assert.deepEqual(await resolvePageQuota(env, kiloTokenIdentity("MEMBER@Gmail.com"), now), {
    limit: 1000,
    source: "email",
  });
  assert.deepEqual(await resolvePageQuota(env, kiloTokenIdentity("someone@KILO.example"), now), {
    limit: 500,
    source: "domain",
  });
  // Without verifiedEmail (or with a malformed address), kilo-token falls back to default.
  assert.deepEqual(await resolvePageQuota(env, kiloTokenIdentity(undefined), now), {
    limit: 250,
    source: "default",
  });
  assert.deepEqual(await resolvePageQuota(env, kiloTokenIdentity("not-an-email"), now), {
    limit: 250,
    source: "default",
  });
});

test("email-based rules require server-verified email", async (t) => {
  const db = await rulesDb(t, [["email", "rgbkrk@gmail.com", 1000]]);
  const env = { ...sessionEnv, DB: db };
  for (const identity of [
    // whoami returned no verified email.
    apiKeyIdentity(undefined),
    // Only an API key's identity carries verifiedEmail; anything else
    // claiming one is ignored.
    { ...apiKeyIdentity("rgbkrk@gmail.com"), credentialKind: "oidc" },
    { ...apiKeyIdentity("rgbkrk@gmail.com"), credentialKind: "oauth" },
    // A proof without a binding, or from another provider.
    {
      principal: `${namespace}:x`,
      credentialKind: "oidc",
      emailProof: { provider: "app-session", identityVerifiedAt: now / 1000 },
    },
    {
      principal: `${namespace}:x`,
      credentialKind: "oidc",
      emailProof: { provider: "elsewhere", identityVerifiedAt: 1, verifiedEmailBinding: "x" },
    },
    undefined,
  ])
    assert.deepEqual(await resolvePageQuota(env, identity, now), { limit: 250, source: "default" });
});

test("a rule replaces the default, so 0 turns creation off and a lower rule lowers it", async (t) => {
  const db = await rulesDb(t, [
    ["email", "paused@example.com", 0],
    ["domain", "small.example", 5],
  ]);
  const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "1000" };
  assert.deepEqual(await resolvePageQuota(env, apiKeyIdentity("paused@example.com"), now), {
    limit: 0,
    source: "email",
  });
  assert.deepEqual(await resolvePageQuota(env, apiKeyIdentity("a@small.example"), now), {
    limit: 5,
    source: "domain",
  });
  assert.deepEqual(await resolvePageQuota(env, apiKeyIdentity("a@other.example"), now), {
    limit: 1000,
    source: "default",
  });
});

test("rules are read once per snapshot, and a change shows after it expires", async (t) => {
  const db = await rulesDb(t, [["domain", "anaconda.com", 500]]);
  const env = { DB: db };
  const identity = apiKeyIdentity("a@anaconda.com");
  assert.equal((await resolvePageQuota(env, identity, now)).limit, 500);
  const reads = db.calls;
  db.sqlite.prepare("UPDATE pages_quota_rules SET page_limit = 600").run();
  for (let index = 0; index < 5; index++)
    assert.equal((await resolvePageQuota(env, identity, now + index)).limit, 500);
  assert.equal(db.calls, reads, "a cached snapshot reads nothing");
  assert.equal((await resolvePageQuota(env, identity, now + pageQuotaBounds.rulesMs)).limit, 600);
});

/** Await `promise` while advancing mocked time `step` ms at a time, at most
 * `limit` ms. Real I/O turns run between steps, so D1 calls still settle. */
async function advance(t, promise, { step = 100, limit = 60_000 } = {}) {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let elapsed = 0; !settled && elapsed <= limit; elapsed += step) {
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    if (!settled) t.mock.timers.tick(step);
  }
  return promise;
}

test("when D1 fails or hangs every account gets the default, and the failure is logged", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  for (const mode of ["fail", "hang"]) {
    const db = await rulesDb(t, [["email", "rgbkrk@gmail.com", 1000]]);
    const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "300" };
    const identity = apiKeyIdentity("rgbkrk@gmail.com");
    // The schema is ready before the outage starts.
    assert.equal((await resolvePageQuota(env, identity, Date.now())).limit, 1000);
    resetPageQuotaCache(db);
    db.mode = mode;
    const started = Date.now();
    assert.deepEqual(await advance(t, resolvePageQuota(env, identity, Date.now())), {
      limit: 300,
      source: "default",
    });
    // A hung read gives up at its own deadline.
    assert.ok(Date.now() - started <= pageQuotaBounds.readMs, mode);
    // The failure is cached briefly, so an outage costs one read per window.
    const calls = db.calls;
    assert.equal((await resolvePageQuota(env, identity, Date.now())).limit, 300);
    assert.equal(db.calls, calls);
    // Once D1 answers again, the next window reads the rules.
    db.mode = "ok";
    t.mock.timers.tick(pageQuotaBounds.failureMs);
    assert.equal((await resolvePageQuota(env, identity, Date.now())).limit, 1000, mode);
  }
  assert.ok(errors.mock.callCount() >= 2, "each outage is logged");
  // A missing binding is the default too, never unlimited.
  assert.deepEqual(await resolvePageQuota({}, apiKeyIdentity("rgbkrk@gmail.com"), now), {
    limit: 250,
    source: "default",
  });
});

test("a schema setup that hangs is abandoned, and a 0 rule applies once D1 recovers", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  // A fresh D1: the first read must create the schema, and it hangs.
  const db = sqliteD1(t, "pages-quota-").open();
  db.mode = "hang";
  const env = { DB: db };
  const identity = apiKeyIdentity("paused@example.com");
  assert.deepEqual(await advance(t, resolvePageQuota(env, identity, Date.now())), {
    limit: 250,
    source: "default",
  });
  // D1 recovers and an operator pauses the account.
  db.mode = "ok";
  await migrateQuotaRules(db);
  db.sqlite
    .prepare(
      "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES ('email', 'paused@example.com', 0, 1)",
    )
    .run();
  // The failed read is cached for its window, then the next refresh starts a
  // new setup attempt instead of waiting behind the hung one.
  t.mock.timers.tick(pageQuotaBounds.failureMs);
  assert.deepEqual(await advance(t, resolvePageQuota(env, identity, Date.now())), {
    limit: 0,
    source: "email",
  });
});

test("refusals carry their code, limit and count, and the alpha wording", () => {
  assert.deepEqual(quotaRefusal("page/", { limit: 1000, count: 1000 }), {
    status: 409,
    body: {
      error: "This alpha release allows 1,000 Pages per account.",
      code: "page_quota_exceeded",
      limit: 1000,
      count: 1000,
    },
  });
  assert.deepEqual(quotaRefusal("trash/", { limit: 250, count: 250 }).body, {
    error:
      "This alpha release allows 250 Pages in Trash per account. Permanently delete Pages from Trash before moving more Pages there.",
    code: "trash_capacity",
    limit: 250,
    count: 250,
  });
  assert.equal(
    quotaRefusal("page/", { limit: 0, count: 3 }).body.error,
    "Creating Pages is turned off for this account.",
  );
  assert.equal(
    quotaRefusal("page/", { limit: 1, count: 1 }).body.error,
    "This alpha release allows 1 Page per account.",
  );
});

/** The gateway in front of one Catalog whose Pages accept every creation. */
async function gateway(t, { rules = [], env: extra = {} } = {}) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const db = await rulesDb(t, rules);
  const storage = new Storage();
  const forwarded = [];
  const env = {
    ...auth.env,
    DB: db,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    ...extra,
    PAGES: {
      getByName: (id) => ({
        fetch: async (request) => {
          const body = await request.json();
          return Response.json({ page_id: id, title: body.title, heads: ["a".repeat(64)] });
        },
      }),
    },
  };
  const catalog = new Catalog(
    { id: { name: `user:anaconda-fixture:${auth.subject}` }, storage },
    env,
  );
  env.CATALOGS = {
    getByName: () => ({
      fetch: async (request, init) => {
        forwarded.push(await request.clone().json());
        return catalog.fetch(request, init);
      },
    }),
  };
  const token = auth.apiKey();
  const call = async (operation, args = {}) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-pages-driver": "Quota test" },
        body: JSON.stringify({ operation, arguments: args }),
      }),
      env,
    );
    return { status: response.status, body: await response.json() };
  };
  const mcp = async (name, args = {}) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env,
    );
    const { result } = await response.json();
    return result;
  };
  let keys = 0;
  const create = (args = {}) =>
    call("create_page", { title: "Quota", nonce: `quota-key-${++keys}`, ...args });
  return { auth, db, env, storage, catalog, forwarded, call, mcp, create };
}

test("the gateway forwards the resolved limit beside the caller's arguments", async (t) => {
  // The fixture's whoami verifies fixture@example.invalid.
  const g = await gateway(t, { rules: [["domain", "example.invalid", 2]] });
  // A caller-supplied limit or email is an unknown argument, refused before
  // anything is forwarded.
  for (const args of [{ page_limit: 100_000 }, { email: "rgbkrk@gmail.com" }]) {
    const forged = await g.create(args);
    assert.equal(forged.status, 400, JSON.stringify(forged.body));
    assert.equal(forged.body.code, "invalid_arguments");
  }
  assert.equal(g.forwarded.length, 0);
  const first = await g.create();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(g.forwarded.at(-1).page_limit, 2);
  assert.equal(g.forwarded.at(-1).arguments.page_limit, undefined);
  assert.equal((await g.create()).status, 200);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, {
    error: "This alpha release allows 2 Pages per account.",
    code: "page_quota_exceeded",
    limit: 2,
    count: 2,
  });
  assert.equal((await listAll(g.storage, "page/")).size, 2);
});

test("list_pages reports the caller's own quota", async (t) => {
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "10" } });
  assert.deepEqual((await g.call("list_pages")).body.quota, {
    limit: 10,
    count: 0,
    trash_count: 0,
  });
  await g.create();
  await g.create();
  const listed = await g.call("list_pages");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.account, {
    principal: listed.body.principal,
    display_name: "Fixture Person",
    email: "fixture@example.invalid",
  });
  assert.deepEqual(
    (await g.call("list_pages", { kind: "notebook" })).body.account,
    listed.body.account,
  );
  assert.deepEqual(listed.body.quota, { limit: 10, count: 2, trash_count: 0 });
  // A filtered listing reports the same account-wide numbers.
  assert.deepEqual(
    (await g.call("list_pages", { query: "nothing" })).body.quota,
    listed.body.quota,
  );
});

test("an MCP refusal at the limit carries the code in structuredContent", async (t) => {
  const g = await gateway(t, { rules: [["principal", "user:anaconda-fixture:fixture-user", 1]] });
  assert.deepEqual((await g.call("list_pages")).body.quota, { count: 0, trash_count: 0, limit: 1 });
  assert.equal((await g.create()).status, 200);
  const result = await g.mcp("create_page", { title: "Over", nonce: "mcp-over-limit" });
  assert.equal(result.isError, true);
  const expected = {
    error: "This alpha release allows 1 Page per account.",
    code: "page_quota_exceeded",
    limit: 1,
    count: 1,
  };
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
  assert.deepEqual(result.structuredContent, expected);
});

test("a 0 rule refuses creates and restores but keeps existing Pages", async (t) => {
  const g = await gateway(t);
  const kept = (await g.create()).body.page_id;
  g.db.sqlite
    .prepare(
      "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES ('email', 'fixture@example.invalid', 0, 2)",
    )
    .run();
  const t0 = Date.now();
  t.mock.method(Date, "now", () => t0 + pageQuotaBounds.rulesMs);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, {
    error: "Creating Pages is turned off for this account.",
    code: "page_quota_exceeded",
    limit: 0,
    count: 1,
  });
  const listed = await g.call("list_pages");
  assert.deepEqual(
    listed.body.pages.map((page) => page.page_id),
    [kept],
  );
  assert.deepEqual(listed.body.quota, { limit: 0, count: 1, trash_count: 0 });
});

test("concurrent creates in the serial queue stop exactly at the limit", async (t) => {
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "7" } });
  const results = await Promise.all(Array.from({ length: 20 }, () => g.create()));
  assert.equal(results.filter((result) => result.status === 200).length, 7);
  for (const result of results.filter((result) => result.status !== 200))
    assert.equal(result.body.code, "page_quota_exceeded");
  assert.equal((await listAll(g.storage, "page/")).size, 7);
  assert.equal(await g.storage.get("host/count/active"), 7);
});

test("a Catalog with more than 100 uncounted entries counts them all before deciding", async (t) => {
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "150" } });
  // Entries a build without stored counts wrote.
  for (let index = 0; index < 149; index++)
    g.storage.values.set(`page/fill-${String(index).padStart(3, "0")}`, {
      page_id: `fill-${index}`,
    });
  for (let index = 0; index < 120; index++)
    g.storage.values.set(`trash/fill-${String(index).padStart(3, "0")}`, {
      page_id: `trash-${index}`,
      state: "trashed",
    });
  assert.equal(await g.storage.get("host/count/active"), undefined);
  assert.equal((await g.create()).status, 200);
  assert.equal(await g.storage.get("host/count/active"), 150);
  assert.equal(await g.storage.get("host/count/trash"), 120);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.count, 150);
});

test("a listing repairs stored counts that disagree with storage", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "5" } });
  for (let index = 0; index < 3; index++) await g.create();
  // An older build wrote two entries without touching the counts.
  g.storage.values.set("page/old-a", { page_id: "old-a" });
  g.storage.values.set("page/old-b", { page_id: "old-b" });
  assert.equal(await g.storage.get("host/count/active"), 3);
  // A fresh Catalog object reads the stored counts, as after eviction.
  g.catalog.counted = undefined;
  const listed = await g.call("list_pages");
  assert.equal(listed.body.quota.count, 5);
  assert.equal(await g.storage.get("host/count/active"), 5);
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(warnings.mock.calls[0].arguments[0], /catalog\.count_repaired/);
  assert.doesNotMatch(warnings.mock.calls[0].arguments[0], /fixture/);
  assert.equal((await g.create()).status, 409);
  // Agreeing counts are left alone.
  await g.call("list_pages");
  assert.equal(warnings.mock.callCount(), 1);
});

test("listAll reads past any page size", async () => {
  const raw = new Storage();
  for (let index = 0; index < 1234; index++)
    raw.values.set(`page/${String(index).padStart(5, "0")}`, index);
  raw.values.set("pagez", "outside");
  assert.equal((await listAll(raw, "page/")).size, 1234);
  assert.equal((await listAll(raw, "page/", 7)).size, 1234);
  assert.equal((await listAll(raw, "page/", 1234)).size, 1234);
});

test("identity entitlement sits below D1 rules and above the deployment default", async (t) => {
  const db = await rulesDb(t, [
    ["principal", "user:kilo:frozen", 0],
    ["email", "capped@example.com", 10],
    ["domain", "corp.example", 50],
  ]);
  const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "250" };

  // Principal rule (including 0 abuse freeze) overrides entitlement.
  assert.deepEqual(
    await resolvePageQuota(
      env,
      { ...kiloTokenIdentity("free@other.example", "user:kilo:frozen"), entitledPageLimit: 1000 },
      now,
    ),
    { limit: 0, source: "principal" },
  );
  // Email rule overrides entitlement.
  assert.deepEqual(
    await resolvePageQuota(
      env,
      { ...kiloTokenIdentity("capped@example.com", "user:kilo:u1"), entitledPageLimit: 1000 },
      now,
    ),
    { limit: 10, source: "email" },
  );
  // Domain rule overrides entitlement.
  assert.deepEqual(
    await resolvePageQuota(
      env,
      { ...kiloTokenIdentity("member@corp.example", "user:kilo:u2"), entitledPageLimit: 1000 },
      now,
    ),
    { limit: 50, source: "domain" },
  );
  // Entitlement applies when no D1 rule matches, including 0 and accounts with no verified email.
  assert.deepEqual(
    await resolvePageQuota(
      env,
      { ...kiloTokenIdentity("pro@other.example", "user:kilo:u3"), entitledPageLimit: 1000 },
      now,
    ),
    { limit: 1000, source: "entitlement" },
  );
  assert.deepEqual(
    await resolvePageQuota(
      env,
      { ...kiloTokenIdentity(undefined, "user:kilo:u4"), entitledPageLimit: 0 },
      now,
    ),
    { limit: 0, source: "entitlement" },
  );
  // Invalid entitlements are ignored and fall through to default.
  for (const invalid of [-1, MAX_PAGE_QUOTA + 1, 1.5, NaN, "500"]) {
    assert.deepEqual(
      await resolvePageQuota(
        env,
        { ...kiloTokenIdentity("x@other.example", "user:kilo:u5"), entitledPageLimit: invalid },
        now,
      ),
      { limit: 250, source: "default" },
    );
  }
});

test("entitledPageLimit changes within the same snapshot never return a stale cached answer", async (t) => {
  const db = await rulesDb(t, [["domain", "other.example", 500]]);
  const env = { DB: db };
  const base = kiloTokenIdentity("member@plan.example", "user:kilo:plan");

  assert.deepEqual(await resolvePageQuota(env, { ...base, entitledPageLimit: 500 }, now), {
    limit: 500,
    source: "entitlement",
  });
  assert.deepEqual(await resolvePageQuota(env, { ...base, entitledPageLimit: 2000 }, now + 1), {
    limit: 2000,
    source: "entitlement",
  });
  assert.deepEqual(await resolvePageQuota(env, base, now + 2), {
    limit: 250,
    source: "default",
  });
});

test("invalidatePageQuotaCache drops the isolate snapshot immediately", async (t) => {
  const db = await rulesDb(t, [["principal", "user:kilo:live", 100]]);
  const env = { DB: db };
  const identity = kiloTokenIdentity(undefined, "user:kilo:live");

  assert.deepEqual(await resolvePageQuota(env, identity, now), {
    limit: 100,
    source: "principal",
  });
  db.sqlite
    .prepare("UPDATE pages_quota_rules SET page_limit = 900 WHERE match_value = ?")
    .run("user:kilo:live");
  // Still cached before invalidation.
  assert.deepEqual(await resolvePageQuota(env, identity, now + 1), {
    limit: 100,
    source: "principal",
  });
  invalidatePageQuotaCache(db);
  assert.deepEqual(await resolvePageQuota(env, identity, now + 2), {
    limit: 900,
    source: "principal",
  });
});

test("when D1 is unavailable, entitlements never elevate above defaultLimit while 0 stays 0", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const db = await rulesDb(t, [["principal", "user:kilo:frozen", 0]]);
  const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "300" };
  const elevated = {
    ...kiloTokenIdentity("pro@other.example", "user:kilo:pro"),
    entitledPageLimit: 1000,
  };
  const lower = {
    ...kiloTokenIdentity("starter@other.example", "user:kilo:starter"),
    entitledPageLimit: 50,
  };
  const frozen = {
    ...kiloTokenIdentity(undefined, "user:kilo:provider-frozen"),
    entitledPageLimit: 0,
  };

  // Sanity check while D1 is healthy.
  assert.deepEqual(await resolvePageQuota(env, elevated, Date.now()), {
    limit: 1000,
    source: "entitlement",
  });
  assert.deepEqual(await resolvePageQuota(env, frozen, Date.now()), {
    limit: 0,
    source: "entitlement",
  });

  // During a D1 failure, elevated entitlement is capped at defaultLimit; lower/0 stay intact.
  resetPageQuotaCache(db);
  db.mode = "fail";
  assert.deepEqual(await advance(t, resolvePageQuota(env, elevated, Date.now())), {
    limit: 300,
    source: "default",
  });
  assert.deepEqual(await advance(t, resolvePageQuota(env, lower, Date.now())), {
    limit: 50,
    source: "entitlement",
  });
  assert.deepEqual(await advance(t, resolvePageQuota(env, frozen, Date.now())), {
    limit: 0,
    source: "entitlement",
  });

  // Missing DB binding behaves the same way.
  assert.deepEqual(await resolvePageQuota({ PAGES_DEFAULT_PAGE_QUOTA: "300" }, elevated, now), {
    limit: 300,
    source: "default",
  });
  assert.deepEqual(await resolvePageQuota({ PAGES_DEFAULT_PAGE_QUOTA: "300" }, frozen, now), {
    limit: 0,
    source: "entitlement",
  });
});

test("in-flight D1 read started before invalidatePageQuotaCache does not cache stale rules", async (t) => {
  const db = await rulesDb(t, [["principal", "user:kilo:raced", 100]]);
  // Warm schema setup so only the rules SELECT is intercepted.
  assert.deepEqual(
    await resolvePageQuota({ DB: db }, kiloTokenIdentity(undefined, "user:kilo:raced"), now),
    { limit: 100, source: "principal" },
  );
  invalidatePageQuotaCache(db);

  let releaseStaleRead;
  let staleReadStarted;
  const started = new Promise((resolve) => {
    staleReadStarted = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseStaleRead = resolve;
  });

  const originalPrepare = db.prepare.bind(db);
  let intercepted = false;
  db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    if (!intercepted && sql.includes("FROM pages_quota_rules")) {
      intercepted = true;
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...args) => {
        const bound = originalBind(...args);
        const originalAll = bound.all.bind(bound);
        bound.all = async () => {
          const result = await originalAll();
          staleReadStarted();
          await gate;
          return result;
        };
        return bound;
      };
    }
    return stmt;
  };

  const env = { DB: db };
  const identity = kiloTokenIdentity(undefined, "user:kilo:raced");
  const inflight = resolvePageQuota(env, identity, now + 1);
  await started;

  // Admin updates the rule and invalidates the cache while the old read is still in flight.
  db.sqlite
    .prepare("UPDATE pages_quota_rules SET page_limit = 900 WHERE match_value = ?")
    .run("user:kilo:raced");
  invalidatePageQuotaCache(db);

  // Stale read settles after invalidation; its result must NOT populate the cache.
  releaseStaleRead();
  assert.deepEqual(await inflight, { limit: 100, source: "principal" });

  // Next resolution reads the fresh D1 row instead of the stale snapshot.
  assert.deepEqual(await resolvePageQuota(env, identity, now + 2), {
    limit: 900,
    source: "principal",
  });
});
