import assert from "node:assert/strict";
import { test } from "node:test";
import { runTable } from "../shared/machine-test.ts";
import {
  WEBHOOK_ATTEMPTS,
  WEBHOOK_RETRY_DELAYS_MS,
  WEBHOOK_SENDING_MS,
  webhookDeliveryMachine,
} from "./webhook-delivery-machine.ts";

const waiting = { name: "waiting", attempt: 1, dueAt: 1_000 };
const sending = { name: "sending", attempt: 2, dueAt: 9_000 };
const last = { name: "sending", attempt: WEBHOOK_ATTEMPTS, dueAt: 9_000 };
const accepted = { name: "accepted" };
const abandoned = { name: "abandoned" };
const send = [{ type: "send" }];
const answered = (status) => ({ type: "answered", now: 5_000, status });
const failed = { type: "failed", now: 5_000 };
const due = (now) => ({ type: "due", now });
const rejected = (state, reason) => ({ state, effects: [], rejected: reason });
const settled = "the message is settled";
const retry = {
  state: { name: "waiting", attempt: 2, dueAt: 5_000 + WEBHOOK_RETRY_DELAYS_MS[1] },
  effects: [],
};
const gone = { state: abandoned, effects: [] };

test("webhook delivery machine: every state and event", async () => {
  await runTable(webhookDeliveryMachine, [
    {
      case: "now",
      state: waiting,
      event: due(1_000),
      expect: {
        state: { name: "sending", attempt: 2, dueAt: 1_000 + WEBHOOK_SENDING_MS },
        effects: send,
      },
    },
    {
      case: "early",
      state: waiting,
      event: due(999),
      expect: rejected(waiting, "it is not due yet"),
    },
    { state: waiting, event: answered(200), expect: rejected(waiting, "no attempt is out") },
    { state: waiting, event: failed, expect: rejected(waiting, "no attempt is out") },
    {
      case: "unanswered",
      state: sending,
      event: due(9_000),
      expect: {
        state: { name: "sending", attempt: 3, dueAt: 9_000 + WEBHOOK_SENDING_MS },
        effects: send,
      },
    },
    { case: "last-unanswered", state: last, event: due(9_000), expect: gone },
    {
      case: "early",
      state: sending,
      event: due(8_999),
      expect: rejected(sending, "it is not due yet"),
    },
    {
      case: "accepted",
      state: sending,
      event: answered(204),
      expect: { state: accepted, effects: [] },
    },
    { case: "refused", state: sending, event: answered(410), expect: gone },
    { case: "refused", state: sending, event: answered(413), expect: gone },
    { case: "retry", state: sending, event: answered(503), expect: retry },
    {
      case: "retry",
      label: "a redirect is not followed",
      state: sending,
      event: answered(302),
      expect: retry,
    },
    { case: "exhausted", state: last, event: answered(500), expect: gone },
    { case: "retry", state: sending, event: failed, expect: retry },
    { case: "exhausted", state: last, event: failed, expect: gone },
    ...[accepted, abandoned].flatMap((state) =>
      [due(1), answered(200), failed].map((event) => ({
        state,
        event,
        expect: rejected(state, settled),
      })),
    ),
  ]);
});

test("retries stay inside the spec's bounds", () => {
  assert.ok(WEBHOOK_ATTEMPTS >= 3 && WEBHOOK_ATTEMPTS <= 5);
  assert.ok(WEBHOOK_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) <= 15 * 60_000);
});
