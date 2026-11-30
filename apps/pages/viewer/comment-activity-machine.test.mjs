import assert from "node:assert/strict";
import { test } from "node:test";
import { initial, transition } from "./comment-activity-machine.mjs";

test("a catalog retry keeps its cursor; a refresh starts from an empty authorized listing", () => {
  const ready = transition(initial(), {
    type: "loaded",
    answer: { pages: [{ page_id: "a" }], next_cursor: "next" },
  }).state;
  const more = transition(ready, { type: "more" });
  assert.equal(more.effects[0].cursor, "next");
  assert.equal(transition(more.state, { type: "more" }).effects.length, 0);
  const failed = transition(more.state, { type: "failed" }).state;
  assert.equal(transition(failed, { type: "retry" }).effects[0].cursor, "next");
  assert.deepEqual(transition(failed, { type: "refresh" }).state, initial());
});
