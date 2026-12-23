import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENTS, agentFlag, start, tabForKey, transition } from "./get-started-machine.ts";

const offers = [{ id: "weekly" }, { id: "trip", markdown: "# Ours" }, { id: "meeting" }];
const run = (state, ...events) =>
  events.reduce((at, event) => transition(at.state, event), { state, effects: [] });
const ready = (...events) =>
  run(start().state, { type: "offersLoaded", starters: offers }, ...events);
const event = (type) =>
  ({
    offersLoaded: { type, starters: offers },
    select: { type, id: "trip" },
    previewDrawn: { type, id: "weekly" },
    previewFailed: { type, id: "weekly" },
  })[type] ?? { type };

// One row per state: the events that change it. Every other event must
// return the same state object and no effects.
const STATES = {
  "offers loading": [start().state, ["offersLoaded", "offersFailed"]],
  "no offers": [run(start().state, { type: "offersLoaded", starters: [] }).state, []],
  "offers failed": [run(start().state, { type: "offersFailed" }).state, ["retryOffers"]],
  "offers retrying": [
    run(start().state, { type: "offersFailed" }, { type: "retryOffers" }).state,
    ["offersLoaded", "offersFailed"],
  ],
  "preview loading": [ready().state, ["select", "previewDrawn", "previewFailed", "copy"]],
  "preview drawn": [ready(event("previewDrawn")).state, ["select", "copy"]],
  "preview failed": [ready(event("previewFailed")).state, ["select", "retryPreview", "copy"]],
  copying: [
    ready(event("previewDrawn"), { type: "copy" }).state,
    ["select", "copied", "copyFailed"],
  ],
  "copy failed": [
    ready(event("previewDrawn"), { type: "copy" }, { type: "copyFailed" }).state,
    ["select", "copy"],
  ],
};
for (const [name, [state, moving]] of Object.entries(STATES)) {
  for (const type of EVENTS) {
    const moves = moving.includes(type);
    test(`${name}: ${type} ${moves ? "moves on" : "changes nothing"}`, () => {
      const before = structuredClone(state);
      const next = transition(state, event(type));
      assert.deepEqual(state, before, "the transition doesn't mutate its input");
      if (moves) assert.notEqual(next.state, state);
      else {
        assert.equal(next.state, state);
        assert.deepEqual(next.effects, []);
      }
    });
  }
}

test("the screen starts by loading the offers, then selects the first starter", () => {
  assert.deepEqual(start().effects, [{ type: "loadOffers" }]);
  const next = ready();
  assert.equal(next.state.offers, "ready");
  assert.equal(next.state.selected, "weekly");
  assert.equal(next.state.preview, "loading");
  assert.deepEqual(next.effects, []);
});

test("an empty offer list ends the screen; a failed one can be asked for again", () => {
  const none = { type: "offersLoaded", starters: [] };
  assert.equal(transition(start().state, none).state.offers, "none");
  const failed = transition(start().state, { type: "offersFailed" });
  assert.equal(failed.state.offers, "failed");
  assert.deepEqual(failed.effects, []);
  const retry = transition(failed.state, { type: "retryOffers" });
  assert.equal(retry.state.offers, "retrying");
  assert.deepEqual(retry.effects, [{ type: "loadOffers" }]);
  assert.equal(transition(retry.state, { type: "offersFailed" }).state.offers, "failed");
  assert.equal(transition(retry.state, none).state.offers, "none");
  const loaded = transition(retry.state, { type: "offersLoaded", starters: offers });
  assert.deepEqual([loaded.state.offers, loaded.state.selected], ["ready", "weekly"]);
});

test("a tab change redraws the preview and ignores the old tab's answer", () => {
  const moved = ready(event("previewDrawn"), { type: "select", id: "trip" });
  assert.equal(moved.state.selected, "trip");
  assert.equal(moved.state.preview, "loading");
  const late = transition(moved.state, { type: "previewFailed", id: "weekly" });
  assert.equal(late.state, moved.state);
  assert.equal(
    transition(moved.state, { type: "previewDrawn", id: "trip" }).state.preview,
    "drawn",
  );
  // A starter the deployment doesn't offer can't be selected.
  assert.equal(transition(moved.state, { type: "select", id: "research" }).state, moved.state);
});

test("a failed preview draws again on retry", () => {
  const failed = ready(event("previewFailed"));
  assert.equal(failed.state.preview, "failed");
  const retry = transition(failed.state, { type: "retryPreview" });
  assert.equal(retry.state.preview, "loading");
});

test("a second copy while one is in flight creates nothing", () => {
  const first = ready({ type: "copy" });
  assert.equal(first.state.copy, "copying");
  assert.deepEqual(first.effects, [{ type: "createCopy", id: "weekly" }]);
  const second = transition(first.state, { type: "copy" });
  assert.equal(second.state, first.state);
  assert.deepEqual(second.effects, []);
  const done = transition(first.state, { type: "copied" });
  assert.equal(done.state.copy, "idle");
  assert.equal(done.state.copyOf, null);
});

test("a copy failure shows on its own tab and can be retried", () => {
  const failed = ready({ type: "copy" }, { type: "copyFailed" });
  assert.equal(failed.state.copy, "failed");
  assert.equal(failed.state.copyOf, "weekly");
  const retry = transition(failed.state, { type: "copy" });
  assert.deepEqual(retry.effects, [{ type: "createCopy", id: "weekly" }]);
  const away = transition(failed.state, { type: "select", id: "trip" });
  assert.equal(away.state.copy, "idle");
  assert.equal(away.state.copyOf, null);
});

test("a copy that fails after its tab was left shows no failure", () => {
  const moved = ready({ type: "copy" }, { type: "select", id: "trip" });
  assert.equal(moved.state.copy, "copying");
  assert.equal(moved.state.copyOf, "weekly");
  // The copy in flight still blocks another one.
  assert.deepEqual(transition(moved.state, { type: "copy" }).effects, []);
  const failed = transition(moved.state, { type: "copyFailed" });
  assert.equal(failed.state.copy, "idle");
  assert.equal(failed.state.copyOf, null);
});

test("arrow keys wrap along the tab row; Home and End go to its ends", () => {
  const ids = ["weekly", "trip", "meeting"];
  assert.equal(tabForKey(ids, "weekly", "ArrowRight"), "trip");
  assert.equal(tabForKey(ids, "meeting", "ArrowRight"), "weekly");
  assert.equal(tabForKey(ids, "weekly", "ArrowLeft"), "meeting");
  assert.equal(tabForKey(ids, "trip", "Home"), "weekly");
  assert.equal(tabForKey(ids, "trip", "End"), "meeting");
  assert.equal(tabForKey(ids, null, "ArrowRight"), "trip");
  for (const key of ["ArrowDown", "ArrowUp", "Enter", "a", "Tab"])
    assert.equal(tabForKey(ids, "trip", key), null);
  assert.equal(tabForKey([], null, "ArrowRight"), null);
});

test("the agent's flag uses the account's first name, shortened, or a plain fallback", () => {
  assert.equal(agentFlag("Maya Okafor"), "Maya’s agent");
  assert.equal(agentFlag("  Sam  "), "Sam’s agent");
  assert.equal(agentFlag("Maximilianannabel Rossi"), "Maximilianann…’s agent");
  assert.equal(agentFlag("Abcdefghijklmn"), "Abcdefghijklmn’s agent");
  for (const [name, principal] of [
    [undefined],
    [null],
    [""],
    ["   "],
    ["maya@example.test"],
    ["user:abc", "user:abc"],
  ])
    assert.equal(agentFlag(name, principal), "Your agent");
});
