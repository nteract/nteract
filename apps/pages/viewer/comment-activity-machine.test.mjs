import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_AUTO_BATCHES, initial, transition } from "./comment-activity-machine.mjs";

test("opening checks catalog batches, retains a failed cursor, then finishes", () => {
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

test("automatic crawl stops after MAX_AUTO_BATCHES and resumes on explicit more", () => {
  let step = { state: initial(), effects: [] };
  for (let i = 1; i <= MAX_AUTO_BATCHES; i++) {
    step = transition(step.state, {
      type: "loaded",
      answer: { pages: [{ page_id: `p-${i}` }], next_cursor: `cursor-${i}` },
    });
    if (i < MAX_AUTO_BATCHES) {
      assert.equal(step.state.name, "loading");
      assert.deepEqual(step.effects, [{ type: "load", cursor: `cursor-${i}` }]);
    }
  }
  assert.equal(step.state.name, "ready");
  assert.equal(step.state.cursor, `cursor-${MAX_AUTO_BATCHES}`);
  assert.deepEqual(step.effects, []);

  // Explicit `more` resumes from the retained cursor with a fresh batch budget.
  const resumed = transition(step.state, { type: "more" });
  assert.equal(resumed.state.name, "loading");
  assert.deepEqual(resumed.effects, [{ type: "load", cursor: `cursor-${MAX_AUTO_BATCHES}` }]);

  const finished = transition(resumed.state, {
    type: "loaded",
    answer: { pages: [{ page_id: "p-tail" }], next_cursor: null },
  });
  assert.equal(finished.state.name, "ready");
  assert.equal(finished.state.cursor, null);
  assert.deepEqual(finished.effects, []);
  assert.equal(transition(finished.state, { type: "more" }).state, finished.state);
});
