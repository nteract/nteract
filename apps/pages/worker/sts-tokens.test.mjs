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

test("logs binding_missing and throws KiloUnavailable when STS binding is absent or non-callable", async (t) => {
  const readWarnings = captureWarnings(t);
  await assert.rejects(() => mintServiceToken(undefined, TARGET), KiloUnavailable);
  await assert.rejects(() => mintServiceToken({}, TARGET), KiloUnavailable);
  await assert.rejects(() => mintServiceToken({ mintTokens: "not-a-fn" }, TARGET), KiloUnavailable);
  const events = readWarnings();
  assert.equal(events.length, 3);
  assert.equal(events[0].event, "pages.sts.v1");
  assert.equal(events[0].action, "token_mint.failed");
  assert.equal(events[0].reason, "binding_missing");
  assert.equal(events[0].audience, TARGET.audience);
  assert.equal(events[0].scope, TARGET.scope);
});

test("logs coded status failures, unsafe denial reasons, and throwing getters without leaking secrets", async (t) => {
  const readWarnings = captureWarnings(t);
  const secretToken = "bad token with spaces";
  let disposedOnThrow = 0;

  for (const status of ["unavailable", "identity_rejected", "invalid_request", "unexpected"]) {
    await assert.rejects(
      () =>
        mintServiceToken(
          {
            async mintTokens() {
              return { status };
            },
          },
          TARGET,
        ),
      KiloUnavailable,
    );
  }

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
              tokens: [{ status: "denied", ...TARGET, reason: "unsafe-reason with spaces!" }],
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
            return {
              get status() {
                throw new Error("getter exploded with secret");
              },
              [Symbol.dispose]() {
                disposedOnThrow++;
              },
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

  assert.equal(disposedOnThrow, 1);
  const events = readWarnings();
  assert.deepEqual(
    events.map((e) => ({ reason: e.reason, denied_reason: e.denied_reason })),
    [
      { reason: "sts_unavailable", denied_reason: undefined },
      { reason: "sts_identity_rejected", denied_reason: undefined },
      { reason: "sts_invalid_request", denied_reason: undefined },
      { reason: "invalid_response", denied_reason: undefined },
      { reason: "token_denied", denied_reason: "scope_not_allowed" },
      { reason: "token_denied", denied_reason: undefined },
      { reason: "invalid_response", denied_reason: undefined },
      { reason: "invalid_response", denied_reason: undefined },
      { reason: "rpc_rejected", denied_reason: undefined },
    ],
  );
  assert.equal(JSON.stringify(events).includes(secretToken), false);
  assert.equal(JSON.stringify(events).includes("unsafe-reason"), false);
  assert.equal(JSON.stringify(events).includes("exploded"), false);
});

test("logs timeout once, disposes late RPC results, and suppresses late rejection logs", async (t) => {
  const readWarnings = captureWarnings(t);
  const deferredResolve = Promise.withResolvers();
  const deferredReject = Promise.withResolvers();
  let disposed = 0;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pendingResolve = mintServiceToken(
      {
        mintTokens() {
          return deferredResolve.promise;
        },
      },
      TARGET,
      50,
    );
    const pendingReject = mintServiceToken(
      {
        mintTokens() {
          return deferredReject.promise;
        },
      },
      TARGET,
      50,
    );
    t.mock.timers.tick(50);
    await assert.rejects(() => pendingResolve, KiloUnavailable);
    await assert.rejects(() => pendingReject, KiloUnavailable);

    deferredResolve.resolve({
      status: "ok",
      tokens: [{ status: "issued", ...TARGET, token: "late.token" }],
      [Symbol.dispose]() {
        disposed++;
      },
    });
    deferredReject.reject(new Error("late rejection"));
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.equal(disposed, 1);
    const events = readWarnings();
    assert.deepEqual(
      events.map((e) => e.reason),
      ["timeout", "timeout"],
    );
  } finally {
    t.mock.timers.reset();
  }
});
