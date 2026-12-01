import assert from "node:assert/strict";
import { test } from "node:test";
import { commentInboxEnabled } from "./comment-inbox-gate.mjs";

test("the comment inbox is off by default and on only for the on values", () => {
  for (const value of ["true", "1", "on", "yes", " TRUE ", "On", "YES", true, 1])
    assert.equal(commentInboxEnabled({ PAGES_COMMENT_INBOX: value }), true, String(value));
  for (const value of [
    undefined,
    null,
    "",
    "  ",
    "false",
    "0",
    "off",
    "no",
    "2",
    "enabled",
    false,
    0,
  ])
    assert.equal(commentInboxEnabled({ PAGES_COMMENT_INBOX: value }), false, String(value));
  assert.equal(commentInboxEnabled({}), false);
  assert.equal(commentInboxEnabled(undefined), false);
});
