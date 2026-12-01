// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { runTable } from "../shared/machine-test.mjs";
import { NEXT_INITIAL, REJECT, nextMachine, visitKey } from "./comment-inbox-next-machine.mjs";
import { InboxNext, NEXT_PAGE_SIZE, nextRows } from "./comment-inbox-next.mjs";

const ME = "user:me";
const A = "1a160b47-6df1-4983-81eb-00000000000a";
const B = "1a160b47-6df1-4983-81eb-00000000000b";
/** @param {string} page @param {string} thread @param {string} [message] its newest message */
const row = (page, thread, message = "m1") => ({
  page_id: page,
  thread_id: thread,
  title: `Page ${page.at(-1)}`,
  message_id: message,
});
const ROW_A1 = row(A, "t1");
const ROW_A2 = row(A, "t2");
const ROW_B1 = row(B, "t1");

/** @typedef {import("./comment-inbox-next-machine.mjs").NextState} NextState */
/** @returns {NextState} */
const state = (/** @type {Partial<NextState>} */ fields = {}) => ({
  ...NEXT_INITIAL,
  visited: [],
  principal: ME,
  read: 1,
  ...fields,
});
const idle = state();
const unbound = state({ principal: null, read: 0 });
/** Thread t1 of Page A on screen. */
const onA = { page_id: A, thread_id: "t1" };
const loading = state({ name: "loading", ...onA, read: 2 });
const following = state({ name: "loading", ...onA, read: 2, follow: true });
const offered = state({ name: "ready", ...onA, read: 2, next: ROW_B1 });
const none = state({ name: "ready", ...onA, read: 2 });
const unavailable = state({ name: "unavailable", read: 2 });
const rejected = (/** @type {NextState} */ at, /** @type {string} */ reason) => ({
  state: at,
  effects: [],
  rejected: reason,
});
const fetch = (read = 3) => ({ type: "fetch", principal: ME, read });
const rebound = (/** @type {number} */ read) => ({
  state: state({ principal: "user:other", read }),
  effects: [{ type: "cancel" }],
});

const ROWS = [
  // bind
  {
    case: "other",
    state: idle,
    event: { type: "bind", principal: "user:other" },
    expect: rebound(2),
  },
  {
    case: "other",
    note: "a reset forgets the threads visited",
    state: state({ visited: [visitKey(ROW_B1)] }),
    event: { type: "bind", principal: "user:other" },
    expect: rebound(2),
  },
  {
    case: "same",
    state: idle,
    event: { type: "bind", principal: ME },
    expect: rejected(idle, REJECT.same),
  },
  { state: loading, event: { type: "bind", principal: "user:other" }, expect: rebound(3) },
  { state: offered, event: { type: "bind", principal: "user:other" }, expect: rebound(3) },
  {
    note: "another account may have an inbox",
    state: unavailable,
    event: { type: "bind", principal: "user:other" },
    expect: rebound(3),
  },
  // show
  {
    case: "read",
    state: idle,
    event: { type: "show", ...onA },
    expect: { state: state({ name: "loading", ...onA, read: 2 }), effects: [fetch(2)] },
  },
  {
    case: "noAccount",
    state: unbound,
    event: { type: "show", ...onA },
    expect: rejected(unbound, REJECT.noAccount),
  },
  {
    case: "same",
    note: "the same thread reads again; its offered row stays meanwhile",
    state: state({ name: "loading", ...onA, read: 2, next: ROW_B1 }),
    event: { type: "show", ...onA },
    expect: {
      state: state({ name: "loading", ...onA, read: 3, next: ROW_B1 }),
      effects: [fetch()],
    },
  },
  {
    case: "other",
    note: "another thread replaces the read, and its row goes",
    state: state({ name: "loading", ...onA, read: 2, next: ROW_B1, follow: true }),
    event: { type: "show", page_id: B, thread_id: "t1" },
    expect: {
      state: state({ name: "loading", page_id: B, thread_id: "t1", read: 3 }),
      effects: [fetch()],
    },
  },
  {
    state: offered,
    event: { type: "show", ...onA },
    expect: {
      state: state({ name: "loading", ...onA, read: 3, next: ROW_B1 }),
      effects: [fetch()],
    },
  },
  {
    state: unavailable,
    event: { type: "show", ...onA },
    expect: rejected(unavailable, REJECT.unavailable),
  },
  // hide
  { state: idle, event: { type: "hide" }, expect: rejected(idle, REJECT.hidden) },
  {
    state: loading,
    event: { type: "hide" },
    expect: { state: state({ read: 2 }), effects: [{ type: "cancel" }] },
  },
  { state: offered, event: { type: "hide" }, expect: { state: state({ read: 2 }), effects: [] } },
  {
    state: unavailable,
    event: { type: "hide" },
    expect: rejected(unavailable, REJECT.unavailable),
  },
  // press
  { state: idle, event: { type: "press" }, expect: rejected(idle, REJECT.nothing) },
  {
    case: "follow",
    state: loading,
    event: { type: "press" },
    expect: { state: following, effects: [] },
  },
  {
    case: "already",
    state: following,
    event: { type: "press" },
    expect: rejected(following, REJECT.following),
  },
  {
    case: "read",
    state: offered,
    event: { type: "press" },
    expect: {
      state: state({ name: "loading", ...onA, read: 3, next: ROW_B1, follow: true }),
      effects: [fetch()],
    },
  },
  { case: "none", state: none, event: { type: "press" }, expect: rejected(none, REJECT.nothing) },
  {
    state: unavailable,
    event: { type: "press" },
    expect: rejected(unavailable, REJECT.unavailable),
  },
  // answered
  {
    state: idle,
    event: { type: "answered", read: 1, rows: [ROW_B1] },
    expect: rejected(idle, REJECT.stale),
  },
  {
    case: "offer",
    note: "the newest row that is not the thread on screen",
    state: loading,
    event: { type: "answered", read: 2, rows: [ROW_A1, ROW_B1, ROW_A2] },
    expect: { state: offered, effects: [] },
  },
  {
    case: "offer",
    note: "a thread already visited is passed over",
    state: { ...loading, visited: [visitKey(ROW_B1)] },
    event: { type: "answered", read: 2, rows: [ROW_B1, ROW_A2] },
    expect: { state: { ...offered, next: ROW_A2, visited: [visitKey(ROW_B1)] }, effects: [] },
  },
  {
    case: "offer",
    note: "a visited thread with a message since the visit is offered again",
    state: { ...loading, visited: [visitKey(ROW_B1)] },
    event: { type: "answered", read: 2, rows: [row(B, "t1", "m2"), ROW_A2] },
    expect: {
      state: { ...offered, next: row(B, "t1", "m2"), visited: [visitKey(ROW_B1)] },
      effects: [],
    },
  },
  {
    case: "none",
    note: "an unlanded mark lists the thread on screen; it is not offered",
    state: loading,
    event: { type: "answered", read: 2, rows: [ROW_A1] },
    expect: { state: none, effects: [] },
  },
  {
    case: "follow",
    state: following,
    event: { type: "answered", read: 2, rows: [ROW_A1, ROW_B1] },
    expect: {
      state: { ...none, visited: [visitKey(ROW_B1)] },
      effects: [{ type: "open", ...ROW_B1 }],
    },
  },
  {
    case: "nowhere",
    state: following,
    event: { type: "answered", read: 2, rows: [] },
    expect: { state: none, effects: [] },
  },
  {
    case: "stale",
    note: "an answer for an older read (another thread on screen then) is dropped",
    state: loading,
    event: { type: "answered", read: 1, rows: [ROW_B1] },
    expect: rejected(loading, REJECT.stale),
  },
  {
    state: offered,
    event: { type: "answered", read: 2, rows: [ROW_A2] },
    expect: rejected(offered, REJECT.stale),
  },
  {
    state: unavailable,
    event: { type: "answered", read: 2, rows: [ROW_B1] },
    expect: rejected(unavailable, REJECT.unavailable),
  },
  // failed
  { state: idle, event: { type: "failed", read: 1 }, expect: rejected(idle, REJECT.stale) },
  {
    case: "failed",
    state: { ...loading, next: ROW_B1 },
    event: { type: "failed", read: 2 },
    expect: { state: state({ read: 2 }), effects: [] },
  },
  {
    case: "stale",
    state: loading,
    event: { type: "failed", read: 1 },
    expect: rejected(loading, REJECT.stale),
  },
  { state: offered, event: { type: "failed", read: 2 }, expect: rejected(offered, REJECT.stale) },
  {
    state: unavailable,
    event: { type: "failed", read: 2 },
    expect: rejected(unavailable, REJECT.unavailable),
  },
  // unavailable
  {
    state: idle,
    event: { type: "unavailable", read: 1 },
    expect: rejected(idle, REJECT.stale),
  },
  {
    case: "unavailable",
    state: loading,
    event: { type: "unavailable", read: 2 },
    expect: { state: unavailable, effects: [] },
  },
  {
    case: "stale",
    state: loading,
    event: { type: "unavailable", read: 1 },
    expect: rejected(loading, REJECT.stale),
  },
  {
    state: offered,
    event: { type: "unavailable", read: 2 },
    expect: rejected(offered, REJECT.stale),
  },
  {
    state: unavailable,
    event: { type: "unavailable", read: 2 },
    expect: rejected(unavailable, REJECT.unavailable),
  },
];

test("the next-thread machine covers every state and event", async () => {
  assert.deepEqual(await runTable(nextMachine, ROWS), {
    rows: ROWS.length,
    pairs: 28,
    unreachable: 0,
    cases: 19,
  });
});

test("nextRows keeps the rows that name a Page and a thread", () => {
  assert.deepEqual(
    nextRows({
      threads: [
        { page_id: A, thread_id: "t1", title: "Plan", status: "open", last: { message_id: "m7" } },
        { page_id: "", thread_id: "t2" },
        { page_id: B },
        null,
        { page_id: B, thread_id: "t3" },
      ],
    }),
    [
      { page_id: A, thread_id: "t1", title: "Plan", message_id: "m7" },
      { page_id: B, thread_id: "t3", title: "", message_id: "" },
    ],
  );
  assert.deepEqual(nextRows(null), []);
  assert.deepEqual(nextRows({ threads: "no" }), []);
});

function deferred() {
  /** @type {(value: any) => void} */
  let resolve = () => {};
  /** @type {(error: any) => void} */
  let reject = () => {};
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** An InboxNext whose reads wait for the test to answer them. */
function harness() {
  /** @type {{ operation: string, args: Record<string, unknown>, signal: AbortSignal, resolve: (value: any) => void, reject: (error: any) => void }[]} */
  const calls = [];
  /** @type {{ page_id: string, link: { thread: string, title: string } }[]} */
  const opened = [];
  let otherAccount = 0;
  const next = new InboxNext({
    call: (operation, args, { signal }) => {
      const reply = deferred();
      calls.push({ operation, args, signal, resolve: reply.resolve, reject: reply.reject });
      return reply.promise;
    },
    onOtherAccount: () => otherAccount++,
  });
  next.opener((page_id, link) => opened.push({ page_id, link }));
  /** Answer the latest read with `rows`, as the host lists them, for `principal`. */
  const answer = async (/** @type {ReturnType<typeof row>[]} */ rows, principal = ME) => {
    const threads = rows.map(({ message_id, ...listed }) => ({ ...listed, last: { message_id } }));
    calls.at(-1)?.resolve({ principal, threads, unread: { waiting: rows.length } });
    await settle();
  };
  return {
    next,
    calls,
    opened,
    answer,
    otherAccount: () => otherAccount,
    snapshot: () => next.store.snapshot(),
  };
}

test("a thread shown reads one small page of the For you list and offers the next row", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].operation, "list_comment_inbox");
  assert.deepEqual(h.calls[0].args, { view: "waiting", limit: NEXT_PAGE_SIZE });
  await h.answer([ROW_A1, ROW_B1]);
  assert.equal(h.snapshot().name, "ready");
  assert.deepEqual(h.snapshot().next, ROW_B1);
  // Pressing reads again and follows its answer.
  h.next.press();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.snapshot().next, ROW_B1, "the control stays while it reads");
  await h.answer([ROW_A1, ROW_B1]);
  assert.deepEqual(h.opened, [{ page_id: B, link: { thread: "t1", title: "Page b" } }]);
});

test("a late answer for a thread no longer on screen is dropped, and its read aborted", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  const first = h.calls[0];
  h.next.show(B, "t1");
  assert.equal(first.signal.aborted, true);
  first.resolve({ principal: ME, threads: [ROW_A2] });
  await settle();
  assert.equal(h.snapshot().name, "loading");
  assert.equal(h.snapshot().next, null);
  await h.answer([ROW_B1, ROW_A2]);
  assert.deepEqual(h.snapshot().next, ROW_A2);
  // Hiding drops a read in flight.
  h.next.show(B, "t1");
  const third = h.calls.at(-1);
  h.next.hide();
  assert.equal(third?.signal.aborted, true);
  assert.equal(h.snapshot().name, "idle");
});

test("an answer for another account offers nothing and asks the shell to recheck", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  await h.answer([ROW_B1], "user:other");
  assert.equal(h.otherAccount(), 1);
  assert.equal(h.snapshot().name, "idle");
  assert.equal(h.snapshot().next, null);
  assert.deepEqual(h.opened, []);
});

test("a read-only credential, whose threads stay unread, never goes round in a loop", async () => {
  const h = harness();
  h.next.bind(ME);
  // Two threads wait and no mark lands: every read lists both.
  const both = [ROW_A1, ROW_B1];
  h.next.show(A, "t1");
  await h.answer(both);
  h.next.press();
  await h.answer(both);
  assert.deepEqual(h.opened.at(-1), { page_id: B, link: { thread: "t1", title: "Page b" } });
  // On B, A's thread is next: the person hasn't been sent there by the control.
  h.next.show(B, "t1");
  await h.answer(both);
  assert.deepEqual(h.snapshot().next, ROW_A1);
  h.next.press();
  await h.answer(both);
  assert.deepEqual(h.opened.at(-1), { page_id: A, link: { thread: "t1", title: "Page a" } });
  // Back on A, both have been visited: nothing is offered.
  h.next.show(A, "t1");
  await h.answer(both);
  assert.equal(h.snapshot().name, "ready");
  assert.equal(h.snapshot().next, null);
  assert.equal(h.opened.length, 2);
  // A message since the visit makes B's thread next again.
  const replied = row(B, "t1", "m2");
  h.next.show(A, "t1");
  await h.answer([replied, ROW_A1]);
  assert.deepEqual(h.snapshot().next, replied);
  // Another account starts with nothing visited.
  h.next.bind("user:other");
  h.next.show(A, "t1");
  await h.answer(both, "user:other");
  assert.deepEqual(h.snapshot().next, ROW_B1);
});

test("a deployment without an inbox stops asking for the account", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  h.calls[0].reject(Object.assign(new Error("no inbox"), { code: "comment_inbox_unavailable" }));
  await settle();
  assert.equal(h.snapshot().name, "unavailable");
  h.next.show(A, "t2");
  assert.equal(h.calls.length, 1);
  // Any other failure settles at idle; the next show asks again.
  h.next.bind("user:other");
  h.next.show(A, "t1");
  h.calls[1].reject(new Error("offline"));
  await settle();
  assert.equal(h.snapshot().name, "idle");
  h.next.show(A, "t1");
  assert.equal(h.calls.length, 3);
});
