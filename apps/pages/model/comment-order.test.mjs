import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { byCreated, createdOrder } from "./comment-order.mjs";

test("messages order by the operation that created them, not by any field", () => {
  let doc = A.from({ messages: {} });
  doc = A.change(doc, (draft) => {
    draft.messages.first = { createdAt: "2026-11-30T12:05:00.000Z" };
  });
  doc = A.change(doc, (draft) => {
    draft.messages.second = { createdAt: "2026-11-30T12:00:00.000Z" };
  });
  const first = createdOrder(doc.messages.first);
  const second = createdOrder(doc.messages.second);
  assert.ok(first.counter > 0 && first.actor);
  assert.ok(byCreated(first, second) < 0, "the later change sorts after, whatever its clock says");
  assert.equal(byCreated(first, first), 0);
});

test("a value that is not an object of a document sorts first", () => {
  for (const value of [null, undefined, "text", 3, {}, []])
    assert.deepEqual(createdOrder(value), { counter: 0, actor: "" });
});

test("equal counters order by actor", () => {
  assert.ok(byCreated({ counter: 4, actor: "aa" }, { counter: 4, actor: "bb" }) < 0);
  assert.ok(byCreated({ counter: 5, actor: "aa" }, { counter: 4, actor: "bb" }) > 0);
});
