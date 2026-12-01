// The library's Inbox count: its transition over every state and event, and
// InboxCount's requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COUNT_INITIAL,
  InboxCount,
  countTransition,
  unreadTotal,
  unreadWaiting,
} from "./comment-inbox-count.mjs";

const unknown = { name: "unknown", principal: "me", read: 2 };
const counted = { name: "counted", principal: "me", waiting: 3, read: 2 };
const unavailable = { name: "unavailable", principal: "me", read: 2 };
const STATES = { initial: COUNT_INITIAL, unknown, counted, unavailable };

test("the count transition over every state and event", () => {
  const same = (state, event) => {
    const result = countTransition(state, event);
    assert.equal(result.state, state, `${state.name} × ${event.type} changes nothing`);
    assert.deepEqual(result.effects, []);
  };
  for (const state of Object.values(STATES)) {
    // bind: the same account changes nothing; another starts over and drops
    // the read in flight.
    same(state, { type: "bind", principal: state.principal });
    assert.deepEqual(countTransition(state, { type: "bind", principal: "other" }), {
      state: { name: "unknown", principal: "other", read: state.read + 1 },
      effects: [{ type: "cancel" }],
    });
    // An answer for another account changes nothing.
    for (const type of ["counted", "failed", "observed", "unavailable"])
      same(state, { type, principal: "other", read: state.read, waiting: 1 });
  }
  // refresh starts the next read while an account is bound and the inbox
  // may exist.
  same(COUNT_INITIAL, { type: "refresh" });
  same(unavailable, { type: "refresh" });
  for (const state of [unknown, counted])
    assert.deepEqual(countTransition(state, { type: "refresh" }), {
      state: { ...state, read: 3 },
      effects: [{ type: "fetch", principal: "me", read: 3 }],
    });
  // counted: only the latest read's answer counts.
  assert.deepEqual(
    countTransition(unknown, { type: "counted", principal: "me", read: 2, waiting: 3 }),
    {
      state: counted,
      effects: [],
    },
  );
  same(unknown, { type: "counted", principal: "me", read: 1, waiting: 3 });
  same(counted, { type: "counted", principal: "me", read: 2, waiting: 3 });
  same(counted, { type: "counted", principal: "me", read: 1, waiting: 0 });
  assert.equal(
    countTransition(counted, { type: "counted", principal: "me", read: 2, waiting: 0 }).state
      .waiting,
    0,
  );
  same(unavailable, { type: "counted", principal: "me", read: 2, waiting: 3 });
  // failed hides the number, for the latest read only.
  same(unknown, { type: "failed", principal: "me", read: 2 });
  assert.deepEqual(countTransition(counted, { type: "failed", principal: "me", read: 2 }), {
    state: unknown,
    effects: [],
  });
  same(counted, { type: "failed", principal: "me", read: 1 });
  same(unavailable, { type: "failed", principal: "me", read: 2 });
  // observed: a waiting count another answer carried, newer than any read in flight.
  for (const state of [unknown, counted])
    assert.deepEqual(countTransition(state, { type: "observed", principal: "me", waiting: 5 }), {
      state: { name: "counted", principal: "me", waiting: 5, read: 3 },
      effects: [{ type: "cancel" }],
    });
  same(unavailable, { type: "observed", principal: "me", waiting: 5 });
  // unavailable hides the control for good.
  for (const state of [unknown, counted])
    assert.deepEqual(countTransition(state, { type: "unavailable", principal: "me" }), {
      state: unavailable,
      effects: [{ type: "cancel" }],
    });
  same(unavailable, { type: "unavailable", principal: "me" });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const calls = [];
  let otherAccount = 0;
  const count = new InboxCount({
    call: (operation, args, { signal }) => {
      const reply = deferred();
      calls.push({ operation, args, signal, ...reply });
      return reply.promise;
    },
    onOtherAccount: () => otherAccount++,
  });
  return { count, calls, otherAccount: () => otherAccount };
}
const waiting = (count) => {
  const state = count.store.snapshot();
  return state.name === "counted" ? state.waiting : null;
};

test("InboxCount asks with limit 1, keeps the latest answer, and stops when there is no inbox", async () => {
  const { count, calls } = harness();
  count.refresh();
  assert.equal(calls.length, 0, "no account, no request");
  count.bind("me");
  count.refresh();
  count.refresh();
  assert.deepEqual(
    calls.map((call) => [call.operation, call.args]),
    [
      ["list_comment_inbox", { limit: 1 }],
      ["list_comment_inbox", { limit: 1 }],
    ],
  );
  assert.equal(calls[0].signal.aborted, true, "a refresh replaces the request in flight");
  calls[0].resolve({ unread: { total: 14, waiting: 9 }, principal: "me" });
  calls[1].resolve({ unread: { total: 7, waiting: 2 }, principal: "me" });
  await settle();
  assert.equal(waiting(count), 2);
  count.observe(0);
  assert.equal(waiting(count), 0, "a mark's answer moves the number");
  count.refresh();
  calls[2].reject(Object.assign(Error("no"), { status: 404, code: "comment_inbox_unavailable" }));
  await settle();
  assert.equal(count.store.snapshot().name, "unavailable");
  count.refresh();
  assert.equal(calls.length, 3, "nothing asks again for this account");
  count.reset();
  assert.equal(count.store.snapshot().principal, null);
  assert.equal(count.store.snapshot().name, "unknown");
});

test("a waiting count observed during a read wins, whichever settles first", async () => {
  // The read answers before the mark's count is observed.
  {
    const { count, calls } = harness();
    count.bind("me");
    count.refresh();
    calls[0].resolve({ unread: { total: 9, waiting: 4 }, principal: "me" });
    await settle();
    count.observe(1);
    assert.equal(waiting(count), 1);
  }
  // The mark's count is observed while the read is in flight: the read is
  // cancelled, and its late answer changes nothing.
  {
    const { count, calls } = harness();
    count.bind("me");
    count.refresh();
    count.observe(1);
    assert.equal(calls[0].signal.aborted, true);
    calls[0].resolve({ unread: { total: 9, waiting: 4 }, principal: "me" });
    await settle();
    assert.equal(waiting(count), 1);
    count.refresh();
    calls[1].resolve({ unread: { total: 5, waiting: 0 }, principal: "me" });
    await settle();
    assert.equal(waiting(count), 0, "the next refresh still counts");
  }
});

test("a count answered for another account shows no number and asks who is signed in", async () => {
  const { count, calls, otherAccount } = harness();
  count.bind("me");
  count.refresh();
  calls[0].resolve({ unread: { total: 12, waiting: 7 }, principal: "someone-else" });
  await settle();
  assert.equal(count.store.snapshot().name, "unknown");
  assert.equal(otherAccount(), 1);
});

test("unreadTotal and unreadWaiting read a count or nothing", () => {
  assert.equal(unreadTotal({ unread: { total: 4, waiting: 1 } }), 4);
  assert.equal(unreadWaiting({ unread: { total: 4, waiting: 1 } }), 1);
  for (const answer of [null, {}, { unread: { total: -1 } }, { unread: { total: "3" } }])
    assert.equal(unreadTotal(answer), null);
  for (const answer of [
    { unread: { total: 4 } },
    { unread: { waiting: -1 } },
    { unread: { waiting: "3" } },
  ])
    assert.equal(unreadWaiting(answer), null);
});

test("the count is the threads waiting on the person, never every unread thread", async () => {
  const { count, calls } = harness();
  count.bind("me");
  count.refresh();
  // Two of the three unread threads are on a Page the account owns and never
  // joined.
  calls[0].resolve({ unread: { total: 3, shared: 0, waiting: 1, pages: {} }, principal: "me" });
  await settle();
  assert.equal(waiting(count), 1);
  // An answer that carries no waiting count reads as a failed read.
  count.refresh();
  calls[1].resolve({ unread: { total: 3 }, principal: "me" });
  await settle();
  assert.equal(count.store.snapshot().name, "unknown");
});
