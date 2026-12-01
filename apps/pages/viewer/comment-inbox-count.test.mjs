// The library's Inbox count: its transition over every state and event, and
// InboxCount's requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COUNT_INITIAL, InboxCount, countTransition, unreadTotal } from "./comment-inbox-count.mjs";

const unknown = { name: "unknown", principal: "me" };
const counted = { name: "counted", principal: "me", total: 3 };
const unavailable = { name: "unavailable", principal: "me" };
const STATES = { initial: COUNT_INITIAL, unknown, counted, unavailable };

test("the count transition over every state and event", () => {
  const same = (state, event) => {
    const result = countTransition(state, event);
    assert.equal(result.state, state, `${state.name} × ${event.type} changes nothing`);
    assert.deepEqual(result.effects, []);
  };
  for (const state of Object.values(STATES)) {
    // bind: the same account changes nothing; another starts over.
    same(state, { type: "bind", principal: state.principal });
    assert.deepEqual(countTransition(state, { type: "bind", principal: "other" }), {
      state: { name: "unknown", principal: "other" },
      effects: [{ type: "cancel" }],
    });
    // An answer for another account changes nothing.
    for (const type of ["counted", "failed", "unavailable"])
      same(state, { type, principal: "other", total: 1 });
  }
  // refresh asks while an account is bound and the inbox may exist.
  same(COUNT_INITIAL, { type: "refresh" });
  same(unavailable, { type: "refresh" });
  for (const state of [unknown, counted])
    assert.deepEqual(countTransition(state, { type: "refresh" }), {
      state,
      effects: [{ type: "fetch", principal: "me" }],
    });
  // counted
  assert.deepEqual(countTransition(unknown, { type: "counted", principal: "me", total: 3 }), {
    state: counted,
    effects: [],
  });
  same(counted, { type: "counted", principal: "me", total: 3 });
  assert.equal(
    countTransition(counted, { type: "counted", principal: "me", total: 0 }).state.total,
    0,
  );
  same(unavailable, { type: "counted", principal: "me", total: 3 });
  // failed hides the number.
  same(unknown, { type: "failed", principal: "me" });
  assert.deepEqual(countTransition(counted, { type: "failed", principal: "me" }), {
    state: unknown,
    effects: [],
  });
  same(unavailable, { type: "failed", principal: "me" });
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

test("InboxCount asks with limit 1, keeps the latest answer, and stops when there is no inbox", async () => {
  const calls = [];
  const count = new InboxCount({
    call: (operation, args, { signal }) => {
      const reply = deferred();
      calls.push({ operation, args, signal, ...reply });
      return reply.promise;
    },
  });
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
  calls[0].resolve({ unread: { total: 9 } });
  calls[1].resolve({ unread: { total: 2 } });
  await settle();
  assert.deepEqual(count.store.snapshot(), { name: "counted", principal: "me", total: 2 });
  count.observe(0);
  assert.equal(count.store.snapshot().total, 0, "a mark's answer moves the number");
  count.refresh();
  calls[2].reject(Object.assign(Error("no"), { status: 404, code: "comment_inbox_unavailable" }));
  await settle();
  assert.equal(count.store.snapshot().name, "unavailable");
  count.refresh();
  assert.equal(calls.length, 3, "nothing asks again for this account");
  count.reset();
  assert.deepEqual(count.store.snapshot(), COUNT_INITIAL);
});

test("unreadTotal reads a count or nothing", () => {
  assert.equal(unreadTotal({ unread: { total: 4 } }), 4);
  for (const answer of [null, {}, { unread: { total: -1 } }, { unread: { total: "3" } }])
    assert.equal(unreadTotal(answer), null);
});
