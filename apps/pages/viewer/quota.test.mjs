import assert from "node:assert/strict";
import { test } from "node:test";
import { quotaBanner, quotaUsage, trashCount, usageLabel } from "./quota.ts";

test("usage warns from 90% of the limit, and says when it is full or off", () => {
  const level = (limit, count) => quotaUsage({ limit, count }).level;
  assert.equal(level(250, 224), "ok");
  assert.equal(level(250, 225), "near");
  assert.equal(level(250, 250), "full");
  assert.equal(level(250, 251), "full");
  assert.equal(level(0, 4), "off");
  assert.equal(usageLabel(quotaUsage({ limit: 1000, count: 818 })), "818 of 1,000 Pages");
  assert.equal(usageLabel(quotaUsage({ limit: 1, count: 1 })), "1 of 1 Page");
});

test("the banner shows only once no new Page can be made", () => {
  const banner = (limit, count) => quotaBanner(quotaUsage({ limit, count }));
  assert.equal(banner(250, 100), null);
  assert.equal(banner(250, 249), null);
  assert.equal(
    banner(1000, 1000),
    "You're using 1,000 of 1,000 Pages, the limit for this alpha release. Move Pages to Trash to make room for new ones.",
  );
  assert.equal(banner(0, 4), "Creating Pages is turned off for this account.");
  assert.equal(quotaBanner(null), null);
});

test("a missing or malformed quota shows nothing", () => {
  for (const quota of [
    undefined,
    null,
    {},
    { limit: "250", count: 249 },
    { limit: 250 },
    { limit: -1, count: 0 },
    { limit: 250, count: 1.5 },
  ])
    assert.equal(quotaUsage(quota), null, JSON.stringify(quota));
});

test("the Trash count is 0 unless the quota carries a whole number of Pages", () => {
  assert.equal(trashCount({ limit: 250, count: 0, trash_count: 4 }), 4);
  for (const quota of [undefined, null, {}, ...["4", -1, 1.5, 0].map((n) => ({ trash_count: n }))])
    assert.equal(trashCount(quota), 0);
});
