import { defineMachine, reject } from "../shared/machine.ts";
import { pageState } from "./access.ts";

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
export type PageLifecycleStateName =
  | "missing"
  | "creating"
  | "active"
  | "trashing"
  | "trashed"
  | "restoring"
  | "purging"
  | "deleting"
  | "deleted";
export type PendingLifecyclePhase = "trashing" | "restoring" | "purging";
export type DurablePageState = "active" | "trashed" | "deleted";
export type RecordedLifecycleStateName =
  | "active"
  | "trashed"
  | "trashing"
  | "restoring"
  | "purging"
  | "deleting"
  | "deleted";
export type PageLifecycleEventType =
  | "trash"
  | "restore"
  | "purgePreview"
  | "purgeConfirm"
  | "commitOk"
  | "commitFailed"
  | "tombstone"
  | "boot";
export type LifecycleActor = "owner" | "member" | "stranger";
export type IdempotencyKeyState = "fresh" | "recorded" | "conflict";
export type HeadsCheck = "match" | "mismatch" | "invalid" | "unknown" | "absent";
export type PreviewCheck = "valid" | "changed" | "expired" | "invalid";
export type LifecycleOperation = "trash_page" | "restore_page" | "purge_page";
export type BareLifecycleState = { name: "missing" | "creating" };
export type RecordedLifecycleState = {
  name: RecordedLifecycleStateName;
  revision: number;
  intent?: true;
};
export type PendingLifecycleState = {
  name: PendingLifecyclePhase;
  revision: number;
  intent?: true;
};
export type PageLifecycleState = BareLifecycleState | RecordedLifecycleState;
export type RecordSummary = { state: DurablePageState; revision: number; deletion?: true };
export type ReceiptSummary = {
  state?: DurablePageState;
  restored?: boolean;
  deleted?: boolean;
  purged?: boolean;
  superseded?: boolean;
};
export type TrashEvent = {
  type: "trash";
  actor: LifecycleActor;
  key?: IdempotencyKeyState;
  recorded?: ReceiptSummary;
  heads?: HeadsCheck;
  expected?: number;
  replayOnly?: true;
  children?: true;
};
export type RestoreEvent = {
  type: "restore";
  actor: LifecycleActor;
  key?: IdempotencyKeyState;
  recorded?: ReceiptSummary;
  expected?: number;
  replayOnly?: true;
};
export type PurgePreviewEvent = { type: "purgePreview"; actor: LifecycleActor };
export type PurgeConfirmEvent = {
  type: "purgeConfirm";
  actor: LifecycleActor;
  key?: IdempotencyKeyState;
  recorded?: ReceiptSummary;
  expected?: number;
  replayOnly?: true;
  preview?: PreviewCheck;
  deletion?: ReceiptSummary;
};
export type BootEvent = {
  type: "boot";
  record: RecordSummary | null;
  creation: RecordSummary | null;
};
export type CommitOkEvent = { type: "commitOk" };
export type CommitFailedEvent = { type: "commitFailed" };
export type TombstoneEvent = { type: "tombstone" };
export type LifecycleRequestEvent =
  | TrashEvent
  | RestoreEvent
  | PurgePreviewEvent
  | PurgeConfirmEvent;
export type PageLifecycleEvent =
  | LifecycleRequestEvent
  | BootEvent
  | CommitOkEvent
  | CommitFailedEvent
  | TombstoneEvent;
export type LifecycleEffect =
  | { type: "begin"; phase: PendingLifecyclePhase; revision: number }
  | { type: "withdrawAccess"; record: "trashed" | "deleted" }
  | { type: "putRecord"; receipt: boolean; record: boolean }
  | {
      type:
        | "restrictIndex"
        | "sync"
        | "install"
        | "refreshAccess"
        | "projectTitle"
        | "retireIndex"
        | "oweTables"
        | "releaseTables"
        | "closePolicy"
        | "deleteDocument"
        | "flush"
        | "finishDeletion"
        | "dropDocument"
        | "loadDocument"
        | "importDocument"
        | "deleteCreation"
        | "end";
    };
export type CurrentLifecycle = { state: DurablePageState; revision: number };
export type ErrorLifecycleResponse = {
  status: number;
  error: string;
  code?: string;
  beforeChange?: true;
};
export type ReceiptLifecycleResponse = {
  status: 200;
  reply: "receipt" | "recorded" | "deletion" | "superseded";
  receipt: ReceiptSummary | undefined;
  current: CurrentLifecycle;
};
export type PreviewLifecycleResponse = { status: 200; reply: "preview" };
export type StateLifecycleResponse = {
  status: 200;
  reply: "state";
  state: "missing" | DurablePageState;
};
export type CurrentLifecycleResponse = { status: 200; reply: "current"; current: CurrentLifecycle };
export type LifecycleResponse =
  | ErrorLifecycleResponse
  | ReceiptLifecycleResponse
  | PreviewLifecycleResponse
  | StateLifecycleResponse
  | CurrentLifecycleResponse;
export type LifecycleStep = {
  state: PageLifecycleState;
  effects: LifecycleEffect[];
  response?: LifecycleResponse;
  rejected?: string;
};
export type LifecycleMetadata = import("./authz.ts").PageMetadataRecord & {
  lifecycleRevision?: number;
  deletion?: Record<string, unknown> | boolean | null;
  [key: string]: unknown;
};
export type PendingLifecycleRecord = {
  operation: LifecycleOperation;
  record: { revision: number };
};

export const PAGE_LIFECYCLE_STATES: readonly PageLifecycleStateName[] = Object.freeze([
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

export const PAGE_LIFECYCLE_EVENTS: readonly PageLifecycleEventType[] = Object.freeze([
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

function fields(value: Record<string, unknown>, allowed: readonly string[], label: string) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new Error(`${label} has unknown field ${key}`);
}

const oneOf = (value: unknown, options: readonly unknown[], label: string) => {
  if (!options.includes(value)) throw new Error(`${label} must be one of ${options.join(", ")}`);
};

const count = (value: unknown, label: string) => {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new Error(`${label} must be a non-negative integer`);
};

const flag = (value: unknown, label: string) => {
  if (value !== undefined && value !== true) throw new Error(`${label} is true or absent`);
};

const bare = (state: Record<string, unknown>) => fields(state, ["name"], String(state.name));

const recorded = (state: Record<string, unknown>) => {
  fields(state, ["name", "revision", "intent"], String(state.name));
  count(state.revision, "revision");
  flag(state.intent, "intent");
};

/**
 * A durable record as `boot` reads it.
 */
function recordSummary(value: unknown, label: string) {
  if (value === null) return;
  if (!value || typeof value !== "object") throw new Error(`${label} must be an object or null`);
  const record = value as Record<string, unknown>;
  fields(record, ["state", "revision", "deletion"], label);
  oneOf(record.state, ["active", "trashed", "deleted"], `${label}.state`);
  count(record.revision, `${label}.revision`);
  flag(record.deletion, `${label}.deletion`);
}

/**
 * A receipt as a response or a `recorded` field shows it.
 */
function receiptSummary(value: unknown, label: string) {
  if (!value || typeof value !== "object") throw new Error(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  fields(record, ["state", "restored", "deleted", "purged", "superseded"], label);
}

const ACTORS = ["owner", "member", "stranger"];

function request(allowed: readonly string[]): (event: Record<string, unknown>) => void {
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

const nothing = (event: Record<string, unknown>) => fields(event, ["type"], String(event.type));

const effect =
  (allowed: readonly string[] = []): ((value: Record<string, unknown>) => void) =>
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

      boot: (event: Record<string, unknown>) => {
        fields(event, ["type", "record", "creation"], "boot");
        recordSummary(event.record, "record");
        recordSummary(event.creation, "creation");
      },
    },
    effects: {
      // Record a commit phase; settling repeats the sequence that follows.

      begin: (value: Record<string, unknown>) => {
        effect(["phase", "revision"])(value);
        oneOf(value.phase, PENDING, "phase");
        count(value.revision, "revision");
      },
      // Install a more restrictive record in memory before it is durable.

      withdrawAccess: (value: Record<string, unknown>) => {
        effect(["record"])(value);
        oneOf(value.record, ["trashed", "deleted"], "record");
      },
      // Pre-commit removal of non-owner catalog index rows.
      restrictIndex: effect(),
      // One multi-key write: this request's receipt and/or the record.

      putRecord: (value: Record<string, unknown>) => {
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
      // Arm the alarm that tells this Page's live tables it is gone, before the
      // deleted record can be durable without it. Then tell them.
      oweTables: effect(),
      releaseTables: effect(),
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

const NOT_FOUND: ErrorLifecycleResponse = {
  status: 404,
  error: "Page not found",
  code: "page_not_found",
};
/**
 * A refusal before the record changes. The Catalog may release its slot.
 */
const refused = (status: number, error: string, code?: string): ErrorLifecycleResponse => ({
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

const PREVIEW_REFUSED: Record<Exclude<PreviewCheck, "valid">, ErrorLifecycleResponse> = {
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
    "The Page, or which live tables go with it, changed after its preview; preview the permanent deletion again",
    "purge_preview_invalid",
  ),
};
// The owner's Catalog answers this before it forwards a trash.

const HAS_CHILDREN: ErrorLifecycleResponse = {
  status: 409,
  error: "This Page has sub-pages. Trash its sub-pages first; subtree Trash is not available yet.",
  code: "page_has_children",
};

const SETTLING: ErrorLifecycleResponse = { status: 503, error: "Page lifecycle is settling" };

const effectOf = <T extends LifecycleEffect["type"]>(
  type: T,
  fields?: Omit<Extract<LifecycleEffect, { type: T }>, "type">,
): Extract<LifecycleEffect, { type: T }> =>
  ({
    type,
    ...fields,
  }) as Extract<LifecycleEffect, { type: T }>;

const put = (receipt: boolean, record: boolean): Extract<LifecycleEffect, { type: "putRecord" }> =>
  effectOf("putRecord", { receipt, record });

/**
 * Trash: restrict listings, commit record and receipt, then refresh access.
 */
const TRASH_COMMIT: LifecycleEffect[] = [
  effectOf("restrictIndex"),
  put(true, true),
  effectOf("sync"),
  effectOf("refreshAccess"),
  effectOf("retireIndex"),
  effectOf("end"),
];
/**
 * Restore: nothing is granted until the record is durable and installed.
 */
const RESTORE_COMMIT: LifecycleEffect[] = [
  put(true, true),
  effectOf("sync"),
  effectOf("install"),
  effectOf("refreshAccess"),
  effectOf("projectTitle"),
  effectOf("end"),
];
/**
 * Permanent deletion barriers. A purge commits its receipt with the record;
 * a retry after restart rewrites only the record. The deleted record is
 * durable before document storage goes, so a lost write never leaves a
 * trashed record without its document.
 */
const deletionBarriers = (receipt: boolean): LifecycleEffect[] => [
  effectOf("restrictIndex"),
  effectOf("oweTables"),
  put(receipt, true),
  effectOf("sync"),
  effectOf("releaseTables"),
  effectOf("closePolicy"),
  effectOf("deleteDocument"),
  effectOf("flush"),
  effectOf("sync"),
  effectOf("retireIndex"),
  effectOf("finishDeletion"),
];

const PURGE_COMMIT: LifecycleEffect[] = [...deletionBarriers(true), effectOf("end")];
/**
 * Record an earlier build's deletion and make it durable. A record whose
 * barrier may not have finished repeats the write on the next tombstone.
 */
const TOMBSTONE_BARRIER: LifecycleEffect[] = [
  effectOf("oweTables"),
  put(false, true),
  effectOf("sync"),
  effectOf("releaseTables"),
  effectOf("retireIndex"),
];

const TOMBSTONE: LifecycleEffect[] = [
  effectOf("withdrawAccess", { record: "deleted" }),
  effectOf("dropDocument"),
  ...TOMBSTONE_BARRIER,
];
/**
 * Install a recorded creation: import its bytes, then persist its record.
 */
export const CREATION_COMMIT: readonly LifecycleEffect[] = Object.freeze([
  effectOf("importDocument"),
  effectOf("install"),
  put(false, true),
  effectOf("flush"),
  effectOf("sync"),
  effectOf("deleteCreation"),
  effectOf("sync"),
]);
/**
 * A creation intent left beside an installed record. The record wins: later
 * Trash, restores and ACL changes stay. The recorded bytes are imported again
 * in case the first flush failed, the installed record is rewritten in case
 * its put did, and the intent is dropped.
 */
export const CREATION_REPLAY: readonly LifecycleEffect[] = Object.freeze([
  effectOf("importDocument"),
  put(false, true),
  effectOf("flush"),
  effectOf("sync"),
  effectOf("deleteCreation"),
  effectOf("sync"),
]);

const DELETED = new Set(["deleting", "deleted"]);

const PUBLIC_STATE: Record<RecordedLifecycleStateName, DurablePageState> = {
  active: "active",
  trashed: "trashed",
  trashing: "trashed",
  restoring: "active",
  purging: "deleted",
  deleting: "deleted",
  deleted: "deleted",
};
/**
 * Carry the creation-intent marker; only boot clears it.
 */
const keep = (
  state: RecordedLifecycleState,
  next: RecordedLifecycleState,
): RecordedLifecycleState => (state.intent ? { ...next, intent: true } : next);

const current = (state: RecordedLifecycleState): CurrentLifecycle => ({
  state: PUBLIC_STATE[state.name],
  revision: state.revision,
});

const receiptReply = (
  reply: "receipt" | "recorded" | "deletion" | "superseded",
  receipt: ReceiptSummary | undefined,
  state: RecordedLifecycleState,
): ReceiptLifecycleResponse => ({
  status: 200,
  reply,
  receipt,
  current: current(state),
});

const supersededReply = (state: RecordedLifecycleState): ReceiptLifecycleResponse =>
  receiptReply("superseded", { superseded: true, state: PUBLIC_STATE[state.name] }, state);

/**
 * The Catalog reserved the request at another revision, or could not hold
 * its slot on resume. The Page reports its current state instead.
 */
export const isSuperseded = (
  state: RecordedLifecycleState,
  event: { replayOnly?: true; expected?: number },
): boolean =>
  event.replayOnly === true || (event.expected !== undefined && event.expected !== state.revision);

/**
 * Who may act on a record at all, before the request's own guards.
 */
function admit(state: PageLifecycleState, event: LifecycleRequestEvent): LifecycleStep | undefined {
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

/**
 * Shared head of trash and restore: replay, deletion, the revision fence.
 */
function settledRequest(
  state: PageLifecycleState,
  event: TrashEvent | RestoreEvent,
): LifecycleStep | undefined {
  const refusal = admit(state, event);
  if (refusal) return refusal;
  const recordedState = state as RecordedLifecycleState;
  if (event.key === "recorded")
    return reject(state, "replayed", {
      response: receiptReply("recorded", event.recorded, recordedState),
    });
  if (DELETED.has(state.name)) return reject(state, "page_not_found", { response: NOT_FOUND });
  if (isSuperseded(recordedState, event))
    return reject(state, "superseded", { response: supersededReply(recordedState) });
  return undefined;
}

function trash(state: PageLifecycleState, event: TrashEvent): LifecycleStep {
  if (event.children) return reject(state, "page_has_children", { response: HAS_CHILDREN });
  const refusal = settledRequest(state, event);
  if (refusal) return refusal;

  const trashed: ReceiptSummary = { state: "trashed" };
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
  const recordedState = state as RecordedLifecycleState;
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

function restore(state: PageLifecycleState, event: RestoreEvent): LifecycleStep {
  const refusal = settledRequest(state, event);
  if (refusal) return refusal;
  if (state.name === "active")
    return {
      state,
      effects: [put(true, false), effectOf("sync")],
      response: receiptReply("receipt", { state: "active", restored: false }, state),
    };
  const recordedState = state as RecordedLifecycleState;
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

function purgePreview(state: PageLifecycleState, event: PurgePreviewEvent): LifecycleStep {
  const refusal = admit(state, event);
  if (refusal) return refusal;
  if (DELETED.has(state.name)) return reject(state, "page_not_found", { response: NOT_FOUND });
  if (state.name !== "trashed")
    return reject(state, "page_not_in_trash", { response: NOT_IN_TRASH });
  return { state, effects: [], response: { status: 200, reply: "preview" } };
}

function purgeConfirm(state: PageLifecycleState, event: PurgeConfirmEvent): LifecycleStep {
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
      response: receiptReply("recorded", event.recorded, state as RecordedLifecycleState),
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

/**
 * The owner's Catalog holds a permanent-deletion tombstone: a build without
 * Trash deleted the document but left a trashed record.
 */
function tombstone(state: PageLifecycleState): LifecycleStep {
  const answer = (name: "missing" | DurablePageState): StateLifecycleResponse => ({
    status: 200,
    reply: "state",
    state: name,
  });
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

/**
 * A cold start. The commit phase lived only in memory, so the durable record
 * and any creation intent decide the state.
 */
function boot(_state: PageLifecycleState, event: BootEvent): LifecycleStep {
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
  const intent = creation ? { intent: true as const } : {};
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

const SETTLES_TO: Record<
  PendingLifecyclePhase,
  (state: PendingLifecycleState) => { name: DurablePageState; effects: LifecycleEffect[] }
> = {
  trashing: () => ({ name: "trashed", effects: TRASH_COMMIT }),
  restoring: () => ({ name: "active", effects: RESTORE_COMMIT }),
  purging: () => ({ name: "deleted", effects: PURGE_COMMIT }),
};

/**
 * Repeat the pending commit sequence from its first step.
 */
function commitOk(state: PendingLifecycleState): LifecycleStep {
  const { name, effects } = SETTLES_TO[state.name](state);
  const next = keep(state, { name, revision: state.revision });
  return {
    state: next,
    effects,
    response: { status: 200, reply: "current", current: current(next) },
  };
}

/**
 * The repeated sequence failed; the phase stays for the next request.
 */
const commitFailed = (state: PendingLifecycleState): LifecycleStep => ({
  state,
  effects: [],
  response: SETTLING,
});

/**
 * Typed dispatch from lifecycle state + event to its transition handler.
 */
function transitionLifecycle(state: PageLifecycleState, event: PageLifecycleEvent): LifecycleStep {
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
      return commitOk(state as PendingLifecycleState);
    case "commitFailed":
      return commitFailed(state as PendingLifecycleState);
  }
}

export const pageLifecycle = defineMachine({
  ...pageLifecycleSpec,
  initial: { name: "missing" },
  transition: transitionLifecycle,
});

// ---------------------------------------------------------------------------
// Reading a host

/**
 * The commit phase each `pendingLifecycle.operation` records.
 */
export const LIFECYCLE_PHASES: Readonly<Record<LifecycleOperation, PendingLifecyclePhase>> =
  Object.freeze({
    trash_page: "trashing",
    restore_page: "restoring",
    purge_page: "purging",
  });

/**
 * A durable record as `boot` reads it.
 */
export function recordOf(metadata: LifecycleMetadata | null | undefined): RecordSummary | null {
  if (!metadata) return null;
  const state = pageState(metadata) as DurablePageState;
  return {
    state,
    revision: metadata.lifecycleRevision ?? 0,
    ...(state === "deleted" && metadata.deletion && { deletion: true as const }),
  };
}

/**
 * A host's lifecycle state from its installed record, its memory-only
 * `pendingLifecycle` and its `deletionFinished` flag. Without a record, a
 * creation intent changes nothing a request or tombstone sees; only boot
 * reads `host/creation`, so this reports missing.
 */
export function hostState({
  metadata,
  pending,
  deletionFinished,
}: {
  metadata: LifecycleMetadata | null | undefined;
  pending?: PendingLifecycleRecord | null;
  deletionFinished?: boolean;
}): PageLifecycleState {
  if (!metadata) return { name: "missing" };
  if (pending) {
    const name = LIFECYCLE_PHASES[pending.operation];
    return { name, revision: pending.record.revision };
  }
  const state = pageState(metadata) as DurablePageState;
  const revision = metadata.lifecycleRevision ?? 0;
  if (state === "deleted")
    return { name: deletionFinished || !metadata.deletion ? "deleted" : "deleting", revision };
  return { name: state, revision };
}

const INTENT_FIELDS = ["lifecycleRevision", "acl", "deleted", "trash", "purged", "deletion"];

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(obj[key])}`)
    .join(",")}}`;
};

/**
 * The revision, ACL and lifecycle fields where a creation intent disagrees
 * with the installed record. Names only, never values.
 */
export function creationIntentConflict(
  intent: LifecycleMetadata | null | undefined,
  installed: LifecycleMetadata | null | undefined,
): string[] {
  return INTENT_FIELDS.filter((field) => {
    const value = (record: LifecycleMetadata | null | undefined) =>
      field === "lifecycleRevision" ? (record?.[field] ?? 0) : record?.[field];
    return canonical(value(intent)) !== canonical(value(installed));
  });
}

/**
 * A receipt as page-lifecycle events and responses summarize it.
 */
export function summarizeReceipt(receipt: {
  superseded?: boolean;
  deleted?: boolean;
  purged?: boolean;
  state?: DurablePageState;
  restored?: boolean;
}): ReceiptSummary {
  if (receipt.superseded) return { superseded: true, state: receipt.state };
  if (receipt.deleted) return { deleted: true, ...(receipt.purged && { purged: true }) };
  if (receipt.state === "trashed") return { state: "trashed" };
  return { state: receipt.state, restored: receipt.restored === true };
}
