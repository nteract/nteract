/**
 * Catalog operation intents as a state machine.
 *
 * The owner's Catalog journals each delete_page (Trash), restore_page and
 * purge_page confirmation under `host/operation/<key>` before it forwards the
 * request to the Page, the authority for the Page's lifecycle. While the
 * intent is pending, a Trash or restore request also holds a hidden
 * destination slot (`trash/<id>` or `page/<id>` with `reservation`) that counts
 * toward capacity. One machine covers both: the intent's state is the state
 * name, and its slot is the `slot` field.
 *
 * Intent states:
 * - absent: no journal row for this key.
 * - reserved: the row (and slot, when there was room) is written; the Page has
 *   not seen the request.
 * - forwarded: the row is marked forwarded before the Page sees the request,
 *   so it may have applied and its slot no longer expires.
 * - completed / superseded: the row holds a receipt. A superseded receipt
 *   reports the Page's state instead of applying a stale request.
 * - released: the row was deleted after the Page refused the request before
 *   changing anything. The next request with this key reads absent.
 *
 * Slot values: `none` (purge holds no slot), `live` (this intent's
 * reservation is stored), `lapsed` (this intent holds no reservation),
 * `entry` (the destination holds the Page's real entry, which needs no slot)
 * and `reconciling` (a reservation is being checked against the Page; `check`
 * says whether capacity counting or a placement check asked).
 *
 * Fences: every forward carries `expectedRevision`, the lifecycle revision the
 * request was reserved against, so the Page never applies it after a newer
 * transition. A projection never replaces an entry observed at a newer
 * lifecycle revision (`known`). Projections keep the entry's location, which
 * only the Catalog records; a restore whose parent is unavailable is
 * projected at the top level.
 *
 * A forwarded intent's `retarget`, `replayOnly` and `target` live in memory
 * for one Catalog request. `retarget` says the Page had never seen this key
 * when it was forwarded, so a superseded first answer may be retried once at
 * the Page's current revision. Every reserved intent qualifies, including one
 * a restarted Catalog resumes: the forwarded mark is durable before the Page
 * sees the request. A forwarded intent never retargets after a restart, since
 * the Page may have applied it and evicted the receipt. `replayOnly` says a
 * resumed request lost its slot with no room to take another, so the Page may
 * only replay what it already did.
 *
 * A Trash retarget moves the Page at a revision no leaf guard has seen: the
 * Page may have been trashed and restored, and gained a child, since the
 * request was reserved. So a Trash never retargets straight from the Page's
 * answer. It holds the Page's revision as `target` and runs the leaf guard,
 * whatever the revision; only a clear guard retargets. A refused or
 * unsettled guard releases the request, which the Page never recorded.
 *
 * Effects, which the Catalog runs in order: `persist` writes the intent row,
 * together with a new slot when `slot` is true, in one put; `reserve_slot`
 * writes the slot alone; `release_slot` removes this intent's slot;
 * `delete_intent` removes the row; `sync` is the durability barrier before a
 * reply; `forward` sends the request to the Page, whose answer is the next
 * `page_reply`; `read_lifecycle` asks the Page for its lifecycle state, the
 * next `lifecycle`; `check_leaf` runs the Catalog's leaf guard, settling
 * children's unsettled reservations first, and its answer is the next `leaf`;
 * `project` copies a Page state into the Catalog's entries; `forget_trash` and
 * `notify_tombstone` clean up after a permanent deletion recorded by an
 * earlier build.
 *
 * Events carry what the Catalog read: `request` holds the facts gathered
 * before the step (capacity counts run this machine for every slot they
 * visit), `known` is the newest lifecycle revision among this Page's entries.
 */
import { defineAlphabet, defineMachine, reject } from "../shared/machine.ts";

export type LifecycleOperation = "delete_page" | "restore_page" | "purge_page";
export type IntentSlot = "none" | "live" | "lapsed" | "entry" | "reconciling";
export type IntentDestination = "room" | "entry" | "taken" | "full" | "none";
export type IntentRefusal = { status: number; body: Record<string, unknown> };
export type PageLifecycleSnapshot = { state: string; revision?: number; [key: string]: unknown };
export type OperationReceipt = { superseded?: boolean; deleted?: boolean; [key: string]: unknown };
export type AbsentIntentState = { name: "absent" };
export type ReservedIntentState = {
  name: "reserved";
  operation: LifecycleOperation;
  pageId: string;
  expectedRevision?: number;
  slot: IntentSlot;
  check?: "settle";
};
export type ForwardedIntentState = {
  name: "forwarded";
  operation: LifecycleOperation;
  pageId: string;
  expectedRevision?: number;
  slot: IntentSlot;
  check?: "count" | "settle";
  retarget: boolean;
  replayOnly: boolean;
  target?: number;
};
export type TerminalIntentState = {
  name: "completed" | "superseded";
  operation: LifecycleOperation;
  receipt: OperationReceipt;
};
export type ReleasedIntentState = { name: "released"; operation: LifecycleOperation };
export type OperationIntentState =
  | AbsentIntentState
  | ReservedIntentState
  | ForwardedIntentState
  | TerminalIntentState
  | ReleasedIntentState;
export type PendingIntentState = ReservedIntentState | ForwardedIntentState;
export type NewRequestEvent = {
  type: "request";
  operation: LifecycleOperation;
  pageId: string;
  destination: IntentDestination;
  revision: number;
};
export type ResumeRequestEvent = {
  type: "request";
  expired?: boolean;
  capacity?: boolean;
  leaf?: "ok" | "refused";
  refusal?: IntentRefusal;
};
export type TombstoneEvent = { type: "tombstone" };
export type PageReplyEvent =
  | { type: "page_reply"; unavailable: true }
  | {
      type: "page_reply";
      unavailable?: undefined;
      status: number;
      receipt?: OperationReceipt;
      current?: PageLifecycleSnapshot;
      known?: number;
      rejected?: "before-change";
    };
export type CountEvent = { type: "count"; expired: boolean };
export type SettleEvent = { type: "settle" };
export type LifecycleEvent =
  | { type: "lifecycle"; unavailable: true }
  | { type: "lifecycle"; unavailable?: undefined; current: PageLifecycleSnapshot; known?: number };
export type LeafEvent = { type: "leaf"; refusal?: IntentRefusal; unavailable?: true };
export type OperationIntentEvent =
  | NewRequestEvent
  | ResumeRequestEvent
  | TombstoneEvent
  | PageReplyEvent
  | CountEvent
  | SettleEvent
  | LifecycleEvent
  | LeafEvent;
export type OperationIntentEffect =
  | {
      type: "persist";
      state: "reserved" | "forwarded" | "completed" | "superseded";
      expectedRevision?: number;
      slot?: true;
      receipt?: OperationReceipt;
    }
  | { type: "reserve_slot" }
  | { type: "release_slot" }
  | { type: "delete_intent" }
  | { type: "sync" }
  | { type: "forward"; expectedRevision?: number; replayOnly?: true }
  | { type: "project"; current: PageLifecycleSnapshot }
  | { type: "forget_trash" }
  | { type: "notify_tombstone" }
  | { type: "read_lifecycle" }
  | { type: "check_leaf" };
export type OperationIntentResponse =
  | IntentRefusal
  | { source: "page"; status: number }
  | { counted: boolean };

export const OPERATIONS: readonly LifecycleOperation[] = Object.freeze([
  "delete_page",
  "restore_page",
  "purge_page",
]);
const SLOTS = new Set(["none", "live", "lapsed", "entry", "reconciling"]);
const DESTINATIONS = new Set(["room", "entry", "taken", "full", "none"]);

const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

const only = (value: Record<string, unknown>, keys: readonly string[]) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const optionalRevision = (value: unknown, field: string) =>
  check(value === undefined || isRevision(value), `${field} must be a lifecycle revision`);

function pending(state: Record<string, unknown>, extra: readonly string[]) {
  only(state, ["name", "operation", "pageId", "expectedRevision", "slot", "check", ...extra]);
  check(
    typeof state.operation === "string" &&
      OPERATIONS.includes(state.operation as LifecycleOperation),
    "operation must be a lifecycle operation",
  );
  check(typeof state.pageId === "string" && state.pageId !== "", "pageId is required");
  optionalRevision(state.expectedRevision, "expectedRevision");
  check(
    typeof state.slot === "string" && SLOTS.has(state.slot),
    "slot must be none, live, lapsed, entry or reconciling",
  );
  check(
    (state.slot === "none") === (state.operation === "purge_page"),
    "only purge_page holds no slot",
  );
  check(
    (state.slot === "reconciling") === (state.check !== undefined),
    "check names why a reconciling slot is read, and only then",
  );
}

function terminal(state: Record<string, unknown>) {
  only(state, ["name", "operation", "receipt"]);
  check(
    typeof state.operation === "string" &&
      OPERATIONS.includes(state.operation as LifecycleOperation),
    "operation must be a lifecycle operation",
  );
  check(isObject(state.receipt), "receipt is required");
  const receipt = state.receipt as Record<string, unknown>;
  check(
    (receipt.superseded === true) === (state.name === "superseded"),
    "only a superseded intent holds a superseded receipt",
  );
}

const noFields = (value: Record<string, unknown>) => only(value, ["type"]);

export const operationIntentSpec = Object.freeze({
  name: "operation-intent",
  states: ["absent", "reserved", "forwarded", "completed", "superseded", "released"],
  events: ["request", "tombstone", "page_reply", "count", "settle", "lifecycle", "leaf"],
  unreachable: [
    ["absent", "page_reply", "nothing is forwarded before the intent is reserved"],
    ["absent", "lifecycle", "only a pending intent's reservation is read against its Page"],
    ["absent", "leaf", "only a superseded Trash waiting to retarget runs the leaf guard"],
    ["reserved", "page_reply", "an intent is marked forwarded before the Page sees it"],
    ["reserved", "leaf", "only a superseded Trash waiting to retarget runs the leaf guard"],
    ["completed", "tombstone", "a completed intent replays its receipt before any other check"],
    ["completed", "page_reply", "a completed intent forwards nothing"],
    ["completed", "lifecycle", "a completed intent's stale slot is removed without a read"],
    ["completed", "leaf", "only a superseded Trash waiting to retarget runs the leaf guard"],
    ["superseded", "tombstone", "a superseded intent replays its receipt before any other check"],
    ["superseded", "page_reply", "a superseded intent forwards nothing"],
    ["superseded", "lifecycle", "a superseded intent's stale slot is removed without a read"],
    ["superseded", "leaf", "only a superseded Trash waiting to retarget runs the leaf guard"],
    ["released", "request", "release deletes the row; the next request reads absent"],
    ["released", "tombstone", "release deletes the row; the next request reads absent"],
    ["released", "page_reply", "the release answered the Page's reply"],
    ["released", "count", "release removes the slot before the row"],
    ["released", "settle", "release removes the slot before the row"],
    ["released", "lifecycle", "release removes the slot before the row"],
    ["released", "leaf", "the release answered the leaf guard"],
  ],
  cases: {
    "absent/request": ["room", "entry", "taken", "full", "unslotted"],
    "reserved/request": ["held", "lost-room", "lost-full", "leaf-refused"],
    "reserved/count": ["unexpired", "expired"],
    "reserved/lifecycle": ["missing", "moved-here", "moved-away", "unchanged", "unavailable"],
    "forwarded/request": ["held", "lost-room", "lost-full", "leaf-refused"],
    "forwarded/page_reply": [
      "applied",
      "retarget",
      "leaf-guard",
      "superseded",
      "rejected",
      "missing",
      "failed",
      "unavailable",
    ],
    "forwarded/leaf": ["retarget", "retarget-with-children", "retarget-unsettled"],
    "forwarded/count": ["unexpired", "expired"],
    "forwarded/lifecycle": [
      "count-missing",
      "count-moved-here",
      "count-moved-away",
      "count-fenced",
      "count-unchanged",
      "count-unavailable",
      "settle-missing",
      "settle-moved-here",
      "settle-moved-away",
      "settle-unchanged",
      "settle-unavailable",
    ],
    "completed/request": ["receipt", "deleted"],
  },
  validate: {
    states: {
      absent: (state: Record<string, unknown>) => only(state, ["name"]),

      reserved(state: Record<string, unknown>) {
        pending(state, []);
        check(state.check !== "count", "capacity counting never reads a reserved slot");
        check(state.check === undefined || state.check === "settle", "check must be settle");
      },

      forwarded(state: Record<string, unknown>) {
        pending(state, ["retarget", "replayOnly", "target"]);
        check(typeof state.retarget === "boolean", "retarget must be a boolean");
        check(typeof state.replayOnly === "boolean", "replayOnly must be a boolean");
        check(
          state.check === undefined ||
            (typeof state.check === "string" && ["count", "settle"].includes(state.check)),
          "check must be count or settle",
        );
        if (state.target === undefined) {
          check(
            !(state.retarget && !state.replayOnly && state.slot === "lapsed"),
            "a request that may retarget holds its slot",
          );
          return;
        }
        check(isRevision(state.target), "target must be a lifecycle revision");
        check(
          state.operation === "delete_page" && state.retarget && !state.replayOnly,
          "only a Trash that may retarget waits on the leaf guard",
        );
        check(state.slot !== "reconciling", "a Trash waiting on the leaf guard reads no slot");
      },
      completed: terminal,
      superseded: terminal,

      released(state: Record<string, unknown>) {
        only(state, ["name", "operation"]);
        check(
          typeof state.operation === "string" &&
            OPERATIONS.includes(state.operation as LifecycleOperation),
          "operation must be a lifecycle operation",
        );
      },
    },
    events: {
      request(event: Record<string, unknown>) {
        if ("operation" in event) {
          // A new request: what the Catalog found before reserving it.
          only(event, ["type", "operation", "pageId", "destination", "revision"]);
          check(
            typeof event.operation === "string" &&
              OPERATIONS.includes(event.operation as LifecycleOperation),
            "operation must be a lifecycle operation",
          );
          check(typeof event.pageId === "string" && event.pageId !== "", "pageId is required");
          check(
            typeof event.destination === "string" && DESTINATIONS.has(event.destination),
            "destination is room, entry, taken, full or none",
          );
          check(
            (event.destination === "none") === (event.operation === "purge_page"),
            "only purge_page has no destination",
          );
          check(isRevision(event.revision), "revision must be a lifecycle revision");
          return;
        }
        // A pending intent continuing: its slot's expiry, then capacity and
        // the leaf guard, gathered only when the slot is not held. A
        // completed intent replays with no facts.
        only(event, ["type", "expired", "capacity", "leaf", "refusal"]);
        check(event.expired === undefined || typeof event.expired === "boolean", "expired");
        check(event.capacity === undefined || typeof event.capacity === "boolean", "capacity");
        check(
          event.leaf === undefined ||
            (typeof event.leaf === "string" && ["ok", "refused"].includes(event.leaf)),
          "leaf",
        );
        check((event.leaf === "refused") === (event.refusal !== undefined), "refusal");
        if (event.refusal) {
          check(isObject(event.refusal), "refusal");
          const ref = event.refusal as Record<string, unknown>;
          only(ref, ["status", "body"]);
          check(Number.isSafeInteger(ref.status), "refusal.status");
          check(isObject(ref.body), "refusal.body");
        }
      },
      tombstone: noFields,

      page_reply(event: Record<string, unknown>) {
        if (event.unavailable !== undefined) {
          only(event, ["type", "unavailable"]);
          check(event.unavailable === true, "unavailable must be true");
          return;
        }
        only(event, ["type", "status", "receipt", "current", "known", "rejected"]);
        check(
          typeof event.status === "number" && Number.isSafeInteger(event.status),
          "status must be an HTTP status",
        );
        const status = event.status as number;
        const ok = status >= 200 && status < 300;
        check(ok === isObject(event.receipt) && ok === isObject(event.current), "receipt/current");
        optionalRevision(event.known, "known");
        check(
          event.rejected === undefined ||
            (event.rejected === "before-change" && status >= 400 && status < 500),
          "rejected marks a 4xx refused before change",
        );
      },

      count(event: Record<string, unknown>) {
        only(event, ["type", "expired"]);
        check(typeof event.expired === "boolean", "expired must be a boolean");
      },
      settle: noFields,

      lifecycle(event: Record<string, unknown>) {
        if (event.unavailable !== undefined) {
          only(event, ["type", "unavailable"]);
          check(event.unavailable === true, "unavailable must be true");
          return;
        }
        only(event, ["type", "current", "known"]);
        check(isObject(event.current) && typeof event.current.state === "string", "current");
        optionalRevision(event.known, "known");
      },

      leaf(event: Record<string, unknown>) {
        // A clear guard has no fields. A refusal is the reply the guard
        // gave; unavailable means a child's reservation could not settle.
        only(event, ["type", "refusal", "unavailable"]);
        check(event.unavailable === undefined || event.unavailable === true, "unavailable");
        check(!(event.unavailable && event.refusal), "a guard is refused or unavailable, not both");
        if (event.refusal) {
          check(isObject(event.refusal), "refusal");
          const ref = event.refusal as Record<string, unknown>;
          only(ref, ["status", "body"]);
          check(Number.isSafeInteger(ref.status), "refusal.status");
          check(isObject(ref.body), "refusal.body");
        }
      },
    },
    effects: {
      persist(effect: Record<string, unknown>) {
        only(effect, ["type", "state", "expectedRevision", "slot", "receipt"]);
        check(
          typeof effect.state === "string" &&
            ["reserved", "forwarded", "completed", "superseded"].includes(effect.state),
          "persist writes reserved, forwarded, completed or superseded",
        );
        optionalRevision(effect.expectedRevision, "expectedRevision");
        check(effect.slot === undefined || effect.slot === true, "slot is true when written");
        check(effect.slot === undefined || effect.state === "reserved", "only a reservation");
        check(
          (typeof effect.state === "string" &&
            ["completed", "superseded"].includes(effect.state)) === isObject(effect.receipt),
          "a receipt completes the intent",
        );
      },
      reserve_slot: noFields,
      release_slot: noFields,
      delete_intent: noFields,
      sync: noFields,

      forward(effect: Record<string, unknown>) {
        only(effect, ["type", "expectedRevision", "replayOnly"]);
        optionalRevision(effect.expectedRevision, "expectedRevision");
        check(effect.replayOnly === undefined || effect.replayOnly === true, "replayOnly");
      },

      project(effect: Record<string, unknown>) {
        only(effect, ["type", "current"]);
        check(isObject(effect.current) && typeof effect.current.state === "string", "current");
      },
      forget_trash: noFields,
      notify_tombstone: noFields,
      read_lifecycle: noFields,
      check_leaf: noFields,
    },
  },
});

export const operationIntentAlphabet = defineAlphabet(operationIntentSpec);

/** Replies the Catalog gives without asking the Page. A full destination's
 * reply carries its code only: the Catalog adds the message, limit and count
 * from its capacity check (page-quota.ts quotaRefusal). */
export const replies = Object.freeze({
  notFound: { status: 404, body: { error: "Page not found", code: "page_not_found" } },
  trashFull: { status: 409, body: { code: "trash_capacity" } },
  pageQuota: { status: 409, body: { code: "page_quota_exceeded" } },
  unsettled: {
    status: 409,
    body: {
      error: "A Page's Trash or restore is still settling. Retry shortly.",
      code: "lifecycle_unsettled",
    },
  },
  unreachable: { status: 500, body: { error: "Pages request failed" } },
});

const fullReply: Record<LifecycleOperation, IntentRefusal | undefined> = {
  delete_page: replies.trashFull,
  restore_page: replies.pageQuota,
  purge_page: undefined,
};
/**
 * The lifecycle state a request moves its Page to, which its slot stands for.
 */
const destinationState: Record<LifecycleOperation, string | undefined> = {
  delete_page: "trashed",
  restore_page: "active",
  purge_page: undefined,
};
const DELETED = Object.freeze({ state: "deleted" });

const effect = <
  T extends
    | "reserve_slot"
    | "release_slot"
    | "delete_intent"
    | "sync"
    | "forget_trash"
    | "notify_tombstone"
    | "read_lifecycle"
    | "check_leaf",
>(
  type: T,
): { type: T } => ({ type });

/**
 * Whether this intent holds capacity at its destination. A forwarded
 * reservation never expires on its own: its request may already have
 * applied, so only the Page's state settles it.
 */
export function holdsSlot(state: PendingIntentState, expired: boolean | undefined): boolean {
  if (state.slot === "none" || state.slot === "entry") return true;
  return state.slot === "live" && (state.name === "forwarded" || expired === false);
}

/**
 * Where projecting `current` leaves this intent's slot. A projection writes
 * the Page's entry under its state's prefix and removes the other, unless an
 * entry was already observed at a newer lifecycle revision.
 */
function projectedSlot(
  state: PendingIntentState,
  current: PageLifecycleSnapshot,
  known: number | undefined,
): IntentSlot {
  const stored = state.slot === "reconciling" ? "live" : state.slot;
  if (stored === "none") return "none";
  if (current.state === "deleted") return "lapsed";
  if (known !== undefined && known > (current.revision ?? 0)) return stored;
  return current.state === destinationState[state.operation] ? "entry" : "lapsed";
}

function forward(state: ForwardedIntentState): OperationIntentEffect {
  return {
    type: "forward",
    ...(state.expectedRevision !== undefined && { expectedRevision: state.expectedRevision }),
    ...(state.replayOnly && { replayOnly: true }),
  };
}

function pendingFields(state: PendingIntentState): {
  operation: LifecycleOperation;
  pageId: string;
  expectedRevision?: number;
} {
  return {
    operation: state.operation,
    pageId: state.pageId,
    ...(state.expectedRevision !== undefined && { expectedRevision: state.expectedRevision }),
  };
}

/**
 * A new request: refuse it when its destination is full, or reserve it.
 */
function reserve(
  state: AbsentIntentState,
  event: NewRequestEvent,
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  const { operation, pageId, destination, revision } = event;
  if (destination === "full")
    return reject(state, "full", {
      response: fullReply[operation] as IntentRefusal,
    });

  const slotMap: Record<"room" | "entry" | "taken" | "none", IntentSlot> = {
    room: "live",
    entry: "entry",
    taken: "lapsed",
    none: "none",
  };
  const slot = slotMap[destination];
  return {
    state: {
      name: "reserved",
      operation,
      pageId,
      expectedRevision: revision,
      slot,
    },
    effects: [
      {
        type: "persist",
        state: "reserved",
        expectedRevision: revision,
        ...(destination === "room" && { slot: true }),
      },
    ],
  };
}

/**
 * A pending request continues: hold a slot or replay only, mark it
 * forwarded, then forward it with its revision fence.
 */
function proceed(
  state: PendingIntentState,
  event: ResumeRequestEvent,
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  if (state.slot === "reconciling") return reject(state, "reconciling");

  const effects: OperationIntentEffect[] = [];
  let slot = state.slot;
  let replayOnly = false;
  if (!holdsSlot(state, event.expired)) {
    if (typeof event.capacity !== "boolean")
      throw new Error("a request without its slot needs the capacity fact");
    if (event.capacity && event.leaf === "refused")
      return {
        state: { name: "released", operation: state.operation },
        effects: [effect("delete_intent"), effect("sync")],
        response: event.refusal,
      };
    if (event.capacity) {
      effects.push(effect("reserve_slot"));
      slot = "live";
    } else replayOnly = true;
  }
  if (state.name === "reserved") effects.push({ type: "persist", state: "forwarded" });

  const next: ForwardedIntentState = {
    name: "forwarded",
    ...pendingFields(state),
    slot,
    // The forwarded mark lands before the Page sees the request, so a
    // reserved intent's key is new to the Page.
    retarget: state.name === "reserved" && !replayOnly,
    replayOnly,
  };
  effects.push(forward(next));
  return { state: next, effects };
}

/**
 * The Page answered a forwarded request.
 */
function answer(
  state: ForwardedIntentState,
  event: PageReplyEvent,
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  if (state.slot === "reconciling") return reject(state, "reconciling");
  if (event.unavailable) return { state, effects: [], response: replies.unreachable };

  const passthrough: OperationIntentResponse = { source: "page", status: event.status };
  // Every 4xx with this mark was raised before the Page changed anything.
  if (event.rejected === "before-change")
    return {
      state: { name: "released", operation: state.operation },
      effects: [
        ...(state.slot === "live" ? [effect("release_slot")] : []),
        effect("delete_intent"),
        effect("sync"),
      ],
      response: passthrough,
    };
  const ok = event.status >= 200 && event.status < 300;
  if (!ok && event.status !== 404) return { state, effects: [], response: passthrough };
  // A missing Page is already permanently absent: that is the outcome.

  const receipt: OperationReceipt = ok
    ? (event.receipt as OperationReceipt)
    : { page_id: state.pageId, deleted: true };

  const current: PageLifecycleSnapshot = ok ? (event.current as PageLifecycleSnapshot) : DELETED;

  const effects: OperationIntentEffect[] = [{ type: "project", current }];
  const slot = projectedSlot(state, current, event.known);
  if (receipt.superseded && state.retarget && !state.replayOnly) {
    // The Page has never seen this key, so it may retry once at the Page's
    // current revision. A Trash first runs the leaf guard at that revision.
    const target = current.revision ?? 0;
    if (state.operation !== "delete_page") return retarget({ ...state, slot }, target, effects);
    return { state: { ...state, slot, target }, effects: [...effects, effect("check_leaf")] };
  }

  const name: "superseded" | "completed" = receipt.superseded ? "superseded" : "completed";
  effects.push({ type: "persist", state: name, receipt }, effect("sync"));
  return {
    state: { name, operation: state.operation, receipt },
    effects,
    response: { status: 200, body: receipt },
  };
}

/**
 * Retry a superseded request once at the Page's revision `target`. A request
 * that may retarget holds its slot until the Page's answer is projected, so a
 * lapsed slot here is one that projection removed. The retry may apply, so it
 * takes the slot back. Nothing in between adds to the destination's count: a
 * leaf guard only settles children's own reservations, which already count.
 */
function retarget(
  state: ForwardedIntentState,
  target: number,
  effects: OperationIntentEffect[] = [],
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  const { target: _target, ...rest } = state;
  let slot = rest.slot;
  if (slot === "lapsed") {
    effects.push(effect("reserve_slot"));
    slot = "live";
  }

  const next: ForwardedIntentState = { ...rest, expectedRevision: target, slot, retarget: false };
  effects.push({ type: "persist", state: "forwarded", expectedRevision: target });
  effects.push(forward(next));
  return { state: next, effects };
}

/**
 * The leaf guard answered for a Trash waiting to retarget. A clear guard
 * retargets. Otherwise the request is released: the Page superseded this key
 * without recording it, so nothing applied, and a retry starts over as a new
 * request, which meets the guard before it reserves.
 */
function guarded(
  state: ForwardedIntentState,
  event: LeafEvent,
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  if (state.target === undefined) return reject(state, "no retarget waits on the leaf guard");
  if (!event.refusal && !event.unavailable) return retarget(state, state.target);
  return {
    state: { name: "released", operation: state.operation },
    effects: [
      ...(state.slot === "live" ? [effect("release_slot")] : []),
      effect("delete_intent"),
      effect("sync"),
    ],
    response: event.refusal ?? replies.unsettled,
  };
}

/**
 * Capacity counting visits this intent's slot.
 */
function count(
  state: PendingIntentState,
  event: CountEvent,
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  if (state.slot !== "live") return reject(state, "no reservation");
  if (!event.expired) return { state, effects: [], response: { counted: true } };
  if (state.name === "reserved")
    return {
      state: { ...state, slot: "lapsed" },
      effects: [effect("release_slot")],
      response: { counted: false },
    };
  return {
    state: { ...state, slot: "reconciling", check: "count" },
    effects: [effect("read_lifecycle")],
  };
}

/**
 * The Page's lifecycle state settles a reservation being read. Capacity
 * counting releases a slot the Page never moved past; a placement check keeps
 * it, since the request may still apply.
 */
function reconcile(
  state: PendingIntentState,
  event: LifecycleEvent,
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  if (state.slot !== "reconciling") return reject(state, "not reading");
  const { check: reader, ...rest } = state;
  const counting = reader === "count";
  const live = { ...rest, slot: "live" } as PendingIntentState;
  if (event.unavailable)
    return { state: live, effects: [], response: counting ? { counted: true } : replies.unsettled };
  const missing = event.current.state === "missing";
  if (!missing && (event.current.revision ?? 0) === state.expectedRevision)
    return counting
      ? {
          state: { ...rest, slot: "lapsed" } as PendingIntentState,
          effects: [effect("release_slot")],
          response: { counted: false },
        }
      : { state: live, effects: [] };
  const current = missing ? DELETED : event.current;
  const slot = projectedSlot(state, current, event.known);
  // The fence keeps a reservation when the answer is older than an entry
  // already observed: a late read, or a projection that failed partway. A
  // kept reservation still holds its place, so it keeps counting.
  return {
    state: { ...rest, slot } as PendingIntentState,
    effects: [{ type: "project", current }],
    ...(counting && { response: { counted: slot === "entry" || slot === "live" } }),
  };
}

function transition(
  state: OperationIntentState,
  event: OperationIntentEvent,
): import("../shared/machine.ts").TransitionResult<
  OperationIntentState,
  OperationIntentEffect,
  OperationIntentResponse
> {
  // A Trash waiting to retarget moves on only with its guard's answer.
  if (state.name === "forwarded" && state.target !== undefined && event.type !== "leaf")
    return reject(state, "the leaf guard runs before the retarget");
  const isTerminal = state.name === "completed" || state.name === "superseded";
  // A slot whose intent row is gone or finished is stale.
  if (
    (isTerminal || state.name === "absent") &&
    (event.type === "count" || event.type === "settle")
  )
    return {
      state,
      effects: [effect("release_slot")],
      ...(event.type === "count" && { response: { counted: false } }),
    };
  if (isTerminal)
    // Only terminal deletion is projected again: another outcome may have
    // been superseded since.
    return {
      state,
      effects: [
        ...(state.receipt.deleted
          ? [{ type: "project", current: DELETED } as OperationIntentEffect]
          : []),
        effect("sync"),
      ],
      response: { status: 200, body: state.receipt },
    };
  if (event.type === "tombstone") {
    // The Catalog drops the Page's Trash entry, which is where a Trash
    // request keeps its slot.
    const effects = [effect("forget_trash"), effect("notify_tombstone")];
    if (state.name === "absent") return { state, effects, response: replies.notFound };
    const pendingState = state as PendingIntentState;
    const loses =
      pendingState.operation === "delete_page" &&
      (pendingState.slot === "live" || pendingState.slot === "entry");
    return { state: loses ? { ...pendingState, slot: "lapsed" } : pendingState, effects };
  }
  if (state.name === "absent") return reserve(state, event as NewRequestEvent);
  const pendingState = state as PendingIntentState;
  switch (event.type) {
    case "request":
      return proceed(pendingState, event as ResumeRequestEvent);
    case "page_reply":
      return answer(pendingState as ForwardedIntentState, event);
    case "count":
      return count(pendingState, event);
    case "settle":
      return pendingState.slot === "live"
        ? {
            state: { ...pendingState, slot: "reconciling", check: "settle" },
            effects: [effect("read_lifecycle")],
          }
        : reject(pendingState, "no reservation");
    case "leaf":
      return guarded(pendingState as ForwardedIntentState, event);
    default:
      return reconcile(pendingState, event);
  }
}

export const operationIntent: import("../shared/machine.ts").Machine<
  OperationIntentState,
  OperationIntentEvent,
  OperationIntentEffect,
  OperationIntentResponse
> = defineMachine({ ...operationIntentSpec, transition });
