import assert from "node:assert/strict";
import test from "node:test";
import { answerPeerClose } from "./wire.ts";

const replies = (code, reason, close) => {
  const calls = [];
  answerPeerClose({ send() {}, close: close ?? ((...args) => calls.push(args)) }, code, reason);
  return calls;
};

test("a peer's close is answered with its own code when that code may be sent", () => {
  for (const code of [1000, 1001, 1011, 4000, 4503, 4999])
    assert.deepEqual(replies(code, "why"), [[code, "why"]], String(code));
});

test("a close with a code that may not be sent is answered without one", () => {
  for (const code of [0, 1004, 1005, 1015, 5000])
    assert.deepEqual(replies(code, ""), [[]], String(code));
});

test("a dropped connection sent no Close frame, so nothing answers it", () => {
  assert.deepEqual(replies(1006, ""), []);
});

test("a socket that already closed doesn't fail the handler", () => {
  assert.doesNotThrow(() =>
    replies(1000, "done", () => {
      throw new Error("already closed");
    }),
  );
});
