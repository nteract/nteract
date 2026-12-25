/**
 * One webhook message on its way to one callback: when it is sent, sent again
 * and given up on. mcp-event-store.ts persists the state in the row
 * `mcp_event_deliveries`, and mcp-events.ts sends.
 *
 * States:
 * - waiting: attempt `attempt + 1` goes out at `dueAt` (ms). `attempt` counts
 *   the attempts that failed.
 * - sending: attempt `attempt` is out. If its answer is never recorded, as when
 *   the object is lost mid-request, it counts as unanswered at `dueAt`.
 * - accepted: the endpoint answered 2xx.
 * - abandoned: it refused the message for good, or the attempts ran out.
 *
 * Events: `due` (the alarm, at `now`), `answered` (the endpoint's `status`,
 * at `now`), `failed` (no answer, at `now`).
 *
 * Every attempt of one message carries the same `webhook-id`, so a receiver
 * drops the repeat when an answer was lost.
 */
import { defineMachine, reject } from "../shared/machine.ts";

export type WebhookDeliveryState =
  | { name: "waiting"; attempt: number; dueAt: number }
  | { name: "sending"; attempt: number; dueAt: number }
  | { name: "accepted" }
  | { name: "abandoned" };
export type WebhookDeliveryEvent =
  | { type: "due"; now: number }
  | { type: "answered"; now: number; status: number }
  | { type: "failed"; now: number };
export type WebhookDeliveryEffect = { type: "send" };

/** Waits before attempts two to five: about seven and a half minutes in all.
 * The spec asks for three to five attempts within ten to fifteen minutes. */
export const WEBHOOK_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  5_000, 30_000, 120_000, 300_000,
]);
export const WEBHOOK_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1;
/** How long an attempt may go without a recorded answer. It is longer than
 * the request's own timeout (webhook-transport.ts). */
export const WEBHOOK_SENDING_MS = 60_000;

const time = (value: unknown, label: string) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw Error(`${label} must be a time in ms`);
};
const attempt = (value: unknown, min: number) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw Error(`attempt must be an integer of at least ${min}`);
};
const DONE = "the message is settled";

export const webhookDeliveryMachine: import("../shared/machine.ts").Machine<
  WebhookDeliveryState,
  WebhookDeliveryEvent,
  WebhookDeliveryEffect
> = defineMachine({
  name: "webhook-delivery",
  states: ["waiting", "sending", "accepted", "abandoned"],
  events: ["due", "answered", "failed"],
  initial: { name: "waiting", attempt: 0, dueAt: 0 } as WebhookDeliveryState,
  cases: {
    "waiting/due": ["now", "early"],
    "sending/due": ["unanswered", "last-unanswered", "early"],
    "sending/answered": ["accepted", "refused", "retry", "exhausted"],
    "sending/failed": ["retry", "exhausted"],
  },
  validate: {
    states: {
      waiting: (state) => {
        attempt(state.attempt, 0);
        time(state.dueAt, "dueAt");
      },
      sending: (state) => {
        attempt(state.attempt, 1);
        time(state.dueAt, "dueAt");
      },
      accepted: () => {},
      abandoned: () => {},
    },
    events: {
      due: (event) => time(event.now, "now"),
      answered: (event) => {
        time(event.now, "now");
        if (typeof event.status !== "number" || !Number.isSafeInteger(event.status))
          throw Error("status must be an HTTP status");
      },
      failed: (event) => time(event.now, "now"),
    },
    effects: { send: () => {} },
  },
  transition(state, event) {
    if (state.name === "accepted" || state.name === "abandoned") return reject(state, DONE);
    const send = (
      failed: number,
      now: number,
    ): import("../shared/machine.ts").TransitionResult<
      WebhookDeliveryState,
      WebhookDeliveryEffect
    > => ({
      state: { name: "sending", attempt: failed + 1, dueAt: now + WEBHOOK_SENDING_MS },
      effects: [{ type: "send" }],
    });
    if (event.type === "due") {
      if (event.now < state.dueAt) return reject(state, "it is not due yet");
      if (state.attempt >= WEBHOOK_ATTEMPTS) return { state: { name: "abandoned" }, effects: [] };
      return send(state.attempt, event.now);
    }
    if (state.name === "waiting") return reject(state, "no attempt is out");
    if (event.type === "answered") {
      if (event.status >= 200 && event.status < 300)
        return { state: { name: "accepted" }, effects: [] };
      // 410: the receiver does not want this message. 413: it never fits.
      if (event.status === 410 || event.status === 413)
        return { state: { name: "abandoned" }, effects: [] };
    }
    const wait = WEBHOOK_RETRY_DELAYS_MS[state.attempt - 1];
    return wait === undefined
      ? { state: { name: "abandoned" }, effects: [] }
      : {
          state: { name: "waiting", attempt: state.attempt, dueAt: event.now + wait },
          effects: [],
        };
  },
});
