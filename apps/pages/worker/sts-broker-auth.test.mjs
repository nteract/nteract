import assert from "node:assert/strict";
import { test } from "node:test";
import {
  brokerCaller,
  brokerCallerProof,
  brokerMintBinding,
  brokerProofKey,
} from "./sts-broker-auth.ts";
import { PagesSecretsError, prepareQueuedPagesSecrets, withPagesSecrets } from "./sts-secrets.ts";
import { KiloUnavailable, mintServiceToken } from "./sts-tokens.ts";

const KEY = `${"k".repeat(32)}-pages-dev-test-key`;
const NOW = 1_700_000_000_000; // bucket 56666666
// `v2.` + base64url(HMAC-SHA384(KEY, "v2\nSecretsBroker\n<method>\nproduction\npages\n56666666")).
const GET_BUNDLE_PROOF = "v2.V0V8w4044-uQPvK_2SKwY4JxnBf65UWl-g7Jv6N2LzbFI0Olos3zqCTsi9ihhlSS";
const MINT_TOKENS_PROOF = "v2.lLzp9RaFZDggNk2tlGtCpEHlxjTbv6P-Hna5hJdmcJQlPFFTeQh1cUItO1suh13w";
// `v2.` + base64url(HMAC-SHA384(KEY, "v2\nSecretsBroker\n<method>\nproduction\npages-dev\n56666666")).
const PAGES_DEV_GET_BUNDLE_PROOF =
  "v2.2k4lw9U5_jj5ZCl93AFQi87SYlAY31pUzTL67I8yUmAxki2ZpdkGywMeDWznOGsz";
const PAGES_DEV_MINT_TOKENS_PROOF =
  "v2.bQK_F-7CCmeHFC2vr7nPTLCyh4HZOaArAbwcYJ3BEz5aSMTYEKQkVtV48zO81gSH";
const KEYRING = JSON.stringify({ active: "k1", keys: { k1: "a".repeat(32) } });
const TARGET = { audience: "web", scope: "web:pages-auth.exchange" };

function withClock(now, run) {
  const real = Date.now;
  Date.now = () => now;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      Date.now = real;
    });
}

function bundleBinding(calls) {
  return {
    async getBundle(...args) {
      calls.push(args);
      return {
        status: "ok",
        workload: "pages",
        environment: "production",
        etag: `"${"a".repeat(24)}"`,
        stale: false,
        fetchedAt: new Date(Date.now()).toISOString(),
        secrets: { NOTEBOOK_CLOUD_APP_SESSION_KEYS: { value: KEYRING, version: 1 } },
        missing: [],
      };
    },
  };
}

function mintBinding(calls) {
  return {
    async mintTokens(...args) {
      calls.push(args);
      return { status: "ok", tokens: [{ status: "issued", ...TARGET, token: "service-token" }] };
    },
  };
}

test("the proof is the exact v2 HMAC-SHA384 vector for each method and bucket", async () => {
  assert.equal(await brokerCallerProof(KEY, "getBundle", NOW), GET_BUNDLE_PROOF);
  assert.equal(await brokerCallerProof(KEY, "mintTokens", NOW), MINT_TOKENS_PROOF);
  assert.equal(
    await brokerCallerProof(KEY, "getBundle", NOW, "pages-dev"),
    PAGES_DEV_GET_BUNDLE_PROOF,
  );
  assert.equal(
    await brokerCallerProof(KEY, "mintTokens", NOW, "pages-dev"),
    PAGES_DEV_MINT_TOKENS_PROOF,
  );
  const lastInBucket = NOW + 29_999 - (NOW % 30_000);
  assert.equal(await brokerCallerProof(KEY, "getBundle", lastInBucket), GET_BUNDLE_PROOF);
  assert.notEqual(await brokerCallerProof(KEY, "getBundle", NOW + 30_000), GET_BUNDLE_PROOF);
  assert.match(GET_BUNDLE_PROOF, /^v2\.[A-Za-z0-9_-]{64}$/);
});

test("an absent or empty key sends no proof; a malformed key fails closed", () => {
  assert.equal(brokerProofKey({}), undefined);
  assert.equal(brokerProofKey({ STS_BROKER_CALLER_HMAC_KEY: "" }), undefined);
  assert.equal(brokerProofKey({ STS_BROKER_CALLER_HMAC_KEY: KEY }), KEY);
  for (const bad of ["k".repeat(31), `${"k".repeat(32)} x`, "k".repeat(513), 42]) {
    assert.throws(
      () => brokerProofKey({ STS_BROKER_CALLER_HMAC_KEY: bad }),
      (error) => {
        assert.doesNotMatch(String(error), /kkkk/);
        return true;
      },
    );
  }
});

test("getBundle keeps one argument without a key and appends the proof with one", async () => {
  await withClock(NOW, async () => {
    for (const key of [undefined, ""]) {
      const calls = [];
      await withPagesSecrets({ STS: bundleBinding(calls), STS_BROKER_CALLER_HMAC_KEY: key });
      assert.deepEqual(calls, [[{}]]);
    }
    const calls = [];
    const env = await withPagesSecrets({
      STS: bundleBinding(calls),
      STS_BROKER_CALLER_HMAC_KEY: KEY,
    });
    assert.equal(env.NOTEBOOK_CLOUD_APP_SESSION_KEYS, KEYRING);
    assert.deepEqual(calls, [[{}, GET_BUNDLE_PROOF]]);
  });
});

test("a malformed key refuses direct and queued bundle reads even with a cached bundle", async () => {
  const calls = [];
  const STS = bundleBinding(calls);
  await withPagesSecrets({ STS });
  const env = { STS, STS_BROKER_CALLER_HMAC_KEY: "short" };
  const misconfigured = (error) => {
    assert.ok(error instanceof PagesSecretsError);
    assert.equal(error.transient, false);
    return true;
  };

  await assert.rejects(withPagesSecrets(env), misconfigured);
  const queued = prepareQueuedPagesSecrets(env);
  await assert.rejects(queued(), misconfigured);
  assert.deepEqual(calls, [[{}]]);
});

test("mintTokens keeps one argument without a key and appends the proof with one", async () => {
  await withClock(NOW, async () => {
    for (const key of [undefined, ""]) {
      const calls = [];
      const sts = mintBinding(calls);
      assert.equal(brokerMintBinding({ STS: sts, STS_BROKER_CALLER_HMAC_KEY: key }), sts);
      await mintServiceToken(
        brokerMintBinding({ STS: sts, STS_BROKER_CALLER_HMAC_KEY: key }),
        TARGET,
      );
      assert.deepEqual(calls, [[{ tokens: [TARGET] }]]);
    }
    const calls = [];
    const token = await mintServiceToken(
      brokerMintBinding({ STS: mintBinding(calls), STS_BROKER_CALLER_HMAC_KEY: KEY }),
      TARGET,
    );
    assert.equal(token, "service-token");
    assert.deepEqual(calls, [[{ tokens: [TARGET] }, MINT_TOKENS_PROOF]]);
  });
});

test("a malformed key refuses the mint before any RPC", async () => {
  const calls = [];
  await assert.rejects(
    () =>
      mintServiceToken(
        brokerMintBinding({
          STS: mintBinding(calls),
          STS_BROKER_CALLER_HMAC_KEY: "with space ".repeat(4),
        }),
        TARGET,
      ),
    KiloUnavailable,
  );
  assert.deepEqual(calls, []);
});

test("caller resolves STS_BROKER_CALLER, then PAGES_KILO_AUDIENCE, then pages", async () => {
  assert.equal(brokerCaller({}), "pages");
  assert.equal(brokerCaller({ PAGES_KILO_AUDIENCE: "pages-dev" }), "pages-dev");
  assert.equal(
    brokerCaller({ PAGES_KILO_AUDIENCE: "pages", STS_BROKER_CALLER: "pages-dev" }),
    "pages-dev",
  );
  assert.equal(
    brokerCaller({ PAGES_KILO_AUDIENCE: "pages-dev", STS_BROKER_CALLER: "" }),
    "pages-dev",
  );
  for (const bad of ["Pages", "pages_prod", "-pages", "a".repeat(64), 42]) {
    assert.throws(() => brokerCaller({ STS_BROKER_CALLER: bad }), /STS_BROKER_CALLER is malformed/);
  }

  await withClock(NOW, async () => {
    const bundleCalls = [];
    await withPagesSecrets({
      STS: bundleBinding(bundleCalls),
      STS_BROKER_CALLER_HMAC_KEY: KEY,
      PAGES_KILO_AUDIENCE: "pages-dev",
    });
    assert.deepEqual(bundleCalls, [[{}, PAGES_DEV_GET_BUNDLE_PROOF]]);

    const mintCalls = [];
    await mintServiceToken(
      brokerMintBinding({
        STS: mintBinding(mintCalls),
        STS_BROKER_CALLER_HMAC_KEY: KEY,
        PAGES_KILO_AUDIENCE: "pages-dev",
      }),
      TARGET,
    );
    assert.deepEqual(mintCalls, [[{ tokens: [TARGET] }, PAGES_DEV_MINT_TOKENS_PROOF]]);
  });
});

test("a malformed caller refuses getBundle and mintTokens before any RPC", async () => {
  const bundleCalls = [];
  await assert.rejects(
    withPagesSecrets({
      STS: bundleBinding(bundleCalls),
      STS_BROKER_CALLER_HMAC_KEY: KEY,
      STS_BROKER_CALLER: "Pages_Prod",
    }),
    (error) => error instanceof PagesSecretsError && error.transient === false,
  );
  assert.deepEqual(bundleCalls, []);

  const mintCalls = [];
  await assert.rejects(
    () =>
      mintServiceToken(
        brokerMintBinding({
          STS: mintBinding(mintCalls),
          STS_BROKER_CALLER_HMAC_KEY: KEY,
          STS_BROKER_CALLER: "Pages_Prod",
        }),
        TARGET,
      ),
    KiloUnavailable,
  );
  assert.deepEqual(mintCalls, []);
});
