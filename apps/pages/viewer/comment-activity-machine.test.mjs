import assert from "node:assert/strict";
import { test } from "node:test";
import { initial, transition } from "./comment-activity-machine.mjs";

test("opening checks every catalog batch, retains a failed cursor, then finishes", () => {
  const more = transition(initial(), {
    type: "loaded",
    answer: { pages: [{ page_id: "a" }], next_cursor: "next" },
  });
  assert.equal(more.state.name, "loading");
  assert.equal(more.effects[0].cursor, "next");
  const failed = transition(more.state, { type: "failed" }).state;
  const retry = transition(failed, { type: "retry" });
  assert.equal(retry.effects[0].cursor, "next");
  const ready = transition(retry.state, {
    type: "loaded",
    answer: { pages: [{ page_id: "b" }], next_cursor: null },
  });
  assert.equal(ready.state.name, "ready");
  assert.deepEqual(
    ready.state.pages.map((p) => p.page_id),
    ["a", "b"],
  );
  assert.deepEqual(ready.effects, []);
  assert.deepEqual(transition(ready.state, { type: "refresh" }).state, initial());
});
