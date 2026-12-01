import assert from "node:assert/strict";
import { test } from "node:test";
import { commentInboxEnabled } from "./comment-inbox-gate.mjs";

test("the comment inbox is on by default and off for any value that does not say on", () => {
  for (const value of [
    undefined,
    null,
    "",
    "  ",
    "true",
    "1",
    "on",
    "yes",
    " TRUE ",
    "On",
    true,
    1,
  ])
    assert.equal(commentInboxEnabled({ PAGES_COMMENT_INBOX: value }), true, String(value));
  for (const value of ["false", "0", "off", "no", " FALSE ", "Off", "2", "disabled", false, 0])
    assert.equal(commentInboxEnabled({ PAGES_COMMENT_INBOX: value }), false, String(value));
  assert.equal(commentInboxEnabled({}), true);
  assert.equal(commentInboxEnabled(undefined), true);
});
