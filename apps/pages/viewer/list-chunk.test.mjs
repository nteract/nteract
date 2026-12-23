import assert from "node:assert/strict";
import test from "node:test";
import { createListChunk, listChunkTransition } from "./list-chunk.ts";

const module = { name: "list" };
const STATES = [
  { name: "idle" },
  { name: "loading" },
  { name: "ready", module },
  { name: "failed" },
];

test("the list chunk's transitions over every state and event", () => {
  const next = (event) => STATES.map((state) => listChunkTransition(state, event).name);
  assert.deepEqual(next({ type: "request" }), ["loading", "loading", "ready", "loading"]);
  assert.deepEqual(next({ type: "loaded", module }), ["idle", "ready", "ready", "failed"]);
  assert.deepEqual(next({ type: "failed" }), ["idle", "failed", "ready", "failed"]);
  // An event that changes nothing returns the same state, so no listener runs.
  for (const state of STATES)
    for (const event of [{ type: "request" }, { type: "loaded", module }, { type: "failed" }]) {
      const after = listChunkTransition(state, event);
      if (after.name === state.name) assert.equal(after, state);
    }
});

test("one request loads once, and every listener hears each change", async () => {
  let loads = 0;
  let finish;
  const chunk = createListChunk(() => {
    loads += 1;
    return new Promise((resolve) => (finish = resolve));
  });
  const heard = [];
  const stop = chunk.subscribe(() => heard.push(chunk.snapshot().name));
  chunk.request();
  chunk.request();
  assert.equal(loads, 1, "a second request while loading starts nothing");
  finish(module);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(heard, ["loading", "ready"]);
  assert.equal(chunk.snapshot().module, module);
  chunk.request();
  assert.equal(loads, 1, "a ready chunk never loads again");
  stop();
});

test("a failed load stays failed until asked again", async () => {
  const answers = [Promise.reject(new Error("offline")), Promise.resolve(module)];
  let loads = 0;
  const chunk = createListChunk(() => answers[loads++]);
  chunk.request();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(chunk.snapshot().name, "failed");
  assert.equal(loads, 1, "nothing retries by itself");
  chunk.request();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(chunk.snapshot().name, "ready");
});

test("a load that throws before it returns a promise fails, and can be asked again", async () => {
  let loads = 0;
  const chunk = createListChunk(() => {
    loads += 1;
    if (loads === 1) throw new Error("no loader");
    return Promise.resolve(module);
  });
  chunk.request();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(chunk.snapshot().name, "failed");
  chunk.request();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(chunk.snapshot().name, "ready");
});
