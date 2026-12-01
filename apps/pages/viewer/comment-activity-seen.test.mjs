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

test("a watch unavailable failure surfaces watchUnavailable, keeps messages readable, and retains baseline for retry", async () => {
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
    const signal = new AbortController().signal;
    let snapshot = { page_id: "p", comment_revision: "c1", messages: [old] };
    let watchAnswer = null;
    const call = async (_op, args) => ({
      pages: [args.watch ? watchAnswer : snapshot],
      next_cursor: null,
    });
    await recentComments(call, {}, "one", signal);
    snapshot = { page_id: "p", comment_revision: "c2", messages: [reply, old] };
    watchAnswer = { page_id: "p", error: "unavailable" };
    const failed = (await recentComments(call, {}, "one", signal)).pages[0];
    assert.equal(failed.watchUnavailable, true);
    assert.deepEqual(
      failed.messages.map((m) => [m.message_id, m.fresh]),
      [
        ["reply", false],
        ["first", false],
      ],
    );
    assert.deepEqual(JSON.parse(entries.get("pages.recent-comments.revisions.one")), [["p", "c1"]]);

    watchAnswer = { page_id: "p", comment_revision: "c2", messages: [reply] };
    const retried = (await recentComments(call, {}, "one", signal)).pages[0];
    assert.equal(retried.watchUnavailable, undefined);
    assert.deepEqual(
      retried.messages.map((m) => [m.message_id, m.fresh]),
      [
        ["reply", true],
        ["first", false],
      ],
    );
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});

test("evicting past 2,000 seen Pages keeps the most recently active Pages and drops the oldest tail", async () => {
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
    const signal = new AbortController().signal;
    const total = 2008;
    const batchSize = 8;
    const crawled = [];
    for (let offset = 0; offset < total; offset += batchSize) {
      const batch = Array.from({ length: batchSize }, (_, i) => ({
        page_id: `p-${offset + i}`,
        comment_revision: `c-${offset + i}`,
        messages: [],
      }));
      await recentComments(
        async () => ({ pages: batch, next_cursor: offset + batchSize < total ? "next" : null }),
        offset ? { cursor: `c-${offset}` } : {},
        "one",
        signal,
        offset ? crawled : [],
      );
      crawled.push(...batch.map((page) => page.page_id));
    }
    const stored = new Map(JSON.parse(entries.get("pages.recent-comments.revisions.one")));
    assert.equal(stored.size, 2000);
    assert.equal(stored.get("p-0"), "c-0", "most recently active Page stays in localStorage");
    assert.equal(stored.get("p-1999"), "c-1999");
    assert.equal(stored.has("p-2000"), false, "older tail Pages are evicted");
    assert.equal(stored.has("p-2007"), false, "oldest tail Page is evicted");
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});

test("cursor batches and watchUnavailable baselines stay ahead of 2,000 stale entries", async () => {
  const stale = Array.from({ length: 2000 }, (_, i) => [
    i === 1998 ? "p-watch" : `stale-${i}`,
    i === 1998 ? "c-watch-base" : `c-stale-${i}`,
  ]);
  const entries = new Map([["pages.recent-comments.revisions.one", JSON.stringify(stale)]]);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
    },
  });
  try {
    const signal = new AbortController().signal;
    const batch1 = [{ page_id: "p-b1", comment_revision: "c-b1", messages: [] }];
    await recentComments(
      async () => ({ pages: batch1, next_cursor: "cursor-1" }),
      {},
      "one",
      signal,
      [],
    );

    const batch2 = [
      { page_id: "p-b2-new", comment_revision: "c-b2", messages: [] },
      { page_id: "p-watch", comment_revision: "c-watch-next", messages: [] },
    ];
    const second = await recentComments(
      async (_op, args) =>
        args.watch
          ? { pages: [{ page_id: "p-watch", error: "unavailable" }], next_cursor: null }
          : { pages: batch2, next_cursor: null },
      { cursor: "cursor-1" },
      "one",
      signal,
      ["p-b1"],
    );
    assert.equal(second.pages[1].watchUnavailable, true);

    const storedEntries = JSON.parse(entries.get("pages.recent-comments.revisions.one"));
    const stored = new Map(storedEntries);
    assert.equal(stored.size, 2000);
    assert.deepEqual(storedEntries.slice(0, 3), [
      ["p-b1", "c-b1"],
      ["p-b2-new", "c-b2"],
      ["p-watch", "c-watch-base"],
    ]);
    assert.equal(stored.has("stale-0"), true, "newer stale entries stay until pushed out");
    assert.equal(stored.has("stale-1997"), false, "oldest stale tail entries are evicted");
    assert.equal(stored.has("stale-1999"), false, "oldest stale tail entry is evicted");
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});
