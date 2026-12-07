import assert from "node:assert/strict";
import test from "node:test";
import { KiloUnavailable, mintServiceToken } from "./sts-tokens.ts";

const TARGET = { audience: "web", scope: "web:pages-auth.exchange" };

function captureWarnings(t) {
  const warnings = [];
  t.mock.method(console, "warn", (...args) => {
    warnings.push(args.map(String).join(" "));
  });
  return () => warnings.map((line) => JSON.parse(line));
}

test("mints a token through a Cloudflare-style RPC proxy where the `in` operator returns false", async (t) => {
  const readWarnings = captureWarnings(t);
  let disposed = 0;
  let seenRequest = null;
  const binding = new Proxy(
    {},
    {
      has() {
        return false;
      },
      get(_target, prop) {
        if (prop !== "mintTokens") return undefined;
        return async (request) => {
          seenRequest = request;
          return new Proxy(
            {
              status: "ok",
              tokens: [
                new Proxy(
                  {
                    status: "issued",
                    audience: TARGET.audience,
                    scope: TARGET.scope,
                    token: "sts.rpc.proxy-token_1",
                  },
                  {
                    has() {
                      return false;
                    },
                  },
                ),
              ],
              [Symbol.dispose]() {
                disposed++;
              },
            },
            {
              has() {
                return false;
              },
            },
          );
        };
      },
    },
  );

  assert.equal("mintTokens" in binding, false);
  const token = await mintServiceToken(binding, TARGET);
  assert.equal(token, "sts.rpc.proxy-token_1");
  assert.deepEqual(seenRequest, { tokens: [TARGET] });
  assert.equal(disposed, 1);
  assert.deepEqual(readWarnings(), []);
});

test("logs binding_missing and throws KiloUnavailable when STS binding is absent", async (t) => {
  const readWarnings = captureWarnings(t);
  await assert.rejects(() => mintServiceToken(undefined, TARGET), KiloUnavailable);
  await assert.rejects(() => mintServiceToken({}, TARGET), KiloUnavailable);
  const events = readWarnings();
  assert.equal(events.length, 2);
  assert.equal(events[0].event, "pages.sts.v1");
  assert.equal(events[0].action, "token_mint.failed");
  assert.equal(events[0].reason, "binding_missing");
  assert.equal(events[0].audience, TARGET.audience);
  assert.equal(events[0].scope, TARGET.scope);
});

test("logs coded status failures and token denials without leaking tokens", async (t) => {
  const readWarnings = captureWarnings(t);
  const secretToken = "bad token with spaces";

  await assert.rejects(
    () =>
      mintServiceToken(
        {
          async mintTokens() {
            return { status: "unavailable", retryAfterSeconds: 5 };
          },
        },
        TARGET,
      ),
    KiloUnavailable,
  );

  await assert.rejects(
    () =>
      mintServiceToken(
        {
          async mintTokens() {
            return {
              status: "ok",
              tokens: [{ status: "denied", ...TARGET, reason: "scope_not_allowed" }],
            };
          },
        },
        TARGET,
      ),
    KiloUnavailable,
  );

  await assert.rejects(
    () =>
      mintServiceToken(
        {
          async mintTokens() {
            return {
              status: "ok",
              tokens: [{ status: "issued", ...TARGET, token: secretToken }],
            };
          },
        },
        TARGET,
      ),
    KiloUnavailable,
  );

  await assert.rejects(
    () =>
      mintServiceToken(
        {
          async mintTokens() {
            throw new Error("transport exploded with secret");
          },
        },
        TARGET,
      ),
    KiloUnavailable,
  );

  const events = readWarnings();
  assert.deepEqual(
    events.map((e) => ({ reason: e.reason, denied_reason: e.denied_reason })),
    [
      { reason: "sts_unavailable", denied_reason: undefined },
      { reason: "token_denied", denied_reason: "scope_not_allowed" },
      { reason: "invalid_response", denied_reason: undefined },
      { reason: "rpc_rejected", denied_reason: undefined },
    ],
  );
  assert.equal(JSON.stringify(events).includes(secretToken), false);
  assert.equal(JSON.stringify(events).includes("transport exploded"), false);
});

test("logs timeout and disposes late RPC results", async (t) => {
  const readWarnings = captureWarnings(t);
  const deferred = Promise.withResolvers();
  let disposed = 0;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = mintServiceToken(
      {
        mintTokens() {
          return deferred.promise;
        },
      },
      TARGET,
      50,
    );
    t.mock.timers.tick(50);
    await assert.rejects(() => pending, KiloUnavailable);

    deferred.resolve({
      status: "ok",
      tokens: [{ status: "issued", ...TARGET, token: "late.token" }],
      [Symbol.dispose]() {
        disposed++;
      },
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.equal(disposed, 1);
    const events = readWarnings();
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, "timeout");
  } finally {
    t.mock.timers.reset();
  }
});
