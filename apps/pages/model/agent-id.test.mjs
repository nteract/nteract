import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTOR_ID_LIMIT } from "./author.ts";
import {
  IDENTITY_PROVIDER,
  agentShortId,
  canonicalAgentId,
  normalizeAgentId,
  parseAgentId,
} from "./agent-id.ts";

test("canonicalAgentId and parseAgentId round-trip across all providers and special characters", () => {
  const rawIds = [
    "019e2a999999",
    "agent-7",
    "agent:chalkie",
    "a/b?c=1&d=2#frag",
    "100% ready",
    "αβγ-🤖",
  ];
  for (const provider of Object.values(IDENTITY_PROVIDER)) {
    for (const rawId of rawIds) {
      const canonical = canonicalAgentId(provider, rawId);
      assert.ok(canonical.startsWith(`agent:${provider}:`), canonical);
      assert.equal(canonical.split(":").length, 3, canonical);
      assert.deepEqual(parseAgentId(canonical), { provider, id: rawId });
      assert.equal(agentShortId(canonical), rawId);
    }
  }
});

test("canonicalAgentId rejects empty ids, unknown providers, and ids exceeding ACTOR_ID_LIMIT", () => {
  assert.throws(() => canonicalAgentId(IDENTITY_PROVIDER.AUTHSU, ""), RangeError);
  assert.throws(() => canonicalAgentId(/** @type {any} */ ("unknown"), "abc"), RangeError);
  assert.throws(
    () => canonicalAgentId(IDENTITY_PROVIDER.AUTHSU, /** @type {any} */ (null)),
    RangeError,
  );

  const prefixLen = "agent:authsu:".length;
  const maxRaw = "a".repeat(ACTOR_ID_LIMIT - prefixLen);
  const atLimit = canonicalAgentId(IDENTITY_PROVIDER.AUTHSU, maxRaw);
  assert.equal(atLimit.length, ACTOR_ID_LIMIT);
  assert.deepEqual(parseAgentId(atLimit), { provider: IDENTITY_PROVIDER.AUTHSU, id: maxRaw });

  assert.throws(() => canonicalAgentId(IDENTITY_PROVIDER.AUTHSU, `${maxRaw}b`), RangeError);
  // Percent-encoding expansion counts toward ACTOR_ID_LIMIT.
  const expandsOver = ":".repeat(Math.ceil((ACTOR_ID_LIMIT - prefixLen) / 3) + 1);
  assert.throws(() => canonicalAgentId(IDENTITY_PROVIDER.AUTHSU, expandsOver), RangeError);
});

test("parseAgentId rejects malformed, non-canonical, and invalid percent-encoded strings", () => {
  for (const bad of [
    "",
    "019e2a999999",
    "agent:chalkie",
    "agent:authsu:",
    "agent:authsu:a:b",
    "agent:AUTHSU:abc",
    "agent:unknown:abc",
    "user:authsu:abc",
    "agent:authsu:%E0%A4%A",
    "agent:authsu:%",
    "agent:authsu:%61bc",
    "agent:authsu:a/b",
    "agent:authsu:a b",
    /** @type {any} */ (null),
    /** @type {any} */ (undefined),
    /** @type {any} */ (123),
  ]) {
    assert.equal(parseAgentId(bad), null, String(bad));
  }
});

test("normalizeAgentId is idempotent on canonical ids, qualifies legacy ids, and falls back when over limit", () => {
  const canonical = canonicalAgentId(IDENTITY_PROVIDER.KILO, "bot-42");
  assert.equal(normalizeAgentId(canonical), canonical);
  assert.equal(normalizeAgentId(canonical, IDENTITY_PROVIDER.AUTHSU), canonical);

  assert.equal(normalizeAgentId("019e2a999999"), "agent:authsu:019e2a999999");
  assert.equal(normalizeAgentId("agent:chalkie"), "agent:authsu:agent%3Achalkie");
  assert.equal(normalizeAgentId("bot-42", IDENTITY_PROVIDER.KILO), "agent:kilo:bot-42");
  assert.equal(normalizeAgentId(""), "");

  // Legacy id near ACTOR_ID_LIMIT whose canonical form would exceed ACTOR_ID_LIMIT falls back to raw.
  const longLegacy = "x".repeat(ACTOR_ID_LIMIT);
  assert.equal(normalizeAgentId(longLegacy), longLegacy);
});

test("agentShortId returns decoded id for canonical ids and raw string for legacy ids", () => {
  assert.equal(agentShortId("agent:authsu:019e2a999999"), "019e2a999999");
  assert.equal(agentShortId("agent:authsu:agent%3Achalkie"), "agent:chalkie");
  assert.equal(agentShortId("019e2a999999"), "019e2a999999");
});
