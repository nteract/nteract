// The read-mark sender: its machine over every state and event, its driver
// in virtual time, and the message a mark names.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { VirtualTimeScheduler } from "rxjs";
import { runTable } from "../shared/machine-test.mjs";
import {
  MARKS_INITIAL,
  MARKS_KEPT_PER_THREAD,
  REJECT,
  markId,
  marksMachine,
} from "./comment-inbox-marks-machine.mjs";
import { InboxMarks, MARK_BATCH_MS, MARK_HOLD_MS, stopsMarks } from "./comment-inbox-marks.mjs";
import { newestMessage, threadMark } from "./comment-thread-mark.mjs";

const PAGE = "1a160b47-6df1-4983-81eb-000000000001";
const ME = "user:me";
const target = (thread = "t1", message = "m1", page = PAGE, principal = ME) => ({
  page_id: page,
  principal,
  thread_id: thread,
  message_id: message,
});
const mark = (status, request = null, at = target()) => ({
  [markId(at)]: { ...at, status, request },
});
const running = (marks = {}, next = 1, flights = {}, recount = false) => ({
  name: "running",
  next,
  marks,
  flights,
  recount,
});
const stopped = { name: "stopped", next: 3, marks: {}, flights: {}, recount: false };
const S = {
  empty: running(),
  pending: running(mark("pending")),
  sending: running(mark("sending", 1), 2, { 1: false }),
  held: running(mark("retryHeld", 1), 2),
  resending: running(mark("resending", 2), 3, { 2: false }),
};
/** Two requests in flight, for two Pages, each overlapping the other. */
const OTHER_PAGE = "1a160b47-6df1-4983-81eb-000000000009";
const both = running(
  { ...mark("sending", 1), ...mark("sending", 2, target("t9", "m1", OTHER_PAGE)) },
  3,
  { 1: true, 2: true },
);
const rejected = (state, reason) => ({ state, effects: [], rejected: reason });
const send = (request) => ({
  type: "send",
  request,
  page_id: PAGE,
  principal: ME,
  marks: [{ thread_id: "t1", message_id: "m1" }],
});

const ROWS = [
  {
    case: "new",
    state: S.empty,
    event: { type: "mark", ...target() },
    expect: { state: S.pending, effects: [{ type: "batch", page_id: PAGE, principal: ME }] },
  },
  {
    case: "repeat",
    state: S.sending,
    event: { type: "mark", ...target() },
    expect: rejected(S.sending, REJECT.repeat),
  },
  {
    case: "newer",
    state: S.pending,
    event: { type: "mark", ...target("t1", "m2") },
    // The older pending mark goes; the Page's batch is already open.
    expect: { state: running(mark("pending", null, target("t1", "m2"))), effects: [] },
  },
  {
    case: "newer",
    note: "a confirmed record stays, so an older row followed later can't evict it",
    state: running({ ...mark("sent", null, target("t1", "m2")), ...mark("retryHeld", 1) }, 2),
    event: { type: "mark", ...target("t1", "m3") },
    expect: {
      state: running(
        { ...mark("sent", null, target("t1", "m2")), ...mark("pending", null, target("t1", "m3")) },
        2,
      ),
      effects: [{ type: "batch", page_id: PAGE, principal: ME }],
    },
  },
  {
    case: "new",
    note: "an older message after a newer one is confirmed sends it, and keeps both",
    state: running(mark("sent", null, target("t1", "m2"))),
    event: { type: "mark", ...target("t1", "m1") },
    expect: {
      state: running({ ...mark("sent", null, target("t1", "m2")), ...mark("pending") }),
      effects: [{ type: "batch", page_id: PAGE, principal: ME }],
    },
  },
  {
    case: "noAccount",
    state: S.empty,
    event: { type: "mark", ...target(), principal: null },
    expect: rejected(S.empty, REJECT.noAccount),
  },
  {
    case: "new",
    note: "another account's mark for the same Page is its own batch",
    state: S.pending,
    event: { type: "mark", ...target("t1", "m1", PAGE, "user:other") },
    expect: {
      state: running({
        ...mark("pending"),
        ...mark("pending", null, target("t1", "m1", PAGE, "user:other")),
      }),
      effects: [{ type: "batch", page_id: PAGE, principal: "user:other" }],
    },
  },
  {
    case: "pending",
    state: S.pending,
    event: { type: "flush", page_id: PAGE, principal: ME },
    expect: { state: S.sending, effects: [send(1)] },
  },
  {
    case: "none",
    state: S.sending,
    event: { type: "flush", page_id: PAGE, principal: ME },
    expect: rejected(S.sending, REJECT.empty),
  },
  {
    case: "pending",
    note: "a request sent while another flies overlaps it",
    state: running(
      { ...mark("sending", 1, target("t9", "m1", OTHER_PAGE)), ...mark("pending") },
      2,
      { 1: false },
    ),
    event: { type: "flush", page_id: PAGE, principal: ME },
    expect: {
      state: running(
        { ...mark("sending", 1, target("t9", "m1", OTHER_PAGE)), ...mark("sending", 2) },
        3,
        { 1: true, 2: true },
      ),
      effects: [send(2)],
    },
  },
  {
    case: "held",
    state: S.sending,
    event: { type: "answered", request: 1, held: true, waiting: 4 },
    expect: { state: running(mark("sent"), 2), effects: [{ type: "observe", waiting: 4 }] },
  },
  {
    case: "held",
    note: "a thread keeps its newest few confirmed records, dropping the oldest asked for",
    state: running(
      {
        ...Object.assign(
          {},
          ...Array.from({ length: MARKS_KEPT_PER_THREAD }, (_, n) =>
            mark("sent", null, target("t1", `old${n}`)),
          ),
        ),
        ...mark("sending", 1),
      },
      2,
      { 1: false },
    ),
    event: { type: "answered", request: 1, held: true, waiting: 0 },
    expect: {
      state: running(
        {
          ...Object.assign(
            {},
            ...Array.from({ length: MARKS_KEPT_PER_THREAD - 1 }, (_, n) =>
              mark("sent", null, target("t1", `old${n + 1}`)),
            ),
          ),
          ...mark("sent"),
        },
        2,
      ),
      effects: [{ type: "observe", waiting: 0 }],
    },
  },
  {
    case: "notHeld",
    state: S.sending,
    event: { type: "answered", request: 1, held: false, waiting: 4 },
    expect: {
      state: S.held,
      effects: [
        { type: "hold", request: 1 },
        { type: "observe", waiting: 4 },
      ],
    },
  },
  {
    case: "repeated",
    note: "a repeat the inbox still doesn't hold leaves the table, unconfirmed",
    state: S.resending,
    event: { type: "answered", request: 2, held: false, waiting: null },
    expect: { state: running({}, 3), effects: [] },
  },
  {
    case: "unknown",
    state: S.held,
    event: { type: "answered", request: 1, held: true, waiting: 0 },
    expect: rejected(S.held, REJECT.unknown),
  },
  {
    case: "overlapped",
    note: "its count may be older than the other request's: neither counts",
    state: both,
    event: { type: "answered", request: 2, held: true, waiting: 0 },
    expect: {
      state: running(
        { ...mark("sending", 1), ...mark("sent", null, target("t9", "m1", OTHER_PAGE)) },
        3,
        { 1: true },
        true,
      ),
      effects: [],
    },
  },
  {
    case: "last",
    state: running(
      { ...mark("sending", 1), ...mark("sent", null, target("t9", "m1", OTHER_PAGE)) },
      3,
      { 1: true },
      true,
    ),
    event: { type: "answered", request: 1, held: true, waiting: 7 },
    expect: {
      state: running({ ...mark("sent"), ...mark("sent", null, target("t9", "m1", OTHER_PAGE)) }, 3),
      effects: [{ type: "recount" }],
    },
  },
  {
    case: "quiet",
    note: "an unconfirmed mark leaves the table, so a later visit can send it",
    state: S.sending,
    event: { type: "failed", request: 1, stop: false },
    expect: { state: running({}, 2), effects: [] },
  },
  {
    case: "stop",
    state: S.sending,
    event: { type: "failed", request: 1, stop: true },
    expect: { state: { ...stopped, next: 2 }, effects: [{ type: "cancel" }] },
  },
  {
    case: "unknown",
    state: S.empty,
    event: { type: "failed", request: 1, stop: true },
    expect: rejected(S.empty, REJECT.unknown),
  },
  {
    case: "held",
    state: S.held,
    event: { type: "retry", request: 1 },
    expect: { state: S.resending, effects: [send(2)] },
  },
  {
    case: "superseded",
    state: S.pending,
    event: { type: "retry", request: 1 },
    expect: rejected(S.pending, REJECT.superseded),
  },
  {
    state: S.sending,
    event: { type: "stop" },
    expect: { state: { ...stopped, next: 2 }, effects: [{ type: "cancel" }] },
  },
  {
    case: "marks",
    state: both,
    event: { type: "reset" },
    expect: { state: { ...MARKS_INITIAL, next: 3 }, effects: [{ type: "cancel" }] },
  },
  {
    case: "empty",
    state: S.empty,
    event: { type: "reset" },
    expect: rejected(S.empty, REJECT.running),
  },
  ...[
    { type: "mark", ...target() },
    { type: "flush", page_id: PAGE, principal: ME },
    { type: "answered", request: 1, held: true, waiting: null },
    { type: "failed", request: 1, stop: false },
    { type: "retry", request: 1 },
    { type: "stop" },
  ].map((event) => ({ state: stopped, event, expect: rejected(stopped, REJECT.stopped) })),
  {
    state: stopped,
    event: { type: "reset" },
    expect: { state: { ...MARKS_INITIAL, next: 3 }, effects: [{ type: "cancel" }] },
  },
];

test("the mark sender answers every state and event", async () => {
  assert.deepEqual(await runTable(marksMachine, ROWS), {
    rows: ROWS.length,
    pairs: 14,
    unreachable: 0,
    cases: 19,
  });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const calls = [];
  const unread = [];
  let recounts = 0;
  let otherAccount = 0;
  const scheduler = new VirtualTimeScheduler();
  const marks = new InboxMarks(
    {
      call: (operation, args, { signal }) => {
        const reply = deferred();
        calls.push({ operation, args, signal, ...reply });
        return reply.promise;
      },
      onUnread: (waiting) => unread.push(waiting),
      onRecount: () => recounts++,
      onOtherAccount: () => otherAccount++,
    },
    { scheduler },
  );
  /** Move virtual time on by `ms`, running the timers due by then. */
  let now = 0;
  const advance = (ms) => {
    now += ms;
    scheduler.maxFrames = now;
    scheduler.flush();
    scheduler.frame = now;
  };
  return {
    marks,
    calls,
    unread,
    advance,
    recounts: () => recounts,
    otherAccount: () => otherAccount,
  };
}
const OTHER = "1a160b47-6df1-4983-81eb-000000000002";

test("marks for one Page close together share one request; each mark goes once", async () => {
  const { marks, calls, advance, unread } = harness();
  marks.mark(target("t1", "m1"));
  marks.mark(target("t2", "m5"));
  marks.mark(target("t9", "m1", OTHER));
  marks.mark(target("t1", "m1"));
  advance(MARK_BATCH_MS - 1);
  assert.equal(calls.length, 0, "the batch is still open");
  advance(1);
  assert.deepEqual(
    calls.map((call) => [call.operation, call.args]),
    [
      [
        "mark_comment_inbox_read",
        {
          page_id: PAGE,
          marks: [
            { thread_id: "t1", message_id: "m1" },
            { thread_id: "t2", message_id: "m5" },
          ],
          expected_principal: ME,
        },
      ],
      [
        "mark_comment_inbox_read",
        {
          page_id: OTHER,
          marks: [{ thread_id: "t9", message_id: "m1" }],
          expected_principal: ME,
        },
      ],
    ],
  );
  calls[0].resolve({ held: true, unread: { total: 6, shared: 0, waiting: 4, pages: {} } });
  calls[1].resolve({ held: true, unread: { total: 5, shared: 0, waiting: 3, pages: {} } });
  await settle();
  assert.deepEqual(unread, [], "overlapping answers report no count");
  marks.mark(target("t1", "m1"));
  advance(MARK_BATCH_MS * 4);
  assert.equal(calls.length, 2, "a mark already sent is never sent again");
});

test("a mark the inbox doesn't hold yet goes once more after the hold, then stops", async () => {
  const { marks, calls, advance } = harness();
  marks.mark(target());
  advance(MARK_BATCH_MS);
  calls[0].resolve({ held: false, unread: { total: 2, shared: 0, waiting: 0, pages: {} } });
  await settle();
  advance(MARK_HOLD_MS - 1);
  assert.equal(calls.length, 1);
  advance(1);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, calls[0].args);
  calls[1].resolve({ held: false, unread: { total: 2, shared: 0, waiting: 0, pages: {} } });
  await settle();
  advance(MARK_HOLD_MS * 3);
  assert.equal(calls.length, 2, "one repeat, then nothing");
  assert.deepEqual(marks.snapshot().marks, {}, "unconfirmed, the mark leaves the table");
  // A later visit to the thread asks again, and that goes.
  marks.mark(target());
  advance(MARK_BATCH_MS);
  assert.equal(calls.length, 3);
});

test("a failure is silent; sign-out, a read-only credential or no inbox stops the sender", async () => {
  const { marks, calls, advance } = harness();
  marks.mark(target("t1"));
  advance(MARK_BATCH_MS);
  calls[0].reject(new Error("Offline"));
  await settle();
  assert.equal(marks.snapshot().name, "running");
  marks.mark(target("t1"));
  advance(MARK_BATCH_MS);
  assert.equal(calls.length, 2, "a failed mark can be asked for again");
  calls[1].resolve({ held: true });
  await settle();
  marks.mark(target("t2"));
  advance(MARK_BATCH_MS);
  calls[2].reject(Object.assign(Error("read-only"), { status: 403 }));
  await settle();
  assert.equal(marks.snapshot().name, "stopped");
  marks.mark(target("t3"));
  advance(MARK_BATCH_MS);
  assert.equal(calls.length, 3, "nothing is sent once stopped");
  marks.reset();
  marks.mark(target("t3"));
  advance(MARK_BATCH_MS);
  assert.equal(calls.length, 4, "another account starts over");
  for (const error of [
    { status: 401 },
    { status: 404, code: "comment_inbox_unavailable" },
    { status: 403 },
  ])
    assert.equal(stopsMarks(error), true);
  for (const error of [
    { status: 500 },
    { code: "NETWORK_ERROR" },
    { status: 400 },
    { status: 403, code: "inbox_other_account" },
    null,
  ])
    assert.equal(stopsMarks(error), false);
});

test("a reset drops pending marks, timers and requests in flight", async () => {
  const { marks, calls, advance } = harness();
  marks.mark(target("t1"));
  advance(MARK_BATCH_MS);
  marks.mark(target("t2"));
  marks.reset();
  assert.equal(calls[0].signal.aborted, true);
  advance(MARK_BATCH_MS * 2);
  assert.equal(calls.length, 1);
  calls[0].resolve({ held: false });
  await settle();
  advance(MARK_HOLD_MS * 2);
  assert.equal(calls.length, 1);
});

test("the newest message is the one written last in the document, whatever its clock", () => {
  let doc = A.from({ threads: { t1: { messages: {} } } });
  doc = A.change(doc, (draft) => {
    draft.threads.t1.messages.first = { createdAt: "2026-11-30T12:05:00.000Z" };
  });
  doc = A.change(doc, (draft) => {
    // A reply from a clock that runs behind.
    draft.threads.t1.messages.reply = { createdAt: "2026-11-30T12:00:00.000Z" };
  });
  doc = A.change(doc, (draft) => {
    draft.threads.t1.messages.removed = { createdAt: "2026-11-30T12:10:00.000Z" };
  });
  const stored = doc.threads.t1.messages;
  const thread = {
    id: "t1",
    // The panel's projection, sorted by createdAt.
    messages: [
      { id: "reply", author: { principal: "user:ada", driver: "browser" } },
      { id: "first", author: { principal: "user:me", driver: "browser" } },
      { id: "removed", deletedAt: "2026-11-30T12:11:00.000Z" },
    ],
  };
  const sourceOf = (id) => stored[id];
  assert.equal(newestMessage(thread, sourceOf).id, "reply");
  assert.deepEqual(threadMark(thread, sourceOf, "user:me"), {
    thread_id: "t1",
    message_id: "reply",
  });
  assert.equal(
    threadMark(thread, sourceOf, "user:ada"),
    null,
    "a person's own browser message needs no mark",
  );
  const agent = {
    ...thread,
    messages: [{ id: "reply", author: { principal: "user:ada", driver: "kilo" } }],
  };
  assert.deepEqual(threadMark(agent, sourceOf, "user:ada"), {
    thread_id: "t1",
    message_id: "reply",
  });
  assert.equal(newestMessage({ id: "t", messages: [] }, sourceOf), null);
});

test("a mark names its account, is not sent without one, and a refusal for another account rechecks who is signed in", async () => {
  const { marks, calls, advance, otherAccount } = harness();
  marks.mark({ ...target(), principal: null });
  advance(MARK_BATCH_MS * 2);
  assert.equal(calls.length, 0, "no account, no mark");
  marks.mark(target());
  advance(MARK_BATCH_MS);
  assert.equal(calls[0].args.expected_principal, ME);
  calls[0].reject(
    Object.assign(Error("Sign in with the inbox's account to mark it read"), {
      status: 403,
      code: "inbox_other_account",
    }),
  );
  await settle();
  assert.equal(otherAccount(), 1);
  assert.equal(marks.snapshot().name, "running", "not a read-only credential");
  assert.deepEqual(marks.snapshot().marks, {});
});

test("overlapping mark requests read the count again once the last settles, in either order", async () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const { marks, calls, advance, unread, recounts } = harness();
    marks.mark(target("t1"));
    marks.mark(target("t9", "m1", OTHER));
    advance(MARK_BATCH_MS);
    assert.equal(calls.length, 2);
    const counts = [5, 4];
    calls[order[0]].resolve({ held: true, unread: { total: 9, waiting: counts[order[0]] } });
    await settle();
    assert.equal(recounts(), 0, "one request still flies");
    calls[order[1]].resolve({ held: true, unread: { total: 9, waiting: counts[order[1]] } });
    await settle();
    assert.deepEqual(unread, [], `${order}: no answer's count is taken as current`);
    assert.equal(recounts(), 1, `${order}: the count is read once`);
    // A lone request afterwards reports its count again.
    marks.mark(target("t2"));
    advance(MARK_BATCH_MS);
    calls[2].resolve({ held: true, unread: { total: 5, waiting: 3 } });
    await settle();
    assert.deepEqual(unread, [3]);
    assert.equal(recounts(), 1);
  }
});

test("following an old row after a newer mark was confirmed sends the old one once, and evicts nothing", async () => {
  const { marks, calls, advance } = harness();
  marks.mark(target("t1", "m2"));
  advance(MARK_BATCH_MS);
  calls[0].resolve({ held: true });
  await settle();
  // Back to a cached inbox row that still names m1.
  marks.mark(target("t1", "m1"));
  advance(MARK_BATCH_MS);
  assert.equal(calls.length, 2);
  calls[1].resolve({ held: true });
  await settle();
  // The panel shows the thread through m2 again: still confirmed.
  marks.mark(target("t1", "m2"));
  marks.mark(target("t1", "m1"));
  advance(MARK_BATCH_MS * 2);
  assert.equal(calls.length, 2, "neither is sent twice");
});

test("a mark without an account or an id is dropped without a throw", () => {
  const { marks, calls, advance } = harness();
  for (const missing of [
    { principal: null },
    { principal: "" },
    { message_id: undefined },
    { message_id: "" },
    { thread_id: null },
    { page_id: "" },
  ])
    assert.doesNotThrow(() => marks.mark({ ...target(), ...missing }), JSON.stringify(missing));
  advance(MARK_BATCH_MS * 2);
  assert.equal(calls.length, 0);
  assert.deepEqual(marks.snapshot().marks, {});
});
