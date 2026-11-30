import assert from "node:assert/strict";
import { test } from "node:test";
import { recentComments } from "./comment-activity-seen.mjs";

test("only current messages added since this browser checked the Page are marked new", async () => {
  const entries = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
    },
  });
  try {
    const old = { thread_id: "a", message_id: "first" };
    const reply = { thread_id: "a", message_id: "reply" };
    const page = (comment_revision, messages) => ({ page_id: "p", comment_revision, messages });
    let snapshot = page("c1", [old]);
    let change = null;
    const signal = new AbortController().signal;
    const call = async (_op, args) => ({
      pages: [args.watch ? change : snapshot],
      next_cursor: null,
    });
    const check = async (principal = "one") =>
      (await recentComments(call, {}, principal, signal)).pages[0];
    assert.equal((await check()).messages[0].fresh, false);
    snapshot = page("c2", [reply, old]);
    change = page("c2", [reply]);
    assert.deepEqual(
      (await check()).messages.map((m) => m.fresh),
      [true, false],
    );
    assert.deepEqual(
      (await check()).messages.map((m) => m.fresh),
      [false, false],
    );
    assert.deepEqual(
      (await check("two")).messages.map((m) => m.fresh),
      [false, false],
    );
    snapshot = page("c3", [old]);
    change = { page_id: "p", error: "inaccessible" };
    assert.equal((await check()).error, "inaccessible");
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});
