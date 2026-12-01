// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { passageReveal } from "./comment-reveal.mjs";

const threads = [{ id: "t1" }, { id: "t2" }];

/** A reveal rule and the threads its `show` was asked for. */
function harness(found = true) {
  const reveal = passageReveal();
  /** @type {string[]} */
  const shown = [];
  let there = found;
  const show = (/** @type {{ id: string }} */ thread) => {
    shown.push(thread.id);
    return there;
  };
  return {
    shown,
    run: (/** @type {any} */ target, /** @type {any} */ list = threads) =>
      reveal(target, list, show),
    place: (/** @type {boolean} */ value) => (there = value),
  };
}

test("a linked thread's passage comes into view once, however often the editors ask", () => {
  const h = harness();
  const target = { id: "t1", request: 1, source: "passage", reveal: true };
  h.run(target);
  assert.deepEqual(h.shown, ["t1"]);
  // A re-render, a new message (a new threads array) or another block's
  // editor asking again for the same request scrolls nothing.
  h.run(target);
  h.run({ ...target, state: "open" }, [...threads, { id: "t3" }]);
  assert.deepEqual(h.shown, ["t1"]);
  // A later linked visit is a new request and reveals again.
  h.run({ ...target, id: "t2", request: 2 });
  assert.deepEqual(h.shown, ["t1", "t2"]);
});

test("a linked thread keeps asking until an editor holds its passage", () => {
  const h = harness(false);
  const target = { id: "t1", request: 1, source: "passage", reveal: true };
  // Blocks whose editor doesn't hold the passage answer false.
  h.run(target);
  h.run(target);
  assert.deepEqual(h.shown, ["t1", "t1"]);
  h.place(true);
  h.run(target);
  h.run(target);
  assert.deepEqual(h.shown, ["t1", "t1", "t1"]);
});

test("a thread missing from the Page's threads is not asked for", () => {
  const h = harness();
  h.run({ id: "gone", request: 1, source: "passage", reveal: true });
  h.run({ id: "t1", request: 2, source: "passage", reveal: true }, null);
  assert.deepEqual(h.shown, []);
});

test("a quote reveals whenever asked, and a plain selection reveals nothing", () => {
  const h = harness();
  const quote = { id: "t1", request: 1, source: "quote" };
  h.run(quote);
  h.run(quote);
  assert.deepEqual(h.shown, ["t1", "t1"]);
  h.run({ id: "t2", request: 2, source: "passage" });
  h.run({ id: "t2", request: 3, source: "passage", reveal: false });
  h.run(null);
  assert.deepEqual(h.shown, ["t1", "t1"]);
});
