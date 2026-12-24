import assert from "node:assert/strict";
import { test } from "node:test";
import { Space } from "./spaces.ts";
import worker from "./index.ts";
import {
  PagesSecretsError,
  hasSts,
  prepareQueuedPagesSecrets,
  withPagesSecrets,
} from "./sts-secrets.ts";

const KEYRING = JSON.stringify({ active: "k2", keys: { k1: "a".repeat(32), k2: "b".repeat(32) } });
const OTHER_KEYRING = JSON.stringify({ active: "k1", keys: { k1: "c".repeat(40) } });
const EXCHANGE = "kilo-exchange-secret-0123456789-abcdef";
const SLACK_BOT = "xoxb-legacy-token";
const SLACK_SIGNING = "legacy-signing-secret-0123456789";

function bundle(values = {}, overrides = {}) {
  return {
    status: "ok",
    workload: "pages-dev",
    environment: "production",
    etag: `"${"a".repeat(24)}"`,
    stale: false,
    fetchedAt: new Date(Date.now()).toISOString(),
    secrets: Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, { value, version: 1 }]),
    ),
    missing: [],
    ...overrides,
  };
}

function full(values = {}) {
  return bundle({
    NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
    PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
    PAGES_SLACK_BOT_TOKEN: SLACK_BOT,
    PAGES_SLACK_SIGNING_SECRET: SLACK_SIGNING,
    ...values,
  });
}

function binding(result, calls = { count: 0, requests: [] }) {
  return {
    calls,
    async getBundle(request) {
      calls.count += 1;
      calls.requests.push(request);
      if (typeof result === "function") return result(request, calls.count);
      return result;
    },
  };
}

const denied = () => ({ status: "denied", reason: "identity_rejected" });

function legacyEnv(overrides = {}) {
  return {
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "l".repeat(32),
    NOTEBOOK_CLOUD_APP_SESSION_KEYS: OTHER_KEYRING,
    PAGES_KILO_EXCHANGE_SECRET: "legacy-kilo-secret-0123456789-abcdef",
    PAGES_SLACK_BOT_TOKEN: SLACK_BOT,
    PAGES_SLACK_SIGNING_SECRET: SLACK_SIGNING,
    ...overrides,
  };
}

/** Freezes `Date.now` so the bundle cache's windows are testable. */
function frozenClock() {
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  return {
    advance(ms) {
      now += ms;
    },
    restore() {
      Date.now = real;
    },
  };
}

test("a deployment without the STS binding keeps its own values", async () => {
  const env = legacyEnv();
  assert.equal(hasSts(env), false);
  assert.equal(await withPagesSecrets(env), env);
});

test("the STS bundle supplies the keyring, exchange secret and both Slack keys once per isolate", async () => {
  const calls = { count: 0, requests: [] };
  const env = legacyEnv({
    PAGES_SLACK_TEAM_ID: "T_TEST",
    STS: binding(full({ PAGES_SLACK_BOT_TOKEN: "bot-from-sts" }), calls),
  });
  assert.equal(hasSts(env), true);
  const first = await withPagesSecrets(env);
  const second = await withPagesSecrets(env);
  assert.equal(calls.count, 1);
  assert.equal(first.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);
  assert.equal(first.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
  assert.equal(first.PAGES_SLACK_BOT_TOKEN, "bot-from-sts");
  assert.equal(first.PAGES_SLACK_SIGNING_SECRET, SLACK_SIGNING);
  assert.equal(Object.hasOwn(first, "NOTEBOOK_CLOUD_APP_SESSION_SECRET"), false);
  assert.equal(second.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
});

test("a bundle read in flight is not shared with another request", async () => {
  let calls = 0;
  const env = legacyEnv({
    STS: {
      async getBundle() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return full();
      },
    },
  });
  const [first, second] = await Promise.all([withPagesSecrets(env), withPagesSecrets(env)]);
  assert.equal(calls, 2);
  assert.equal(first.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
  assert.equal(second.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
});

test("a bundle that lacks a governed name refuses the read and names only that name", async () => {
  const calls = { count: 0, requests: [] };
  const sts = binding(
    (request, count) => (count === 1 ? bundle({ PAGES_KILO_EXCHANGE_SECRET: EXCHANGE }) : full()),
    calls,
  );
  const env = legacyEnv({ STS: sts });
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.match(error.message, /bundle lacks NOTEBOOK_CLOUD_APP_SESSION_KEYS/);
    assert.equal(error.message.includes(KEYRING), false);
    assert.equal(error.message.includes(EXCHANGE), false);
    return true;
  });
  // A refused bundle is not cached: the next request reads again.
  const secured = await withPagesSecrets(env);
  assert.equal(calls.count, 2);
  assert.equal(secured.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
});

test("a name the bundle lists as missing refuses the read the same way", async () => {
  const env = legacyEnv({
    STS: binding(full({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: "" })),
  });
  await assert.rejects(withPagesSecrets(env), /bundle lacks NOTEBOOK_CLOUD_APP_SESSION_KEYS/);

  const listed = legacyEnv({
    STS: binding(
      bundle(
        { NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING, PAGES_KILO_EXCHANGE_SECRET: EXCHANGE },
        { missing: ["NOTEBOOK_CLOUD_APP_SESSION_KEYS"] },
      ),
    ),
  });
  await assert.rejects(withPagesSecrets(listed), /bundle lacks NOTEBOOK_CLOUD_APP_SESSION_KEYS/);
});

test("a grant that supplies the exchange secret with no value is a fault, not a retirement", async () => {
  // Only an absent key retires the shared secret. An entry the grant holds
  // with no value would otherwise retire it silently.
  const env = legacyEnv({
    STS: binding(
      bundle({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING, PAGES_KILO_EXCHANGE_SECRET: "" }),
    ),
  });
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.match(error.message, /bundle PAGES_KILO_EXCHANGE_SECRET has no value/);
    return true;
  });
  // Nor does a listed name hide it: the grant omits it, so the deployment
  // retires it instead.
  const listed = legacyEnv({
    STS: binding(
      bundle(
        { NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING },
        { missing: ["PAGES_KILO_EXCHANGE_SECRET"] },
      ),
    ),
  });
  assert.equal(Object.hasOwn(await withPagesSecrets(listed), "PAGES_KILO_EXCHANGE_SECRET"), false);
});

test("a grant without the Kilo exchange secret is served, and the deployment keeps none", async () => {
  // The retirement: the grant drops the shared secret, so every Kilo call
  // mints an STS service token (kilo-config.ts) and a copy of the Worker's
  // own is not read in its place.
  const env = legacyEnv({
    STS: binding(bundle({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING })),
  });
  const secured = await withPagesSecrets(env);
  assert.equal(secured.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);
  assert.equal(Object.hasOwn(secured, "PAGES_KILO_EXCHANGE_SECRET"), false);
  assert.equal(secured.PAGES_KILO_EXCHANGE_SECRET, undefined);
  assert.equal(Object.hasOwn(secured, "NOTEBOOK_CLOUD_APP_SESSION_SECRET"), false);
});

test("a grant that still supplies the Kilo exchange secret replaces the deployment's copy", async () => {
  const env = legacyEnv({ STS: binding(full()) });
  const secured = await withPagesSecrets(env);
  assert.equal(secured.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
  assert.notEqual(secured.PAGES_KILO_EXCHANGE_SECRET, env.PAGES_KILO_EXCHANGE_SECRET);
});

test("the bundle replaces both Slack preview keys the deployment still holds", async () => {
  const env = legacyEnv({
    PAGES_SLACK_TEAM_ID: "T_TEST",
    STS: binding(
      full({
        PAGES_SLACK_BOT_TOKEN: "bot-from-sts",
        PAGES_SLACK_SIGNING_SECRET: "signing-from-sts",
      }),
    ),
  });
  const secured = await withPagesSecrets(env);
  assert.equal(secured.PAGES_SLACK_BOT_TOKEN, "bot-from-sts");
  assert.equal(secured.PAGES_SLACK_SIGNING_SECRET, "signing-from-sts");
});

test("a bundle that lacks a Slack name fails the read instead of falling back", async () => {
  const env = legacyEnv({
    PAGES_SLACK_TEAM_ID: "T_TEST",
    STS: binding(
      bundle({
        NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
        PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
        PAGES_SLACK_BOT_TOKEN: SLACK_BOT,
      }),
    ),
  });
  await assert.rejects(withPagesSecrets(env), /bundle lacks PAGES_SLACK_SIGNING_SECRET/);
});

test("Slack-off gateway serves health and leaves the Slack route off with just the old STS grant", async () => {
  const sts = binding(
    bundle(
      { NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING, PAGES_KILO_EXCHANGE_SECRET: EXCHANGE },
      { missing: ["PAGES_SLACK_BOT_TOKEN", "PAGES_SLACK_SIGNING_SECRET"] },
    ),
  );
  const env = legacyEnv({ STS: sts, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" });
  for (const teamId of [undefined, ""]) {
    const off = { ...env, PAGES_SLACK_TEAM_ID: teamId };
    const health = await worker.fetch(new Request("https://pages.invalid/health"), off, {
      waitUntil() {},
    });
    assert.equal(health.status, 200);
    const preview = await worker.fetch(
      new Request("https://pages.invalid/api/slack/events", { method: "POST" }),
      off,
      { waitUntil() {} },
    );
    assert.equal(preview.status, 404);
    const secured = await withPagesSecrets(off);
    assert.equal(Object.hasOwn(secured, "PAGES_SLACK_BOT_TOKEN"), false);
    assert.equal(Object.hasOwn(secured, "PAGES_SLACK_SIGNING_SECRET"), false);
  }
});

test("queued Slack-on work rejects an incomplete Slack-off cache hit and retries after grant repair", async () => {
  let response = full({ PAGES_SLACK_BOT_TOKEN: "" });
  const sts = binding(() => response);
  await withPagesSecrets(legacyEnv({ STS: sts }));
  const on = legacyEnv({ STS: sts, PAGES_SLACK_TEAM_ID: "T_TEST" });
  const queued = prepareQueuedPagesSecrets(on);
  await assert.rejects(queued(), /bundle lacks PAGES_SLACK_BOT_TOKEN/);
  assert.equal(sts.calls.count, 1);
  response = full({ PAGES_SLACK_BOT_TOKEN: "repaired-bot" });
  assert.equal((await withPagesSecrets(on)).PAGES_SLACK_BOT_TOKEN, "repaired-bot");
  assert.equal(sts.calls.count, 2);
});

test("a denied bundle fails the read and leaves the deployment's values unused", async () => {
  const calls = { count: 0, requests: [] };
  const sts = binding((request, count) => (count === 1 ? denied() : full()), calls);
  const env = legacyEnv({ STS: sts });
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.match(error.message, /bundle returned denied/);
    for (const value of [KEYRING, EXCHANGE, SLACK_BOT, SLACK_SIGNING])
      assert.equal(error.message.includes(value), false);
    return true;
  });
  const secured = await withPagesSecrets(env);
  assert.equal(calls.count, 2);
  assert.equal(secured.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);
});

test("an unrecognized bundle status fails with a bounded message and never serves stale values", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const sts = binding((request, count) =>
    count === 1 ? full() : { status: "leaky-secret-status", secrets: {} },
  );
  const env = legacyEnv({ STS: sts });
  await withPagesSecrets(env);
  clock.advance(5 * 60 * 1000);
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.message, "Pages secrets are unavailable: bundle failed");
    assert.equal(error.message.includes("leaky"), false);
    return true;
  });
});

test("a stale bundle is accepted within 24 hours and fails closed once its fetchedAt ages past 24 hours", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const calls = { count: 0, requests: [] };
  const initialFetchedAt = new Date().toISOString();
  const env = legacyEnv({
    STS: binding(
      (request, count) =>
        count === 1
          ? bundle(
              {
                NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
                PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
                PAGES_SLACK_BOT_TOKEN: SLACK_BOT,
                PAGES_SLACK_SIGNING_SECRET: SLACK_SIGNING,
              },
              { stale: true, fetchedAt: initialFetchedAt },
            )
          : {
              status: "not_modified",
              etag: `"${"a".repeat(24)}"`,
              stale: true,
              fetchedAt: initialFetchedAt,
            },
      calls,
    ),
  });

  const first = await withPagesSecrets(env);
  assert.equal(calls.count, 1);
  assert.equal(first.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);

  // Stale bundle stays cached for the 5-minute TTL so an Infisical hiccup does not flood STS.
  clock.advance(4 * 60 * 1000);
  await withPagesSecrets(env);
  assert.equal(calls.count, 1);

  // Revalidation with stale not_modified keeps serving within the 24-hour ceiling.
  clock.advance(2 * 60 * 1000);
  const refreshed = await withPagesSecrets(env);
  assert.equal(calls.count, 2);
  assert.equal(refreshed.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);

  // Once fetchedAt crosses 24 hours without a fresh confirmation, fail closed as transient
  // and purge the cache so a subsequent unavailable cannot serve it again.
  clock.advance(24 * 60 * 60 * 1000);
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.transient, true);
    assert.match(error.message, /bundle is stale/);
    return true;
  });
});

test("a stale ok bundle replaces a fresh cache with rotated keys, requires its own fetchedAt, and refuses far-future timestamps", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);

  // Stale ok with rotated keyring replaces warm cache.
  let response = full();
  const env = legacyEnv({ STS: binding(() => response) });
  assert.equal((await withPagesSecrets(env)).NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);

  clock.advance(5 * 60 * 1000);
  response = bundle(
    {
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: OTHER_KEYRING,
      PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
    },
    { etag: `"${"b".repeat(24)}"`, stale: true, fetchedAt: new Date(Date.now()).toISOString() },
  );
  assert.equal((await withPagesSecrets(env)).NOTEBOOK_CLOUD_APP_SESSION_KEYS, OTHER_KEYRING);

  // Stale ok missing fetchedAt cannot borrow the warm cache's age.
  clock.advance(5 * 60 * 1000);
  response = bundle(
    {
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
      PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
    },
    { etag: `"${"c".repeat(24)}"`, stale: true, fetchedAt: "" },
  );
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.transient, true);
    assert.match(error.message, /bundle is stale/);
    return true;
  });

  // Far-future fetchedAt (> 5 minutes ahead) is refused as non-transient config/clock fault.
  response = bundle(
    {
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
      PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
    },
    { stale: true, fetchedAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() },
  );
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.transient, false);
    assert.match(error.message, /timestamp is in the future/);
    return true;
  });
});

test("cold unavailable retries only on retryAfterSeconds <= 1, skips retry on longer hints, and never retries cold timeouts", async (t) => {
  // Short cold-fill hint (retryAfterSeconds: 1) retries once and succeeds.
  let shortAttempts = 0;
  const shortEnv = legacyEnv({
    STS: {
      async getBundle() {
        shortAttempts += 1;
        if (shortAttempts === 1) return { status: "unavailable", retryAfterSeconds: 1 };
        return full();
      },
    },
  });
  const recovered = await withPagesSecrets(shortEnv);
  assert.equal(shortAttempts, 2);
  assert.equal(recovered.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);

  // Longer backoff hint (retryAfterSeconds: 60) does not retry and preserves the hint.
  let longAttempts = 0;
  const longEnv = legacyEnv({
    STS: {
      async getBundle() {
        longAttempts += 1;
        return { status: "unavailable", retryAfterSeconds: 60 };
      },
    },
  });
  await assert.rejects(withPagesSecrets(longEnv), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.transient, true);
    assert.equal(error.retryAfterSeconds, 60);
    return true;
  });
  assert.equal(longAttempts, 1);

  // Cold timeout fails after one 5s attempt without retrying.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let timeoutAttempts = 0;
  const timeoutEnv = legacyEnv({
    STS: {
      getBundle() {
        timeoutAttempts += 1;
        return new Promise(() => {});
      },
    },
  });
  const pending = withPagesSecrets(timeoutEnv);
  t.mock.timers.tick(5000);
  await assert.rejects(pending, /bundle timed out/);
  assert.equal(timeoutAttempts, 1);
});

test("a not-modified answer revalidates with the cached etag and keeps the values", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const calls = { count: 0, requests: [] };
  const sts = binding(
    (request, count) =>
      count === 1
        ? full()
        : {
            status: "not_modified",
            etag: `"${"a".repeat(24)}"`,
            stale: false,
            fetchedAt: new Date().toISOString(),
          },
    calls,
  );
  const env = legacyEnv({ STS: sts });

  const first = await withPagesSecrets(env);
  assert.equal(calls.count, 1);
  assert.equal(calls.requests[0].ifNoneMatch, undefined);

  clock.advance(4 * 60 * 1000);
  await withPagesSecrets(env);
  assert.equal(calls.count, 1, "a fresh bundle is not revalidated");

  clock.advance(2 * 60 * 1000);
  const refreshed = await withPagesSecrets(env);
  assert.equal(calls.count, 2);
  assert.equal(calls.requests[1].ifNoneMatch, `"${"a".repeat(24)}"`);
  assert.equal(refreshed.NOTEBOOK_CLOUD_APP_SESSION_KEYS, first.NOTEBOOK_CLOUD_APP_SESSION_KEYS);

  await withPagesSecrets(env);
  assert.equal(calls.count, 2, "the refreshed bundle is fresh again");
});

test("an unavailable bundle serves the last good values for 24 hours, then fails closed", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const calls = { count: 0, requests: [] };
  const sts = binding(
    (request, count) => (count === 1 ? full() : { status: "unavailable", reason: "internal" }),
    calls,
  );
  const env = legacyEnv({ STS: sts });
  await withPagesSecrets(env);

  clock.advance(5 * 60 * 1000);
  const stale = await withPagesSecrets(env);
  assert.equal(stale.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
  assert.equal(calls.count, 2);
  await withPagesSecrets(env);
  assert.equal(calls.count, 3, "an outage does not extend the cache");

  clock.advance(24 * 60 * 60 * 1000);
  await assert.rejects(withPagesSecrets(env), /bundle returned unavailable/);
});

test("queued work revalidates a cache hit when it expires before the slot runs", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const sts = binding((request, count) =>
    count === 1 ? full() : full({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: OTHER_KEYRING }),
  );
  const env = legacyEnv({ STS: sts });
  await withPagesSecrets(env);
  clock.advance(5 * 60 * 1000 - 1);
  const consume = prepareQueuedPagesSecrets(env);
  clock.advance(1);
  assert.equal((await consume()).NOTEBOOK_CLOUD_APP_SESSION_KEYS, OTHER_KEYRING);
  assert.equal(sts.calls.count, 2);
});

test("queued work consumes its own completed refresh during an outage", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const sts = binding((request, count) => (count === 1 ? full() : { status: "unavailable" }));
  const env = legacyEnv({ STS: sts });
  await withPagesSecrets(env);
  clock.advance(5 * 60 * 1000);
  const consume = prepareQueuedPagesSecrets(env);
  assert.equal((await consume()).PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
  assert.equal(sts.calls.count, 2);
});

test("a denied bundle never serves the last good values", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const sts = binding((request, count) => (count === 1 ? full() : denied()));
  const env = legacyEnv({ STS: sts });
  await withPagesSecrets(env);
  clock.advance(5 * 60 * 1000);
  await assert.rejects(withPagesSecrets(env), /bundle returned denied/);
});

test("a refusal clears the cached grant until a fresh bundle confirms recovery", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  for (const refusal of [
    denied(),
    full({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: "invalid" }),
    { status: "not_modified", stale: false, etag: "other" },
  ]) {
    const env = legacyEnv({ STS: binding(() => result) });
    let result = full();
    await withPagesSecrets(env);
    clock.advance(5 * 60 * 1000);
    result = refusal;
    await assert.rejects(withPagesSecrets(env), PagesSecretsError);
    result = { status: "unavailable" };
    await assert.rejects(withPagesSecrets(env), /unavailable/);
    result = full({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: OTHER_KEYRING });
    assert.equal((await withPagesSecrets(env)).NOTEBOOK_CLOUD_APP_SESSION_KEYS, OTHER_KEYRING);
  }
});

test("overlapping refreshes and queued work respect the latest confirmed keyring", async (t) => {
  const clock = frozenClock();
  t.after(clock.restore);
  const earlier = Promise.withResolvers();
  let result = full();
  const env = legacyEnv({ STS: binding(() => result) });
  await withPagesSecrets(env);
  clock.advance(5 * 60 * 1000);
  result = earlier.promise;
  const queued = prepareQueuedPagesSecrets(env);
  await Promise.resolve();
  result = full({ NOTEBOOK_CLOUD_APP_SESSION_KEYS: OTHER_KEYRING });
  await withPagesSecrets(env);
  earlier.resolve(full());
  assert.equal((await queued()).NOTEBOOK_CLOUD_APP_SESSION_KEYS, OTHER_KEYRING);
  assert.equal((await withPagesSecrets(env)).NOTEBOOK_CLOUD_APP_SESSION_KEYS, OTHER_KEYRING);
});

test("a present but invalid binding fails configuration for direct and queued work", async () => {
  const env = legacyEnv({ STS: {} });
  await assert.rejects(withPagesSecrets(env), /invalid STS binding/);
  await assert.rejects(prepareQueuedPagesSecrets(env)(), /invalid STS binding/);
});

test("health refuses a missing, empty, or malformed broker keyring and retries after recovery", async () => {
  const request = new Request("https://pages.invalid/health");
  const ctx = { waitUntil() {} };
  for (const values of [
    {},
    { NOTEBOOK_CLOUD_APP_SESSION_KEYS: "" },
    { NOTEBOOK_CLOUD_APP_SESSION_KEYS: "malformed keyring" },
  ]) {
    let result = bundle({
      PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
      PAGES_SLACK_BOT_TOKEN: SLACK_BOT,
      PAGES_SLACK_SIGNING_SECRET: SLACK_SIGNING,
      ...values,
    });
    const sts = binding(() => result);
    const env = legacyEnv({
      STS: sts,
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    });
    const response = await worker.fetch(request, env, ctx);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).code, "server_misconfigured");

    result = full();
    assert.equal((await worker.fetch(request, env, ctx)).status, 200);
    assert.equal(sts.calls.count, 2, "the rejected bundle did not enter the cache");
  }
});

test("a timed-out refresh serves the cached bundle only within its stale limit and disposes late results", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const late = Promise.withResolvers();
  let result = full();
  const env = legacyEnv({ STS: binding(() => result) });
  await withPagesSecrets(env);
  t.mock.timers.tick(5 * 60 * 1000);
  result = late.promise;
  const refresh = withPagesSecrets(env);
  t.mock.timers.tick(5000);
  assert.equal((await refresh).NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);
  const disposed = Promise.withResolvers();
  late.resolve({ ...full(), [Symbol.dispose]: disposed.resolve });
  await disposed.promise;

  t.mock.timers.tick(24 * 60 * 60 * 1000);
  result = new Promise(() => {});
  const expired = withPagesSecrets(env);
  t.mock.timers.tick(5000);
  await assert.rejects(expired, /bundle timed out/);
});

test("a successful RPC result is disposed", async () => {
  let disposed = 0;
  const result = full();
  result[Symbol.dispose] = () => {
    disposed += 1;
  };
  await withPagesSecrets(legacyEnv({ STS: binding(result) }));
  assert.equal(disposed, 1);
});

test("a refused RPC result is disposed too", async () => {
  let disposed = 0;
  const result = denied();
  result[Symbol.dispose] = () => {
    disposed += 1;
  };
  await assert.rejects(withPagesSecrets(legacyEnv({ STS: binding(result) })), PagesSecretsError);
  assert.equal(disposed, 1);
});

test("a single cold-start transport failure retries automatically, and persistent failures stay uncached", async () => {
  let singleAttempts = 0;
  const singleEnv = legacyEnv({
    STS: {
      async getBundle() {
        singleAttempts += 1;
        if (singleAttempts === 1) throw new Error("rpc closed");
        return full();
      },
    },
  });
  const recovered = await withPagesSecrets(singleEnv);
  assert.equal(singleAttempts, 2);
  assert.equal(recovered.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);

  let persistentAttempts = 0;
  const persistentEnv = legacyEnv({
    STS: {
      async getBundle() {
        persistentAttempts += 1;
        if (persistentAttempts <= 2) throw new Error("rpc closed");
        return full();
      },
    },
  });
  await assert.rejects(withPagesSecrets(persistentEnv), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.transient, true);
    assert.match(error.message, /bundle returned unavailable/);
    return true;
  });
  const secured = await withPagesSecrets(persistentEnv);
  assert.equal(persistentAttempts, 3);
  assert.equal(secured.PAGES_KILO_EXCHANGE_SECRET, EXCHANGE);
});

test("the serving entrypoint reads both secrets from STS, not from the Worker vars", async () => {
  const request = new Request("https://pages.invalid/health");
  const ctx = { waitUntil() {} };
  const ok = await worker.fetch(
    request,
    legacyEnv({
      STS: binding(full()),
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
      // These would fail the entrypoint check; only the bundle's may pass.
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: "not a keyring",
      PAGES_KILO_EXCHANGE_SECRET: "short",
    }),
    ctx,
  );
  assert.equal(ok.status, 200);

  const deniedResponse = await worker.fetch(
    request,
    legacyEnv({
      STS: binding(denied()),
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    }),
    ctx,
  );
  assert.equal(deniedResponse.status, 500);
  assert.equal((await deniedResponse.json()).code, "server_misconfigured");

  const unavailableResponse = await worker.fetch(
    request,
    legacyEnv({
      STS: binding({ status: "unavailable", reason: "internal", retryAfterSeconds: 60 }),
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    }),
    ctx,
  );
  assert.equal(unavailableResponse.status, 503);
  assert.equal(unavailableResponse.headers.get("retry-after"), "60");
  assert.deepEqual(await unavailableResponse.json(), {
    error: "Pages is temporarily unavailable",
    code: "secrets_unavailable",
    retryable: true,
    retry_after_ms: 60000,
  });

  const expiredStaleResponse = await worker.fetch(
    request,
    legacyEnv({
      STS: binding(
        bundle(
          {
            NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
            PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
          },
          { stale: true, fetchedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() },
        ),
      ),
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    }),
    ctx,
  );
  assert.equal(expiredStaleResponse.status, 503);
  assert.equal(expiredStaleResponse.headers.get("retry-after"), "5");
  assert.equal((await expiredStaleResponse.json()).code, "secrets_unavailable");
});

test("a Durable Object request reads the bundle before doing its work", async () => {
  const space = new Space(
    { id: { name: "space" }, storage: { get: async () => null, put: async () => {} } },
    {
      STS: binding(denied()),
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
      PAGES_KILO_EXCHANGE_SECRET: EXCHANGE,
    },
  );
  await assert.rejects(
    space.fetch(new Request("https://pages.invalid/internal/space/policy")),
    PagesSecretsError,
  );
});
