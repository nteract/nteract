// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { runTable } from "../shared/machine-test.mjs";
import {
  NEXT_INITIAL,
  NEXT_PAGES,
  REJECT,
  nextMachine,
  visitKey,
} from "./comment-inbox-next-machine.mjs";
import {
  InboxNext,
  LEAVE_UNSENT,
  NEXT_PAGE_SIZE,
  nextBefore,
  nextRows,
} from "./comment-inbox-next.mjs";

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
const ROW_B2 = row(B, "t2");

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
/** A press with an unsent draft, reading for a thread on this Page. */
const staying = { ...following, stay: true };
const offered = state({ name: "ready", ...onA, read: 2, next: ROW_B1 });
const none = state({ name: "ready", ...onA, read: 2 });
const unavailable = state({ name: "unavailable", read: 2 });
const rejected = (/** @type {NextState} */ at, /** @type {string} */ reason) => ({
  state: at,
  effects: [],
  rejected: reason,
});
const fetch = (read = 3, /** @type {number | null} */ before = null) => ({
  type: "fetch",
  principal: ME,
  read,
  before,
});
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
    case: "same",
    note: "more threads wait while a press reads: the new read still follows",
    state: staying,
    event: { type: "show", ...onA },
    expect: {
      state: state({ name: "loading", ...onA, read: 3, follow: true, stay: true }),
      effects: [fetch()],
    },
  },
  {
    case: "same",
    note: "a read again that stays starts from the first page; the row on screen stays",
    state: { ...staying, pages: 2, next: ROW_B1, elsewhere: ROW_B2 },
    event: { type: "show", ...onA },
    expect: {
      state: { ...staying, read: 3, next: ROW_B1 },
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
  { state: idle, event: { type: "press", drafts: false }, expect: rejected(idle, REJECT.nothing) },
  {
    case: "follow",
    state: loading,
    event: { type: "press", drafts: false },
    expect: { state: following, effects: [] },
  },
  {
    case: "already",
    state: following,
    event: { type: "press", drafts: false },
    expect: rejected(following, REJECT.following),
  },
  {
    case: "read",
    state: offered,
    event: { type: "press", drafts: false },
    expect: {
      state: state({ name: "loading", ...onA, read: 3, next: ROW_B1, follow: true }),
      effects: [fetch()],
    },
  },
  {
    case: "none",
    state: none,
    event: { type: "press", drafts: false },
    expect: rejected(none, REJECT.nothing),
  },
  {
    case: "stay",
    note: "an unsent draft with a row on another Page offered: it reads for one on this Page first",
    state: offered,
    event: { type: "press", drafts: true },
    expect: {
      state: state({ name: "loading", ...onA, read: 3, next: ROW_B1, follow: true, stay: true }),
      effects: [fetch()],
    },
  },
  {
    case: "stay",
    note: "an unsent draft with a row on this Page offered",
    state: { ...offered, next: ROW_A2 },
    event: { type: "press", drafts: true },
    expect: {
      state: state({ name: "loading", ...onA, read: 3, next: ROW_A2, follow: true, stay: true }),
      effects: [fetch()],
    },
  },
  {
    case: "follow",
    note: "pressed during a read with an unsent draft: only this Page's rows are followed",
    state: loading,
    event: { type: "press", drafts: true },
    expect: { state: staying, effects: [] },
  },
  {
    state: unavailable,
    event: { type: "press", drafts: false },
    expect: rejected(unavailable, REJECT.unavailable),
  },
  // answered
  {
    state: idle,
    event: { type: "answered", read: 1, rows: [ROW_B1], before: null },
    expect: rejected(idle, REJECT.stale),
  },
  {
    case: "offer",
    note: "the newest row that is not the thread on screen",
    state: loading,
    event: { type: "answered", read: 2, rows: [ROW_A1, ROW_B1, ROW_A2], before: null },
    expect: { state: offered, effects: [] },
  },
  {
    case: "offer",
    note: "a thread already visited is passed over",
    state: { ...loading, visited: [visitKey(ROW_B1)] },
    event: { type: "answered", read: 2, rows: [ROW_B1, ROW_A2], before: null },
    expect: { state: { ...offered, next: ROW_A2, visited: [visitKey(ROW_B1)] }, effects: [] },
  },
  {
    case: "offer",
    note: "a visited thread with a message since the visit is offered again",
    state: { ...loading, visited: [visitKey(ROW_B1)] },
    event: { type: "answered", read: 2, rows: [row(B, "t1", "m2"), ROW_A2], before: null },
    expect: {
      state: { ...offered, next: row(B, "t1", "m2"), visited: [visitKey(ROW_B1)] },
      effects: [],
    },
  },
  {
    case: "none",
    note: "an unlanded mark lists the thread on screen; it is not offered",
    state: loading,
    event: { type: "answered", read: 2, rows: [ROW_A1], before: null },
    expect: { state: none, effects: [] },
  },
  {
    case: "follow",
    state: following,
    event: { type: "answered", read: 2, rows: [ROW_A1, ROW_B1], before: null },
    expect: {
      state: { ...none, visited: [visitKey(ROW_B1)] },
      effects: [{ type: "open", ...ROW_B1 }],
    },
  },
  {
    case: "here",
    note: "with an unsent draft, a row on this Page is followed",
    state: staying,
    event: { type: "answered", read: 2, rows: [ROW_A1, ROW_A2], before: null },
    expect: {
      state: { ...none, visited: [visitKey(ROW_A2)] },
      effects: [{ type: "open", ...ROW_A2 }],
    },
  },
  {
    case: "here",
    note: "a newer row on another Page does not hide this Page's row below it",
    state: staying,
    event: { type: "answered", read: 2, rows: [ROW_B1, ROW_A1, ROW_A2], before: 40 },
    expect: {
      state: { ...none, visited: [visitKey(ROW_A2)] },
      effects: [{ type: "open", ...ROW_A2 }],
    },
  },
  {
    case: "here",
    note: "this Page's row on a later page is followed; the row kept elsewhere goes",
    state: { ...staying, pages: 2, elsewhere: ROW_B1 },
    event: { type: "answered", read: 2, rows: [ROW_B2, ROW_A2], before: 20 },
    expect: {
      state: { ...none, visited: [visitKey(ROW_A2)] },
      effects: [{ type: "open", ...ROW_A2 }],
    },
  },
  {
    case: "moreElsewhere",
    note: "nothing on this Page and more rows: the read goes on, keeping the row on another Page",
    state: staying,
    event: { type: "answered", read: 2, rows: [ROW_A1, ROW_B1], before: 40 },
    expect: {
      state: { ...staying, read: 3, pages: 1, elsewhere: ROW_B1 },
      effects: [fetch(3, 40)],
    },
  },
  {
    case: "moreElsewhere",
    note: "the newest row elsewhere is kept over older ones on later pages",
    state: { ...staying, pages: 1, elsewhere: ROW_B1 },
    event: { type: "answered", read: 2, rows: [ROW_B2], before: 30 },
    expect: {
      state: { ...staying, read: 3, pages: 2, elsewhere: ROW_B1 },
      effects: [fetch(3, 30)],
    },
  },
  {
    case: "moreElsewhere",
    note: "nothing waits on the first page at all: the read goes on with nothing kept",
    state: staying,
    event: { type: "answered", read: 2, rows: [ROW_A1], before: 40 },
    expect: { state: { ...staying, read: 3, pages: 1 }, effects: [fetch(3, 40)] },
  },
  {
    case: "ask",
    note: "the list ends with nothing on this Page: the row elsewhere is offered, and asked about",
    state: staying,
    event: { type: "answered", read: 2, rows: [ROW_A1, ROW_B1], before: null },
    expect: { state: offered, effects: [{ type: "ask" }] },
  },
  {
    case: "ask",
    note: "NEXT_PAGES reached with nothing on this Page: the row kept from an earlier page",
    state: { ...staying, pages: NEXT_PAGES - 1, elsewhere: ROW_B1 },
    event: { type: "answered", read: 2, rows: [ROW_B2], before: 40 },
    expect: { state: offered, effects: [{ type: "ask" }] },
  },
  {
    case: "more",
    note: "no thread to offer and more rows: the read goes on, still following",
    state: following,
    event: { type: "answered", read: 2, rows: [ROW_A1], before: 40 },
    expect: { state: { ...following, read: 3, pages: 1 }, effects: [fetch(3, 40)] },
  },
  {
    case: "last",
    note: "the last page a read goes through ends it, whatever the cursor",
    state: { ...following, pages: NEXT_PAGES - 1 },
    event: { type: "answered", read: 2, rows: [ROW_A1], before: 40 },
    expect: { state: none, effects: [] },
  },
  {
    case: "nowhere",
    state: following,
    event: { type: "answered", read: 2, rows: [], before: null },
    expect: { state: none, effects: [] },
  },
  {
    case: "nowhere",
    note: "with an unsent draft and nothing waiting anywhere: no row, nothing asked",
    state: staying,
    event: { type: "answered", read: 2, rows: [ROW_A1], before: null },
    expect: { state: none, effects: [] },
  },
  {
    case: "stale",
    note: "an answer for an older read (another thread on screen then) is dropped",
    state: loading,
    event: { type: "answered", read: 1, rows: [ROW_B1], before: null },
    expect: rejected(loading, REJECT.stale),
  },
  {
    case: "stale",
    note: "an older read's answer leaves a read that stays, and its row elsewhere, alone",
    state: { ...staying, read: 3, pages: 1, elsewhere: ROW_B1 },
    event: { type: "answered", read: 2, rows: [ROW_A2], before: null },
    expect: rejected({ ...staying, read: 3, pages: 1, elsewhere: ROW_B1 }, REJECT.stale),
  },
  {
    state: offered,
    event: { type: "answered", read: 2, rows: [ROW_A2], before: null },
    expect: rejected(offered, REJECT.stale),
  },
  {
    state: unavailable,
    event: { type: "answered", read: 2, rows: [ROW_B1], before: null },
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
    case: "failed",
    note: "a failed read that stays drops its row elsewhere",
    state: { ...staying, pages: 1, elsewhere: ROW_B1 },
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
    cases: 25,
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
  assert.equal(nextBefore({ next_before: 12 }), 12);
  assert.equal(nextBefore({ next_before: null }), null);
  assert.equal(nextBefore({ next_before: -1 }), null);
  assert.equal(nextBefore(null), null);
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
  /** @type {string[]} */
  const asked = [];
  let leave = false;
  const next = new InboxNext({
    confirmLeave: (message) => (asked.push(message), leave),
    call: (operation, args, { signal }) => {
      const reply = deferred();
      calls.push({ operation, args, signal, resolve: reply.resolve, reject: reply.reject });
      return reply.promise;
    },
    onOtherAccount: () => otherAccount++,
  });
  next.opener((page_id, link) => opened.push({ page_id, link }));
  /** Answer the latest read with `rows`, as the host lists them, for `principal`. */
  const answer = async (
    /** @type {ReturnType<typeof row>[]} */ rows,
    principal = ME,
    /** @type {number | null} */ next_before = null,
  ) => {
    const threads = rows.map(({ message_id, ...listed }) => ({ ...listed, last: { message_id } }));
    calls.at(-1)?.resolve({ principal, threads, next_before, unread: { waiting: rows.length } });
    await settle();
  };
  return {
    next,
    calls,
    opened,
    answer,
    otherAccount: () => otherAccount,
    asked,
    /** Whether the person says yes when asked to leave a draft. */
    leave: (/** @type {boolean} */ yes) => (leave = yes),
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

test("a press survives a read again for the thread on screen", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  h.next.press();
  // More threads come to wait while the press's read is in flight.
  h.next.show(A, "t1");
  assert.equal(h.calls[0].signal.aborted, true);
  await h.answer([ROW_A1, ROW_B1]);
  assert.deepEqual(h.opened, [{ page_id: B, link: { thread: "t1", title: "Page b" } }]);
});

test("a read goes on through more pages, up to NEXT_PAGES, for a thread to offer", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  await h.answer([ROW_A1], ME, 90);
  assert.deepEqual(h.calls[1].args, { view: "waiting", limit: NEXT_PAGE_SIZE, before: 90 });
  await h.answer([ROW_B1]);
  assert.deepEqual(h.snapshot().next, ROW_B1);
  // A list with nothing to offer stops after NEXT_PAGES pages.
  const start = h.calls.length;
  h.next.show(A, "t1");
  for (let page = 0; page < NEXT_PAGES; page++) await h.answer([ROW_A1], ME, 90 - page);
  assert.equal(h.calls.length - start, NEXT_PAGES);
  assert.equal(h.snapshot().name, "ready");
  assert.equal(h.snapshot().next, null);
});

test("an unsent comment opens a thread on this Page before one elsewhere", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  await h.answer([ROW_B1, ROW_A2]);
  assert.deepEqual(h.snapshot().next, ROW_B1);
  // The newest row is on Page B; Page A's own thread sits below it.
  h.next.press(true);
  assert.equal(h.calls.length, 2);
  await h.answer([ROW_B1, ROW_A2]);
  assert.deepEqual(h.opened, [{ page_id: A, link: { thread: "t2", title: "Page a" } }]);
  assert.deepEqual(h.asked, []);
  // The same, with Page A's thread on a later page of the list.
  h.next.show(A, "t1");
  await h.answer([ROW_B2]);
  h.next.press(true);
  await h.answer([ROW_B2], ME, 50);
  assert.deepEqual(h.calls.at(-1)?.args, { view: "waiting", limit: NEXT_PAGE_SIZE, before: 50 });
  await h.answer([row(A, "t3")]);
  assert.deepEqual(h.opened.at(-1), { page_id: A, link: { thread: "t3", title: "Page a" } });
  assert.deepEqual(h.asked, []);
});

test("leaving an unsent comment for another Page asks once, when this Page has none", async () => {
  const h = harness();
  h.next.bind(ME);
  h.next.show(A, "t1");
  await h.answer([ROW_A1, ROW_B1]);
  // No: nothing opens, and the row stays offered.
  h.next.press(true);
  assert.equal(h.calls.length, 2);
  await h.answer([ROW_A1, ROW_B1]);
  assert.deepEqual(h.asked, [LEAVE_UNSENT]);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.opened, []);
  assert.equal(h.snapshot().name, "ready");
  assert.deepEqual(h.snapshot().next, ROW_B1);
  // Yes: the press goes ahead as one without a draft, and follows the newest row.
  h.leave(true);
  h.next.press(true);
  await h.answer([ROW_A1, ROW_B1]);
  assert.equal(h.asked.length, 2);
  assert.equal(h.calls.length, 4);
  await h.answer([ROW_A1, ROW_B1]);
  assert.deepEqual(h.opened, [{ page_id: B, link: { thread: "t1", title: "Page b" } }]);
  // Pressed during a read, with nothing waiting on this Page: it asks too.
  h.leave(false);
  h.next.show(A, "t1");
  h.next.press(true);
  await h.answer([ROW_A1, ROW_B2]);
  assert.equal(h.asked.length, 3);
  assert.deepEqual(h.snapshot().next, ROW_B2);
  assert.equal(h.opened.length, 1);
});
