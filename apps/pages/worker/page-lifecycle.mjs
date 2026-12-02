// @ts-check
import { defineMachine, reject } from "../shared/machine.mjs";
import { pageState } from "./access.mjs";

/**
 * The Page host's lifecycle: creation, Trash, restore and permanent deletion.
 *
 * States describe the installed record and the memory-only commit phase:
 *
 * - missing: no record and no creation intent.
 * - creating: a creation intent (`host/creation`) and no installed record.
 * - active, trashed: a settled record at `revision` (`lifecycleRevision`).
 * - trashing, restoring, purging: a transition whose commit sequence started
 *   and has not finished. `revision` is the target record's. The phase lives
 *   only in memory (`pendingLifecycle`), so a restart forgets it and boots from
 *   whatever record is durable.
 * - deleting: a deleted record whose deletion barriers have not run in this
 *   process. A purge request runs them; a tombstone repeats its own write.
 * - deleted: the barriers finished in this process, or the record predates
 *   deletion receipts.
 *
 * `intent` marks a creation intent left beside an installed record. Page
 * records hold no location: the owner's Catalog records it and guards the
 * Project content document.
 *
 * Events are requests (trash, restore, purgePreview, purgeConfirm), the
 * owner Catalog's tombstone, and `boot` (a cold start over durable storage).
 * `commitOk` requests another settlement attempt; `commitFailed` reports its
 * failure. Request events carry what the host observed: who asked
 * (`actor`), whether the nonce has a receipt (`key`, with its
 * summary in `recorded`), how the base revision compares when a trash names one
 * (`heads`: match, mismatch, invalid, unknown, or absent when omitted), the Catalog's
 * `expected` revision and `replayOnly` flag, the preview token's check, and a
 * deleted record's `deletion` receipt. `children` is the owner Catalog's leaf check, which runs before it
 * forwards a trash.
 *
 * The transition decides; the Page host interprets. Each effect names one
 * step the host performs in order. A commit sequence starts with `begin` and
 * ends with `end`; if a step between them fails, the phase stays and the
 * host repeats the sequence (commitOk) before it handles anything else.
 */
/**
 * @typedef {"missing" | "creating" | "active" | "trashing" | "trashed" | "restoring" | "purging" | "deleting" | "deleted"} PageLifecycleStateName
 * @typedef {"trashing" | "restoring" | "purging"} PendingLifecyclePhase
 * @typedef {"active" | "trashed" | "deleted"} DurablePageState
 * @typedef {"active" | "trashed" | "trashing" | "restoring" | "purging" | "deleting" | "deleted"} RecordedLifecycleStateName
 * @typedef {"trash" | "restore" | "purgePreview" | "purgeConfirm" | "commitOk" | "commitFailed" | "tombstone" | "boot"} PageLifecycleEventType
 * @typedef {"owner" | "member" | "stranger"} LifecycleActor
 * @typedef {"fresh" | "recorded" | "conflict"} IdempotencyKeyState
 * @typedef {"match" | "mismatch" | "invalid" | "unknown" | "absent"} HeadsCheck
 * @typedef {"valid" | "changed" | "expired" | "invalid"} PreviewCheck
 * @typedef {"trash_page" | "restore_page" | "purge_page"} LifecycleOperation
 *
 * @typedef {{ name: "missing" | "creating" }} BareLifecycleState
 * @typedef {{ name: RecordedLifecycleStateName, revision: number, intent?: true }} RecordedLifecycleState
 * @typedef {{ name: PendingLifecyclePhase, revision: number, intent?: true }} PendingLifecycleState
 * @typedef {BareLifecycleState | RecordedLifecycleState} PageLifecycleState
 *
 * @typedef {{ state: DurablePageState, revision: number, deletion?: true }} RecordSummary
 * @typedef {{ state?: DurablePageState, restored?: boolean, deleted?: boolean, purged?: boolean, superseded?: boolean }} ReceiptSummary
 *
 * @typedef {{
 *   type: "trash",
 *   actor: LifecycleActor,
 *   key?: IdempotencyKeyState,
 *   recorded?: ReceiptSummary,
 *   heads?: HeadsCheck,
 *   expected?: number,
 *   replayOnly?: true,
 *   children?: true,
 * }} TrashEvent
 * @typedef {{
 *   type: "restore",
 *   actor: LifecycleActor,
 *   key?: IdempotencyKeyState,
 *   recorded?: ReceiptSummary,
 *   expected?: number,
 *   replayOnly?: true,
 * }} RestoreEvent
 * @typedef {{ type: "purgePreview", actor: LifecycleActor }} PurgePreviewEvent
 * @typedef {{
 *   type: "purgeConfirm",
 *   actor: LifecycleActor,
 *   key?: IdempotencyKeyState,
 *   recorded?: ReceiptSummary,
 *   expected?: number,
 *   replayOnly?: true,
 *   preview?: PreviewCheck,
 *   deletion?: ReceiptSummary,
 * }} PurgeConfirmEvent
 * @typedef {{ type: "boot", record: RecordSummary | null, creation: RecordSummary | null }} BootEvent
 * @typedef {{ type: "commitOk" }} CommitOkEvent
 * @typedef {{ type: "commitFailed" }} CommitFailedEvent
 * @typedef {{ type: "tombstone" }} TombstoneEvent
 * @typedef {TrashEvent | RestoreEvent | PurgePreviewEvent | PurgeConfirmEvent} LifecycleRequestEvent
 * @typedef {LifecycleRequestEvent | BootEvent | CommitOkEvent | CommitFailedEvent | TombstoneEvent} PageLifecycleEvent
 *
 * @typedef {{ type: "begin", phase: PendingLifecyclePhase, revision: number }
 *   | { type: "withdrawAccess", record: "trashed" | "deleted" }
 *   | { type: "putRecord", receipt: boolean, record: boolean }
 *   | { type: "restrictIndex" | "sync" | "install" | "refreshAccess" | "projectTitle" | "retireIndex" | "closePolicy" | "deleteDocument" | "flush" | "finishDeletion" | "dropDocument" | "loadDocument" | "importDocument" | "deleteCreation" | "end" }} LifecycleEffect
 *
 * @typedef {{ state: DurablePageState, revision: number }} CurrentLifecycle
 * @typedef {{ status: number, error: string, code?: string, beforeChange?: true }} ErrorLifecycleResponse
 * @typedef {{ status: 200, reply: "receipt" | "recorded" | "deletion" | "superseded", receipt: ReceiptSummary | undefined, current: CurrentLifecycle }} ReceiptLifecycleResponse
 * @typedef {{ status: 200, reply: "preview" }} PreviewLifecycleResponse
 * @typedef {{ status: 200, reply: "state", state: "missing" | DurablePageState }} StateLifecycleResponse
 * @typedef {{ status: 200, reply: "current", current: CurrentLifecycle }} CurrentLifecycleResponse
 * @typedef {ErrorLifecycleResponse | ReceiptLifecycleResponse | PreviewLifecycleResponse | StateLifecycleResponse | CurrentLifecycleResponse} LifecycleResponse
 *
 * @typedef {{ state: PageLifecycleState, effects: LifecycleEffect[], response?: LifecycleResponse, rejected?: string }} LifecycleStep
 *
 * @typedef {import("./authz.mjs").PageMetadataRecord & {
 *   lifecycleRevision?: number,
 *   deletion?: Record<string, unknown> | boolean | null,
 *   [key: string]: unknown,
 * }} LifecycleMetadata
 * @typedef {{ operation: LifecycleOperation, record: { revision: number } }} PendingLifecycleRecord
 */

/** @type {readonly PageLifecycleStateName[]} */
export const PAGE_LIFECYCLE_STATES = Object.freeze([
  "missing",
  "creating",
  "active",
  "trashing",
  "trashed",
  "restoring",
  "purging",
  "deleting",
  "deleted",
]);
/** @type {readonly PageLifecycleEventType[]} */
export const PAGE_LIFECYCLE_EVENTS = Object.freeze([
  "trash",
  "restore",
  "purgePreview",
  "purgeConfirm",
  "commitOk",
  "commitFailed",
  "tombstone",
  "boot",
]);

const PENDING = ["trashing", "restoring", "purging"];
const SETTLED = ["missing", "creating", "active", "trashed", "deleting", "deleted"];
const REQUESTS = ["trash", "restore", "purgePreview", "purgeConfirm"];

const unreachable = [
  ...SETTLED.flatMap((state) =>
    ["commitOk", "commitFailed"].map((event) => [
      state,
      event,
      "only a pending commit settles; deleting finishes through a purge request",
    ]),
  ),
  ...PENDING.flatMap((state) =>
    [...REQUESTS, "tombstone"].map((event) => [
      state,
      event,
      "the host settles a pending commit before it handles a request or a tombstone: commitOk, then the event",
    ]),
  ),
];

const cases = {
  "active/trash": [
    "owner",
    "heads-absent",
    "non-owner",
    "heads-mismatch",
    "heads-unknown",
    "stale-revision",
    "has-children",
    "recorded",
    "key-conflict",
  ],
  "active/restore": ["noop", "non-owner", "stale-revision", "recorded"],
  "active/purgePreview": ["owner", "non-owner"],
  "active/boot": ["record", "leftover-intent"],
  "trashed/trash": ["owner", "non-owner", "stranger", "recorded", "stale-revision"],
  "trashed/restore": ["owner", "non-owner", "stale-revision", "replay-only", "recorded"],
  "trashed/purgePreview": ["owner", "non-owner"],
  "trashed/purgeConfirm": [
    "preview-valid",
    "preview-changed",
    "preview-expired",
    "non-owner",
    "stale-revision",
  ],
  "trashing/boot": ["unwritten", "written"],
  "restoring/boot": ["unwritten", "written"],
  "purging/boot": ["unwritten", "written"],
  "deleting/purgeConfirm": ["fresh", "recorded"],
};

/**
 * @param {Record<string, unknown>} value
 * @param {readonly string[]} allowed
 * @param {string} label
 */
function fields(value, allowed, label) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new Error(`${label} has unknown field ${key}`);
}
/**
 * @param {unknown} value
 * @param {readonly unknown[]} options
 * @param {string} label
 */
const oneOf = (value, options, label) => {
  if (!options.includes(value)) throw new Error(`${label} must be one of ${options.join(", ")}`);
};
/**
 * @param {unknown} value
 * @param {string} label
 */
const count = (value, label) => {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 0)
    throw new Error(`${label} must be a non-negative integer`);
};
/**
 * @param {unknown} value
 * @param {string} label
 */
const flag = (value, label) => {
  if (value !== undefined && value !== true) throw new Error(`${label} is true or absent`);
};

/** @param {Record<string, unknown>} state */
const bare = (state) => fields(state, ["name"], String(state.name));
/** @param {Record<string, unknown>} state */
const recorded = (state) => {
  fields(state, ["name", "revision", "intent"], String(state.name));
  count(state.revision, "revision");
  flag(state.intent, "intent");
};

/** A durable record as `boot` reads it.
 * @param {unknown} value
 * @param {string} label
 */
function recordSummary(value, label) {
  if (value === null) return;
  if (!value || typeof value !== "object") throw new Error(`${label} must be an object or null`);
  const record = /** @type {Record<string, unknown>} */ (value);
  fields(record, ["state", "revision", "deletion"], label);
  oneOf(record.state, ["active", "trashed", "deleted"], `${label}.state`);
  count(record.revision, `${label}.revision`);
  flag(record.deletion, `${label}.deletion`);
}

/** A receipt as a response or a `recorded` field shows it.
 * @param {unknown} value
 * @param {string} label
 */
function receiptSummary(value, label) {
  if (!value || typeof value !== "object") throw new Error(`${label} must be an object`);
  const record = /** @type {Record<string, unknown>} */ (value);
  fields(record, ["state", "restored", "deleted", "purged", "superseded"], label);
}

const ACTORS = ["owner", "member", "stranger"];
/**
 * @param {readonly string[]} allowed
 * @returns {(event: Record<string, unknown>) => void}
 */
function request(allowed) {
  return (event) => {
    fields(event, ["type", "actor", ...allowed], String(event.type));
    oneOf(event.actor, ACTORS, "actor");
    // A request the host refuses before reading its body has no key or heads.
    if ("key" in event) oneOf(event.key, ["fresh", "recorded", "conflict"], "key");
    if ((event.key === "recorded") !== "recorded" in event)
      throw new Error("recorded is present exactly when key is recorded");
    if ("recorded" in event) receiptSummary(event.recorded, "recorded");
    if ("expected" in event) count(event.expected, "expected");
    flag(event.replayOnly, "replayOnly");
    if ("heads" in event)
      oneOf(event.heads, ["match", "mismatch", "invalid", "unknown", "absent"], "heads");
    flag(event.children, "children");
    // The host checks a preview token only where the transition reads it.
    if ("preview" in event)
      oneOf(event.preview, ["valid", "changed", "expired", "invalid"], "preview");
    if ("deletion" in event) receiptSummary(event.deletion, "deletion");
  };
}
/** @param {Record<string, unknown>} event */
const nothing = (event) => fields(event, ["type"], String(event.type));
/**
 * @param {readonly string[]} [allowed]
 * @returns {(value: Record<string, unknown>) => void}
 */
const effect =
  (allowed = []) =>
  (value) =>
    fields(value, ["type", ...allowed], String(value.type));

export const pageLifecycleSpec = {
  name: "page-lifecycle",
  states: [...PAGE_LIFECYCLE_STATES],
  events: [...PAGE_LIFECYCLE_EVENTS],
  unreachable,
  cases,
  validate: {
    states: {
      missing: bare,
      creating: bare,
      active: recorded,
      trashed: recorded,
      trashing: recorded,
      restoring: recorded,
      purging: recorded,
      deleting: recorded,
      deleted: recorded,
    },
    events: {
      trash: request(["key", "recorded", "heads", "expected", "replayOnly", "children"]),
      restore: request(["key", "recorded", "expected", "replayOnly"]),
      purgePreview: request([]),
      purgeConfirm: request(["key", "recorded", "expected", "replayOnly", "preview", "deletion"]),
      commitOk: nothing,
      commitFailed: nothing,
      tombstone: nothing,
      /** @param {Record<string, unknown>} event */
      boot: (event) => {
        fields(event, ["type", "record", "creation"], "boot");
        recordSummary(event.record, "record");
        recordSummary(event.creation, "creation");
      },
    },
    effects: {
      // Record a commit phase; settling repeats the sequence that follows.
      /** @param {Record<string, unknown>} value */
      begin: (value) => {
        effect(["phase", "revision"])(value);
        oneOf(value.phase, PENDING, "phase");
        count(value.revision, "revision");
      },
      // Install a more restrictive record in memory before it is durable.
      /** @param {Record<string, unknown>} value */
      withdrawAccess: (value) => {
        effect(["record"])(value);
        oneOf(value.record, ["trashed", "deleted"], "record");
      },
      // Pre-commit removal of non-owner catalog index rows.
      restrictIndex: effect(),
      // One multi-key write: this request's receipt and/or the record.
      /** @param {Record<string, unknown>} value */
      putRecord: (value) => {
        effect(["receipt", "record"])(value);
        if (typeof value.receipt !== "boolean" || typeof value.record !== "boolean")
          throw new Error("putRecord names receipt and record");
      },
      sync: effect(),
      // Install the committed record in memory, after its barrier.
      install: effect(),
      refreshAccess: effect(),
      projectTitle: effect(),
      retireIndex: effect(),
      closePolicy: effect(),
      deleteDocument: effect(),
      flush: effect(),
      finishDeletion: effect(),
      dropDocument: effect(),
      loadDocument: effect(),
      importDocument: effect(),
      deleteCreation: effect(),
      end: effect(),
    },
  },
};

// ---------------------------------------------------------------------------
// Transition

/** @type {ErrorLifecycleResponse} */
const NOT_FOUND = { status: 404, error: "Page not found", code: "page_not_found" };
/** A refusal before the record changes. The Catalog may release its slot.
 * @param {number} status
 * @param {string} error
 * @param {string} [code]
 * @returns {ErrorLifecycleResponse}
 */
const refused = (status, error, code) => ({
  status,
  error,
  ...(code && { code }),
  beforeChange: true,
});
const NOT_OWNER = refused(403, "Document access denied");
const KEY_CONFLICT = refused(409, "This nonce was used for a different request", "nonce_conflict");
const HEADS_INVALID = refused(
  400,
  "revision, when given, must be a revision from read_page",
  "invalid_revision",
);
const HEADS_UNKNOWN = refused(
  409,
  "revision is unknown or older than the receipts this Page keeps; read the Page again",
  "resync_required",
);
const HEADS_CHANGED = refused(
  409,
  "Page changed since this revision, so it was not moved to Trash. The refusal carries current_revision: look at the Page again before deleting it",
  "stale_revision",
);
const NOT_IN_TRASH = refused(
  409,
  "Move this Page to Trash with delete_page before deleting it permanently",
  "page_not_in_trash",
);
/** @type {Record<Exclude<PreviewCheck, "valid">, ErrorLifecycleResponse>} */
const PREVIEW_REFUSED = {
  invalid: refused(
    409,
    "Invalid preview_token; preview the permanent deletion again",
    "purge_preview_invalid",
  ),
  expired: refused(
    409,
    "preview_token expired; preview the permanent deletion again",
    "purge_preview_invalid",
  ),
  changed: refused(
    409,
    "The Page changed after its preview; preview the permanent deletion again",
    "purge_preview_invalid",
  ),
};
// The owner's Catalog answers this before it forwards a trash.
/** @type {ErrorLifecycleResponse} */
const HAS_CHILDREN = {
  status: 409,
  error: "This Page has sub-pages. Trash its sub-pages first; subtree Trash is not available yet.",
  code: "page_has_children",
};
/** @type {ErrorLifecycleResponse} */
const SETTLING = { status: 503, error: "Page lifecycle is settling" };

/**
 * @template {LifecycleEffect["type"]} T
 * @param {T} type
 * @param {Omit<Extract<LifecycleEffect, { type: T }>, "type">} [fields]
 * @returns {Extract<LifecycleEffect, { type: T }>}
 */
const effectOf = (type, fields) => /** @type {Extract<LifecycleEffect, { type: T }>} */ ({
  type,
  ...fields,
});
/**
 * @param {boolean} receipt
 * @param {boolean} record
 * @returns {Extract<LifecycleEffect, { type: "putRecord" }>}
 */
const put = (receipt, record) => effectOf("putRecord", { receipt, record });

/** Trash: restrict listings, commit record and receipt, then refresh access.
 * @type {LifecycleEffect[]}
 */
const TRASH_COMMIT = [
  effectOf("restrictIndex"),
  put(true, true),
  effectOf("sync"),
  effectOf("refreshAccess"),
  effectOf("retireIndex"),
  effectOf("end"),
];
/** Restore: nothing is granted until the record is durable and installed.
 * @type {LifecycleEffect[]}
 */
const RESTORE_COMMIT = [
  put(true, true),
  effectOf("sync"),
  effectOf("install"),
  effectOf("refreshAccess"),
  effectOf("projectTitle"),
  effectOf("end"),
];
/** Permanent deletion barriers. A purge commits its receipt with the record;
 * a retry after restart rewrites only the record. The deleted record is
 * durable before document storage goes, so a lost write never leaves a
 * trashed record without its document.
 * @param {boolean} receipt
 * @returns {LifecycleEffect[]}
 */
const deletionBarriers = (receipt) => [
  effectOf("restrictIndex"),
  put(receipt, true),
  effectOf("sync"),
  effectOf("closePolicy"),
  effectOf("deleteDocument"),
  effectOf("flush"),
  effectOf("sync"),
  effectOf("retireIndex"),
  effectOf("finishDeletion"),
];
/** @type {LifecycleEffect[]} */
const PURGE_COMMIT = [...deletionBarriers(true), effectOf("end")];
/** Record an earlier build's deletion and make it durable. A record whose
 * barrier may not have finished repeats the write on the next tombstone.
 * @type {LifecycleEffect[]}
 */
const TOMBSTONE_BARRIER = [put(false, true), effectOf("sync"), effectOf("retireIndex")];
/** @type {LifecycleEffect[]} */
const TOMBSTONE = [
  effectOf("withdrawAccess", { record: "deleted" }),
  effectOf("dropDocument"),
  ...TOMBSTONE_BARRIER,
];
/** Install a recorded creation: import its bytes, then persist its record.
 * @type {readonly LifecycleEffect[]}
 */
export const CREATION_COMMIT = Object.freeze([
  effectOf("importDocument"),
  effectOf("install"),
  put(false, true),
  effectOf("flush"),
  effectOf("sync"),
  effectOf("deleteCreation"),
  effectOf("sync"),
]);
/** A creation intent left beside an installed record. The record wins: later
 * Trash, restores and ACL changes stay. The recorded bytes are imported again
 * in case the first flush failed, the installed record is rewritten in case
 * its put did, and the intent is dropped.
 * @type {readonly LifecycleEffect[]}
 */
export const CREATION_REPLAY = Object.freeze([
  effectOf("importDocument"),
  put(false, true),
  effectOf("flush"),
  effectOf("sync"),
  effectOf("deleteCreation"),
  effectOf("sync"),
]);

const DELETED = new Set(["deleting", "deleted"]);
/** @type {Record<RecordedLifecycleStateName, DurablePageState>} */
const PUBLIC_STATE = {
  active: "active",
  trashed: "trashed",
  trashing: "trashed",
  restoring: "active",
  purging: "deleted",
  deleting: "deleted",
  deleted: "deleted",
};
/** Carry the creation-intent marker; only boot clears it.
 * @param {RecordedLifecycleState} state
 * @param {RecordedLifecycleState} next
 * @returns {RecordedLifecycleState}
 */
const keep = (state, next) => (state.intent ? { ...next, intent: true } : next);
/** @param {RecordedLifecycleState} state @returns {CurrentLifecycle} */
const current = (state) => ({ state: PUBLIC_STATE[state.name], revision: state.revision });
/**
 * @param {"receipt" | "recorded" | "deletion" | "superseded"} reply
 * @param {ReceiptSummary | undefined} receipt
 * @param {RecordedLifecycleState} state
 * @returns {ReceiptLifecycleResponse}
 */
const receiptReply = (reply, receipt, state) => ({
  status: 200,
  reply,
  receipt,
  current: current(state),
});
/** @param {RecordedLifecycleState} state @returns {ReceiptLifecycleResponse} */
const supersededReply = (state) =>
  receiptReply("superseded", { superseded: true, state: PUBLIC_STATE[state.name] }, state);

/** The Catalog reserved the request at another revision, or could not hold
 * its slot on resume. The Page reports its current state instead.
 * @param {RecordedLifecycleState} state
 * @param {{ replayOnly?: true, expected?: number }} event
 * @returns {boolean}
 */
export const isSuperseded = (state, event) =>
  event.replayOnly === true || (event.expected !== undefined && event.expected !== state.revision);

/** Who may act on a record at all, before the request's own guards.
 * @param {PageLifecycleState} state
 * @param {LifecycleRequestEvent} event
 * @returns {LifecycleStep | undefined}
 */
function admit(state, event) {
  if (state.name === "missing" || state.name === "creating")
    return reject(state, "page_not_found", { response: NOT_FOUND });
  // Only the owner and current members learn that a trashed Page exists.
  if (state.name === "trashed" && event.actor === "stranger")
    return reject(state, "page_not_found", { response: NOT_FOUND });
  if (event.actor !== "owner") return reject(state, "not_owner", { response: NOT_OWNER });
  if ("key" in event && event.key === "conflict")
    return reject(state, "nonce_conflict", { response: KEY_CONFLICT });
  return undefined;
}

/** Shared head of trash and restore: replay, deletion, the revision fence.
 * @param {PageLifecycleState} state
 * @param {TrashEvent | RestoreEvent} event
 * @returns {LifecycleStep | undefined}
 */
function settledRequest(state, event) {
  const refusal = admit(state, event);
  if (refusal) return refusal;
  const recordedState = /** @type {RecordedLifecycleState} */ (state);
  if (event.key === "recorded")
    return reject(state, "replayed", {
      response: receiptReply("recorded", event.recorded, recordedState),
    });
  if (DELETED.has(state.name)) return reject(state, "page_not_found", { response: NOT_FOUND });
  if (isSuperseded(recordedState, event))
    return reject(state, "superseded", { response: supersededReply(recordedState) });
  return undefined;
}

/**
 * @param {PageLifecycleState} state
 * @param {TrashEvent} event
 * @returns {LifecycleStep}
 */
function trash(state, event) {
  if (event.children) return reject(state, "page_has_children", { response: HAS_CHILDREN });
  const refusal = settledRequest(state, event);
  if (refusal) return refusal;
  /** @type {ReceiptSummary} */
  const trashed = { state: "trashed" };
  // A new key on a trashed Page records a receipt for the original trash,
  // as a new key on an active Page does for restore.
  if (state.name === "trashed")
    return {
      state,
      effects: [put(true, false), effectOf("sync")],
      response: receiptReply("receipt", trashed, state),
    };
  // Trash is reversible, so a revision is an optional guard: the nonce
  // alone authorizes it, as it does restore and purge. A revision the caller
  // does name must be current; a malformed one is refused, and one the host
  // can't vouch for (unknown, pruned, or minted at or before the receipt
  // horizon) needs a fresh read.
  if (event.heads === "unknown")
    return reject(state, "resync_required", { response: HEADS_UNKNOWN });
  if (event.heads === "mismatch")
    return reject(state, "stale_revision", { response: HEADS_CHANGED });
  if (event.heads !== "match" && event.heads !== "absent")
    return reject(state, "invalid_revision", { response: HEADS_INVALID });
  const recordedState = /** @type {RecordedLifecycleState} */ (state);
  const next = keep(recordedState, { name: "trashed", revision: recordedState.revision + 1 });
  return {
    state: next,
    effects: [
      effectOf("withdrawAccess", { record: "trashed" }),
      effectOf("begin", { phase: "trashing", revision: next.revision }),
      ...TRASH_COMMIT,
    ],
    response: receiptReply("receipt", trashed, next),
  };
}

/**
 * @param {PageLifecycleState} state
 * @param {RestoreEvent} event
 * @returns {LifecycleStep}
 */
function restore(state, event) {
  const refusal = settledRequest(state, event);
  if (refusal) return refusal;
  if (state.name === "active")
    return {
      state,
      effects: [put(true, false), effectOf("sync")],
      response: receiptReply("receipt", { state: "active", restored: false }, state),
    };
  const recordedState = /** @type {RecordedLifecycleState} */ (state);
  const next = keep(recordedState, { name: "active", revision: recordedState.revision + 1 });
  return {
    state: next,
    effects: [
      effectOf("begin", { phase: "restoring", revision: next.revision }),
      ...RESTORE_COMMIT,
    ],
    response: receiptReply("receipt", { state: "active", restored: true }, next),
  };
}

/**
 * @param {PageLifecycleState} state
 * @param {PurgePreviewEvent} event
 * @returns {LifecycleStep}
 */
function purgePreview(state, event) {
  const refusal = admit(state, event);
  if (refusal) return refusal;
  if (DELETED.has(state.name)) return reject(state, "page_not_found", { response: NOT_FOUND });
  if (state.name !== "trashed")
    return reject(state, "page_not_in_trash", { response: NOT_IN_TRASH });
  return { state, effects: [], response: { status: 200, reply: "preview" } };
}

/**
 * @param {PageLifecycleState} state
 * @param {PurgeConfirmEvent} event
 * @returns {LifecycleStep}
 */
function purgeConfirm(state, event) {
  const refusal = admit(state, event);
  if (refusal) return refusal;
  const recorded = event.key === "recorded";
  // Barriers finished in this process: any key replays the deletion receipt.
  if (state.name === "deleted" && event.deletion)
    return reject(state, "replayed", {
      response: recorded
        ? receiptReply("recorded", event.recorded, state)
        : receiptReply("deletion", event.deletion, state),
    });
  if (state.name === "deleting" && (recorded || event.deletion)) {
    // After a restart a durable purge may still own document storage.
    const next = keep(state, { name: "deleted", revision: state.revision });
    return {
      state: next,
      effects: deletionBarriers(false),
      response: recorded
        ? receiptReply("recorded", event.recorded, next)
        : receiptReply("deletion", event.deletion, next),
    };
  }
  if (recorded)
    return reject(state, "replayed", {
      response: receiptReply(
        "recorded",
        event.recorded,
        /** @type {RecordedLifecycleState} */ (state),
      ),
    });
  if (DELETED.has(state.name)) return reject(state, "page_not_found", { response: NOT_FOUND });
  if (state.name !== "trashed")
    return reject(state, "page_not_in_trash", { response: NOT_IN_TRASH });
  if (isSuperseded(state, event))
    return reject(state, "superseded", { response: supersededReply(state) });
  if (!event.preview) throw new Error("purgeConfirm reached the preview check without a result");
  if (event.preview !== "valid")
    return reject(state, "purge_preview_invalid", { response: PREVIEW_REFUSED[event.preview] });
  const next = keep(state, { name: "deleted", revision: state.revision + 1 });
  return {
    state: next,
    effects: [
      effectOf("withdrawAccess", { record: "deleted" }),
      effectOf("begin", { phase: "purging", revision: next.revision }),
      ...PURGE_COMMIT,
    ],
    response: receiptReply("receipt", { deleted: true, purged: true }, next),
  };
}

/** The owner's Catalog holds a permanent-deletion tombstone: a build without
 * Trash deleted the document but left a trashed record.
 * @param {PageLifecycleState} state
 * @returns {LifecycleStep}
 */
function tombstone(state) {
  /** @param {"missing" | DurablePageState} name @returns {StateLifecycleResponse} */
  const answer = (name) => ({ status: 200, reply: "state", state: name });
  switch (state.name) {
    case "missing":
    case "creating":
      return reject(state, "not_trashed", { response: answer("missing") });
    case "active":
      return reject(state, "not_trashed", { response: answer("active") });
    case "trashed":
      return {
        state: keep(state, { name: "deleting", revision: state.revision + 1 }),
        effects: TOMBSTONE,
        response: answer("deleted"),
      };
    // The deleted record may be in memory only: an earlier tombstone's write
    // or sync can have failed. Repeat it, then answer.
    case "deleting":
      return { state, effects: TOMBSTONE_BARRIER, response: answer("deleted") };
    default:
      return reject(state, "not_trashed", { response: answer("deleted") });
  }
}

/** A cold start. The commit phase lived only in memory, so the durable record
 * and any creation intent decide the state.
 * @param {PageLifecycleState} _state
 * @param {BootEvent} event
 * @returns {LifecycleStep}
 */
function boot(_state, event) {
  const { record, creation } = event;
  if (creation && !record)
    return {
      state: { name: "active", revision: creation.revision },
      effects: [...CREATION_COMMIT],
    };
  if (creation && record && record.state === "active")
    return {
      state: { name: "active", revision: record.revision },
      effects: [...CREATION_REPLAY, effectOf("loadDocument")],
    };
  if (!record) return { state: { name: "missing" }, effects: [] };
  // A completed deletion or Trash keeps an earlier interrupted creation's
  // intent, and never imports it.
  const intent = creation ? { intent: /** @type {const} */ (true) } : {};
  if (record.state === "deleted")
    return {
      state: {
        name: record.deletion ? "deleting" : "deleted",
        revision: record.revision,
        ...intent,
      },
      effects: [],
    };
  // Trashed Pages keep their document for owner preview and restore.
  return {
    state: { name: record.state, revision: record.revision, ...intent },
    effects: [effectOf("loadDocument")],
  };
}

/** @type {Record<PendingLifecyclePhase, (state: PendingLifecycleState) => { name: DurablePageState, effects: LifecycleEffect[] }>} */
const SETTLES_TO = {
  trashing: () => ({ name: "trashed", effects: TRASH_COMMIT }),
  restoring: () => ({ name: "active", effects: RESTORE_COMMIT }),
  purging: () => ({ name: "deleted", effects: PURGE_COMMIT }),
};

/** Repeat the pending commit sequence from its first step.
 * @param {PendingLifecycleState} state
 * @returns {LifecycleStep}
 */
function commitOk(state) {
  const { name, effects } = SETTLES_TO[state.name](state);
  const next = keep(state, { name, revision: state.revision });
  return {
    state: next,
    effects,
    response: { status: 200, reply: "current", current: current(next) },
  };
}

/** The repeated sequence failed; the phase stays for the next request.
 * @param {PendingLifecycleState} state
 * @returns {LifecycleStep}
 */
const commitFailed = (state) => ({ state, effects: [], response: SETTLING });

/**
 * Typed dispatch from lifecycle state + event to its transition handler.
 * @param {PageLifecycleState} state
 * @param {PageLifecycleEvent} event
 * @returns {LifecycleStep}
 */
function transitionLifecycle(state, event) {
  switch (event.type) {
    case "trash":
      return trash(state, event);
    case "restore":
      return restore(state, event);
    case "purgePreview":
      return purgePreview(state, event);
    case "purgeConfirm":
      return purgeConfirm(state, event);
    case "tombstone":
      return tombstone(state);
    case "boot":
      return boot(state, event);
    case "commitOk":
      return commitOk(/** @type {PendingLifecycleState} */ (state));
    case "commitFailed":
      return commitFailed(/** @type {PendingLifecycleState} */ (state));
  }
}

export const pageLifecycle = defineMachine({
  ...pageLifecycleSpec,
  initial: { name: "missing" },
  transition: transitionLifecycle,
});

// ---------------------------------------------------------------------------
// Reading a host

/** The commit phase each `pendingLifecycle.operation` records.
 * @type {Readonly<Record<LifecycleOperation, PendingLifecyclePhase>>}
 */
export const LIFECYCLE_PHASES = Object.freeze({
  trash_page: "trashing",
  restore_page: "restoring",
  purge_page: "purging",
});

/** A durable record as `boot` reads it.
 * @param {LifecycleMetadata | null | undefined} metadata
 * @returns {RecordSummary | null}
 */
export function recordOf(metadata) {
  if (!metadata) return null;
  const state = /** @type {DurablePageState} */ (pageState(metadata));
  return {
    state,
    revision: metadata.lifecycleRevision ?? 0,
    ...(state === "deleted" && metadata.deletion && { deletion: /** @type {const} */ (true) }),
  };
}

/** A host's lifecycle state from its installed record, its memory-only
 * `pendingLifecycle` and its `deletionFinished` flag. Without a record, a
 * creation intent changes nothing a request or tombstone sees; only boot
 * reads `host/creation`, so this reports missing.
 * @param {{
 *   metadata: LifecycleMetadata | null | undefined,
 *   pending?: PendingLifecycleRecord | null,
 *   deletionFinished?: boolean,
 * }} input
 * @returns {PageLifecycleState}
 */
export function hostState({ metadata, pending, deletionFinished }) {
  if (!metadata) return { name: "missing" };
  if (pending) {
    const name = LIFECYCLE_PHASES[pending.operation];
    return { name, revision: pending.record.revision };
  }
  const state = /** @type {DurablePageState} */ (pageState(metadata));
  const revision = metadata.lifecycleRevision ?? 0;
  if (state === "deleted")
    return { name: deletionFinished || !metadata.deletion ? "deleted" : "deleting", revision };
  return { name: state, revision };
}

const INTENT_FIELDS = ["lifecycleRevision", "acl", "deleted", "trash", "purged", "deletion"];
/**
 * @param {unknown} value
 * @returns {string}
 */
const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = /** @type {Record<string, unknown>} */ (value);
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(obj[key])}`)
    .join(",")}}`;
};

/** The revision, ACL and lifecycle fields where a creation intent disagrees
 * with the installed record. Names only, never values.
 * @param {LifecycleMetadata | null | undefined} intent
 * @param {LifecycleMetadata | null | undefined} installed
 * @returns {string[]}
 */
export function creationIntentConflict(intent, installed) {
  return INTENT_FIELDS.filter((field) => {
    /** @param {LifecycleMetadata | null | undefined} record */
    const value = (record) =>
      field === "lifecycleRevision" ? (record?.[field] ?? 0) : record?.[field];
    return canonical(value(intent)) !== canonical(value(installed));
  });
}

/** A receipt as page-lifecycle events and responses summarize it.
 * @param {{
 *   superseded?: boolean,
 *   deleted?: boolean,
 *   purged?: boolean,
 *   state?: DurablePageState,
 *   restored?: boolean,
 * }} receipt
 * @returns {ReceiptSummary}
 */
export function summarizeReceipt(receipt) {
  if (receipt.superseded) return { superseded: true, state: receipt.state };
  if (receipt.deleted) return { deleted: true, ...(receipt.purged && { purged: true }) };
  if (receipt.state === "trashed") return { state: "trashed" };
  return { state: receipt.state, restored: receipt.restored === true };
}
