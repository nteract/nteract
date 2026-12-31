import assert from "node:assert/strict";
import { test } from "node:test";
import { authorAgentSlug, extractMentionsFromText, normalizeMentionHandle } from "./mentions.ts";

test("normalizeMentionHandle accepts bare or @-prefixed handles and folds to canonical slugs", () => {
  assert.equal(normalizeMentionHandle("laptop"), "laptop");
  assert.equal(normalizeMentionHandle("@laptop"), "laptop");
  assert.equal(normalizeMentionHandle("  @Laptop  "), "laptop");
  assert.equal(normalizeMentionHandle("@kilo_bot"), "kilo-bot");
  assert.equal(normalizeMentionHandle("Kilo Code"), "kilo-code");
  assert.equal(normalizeMentionHandle("@a"), "a");
  for (const bad of [
    "",
    "   ",
    "@",
    "@@laptop",
    "@-laptop",
    "@laptop-",
    "@scope/pkg",
    "@a.b",
    "@" + "a".repeat(65),
    null,
    undefined,
    42,
  ])
    assert.equal(normalizeMentionHandle(bad), null, String(bad));
});

test("extractMentionsFromText finds unique handles while ignoring emails, domains, npm scopes and paths", () => {
  assert.deepEqual(
    extractMentionsFromText(
      "@laptop check this with @Reviewer, (@kilo_2), @kilo: and @Kilo's output! Also @a @b and @c,@d.",
    ),
    ["laptop", "reviewer", "kilo-2", "kilo", "a", "b", "c", "d"],
  );
  assert.deepEqual(
    extractMentionsFromText(
      "Contact alice@example.com or @example.com, install @nteract/pages, visit https://x.test/@kilo, skip @@dup, foo-@bar, and @trailing-.",
    ),
    [],
  );
  assert.deepEqual(extractMentionsFromText("@one @two @three @four", 2), ["one", "two"]);
  assert.deepEqual(extractMentionsFromText("", 8), []);
  assert.deepEqual(extractMentionsFromText("@one", 0), []);
});

test("authorAgentSlug returns a canonical slug only for named agents", () => {
  assert.equal(authorAgentSlug({ driver: "Browser" }, false), null);
  assert.equal(authorAgentSlug({ driver: "Kilo", agent: { name: "Kilo" } }, false), null);
  assert.equal(authorAgentSlug({ driver: "API" }, true), null);
  assert.equal(authorAgentSlug({ driver: "API", agent: { name: "Kilo Code" } }, true), "kilo-code");
  assert.equal(authorAgentSlug({ driver: "Claude Code" }, true), "claude-code");
});
