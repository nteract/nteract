// @ts-check
/**
 * The read marks this tab sends to the account's comment inbox
 * (mark_comment_inbox_read), as a state machine. InboxMarks
 * (comment-inbox-marks.mjs) runs it.
 *
 * A mark names a thread and the newest message the person saw in it. The
 * Comments panel asks for one when it shows a thread, and again when a new
 * message arrives while it shows; the inbox screen asks for one when a row
 * is followed. Each thread and message is sent at most once, and marks for
 * one Page that come close together share one request.
 *
 * The sender is `running` or `stopped`. Stopped is for the rest of the tab's
 * session with this account: the server answered that the inbox is
 * unavailable, the credential is read-only, or the session ended. Nothing is
 * sent again until `reset` (another account signed in).
 *
 * Each mark in `marks`, keyed by markId, has a `status`:
 *
 *   pending ──flush──▶ sending ──held──▶ sent
 *                         │
 *                         └──not held──▶ retryHeld ──retry──▶ resending ──▶ sent
 *
 * - pending: waiting for its Page's batch to close. The first pending mark
 *   of a Page starts the batch (`batch` effect); `flush` closes it.
 * - sending: in request `request`.
 * - retryHeld: answered `held: false`: the inbox doesn't hold the Page yet,
 *   because the Page's first push to this account hasn't arrived. A `hold`
 *   timer sends it once more (`retry`).
 * - resending: the one repeat, in request `request`. Whatever it answers, the
 *   mark is done.
 * - sent: done. It stays so the same mark is never sent twice.
 *
 * A failure that doesn't stop the sender ends its marks as sent, silently: a
 * mark is a convenience, never an error in the panel. A newer mark for a
 * thread drops the thread's marks that are not in flight.
 *
 * Effects: `batch` starts a Page's batch timer; `send` sends one request;
 * `hold` starts the retry timer for a request answered `held: false`;
 * `cancel` drops every timer and request in flight.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {"pending" | "sending" | "sent" | "retryHeld" | "resending"} MarkStatus
 * @typedef {{ page_id: string, thread_id: string, message_id: string, status: MarkStatus, request: number | null }} Mark
 * @typedef {{ name: "running" | "stopped", next: number, marks: Record<string, Mark> }} MarksState
 * @typedef {{ page_id: string, thread_id: string, message_id: string }} MarkTarget
 * @typedef {({ type: "mark" } & MarkTarget)
 *   | { type: "flush", page_id: string }
 *   | { type: "answered", request: number, held: boolean }
 *   | { type: "failed", request: number, stop: boolean }
 *   | { type: "retry", request: number }
 *   | { type: "stop" }
 *   | { type: "reset" }} MarksEvent
 * @typedef {{ type: "batch", page_id: string }
 *   | { type: "send", request: number, page_id: string, marks: { thread_id: string, message_id: string }[] }
 *   | { type: "hold", request: number }
 *   | { type: "cancel" }} MarksEffect
 * @typedef {{ state: MarksState, effects: MarksEffect[], rejected?: string }} MarksStep
 */

/** The key of one mark: its Page, thread and message. */
export const markId = (/** @type {MarkTarget} */ { page_id, thread_id, message_id }) =>
  JSON.stringify([page_id, thread_id, message_id]);

/** @param {boolean} condition @param {string} message */
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
/** @param {unknown} value */
const isText = (value) => typeof value === "string" && value !== "";
/** @param {unknown} value */
const isRequest = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) > 0;
const STATUSES = ["pending", "sending", "sent", "retryHeld", "resending"];
/** @param {any} value */
const checkState = (value) => {
  check(isRequest(value.next), "next must be a request number");
  check(value.marks !== null && typeof value.marks === "object", "marks must be an object");
  for (const [id, mark] of Object.entries(value.marks)) {
    check(id === markId(mark), `mark ${id} is keyed by its target`);
    check(STATUSES.includes(mark.status), `mark ${id} has no status`);
    const flying = mark.status !== "pending" && mark.status !== "sent";
    check(flying ? isRequest(mark.request) : mark.request === null, `mark ${id} request`);
  }
};
/** @param {any} value */
const checkTarget = (value) => {
  for (const key of ["page_id", "thread_id", "message_id"])
    check(isText(value[key]), `${key} is required`);
};

export const marksSpec = Object.freeze({
  name: "comment-inbox-marks",
  states: ["running", "stopped"],
  events: ["mark", "flush", "answered", "failed", "retry", "stop", "reset"],
  unreachable: [],
  cases: {
    "running/mark": ["new", "repeat", "newer"],
    "running/flush": ["pending", "none"],
    "running/answered": ["held", "notHeld", "repeated", "unknown"],
    "running/failed": ["quiet", "stop", "unknown"],
    "running/retry": ["held", "superseded"],
    "running/reset": ["marks", "empty"],
  },
  validate: {
    states: { running: checkState, stopped: checkState },
    events: {
      mark: checkTarget,
      flush: (/** @type {any} */ value) => check(isText(value.page_id), "page_id is required"),
      answered: (/** @type {any} */ value) => {
        check(isRequest(value.request), "request is required");
        check(typeof value.held === "boolean", "held is a boolean");
      },
      failed: (/** @type {any} */ value) => {
        check(isRequest(value.request), "request is required");
        check(typeof value.stop === "boolean", "stop is a boolean");
      },
      retry: (/** @type {any} */ value) => check(isRequest(value.request), "request is required"),
      stop: () => {},
      reset: () => {},
    },
    effects: {
      batch: (/** @type {any} */ value) => check(isText(value.page_id), "page_id is required"),
      send: (/** @type {any} */ value) => {
        check(isRequest(value.request), "request is required");
        check(isText(value.page_id), "page_id is required");
        check(Array.isArray(value.marks) && value.marks.length > 0, "marks are required");
      },
      hold: (/** @type {any} */ value) => check(isRequest(value.request), "request is required"),
      cancel: () => {},
    },
  },
});

export const REJECT = Object.freeze({
  stopped: "Marks are stopped for this session",
  repeat: "This mark was already asked for",
  empty: "Nothing is pending for this Page",
  unknown: "No mark is in this request",
  superseded: "A newer mark replaced the held one",
  running: "The sender is already running",
});

/** @type {MarksState} */
export const MARKS_INITIAL = Object.freeze({ name: "running", next: 1, marks: Object.freeze({}) });

/** Statuses with a request in flight. */
const FLYING = new Set(["sending", "resending"]);

/**
 * @param {MarksState} current
 * @param {MarksEvent} input
 * @returns {MarksStep}
 */
function transition(current, input) {
  if (input.type === "reset") {
    if (current.name === "running" && Object.keys(current.marks).length === 0)
      return reject(current, REJECT.running);
    return { state: { ...MARKS_INITIAL, next: current.next }, effects: [{ type: "cancel" }] };
  }
  if (current.name === "stopped") return reject(current, REJECT.stopped);
  if (input.type === "stop")
    return {
      state: { name: "stopped", next: current.next, marks: {} },
      effects: [{ type: "cancel" }],
    };
  if (input.type === "mark") {
    const { page_id, thread_id, message_id } = input;
    const id = markId(input);
    if (Object.hasOwn(current.marks, id)) return reject(current, REJECT.repeat);
    // The Page's batch is open while any of its marks is pending, even one
    // this mark replaces: its timer still runs.
    const batching = Object.values(current.marks).some(
      (mark) => mark.page_id === page_id && mark.status === "pending",
    );
    /** @type {Record<string, Mark>} */
    const marks = {};
    // A newer message in a thread replaces its marks that are not in flight.
    for (const [key, mark] of Object.entries(current.marks))
      if (mark.page_id !== page_id || mark.thread_id !== thread_id || FLYING.has(mark.status))
        marks[key] = mark;
    marks[id] = { page_id, thread_id, message_id, status: "pending", request: null };
    return {
      state: { ...current, marks },
      effects: batching ? [] : [{ type: "batch", page_id }],
    };
  }
  if (input.type === "flush") {
    const request = current.next;
    const sent = Object.entries(current.marks).filter(
      ([, mark]) => mark.page_id === input.page_id && mark.status === "pending",
    );
    if (!sent.length) return reject(current, REJECT.empty);
    const marks = { ...current.marks };
    for (const [key, mark] of sent) marks[key] = { ...mark, status: "sending", request };
    return {
      state: { ...current, next: request + 1, marks },
      effects: [
        {
          type: "send",
          request,
          page_id: input.page_id,
          marks: sent.map(([, { thread_id, message_id }]) => ({ thread_id, message_id })),
        },
      ],
    };
  }
  const inRequest = Object.entries(current.marks).filter(
    ([, mark]) => mark.request === input.request,
  );
  if (input.type === "retry") {
    const held = inRequest.filter(([, mark]) => mark.status === "retryHeld");
    if (!held.length) return reject(current, REJECT.superseded);
    const request = current.next;
    const marks = { ...current.marks };
    for (const [key, mark] of held) marks[key] = { ...mark, status: "resending", request };
    return {
      state: { ...current, next: request + 1, marks },
      effects: [
        {
          type: "send",
          request,
          page_id: held[0][1].page_id,
          marks: held.map(([, { thread_id, message_id }]) => ({ thread_id, message_id })),
        },
      ],
    };
  }
  const flying = inRequest.filter(([, mark]) => FLYING.has(mark.status));
  if (!flying.length) return reject(current, REJECT.unknown);
  if (input.type === "failed" && input.stop)
    return {
      state: { name: "stopped", next: current.next, marks: {} },
      effects: [{ type: "cancel" }],
    };
  const marks = { ...current.marks };
  let holding = false;
  for (const [key, mark] of flying) {
    const hold = input.type === "answered" && !input.held && mark.status === "sending";
    holding ||= hold;
    marks[key] = hold
      ? { ...mark, status: "retryHeld" }
      : { ...mark, status: "sent", request: null };
  }
  return {
    state: { ...current, marks },
    effects: holding ? [{ type: "hold", request: input.request }] : [],
  };
}

export const marksMachine = defineMachine({
  ...marksSpec,
  initial: MARKS_INITIAL,
  transition,
});
