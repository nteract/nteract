import assert from "node:assert/strict";
import { test } from "node:test";
import { configuredStarters } from "./starter-pages.ts";
test("starter configuration preserves the chosen order, filters unknown IDs, and accepts an empty picker", () => {
  assert.deepEqual(configuredStarters(undefined), ["focus", "design", "dashboard"]);
  assert.deepEqual(configuredStarters(""), []);
  assert.deepEqual(configuredStarters(" dashboard,unknown,focus,dashboard "), [
    "dashboard",
    "focus",
  ]);
  assert.deepEqual(configuredStarters("unknown"), []);
});
