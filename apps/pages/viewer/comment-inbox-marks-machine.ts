/**
 * The read marks this tab sends to the account's comment inbox
 * (mark_comment_inbox_read), as a state machine. InboxMarks
 * (comment-inbox-marks.ts) runs it.
 *
 * A mark names a thread, the newest message the person saw in it, and the
 * account (`principal`) whose Page session or inbox rows showed it. The
 * Comments panel asks for one when it shows a thread, and again when a new
 * message arrives while it shows; the inbox screen asks for one when a row
 * is followed. A mark with no known account is not sent. Marks for one Page
 * and account that come close together share one request, which names the
 * account as `expected_principal`, so the server refuses it when another
 * account has signed in since.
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
 *                         └──not held──▶ retryHeld ──retry──▶ resending ──held──▶ sent
 *
 * - pending: waiting for its batch to close. The first pending mark of a
 *   Page and account starts the batch (`batch` effect); `flush` closes it.
 * - sending: in request `request`.
 * - retryHeld: answered `held: false`: the inbox doesn't hold the Page yet,
 *   because the Page's first push to this account hasn't arrived. A `hold`
 *   timer sends it once more (`retry`).
 * - resending: the one repeat, in request `request`.
 * - sent: the server kept it (`held: true`). It stays so the same mark is
 *   never sent twice.
 *
 * A mark the server did not confirm (a failure that doesn't stop the sender,
 * or a repeat answered `held: false` again) leaves the table, silently: a
 * mark is a convenience, never an error in the panel, and a later visit to
 * the thread may ask for it again. Nothing asks again on its own: the panel
 * asks once per thread or message newly shown, the inbox once per click. A
 * newer mark for a thread replaces the thread's marks that were never
 * confirmed (`pending`, `retryHeld`); `sent` records and marks in flight
 * stay, so an older row followed later can't evict a newer confirmation.
 *
 * What bounds the table: per thread, at most MARKS_KEPT_PER_THREAD `sent`
 * records (the oldest asked for goes first), one never-confirmed mark, and
 * the marks in flight, which the batch window and the one retry keep few.
 * The threads are the ones this tab showed with this account; a reset
 * empties it.
 *
 * `flights` holds each request in flight and whether another request was in
 * flight at any time during its life (`true`). Answers can arrive in
 * another order than the server took the requests, so only an answer whose
 * request overlapped no other reports its `waiting` count, the Inbox count's
 * number (comment-inbox-count.ts), as `observe`. Once a
 * request that overlapped settles, `recount` is set, and when the last
 * request settles the count is read again (`recount` effect).
 *
 * Effects: `batch` starts a batch timer; `send` sends one request; `hold`
 * starts the retry timer for a request answered `held: false`; `observe`
 * reports an answer's `waiting` count; `recount` asks for the count again;
 * `cancel` drops every timer and request in flight.
 */
import { defineMachine, reject } from "../shared/machine.ts";

export type MarkStatus = "pending" | "sending" | "sent" | "retryHeld" | "resending";
export type Mark = {
  page_id: string;
  principal: string;
  thread_id: string;
  message_id: string;
  status: MarkStatus;
  request: number | null;
};
export type MarksState = {
  name: "running" | "stopped";
  next: number;
  marks: Record<string, Mark>;
  flights: Record<string, boolean>;
  recount: boolean;
};
export type MarkTarget = {
  page_id: string;
  principal: string;
  thread_id: string;
  message_id: string;
};
export type MarksEvent =
  | ({ type: "mark" } & Omit<MarkTarget, "principal"> & { principal: string | null })
  | { type: "flush"; page_id: string; principal: string }
  | { type: "answered"; request: number; held: boolean; waiting: number | null }
  | { type: "failed"; request: number; stop: boolean }
  | { type: "retry"; request: number }
  | { type: "stop" }
  | { type: "reset" };
export type MarksEffect =
  | { type: "batch"; page_id: string; principal: string }
  | {
      type: "send";
      request: number;
      page_id: string;
      principal: string;
      marks: { thread_id: string; message_id: string }[];
    }
  | { type: "hold"; request: number }
  | { type: "observe"; waiting: number }
  | { type: "recount" }
  | { type: "cancel" };
export type MarksStep = { state: MarksState; effects: MarksEffect[]; rejected?: string };

/** The key of one mark: its Page, account, thread and message. */
export const markId = ({
  page_id,
  principal,
  thread_id,
  message_id,
}: Partial<Record<keyof MarkTarget, unknown>>) =>
  JSON.stringify([page_id, principal, thread_id, message_id]);

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const isText = (value: unknown) => typeof value === "string" && value !== "";

const isRequest = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const STATUSES = ["pending", "sending", "sent", "retryHeld", "resending"];
/** Statuses with a request in flight. */
const FLYING = new Set(["sending", "resending"]);
/** Statuses of a mark the server hasn't kept and that isn't in flight. */
const UNCONFIRMED = new Set(["pending", "retryHeld"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const checkState = (value: Record<string, unknown>) => {
  check(isRequest(value.next), "next must be a request number");
  check(isRecord(value.marks), "marks must be an object");
  check(isRecord(value.flights), "flights must be an object");
  check(typeof value.recount === "boolean", "recount is a boolean");
  for (const [id, mark] of Object.entries(value.marks)) {
    check(isRecord(mark), `mark ${id} must be an object`);
    check(id === markId(mark), `mark ${id} is keyed by its target`);
    check(
      typeof mark.status === "string" && STATUSES.includes(mark.status),
      `mark ${id} has no status`,
    );
    const waiting = mark.status === "pending" || mark.status === "sent";
    check(waiting ? mark.request === null : isRequest(mark.request), `mark ${id} request`);
    if (FLYING.has(mark.status))
      check(Object.hasOwn(value.flights, String(mark.request)), `mark ${id} flies in a flight`);
  }
  for (const [request, overlapped] of Object.entries(value.flights)) {
    check(isRequest(Number(request)), `flight ${request} is a request`);
    check(typeof overlapped === "boolean", `flight ${request} says whether it overlapped`);
  }
};

const checkTarget = (value: Record<string, unknown>) => {
  for (const key of ["page_id", "thread_id", "message_id"] as const)
    check(isText(value[key]), `${key} is required`);
  check(value.principal === null || isText(value.principal), "principal is text or null");
};

const checkBatch = (value: Record<string, unknown>) => {
  check(isText(value.page_id), "page_id is required");
  check(isText(value.principal), "principal is required");
};

/** How many confirmed marks the table keeps for one thread. */
export const MARKS_KEPT_PER_THREAD = 3;

export const marksSpec = Object.freeze({
  name: "comment-inbox-marks",
  states: ["running", "stopped"],
  events: ["mark", "flush", "answered", "failed", "retry", "stop", "reset"],
  unreachable: [],
  cases: {
    "running/mark": ["new", "repeat", "newer", "noAccount"],
    "running/flush": ["pending", "none"],
    "running/answered": ["held", "notHeld", "repeated", "unknown", "overlapped", "last"],
    "running/failed": ["quiet", "stop", "unknown"],
    "running/retry": ["held", "superseded"],
    "running/reset": ["marks", "empty"],
  },
  validate: {
    states: { running: checkState, stopped: checkState },
    events: {
      mark: checkTarget,
      flush: checkBatch,
      answered: (value: Record<string, unknown>) => {
        check(isRequest(value.request), "request is required");
        check(typeof value.held === "boolean", "held is a boolean");
        check(
          value.waiting === null ||
            (typeof value.waiting === "number" &&
              Number.isSafeInteger(value.waiting) &&
              value.waiting >= 0),
          "waiting is a count or null",
        );
      },
      failed: (value: Record<string, unknown>) => {
        check(isRequest(value.request), "request is required");
        check(typeof value.stop === "boolean", "stop is a boolean");
      },
      retry: (value: Record<string, unknown>) =>
        check(isRequest(value.request), "request is required"),
      stop: () => {},
      reset: () => {},
    },
    effects: {
      batch: checkBatch,
      send: (value: Record<string, unknown>) => {
        check(isRequest(value.request), "request is required");
        checkBatch(value);
        check(Array.isArray(value.marks) && value.marks.length > 0, "marks are required");
      },
      hold: (value: Record<string, unknown>) =>
        check(isRequest(value.request), "request is required"),
      observe: (value: Record<string, unknown>) =>
        check(
          typeof value.waiting === "number" &&
            Number.isSafeInteger(value.waiting) &&
            value.waiting >= 0,
          "waiting is a count",
        ),
      recount: () => {},
      cancel: () => {},
    },
  },
});

export const REJECT = Object.freeze({
  stopped: "Marks are stopped for this session",
  repeat: "This mark was already asked for",
  noAccount: "No account is known for this mark",
  empty: "Nothing is pending for this Page",
  unknown: "No mark is in this request",
  superseded: "A newer mark replaced the held one",
  running: "The sender is already running",
});

export const MARKS_INITIAL: MarksState = Object.freeze({
  name: "running",
  next: 1,
  marks: Object.freeze({}),
  flights: Object.freeze({}),
  recount: false,
});

/** Whether `mark` belongs to the batch of `page_id` for `principal`. */
const inBatch = (mark: Mark, { page_id, principal }: { page_id: string; principal: string }) =>
  mark.page_id === page_id && mark.principal === principal;

/**
 * Send `sent` as request `current.next`, beside the requests in flight.
 */
function send(current: MarksState, sent: [string, Mark][], status: MarkStatus): MarksStep {
  const request = current.next;
  const marks = { ...current.marks };
  for (const [key, mark] of sent) marks[key] = { ...mark, status, request };
  // Every request in flight now overlaps another, this one included.
  const overlapping = Object.keys(current.flights).length > 0;

  const flights: Record<string, boolean> = {};
  for (const key of Object.keys(current.flights)) flights[key] = true;
  flights[String(request)] = overlapping;
  const [, { page_id, principal }] = sent[0];
  return {
    state: { ...current, next: request + 1, marks, flights },
    effects: [
      {
        type: "send",
        request,
        page_id,
        principal,
        marks: sent.map(([, { thread_id, message_id }]) => ({ thread_id, message_id })),
      },
    ],
  };
}

function transition(current: MarksState, input: MarksEvent): MarksStep {
  if (input.type === "reset") {
    if (current.name === "running" && Object.keys(current.marks).length === 0)
      return reject(current, REJECT.running);
    return { state: { ...MARKS_INITIAL, next: current.next }, effects: [{ type: "cancel" }] };
  }
  if (current.name === "stopped") return reject(current, REJECT.stopped);
  if (input.type === "stop") return stopped(current);
  if (input.type === "mark") {
    const { page_id, principal, thread_id, message_id } = input;
    if (principal === null) return reject(current, REJECT.noAccount);
    const id = markId({ page_id, principal, thread_id, message_id });
    if (Object.hasOwn(current.marks, id)) return reject(current, REJECT.repeat);
    // The batch is open while any of its marks is pending, even one this
    // mark replaces: its timer still runs.
    const batching = Object.values(current.marks).some(
      (mark) => inBatch(mark, { page_id, principal }) && mark.status === "pending",
    );

    const marks: Record<string, Mark> = {};
    // A newer message in a thread replaces its marks never confirmed.
    for (const [key, mark] of Object.entries(current.marks))
      if (
        !inBatch(mark, { page_id, principal }) ||
        mark.thread_id !== thread_id ||
        !UNCONFIRMED.has(mark.status)
      )
        marks[key] = mark;
    marks[id] = { page_id, principal, thread_id, message_id, status: "pending", request: null };
    return {
      state: { ...current, marks },
      effects: batching ? [] : [{ type: "batch", page_id, principal }],
    };
  }
  if (input.type === "flush") {
    const pending = Object.entries(current.marks).filter(
      ([, mark]) => inBatch(mark, input) && mark.status === "pending",
    );
    if (!pending.length) return reject(current, REJECT.empty);
    return send(current, pending, "sending");
  }
  const inRequest = Object.entries(current.marks).filter(
    ([, mark]) => mark.request === input.request,
  );
  if (input.type === "retry") {
    const held = inRequest.filter(([, mark]) => mark.status === "retryHeld");
    if (!held.length) return reject(current, REJECT.superseded);
    return send(current, held, "resending");
  }
  const key = String(input.request);
  if (!Object.hasOwn(current.flights, key)) return reject(current, REJECT.unknown);
  if (input.type === "failed" && input.stop) return stopped(current);
  const marks = { ...current.marks };
  let holding = false;
  for (const [id, mark] of inRequest) {
    if (!FLYING.has(mark.status)) continue;
    if (input.type === "answered" && input.held)
      marks[id] = { ...mark, status: "sent", request: null };
    else if (input.type === "answered" && mark.status === "sending") {
      marks[id] = { ...mark, status: "retryHeld" };
      holding = true;
    }
    // Unconfirmed: a later visit may ask for it again.
    else delete marks[id];
  }
  if (input.type === "answered" && input.held)
    for (const [, mark] of inRequest) keepNewestSent(marks, mark);
  const overlapped = current.flights[key];
  const { [key]: _settled, ...flights } = current.flights;

  const effects: MarksEffect[] = holding ? [{ type: "hold", request: input.request }] : [];
  let recount = current.recount || overlapped;
  if (input.type === "answered" && input.waiting !== null && !overlapped)
    effects.push({ type: "observe", waiting: input.waiting });
  if (recount && Object.keys(flights).length === 0) {
    effects.push({ type: "recount" });
    recount = false;
  }
  return { state: { ...current, marks, flights, recount }, effects };
}

/**
 * Drop the oldest `sent` records of `thread`'s thread beyond
 * MARKS_KEPT_PER_THREAD. `marks` keeps the order marks were first asked for.
 */
function keepNewestSent(marks: Record<string, Mark>, thread: Mark) {
  const sent = Object.keys(marks).filter((key) => {
    const mark = marks[key];
    return inBatch(mark, thread) && mark.thread_id === thread.thread_id && mark.status === "sent";
  });
  for (const key of sent.slice(0, Math.max(0, sent.length - MARKS_KEPT_PER_THREAD)))
    delete marks[key];
}

const stopped = (current: MarksState): MarksStep => ({
  state: { name: "stopped", next: current.next, marks: {}, flights: {}, recount: false },
  effects: [{ type: "cancel" }],
});

export const marksMachine = defineMachine({
  ...marksSpec,
  initial: MARKS_INITIAL,
  transition,
});
