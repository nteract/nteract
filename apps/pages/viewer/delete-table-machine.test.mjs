// DeleteTableDialog's steps, as a pure machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANGED, initialDeleteTable, openingEffects, transition } from "./delete-table-machine.ts";

const preview = { title: "Runs", row_count: 2, page_count: 1, preview_token: "t1" };
const run = (events, state = initialDeleteTable()) =>
  events.reduce((step, event) => transition(step.state, event), { state, effects: [] });
const ready = { type: "previewed", requestId: 1, preview };
const confirm = { type: "confirm", nonce: "n1" };

test("a table is deleted only by confirming the preview that is shown", () => {
  assert.deepEqual(openingEffects(initialDeleteTable()), [{ type: "loadPreview", requestId: 1 }]);
  assert.equal(run([confirm]).state.name, "loading");
  assert.equal(run([{ ...ready, requestId: 2 }]).state.name, "loading", "another load's answer");
  const deleting = run([ready, confirm]);
  assert.deepEqual(deleting.effects, [{ type: "confirmDelete", token: "t1", nonce: "n1" }]);
  // Under way it can't be dismissed or sent twice.
  for (const type of ["close", "confirm", "retry"])
    assert.deepEqual(transition(deleting.state, { type, nonce: "n2" }), {
      state: deleting.state,
      effects: [],
    });
  assert.deepEqual(run([{ type: "succeeded" }], deleting.state).effects, [{ type: "finish" }]);
  assert.deepEqual(run([ready, { type: "close" }]).effects, [{ type: "dismiss" }]);
});

test("a table that changed is previewed again, and must be confirmed again", () => {
  const again = run([ready, confirm, { type: "changed" }]);
  assert.deepEqual(again.effects, [{ type: "loadPreview", requestId: 2 }]);
  const shown = run([{ ...ready, requestId: 2 }], again.state).state;
  assert.deepEqual([shown.name, shown.note, shown.nonce], ["ready", CHANGED, null]);
});

test("a confirm that may have landed is sent again under its nonce", () => {
  const failed = (unsure) => ({ type: "confirmFailed", message: "Down", unsure });
  const again = (unsure) =>
    run([ready, confirm, failed(unsure), { type: "confirm", nonce: "n2" }]).effects[0].nonce;
  assert.deepEqual([again(true), again(false)], ["n1", "n2"]);
  const lost = run([{ type: "previewFailed", requestId: 1, message: "Down" }]);
  assert.equal(lost.state.name, "failed");
  assert.deepEqual(run([{ type: "retry" }], lost.state).effects, [
    { type: "loadPreview", requestId: 2 },
  ]);
});
