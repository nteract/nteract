/**
 * One host-written document a Page holds, on a replica, as a state machine:
 * the Page's sources document (model/sources-doc.ts) and each view document
 * (`pages.view`). Both are read-only here: this replica syncs them and never
 * changes them.
 *
 * A document is found one of two ways. The host's discovery (/api/connect)
 * names the sources document in `documents.sources` once it exists. Either
 * document's id is also derived from the Page id (and the view id), so the
 * replica can look one up by that id on the live connection when something
 * on the Page asks for it: a view embed names its view, and a table or a
 * chart asks for a source.
 *
 * One lookup per connection is enough. A host that holds no such document
 * says so and remembers the question (sync/host.ts `awaited`), and the same
 * lookup finds the document when the host creates it. So `absent` with an
 * `attempt` is an answer and a wait: the reader is told the document isn't
 * there, and nothing asks again.
 *
 * Before any connection is admitted, an ask reads the document from this
 * tab's replica database, when the Page itself is open from there. That
 * `stored` lookup is answered from this tab's bytes alone. A hit opens the
 * document from its last-known-good copy, and sync resumes on it when a
 * connection is admitted, as it does for any open document across a
 * reconnect. A miss is not a verdict: only the host can say a document is
 * missing. The replica returns to `closed`, marked `checked`, retries
 * nothing, and waits for the next connection.
 *
 * States:
 * - closed: no replica, or no connection admitted since it opened. One
 *   whose stored lookup found nothing is `checked`: this tab's copy was
 *   read once, and only a connection looks again.
 * - absent: there is no such document. With `id` and `attempt`, the host
 *   answered that lookup and it still waits for the document. Without them,
 *   discovery named none and nothing has asked, or the wait ended.
 * - unserved: the host's discovery has no document map: an older host that
 *   doesn't know the type.
 * - unreadable: discovery names the document at a format this build doesn't
 *   read. Nothing is looked up.
 * - opening: lookup `attempt` for document `id` is running; `stored` when it
 *   reads this tab's bytes.
 * - retrying: lookup `attempt` failed; the next one waits on a timer. A
 *   stored lookup never retries.
 * - failed: lookups kept failing. The next admitted connection starts over.
 * - ready: the document is open, as `id`.
 * - retired: the replica was retired (access revoked, Page deleted). Nothing
 *   opens again in this session; a reopened Page is a new session.
 *
 * Events:
 * - discovered: a connection was admitted, and what is known of the
 *   document: `named` with `id` (discovery names it, or it is found by its
 *   derived id, as a view is), `none`, `unaware` (no document map) or
 *   `unreadable` (a format this build doesn't read). A reconnect is a new
 *   discovery: anything not open starts over, a running or waiting lookup
 *   included.
 * - wanted: something on the Page asks for the document, whose derived id is
 *   `id`. Only an absent document nothing waits for is looked up.
 * - stored: something on the Page asks for the document, whose derived id is
 *   `id`, while no connection is admitted and the Page is open from this
 *   tab's stored copy. Only a fresh `closed` replica looks it up, in this
 *   tab's stored bytes.
 * - missing: the host answered lookup `attempt` that it holds no such
 *   document. The lookup goes on waiting for it.
 * - opened / lookupFailed: lookup `attempt` found the document, or failed.
 *   An attempt that isn't the current one was cancelled, so its result is
 *   ignored. A stored lookup that fails closes the replica as `checked`.
 * - timer: the retry timer for `attempt` fired.
 * - retire: the replica is being retired with the Page's other documents.
 *   It drops the document from memory; its synced bytes stay in the tab's
 *   replica database, the same as the Page's and comments' synced bytes.
 * - close: the replica closed or was replaced; everything stops. A `checked`
 *   replica closes to a fresh `closed`: a replaced backend holds other bytes.
 * - halt: the connection closed and no other follows. Whatever the state,
 *   afterwards no lookup is in flight and no timer is armed, so a late
 *   `timer`, `missing`, `opened` or `lookupFailed` is rejected: a lookup or
 *   a retry closes, as for `close`, and an absent replica stops waiting.
 *   Every other state holds no lookup or timer and stays as it is; what the
 *   replica holds or was answered stands. No state remembers the halt: a
 *   later `discovered`, `wanted` or `stored` looks up as from any state, so
 *   the caller sends none, as its unread stored copy and lack of a next
 *   connection ensure.
 *
 * Effects:
 * - lookup: find document `id` as `attempt`, with a timeout until the host
 *   first answers.
 * - cancel: abort lookup `attempt` (its late result is ignored anyway).
 * - schedule: arm the retry timer for `attempt` after `delay` ms.
 * - clearTimer: disarm the retry timer.
 * - install: adopt the handle lookup `attempt` found.
 * - uninstall: drop the installed handle; readers see no document.
 *
 * No effect writes the document. It has no local change to queue, retry or
 * resend.
 */
import { defineMachine, reject } from "../shared/machine.ts";
import { OPEN_ATTEMPTS, retryDelay } from "./comments-open-machine.ts";

export { OPEN_ATTEMPTS, retryDelay };

export type HostDocOpenState =
  | { name: "closed"; checked?: true }
  | { name: "absent"; id?: string; attempt?: number }
  | { name: "unserved" }
  | { name: "unreadable" }
  | { name: "opening"; attempt: number; id: string; stored?: true }
  | { name: "retrying"; attempt: number; id: string }
  | { name: "failed"; attempt: number; id: string }
  | { name: "ready"; id: string }
  | { name: "retired" };
export type DiscoveredEvent =
  | { type: "discovered"; answer: "named"; id: string }
  | { type: "discovered"; answer: "none" | "unaware" | "unreadable" };
export type HostDocOpenEvent =
  | DiscoveredEvent
  | { type: "wanted"; id: string }
  | { type: "stored"; id: string }
  | { type: "missing"; attempt: number }
  | { type: "opened"; attempt: number }
  | { type: "lookupFailed"; attempt: number }
  | { type: "timer"; attempt: number }
  | { type: "retire" }
  | { type: "close" }
  | { type: "halt" };
export type HostDocOpenEffect =
  | { type: "lookup"; attempt: number; id: string }
  | { type: "cancel"; attempt: number }
  | { type: "schedule"; attempt: number; delay: number }
  | { type: "clearTimer" }
  | { type: "install"; attempt: number }
  | { type: "uninstall" };
type Step = import("../shared/machine.ts").TransitionResult<HostDocOpenState, HostDocOpenEffect>;

const ANSWERS = ["named", "none", "unaware", "unreadable"];

const check = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message);
};

const only = (value: Record<string, unknown>, keys: readonly string[]) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};

const attempt = (value: Record<string, unknown>) =>
  check(
    typeof value.attempt === "number" && Number.isSafeInteger(value.attempt) && value.attempt > 0,
    "attempt must be a positive integer",
  );

const id = (value: Record<string, unknown>) =>
  check(typeof value.id === "string" && value.id !== "", "id is required");

const flag = (key: string) => (value: Record<string, unknown>) =>
  check(value[key] === undefined || value[key] === true, `${key} is true or absent`);

const delay = (value: Record<string, unknown>) =>
  check(
    typeof value.delay === "number" && Number.isSafeInteger(value.delay) && value.delay > 0,
    "delay must be positive",
  );

const answer = (value: Record<string, unknown>) => {
  check(
    typeof value.answer === "string" && ANSWERS.includes(value.answer),
    `answer is one of ${ANSWERS.join(", ")}`,
  );
  if (value.answer === "named") id(value);
  else check(value.id === undefined, "only a named answer has an id");
};

const waiting = (value: Record<string, unknown>) => {
  if (value.id === undefined && value.attempt === undefined) return;
  id(value);
  attempt(value);
};

const shape =
  (
    head: string,
    keys: readonly string[],
    ...checks: ((value: Record<string, unknown>) => void)[]
  ) =>
  (value: Record<string, unknown>) => {
    only(value, [head, ...keys]);
    for (const fn of checks) fn(value);
  };
const bare = shape("name", []);
const lookup = shape("name", ["attempt", "id"], attempt, id);
const settled = shape("type", ["attempt"], attempt);

export const STATES = Object.freeze([
  "closed",
  "absent",
  "unserved",
  "unreadable",
  "opening",
  "retrying",
  "failed",
  "ready",
  "retired",
]);

const QUIET = ["none", "unaware", "unreadable"];

export const hostDocOpenSpec = Object.freeze({
  name: "host-doc-open",
  states: STATES,
  events: [
    "discovered",
    "wanted",
    "stored",
    "missing",
    "opened",
    "lookupFailed",
    "timer",
    "retire",
    "close",
    "halt",
  ],
  cases: {
    ...Object.fromEntries(
      ["closed", "unserved", "unreadable", "retrying", "failed"].map((name) => [
        `${name}/discovered`,
        ["named", ...QUIET],
      ]),
    ),
    "absent/discovered": ["named", ...QUIET, "waiting"],
    "opening/discovered": ["named", "stored", ...QUIET],
    "ready/discovered": ["same", "other", ...QUIET],
    "absent/wanted": ["look", "waiting"],
    "closed/stored": ["look", "checked"],
    "opening/missing": ["current", "stored", "stale"],
    "opening/opened": ["current", "stale"],
    "absent/opened": ["current", "stale"],
    "opening/lookupFailed": ["retry", "exhausted", "stored", "stale"],
    "absent/lookupFailed": ["current", "stale"],
    "retrying/timer": ["current", "stale"],
    "closed/close": ["closed", "checked"],
    "absent/close": ["waiting", "resting"],
    "absent/retire": ["waiting", "resting"],
    "absent/halt": ["waiting", "resting"],
  },
  validate: {
    states: {
      closed: shape("name", ["checked"], flag("checked")),
      absent: shape("name", ["id", "attempt"], waiting),
      unserved: bare,
      unreadable: bare,
      opening: shape("name", ["attempt", "id", "stored"], attempt, id, flag("stored")),
      retrying: lookup,
      failed: lookup,
      ready: shape("name", ["id"], id),
      retired: bare,
    },
    events: {
      discovered: shape("type", ["answer", "id"], answer),
      wanted: shape("type", ["id"], id),
      stored: shape("type", ["id"], id),
      missing: settled,
      opened: settled,
      lookupFailed: settled,
      timer: settled,
      retire: shape("type", []),
      close: shape("type", []),
      halt: shape("type", []),
    },
    effects: {
      lookup: shape("type", ["attempt", "id"], attempt, id),
      cancel: shape("type", ["attempt"], attempt),
      schedule: shape("type", ["attempt", "delay"], attempt, delay),
      clearTimer: shape("type", []),
      install: shape("type", ["attempt"], attempt),
      uninstall: shape("type", []),
    },
  },
});

export const REJECT = Object.freeze({
  stale: "That lookup was cancelled",
  ready: "Already open",
  same: "Already in that state",
  retired: "The replica was retired",
  closed: "Nothing is open",
  looking: "Already looking",
  waiting: "Already waiting for the host to create it",
  answered: "The host's answer stands until the next connection",
  checked: "This tab's copy was read; only a connection looks again",
  idle: "Nothing is looking the document up or waiting to",
});

const ok = (state: HostDocOpenState, effects: HostDocOpenEffect[] = []): Step => ({
  state,
  effects,
});

/**
 * What leaving `state` needs: stop its lookup, its timer, or its handle.
 */
function leave(state: HostDocOpenState): HostDocOpenEffect[] {
  if (state.name === "opening") return [{ type: "cancel", attempt: state.attempt }];
  if (state.name === "absent" && state.attempt !== undefined)
    return [{ type: "cancel", attempt: state.attempt }];
  if (state.name === "retrying") return [{ type: "clearTimer" }];
  if (state.name === "ready") return [{ type: "uninstall" }];
  return [];
}

const start = (from: HostDocOpenState, documentId: string, stored = false) =>
  ok({ name: "opening", attempt: 1, id: documentId, ...(stored && { stored }) }, [
    ...leave(from),
    { type: "lookup", attempt: 1, id: documentId },
  ]);

/**
 * The state a discovery that names no readable document moves to.
 */
const quietState = (event: { answer: "none" | "unaware" | "unreadable" }): HostDocOpenState =>
  event.answer === "none"
    ? { name: "absent" }
    : event.answer === "unaware"
      ? { name: "unserved" }
      : { name: "unreadable" };

function discovered(state: HostDocOpenState, event: DiscoveredEvent): Step {
  if (state.name === "retired") return reject(state, REJECT.retired);
  if (event.answer === "named") {
    // An open document stays open on a new connection: sync resumes on it.
    if (state.name === "ready" && state.id === event.id) return reject(state, REJECT.ready);
    // Anything else starts over, a running lookup included: it ran on a
    // connection that is gone, or on none.
    return start(state, event.id);
  }
  const next = quietState(event);
  const stop = leave(state);
  if (state.name === next.name && !stop.length) return reject(state, REJECT.same);
  return ok(next, stop);
}

/**
 * Something asks for the document while no connection is admitted: a
 * fresh closed replica reads this tab's stored bytes, once.
 */
function stored(state: HostDocOpenState, event: { type: "stored"; id: string }): Step {
  switch (state.name) {
    case "retired":
      return reject(state, REJECT.retired);
    case "ready":
      return reject(state, REJECT.ready);
    case "opening":
    case "retrying":
      return reject(state, REJECT.looking);
    case "closed":
      if (state.checked) return reject(state, REJECT.checked);
      return start(state, event.id, true);
  }
  // absent, unserved, unreadable, failed: the host answered.
  return reject(state, REJECT.answered);
}

function wanted(state: HostDocOpenState, event: { type: "wanted"; id: string }): Step {
  switch (state.name) {
    case "retired":
      return reject(state, REJECT.retired);
    case "closed":
      return reject(state, REJECT.closed);
    case "ready":
      return reject(state, REJECT.ready);
    case "opening":
    case "retrying":
      return reject(state, REJECT.looking);
    case "absent":
      if (state.attempt !== undefined) return reject(state, REJECT.waiting);
      return start(state, event.id);
  }
  // unserved, unreadable, failed: the host answered on this connection.
  return reject(state, REJECT.answered);
}

/** This tab's copy was read, and the next connection decides. */
const CHECKED: HostDocOpenState = Object.freeze({ name: "closed", checked: true });

/**
 * Whether lookup `attempt` is the one `state` holds: running, or waiting for
 * a document the host doesn't have yet.
 */
const current = (
  state: HostDocOpenState,
  attempt: number,
): state is Extract<HostDocOpenState, { name: "opening" | "absent" }> & {
  id: string;
  attempt: number;
} => (state.name === "opening" || state.name === "absent") && state.attempt === attempt;

function transition(state: HostDocOpenState, event: HostDocOpenEvent): Step {
  switch (event.type) {
    case "discovered":
      return discovered(state, event);
    case "wanted":
      return wanted(state, event);
    case "stored":
      return stored(state, event);
    case "missing":
      if (state.name !== "opening" || state.attempt !== event.attempt)
        return reject(state, REJECT.stale);
      // A stored lookup asks nobody, so it waits for nobody.
      if (state.stored) return ok(CHECKED, leave(state));
      return ok({ name: "absent", id: state.id, attempt: state.attempt });
    case "opened":
      if (!current(state, event.attempt)) return reject(state, REJECT.stale);
      return ok({ name: "ready", id: state.id }, [{ type: "install", attempt: event.attempt }]);
    case "lookupFailed":
      if (!current(state, event.attempt)) return reject(state, REJECT.stale);
      // The host's answer stands; only the wait is over.
      if (state.name === "absent") return ok({ name: "absent" });
      if (state.stored) return ok(CHECKED);
      if (state.attempt >= OPEN_ATTEMPTS)
        return ok({ name: "failed", attempt: state.attempt, id: state.id });
      return ok({ name: "retrying", attempt: state.attempt, id: state.id }, [
        { type: "schedule", attempt: state.attempt, delay: retryDelay(state.attempt) },
      ]);
    case "timer":
      if (state.name !== "retrying" || state.attempt !== event.attempt)
        return reject(state, REJECT.stale);
      return ok({ name: "opening", attempt: state.attempt + 1, id: state.id }, [
        { type: "lookup", attempt: state.attempt + 1, id: state.id },
      ]);
    case "retire":
      if (state.name === "retired") return reject(state, REJECT.retired);
      return ok({ name: "retired" }, leave(state));
    case "close":
      if (state.name === "retired") return reject(state, REJECT.retired);
      // A replaced backend holds other bytes: its copy is read afresh.
      if (state.name === "closed" && !state.checked) return reject(state, REJECT.closed);
      return ok({ name: "closed" }, leave(state));
    case "halt":
      if (state.name === "opening" || state.name === "retrying")
        return ok({ name: "closed" }, leave(state));
      if (state.name === "absent" && state.attempt !== undefined)
        return ok({ name: "absent" }, leave(state));
      return reject(state, REJECT.idle);
  }
  throw new Error(`unknown event ${(event as { type?: unknown }).type}`);
}

export const hostDocOpenMachine = defineMachine({
  ...hostDocOpenSpec,
  initial: { name: "closed" } as HostDocOpenState,
  transition,
});

/**
 * The `discovered` event for a discovery answer (/api/connect): what it says
 * about the sources document. `parse` reads a descriptor at a registered
 * format (model/document-types.ts parseDocumentDescriptor).
 */
export function discoveryEvent(
  connection: { documents?: Record<string, unknown> | undefined } | null | undefined,
  parse: (raw: unknown) => { type: string; id: string } | null | undefined,
  key = "sources",
  expectedType = "pages.sources",
): DiscoveredEvent {
  const documents = connection?.documents;
  if (!documents || typeof documents !== "object" || Array.isArray(documents))
    return { type: "discovered", answer: "unaware" };
  if (!Object.hasOwn(documents, key)) return { type: "discovered", answer: "none" };
  const descriptor = parse(documents[key]);
  if (!descriptor || descriptor.type !== expectedType)
    return { type: "discovered", answer: "unreadable" };
  return { type: "discovered", answer: "named", id: descriptor.id };
}
