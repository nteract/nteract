import assert from "node:assert/strict";
import { test } from "node:test";
import { Space } from "./spaces.ts";
import worker from "./index.ts";
import { PagesSecretsError, withPagesSecrets } from "./sts-secrets.ts";

const KEYRING = JSON.stringify({ active: "k2", keys: { k1: "a".repeat(32), k2: "b".repeat(32) } });
const OTHER_KEYRING = JSON.stringify({ active: "k1", keys: { k1: "c".repeat(40) } });
const SECRETS = {
  NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
  PAGES_KILO_EXCHANGE_SECRET: "kilo-exchange-secret-0123456789-abcdef",
  PAGES_SLACK_BOT_TOKEN: "xoxb-sts-token",
  PAGES_SLACK_SIGNING_SECRET: "slack-signing-secret-0123456789",
};

function bundle(values = SECRETS, overrides = {}) {
  return {
    status: "ok",
    workload: "pages-dev",
    environment: "production",
    etag: `"${"a".repeat(24)}"`,
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, { value, version: 1 }]),
    ),
    missing: [],
    ...overrides,
  };
}

function binding(result, calls = { count: 0 }) {
  return {
    calls,
    async getBundle() {
      calls.count += 1;
      if (typeof result === "function") return result();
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
    PAGES_SLACK_BOT_TOKEN: "xoxb-legacy-token",
    PAGES_SLACK_SIGNING_SECRET: "legacy-signing-secret-0123456789",
    ...overrides,
  };
}

test("the STS bundle replaces every named Pages secret and is read once per isolate", async () => {
  const calls = { count: 0 };
  const env = legacyEnv({ STS: binding(bundle(), calls), PAGES_SECRETS_SOURCE: "sts" });
  const first = await withPagesSecrets(env);
  const second = await withPagesSecrets(env);
  assert.equal(calls.count, 1);
  for (const name of Object.keys(SECRETS)) assert.equal(first[name], SECRETS[name], name);
  assert.equal(Object.hasOwn(first, "NOTEBOOK_CLOUD_APP_SESSION_SECRET"), false);
  assert.equal(second.PAGES_SLACK_BOT_TOKEN, SECRETS.PAGES_SLACK_BOT_TOKEN);
});

test("a bundle read in flight is not shared with another request", async () => {
  let calls = 0;
  const env = legacyEnv({
    PAGES_SECRETS_SOURCE: "sts",
    STS: {
      async getBundle() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return bundle();
      },
    },
  });
  const [first, second] = await Promise.all([withPagesSecrets(env), withPagesSecrets(env)]);
  assert.equal(calls, 2);
  assert.equal(first.PAGES_KILO_EXCHANGE_SECRET, SECRETS.PAGES_KILO_EXCHANGE_SECRET);
  assert.equal(second.PAGES_KILO_EXCHANGE_SECRET, SECRETS.PAGES_KILO_EXCHANGE_SECRET);
});

test("a name the bundle does not carry removes the deployment's copy instead of falling back", async () => {
  const env = legacyEnv({
    PAGES_SECRETS_SOURCE: "sts",
    STS: binding(
      bundle({
        NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
        PAGES_KILO_EXCHANGE_SECRET: SECRETS.PAGES_KILO_EXCHANGE_SECRET,
      }),
    ),
  });
  const secured = await withPagesSecrets(env);
  assert.equal(secured.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);
  assert.equal(Object.hasOwn(secured, "PAGES_SLACK_BOT_TOKEN"), false);
  assert.equal(Object.hasOwn(secured, "PAGES_SLACK_SIGNING_SECRET"), false);
});

test("the bundle supplies only the four named Pages secrets", async () => {
  const env = legacyEnv({
    PAGES_SECRETS_SOURCE: "sts",
    UNRELATED_VAR: "kept",
    STS: binding(bundle({ ...SECRETS, SOME_OTHER_SECRET: "not-a-pages-secret" })),
  });
  const secured = await withPagesSecrets(env);
  assert.equal(secured.UNRELATED_VAR, "kept");
  assert.equal(Object.hasOwn(secured, "SOME_OTHER_SECRET"), false);
});

test("a denied bundle fails the read and leaves the deployment's values unused", async () => {
  const env = legacyEnv({ STS: binding(denied()), PAGES_SECRETS_SOURCE: "sts" });
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.match(error.message, /bundle returned denied/);
    for (const value of Object.values(SECRETS)) assert.equal(error.message.includes(value), false);
    return true;
  });
});

test("an unrecognized bundle status fails with a bounded message", async () => {
  const env = legacyEnv({
    STS: binding({ status: "leaky-secret-status", secrets: {} }),
    PAGES_SECRETS_SOURCE: "sts",
  });
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.message, "Pages secrets are unavailable: bundle failed");
    assert.equal(error.message.includes("leaky"), false);
    return true;
  });
});

test("a stale bundle is rejected for the keyring and not cached", async () => {
  let calls = 0;
  const env = legacyEnv({
    PAGES_SECRETS_SOURCE: "sts",
    STS: {
      async getBundle() {
        calls += 1;
        return calls === 1 ? bundle(SECRETS, { stale: true }) : bundle();
      },
    },
  });
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.match(error.message, /bundle is stale/);
    return true;
  });
  const secured = await withPagesSecrets(env);
  assert.equal(calls, 2);
  assert.equal(secured.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);
});

test("health refuses a missing, empty, or malformed broker keyring and retries after recovery", async () => {
  const request = new Request("https://pages.invalid/health");
  const ctx = { waitUntil() {} };
  for (const values of [
    {},
    { NOTEBOOK_CLOUD_APP_SESSION_KEYS: "" },
    { NOTEBOOK_CLOUD_APP_SESSION_KEYS: "malformed keyring" },
  ]) {
    let result = bundle(values);
    const sts = binding(() => result);
    const env = legacyEnv({
      STS: sts,
      PAGES_SECRETS_SOURCE: "sts",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    });
    const response = await worker.fetch(request, env, ctx);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).code, "server_misconfigured");

    result = bundle();
    assert.equal((await worker.fetch(request, env, ctx)).status, 200);
    assert.equal(sts.calls.count, 2, "the rejected bundle did not enter the cache");
  }
});

test("a successful RPC result is disposed", async () => {
  let disposed = 0;
  const result = bundle();
  result[Symbol.dispose] = () => {
    disposed += 1;
  };
  await withPagesSecrets(legacyEnv({ STS: binding(result), PAGES_SECRETS_SOURCE: "sts" }));
  assert.equal(disposed, 1);
});

test("a transport failure is not cached and the next read retries", async () => {
  let attempts = 0;
  const env = legacyEnv({
    PAGES_SECRETS_SOURCE: "sts",
    STS: {
      async getBundle() {
        attempts += 1;
        if (attempts === 1) throw new Error("rpc closed");
        return bundle();
      },
    },
  });
  await assert.rejects(withPagesSecrets(env), PagesSecretsError);
  const secured = await withPagesSecrets(env);
  assert.equal(attempts, 2);
  assert.equal(secured.PAGES_KILO_EXCHANGE_SECRET, SECRETS.PAGES_KILO_EXCHANGE_SECRET);
});

test("a deployment without the selector keeps its configured vars even with a binding", async () => {
  const sts = binding(denied());
  const env = legacyEnv({ STS: sts });
  assert.equal(await withPagesSecrets(env), env);
  assert.equal(sts.calls.count, 0);
});

test("PAGES_SECRETS_SOURCE=sts fails closed without the STS binding", async () => {
  const env = legacyEnv({ PAGES_SECRETS_SOURCE: "sts" });
  await assert.rejects(withPagesSecrets(env), (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.match(error.message, /STS binding is missing/);
    return true;
  });
});

test("an unknown PAGES_SECRETS_SOURCE refuses every read", async () => {
  const env = legacyEnv({ STS: binding(bundle()), PAGES_SECRETS_SOURCE: "vars" });
  await assert.rejects(withPagesSecrets(env), PagesSecretsError);
});

test("the serving entrypoint reads the keyring from STS, not from the Worker vars", async () => {
  const request = new Request("https://pages.invalid/health");
  const ctx = { waitUntil() {} };
  const ok = await worker.fetch(
    request,
    legacyEnv({
      STS: binding(bundle()),
      PAGES_SECRETS_SOURCE: "sts",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
      // This keyring would fail the entrypoint check; only the bundle's can pass.
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: "not a keyring",
    }),
    ctx,
  );
  assert.equal(ok.status, 200);

  const deniedResponse = await worker.fetch(
    request,
    legacyEnv({
      STS: binding(denied()),
      PAGES_SECRETS_SOURCE: "sts",
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    }),
    ctx,
  );
  assert.equal(deniedResponse.status, 500);
  assert.equal((await deniedResponse.json()).code, "server_misconfigured");
});

test("a Durable Object request reads the bundle before doing its work", async () => {
  const space = new Space(
    { id: { name: "space" }, storage: { get: async () => null, put: async () => {} } },
    {
      STS: binding(denied()),
      PAGES_SECRETS_SOURCE: "sts",
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: KEYRING,
    },
  );
  await assert.rejects(
    space.fetch(new Request("https://pages.invalid/internal/space/policy")),
    PagesSecretsError,
  );
});
