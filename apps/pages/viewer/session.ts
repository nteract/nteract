import type { BootPreview } from "./boot-preview.ts";
import { createLocalViewState, type LocalViewState } from "./local-view-state.ts";
import { browserSessionResponse, publicIdentity } from "./response-values.ts";
import { exceptionMessage } from "./error-message.ts";
import * as A from "@automerge/automerge";
import {
  BehaviorSubject,
  asapScheduler,
  asyncScheduler,
  distinctUntilChanged,
  filter,
  firstValueFrom,
  fromEvent,
  fromEventPattern,
  map,
  merge,
  observeOn,
  of,
  race,
  switchMap,
  take,
  timer,
} from "rxjs";
import { documentIdToBinary, treeIdForDocument } from "../shared/automerge-url.ts";
import { SyncClient } from "../sync/client.ts";
import { DocStore } from "../sync/doc-store.ts";
import { IdbByteStore } from "../sync/idb-byte-store.ts";
import { socketTransport } from "../sync/wire.ts";
import { applyComment, commentsMigrated } from "../model/comments.ts";
import { commentThreads } from "../model/comments-doc.ts";
import { createPageData, initializePage, projectPage, projectPageView } from "../model/page.ts";
import { commentDraftsMarkdown, unsentCommentsMarkdown } from "../model/markdown-export.ts";
import {
  BUILD_FEATURES,
  SCHEMA_GATE_INITIAL,
  schemaGateStep,
  schemaUnsupported,
  stampFeatures,
} from "../model/schema-features.ts";
import {
  decodeSnapshot,
  encodeSnapshot,
  readLocalPage,
  writeLocalPage,
  prepareLocalPageReload,
  listLocalRecoveries,
  retireLocalPage,
} from "./local-pages.ts";
export { listLocalPages, retireLocalPage } from "./local-pages.ts";
import { entryStanding, saveRecoveryCopy } from "./local-catalog.ts";
import { RecoveryCapture } from "./recovery-capture.ts";
import { CatchUp } from "./catch-up.ts";
import { CATCH_UP_LIMIT_MS } from "./catch-up-machine.ts";
import { BACKEND_LIMITS } from "../model/limits.ts";
import { MISSING_EDITS_MESSAGE } from "../shared/receipts.ts";
import { admissionCloseOutcome } from "../shared/admission.ts";
import { isTransientFailure, isUnansweredFailure, request } from "./request.ts";
import { connectUrl, requestConnect } from "./early-session.ts";
import { PAGE_RECONNECTING, SAVE_UNCONFIRMED } from "./alerts.ts";
import { monotonicNow } from "./monotonic.ts";
import { activitySnapshot, actorIdOf, agentDisplayName, presenceLabel } from "./activity.ts";
import { COMMENT_ACTIVITY, validatePeerCommentTyping } from "../model/comment-activity.ts";
import { Store } from "./store.ts";
import { OutboundSync } from "./outbound-sync.ts";
import { REJECT, isLive, pauseOf, retirementOf, viewerSessionMachine } from "./session-machine.ts";
import {
  OUTAGE_ATTEMPTS,
  OUTAGE_MS,
  PARK_AFTER_MS,
  backoffStep,
  reconnectDelay,
  viewerReconnectMachine,
} from "./reconnect-machine.ts";
import { commentsOpenMachine } from "./comments-open-machine.ts";
import { HostDocReplica } from "./host-doc-replica.ts";
import { connectionAccess, pageSyncAddress, socketOpened } from "./page-connection.ts";
export { pageSyncAddress } from "./page-connection.ts";
import { PageSourceStore } from "./page-source-store.ts";
import {
  derivedDocumentId,
  sourcesDocUuid,
  stateDocUuid,
  viewDocumentId as deriveViewDocumentId,
} from "../shared/document-ids.ts";
import { TableReplicas } from "./table-replicas.ts";
import { liveTableSources } from "./table-source.ts";
import { VIEW_CLOSE_DELAY_MS, ViewReplicas } from "./view-replicas.ts";
import { fullStatus, overlayStatus, viewerSyncStatusMachine } from "./sync-status-machine.ts";
import { FORMAT_GATE_INITIAL, PAGE_FORMAT_UNSUPPORTED, formatGateStep } from "./format-gate.ts";
import { validNonce } from "../model/nonce.ts";
import {
  acknowledgedHeads,
  afterAcknowledgement,
  emptyLocalEdits,
  hasUnconfirmedLocalEdits,
  readLocalEdits,
  retireReplica,
  withActor,
} from "./local-edits.ts";
export { request, tool } from "./request.ts";

import type { SchedulerLike, Subscription } from "rxjs";
import type {
  ClientHandle,
  ClientDoc,
  ClientHandleEventMap,
  SyncRefusalEvent,
} from "../sync/client.ts";
import type { LocalAccessRecord, LocalCatalogRecord, LocalGrantRef } from "./local-catalog.ts";
import type { LocalEdits } from "./local-edits.ts";

import type { ActivitySnapshot, PeerActivityRecord } from "./activity.ts";
import type { ViewerSessionEvent, ViewerSessionEffect } from "./session-machine.ts";
import type { StatusPresentation } from "./sync-status-machine.ts";

type Admission = NonNullable<ReturnType<typeof admissionCloseOutcome>> & { reason?: string };
type AdmissionInfo = { code?: string; retry?: string; reason?: string };
type CopyProjection = { title: string; markdown: string } & (
  | { heads: A.Heads | undefined; comment_heads?: A.Heads | undefined; degraded?: never }
  | { heads?: never; comment_heads?: never; degraded: true }
);
type ProjectionBytes = { snapshot?: string; comments_snapshot?: string };
type ReadDraft = import("../model/markdown-export.ts").CommentDraftRecord;
type SessionDoc = import("../types/pages.d.ts").PageDoc;
type DispatchResult = ReturnType<typeof viewerSessionMachine.step> & {
  done?: Promise<void | PageSession>;
};
function present<T>(value: T | undefined | null, name: string): T {
  if (value == null) throw Error(`Page session has no ${name}`);
  return value;
}
function failureInfo(value: unknown) {
  const record = plainObject(value) ? value : {};
  const admit = plainObject(record.admission) ? record.admission : undefined;
  return {
    message: typeof record.message === "string" ? record.message : String(value),
    code: typeof record.code === "string" ? record.code : undefined,
    document: typeof record.document === "string" ? record.document : undefined,
    status: typeof record.status === "number" ? record.status : undefined,
    retryAfterMs: typeof record.retryAfterMs === "number" ? record.retryAfterMs : undefined,
    admission: admit && {
      code: typeof admit.code === "string" ? admit.code : undefined,
      retry: typeof admit.retry === "string" ? admit.retry : undefined,
      reason: typeof admit.reason === "string" ? admit.reason : undefined,
    },
  };
}
function revisionedAccess(access: LocalAccessRecord | undefined) {
  if (!access || typeof access.revision !== "number") throw Error("Invalid Page access revision");
  return access as LocalAccessRecord & { revision: number };
}
function storedHeads(value: unknown): string[] {
  return Array.isArray(value) && value.every((head: unknown) => typeof head === "string")
    ? value
    : [];
}
function draftRecord(value: unknown): value is ReadDraft {
  return (
    plainObject(value) &&
    (value.body === undefined || typeof value.body === "string") &&
    (value.quote == null || typeof value.quote === "string") &&
    (value.spans === undefined || Array.isArray(value.spans)) &&
    (value.thread_id == null || typeof value.thread_id === "string") &&
    (value.message_id == null || typeof value.message_id === "string") &&
    (value.kind === undefined || typeof value.kind === "string")
  );
}

type Draft = {
  kind: string;
  body: string;
  quote?: string;
  thread_id?: string;
  message_id?: string;
};
type Recovery = {
  title: string;
  markdown: string;
  page_id: string;
  heads: string[];
  snapshot?: string;
  document_id?: string;
  comments_document_id?: string;
  comments_snapshot?: string;
  comment_heads?: string[];
  comment_drafts?: unknown[];
  unarchived?: boolean;
};
type ActorProfile = { principal: string; displayName: string; driver: string };
type ToolIdentity = Partial<ActorProfile> & {
  actor?: string | { id?: string } | null;
  agent?: string | null;
  session?: string | null;
};
function profileFields(value: unknown): value is ToolIdentity {
  return (
    plainObject(value) &&
    ["principal", "displayName", "driver", "agent", "session"].every(
      (key) =>
        value[key] === undefined ||
        typeof value[key] === "string" ||
        ((key === "agent" || key === "session") && value[key] === null),
    ) &&
    (value.actor === undefined ||
      value.actor === null ||
      typeof value.actor === "string" ||
      plainObject(value.actor))
  );
}
type ToolHint = { heads: string[]; identity?: ToolIdentity };
type Authentication = Pick<
  import("./browser-session.ts").BrowserSessionValue,
  "identity" | "canWrite"
>;
type OpeningPreview = { boot: BootPreview; signal: AbortSignal };
type SessionOptions = {
  preview?: OpeningPreview;
  discovery?: import("./early-session.ts").EarlySlots;
  projectId?: string | null;
  authentication?: Authentication | null;
  refreshSession?: () => Promise<Authentication | undefined>;
  scheduler?: SchedulerLike;
  random?: () => number;
  now?: () => number;
  buildFeatures?: readonly string[];
  viewDocumentId?: typeof deriveViewDocumentId;
};
type Connection = {
  view_snapshots?: import("../shared/view-snapshot.ts").ViewSnapshots;
  access: LocalAccessRecord;
  documentId: string | undefined;
  commentsDocumentId: string | undefined;
  serverSenderId: string;
  identity: NonNullable<Authentication["identity"]>;
  recovery: { code: string; message: string } | undefined;
  trash?: unknown;
  documents: Record<string, unknown> | undefined;
  peerProfiles: Record<string, Partial<ActorProfile>>;
  activity?: unknown;
  actorProfiles?: unknown;
  attestedChanges?: unknown;
};
// /api/connect publishes a public identity, not the account's server credential.
// Discovery may omit document IDs on an older host. Require the ID at lookup.
function connectionResponse(
  value: Record<string, unknown>,
  identity: Connection["identity"],
  access: LocalAccessRecord,
): Connection {
  if (typeof value.serverSenderId !== "string") throw Error("Missing host sender ID");
  const recovery = value.recovery;
  return {
    ...value,
    identity,
    access,
    serverSenderId: value.serverSenderId,
    documentId: typeof value.documentId === "string" ? value.documentId : undefined,
    commentsDocumentId:
      typeof value.commentsDocumentId === "string" ? value.commentsDocumentId : undefined,
    documents: plainObject(value.documents) ? value.documents : undefined,
    recovery:
      plainObject(recovery) &&
      typeof recovery.code === "string" &&
      typeof recovery.message === "string"
        ? { code: recovery.code, message: recovery.message }
        : undefined,
    peerProfiles: Object.fromEntries(
      Object.entries(plainObject(value.peerProfiles) ? value.peerProfiles : {}).filter(
        (entry): entry is [string, Partial<ActorProfile>] => profileFields(entry[1]),
      ),
    ),
  };
}

type ReceiptState = {
  revision: number | undefined;
  heads: string[];
  commentHeads: string[];
  blocked: boolean;
  problem: string;
  outage?: boolean;
  localOnly?: boolean;
};
type ChangeEvent = ClientHandleEventMap["change"] & { remote: boolean };
type Rekey = { access: LocalAccessRecord & { revision: number }; key: string };
type LifecycleListener = [EventTarget, string, () => void];
type Timer = ReturnType<typeof setTimeout>;

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const ownerAccess = () => ({
  role: "owner",
  revision: 0,
  generation: 0,
  canRead: true,
  canWrite: true,
  canComment: true,
  canManageAccess: true,
  canDelete: true,
});
/** The replica for an access fact: writer (edits the Page and comments),
 * commenter (comments only) or reader. */
const replicaKey = (access: LocalAccessRecord | null | undefined, credentialCanWrite?: boolean) =>
  `${access?.generation ?? 0}:${
    credentialCanWrite && access?.canWrite
      ? "writer"
      : credentialCanWrite && access?.canComment
        ? "commenter"
        : "reader"
  }`;
// A trashed Page previews on a reader replica. Restore reloads onto the
// writer replica and never promotes preview history.
const READER_REPLICA = ":reader";
const accessFailure = () =>
  Object.assign(Error("Page access changed; reload its current version"), {
    code: "PAGE_ACCESS_CHANGED",
    status: 409,
  });
/** Which host refusal retires this account's local copy: `access` for
 * `page_access_denied` (access removed, or a Page missing to this account,
 * purged included), `deleted` for `page_deleted`. Anything else, a transient
 * failure included, leaves the copy where it is. */
export function refusalOf(error: unknown) {
  const refusal = classifyRefusal(error);
  return refusal === "deleted" || refusal === "access" ? refusal : undefined;
}
/** One host refusal, classified once for every path that can see it:
 * discovery, reconnect, open and receipts.
 * - `deleted`: page_deleted, a 404. markDeleted retires the copy.
 * - `access`: page_access_denied (access removed, or a Page missing to this
 *   account, purged included). revoke retires and hides the copy.
 * - `trash`: page_trashed. The Trash notice; the copy stays for restore.
 * - `denied`: any other 403. Paused; the copy stays, since the host didn't
 *   say why.
 * Anything else, a 404 without page_deleted included, is not a refusal. */
export function classifyRefusal(value: unknown) {
  const error = plainObject(value) ? value : undefined;
  if (error?.status === 404) return error.code === "page_deleted" ? "deleted" : undefined;
  if (error?.status !== 403) return undefined;
  if (error.code === "page_access_denied") return "access";
  if (error.code === "page_trashed") return "trash";
  return "denied";
}
// 409s that retrying can't fix: this build lacks a feature the Page uses, the
// host can't read a draft an earlier build saved, or the Page is stored in a
// format the host doesn't open.
const UNRETRYABLE_CODES = new Set([
  "unsupported_schema_feature",
  "stored_form_unsupported",
  "document_format_unsupported",
]);
export { PAGE_FORMAT_UNSUPPORTED };
/** Shown when the host refuses to register a draft an earlier version of
 * Pages saved in a form this build doesn't read. */
export const DRAFT_FORM_UNSUPPORTED =
  "This Page was drafted with an earlier version of Pages and can't be saved to your account. Its local copy stays on this device: copy its content into a new Page, or reload.";
/** The person-facing stop for a registration the host refused as a stored
 * form it can't read, or undefined for any other error. Retrying would send
 * the same saved bytes, so the draft stays local. */
function draftUnreadable(value: unknown) {
  const error = plainObject(value) ? value : undefined;
  if (error?.status !== 409 || error.code !== "stored_form_unsupported") return undefined;
  return Object.assign(Error(DRAFT_FORM_UNSUPPORTED), {
    status: 409,
    code: error.code,
    cause: error,
  });
}
/** Whether the host can no longer answer this saved registration: its
 * receipt is gone and the Page is already recorded, or it refuses the saved
 * nonce's form. Either way the draft reconciles the Page before it registers
 * under a fresh nonce. */
const registrationUnanswerable = (error: unknown) =>
  plainObject(error) &&
  ((error.status === 409 && error.code === "creation_conflict") ||
    (error.status === 400 && error.code === "invalid_nonce"));
/** Whether a failed connection attempt retries on the reconnect backoff. It
 * runs after attemptConnection has handled classifyRefusal, a 401, and the
 * admission's own stop, so it decides what remains.
 * Stops, until Retry, an `online` event, sign-in or a reload:
 * - a 401 or 403 (sign-in, or a refused signing key over HTTP),
 * - an admission close that says stop,
 * - a 409 in UNRETRYABLE_CODES.
 * Everything else retries: no status, a 5xx, and any other 4xx. A 404
 * without page_deleted, 408, 409, 425 or 429 is a host that may answer
 * differently in a moment, a deploy cutover included. */
export function connectionFailureRetries(value: unknown) {
  const error = plainObject(value) ? value : undefined;
  if (error?.status === 401 || error?.status === 403) return false;
  if (error?.code === "SIGNING_KEY_REFUSED") return false;
  if (error?.status === 409 && typeof error.code === "string" && UNRETRYABLE_CODES.has(error.code))
    return false;
  return true;
}
export const ACCESS_REVOKED = "You no longer have access to this Page.";
export const TRASHED_COPY =
  "This Page is in its owner's Trash. Your local copy is kept on this device.";
export const DENIED_COPY =
  "You no longer have access to this Page. Your local copy is kept on this device.";
export const PAGE_DELETED = "This Page was deleted.";
/** Shown once when a local copy saved by an earlier build had no checkpoint
 * this build can read: it was discarded and the Page opened from the host. */
export const LOCAL_COPY_DISCARDED =
  "This Page's local copy couldn't be read, so it was reopened from the server.";
/** A local record's checkpoint, loaded, or undefined when it has none this
 * build can read. The caller frees it. */
function readable(record: LocalCatalogRecord) {
  if (typeof record.snapshot !== "string" || typeof record.document_id !== "string") return;
  try {
    return A.load<SessionDoc>(decodeSnapshot(record.snapshot));
  } catch {
    return undefined;
  }
}
/** Stands in for the Markdown of a copy that couldn't be projected. */
export const MARKDOWN_UNAVAILABLE =
  "This copy couldn't be shown as Markdown. Its Automerge snapshots are in this download.";
/** One comment draft's identity, for merging drafts read at different times. */
const draftKey = (draft: Draft) =>
  JSON.stringify([
    draft.kind,
    draft.body,
    draft.quote ?? null,
    draft.thread_id ?? null,
    draft.message_id ?? null,
  ]);
/** A document's heads, or undefined when it can't report them. */
const headsOf = (doc: ClientDoc) => {
  try {
    return A.getHeads(doc);
  } catch {
    return undefined;
  }
};
/** A recovery record's raw copy, as it was archived. */
const recordBytes = (record: LocalCatalogRecord) => ({
  document_id: record.document_id,
  heads: record.heads,
  comment_heads: record.comment_heads,
  snapshot: record.snapshot,
  ...(record.comments_snapshot && {
    comments_snapshot: record.comments_snapshot,
    ...(record.comments_document_id && {
      comments_document_id: record.comments_document_id,
    }),
  }),
});
// A socket that closes sooner never proved admission, so it must not reset
// reconnect backoff, and an admission close code on it counts as a refusal.
export const STABLE_CONNECTION_MS = 15_000;
// A Page being left keeps syncing this long for its receipt before closing.
export const CLOSE_DRAIN_MS = 10_000;
// Status ids (STATUS_IDS in sync-status-machine.ts) in which a Page being
// left may still save. These read ids, never labels.
const DRAINING_STATES = new Set(["connecting", "reconnecting", "syncing", "saving"]);
const STALLED_STATES = new Set(["unsaved", "offline", "saved-locally"]);
/** A status id as the reload gate reads it. */
export const saveStateOf = (id: string) =>
  id === "local-failed" ? "failed" : STALLED_STATES.has(id) ? "stalled" : "saving";
/** Settles once every promise has settled, then rejects with the first
 * failure. Later work never starts before earlier work finishes. */
const allSettledThen = (...promises: unknown[]) =>
  Promise.allSettled(promises).then((results) => {
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  });
/** Whether a Page being left may still save with this status id. */
export const drainingStatus = (id: string) => DRAINING_STATES.has(id);
const SIGNING_KEY_REFUSED =
  "Pages couldn’t verify this tab. Retry, or open this Page in a new tab.";
const SYNC_PAUSED = "Sync paused. Choose Retry to reconnect.";
/** Whether an admission close counts toward pausing sync. A
 * `temporarily_unavailable` close says the host is briefly busy (a handshake
 * deadline, a full socket quota, a storage stall), so it takes the backoff
 * like a dropped socket and retries at the capped step for as long as it
 * lasts. Every other admission code is the host deciding against this
 * connection, and repeating it pauses. */
export const countsAsRefusal = (admission?: AdmissionInfo) =>
  !!admission && admission.code !== "temporarily_unavailable";
const isBusyClose = (admission?: AdmissionInfo) =>
  admission?.code === "temporarily_unavailable" && admission.reason !== "project_lease_expired";
// Receipt retries after a failure the host may fix (409 missing edits, 500).
const RECEIPT_RETRY_DELAYS = [500, 1000, 2000];
/** The wait before receipt retry `attempt`, or undefined once the retries are
 * spent. A transient failure retries on the reconnect backoff until the
 * failure that reports an outage, so a host restart never spends them. */
const receiptRetryDelay = (attempt: number, transient: boolean) =>
  transient
    ? attempt < OUTAGE_ATTEMPTS - 1
      ? backoffStep(attempt)
      : undefined
    : RECEIPT_RETRY_DELAYS[attempt];
/** What a person can do about an admission `stop`. A build the host no longer
 * accepts reloads into one it does; a Page stored in a format the host
 * doesn't open can only be deleted; any other stop is a refused tab key. */
const stopMessage = (admission?: AdmissionInfo) =>
  admission?.code === "schema_unsupported"
    ? schemaUnsupported([]).message
    : admission?.code === "document_format_unsupported"
      ? PAGE_FORMAT_UNSUPPORTED
      : SIGNING_KEY_REFUSED;
// Not retryable by openPageWithRetry: this tab cannot succeed as it is.
export const signingKeyRefused = (admission?: AdmissionInfo, cause?: unknown) =>
  Object.assign(Error(stopMessage(admission), cause === undefined ? undefined : { cause }), {
    code: "SIGNING_KEY_REFUSED",
    admission,
  });
/** `fresh` starts a new replica instead of reopening this tab's. The
 * `pages-native:` names predate plain sync; they stay so open tabs keep their
 * replica. */
async function exclusiveIdentity(scope: string, { fresh = false } = {}) {
  const key = `pages-native:${scope}`;
  let seed =
    (!fresh && sessionStorage.getItem(key)) || hex(crypto.getRandomValues(new Uint8Array(32)));
  let release = () => {};
  if (navigator.locks) {
    for (;;) {
      let ready!: (acquired: boolean) => void;
      const acquired = new Promise<boolean>((resolve) => (ready = resolve));
      void navigator.locks.request(`pages-native:${seed}`, { ifAvailable: true }, (lock) => {
        ready(!!lock);
        return lock ? new Promise<void>((resolve) => (release = resolve)) : undefined;
      });
      if (await acquired) break;
      // Duplicated tabs inherit sessionStorage; give each backend exclusive
      // ownership rather than concurrently opening one database.
      seed = hex(crypto.getRandomValues(new Uint8Array(32)));
    }
  } else seed = hex(crypto.getRandomValues(new Uint8Array(32)));
  sessionStorage.setItem(key, seed);
  return { seed, release, reloadRecovery: !!navigator.locks };
}
const ACTOR_ID = /^[0-9a-f]{1,128}$/;
const MAX_ACTOR_PROFILES = 1024;
const CHANGE_HASH = /^[0-9a-f]{64}$/;
const validHeads = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((head: unknown) => typeof head === "string" && CHANGE_HASH.test(head));
const MAX_ATTESTED_CHANGES = 4096;
const PREVIEW_HANDOFF_LIMIT_MS = 1500;
const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** A host actor profile, null for a removal, or undefined when malformed. */
function actorProfile(value: unknown) {
  if (value === null) return null;
  if (!plainObject(value)) return undefined;
  const { principal, displayName, driver } = value;
  if (
    typeof principal !== "string" ||
    principal.length > 256 ||
    typeof displayName !== "string" ||
    displayName.length > 256 ||
    typeof driver !== "string" ||
    driver.length > 64
  )
    return undefined;
  return { principal, displayName, driver };
}
export class PageSession {
  declare pageId: string;
  declare projectId: string | null;
  declare discovery: SessionOptions["discovery"];
  declare buildFeatures: readonly string[];
  declare refreshSession: () => Promise<Authentication | undefined>;
  declare authentication?: Authentication | null | undefined;
  declare scheduler: SchedulerLike;
  declare random: () => number;
  declare now: () => number;
  declare recoveryCapture: RecoveryCapture<
    ReturnType<PageSession["captureRecoveryCopy"]>,
    LocalCatalogRecord
  >;
  declare outbound: OutboundSync;
  declare catchUp: CatchUp;
  declare repo?: SyncClient | undefined;
  declare backend?: SyncClient | undefined;
  declare storage?: IdbByteStore | undefined;
  declare local?: Awaited<ReturnType<typeof exclusiveIdentity>> | undefined;
  declare handle?: ClientHandle;
  declare commentsHandle?: ClientHandle | undefined;
  declare commentsFound?: ClientHandle | undefined;
  declare pendingComments?: ClientHandle | undefined;
  declare commentsLookup?: AbortController | undefined;
  declare connecting?: Promise<void> | undefined;
  declare localPage?: LocalCatalogRecord | null;
  declare identity?: NonNullable<Authentication["identity"]>;
  declare access?: LocalAccessRecord | undefined;
  declare connection?: Connection;
  declare refusal?: AdmissionInfo;
  declare skipCloseCheckpoint?: boolean;
  declare receiptState?: ReceiptState;
  declare leaveRecord?: { saved: boolean; title?: string; recovery?: Recovery };
  declare unarchivedCopy?: Recovery | undefined;
  declare closedRecovery?: Recovery;
  declare writtenCheckpoint?: { snapshot: string; heads: string[] } | undefined;
  declare activeReceipt?: { state: ReceiptState; promise: Promise<void> } | undefined;
  declare retiredDrafts?: Draft[];
  declare lifecycleListeners?: LifecycleListener[] | undefined;
  declare parkCountdown?: Subscription | undefined;
  declare deferredBefore?: { doc: ClientDoc; catchUp: boolean } | null;
  declare cacheTail?: Promise<unknown>;
  declare presenceValue?: import("./wordgard-collaboration.ts").PeerSelectionPayload | null;
  declare trash?: unknown;
  declare onlineListener?: () => void;
  declare rejectLookup?: ((cause: Error) => void) | undefined;
  declare handshake?: { socket: WebSocket; abandon: (reason: string) => void } | undefined;
  declare schemaCheckpointing?: Promise<void>;
  declare activityTimer?: Timer | undefined;
  declare presenceTimer?: Timer;
  declare retryTimer?: Timer | undefined;
  declare handshakeTimer?: Timer | undefined;
  declare savedTimer?: Timer | undefined;
  declare slowSaveTimer?: Timer | undefined;
  declare receiptRetryTimer?: Timer | undefined;
  declare commentsTimer?: Timer | undefined;
  declare receiptRevision?: number;
  declare receiptRetryAttempts?: number;
  declare connectionGeneration?: number;
  declare credentialCanWrite?: boolean;
  canComment = false;
  canWrite = false;
  declare canManageAccess?: boolean;
  declare canDelete?: boolean;
  declare canRestore?: boolean;
  declare localCopyDiscarded?: boolean;
  declare retireProblem?: string | undefined;
  declare openNotice?: string;
  declare checkpointHeads?: string | undefined;
  declare commentsCheckpointHeads?: string | undefined;
  declare checkpointSnapshot?: string | undefined;
  declare commentsCheckpointSnapshot?: string | undefined;
  declare schemaCheckpoint?: import("./reload-gate-machine.ts").SchemaHoldStatus;
  declare localScope?: string;
  declare replicaKey?: string;
  // initializeLocal derives this before opening the backend or accepting a local write.
  declare replicaId: string;
  declare senderId?: string;
  declare databaseName?: string;

  refusalEvidence?: SyncRefusalEvent;
  listeners = new Set<() => void>();
  draftSources = new Set<() => Draft[] | undefined>();
  observers = new Set<(event: ChangeEvent) => void>();
  presenceObservers = new Set<() => void>();
  peers = new Map<string, PeerActivityRecord>();
  commentTypingPeers = new Map<string, import("./activity.ts").PeerCommentTypingItem>();
  agentProgress: ActivitySnapshot["progress"] = new Map();
  agentPresence: ActivitySnapshot["agents"] = new Map();
  threadActivity: ActivitySnapshot["threadActivity"] = new Map();
  commentTypingThreadId: string | null = null;
  commentTypingHeartbeatAt = -Infinity;
  activityEpoch: string | null = null;
  activityRevision = -1;
  // The clock reading at the last expiry pass, so a fade is announced once.
  activityFadedAt = -Infinity;
  presencePaused = false;
  profiles: Record<string, Partial<ActorProfile>> = {};
  actorNames = new Map<string, string>();
  // Who made a change, by hash, from the host's tool-edit hints. The host
  // writes every API agent's edits, so a change hash, not an actor, names the
  // author.
  changeIdentities = new Map<string, ToolIdentity>();
  // Who wrote a browser's changes, by Automerge actor, and which change
  // hashes the host read from their own signed commit records. A person is
  // named only for an attested hash whose actor has a profile. Only the
  // host's connect response and its actor-profiles messages fill these maps.
  actorProfiles = new Map<string, ActorProfile>();
  attestedChanges = new Map<string, string>();
  toolHints: ToolHint[] = [];
  composing = 0;
  localDepth = 0;
  status = "Connecting";
  statusId = "connecting";
  // How `status` is drawn (STATUS_KEYS in sync-status-machine.ts). Set only
  // with `status`, through showStatus.
  statusKey = "connecting";
  // The current status is a stalled receipt that Retry can move.
  statusRetry = false;
  problem = "";
  // Why the last write to this browser's store failed; empty once one
  // succeeds. It shows as `problem` in front of any sync problem.
  localProblem = "";
  // Why the last connection attempt failed, when the person should see it.
  // It shows as `problem` unless a local save failure is in front of it.
  connectionProblem = "";
  // The last connection attempt went unanswered (isUnansweredFailure). The
  // status says Offline while retries continue; no banner until the reconnect
  // machine reports an outage. A connection admitted later clears it.
  unreachable = false;
  // When the current run of transient receipt failures began, on this.now's
  // monotonic clock, or null. It spans receipt revisions, so edits made during an outage don't
  // restart the quiet window; only a successful receipt ends the run.
  receiptOutageSince: number | null = null;
  savedHeads: string[] = [];
  // The comments document's heads the host last acknowledged.
  savedCommentHeads: string[] = [];
  authProblem = "";
  accessProblem = "";
  sockets = new Set<WebSocket>();
  socketOutcomes = new WeakMap<WebSocket, Admission>();
  socketAdmittedAt = new WeakMap<WebSocket, number>();
  // Reasons edits are held while the session keeps syncing: the reload gate's
  // "reload" and the build floor's "protocol". They are not lifecycle phases.
  editPauses = new Set<string>();
  /** Per-document schema gates (schemaGateStep in model/schema-features.ts):
   * the Page's stamp gates both content and comments; the comments document's
   * stamp gates only comments so an unsupported comments feature never locks
   * out Page editing. `schemaGate` combines both for the reload notice and
   * reload checkpoint hold. Stamps only grow, so neither gate reopens. */
  pageSchemaGate = SCHEMA_GATE_INITIAL;
  commentsSchemaGate = SCHEMA_GATE_INITIAL;
  schemaGate = SCHEMA_GATE_INITIAL;
  /** The format gate (format-gate.ts): `stopped` once the host refuses the
   * Page's stored document format. The Page can never save from this build,
   * so content, title and comments are read-only; Trash and delete, which
   * run from the host record, are unaffected. */
  formatGate = FORMAT_GATE_INITIAL;
  /** The session's phase (see session-machine.ts). Every lifecycle flag
   * below derives from it, and effects run from its transitions. */
  phase$ = new Store(viewerSessionMachine.initial);
  /** Automatic reconnects (see reconnect-machine.ts): a deadline on each
   * socket's open, backoff, a refusal that stops sync, or a pause after
   * repeated admission refusals. `retryTimer` is pending exactly while it is
   * `waiting`; `handshakeTimer` and `handshake` (the socket whose handshake
   * is pending, with the function that abandons it) exactly while it is
   * `handshaking`. `parked` holds no socket: the tab stayed hidden for
   * PARK_AFTER_MS with every edit acknowledged (watchPageLifecycle). */
  reconnect$ = new Store(viewerReconnectMachine.initial);
  // Opening the comments document (comments-open-machine.ts).
  commentsOpen$ = new Store(commentsOpenMachine.initial);
  /** The Page's sources document on this replica, read-only
   * (host-doc-replica.ts). It isn't part of the checkpoint or the recovery
   * archive: the host holds all of it, and this replica never changes it. */
  sources;
  viewState;
  /** Tab-local view-state overlay used when this reader cannot write `pages.state`. */
  localViewState: LocalViewState;
  /** The Page's source store over `sources`, once something reads it. */
  sourceStore?: PageSourceStore;
  /** The Page's view documents on this replica, read-only
   * (view-replicas.ts). Like `sources`, they are the host's alone. */
  views;
  /** The Page's live tables (table-replicas.ts). */
  tables;
  /** What the status line says about receipts and the connection (see
   * sync-status-machine.ts). `status` renders it with the phase's pauses. */
  sync$ = new Store(viewerSyncStatusMachine.initial);
  // The close's work: checkpoint, release, and a late deletion's forget. It
  // can grow while it runs, so only closeSettled() waits on it.
  #closing?: Promise<void | PageSession>;
  #released?: Promise<void>;
  /** Advances when this session's local copy stops being its own: a
   * retirement starts, or the replica is released or replaced. */
  #localEpoch = 0;
  /** A fence for one local write that spans awaits. The returned check
   * passes while the replica, its backend and its copy are still this
   * session's: no retirement, release or replacement since. */
  #localFence() {
    const epoch = this.#localEpoch;
    const backend = this.backend;
    return () => epoch === this.#localEpoch && backend === this.backend && !this.hidden;
  }
  /** Whether the stored entry still holds `grant`'s copy (entryStanding):
   * read now, after every earlier await. */
  async #storedStanding(grant: LocalGrantRef) {
    const stored = await readLocalPage(this.identity, this.pageId, {
      markers: true,
    }).catch(() => undefined);
    return entryStanding(stored, grant);
  }
  #archiving?: Promise<void | PageSession>;
  static async open(pageId: string, options?: SessionOptions) {
    const session = new PageSession(pageId, options);
    try {
      await session.start();
      if (options?.preview) {
        const waiting = session.waitForPreview(options.preview);
        if (waiting) await waiting;
      }
      return session;
    } catch (cause) {
      // close() invalidates the session immediately, but draining replica I/O
      // can outlast a failed lookup. Surface the opening error while cleanup
      // keeps ownership of the replica and its identity lock until it has
      // finished. Automatic retries must await this drain rather than treating
      // its held lock as another tab and rotating the replica's storage.
      const error = cause instanceof Error ? cause : Error(String(cause));
      const cleanupPromise = session.close();
      Object.assign(error, { cleanupPromise });
      void cleanupPromise.catch(() => {});
      throw error;
    }
  }
  /** Keep a newer read-only preview on screen while a clean checkpoint
   * catches up. Never wait for a preview to arrive or cover a local draft.
   * The existing preview, session and sync machines own eligibility. */
  waitForPreview({ boot, signal }: OpeningPreview) {
    const visible = () => boot.visible(this.projectId ?? this.pageId, this.identity?.principal);
    const preview = visible();
    const heads = preview?.heads;
    if (
      !preview ||
      !validHeads(heads) ||
      !this.handle ||
      preview.documentId !== this.handle.documentId
    )
      return;
    const ready = () => {
      const sync = this.sync$.snapshot();
      return (
        signal.aborted ||
        visible() !== preview ||
        this.phase$.snapshot().name !== "open" ||
        sync.pending ||
        sync.link === "offline" ||
        sync.link === "reconnecting" ||
        !this.doc ||
        A.hasHeads(this.doc, heads)
      );
    };
    if (ready()) return;

    // A stalled socket must still let someone use their local copy. This
    // deadline releases the editor without acknowledging any changes.
    const changes = merge(
      boot.store.state$,
      this.phase$.state$,
      this.sync$.state$,
      fromEvent(signal, "abort"),
      fromEventPattern(
        (handler) => this.subscribe(handler),
        (_, unsubscribe) => unsubscribe(),
      ),
    );
    return firstValueFrom(
      race(changes.pipe(filter(ready)), timer(PREVIEW_HANDOFF_LIMIT_MS, this.scheduler)),
    );
  }
  static async create({ title = "Untitled" } = {}, options: SessionOptions = {}) {
    const session = new PageSession(crypto.randomUUID(), options);
    try {
      await session.start({ title });
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
  constructor(
    pageId: string,
    {
      projectId = null,
      discovery,
      refreshSession = () => request("/api/auth/session").then(browserSessionResponse),
      authentication,
      scheduler = asyncScheduler,
      random = Math.random,
      now = monotonicNow,
      buildFeatures = BUILD_FEATURES,
      viewDocumentId = deriveViewDocumentId,
    }: SessionOptions = {},
  ) {
    this.pageId = pageId;
    this.projectId = projectId;
    this.discovery = discovery;
    // The schema features this viewer can edit. Tests inject their own.
    this.buildFeatures = buildFeatures;
    this.refreshSession = refreshSession;
    this.authentication = authentication;
    this.scheduler = scheduler;
    this.random = random;
    // The monotonic clock (monotonic.ts) every elapsed-time rule here reads:
    // receipt outages, reconnect stability, and presence and agent-progress
    // lifetimes. Readers of `peers` and `agentProgress` use it too.
    this.now = now;
    // How the sources and view replicas reach the repo.
    const lookups: import("./host-doc-replica.ts").HostDocReplicaOptions = {
      find: (id, options) => present(this.repo, "replica").find(id, options),
      // Whether an ask may look a document up on a connection now.
      linked: () => this.lookupsOpen,
      // Whether an ask with no connection may read this tab's stored copy:
      // the Page is shown and open from this replica's database.
      stored: () => !this.hidden && !!this.backend && !!this.handle,
      scheduler,
    };
    this.sources = new HostDocReplica({
      ...lookups,
      derive: async () => derivedDocumentId(await sourcesDocUuid(pageId)),
    });
    this.viewState = new HostDocReplica({
      ...lookups,
      derive: async () => derivedDocumentId(await stateDocUuid(pageId)),
      onAckedChange: () => {
        if (!this.viewState.hasUnacked()) {
          this.#clearStateRetry();
          this.#stateReappliedFrontier = null;
        }
        this.emit();
      },
    });
    this.localViewState = createLocalViewState(this.viewState.doc$);
    this.views = new ViewReplicas({
      ...lookups,
      pageId,
      viewDocumentId,
      closeDelay: VIEW_CLOSE_DELAY_MS,
    });
    this.tables = new TableReplicas({ pageId, scheduler });
    this.recoveryCapture = new RecoveryCapture({
      capture: (id) => this.captureRecoveryCopy(id),
      persist: (copy) => saveRecoveryCopy({ principal: copy.principal }, copy),
      changed: () => this.emit(),
    });
    // When local edits and the caret go out (outbound-sync-machine.ts): a
    // run of keystrokes shares one sync round instead of one each.
    // Every backend this session opens schedules its local rounds here.
    this.outbound = new OutboundSync({
      scheduler,
      onError: (error) => {
        this.problem = exceptionMessage(error);
        this.emit();
      },
    });
    // Whether the status says "Catching up…" after a socket is admitted
    // (catch-up-machine.ts). Only the host's frontier answers and remote
    // changes feed it, so this person's own typing never shows it.
    this.catchUp = new CatchUp({
      scheduler,
      holds: (frontier) => this.holdsFrontier(frontier),
      onTimeout: (attempt) =>
        console.info(
          `Pages: catch-up on socket ${attempt} wasn't confirmed within ${CATCH_UP_LIMIT_MS / 1000} s; the label stopped showing.`,
        ),
      onChange: () => {
        if (!this.alive || !this.handle) return;
        this.renderStatus();
        this.emit();
      },
    });
  }
  // The shell stays outside the editor bundle. Render only when the
  // owner explicitly chooses the Page itself as a link cover.
  previewScreen = async (signal: AbortSignal) => {
    const { previewScreen } = await import("./card-shell.ts");
    signal.throwIfAborted();
    return previewScreen(this, signal);
  };

  get doc() {
    // The session installs its Page handle after creating the Page or discovering its ID.
    return this.handle?.doc() as A.Doc<SessionDoc> | undefined;
  }
  /** The Page's comments document (model/comments-doc.ts), once open. */
  get commentsDoc() {
    return this.commentsHandle?.doc();
  }
  /** The comments document readers use, once the Page carries the
   * `comments-doc` stamp. A Page without it shows no comments and takes none:
   * its comments are in a form this build doesn't read. */
  get commentsView() {
    const doc = this.doc;
    return doc && commentsMigrated(doc) ? this.commentsDoc : undefined;
  }
  /** Every thread as stored, by id. A hidden Page shows none. */
  get commentThreads() {
    const comments = this.hidden ? undefined : this.commentsView;
    return comments ? commentThreads(comments) : {};
  }
  /** One stored message, for rich rendering, or undefined. */
  commentMessage(threadId: string, messageId: string) {
    const thread = Object.hasOwn(this.commentThreads, threadId)
      ? this.commentThreads[threadId]
      : undefined;
    return thread?.messages && Object.hasOwn(thread.messages, messageId)
      ? thread.messages[messageId]
      : undefined;
  }
  /** The Page's source store (page-source-store.ts): one per session, over
   * the sources document alone. Made on first use; released with the
   * session. */
  get pageSources() {
    // A reader waiting on a source the store doesn't hold asks for the
    // sources document. The host sends it when it creates it, so a Page's
    // first source reaches a tab that is already open.
    this.sourceStore ??= new PageSourceStore({
      pageId: this.pageId,
      doc$: this.sources.doc$,
      demand: () => this.sources.demand(),
      tables: liveTableSources(this.tables),
    });
    return this.sourceStore;
  }
  /** Whether host documents can be looked up now: the Page is open and
   * shown, and a connection is admitted. */
  get lookupsOpen() {
    return (
      !this.hidden && !!this.connection && !!this.backend && !!this.handle && this.sockets.size > 0
    );
  }
  /** Look up the sources document the current discovery names, and every
   * open view document by its derived id, after a connection was admitted.
   * A hidden Page opens nothing. */
  openSources() {
    if (this.hidden || !this.connection || !this.backend) return;
    this.sources.discovered(this.connection);
    this.viewState.discovered(this.connection, "state", "pages.state");
    this.views.connected();
    this.tables.connected();
  }

  #stateRetryTimer: Subscription | undefined;
  #stateRetryAttempts = 0;
  #stateReappliedFrontier: string | null = null;
  #hadWriteAuthority = false;
  #stateViews = new Set<import("../shared/view-state.ts").ViewStateMeta>();
  #stateWriters = new Set<{ flush: () => void; hasPending: () => boolean }>();
  #stateReapply: ((beforeDoc: ClientDoc, ackedDoc: ClientDoc) => ClientDoc | void) | undefined;

  #clearStateRetry() {
    this.#stateRetryTimer?.unsubscribe();
    this.#stateRetryTimer = undefined;
    this.#stateRetryAttempts = 0;
  }

  #hasBufferedStateWrites() {
    for (const writer of this.#stateWriters) {
      if (writer.hasPending()) return true;
    }
    return false;
  }

  #flushStateWriters() {
    for (const writer of this.#stateWriters) writer.flush();
  }

  /** Whether this editor has local `pages.state` changes not yet host-acked
   * (including edits still buffered while editing is paused for a reload). */
  hasUnsentViewState() {
    const authorized = Boolean(this.credentialCanWrite && this.access?.canWrite);
    return authorized && (this.viewState.hasUnacked() || this.#hasBufferedStateWrites());
  }

  /** Writable PlainSync handle adapter passed to mounted editor views. */
  readonly writeViewState: import("./state-writer.ts").ViewStateWriteHost = {
    doc: () =>
      this.viewState.doc as import("../shared/view-state.ts").ViewStateDocShape | undefined,
    isReady: () => this.viewState.isReady(),
    whenReady: (signal) => this.viewState.whenReady(signal),
    change: (callback) => {
      if (!this.canWrite) return null;
      const stored = this.viewState.change(
        callback as unknown as (doc: Record<string, unknown>) => void,
      );
      if (!stored) return null;
      const receipt = this.receiptState;
      Promise.resolve(stored).catch((error) => {
        if (
          !this.alive ||
          !receipt ||
          receipt !== this.receiptState ||
          receipt.revision !== this.receiptRevision
        )
          return;
        const message = error instanceof Error ? error.message : String(error);
        this.localProblem = message;
        this.problem = message;
        this.showReceiptState();
      });
      return stored;
    },
    flush: () => this.outbound.flush(),
    mountedViews: this.#stateViews,
    trackView: (view, signal) => {
      if (signal.aborted) return;
      this.#stateViews.add(view);
      signal.addEventListener("abort", () => this.#stateViews.delete(view), { once: true });
    },
    registerWriter: (writer, signal) => {
      if (signal.aborted) return;
      this.#stateWriters.add(writer);
      signal.addEventListener("abort", () => this.#stateWriters.delete(writer), { once: true });
    },
    registerReapply: (fn) => {
      this.#stateReapply = fn as (beforeDoc: ClientDoc, ackedDoc: ClientDoc) => ClientDoc | void;
    },
  };

  #handleStateRefusal(stateDocId: string, evidence: SyncRefusalEvent) {
    const backend = this.backend;
    if (!backend) return;
    // SyncClient owns dependency recovery; rolling back here would discard the
    // history being recovered.
    if (evidence.code === "missing_dependencies") return;
    if (
      evidence.code === "state_rate_limited" ||
      evidence.code === "page_recovery_blocked" ||
      evidence.code === "io"
    ) {
      const delays = [250, 500, 1000, 2000, 4000];
      const attempt = this.#stateRetryAttempts;
      if (attempt >= delays.length) return;
      this.#stateRetryAttempts = attempt + 1;
      this.#stateRetryTimer?.unsubscribe();
      this.#stateRetryTimer = timer(delays[attempt], this.scheduler).subscribe(() => {
        this.#stateRetryTimer = undefined;
        if (!this.alive || this.hidden || this.backend !== backend) return;
        void backend.synchronizeTree(stateDocId).catch(() => {});
      });
      return;
    }
    const contentRefusal =
      evidence.code === "invalid_state" ||
      evidence.code === "state_stale_view" ||
      evidence.code === "state_too_large";
    const terminalRollback =
      contentRefusal ||
      evidence.code === "history_capacity" ||
      evidence.code === "schema_unsupported" ||
      evidence.code === "unsupported_feature" ||
      evidence.code === "malformed_change" ||
      evidence.code === "actor_claimed" ||
      evidence.code === "invalid_principal" ||
      evidence.code === "merge_conflict" ||
      evidence.code === "outdated_form" ||
      evidence.code === "request_rejected" ||
      evidence.code === "host_only";
    if (!terminalRollback) return;
    this.#clearStateRetry();
    // Allow at most one reapply attempt per host-acked frontier so a stale
    // mount or unmounted consumer rule can never spin refuse -> rollback -> reapply.
    const frontier = backend.ackedHeads(stateDocId)?.join(",") ?? "";
    const allowReapply = contentRefusal && this.#stateReappliedFrontier !== frontier;
    if (allowReapply) this.#stateReappliedFrontier = frontier;
    const reapply = allowReapply ? this.#stateReapply : undefined;
    queueMicrotask(() => {
      if (!this.alive || this.backend !== backend) return;
      backend.rollbackToAcked(stateDocId, reapply ? { reapply } : undefined);
      this.emit();
    });
  }
  get alive() {
    return isLive(this.phase$.snapshot());
  }
  /** The Page is gone; its local copy is retiring or retired. */
  get deleted() {
    return retirementOf(this.phase$.snapshot()) === "deleted";
  }
  /** The host refused this account; its local copy is retiring or retired. */
  get revoked() {
    return retirementOf(this.phase$.snapshot()) === "access";
  }
  /** Deleted or revoked: nothing renders the local copy. */
  get hidden() {
    return retirementOf(this.phase$.snapshot()) !== undefined;
  }
  /** The recovery archive holds this tab's copy. */
  get recoveryArchived() {
    return this.phase$.snapshot().name === "retired";
  }
  /** The archive write failed: the copy is only in `closedRecovery`. */
  get retireFailed() {
    return this.phase$.snapshot().name === "retireFailed";
  }
  get authRequired() {
    return pauseOf(this.phase$.snapshot()).auth;
  }
  get accessDenied() {
    const phase = this.phase$.snapshot();
    // While opening, the cached access fact decides; a host answer pauses.
    if (phase.name === "opening") return this.access?.role === "none";
    if (retirementOf(phase) === "access") return true;
    const { access } = pauseOf(phase);
    return access === "access" || access === "trash";
  }
  /** A reload-required pause, or an archived replica whose replacement has
   * not installed yet: Reload current Page stays available to retry it. */
  get accessReloadRequired() {
    const phase = this.phase$.snapshot();
    return pauseOf(phase).access === "reload" || (phase.name === "closed" && !!phase.archived);
  }
  /** The receipt as the reload gate reads it: a failed local save blocks a
   * reload, a stalled save retries like the Retry button, anything else is
   * still saving. */
  get saveState() {
    return saveStateOf(this.statusId);
  }
  /** The host refused this connection for good (an admission `stop`); only
   * an explicit attempt retries. */
  get nativeRefused() {
    return this.reconnect$.snapshot().name === "refused";
  }
  /** Repeated admission refusals paused automatic reconnects. */
  get syncPaused() {
    return this.reconnect$.snapshot().name === "paused";
  }
  /** Retries scheduled since the last stable connection or resume. */
  get retryAttempts() {
    const state = this.reconnect$.snapshot();
    return state.name === "parked" ? 0 : state.attempts;
  }
  /** The tab was hidden long enough that the session closed its socket on
   * purpose; showing it reconnects. */
  get parked() {
    return this.reconnect$.snapshot().name === "parked";
  }
  /** An IndexedDB record holds every edit this replica accepted, so
   * reopening the Page imports it. An access reload wrote its own. */
  get checkpointWritten() {
    const phase = this.phase$.snapshot();
    return phase.name === "closed" && phase.checkpointWritten;
  }
  /** Step the phase machine. A rejected event changes nothing. Otherwise the
   * new phase is committed, `apply` updates what the effects and listeners
   * read, and the effects start in order. `done` settles with the last one. */
  dispatch(event: ViewerSessionEvent, apply?: () => void, context?: Rekey): DispatchResult {
    const before = this.phase$.snapshot();
    const result = viewerSessionMachine.step(before, event);
    if (result.rejected) return result;
    this.phase$.update(() => result.state);
    // A retirement ends every local write this replica had in flight.
    if (retirementOf(result.state) && !retirementOf(before)) this.#localEpoch++;
    apply?.();
    let done: Promise<void | PageSession> = Promise.resolve();
    for (const effect of result.effects) done = Promise.resolve(this.#perform(effect, context));
    done.catch(() => {});
    return { ...result, done };
  }
  #perform(effect: ViewerSessionEffect, context?: Rekey) {
    switch (effect.type) {
      case "disconnect":
        void this.disconnectSockets();
        return undefined;
      case "persistLocal":
        // Recovery stays local, even when the host no longer permits publication.
        void this.persistLocal({
          access: this.access,
          pending: this.#pendingFlag(),
        }).catch((error) => {
          // Another tab saw the host's refusal; this copy is archived too.
          if (error.code === "LOCAL_PAGE_REVOKED") return void this.revoke();
          this.localProblem = this.problem = error.message;
          this.emit();
        });
        return undefined;
      case "drain":
        return this.drainBeforeClose();
      case "checkpoint":
        return this.#checkpoint();
      case "archive":
        return (this.#archiving = this.#archive());
      case "release":
        this.#released = this.#release();
        this.#closing ??= this.#released;
        return this.#released;
      case "reopen":
        // Opening can fail while offline. A retry reuses the prepared reset
        // marker without touching the released backend or archiving again.
        // It waits for the release step, assigned once per session, not the
        // whole close: leaving during an access reload makes the close wait
        // for this open. A failed release doesn't block the open or its retry.
        return Promise.allSettled([this.#released]).then(() => this.#openReplacement());
      case "retire": {
        const retiring = this.#retire();
        // The close covers the archive from the start, so a leave or a reload
        // waits for it. One already under way settles only once both have.
        this.#closing = this.#closing ? allSettledThen(this.#closing, retiring) : retiring;
        return retiring;
      }
      case "rekey":
        return this.#rekey(present(context, "replacement grant"));
    }
    throw new Error(`unknown effect ${effect.type}`);
  }
  /** A new session for this Page and account, with this one's options. It
   * opens from the stored checkpoint. */
  #openReplacement() {
    return PageSession.open(this.pageId, {
      authentication: {
        identity: this.identity ?? null,
        canWrite: this.credentialCanWrite,
      },
      refreshSession: this.refreshSession,
      scheduler: this.scheduler,
      random: this.random,
      now: this.now,
      buildFeatures: this.buildFeatures,
    });
  }
  /** The `pending` flag a checkpoint write records, for every write but a
   * receipt's. The flag says this replica holds edits the host hasn't
   * acknowledged, the sync-status machine's `pending`: a local edit to
   * either document sets it, an acknowledgement clears it, and a remote
   * change never sets it. Once the host acknowledged the current heads the
   * flag is false. Otherwise the stored flag stands, so an earlier
   * session's unacknowledged comment keeps it until a receipt covers it.
   * `unconfirmed` adds the Page edits read from the document, for a close
   * that runs before start() seeded the machine. */
  #pendingFlag(unconfirmed = false) {
    const sync = this.sync$.snapshot();
    if (sync.name === "saved") return false;
    return sync.pending || unconfirmed || !!this.localPage?.pending;
  }
  #saved() {
    if (this.hidden) return true;
    try {
      return !this.recoveryPending && !this.hasUnsentViewState();
    } catch {
      return false;
    }
  }
  /** The drain effect. Keep syncing while a Page being left may still save:
   * until its receipt, a pause or a non-saving receipt state, or
   * CLOSE_DRAIN_MS. Offline or failed states end the wait; the final
   * checkpoint keeps the edits. */
  drainBeforeClose() {
    this.#flushStateWriters();
    const settled = () => {
      const phase = this.phase$.snapshot();
      if (phase.name !== "draining" || phase.reason) return true;
      if (this.#saved()) return true;
      // Keep draining for unacked pages.state edits even if prose/comments
      // already read "saved", as long as the link is live.
      if (this.hasUnsentViewState() && this.statusId === "saved") return false;
      return !drainingStatus(this.statusId);
    };
    const changes$ = merge(
      this.phase$.state$,
      fromEventPattern(
        (handler) => this.subscribe(handler),
        (_, unsubscribe) => unsubscribe(),
      ),
    );
    // The drain ends after the change that settled it, never inside it: a
    // pause or receipt finishes its own update before the close begins.
    return new Promise<void | PageSession>((resolve) => {
      race(changes$.pipe(filter(settled)), timer(CLOSE_DRAIN_MS, this.scheduler))
        .pipe(take(1), observeOn(asapScheduler))
        .subscribe(() => resolve(this.#drained()));
    });
  }
  #drained() {
    if (this.phase$.snapshot().name !== "draining") return this.#whenReleased();
    return this.dispatch({ type: "drained", saved: this.#saved() }, () => this.#recordLeave()).done;
  }
  /** What the reload gate keeps if the final checkpoint fails, read while the
   * document is still live: at the end of the drain, or when a close skips
   * it. */
  #recordLeave() {
    const saved = this.#saved();
    this.leaveRecord = { saved };
    if (!saved)
      try {
        this.leaveRecord.title = this.doc?.title;
        this.leaveRecord.recovery = this.exportRecovery();
      } catch {}
  }
  /** Settles once the backend is released, whichever path closed it. */
  #whenReleased() {
    return firstValueFrom(
      this.phase$.state$.pipe(
        filter(
          (phase) =>
            phase.name === "closed" ||
            phase.name === "retired" ||
            (phase.name === "retireFailed" && !phase.held),
        ),
      ),
    ).then(() => this.#released);
  }
  #stop() {
    // Anything still waiting goes out before the backend is released; a
    // store after this point starts its round at once. A retiring session
    // disconnected before its archive, so its rounds reach no host.
    this.outbound.close();
    this.catchUp.close();
    this.unwatchPageLifecycle();
    this.clearPresence();
    this.cancelReceiptRetry();
    clearTimeout(this.savedTimer);
    clearTimeout(this.slowSaveTimer);
    this.reconnect({ type: "halt" });
    clearInterval(this.presenceTimer);
    if (this.onlineListener) globalThis.removeEventListener?.("online", this.onlineListener);
  }
  async #checkpoint() {
    this.#stop();
    let written = false;
    let deleted = false;
    try {
      // skipCloseCheckpoint: the caller already keeps its own recovery record.
      if (this.skipCloseCheckpoint) written = true;
      else {
        await this.repo?.flush();
        // With no unconfirmed edit, nothing this replica's actors authored
        // can be unacknowledged, and they can't author again. Decide from
        // the document and the recorded acknowledgements, never from the
        // sync machine: a close can run before start() classified the
        // replica, for example when an open fails partway. The same fact
        // keeps the pending flag for such a close.
        let edits,
          unconfirmed = true;
        try {
          edits = this.handle ? this.localEditsWithActor() : undefined;
          unconfirmed =
            !edits || hasUnconfirmedLocalEdits(present(this.doc, "Page document"), edits);
        } catch {
          // Keeping every actor, and the pending flag, is always safe.
        }
        const retire = !!edits && !unconfirmed;
        await this.persistLocal(
          {
            pending: this.#pendingFlag(unconfirmed),
            ...(retire && edits && { localEdits: retireReplica(edits, this.replicaId) }),
          },
          { allowClosed: true },
        );
        written = !!this.localPage && !!this.handle;
      }
    } catch (error) {
      const info = failureInfo(error);
      if (info.code === "LOCAL_PAGE_DELETED") deleted = true;
      // Both archived this replica's snapshot before refusing it.
      else if (info.code !== "LOCAL_PAGE_ACCESS_CHANGED" && info.code !== "LOCAL_PAGE_REVOKED") {
        this.problem = info.message;
        this.showStatus(overlayStatus("localFailed"));
      }
    }
    if (this.phase$.snapshot().name !== "checkpointing") return this.#whenReleased();
    const event: ViewerSessionEvent = written
      ? { type: "checkpointOk" }
      : { type: "checkpointFail", deleted };
    return this.dispatch(event, () => {
      if (!deleted) return;
      this.canWrite = false;
      this.showStatus(overlayStatus("deleted"));
      this.problem = "This Page was deleted.";
    }).done;
  }
  /** Keep a separate account-scoped recovery record before retiring a key.
   * The replacement fetches server history; it never re-signs this draft. */
  async #archive() {
    const archiving = () => {
      const phase = this.phase$.snapshot();
      return phase.name === "checkpointing" && phase.archive === true;
    };
    try {
      await present(this.repo, "replica").flush();
      this.outbound.flush();
      await this.persistLocal({ pending: this.recoveryPending });
      await prepareLocalPageReload(
        this.identity,
        present(this.localPage, "local Page"),
        revisionedAccess(this.access),
        replicaKey(this.access, this.credentialCanWrite),
      );
      this.closedRecovery = this.exportRecovery();
    } catch (error) {
      const info = failureInfo(error);
      if (archiving()) this.dispatch({ type: "checkpointFail", deleted: false });
      if (info.code === "LOCAL_PAGE_REVOKED") void this.revoke();
      throw error;
    }
    if (!archiving()) throw Error("Page closed");
    return this.dispatch({ type: "checkpointOk" }).done;
  }
  #release() {
    this.#stop();
    this.sourceStore?.destroy();
    this.checkpointSnapshot = this.checkpointHeads = this.writtenCheckpoint = undefined;
    this.commentsCheckpointSnapshot = this.commentsCheckpointHeads = undefined;
    return this.releaseLocal();
  }
  /** Register a source of unsent comment drafts, which live only in the UI.
   * `read()` returns `{ kind, body, quote?, thread_id? }` entries; a
   * retirement reads every source before the UI resets. Returns a function
   * that removes the source. */
  watchCommentDrafts(read: () => Draft[] | undefined) {
    this.draftSources.add(read);
    return () => {
      this.draftSources.delete(read);
    };
  }
  /** The UI's comment drafts for a retirement, merged with every draft an
   * earlier attempt read, without duplicates. The first read happens before
   * the hidden Page resets the composer and unmounts the panel, so a retry
   * still carries drafts whose sources are gone. */
  #retirementDrafts() {
    const merged = [...(this.retiredDrafts ?? [])];
    const seen = new Set(merged.map(draftKey));
    for (const draft of this.#commentDrafts()) {
      const key = draftKey(draft);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(draft);
    }
    this.retiredDrafts = merged;
    return merged;
  }
  #commentDrafts() {
    const drafts = [];
    for (const read of this.draftSources)
      try {
        for (const draft of read() ?? [])
          if (typeof draft?.body === "string" && draft.body.trim())
            drafts.push({
              kind: ["reply", "edit"].includes(draft.kind) ? draft.kind : "comment",
              body: draft.body,
              ...(draft.quote && { quote: String(draft.quote) }),
              ...(draft.thread_id && { thread_id: String(draft.thread_id) }),
              ...(draft.message_id && { message_id: String(draft.message_id) }),
            });
      } catch {}
    return drafts;
  }
  /** The retire effect. Read the live replica and the UI's comment drafts
   * before anything releases or resets them, write them to the recovery
   * archive under this session's grant, then report the result. The release
   * follows unless a close already ran it. A failed archive keeps
   * `closedRecovery` for the notice and the reload gate, and leaves the
   * stored checkpoint as it was: the next open reaches the host, and another
   * refusal retires it again. A retry reuses `closedRecovery`. Resolves once
   * the release settles.
   *
   * Capturing the live copy is part of the retirement: if serializing either
   * document fails, nothing is archived, closed or released (#captureFailed),
   * and Try again captures again. */
  async #retire() {
    const phase = this.phase$.snapshot();
    if (phase.name !== "retiring") return this.#whenReleased();
    const { reason, released } = phase;
    // The sources and view documents retire on every path, a failed capture
    // included: nothing in them is this replica's own, so they never wait on
    // capture or the archive. Their synced bytes stay in the replica's
    // database, as the Page's and comments' do.
    this.sources.retire();
    this.#clearStateRetry();
    this.viewState.retire();
    this.views.retire();
    this.tables.close();
    let live = this.closedRecovery;
    if (!live) {
      try {
        live = this.#captureLive();
      } catch (error) {
        return this.#captureFailed(error, released);
      }
      if (live) this.closedRecovery = live;
    }
    this.unarchivedCopy = undefined;
    // Both documents are captured. A comments lookup still running would
    // only reopen what is being archived, so it stops here and its late
    // result never installs (comments-open-machine.ts).
    this.commentsOpen({ type: "close" });
    let archived = false;
    try {
      await this.retireLocal(reason, live);
      archived = true;
      this.retireProblem = undefined;
    } catch (error) {
      const info = failureInfo(error);
      this.retireProblem = error instanceof Error ? info.message : String(error);
    }
    if (this.phase$.snapshot().name !== "retiring") return this.#whenReleased();
    const { done } = this.dispatch({
      type: archived ? "retireOk" : "retireFail",
    });
    this.emit();
    return done;
  }
  /** The live copy a retirement archives: both documents' snapshots, their
   * Markdown and the UI's comment drafts, or the drafts alone without a
   * replica. Throws when a document can't be serialized. */
  #captureLive() {
    const drafts = this.#retirementDrafts();
    if (this.handle && this.doc)
      return this.exportRecovery(undefined, { drafts, allComments: true });
    if (drafts.length)
      return {
        page_id: this.pageId,
        title: "",
        heads: [],
        comment_drafts: drafts,
        markdown: commentDraftsMarkdown(drafts),
      };
    return undefined;
  }
  /** Capturing the live copy failed, so the retirement fails before it
   * archives anything. The stored checkpoint stays as it was; the backend,
   * both handles and the comments lookup stay for Try again (`held` unless a
   * close already released the backend), and so do the drafts already read
   * (`retiredDrafts`), whatever the UI does with its sources meanwhile. The notice
   * and the reload gate get `unarchivedCopy`: whatever Markdown the replica
   * still projects, with the drafts. */
  #captureFailed(error: unknown, released?: boolean) {
    const message = exceptionMessage(error);
    this.retireProblem = `This browser couldn't copy the Page for the recovery archive: ${message}`;
    this.unarchivedCopy = this.#unarchivedCopy();
    if (this.phase$.snapshot().name !== "retiring") return this.#whenReleased();
    const { done } = this.dispatch({
      type: "retireFail",
      ...(!released && { held: true }),
    });
    this.emit();
    return done;
  }
  /** A best-effort copy of a replica that couldn't be serialized: its
   * Markdown projection and drafts, without snapshots. Never throws. */
  #unarchivedCopy() {
    const drafts = this.#retirementDrafts();
    const projected = this.doc
      ? this.#projectCopy(
          this.#liveCommentsDoc() ? {} : { comments_snapshot: this.localPage?.comments_snapshot },
          { commentDrafts: drafts, allComments: true },
        )
      : { title: "", markdown: commentDraftsMarkdown(drafts), heads: [] };
    return {
      page_id: this.pageId,
      title: projected.title,
      markdown: projected.markdown,
      heads: projected.heads ?? [],
      ...(drafts.length && { comment_drafts: drafts }),
      unarchived: true,
    };
  }
  /** What this tab still holds that the archive doesn't: its export, or a
   * failed capture's best-effort copy. The reload gate keeps it. */
  get retainedCopy() {
    return this.closedRecovery ?? this.unarchivedCopy;
  }
  /** Try a failed archive again (the notice's Try again). Resolves once it
   * settles; a retry that fails again stays in retireFailed. */
  async retryRetirement() {
    const { rejected } = this.dispatch({ type: "retireRetry" });
    if (rejected) return;
    this.emit();
    await this.closeSettled().catch(() => {});
  }
  /** Write `live` and the stored checkpoint to the recovery archive and leave
   * the marker for `reason` (retireLocalPage). The grant is the replica key
   * this session opened under and the access revision it last held, or the
   * refusal's own revision when the host sent one: a checkpoint from a newer
   * grant stays. The live copy carries both documents: the Page and its
   * comments, unsent comments included. */
  retireLocal(reason: "access" | "deleted", live?: Recovery) {
    return retireLocalPage(this.identity, this.pageId, {
      reason,
      grant: this.replicaKey,
      revision: Number.isSafeInteger(this.access?.revision) ? this.access?.revision : undefined,
      snapshot: live?.snapshot,
      title: live?.title,
      drafts: live?.comment_drafts,
      comments_snapshot: live?.comments_snapshot,
      comments_document_id: live?.comments_document_id,
    });
  }
  async #rekey({ access, key }: Rekey) {
    if (this.localPage?.resetReplica) {
      // Another grant change can race the replacement's fetch. Advance only
      // its empty reset marker, never import retired history into this key.
      this.localPage = await prepareLocalPageReload(this.identity, this.localPage, access, key);
    }
    await this.releaseLocal();
    if (!this.alive) return;
    await this.initializeLocal(key);
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  notify<T extends unknown[]>(listeners: Iterable<(...args: T) => void>, ...args: T) {
    for (const fn of listeners) {
      try {
        fn(...args);
      } catch (error) {
        const info = failureInfo(error);
        // A stale editor or subscriber must not interrupt sync or durability.
        this.problem = error instanceof Error ? info.message : String(error);
      }
    }
  }
  emit() {
    this.#reportSynced();
    this.notify(this.listeners);
  }
  /** Tell the reconnect machine when the parking decision's fact changes:
   * a session waiting to park has every edit acknowledged, or a parked one
   * took a change the host doesn't have. A local edit and a receipt both
   * emit, so this sees each change. Cheap unless parking is in play. */
  #reportSynced() {
    const state = this.reconnect$.snapshot();
    if (state.name === "parked") {
      if (!this.#saved()) this.reconnect({ type: "unsynced" });
    } else if (state.park && this.#saved()) this.reconnect({ type: "synced" });
  }
  /** Re-derive the schema gate from the replica. Runs before observers see a
   * change, so an editor never applies a local edit over content it can't
   * express. */
  /** The reload gate's view of a schema hold (reload-gate-machine.ts):
   * undefined unless the schema gate holds edits the host won't accept;
   * otherwise `refused` until a checkpoint for the reload is written, then
   * `writing`, `written` or `failed`. */
  /** Monotonic counter of local writes (`#write`: Page `change` or `comment`).
   * Used to fence `schemaCheckpoint` so remote edits from collaborators never
   * invalidate a local checkpoint or block Reload, while any subsequent local
   * edit (e.g. Page edits under a comments-only schema hold) forces a fresh
   * checkpoint before reload. */
  localWriteEpoch = 0;
  schemaCheckpointEpoch: number | null = null;
  get schemaHold() {
    if (this.schemaGate.editable || !this.recoveryPending) return undefined;
    if (this.schemaCheckpoint === "written" && this.schemaCheckpointEpoch !== this.localWriteEpoch)
      return "refused";
    return this.schemaCheckpoint ?? "refused";
  }
  /** Write every local edit to this browser's store so a reload can go ahead
   * without the host's receipt. Fences completion against `localWriteEpoch` so
   * a local Page edit landing during or after a comments-only checkpoint forces
   * a fresh checkpoint before reload, while remote collaborator edits do not. */
  checkpointForSchema() {
    if (this.schemaCheckpoint === "writing") return this.schemaCheckpointing;
    const captured = this.localWriteEpoch;
    this.schemaCheckpoint = "writing";
    this.schemaCheckpointEpoch = null;
    this.emit();
    this.schemaCheckpointing = (async () => {
      let written = false;
      try {
        await this.repo?.flush();
        await this.persistLocal({ pending: true });
        written = !!this.localPage && !!this.handle;
      } catch {
        // Reported as failed below; the edits stay in this tab.
      }
      if (!this.alive) return;
      if (written && this.localWriteEpoch === captured) {
        this.schemaCheckpoint = "written";
        this.schemaCheckpointEpoch = captured;
      } else if (written) {
        // A newer local edit landed while this checkpoint was writing.
        this.schemaCheckpoint = undefined;
        this.schemaCheckpointEpoch = null;
      } else {
        this.schemaCheckpoint = "failed";
        this.schemaCheckpointEpoch = null;
      }
      this.emit();
    })();
    return this.schemaCheckpointing;
  }
  /** Observe each document into its own schema gate: the Page's stamp gates
   * both body and comments, while the comments document's stamp gates only
   * comments. */
  observeSchema() {
    this.stepSchema({ type: "observe", doc: this.doc });
    if (this.commentsDoc) this.stepCommentsSchema({ type: "observe", doc: this.commentsDoc });
  }
  #syncCombinedSchemaGate() {
    const p = this.pageSchemaGate;
    const c = this.commentsSchemaGate;
    if (p.editable && c.editable) {
      this.schemaGate = SCHEMA_GATE_INITIAL;
      return;
    }
    if (c.editable) {
      this.schemaGate = p;
      return;
    }
    if (p.editable) {
      this.schemaGate = c;
      return;
    }
    const unsupported = [...new Set([...p.unsupported, ...c.unsupported])].sort();
    this.schemaGate = Object.freeze({
      editable: false,
      unsupported: Object.freeze(unsupported),
      refused: p.refused || c.refused,
    });
  }
  stepSchema(event: Parameters<typeof schemaGateStep>[1]) {
    const { gate } = schemaGateStep(this.pageSchemaGate, event, this.buildFeatures);
    if (gate === this.pageSchemaGate) return;
    const editable = this.pageSchemaGate.editable;
    this.pageSchemaGate = gate;
    this.#syncCombinedSchemaGate();
    if (gate.editable !== editable) this.updateCapabilities();
    this.emit();
  }
  stepCommentsSchema(event: Parameters<typeof schemaGateStep>[1]) {
    const { gate } = schemaGateStep(this.commentsSchemaGate, event, this.buildFeatures);
    if (gate === this.commentsSchemaGate) return;
    const editable = this.commentsSchemaGate.editable;
    this.commentsSchemaGate = gate;
    this.#syncCombinedSchemaGate();
    if (gate.editable !== editable) this.updateCapabilities();
    this.emit();
  }
  stepFormat(event: Parameters<typeof formatGateStep>[1]) {
    const { gate } = formatGateStep(this.formatGate, event);
    if (gate === this.formatGate) return;
    this.formatGate = gate;
    this.updateCapabilities();
    this.renderStatus();
  }
  receiveChange(event: ClientHandleEventMap["change"]) {
    if (!this.alive) return;
    this.observeSchema();
    // The Page's stamp says whether its comments moved yet.
    this.updateCapabilities();
    this.resolveToolHints();
    const change = { ...event, remote: this.localDepth === 0 };
    if (this.composing && change.remote) {
      // The combined diff must not illuminate history when composition ends.
      this.deferredBefore ??= { doc: event.patchInfo.before, catchUp: false };
      this.deferredBefore.catchUp ||= !!event.catchUp;
    } else this.notify(this.observers, change);
    if (change.remote) {
      this.catchUp.remote();
      this.queueSaved();
    }
    this.emit();
  }
  /** A change to the comments document. Comments render from snapshot(),
   * so listeners are enough; editor observers only follow the Page. */
  receiveCommentsChange() {
    if (!this.alive) return;
    this.observeSchema();
    if (this.localDepth === 0) {
      this.catchUp.remote();
      this.queueSaved();
    }
    this.emit();
  }
  /** What the viewer draws on every render: blocks without their Markdown
   * (projectPageView). */
  snapshot() {
    if (!this.doc || this.hidden) return null;
    return projectPageView(this.doc, this.commentsView);
  }
  /** The Page as agents read it, each block with its Markdown. It runs the
   * Markdown codec over every block, so call it on demand (Copy as Markdown),
   * never while rendering. */
  markdownProjection() {
    if (!this.doc || this.hidden) return null;
    return projectPage(this.doc, this.commentsView);
  }
  requireSignIn(message = "Sign in again to sync this Page. Keep it open while you sign in.") {
    const { rejected } = this.dispatch({ type: "signIn", ok: false }, () => {
      this.cancelReceiptRetry();
      // Sync waits for sign-in now; a sync problem from before it is stale.
      // The next attempt after sign-in shows it again if it still applies.
      if (this.problem === this.connectionProblem || this.problem === this.receiptState?.problem)
        this.problem = this.localProblem;
      this.receiptRevision = (this.receiptRevision ?? 0) + 1;
      this.authProblem = message;
      this.showStatus(overlayStatus("authRequired"));
      this.reconnect({ type: "halt" });
    });
    if (!rejected) this.emit();
  }
  acceptAuthentication(result?: Authentication) {
    if (!this.alive) return false;
    if (!result?.identity) {
      this.requireSignIn();
      return false;
    }
    if (this.identity && result.identity.principal !== this.identity.principal) {
      this.requireSignIn(
        "Sign in with this Page's original account to resume syncing. Keep this Page open.",
      );
      return false;
    }
    const resuming = this.authRequired && !this.accessDenied && !this.accessReloadRequired;
    if (resuming) {
      this.syncStatus({ type: "retrying" });
      this.catchUp.disconnected();
    }
    this.dispatch({ type: "signIn", ok: true });
    if (resuming) this.renderStatus();
    this.authProblem = "";
    this.identity = result.identity;
    this.credentialCanWrite = !!result.canWrite;
    if (
      this.handle &&
      this.access &&
      this.replicaKey &&
      !this.accessDenied &&
      this.replicaKey !== replicaKey(this.access, this.credentialCanWrite)
    )
      this.pauseForAccess(
        "Your permissions changed. Reload the current Page; unsynced edits remain available as a local draft.",
      );
    this.updateCapabilities();
    this.emit();
    return true;
  }
  updateCapabilities() {
    const enabled = !this.accessDenied && !this.accessReloadRequired && !this.editsPaused;
    const formatAllowed = formatGateStep(this.formatGate, { type: "edit" }).allowed === true;
    // The Page's schema stamp gates both content and comments; the comments
    // document's own stamp gates only comments.
    const pageContent = enabled && !!this.pageSchemaGate.editable && formatAllowed;
    const commentsContent = pageContent && !!this.commentsSchemaGate.editable;
    const hasWriteAuthority = Boolean(this.credentialCanWrite && this.access?.canWrite);
    const prevWriteAuthority = this.#hadWriteAuthority;
    this.#hadWriteAuthority = hasWriteAuthority;
    this.canWrite = pageContent && hasWriteAuthority;
    // Roll back unacked pages.state edits only on confirmed loss of write
    // authority — never when editing is temporarily paused (e.g. reload gate).
    if (prevWriteAuthority && !hasWriteAuthority && this.viewState.hasUnacked()) {
      const stateDocId = this.viewState.documentId();
      const backend = this.backend;
      if (stateDocId && backend) {
        queueMicrotask(() => {
          if (this.backend === backend && !this.#hadWriteAuthority && this.viewState.hasUnacked()) {
            backend.rollbackToAcked(stateDocId);
            this.emit();
          }
        });
      }
    }
    // Comments are written to the comments document, so they wait until the
    // install adopts the handle (`commentsView` live, never during `installing`)
    // and the Page's stamp says comments moved.
    this.canComment =
      commentsContent &&
      !!this.credentialCanWrite &&
      !!this.access?.canComment &&
      this.commentsOpen$.snapshot().name !== "installing" &&
      !!this.commentsView;
    this.canManageAccess = enabled && !!this.credentialCanWrite && !!this.access?.canManageAccess;
    this.canDelete = enabled && !!this.credentialCanWrite && !!this.access?.canDelete;
    this.canRestore = enabled && !!this.credentialCanWrite && !!this.access?.canRestore;
  }
  get recoveryPending() {
    // A reader replica cannot author changes the host accepts, so it has no
    // draft to recover when access grows.
    if (this.replicaKey?.endsWith(READER_REPLICA)) return false;
    return (
      !!this.localPage?.pending ||
      (!!this.doc && !A.getHeads(this.doc).every((head) => this.savedHeads.includes(head))) ||
      (!!this.commentsDoc &&
        !A.getHeads(this.commentsDoc).every((head) => this.savedCommentHeads.includes(head)))
    );
  }
  disconnectSockets() {
    this.clearPresence();
    const sockets = [...this.sockets];
    this.sockets.clear();
    for (const socket of sockets) socket.close();
    return Promise.resolve();
  }
  socketDisconnected(socket: WebSocket) {
    // Intentional teardown removes the socket before close() can fire. A late
    // callback from that retired connection must not reconnect its successor.
    if (!this.sockets.delete(socket)) return;
    this.clearPresence();
    this.catchUp.disconnected();
    const admittedAt = this.socketAdmittedAt.get(socket);
    const stable = admittedAt !== undefined && this.now() - admittedAt >= STABLE_CONNECTION_MS;
    if (stable) this.reconnect({ type: "stable" });
    if (!this.alive || this.authRequired || this.accessDenied || this.accessReloadRequired) return;
    const outcome = this.socketOutcomes.get(socket);
    if (admittedAt !== undefined && outcome?.reason === "project_lease_expired") {
      this.reconnect({ type: "leaseExpired" });
      this.syncStatus({ type: "retrying" });
      this.renderStatus();
      this.emit();
      return;
    }
    if (outcome?.code === "page_deleted") {
      void this.markDeleted();
      return;
    }
    if (outcome?.retry === "stop") {
      this.refuseNative(outcome);
      return;
    }
    // The host's admission closes a socket that never proved stable: count a
    // refusal, so a host that keeps refusing pauses instead of retrying
    // forever. A busy host's close only backs off (countsAsRefusal).
    if (
      this.scheduleReconnect({
        refused: countsAsRefusal(outcome) && !stable,
        busy: isBusyClose(outcome),
      }) === "paused"
    )
      return;
    this.syncStatus({ type: "retrying" });
    this.renderStatus();
    this.emit();
  }
  /** Step the reconnect machine and run its effects. A rejected event
   * changes nothing. */
  reconnect(event: import("./reconnect-machine.ts").ViewerReconnectEvent) {
    const result = viewerReconnectMachine.step(this.reconnect$.snapshot(), event);
    if (result.rejected) return result;
    this.reconnect$.update(() => result.state);
    for (const effect of result.effects) {
      switch (effect.type) {
        case "schedule":
          this.retryTimer = setTimeout(
            () => {
              this.retryTimer = undefined;
              if (!this.reconnect({ type: "timer" }).rejected) void this.attemptConnection();
            },
            Math.max(reconnectDelay(effect.step, this.random()), effect.minMs ?? 0),
          );
          break;
        case "cancel":
          clearTimeout(this.retryTimer);
          this.retryTimer = undefined;
          break;
        case "armHandshake":
          this.handshakeTimer = setTimeout(() => {
            this.handshakeTimer = undefined;
            this.reconnect({ type: "handshakeTimeout" });
          }, effect.ms);
          break;
        case "disarmHandshake":
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = undefined;
          break;
        case "abandonHandshake": {
          // Ends the pending connect() and closes the socket; a late handshake
          // result on it is freed, not used.
          const handshake = this.handshake;
          this.handshake = undefined;
          handshake?.abandon(effect.reason);
          break;
        }
        case "pauseSync":
          this.showConnectionProblem(SYNC_PAUSED);
          break;
        case "reportOutage": {
          // A specific failure the person can act on stays in front.
          if (!this.connectionProblem) this.showConnectionProblem(PAGE_RECONNECTING);
          break;
        }
        case "park":
          // The same close leaving the Page uses: each socket leaves the set
          // before it closes, so socketDisconnected ignores it and nothing
          // reconnects or reports. The status keeps its receipt ("Saved"),
          // which is still true. Catch-up starts over on the next socket.
          void this.disconnectSockets();
          this.catchUp.disconnected();
          break;
        case "unpark":
          // Not resume: parking moved no backoff, so there is none to clear.
          void this.attemptConnection();
          break;
      }
    }
    return result;
  }
  /** Show a connection failure in the receipt status, keeping a local save
   * failure in front of it. */
  showConnectionProblem(message: string) {
    this.connectionProblem = message;
    if (!this.localProblem) this.problem = message;
    this.showConnectionStatus();
  }
  /** A connection attempt failed transiently: show Offline without a banner
   * while the reconnect backoff retries. */
  showUnreachable() {
    this.unreachable = true;
    this.showConnectionStatus();
  }
  showConnectionStatus() {
    this.syncStatus({ type: "unreachable" });
    this.catchUp.disconnected();
    if (this.receiptState) this.showReceiptState();
    else {
      this.renderStatus();
      this.emit();
    }
  }
  /** The host refused this connection with an admission `stop`.
   * Reconnecting as is cannot succeed, so wait for a person: a reload when
   * the host no longer accepts this build, otherwise an explicit Retry or a
   * new tab. */
  refuseNative(admission: AdmissionInfo) {
    this.reconnect({ type: "keyRefused" });
    this.refusal = admission;
    // A first open may still be waiting for the document over this socket.
    this.rejectLookup?.(signingKeyRefused(admission));
    if (admission.code === "schema_unsupported") {
      // The schema notice says to reload; no second banner.
      this.stepSchema({ type: "refused" });
      this.renderStatus();
      return;
    }
    this.stepFormat({ type: "refused", code: admission.code });
    this.showConnectionProblem(stopMessage(admission));
  }
  /** Stop syncing while keeping the local draft. `denied` removes access,
   * `trashed` says the Page is in its owner's Trash, and otherwise the
   * replica must be archived and reloaded. `checkpoint: false` when another
   * tab already wrote the access fact. */
  /** Apply one classified host refusal (classifyRefusal). Returns whether
   * it was one. */
  async applyRefusal(refusal: ReturnType<typeof classifyRefusal>) {
    switch (refusal) {
      case "deleted":
        await this.markDeleted();
        return true;
      case "access":
        await this.revoke();
        return true;
      case "trash":
        // A trashed Page can be restored, so the copy stays.
        if (this.alive) this.pauseForAccess(TRASHED_COPY, { trashed: true });
        return true;
      case "denied":
        if (this.alive) this.pauseForAccess(DENIED_COPY, { denied: true });
        return true;
    }
    return false;
  }
  pauseForAccess(message: string, { denied = false, checkpoint = true, trashed = false } = {}) {
    // An opening replica has no checkpoint yet, so a changed grant only pauses.
    const local = !checkpoint || (!denied && this.phase$.snapshot().name === "opening");
    const event: ViewerSessionEvent = trashed
      ? { type: "trash" }
      : {
          type: "accessChanged",
          grant: denied ? "denied" : "changed",
          ...(local && { tab: true }),
        };
    const { rejected } = this.dispatch(event, () => {
      this.accessProblem = message;
      if (denied || trashed)
        this.access = {
          ...this.access,
          role: "none",
          canRead: false,
          canWrite: false,
          canComment: false,
          canManageAccess: false,
          canDelete: false,
        };
      this.updateCapabilities();
      this.cancelReceiptRetry();
      this.receiptRevision = (this.receiptRevision ?? 0) + 1;
      this.reconnect({ type: "halt" });
      this.showStatus(overlayStatus(denied || trashed ? "accessDenied" : "accessReloadRequired"));
    });
    if (!rejected) this.emit();
  }
  async localAccessChanged() {
    const latest = await readLocalPage(this.identity, this.pageId, {
      markers: true,
    });
    if (latest?.revoked) return this.revoke();
    if (latest?.access) this.access = latest.access;
    this.pauseForAccess(
      "Your permissions changed in another tab. Your local draft is kept on this device.",
      {
        denied: this.access?.role === "none",
        checkpoint: false,
      },
    );
  }
  needsReplicaReload(nextKey: string) {
    return !!this.handle && this.replicaKey !== nextKey;
  }
  async acceptPageAccess(access: LocalAccessRecord) {
    return this.applyPageAccess(connectionAccess(access));
  }
  private async applyPageAccess(access: LocalAccessRecord & { revision: number }) {
    this.access = { ...access };
    const nextKey = replicaKey(access, this.credentialCanWrite);
    if (!access.canRead) {
      await this.revoke();
      throw Object.assign(Error(ACCESS_REVOKED), {
        code: "page_access_denied",
        status: 403,
      });
    }
    if (this.replicaKey !== nextKey) {
      if (this.needsReplicaReload(nextKey)) {
        this.pauseForAccess(
          access.trashed
            ? "This Page was moved to Trash. Reload to preview it read-only; unsynced edits remain available as a local draft."
            : "Your permissions changed. Reload the current Page; unsynced edits remain available as a local draft.",
        );
        throw accessFailure();
      }
      const { rejected, done } = this.dispatch(
        { type: "accessChanged", grant: "changed" },
        undefined,
        { access: { ...access, revision: access.revision }, key: nextKey },
      );
      if (!rejected) await done;
      if (!this.alive) return;
    } else this.dispatch({ type: "accessChanged", grant: "same" });
    this.accessProblem = "";
    this.updateCapabilities();
  }
  listRecoveries() {
    return listLocalRecoveries(this.identity, this.pageId);
  }
  /** Explicit capture only. Never checkpoints, closes, reopens or downloads. */
  saveRecoveryCopy() {
    if (!this.alive || this.hidden || this.authRequired)
      return Promise.reject(Error("Page is not available for capture"));
    return this.recoveryCapture.save();
  }
  captureRecoveryCopy(id: string) {
    if (!this.alive || this.hidden || !this.identity?.principal)
      throw Error("Page is not available for capture");
    if (!this.#liveCommentsDoc())
      throw Error("Wait for comments to load before saving a recovery copy.");
    // Unlike retirement's best-effort draft read, an explicit capture fails
    // rather than silently omitting a source that could not be read.
    const drafts = structuredClone([...this.draftSources].flatMap((read) => read() ?? []));
    const copy = this.exportRecovery(undefined, { drafts, allComments: true });
    if (
      !copy.document_id ||
      !copy.comments_snapshot ||
      !copy.comments_document_id ||
      !copy.comment_heads
    )
      throw Error(
        "Both Page and comments must be available before saving a recovery copy. Try again after comments load.",
      );
    return {
      ...copy,
      comment_heads: copy.comment_heads,
      principal: this.identity.principal,
      capture_id: id,
      archived_at: new Date().toISOString(),
      recovery_kind: "capture",
      ...(this.refusalEvidence && { refusal_evidence: { ...this.refusalEvidence } }),
      fidelity: {
        native_history: true,
        assets: "references-only",
        drafts: "registered-sources-only",
        input_composition: "not-captured",
      },
    };
  }
  observeRefusal(evidence: SyncRefusalEvent) {
    if (!this.alive || this.hidden || !evidence.correlated) return;
    const stateDocId = this.viewState.documentId();
    if (!evidence.fatal && stateDocId && evidence.doc === treeIdForDocument(stateDocId)) {
      this.#handleStateRefusal(stateDocId, evidence);
      return;
    }
    this.refusalEvidence = evidence;
    if (
      evidence.code === "schema_unsupported" &&
      !evidence.fatal &&
      this.commentsHandle?.documentId &&
      evidence.doc === treeIdForDocument(this.commentsHandle.documentId)
    )
      this.stepCommentsSchema({ type: "refused" });
    this.emit();
  }
  /** Every copy of this Page the person can download, as one bundle: every
   * recovery record, plus this tab's own export while the archive doesn't
   * hold it (it is still writing, or failed). Records are never merged: two
   * with the same snapshot can carry different comment drafts. */
  exportRecoveries(records: LocalCatalogRecord[] = []) {
    const copies = [];
    if (this.closedRecovery && !this.recoveryArchived) copies.push(this.exportRecovery());
    else if (this.unarchivedCopy && !this.recoveryArchived) {
      // A failed capture holds the replica. Drafts the UI changed since then
      // join the retained copy the reload gate keeps, whatever happens next.
      this.unarchivedCopy = this.#unarchivedCopy();
      // Try its snapshots again, or fall back to the Markdown it projects.
      try {
        copies.push(
          this.exportRecovery(undefined, {
            drafts: this.retiredDrafts,
            allComments: true,
          }),
        );
      } catch {
        copies.push({ ...this.unarchivedCopy });
      }
    }
    for (const record of records)
      copies.push({
        ...this.exportRecovery(record),
        archived_at: record.archived_at,
      });
    return { page_id: this.pageId, copies };
  }
  /** One copy as `{ title, markdown, snapshot, heads, page_id }`: a recovery
   * record, or this tab's replica. `drafts` adds the UI's unsent comment
   * drafts to a live export. `allComments` lists every comment, as for a
   * retired copy whose host this account can no longer read.
   *
   * The raw snapshots of both documents are what the archive and the
   * download keep, so serializing a live replica must succeed: a failure
   * throws. The Markdown is a projection of them; if it fails, the copy
   * still carries its snapshots and a note says the Markdown is missing. */
  exportRecovery(
    record?: LocalCatalogRecord,
    { drafts, allComments = false }: { drafts?: Draft[]; allComments?: boolean } = {},
  ): Recovery {
    if (!record && this.closedRecovery) return { ...this.closedRecovery };
    const commentDrafts = record ? record.comment_drafts?.filter(draftRecord) : drafts;
    if (record && !record.snapshot)
      return {
        title: record.title ?? "",
        markdown: commentDraftsMarkdown(commentDrafts),
        heads: [],
        page_id: this.pageId,
        ...(commentDrafts?.length && { comment_drafts: commentDrafts }),
      };
    const bytes = record ? recordBytes(record) : this.#liveBytes();
    const projected = this.#projectCopy(bytes, {
      record,
      commentDrafts,
      allComments,
    });
    return {
      title: projected.title,
      markdown: projected.markdown,
      ...(bytes.document_id && { document_id: bytes.document_id }),
      ...(record?.recovery_kind === "capture" && {
        capture_id: record.capture_id,
        recovery_kind: record.recovery_kind,
        principal: record.principal,
        archived_at: record.archived_at,
        refusal_evidence: record.refusal_evidence,
        fidelity: record.fidelity,
      }),
      snapshot: bytes.snapshot,
      heads: storedHeads(bytes.heads ?? projected.heads),
      ...(bytes.comments_snapshot && {
        comments_snapshot: bytes.comments_snapshot,
        ...((bytes.comment_heads ?? projected.comment_heads) && {
          comment_heads: storedHeads(bytes.comment_heads ?? projected.comment_heads),
        }),
        ...(bytes.comments_document_id && {
          comments_document_id: bytes.comments_document_id,
        }),
      }),
      page_id: this.pageId,
      ...(commentDrafts?.length && { comment_drafts: commentDrafts }),
      ...(projected.degraded && { markdown_unavailable: true }),
    };
  }
  /** The live replica's raw copy: both documents serialized now. A
   * comments document that isn't open yet contributes the stored
   * checkpoint's bytes, as they are. Throws when serializing fails. */
  #liveBytes() {
    const doc = this.doc;
    if (!doc) throw Error("No local Page to export");
    const comments = this.#liveCommentsDoc();
    const storedComments = comments ? undefined : this.localPage?.comments_snapshot;
    const commentsId =
      this.commentsHandle?.documentId ??
      this.pendingComments?.documentId ??
      this.localPage?.comments_document_id;
    return {
      document_id: this.handle?.documentId ?? this.localPage?.document_id,
      snapshot: encodeSnapshot(A.save(doc)),
      heads: A.getHeads(doc),
      ...(comments && {
        comments_snapshot: encodeSnapshot(A.save(comments)),
        comment_heads: A.getHeads(comments),
      }),
      ...(storedComments && { comments_snapshot: storedComments }),
      ...((comments || storedComments) && commentsId && { comments_document_id: commentsId }),
    };
  }
  /** The comments document a live copy carries: the installed one, or one a
   * lookup found that is still waiting for its install checks. Nothing
   * renders from a waiting document; only copies read it. */
  #liveCommentsDoc() {
    return this.commentsDoc ?? this.pendingComments?.doc();
  }
  /** The Markdown projection of a copy's documents, with its title and
   * heads. It never throws: a copy it can't project gets a note instead. */
  #projectCopy(
    bytes: ProjectionBytes,
    {
      record,
      commentDrafts,
      allComments,
    }: { record?: LocalCatalogRecord; commentDrafts?: readonly ReadDraft[]; allComments: boolean },
  ): CopyProjection {
    let doc, loadedComments;
    try {
      doc = record
        ? A.load<SessionDoc>(decodeSnapshot(present(bytes.snapshot, "stored snapshot")))
        : present(this.doc, "Page document");
      // An archived record carries its own comments checkpoint. A live
      // replica whose comments document isn't open yet uses the stored one.
      const live = !record && this.#liveCommentsDoc();
      if (!live && bytes.comments_snapshot)
        loadedComments = A.load<Record<string, unknown>>(decodeSnapshot(bytes.comments_snapshot));
      const commentsSource = live || loadedComments;
      // Comments render once the Page says they moved to their own document.
      const comments = commentsSource && commentsMigrated(doc) ? commentsSource : undefined;
      const page = projectPage(doc, comments);
      // Comments are part of the draft: list the ones the host never
      // acknowledged. An archived record has no receipt, so it lists them all.
      const savedCommentHeads = loadedComments
        ? storedHeads(this.localPage?.comment_saved_heads)
        : this.savedCommentHeads;
      let saved = null;
      if (!record && !allComments && (this.savedHeads.length || savedCommentHeads.length))
        try {
          saved = projectPage(
            this.savedHeads.length ? A.view(doc, this.savedHeads) : doc,
            comments &&
              (savedCommentHeads.length ? A.view(comments, savedCommentHeads) : { threads: {} }),
          );
        } catch {}
      return {
        title: page.title ?? "",
        markdown: `# ${page.title}\n\n${page.blocks.map((block) => block.markdown).join("\n\n")}\n${unsentCommentsMarkdown(page, saved)}${commentDraftsMarkdown(commentDrafts)}`,
        heads: headsOf(doc),
        ...(commentsSource && { comment_heads: headsOf(commentsSource) }),
      };
    } catch {
      let title = record?.title ?? "";
      try {
        title = String(doc?.title ?? title);
      } catch {}
      return {
        title,
        markdown: `# ${title}\n\n${MARKDOWN_UNAVAILABLE}\n${commentDraftsMarkdown(commentDrafts)}`,
        degraded: true,
      };
    } finally {
      if (record && doc) A.free(doc);
      if (loadedComments) A.free(loadedComments);
    }
  }
  /** Store a record's comments checkpoint in this replica's storage,
   * before the comments document is looked up, so an offline reopen still
   * holds comments the host never acknowledged.
   *
   * A retired copy's comments stay in the recovery archive. Two fences guard
   * the write, checked right before it: this session's local fence (no
   * retirement, release or replacement here), and the stored entry, read
   * again, still holding `record`'s grant (no marker, no other replica key,
   * no greater grant revision). Either failing stores nothing. */
  async restoreCommentsCheckpoint(record: LocalCatalogRecord) {
    if (!record?.comments_snapshot || !record.comments_document_id || !this.backend) return;
    const current = this.#localFence();
    const grant = { grant: record.replicaKey, revision: record.grant_revision };
    const holds = async () =>
      current() && (await this.#storedStanding(grant)) === "current" && current();
    const backend = this.backend;
    // Nothing awaits between the check and the write.
    if (!(await holds())) return;
    const checkpoint = A.load(decodeSnapshot(record.comments_snapshot));
    try {
      await backend.store(
        present(documentIdToBinary(record.comments_document_id), "binary document ID"),
        checkpoint,
      );
    } finally {
      A.free(checkpoint);
    }
  }
  /** Archive this reload-required replica, release it and open the
   * replacement. Resolves with the replacement session. */
  async reloadForAccess() {
    const phase = this.phase$.snapshot().name;
    if (phase === "opening" || phase === "draining" || !this.access?.canRead) throw accessFailure();
    const { rejected, done } = this.dispatch({ type: "reloadAccess" });
    if (rejected === REJECT.noReload) throw accessFailure();
    if (rejected) throw Error("Page closed");
    const replacement = await done;
    if (!replacement) throw Error("Page reload finished without a replacement session");
    return replacement;
  }
  async refreshAuthentication() {
    try {
      const result = await this.refreshSession();
      if (!this.alive) return;
      if (!this.acceptAuthentication(result))
        throw Object.assign(Error(this.authProblem), { status: 401 });
    } catch (error) {
      const info = failureInfo(error);
      if (this.alive && (info.status === 401 || info.status === 403) && !this.authRequired)
        this.requireSignIn();
      throw error;
    }
  }
  async start(creation?: { title: string }) {
    // A known browser identity lets us open its local replica without a network
    // round trip. Every remote connection still refreshes and verifies account
    // access, including before publishing a previously offline creation.
    if (this.authentication) {
      if (!this.acceptAuthentication(this.authentication)) throw Error(this.authProblem);
    } else await this.refreshAuthentication();
    const stored = await readLocalPage(this.identity, this.pageId, {
      markers: true,
    });
    // A marker (retireLocalPage) means this browser's copy is in the recovery
    // archive. Nothing local renders: the host decides, and a host-verified
    // open replaces an access marker.
    const retired = !!stored && (!!stored.deleted || !!stored.revoked);
    this.localPage = retired ? null : stored;
    // A copy an earlier build saved beside a Subduction replica keeps a plain
    // Automerge checkpoint, which this replica restores, unconfirmed edits
    // included. One without a checkpoint this build can read is discarded,
    // and the Page opens from the host.
    let checkpoint;
    if (this.localPage && !this.localPage.resetReplica) {
      checkpoint = readable(this.localPage);
      if (!checkpoint) {
        this.localPage = null;
        this.localCopyDiscarded = true;
        this.openNotice = LOCAL_COPY_DISCARDED;
      }
    }
    try {
      await this.#startReplica(creation, stored, retired, checkpoint);
    } finally {
      if (checkpoint) A.free(checkpoint);
    }
  }
  async #startReplica(
    creation: { title: string } | undefined,
    stored: LocalCatalogRecord | null,
    retired: boolean,
    checkpoint: A.Doc<SessionDoc> | undefined,
  ) {
    if (creation && !this.credentialCanWrite) throw Error("This account cannot create Pages");
    this.access =
      this.localPage?.access ?? (creation || this.localPage ? ownerAccess() : undefined);
    this.updateCapabilities();
    await this.initializeLocal(
      this.localPage?.replicaKey ?? replicaKey(this.access, this.credentialCanWrite),
    );
    // Whether this replica opens with edits of its own the host hasn't
    // confirmed (local-edits.ts). Only that, never a receipt that was merely
    // outstanding, makes the status say Saving.
    let unconfirmed;
    if (creation) {
      const doc = A.change(
        A.from(createPageData({ pageId: this.pageId, title: creation.title })),
        (draft) => initializePage(draft),
      );
      this.handle = await present(this.repo, "replica").import(A.save(doc));
      await present(this.repo, "replica").flush();
      const now = new Date().toISOString();
      const snapshot = encodeSnapshot(A.save(present(this.doc, "Page document")));
      this.localPage = {
        principal: present(this.identity, "identity").principal,
        page_id: this.pageId,
        document_id: this.handle.documentId,
        title: present(this.doc, "Page document").title,
        created_at: now,
        updated_at: now,
        recordStorage: "automerge",
        canWrite: true,
        access: this.access,
        replicaKey: this.replicaKey,
        registered: false,
        pending: true,
        snapshot,
        // The bootstrap and everything after it are this browser's own edits.
        localEdits: withActor(
          withActor(emptyLocalEdits(), A.getActorId(doc), this.replicaId),
          this.actor(),
          this.replicaId,
        ),
        registration: {
          expected_principal: present(this.identity, "identity").principal,
          page_id: this.pageId,
          document_id: this.handle.documentId,
          initial_snapshot_base64: snapshot,
          title: present(this.doc, "Page document").title,
          record_storage: "automerge",
          nonce: crypto.randomUUID(),
        },
      };
      await writeLocalPage(this.identity, this.localPage, {
        replica: this.replicaId,
      });
      unconfirmed = true;
    } else if (this.localPage && !this.localPage.resetReplica) {
      // Merge the checkpoint before exposing a handle; this also retries any
      // prefix left by an interrupted local import.
      await this.storeCheckpoint(
        present(
          documentIdToBinary(present(this.localPage.document_id, "document ID")),
          "binary document ID",
        ),
        present(checkpoint, "stored checkpoint"),
      );
      await this.restoreCommentsCheckpoint(this.localPage);
      this.handle = await present(this.repo, "replica").find(
        present(this.localPage.document_id, "document ID"),
      );
      // The checkpoint lives in plain storage now, whichever storage saved it.
      if (this.localPage.recordStorage !== "automerge")
        this.localPage = await writeLocalPage(
          this.identity,
          { ...this.localPage, recordStorage: "automerge" },
          { replica: this.replicaId },
        );
      this.canWrite = !!this.canWrite && !!this.localPage.canWrite;
      // Decide from the restored document. A record without localEdits
      // predates them; its receipt flag is all there is.
      const edits = readLocalEdits(this.localPage?.localEdits);
      unconfirmed = edits
        ? hasUnconfirmedLocalEdits(present(this.doc, "Page document"), edits)
        : !!this.localPage.pending;
      // Without unconfirmed local edits, every change here is acknowledged or
      // came from the host.
      if (!unconfirmed) this.savedHeads = A.getHeads(present(this.doc, "Page document"));
      else if (edits)
        this.savedHeads = acknowledgedHeads(present(this.doc, "Page document"), edits);
      await this.recordActor(edits ?? { ...emptyLocalEdits(), unattributed: unconfirmed });
    } else {
      try {
        await this.connect(false);
      } catch (error) {
        // A browser that held a copy shows why it's gone, with its recovery
        // archive. One that never held the Page reports the error.
        if (stored && this.hidden) return;
        throw error;
      }
      if (this.nativeRefused) throw signingKeyRefused(this.refusal);
      const lookupDeadline = AbortSignal.timeout(15000);
      // The document arrives over the sync socket. If the host stops this
      // connection, end the lookup with that diagnosis instead of a timeout.
      const refused = new Promise<never>((_, reject) => {
        this.rejectLookup = reject;
      });
      try {
        this.handle = await Promise.race([
          present(this.repo, "replica").find(
            present(this.connection?.documentId, "Page document ID"),
            {
              signal: lookupDeadline,
            },
          ),
          refused,
        ]);
      } catch (cause) {
        // DOMException.code is the readonly numeric legacy code, so wrap only
        // this lookup's own deadline instead of broadly retrying TimeoutErrors.
        if (lookupDeadline.aborted && cause === lookupDeadline.reason)
          throw Object.assign(Error("Page loading timed out. Please try again.", { cause }), {
            name: "TimeoutError",
            code: "REQUEST_TIMEOUT",
          });
        // /api/connect already admitted this reader, so the host has the
        // document. Repo reports it unavailable when the only peer's socket
        // closes first, e.g. a refusal while an ACL change commits
        // (access_changed, retry "recheck"). Reopening is safe; let the open
        // loop retry instead of showing a permanent error.
        if (/^Document \S+ is unavailable$/.test(failureInfo(cause).message))
          throw Object.assign(
            Error("The Page connection closed before the document arrived. Please try again.", {
              cause,
            }),
            { code: "NETWORK_ERROR" },
          );
        throw cause;
      } finally {
        this.rejectLookup = undefined;
      }
      const now = new Date().toISOString();
      this.localPage = {
        principal: present(this.identity, "identity").principal,
        page_id: this.pageId,
        document_id: this.handle.documentId,
        title: present(this.doc, "Page document").title,
        created_at: now,
        updated_at: now,
        recordStorage: "automerge",
        canWrite: this.canWrite,
        access: this.access,
        replicaKey: this.replicaKey,
        registered: true,
        pending: false,
        snapshot: encodeSnapshot(A.save(present(this.doc, "Page document"))),
        localEdits: withActor(emptyLocalEdits(), this.actor(), this.replicaId),
      };
      const opening = this.localPage;
      const persisted = await writeLocalPage(this.identity, opening, {
        replica: this.replicaId,
        regrant: retired,
        // A discarded copy's record gives way to the host's.
        replace: !!this.localCopyDiscarded,
      });
      // A replacement or regrant inherits the device's recovery sequence.
      // Use the persisted scope immediately, without importing other tabs'
      // merged edits into this live replica.
      opening.grant_revision = persisted.grant_revision;
      opening.recovery_sequence = persisted.recovery_sequence;
      unconfirmed = false;
    }
    this.observeSchema();
    this.handle.on("change", (event) => this.receiveChange(event));
    this.handle.on("ephemeral-message", (event) => this.ephemeral(event));
    this.openComments();
    // A connection admitted before the handle opened named the sources.
    if (this.sockets.size) this.openSources();
    // A Trash pause keeps its own notice.
    if (this.accessDenied && pauseOf(this.phase$.snapshot()).access !== "trash")
      this.accessProblem = DENIED_COPY;
    this.syncStatus({ type: "opened", pending: unconfirmed });
    // A socket admitted before the handle opened starts catch-up now.
    if (this.sync$.snapshot().link === "connected") this.startCatchUp();
    this.renderStatus();
    // A pause while opening has already failed start().
    if (this.phase$.snapshot().name === "opening")
      this.dispatch({ type: "opened", denied: this.access?.role === "none" });
    this.presenceTimer = setInterval(() => {
      if (this.presenceValue) this.publishPresence(this.presenceValue);
    }, 10000);
    this.watchOnline();
    this.watchPageLifecycle();
    if (this.connection) this.queueSaved();
    else {
      // Reopening a denied local copy must check the host once: the owner may
      // have restored access since this checkpoint. The draft stays read-only
      // until acceptPageAccess verifies the new grant and replica generation.
      void this.retryConnection({ recheckDeniedAccess: this.accessDenied });
    }
  }
  /** Coming back online resumes reconnects, even after a refusal or a
   * pause. Closing the session removes the listener. */
  watchOnline() {
    if (this.onlineListener) globalThis.removeEventListener?.("online", this.onlineListener);
    this.onlineListener = () => void this.retryConnection();
    globalThis.addEventListener?.("online", this.onlineListener);
  }
  /** Send waiting edits and the caret at once when the person may be about
   * to stop looking. Blur and `beforeunload` flush; a hidden tab or
   * `pagehide` also stops batching until the tab shows again, because a
   * hidden tab's timers may be throttled or frozen while saves still finish.
   * Delivery before an unload is best effort: the round starts, and the
   * browser decides whether it completes. Closing the session removes the
   * listeners. Tests pass their own window and document. */
  watchPageLifecycle({ page = globalThis, document = globalThis.document } = {}) {
    this.unwatchPageLifecycle();
    const hidden = () => document?.visibilityState === "hidden";
    const hidden$ = new BehaviorSubject(hidden());
    const flush = () => this.outbound.flush();
    const hide = () => this.outbound.hide();
    const show = () => this.outbound.show();
    const visibility = () => {
      if (hidden()) hide();
      else show();
      hidden$.next(hidden());
    };
    const listeners: LifecycleListener[] = [
      [page, "blur", flush],
      [page, "beforeunload", flush],
      [page, "pagehide", hide],
      [page, "pageshow", visibility],
      [document, "visibilitychange", visibility],
    ];
    for (const [target, type, listener] of listeners) target?.addEventListener?.(type, listener);
    this.lifecycleListeners = listeners;
    if (hidden()) hide();
    // Parking (reconnect-machine.ts): a tab hidden for PARK_AFTER_MS
    // without a break closes its socket once every edit is acknowledged, so
    // the Page's Durable Object can sleep. Showing the tab cancels the
    // countdown, or reconnects a parked session.
    this.parkCountdown = hidden$
      .pipe(
        distinctUntilChanged(),
        switchMap((isHidden) =>
          isHidden ? timer(PARK_AFTER_MS, this.scheduler).pipe(map(() => "hidden")) : of("visible"),
        ),
      )
      .subscribe((reason) =>
        this.reconnect(
          reason === "hidden"
            ? { type: "hiddenTimeout", synced: this.#saved() }
            : { type: "visible" },
        ),
      );
  }
  unwatchPageLifecycle() {
    for (const [target, type, listener] of this.lifecycleListeners ?? [])
      target?.removeEventListener?.(type, listener);
    this.lifecycleListeners = undefined;
    this.parkCountdown?.unsubscribe();
    this.parkCountdown = undefined;
  }
  async initializeLocal(
    key = replicaKey(this.access, this.credentialCanWrite),
    { fresh = false } = {},
  ) {
    this.replicaKey = key;
    const scope = hex(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(
            `${present(this.identity, "identity").principal}\0${this.pageId}${key === "0:writer" ? "" : `\0${key}`}`,
          ),
        ),
      ),
    );
    this.local = await exclusiveIdentity(scope, { fresh });
    // Names this replica in localEdits without exposing its seed. The
    // derivation predates plain sync and stays: recorded edits name it.
    this.replicaId = hex(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(`pages-native-replica\0${this.local.seed}`),
        ),
      ),
    ).slice(0, 32);
    this.localScope = scope;
    await this.openBackend();
  }
  /** Plain Automerge sync client for this replica, over a snapshot and chunks
   * in this tab's IndexedDB database. */
  async openBackend() {
    // The host names connections; presence from this tab arrives at peers
    // under the sender id it sends with the socket.
    this.senderId = `b-${crypto.randomUUID()}`;
    this.databaseName = `pages-plain-${this.localScope}-${present(this.local, "replica identity").seed.slice(0, 16)}`;
    this.storage = new IdbByteStore(this.databaseName);
    const backend = await SyncClient.load({
      store: new DocStore(this.storage),
      ...BACKEND_LIMITS,
      peerId: this.senderId,
      scheduleLocalSync: this.outbound.scheduleLocalSync,
      onRefusal: (evidence) => {
        if (this.backend === backend) this.observeRefusal(evidence);
      },
    });
    this.backend = backend;
    this.repo = backend;
  }
  /** Merge a stored checkpoint into this replica before a lookup. */
  async storeCheckpoint(id: string | Uint8Array, doc: ClientDoc) {
    await present(this.backend, "sync backend").store(id, doc);
  }
  /** This session's Automerge actor: every local edit it makes carries it. */
  actor() {
    return A.getActorId(present(this.doc, "Page document"));
  }
  /** The checkpoint's localEdits with this session's actor recorded. A
   * checkpoint without valid localEdits predates them: its receipt flag
   * stands for edits that can't be attributed. */
  localEditsWithActor() {
    return withActor(
      readLocalEdits(this.localPage?.localEdits) ?? {
        ...emptyLocalEdits(),
        unattributed: !!this.localPage?.pending,
      },
      this.actor(),
      this.replicaId,
    );
  }
  /** Record this session's actor in the checkpoint before it can edit, so a
   * crash before the debounced checkpoint still reads its edits as local. */
  async recordActor(edits: LocalEdits) {
    const recorded = withActor(edits, this.actor(), this.replicaId);
    if (recorded === edits && this.localPage?.localEdits) return;
    this.localPage = await writeLocalPage(
      this.identity,
      { ...present(this.localPage, "local Page"), localEdits: recorded },
      { replica: this.replicaId },
    );
  }
  persistLocal(patch: Partial<LocalCatalogRecord> = {}, { allowClosed = false } = {}) {
    if (this.hidden || (!this.alive && !allowClosed) || !this.localPage || !this.handle)
      return Promise.resolve();
    const doc = present(this.doc, "Page document");
    const headList = A.getHeads(doc),
      heads = headList.join(",");
    if (this.checkpointHeads !== heads) {
      this.checkpointSnapshot = encodeSnapshot(A.save(doc));
      this.checkpointHeads = heads;
    }
    // The snapshot this session wrote last, when the one written now holds
    // its history: the document is at the new snapshot's heads here, so
    // hasHeads answers exactly. writeLocalPage then skips loading both.
    const written = this.writtenCheckpoint;
    const covers =
      written && written.snapshot !== this.checkpointSnapshot && A.hasHeads(doc, written.heads)
        ? written.snapshot
        : undefined;
    const snapshot = present(this.checkpointSnapshot, "stored snapshot");
    // The comments document checkpoints beside the Page, with its own heads,
    // so a comment typed offline survives a reload or a recovery archive.
    const comments = this.commentsDoc;
    const commentHeads = comments ? A.getHeads(comments).join(",") : "";
    if (comments && this.commentsCheckpointHeads !== commentHeads) {
      this.commentsCheckpointSnapshot = encodeSnapshot(A.save(comments));
      this.commentsCheckpointHeads = commentHeads;
    }
    const value = {
      title: doc.title,
      updated_at: new Date().toISOString(),
      snapshot: this.checkpointSnapshot,
      ...(comments && {
        comments_snapshot: this.commentsCheckpointSnapshot,
        comments_document_id: present(this.commentsHandle, "comments handle").documentId,
      }),
      access: this.access,
      replicaKey: this.replicaKey,
      ...patch,
    };
    const work = (this.cacheTail ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        // Memory takes the patch only once it's stored.
        this.localPage = await writeLocalPage(
          this.identity,
          { ...present(this.localPage, "local Page"), ...value },
          { replica: this.replicaId, covers: value.snapshot === snapshot ? covers : undefined },
        );
        // A merge with another tab's copy stores a snapshot with other heads.
        this.writtenCheckpoint =
          this.localPage?.snapshot === snapshot ? { snapshot, heads: headList } : undefined;
      });
    this.cacheTail = work;
    return work;
  }
  /** Register this browser's draft. */
  async registerDraft() {
    if (!this.localPage?.registration || this.localPage.registered) return;
    let result;
    try {
      // A registration's nonce is stored before it is sent, so a lost
      // response or a reload retries identical bytes. A draft an older build
      // saved has none; it gets one here, and its retry_token is ignored.
      if (!validNonce(this.localPage.registration.nonce)) {
        const {
          retry_token: _token,
          idempotency_key: _key,
          ...registration
        } = this.localPage.registration;
        if (!this.alive || this.authRequired) return;
        await this.persistLocal({ registration: { ...registration, nonce: crypto.randomUUID() } });
        if (!this.alive) return;
      }
      result = await this.requestWithRenewal("/api/pages/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(this.localPage?.registration),
      });
    } catch (error) {
      const info = failureInfo(error);
      if (registrationUnanswerable(error)) {
        try {
          result = await this.reconcileExpiredRegistration();
        } catch (renewed) {
          const info = failureInfo(renewed);
          if (draftUnreadable(renewed)) throw draftUnreadable(renewed);
          if (info.status === 409 && info.message === "Page was deleted") await this.markDeleted();
          throw renewed;
        }
      } else if (draftUnreadable(error)) {
        throw draftUnreadable(error);
      } else {
        if (info.status === 409 && info.message === "Page was deleted") await this.markDeleted();
        throw error;
      }
    }
    if (!this.alive || this.authRequired || !result) return;
    if (
      !plainObject(result) ||
      result.page_id !== this.pageId ||
      result.document_id !== this.localPage.document_id
    )
      throw Error("Registered Page identity does not match its local document");
    await this.persistLocal({ registered: true });
  }
  async reconcileExpiredRegistration() {
    const registration = present(this.localPage?.registration, "draft registration");
    const principal = present(this.identity, "identity").principal;
    const current = () =>
      this.alive &&
      !this.deleted &&
      !this.authRequired &&
      !this.accessDenied &&
      !this.accessReloadRequired &&
      this.identity?.principal === principal &&
      this.localPage?.document_id === registration.document_id;
    let connection;
    try {
      // A registration the host can no longer answer may still have been
      // recorded before its response was lost. Reconcile the exact
      // Page/document identity before considering another request.
      connection = await this.requestWithRenewal(connectUrl(this.pageId));
    } catch (error) {
      const info = failureInfo(error);
      if (!current()) return;
      if (info.status === 404 && info.code === "page_deleted") {
        await this.markDeleted();
        return;
      }
      // Missing and unreadable Pages share one response. Registration
      // independently checks ownership and deletion tombstones.
      if (!(info.status === 403 && info.code === "page_access_denied")) throw error;
      if (!current()) return;
      // The saved nonce cannot be answered again. Keep the original bootstrap
      // and UUID, and replace only its nonce. IndexedDB compare-and-swap makes
      // simultaneous tabs adopt the first replacement rather than race.
      await this.persistLocal({
        registrationSupersedes: registration.nonce,
        registration: { ...registration, nonce: crypto.randomUUID() },
      });
      if (!current()) return;
      if (this.localPage?.registered)
        return { page_id: this.pageId, document_id: registration.document_id };
      // Server-side registration still checks ownership, exact document ID,
      // pending creation and deletion tombstones; a 404 never clears them.
      return this.requestWithRenewal("/api/pages/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(this.localPage?.registration),
      });
    }
    if (!current()) return;
    if (
      !plainObject(connection) ||
      !plainObject(connection.identity) ||
      connection.identity.principal !== principal
    )
      throw Object.assign(
        Error("Sign in with this Page's original account to recover its registration"),
        { status: 401 },
      );
    if (connection.page_id !== this.pageId || connection.documentId !== registration.document_id)
      throw Error("Connected Page identity does not match its local document");
    if (!plainObject(connection.access) || connection.access.canRead !== true)
      throw Object.assign(Error("This Page is not accessible; your draft is kept locally"), {
        code: "page_access_denied",
        status: 403,
      });
    return { page_id: this.pageId, document_id: connection.documentId };
  }
  /** The Page is gone: forget the local copy, then close. */
  async markDeleted() {
    const { rejected, done } = this.dispatch({ type: "accessChanged", grant: "deleted" }, () => {
      this.canWrite = false;
      this.showStatus(overlayStatus("deleted"));
      this.problem = PAGE_DELETED;
      this.cancelReceiptRetry();
    });
    if (rejected) return;
    this.emit();
    await done;
  }
  /** The host refused this account: archive the local copy, stop rendering
   * it, then close. */
  async revoke() {
    const { rejected, done } = this.dispatch({ type: "accessChanged", grant: "revoked" }, () => {
      this.accessProblem = ACCESS_REVOKED;
      this.access = {
        ...this.access,
        role: "none",
        canRead: false,
        canWrite: false,
        canComment: false,
        canManageAccess: false,
        canDelete: false,
      };
      this.updateCapabilities();
      this.cancelReceiptRetry();
      this.receiptRevision = (this.receiptRevision ?? 0) + 1;
      this.reconnect({ type: "halt" });
      this.showStatus(overlayStatus("accessDenied"));
    });
    if (rejected) return;
    this.emit();
    await done;
  }
  clearConnectionProblem() {
    if (this.problem === this.connectionProblem) this.problem = "";
    this.connectionProblem = "";
    this.unreachable = false;
  }
  connect(refresh = true, recheckDeniedAccess = false) {
    if (!this.alive || this.accessReloadRequired) return Promise.resolve();
    if (!this.connecting)
      this.connecting = this.openConnection(refresh, recheckDeniedAccess).finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }
  async openConnection(refresh: boolean, recheckDeniedAccess = false) {
    if (refresh) await this.refreshAuthentication();
    if (!this.alive || this.accessReloadRequired) return;
    await this.disconnectSockets();
    if (!this.alive) return;
    await this.registerDraft();
    if (
      !this.alive ||
      this.authRequired ||
      (this.accessDenied && !recheckDeniedAccess) ||
      this.accessReloadRequired
    )
      return;
    try {
      // The first discovery for this Page (or Project content document) takes
      // the dashboard click's request, or the head script's on a direct load.
      const answer = await requestConnect(this.pageId, request, {
        win: this.discovery,
        earlyKey: this.projectId ?? this.pageId,
      });
      if (!this.alive) return;
      if (
        !plainObject(answer) ||
        (answer.identity !== null && !publicIdentity(answer.identity)) ||
        (this.projectId && answer.page_id !== this.pageId) ||
        (typeof answer.page_id === "string" && answer.page_id !== this.pageId)
      )
        throw Error("Invalid Page connection");
      const access = answer.identity === null ? null : connectionAccess(answer.access);
      if (access && this.localPage && answer.documentId !== this.localPage.document_id)
        throw Error("Connected Page identity does not match its local document");
      // Denial and replica replacement stop discovery before opening a socket.
      const connection =
        answer.identity &&
        access?.canRead &&
        !this.needsReplicaReload(replicaKey(access, this.credentialCanWrite))
          ? connectionResponse(answer, answer.identity, access)
          : null;
      if (
        !this.acceptAuthentication({
          identity: answer.identity,
          canWrite: this.credentialCanWrite,
        }) ||
        !access
      )
        throw Object.assign(Error(this.authProblem), { status: 401 });
      await this.applyPageAccess(access);
      if (!this.alive || !connection) return;
      this.connection = connection;
      // Counts accepted connections, so a reader can tell a reconnect from
      // the connection it already saw (projects.ts watchPageLocation).
      this.connectionGeneration = (this.connectionGeneration ?? 0) + 1;
      // Only the owner can open a trashed Page; it is a read-only preview.
      this.trash = connection.trash ?? null;
      if (connection.recovery?.code === "page_recovery_blocked")
        this.problem = connection.recovery.message;
      if (this.localPage && !this.localPage.resetReplica)
        await this.persistLocal({ canWrite: this.canWrite });
      if (this.accessDenied || this.accessReloadRequired) return;
    } catch (error) {
      const info = failureInfo(error);
      if (!(await this.applyRefusal(classifyRefusal(error))))
        if (this.alive && info.status === 401 && !this.authRequired) this.requireSignIn();
      throw error;
    }
    if (!this.alive) return;
    this.replacePeerProfiles(present(this.connection, "discovery").peerProfiles);
    this.receiveActorProfiles(this.connection, { replace: true });
    this.presencePaused = false;
    this.receiveActivity(present(this.connection, "discovery").activity, { initial: true });
    return this.openPlainConnection();
  }
  /** openConnection's socket: plain Automerge sync frames (sync/wire.ts)
   * after the WebSocket opens. HTTP authentication admits it; the host checks
   * access on every frame. */
  async openPlainConnection() {
    // The tab parked during discovery: open no socket until it shows.
    if (this.parked) return;
    const address = pageSyncAddress(
      this.pageId,
      location.href,
      this.activityEpoch,
      this.buildFeatures,
    );
    address.searchParams.set("sender", String(this.senderId));
    const socket = new WebSocket(address);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("close", (event) => {
      const outcome = admissionCloseOutcome(event);
      if (outcome) this.socketOutcomes.set(socket, outcome);
    });
    this.sockets.add(socket);
    try {
      await this.handshakeWithDeadline(socket, () => socketOpened(socket));
      if (
        !this.alive ||
        this.authRequired ||
        this.accessDenied ||
        this.accessReloadRequired ||
        !this.sockets.has(socket)
      ) {
        socket.close();
        this.sockets.delete(socket);
        this.reconnect({ type: "handshakeEnded" });
        return;
      }
      this.reconnect({ type: "admitted" });
      const transport = socketTransport(socket);
      transport.onClose(() => this.socketDisconnected(socket));
      present(this.backend, "sync backend").addConnection(transport, {
        hostId: present(this.connection, "discovery").serverSenderId,
      });
      this.socketAdmittedAt.set(socket, this.now());
      if (this.handle) {
        this.openComments();
        this.commentsOpen({ type: "reconnected" });
        this.openSources();
      }
      this.clearConnectionProblem();
      this.syncStatus({ type: "admitted" });
      if (this.handle) this.startCatchUp();
      // A receipt that outlasted its transient retries starts over now that
      // the host answers; any other receipt keeps its own retry budget.
      if (this.handle) this.queueSaved({ restart: !!this.receiptState?.outage });
      else {
        this.renderStatus();
        this.emit();
      }
    } catch (error) {
      const current = this.sockets.delete(socket);
      socket.close();
      if (!current) return;
      this.clearPresence();
      const admission = this.socketOutcomes.get(socket);
      if (admission?.retry === "stop") throw signingKeyRefused(admission, error);
      if (admission)
        throw Object.assign(Error(failureInfo(error).message, { cause: error }), {
          admission,
        });
      throw error;
    }
  }
  /** `open` (the socket opening) under the reconnect machine's deadline. The
   * machine's `abandonHandshake` effect (a timeout, or Retry while opening)
   * rejects this with a transient failure and closes the socket, so the
   * attempt ends like one whose socket closed. Any other failure ends the
   * handshake state here; the caller classifies it. */
  handshakeWithDeadline<T>(socket: WebSocket, open: () => Promise<T>) {
    let abandoned = false;
    const setup = open();
    const deadline = new Promise<never>((_, reject) => {
      this.handshake = {
        socket,
        // A timeout is a transient failure, so the attempt takes the backoff.
        // Resume, halt and a socket outcome already decided what follows, so
        // the attempt only settles (HANDSHAKE_ABANDONED) and schedules nothing.
        abandon: (reason) => {
          abandoned = true;
          reject(
            reason === "timeout"
              ? Object.assign(Error("The sync connection didn't answer. Retrying."), {
                  code: "NETWORK_ERROR",
                  reason: "handshake_timeout",
                })
              : Object.assign(Error(`The sync handshake was abandoned (${reason})`), {
                  code: "HANDSHAKE_ABANDONED",
                  reason,
                }),
          );
          socket.close();
        },
      };
    });
    this.reconnect({ type: "handshake" });
    return Promise.race([setup, deadline]).then(
      (opened) => {
        if (this.handshake?.socket === socket) this.handshake = undefined;
        return opened;
      },
      (error) => {
        if (this.handshake?.socket === socket) this.handshake = undefined;
        if (!abandoned) this.reconnect({ type: "handshakeEnded" });
        throw error;
      },
    );
  }
  /** Retry after a failed attempt or socket, unless the phase stops sync.
   * `refused` says the host's admission closed a socket that never proved
   * stable; `retryAfterMs` is the wait the host's answer asked for. Returns
   * the reconnect state's name. */
  scheduleReconnect({
    refused = false,
    retryAfterMs,
    busy = false,
  }: { refused?: boolean; retryAfterMs?: number; busy?: boolean } = {}) {
    if (this.alive && !this.authRequired && !this.accessDenied && !this.accessReloadRequired)
      this.reconnect({
        type: "failed",
        refused,
        ...(busy && { busy: true }),
        ...(typeof retryAfterMs === "number" &&
          Number.isSafeInteger(retryAfterMs) &&
          retryAfterMs > 0 && { retryAfterMs }),
      });
    return this.reconnect$.snapshot().name;
  }
  /** An explicit Retry, an online event, a re-authentication or a first
   * open: clear the backoff and any refusal or pause, then attempt now. A
   * stalled handshake is abandoned first, and the new attempt waits for that
   * connect() to settle so it gets its own socket rather than the stuck one. */
  async retryConnection(options?: Parameters<PageSession["attemptConnection"]>[0]) {
    // A parked tab reconnects when it shows, not on `online` or a renewal.
    if (this.reconnect({ type: "resume" }).rejected) return;
    if (this.connecting) await this.connecting.catch(() => {});
    return this.attemptConnection(options);
  }
  /** One connection attempt. A failure that may pass schedules the next. */
  async attemptConnection({ recheckDeniedAccess = false, retryReceipt = false } = {}) {
    try {
      await this.connect(true, recheckDeniedAccess);
    } catch (error) {
      const info = failureInfo(error);
      if (!this.alive || this.accessReloadRequired || this.accessDenied) return;
      if (info.code === "PAGE_ACCESS_CHANGED") return;
      // The tab parked while this attempt ran; showing it tries again.
      if (this.parked) return;
      // Resume or halt ended this attempt; what follows was decided there.
      if (info.code === "HANDSHAKE_ABANDONED") return;
      if (info.admission?.code === "page_deleted") {
        await this.markDeleted();
        return;
      }
      if (info.admission?.retry === "stop") {
        this.refuseNative(info.admission);
        return;
      }
      // Discovery's 409 for a Page stored in a format the host doesn't open.
      if (info.status === 409) this.stepFormat({ type: "refused", code: info.code });
      // Discovery classified its own answer. Only page_deleted marks a
      // deletion, so a 404 from another request (registration, tools) doesn't.
      const refusal = classifyRefusal(error);
      if (refusal) await this.applyRefusal(refusal);
      else if (info.status === 401) this.requireSignIn(this.authProblem || undefined);
      else if (isUnansweredFailure(error) || (info.admission && !countsAsRefusal(info.admission))) {
        // The host may be restarting, briefly busy or slow to answer. Retry
        // quietly; the reconnect machine reports an outage if this lasts.
        this.showUnreachable();
        this.scheduleReconnect({
          refused: countsAsRefusal(info.admission),
          retryAfterMs: info.retryAfterMs,
          busy: isBusyClose(info.admission),
        });
      } else {
        this.showConnectionProblem(info.message);
        // An admission close during the handshake is a refusal; the next
        // attempt's discovery still stops on a definitive answer.
        if (connectionFailureRetries(error))
          this.scheduleReconnect({
            refused: countsAsRefusal(info.admission),
            retryAfterMs: info.retryAfterMs,
            busy: isBusyClose(info.admission),
          });
      }
    } finally {
      // HTTP receipts can recover even if sync still cannot reconnect.
      if (
        retryReceipt &&
        this.alive &&
        !this.authRequired &&
        !this.accessDenied &&
        !this.accessReloadRequired
      )
        this.queueSaved({ restart: true });
    }
  }
  get editsPaused() {
    return this.editPauses.size > 0;
  }
  /** Stop or resume local edits for one reason without touching sync. Edits
   * already made keep saving, so a reload can wait for them. Edits resume only
   * when every reason is released. */
  pauseEdits(reason: string, paused = true) {
    if (this.editPauses.has(reason) === paused) return;
    if (paused) this.editPauses.add(reason);
    else this.editPauses.delete(reason);
    this.updateCapabilities();
    this.emit();
  }
  observeChange(fn: (event: ChangeEvent) => void) {
    this.observers.add(fn);
    return () => this.observers.delete(fn);
  }
  holdRemote() {
    this.composing++;
    return () => {
      this.composing = Math.max(0, this.composing - 1);
      if (!this.composing && this.deferredBefore) {
        const { doc: before, catchUp } = this.deferredBefore;
        const after = present(this.doc, "Page document");
        this.deferredBefore = null;
        const event: ChangeEvent = {
          doc: after,
          handle: present(this.handle, "Page handle"),
          remote: true,
          catchUp,
          patches: A.diff(after, A.getHeads(before), A.getHeads(after)),
          patchInfo: { before, after, source: "change" },
        };
        this.notify(this.observers, event);
        this.emit();
      }
    };
  }
  change(fn: A.ChangeFn<SessionDoc>) {
    if (!this.alive) throw Error("Page closed");
    if (!this.canWrite) throw Error("This Page is read only");
    return this.#write(this.handle, (doc) => fn(doc as SessionDoc));
  }
  /** One local change to `handle`, with its receipt. */
  #write(handle: ClientHandle | undefined, fn: Parameters<ClientHandle["change"]>[0]) {
    this.localDepth++;
    try {
      const stored = present(handle, "document handle").change((doc) => {
        fn(doc);
        // Every local write repairs a stamp left incomplete by concurrent
        // first stamps, in the same change.
        stampFeatures(doc);
      });
      this.localWriteEpoch += 1;
      if (this.schemaCheckpoint === "written") {
        this.schemaCheckpoint = undefined;
        this.schemaCheckpointEpoch = null;
        this.emit();
      }
      this.queueSaved({ edit: true });
      const receipt = this.receiptState;
      Promise.resolve(stored).catch((error) => {
        if (
          !this.alive ||
          !receipt ||
          receipt !== this.receiptState ||
          receipt.revision !== this.receiptRevision
        )
          return;
        this.localProblem = error.message;
        this.problem = error.message;
        this.showReceiptState();
      });
      return stored;
    } finally {
      this.localDepth--;
    }
  }
  /** Write one comment action to the comments document. The Page is never
   * written; anchors resolve against it as this replica holds it now. */
  comment(
    input: Parameters<typeof applyComment>[1],
    nativeSpans?: Parameters<typeof applyComment>[3],
  ) {
    if (!this.alive) throw Error("Page closed");
    if (!this.canComment) throw Error("Commenting is not available on this Page right now");
    const page = this.doc;
    // The composer's draft is its spans, written as they are.
    return this.#write(this.commentsHandle, (doc) =>
      // Only the comments handle supplies this draft. SyncClient itself is document agnostic.
      applyComment(
        doc as import("../model/comments-doc.ts").CommentsDoc,
        input,
        this.identity,
        nativeSpans,
        {
          page,
          role: this.access?.role,
        },
      ),
    );
  }
  /**
   * Open the Page's comments document on this replica: the comments-open
   * machine (comments-open-machine.ts) drives lookups, retries and failure.
   * It syncs over the same socket as the Page. The document ID comes from
   * discovery, or from the local record once a discovery named it, so an
   * offline reopen finds the copy this browser stored.
   */
  openComments(
    documentId = this.connection?.commentsDocumentId ?? this.localPage?.comments_document_id,
  ) {
    // A hidden Page's comments document stays closed.
    if (!documentId || !this.repo || this.hidden) return;
    this.commentsOpen({ type: "open", id: documentId });
  }
  /** How long one comments lookup may take before it counts as failed. */
  commentsLookupTimeout = 15000;
  /** Step the comments-open machine and run its effects at the edge. */
  commentsOpen(event: import("./comments-open-machine.ts").CommentsOpenEvent) {
    const result = commentsOpenMachine.step(this.commentsOpen$.snapshot(), event);
    if (result.rejected) return result;
    const before = this.commentsOpen$.snapshot();
    this.commentsOpen$.update(() => result.state);
    for (const effect of result.effects) {
      switch (effect.type) {
        case "lookup":
          this.lookupComments(effect.attempt, effect.id);
          break;
        case "cancel":
          this.commentsLookup?.abort();
          this.commentsLookup = undefined;
          break;
        case "schedule":
          clearTimeout(this.commentsTimer);
          this.commentsTimer = setTimeout(() => {
            this.commentsTimer = undefined;
            this.commentsOpen({ type: "timer", attempt: effect.attempt });
          }, effect.delay);
          break;
        case "clearTimer":
          clearTimeout(this.commentsTimer);
          this.commentsTimer = undefined;
          break;
        case "install":
          void this.installComments(present(this.commentsFound, "comments handle"), effect.attempt);
          break;
      }
    }
    // A replaced or closed document is no longer this replica's.
    if (before.name === "ready" && result.state.name !== "ready") this.commentsHandle = undefined;
    if (
      before.name === "installing" &&
      result.state.name !== "installing" &&
      result.state.name !== "ready" &&
      event.type !== "installRefused" &&
      !this.hidden
    )
      this.pendingComments = undefined;
    // Comments that can't open no longer hold catch-up open.
    if (result.state.name === "failed" && before.name !== "failed") this.catchUp.recheck();
    if (result.state.name !== before.name) {
      this.updateCapabilities();
      this.emit();
    }
    return result;
  }
  /** One lookup in this replica's repo. Its result reaches the machine only
   * as an event naming its attempt, so a cancelled lookup can't install. */
  lookupComments(attempt: number, documentId: string) {
    const repo = this.repo;
    const controller = new AbortController();
    this.commentsLookup = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(this.commentsLookupTimeout),
    ]);
    Promise.resolve()
      .then(() => present(repo, "replica").find(documentId, { signal }))
      .then(
        (handle) => {
          if (this.repo !== repo || controller.signal.aborted) return;
          this.commentsFound = handle;
          this.commentsOpen({ type: "opened", attempt });
        },
        () => {
          if (this.repo !== repo || controller.signal.aborted) return;
          this.commentsOpen({ type: "lookupFailed", attempt });
        },
      );
  }
  /** Adopt the comments document a lookup found. */
  async installComments(handle: ClientHandle, attempt: number) {
    this.commentsFound = undefined;
    if (!handle || !this.alive || this.hidden) {
      if (handle?.documentId)
        this.commentsOpen({ type: "installRefused", attempt, id: handle.documentId });
      return;
    }
    // While its checks run, the found document waits where a retirement's
    // capture reads it (#liveCommentsDoc), and nothing renders from it.
    this.pendingComments = handle;
    // Another tab may have retired or replaced this copy since this one
    // opened. Check the stored entry before the handle is adopted or anything
    // renders from it, on every install.
    const current = this.#localFence();
    const standing = await this.#storedStanding({
      grant: this.replicaKey,
      revision: this.access?.revision,
    });
    // A retirement in this tab captured the waiting document. It stays there
    // for Try again until the release lets it go.
    if (this.hidden) {
      this.commentsOpen({ type: "installRefused", attempt, id: handle.documentId });
      return;
    }
    if (this.pendingComments === handle) this.pendingComments = undefined;
    const opened = this.commentsOpen$.snapshot();
    // A superseded lookup or replaced document drops silently so it cannot
    // interfere with a newer install (even one that also starts at attempt 1).
    if (
      opened.name !== "installing" ||
      opened.attempt !== attempt ||
      opened.id !== handle.documentId
    )
      return;
    // A replaced replica or closed session refuses this install cleanly.
    if (!current() || !this.alive) {
      this.commentsOpen({ type: "installRefused", attempt, id: handle.documentId });
      return;
    }
    if (standing === "revoked" || standing === "deleted") {
      // Retire this tab too. The retirement captures the found document in
      // the same step that hides the Page, so its unsent comments reach the
      // archive and nothing renders them.
      this.pendingComments = handle;
      this.commentsOpen({ type: "installRefused", attempt, id: handle.documentId });
      if (standing === "deleted") await this.markDeleted();
      else await this.revoke();
      if (!this.hidden && this.pendingComments === handle) this.pendingComments = undefined;
      return;
    }
    if (standing === "replaced") {
      // Another grant's entry: pause as a checkpoint write would.
      this.commentsOpen({ type: "installRefused", attempt, id: handle.documentId });
      if (["open", "paused"].includes(this.phase$.snapshot().name)) await this.localAccessChanged();
      return;
    }
    this.commentsHandle = handle;
    this.savedCommentHeads = storedHeads(this.localPage?.comment_saved_heads);
    handle.on("change", () => {
      if (this.commentsHandle === handle) this.receiveCommentsChange();
    });
    this.commentsOpen({ type: "installed", attempt, id: handle.documentId });
    // The comments replica may already hold the host's frontier.
    this.catchUp.recheck();
    if (this.localPage && this.localPage.comments_document_id !== handle.documentId)
      try {
        await this.persistLocal({ comments_document_id: handle.documentId });
      } catch (error) {
        const info = failureInfo(error);
        // Another tab retired the copy since this one opened: the write
        // archived this replica's copy, and this tab retires too.
        if (info.code === "LOCAL_PAGE_REVOKED") return void (await this.revoke());
        if (info.code === "LOCAL_PAGE_DELETED") return void (await this.markDeleted());
        if (info.code === "LOCAL_PAGE_ACCESS_CHANGED")
          return void (await this.localAccessChanged());
        this.localProblem = this.problem = info.message;
      }
    if (!this.alive || this.commentsHandle !== handle) return;
    this.observeSchema();
    this.updateCapabilities();
    this.queueSaved();
    this.emit();
  }
  /** Whether the comments document failed to open; the Page says so. */
  get commentsUnavailable() {
    return this.commentsOpen$.snapshot().name === "failed";
  }
  /** Try opening the comments document again, after a visible failure. */
  retryComments() {
    return this.commentsOpen({ type: "retry" });
  }
  actorDisplayName(actor: string) {
    return this.actorNames.get(actor) ?? "Collaborator";
  }
  changeIdentity(hash: string) {
    return this.changeIdentities.get(hash) ?? null;
  }
  actorIdentity(actor: string) {
    return this.actorProfiles.get(actor) ?? null;
  }
  /** The actor the host attested for this change hash, or null. */
  attestedActor(hash: string) {
    return this.attestedChanges.get(hash) ?? null;
  }
  /** Apply host-attested `actorProfiles` and `attestedChanges`. A snapshot
   * (the connect response, or a host message with `snapshot: true`) replaces
   * both maps; a delta adds entries, and a null profile retracts its actor and
   * every hash attested to it. A hash names only the profile it was attested
   * under: a profile that changes, or leaves the capped map, drops its actor's
   * earlier hashes. Malformed entries are dropped one by one. */
  receiveActorProfiles(
    { actorProfiles, attestedChanges }: { actorProfiles?: unknown; attestedChanges?: unknown } = {},
    { replace = false } = {},
  ) {
    const profiles = replace ? new Map<string, ActorProfile>() : this.actorProfiles;
    const changes = replace ? new Map<string, string>() : this.attestedChanges;
    const retracted = new Set<string>();
    const dropped = new Set<string>();
    if (plainObject(actorProfiles))
      for (const [actor, value] of Object.entries(actorProfiles)) {
        const profile = actorProfile(value);
        if (!ACTOR_ID.test(actor) || profile === undefined) continue;
        const previous = profiles.get(actor);
        profiles.delete(actor);
        if (profile) profiles.set(actor, profile);
        else retracted.add(actor);
        if (
          !profile ||
          (previous &&
            (previous.principal !== profile.principal ||
              previous.displayName !== profile.displayName ||
              previous.driver !== profile.driver))
        )
          dropped.add(actor);
        if (profiles.size > MAX_ACTOR_PROFILES) {
          const oldest = profiles.keys().next().value!; // The map exceeds its positive capacity.
          profiles.delete(oldest);
          dropped.add(oldest);
        }
      }
    if (dropped.size)
      for (const [hash, actor] of changes) if (dropped.has(actor)) changes.delete(hash);
    if (plainObject(attestedChanges))
      for (const [hash, actor] of Object.entries(attestedChanges)) {
        if (!CHANGE_HASH.test(hash) || typeof actor !== "string" || !ACTOR_ID.test(actor)) continue;
        if (retracted.has(actor)) continue;
        changes.delete(hash);
        changes.set(hash, actor);
        if (changes.size > MAX_ATTESTED_CHANGES) changes.delete(changes.keys().next().value!);
      }
    this.actorProfiles = profiles;
    this.attestedChanges = changes;
    this.notify(this.presenceObservers);
  }
  watchPresence(fn: () => void) {
    this.presenceObservers.add(fn);
    return () => this.presenceObservers.delete(fn);
  }
  /** Share this tab's caret. It goes out with the next outbound send, after
   * the edits waiting with it, and only the newest value goes. */
  publishPresence(value: import("./wordgard-collaboration.ts").PeerSelectionPayload | null) {
    this.presenceValue = value;
    this.outbound.publish(() => this.broadcastPresence());
  }
  broadcastPresence() {
    const value = this.presenceValue;
    if (
      this.handle &&
      this.alive &&
      !this.authRequired &&
      !this.presencePaused &&
      !this.accessDenied &&
      !this.accessReloadRequired
    )
      try {
        this.handle.broadcast({ kind: "selection", value });
      } catch (error) {
        const info = failureInfo(error);
        this.problem = info.message;
        this.emit();
      }
  }
  publishCommentTyping(threadId: string | null) {
    if (threadId === null) {
      if (this.commentTypingThreadId === null) return;
      this.commentTypingThreadId = null;
      this.commentTypingHeartbeatAt = -Infinity;
      this.#broadcastCommentTyping(null);
      return;
    }
    if (!this.canComment) return;
    const now = this.now();
    if (
      threadId === this.commentTypingThreadId &&
      now - this.commentTypingHeartbeatAt < COMMENT_ACTIVITY.peerTypingHeartbeatMs
    )
      return;
    this.commentTypingThreadId = threadId;
    this.commentTypingHeartbeatAt = now;
    this.#broadcastCommentTyping({ thread_id: threadId });
  }
  #broadcastCommentTyping(value: { thread_id: string } | null) {
    if (
      this.handle &&
      this.alive &&
      !this.authRequired &&
      !this.presencePaused &&
      !this.accessDenied &&
      !this.accessReloadRequired
    )
      try {
        this.handle.broadcast({ kind: "comment-typing", value });
      } catch (error) {
        const info = failureInfo(error);
        this.problem = info.message;
        this.emit();
      }
  }
  clearPresence() {
    this.presencePaused = true;
    this.peers.clear();
    this.commentTypingPeers.clear();
    this.commentTypingThreadId = null;
    this.commentTypingHeartbeatAt = -Infinity;
    this.profiles = {};
    this.agentProgress.clear();
    this.agentPresence.clear();
    this.threadActivity.clear();
    this.activityEpoch = null;
    this.activityRevision = -1;
    clearTimeout(this.activityTimer);
    this.activityTimer = undefined;
    this.notify(this.presenceObservers);
  }
  receiveActivity(message: unknown, { initial = false } = {}) {
    if (
      !this.alive ||
      this.authRequired ||
      this.presencePaused ||
      this.accessDenied ||
      this.accessReloadRequired
    )
      return false;
    const snapshot = activitySnapshot(message, this.now());
    if (
      !snapshot ||
      (!initial &&
        (snapshot.epoch !== this.activityEpoch || snapshot.revision <= this.activityRevision))
    )
      return false;
    this.activityEpoch = snapshot.epoch;
    this.activityRevision = snapshot.revision;
    this.agentProgress = snapshot.progress;
    this.agentPresence = snapshot.agents;
    this.threadActivity = snapshot.threadActivity;
    this.expireActivity();
    this.notify(this.presenceObservers);
    return true;
  }
  expireActivity() {
    clearTimeout(this.activityTimer);
    this.activityTimer = undefined;
    const now = this.now();
    let removed = false;
    for (const items of [
      this.agentProgress,
      this.agentPresence,
      this.threadActivity,
      this.commentTypingPeers,
    ])
      for (const [id, item] of items) {
        if (item.until <= now) {
          items.delete(id);
          removed = true;
        }
      }
    // A caret that has just faded or thread activity that just went stale
    // changes how it renders, with nothing removed.
    const faded =
      [...this.agentPresence.values()].some(
        (item) =>
          item.fadesAt !== null && item.fadesAt <= now && item.fadesAt > this.activityFadedAt,
      ) ||
      [...this.threadActivity.values()].some(
        (item) => item.staleAt <= now && item.staleAt > this.activityFadedAt,
      );
    this.activityFadedAt = now;
    if (removed || faded) this.notify(this.presenceObservers);
    // The host announces no time-based transitions; this timer applies each
    // entry's fade, stale, and expiry transitions on this session's clock.
    const pending = [
      ...[...this.agentProgress.values()].map((item) => item.until),
      ...[...this.agentPresence.values()].flatMap((item) =>
        item.fadesAt !== null && item.fadesAt > now ? [item.until, item.fadesAt] : [item.until],
      ),
      ...[...this.threadActivity.values()].flatMap((item) =>
        item.staleAt > now ? [item.until, item.staleAt] : [item.until],
      ),
      ...[...this.commentTypingPeers.values()].map((item) => item.until),
    ];
    if (pending.length) {
      const next = Math.min(...pending);
      this.activityTimer = setTimeout(() => this.expireActivity(), Math.max(1, next - now));
      this.activityTimer.unref?.();
    }
  }
  replacePeerProfiles(profiles: Record<string, Partial<ActorProfile>>) {
    this.profiles = { ...profiles };
    let removed = false;
    for (const peer of this.peers.keys())
      if (!Object.hasOwn(this.profiles, peer)) {
        this.peers.delete(peer);
        removed = true;
      }
    for (const peer of this.commentTypingPeers.keys())
      if (!Object.hasOwn(this.profiles, peer)) {
        this.commentTypingPeers.delete(peer);
        removed = true;
      }
    if (removed) this.notify(this.presenceObservers);
  }
  ephemeral({
    senderId,
    message,
  }: Pick<ClientHandleEventMap["ephemeral-message"], "senderId" | "message">) {
    if (
      !this.alive ||
      this.authRequired ||
      this.presencePaused ||
      this.accessDenied ||
      this.accessReloadRequired ||
      !plainObject(message)
    )
      return;
    // The sender id is the id the backend reports for the message. The host
    // names every connection (sync/host.ts), and its own messages carry the
    // connect response's serverSenderId.
    if (senderId === this.connection?.serverSenderId) {
      if (message.kind === "page-activity") {
        this.receiveActivity(message);
        return;
      }
      if (message.kind === "identity-profiles") {
        if (plainObject(message.peerProfiles)) {
          const profiles = Object.fromEntries(
            Object.entries(message.peerProfiles).filter(
              (entry): entry is [string, Partial<ActorProfile>] => profileFields(entry[1]),
            ),
          );
          this.replacePeerProfiles(profiles);
        }
        return;
      }
      if (message.kind === "actor-profiles") {
        this.receiveActorProfiles(
          { actorProfiles: message.actorProfiles, attestedChanges: message.attestedChanges },
          {
            replace: message.snapshot === true,
          },
        );
        return;
      }
      if (message.kind === "tool-edit" && Array.isArray(message.heads)) {
        if (!message.heads.every((head: unknown) => typeof head === "string")) return;
        this.toolHints.push({
          heads: message.heads,
          identity: profileFields(message.identity) ? message.identity : undefined,
        });
        this.toolHints = this.toolHints.slice(-64);
        this.resolveToolHints();
        return;
      }
    }
    if (senderId === this.senderId) return;
    if (message.kind === "comment-typing") {
      const profile = this.profiles[senderId];
      if (!profile) return;
      if (message.value === null) {
        if (this.commentTypingPeers.delete(senderId)) this.notify(this.presenceObservers);
        return;
      }
      const value = validatePeerCommentTyping(message.value);
      if (!value) return;
      const now = this.now();
      this.commentTypingPeers.set(senderId, {
        thread_id: value.thread_id,
        at: now,
        until: now + COMMENT_ACTIVITY.peerTypingTtlMs,
        displayName: presenceLabel(profile),
        profile: {
          principal: profile.principal,
          displayName: profile.displayName,
          driver: profile.driver,
        },
      });
      this.expireActivity();
      this.notify(this.presenceObservers);
      return;
    }
    if (message.kind !== "selection") return;
    const profile = this.profiles[senderId];
    if (!profile) return;
    const value = message.value;
    if (
      plainObject(value) &&
      typeof value.block_id === "string" &&
      value.block_id.length <= 128 &&
      typeof value.start === "string" &&
      value.start.length <= 512 &&
      typeof value.end === "string" &&
      value.end.length <= 512 &&
      Array.isArray(value.heads) &&
      value.heads.length <= 100 &&
      value.heads.every((head: unknown) => typeof head === "string" && /^[0-9a-f]{64}$/.test(head))
    ) {
      this.peers.set(senderId, {
        value,
        at: this.now(),
        displayName: presenceLabel(profile),
        profile: {
          principal: profile.principal,
          displayName: profile.displayName,
          driver: profile.driver,
        },
      });
    } else if (value === null) this.peers.delete(senderId);
    this.notify(this.presenceObservers);
  }
  resolveToolHints() {
    this.toolHints = this.toolHints.filter((message) => {
      let pending = false;
      const actor =
        typeof message.identity?.actor === "string"
          ? message.identity.actor || null
          : actorIdOf(message.identity);
      const display = actor
        ? `${agentDisplayName(actor)} · ${message.identity?.displayName || "Collaborator"}`
        : [message.identity?.displayName, message.identity?.driver].filter(Boolean).join(" · ");
      for (const head of message.heads) {
        try {
          const meta = A.inspectChange(present(this.doc, "Page document"), head);
          if (meta && display) {
            this.actorNames.set(meta.actor, display);
            const who = {
              principal: message.identity?.principal,
              displayName: message.identity?.displayName,
              driver: message.identity?.driver,
              ...(actor && { actor }),
              agent: typeof message.identity?.agent === "string" ? message.identity.agent : null,
              session:
                typeof message.identity?.session === "string" &&
                /^[0-9a-f]{16}$/.test(message.identity.session)
                  ? message.identity.session
                  : null,
            };
            this.changeIdentities.set(head, who);
            if (this.changeIdentities.size > 512)
              this.changeIdentities.delete(
                present(this.changeIdentities.keys().next().value, "oldest identity"),
              );
          } else pending = true;
        } catch {
          pending = true;
        }
      }
      return pending;
    });
  }
  /** Start a receipt for the current heads. `edit` when a local edit moved
   * them; remote changes, reconnects and retries only sync. */
  queueSaved({ restart = false, edit = false } = {}) {
    if (!this.alive || this.deleted) return;
    const heads = this.handle ? A.getHeads(present(this.doc, "Page document")) : [];
    const commentHeads = this.commentsHandle
      ? A.getHeads(present(this.commentsDoc, "comments document"))
      : [];
    const blocked = !!(this.authRequired || this.accessDenied || this.accessReloadRequired);
    // Reconnects and duplicate change events don't create new edits.
    // Keep their in-flight HTTP receipt and bounded retry budget intact.
    if (
      !restart &&
      this.receiptState &&
      this.receiptState.revision === this.receiptRevision &&
      this.receiptState.blocked === blocked &&
      !(this.receiptState.localOnly && this.connection) &&
      this.sameReceiptHeads(this.receiptState.heads, heads) &&
      this.sameReceiptHeads(this.receiptState.commentHeads ?? [], commentHeads)
    ) {
      this.showReceiptState();
      return;
    }
    this.cancelReceiptRetry();
    this.receiptRetryAttempts = 0;
    this.receiptRevision = (this.receiptRevision ?? 0) + 1;
    clearTimeout(this.savedTimer);
    // A reported outage stays on screen through new edits until a receipt
    // succeeds; any other receipt problem belongs to the frontier it was for.
    const outage = !!this.receiptState?.outage;
    if (!outage && !blocked && !this.localProblem && this.problem === this.receiptState?.problem)
      this.problem = "";
    this.receiptState = {
      revision: this.receiptRevision,
      heads,
      commentHeads,
      blocked,
      problem: outage ? SAVE_UNCONFIRMED : "",
      outage,
    };
    this.syncStatus({ type: "queued", revision: this.receiptRevision, edit });
    this.showReceiptState();
    this.savedTimer = setTimeout(() => {
      this.savedTimer = undefined;
      void this.saveReceipt();
    }, 300);
  }
  /** A socket was admitted with the Page open: start catch-up for it and ask
   * the host for its frontier. */
  startCatchUp() {
    this.catchUp.admitted();
    this.probeFrontier();
  }
  /** Ask the host for its frontier on this socket, apart from save receipts:
   * a reconnect at unchanged heads queues no receipt, and typing keeps
   * postponing one. The request names heads the host already acknowledged,
   * so it answers at once. It touches no receipt state; a failure leaves
   * catch-up to receipts and its limit. */
  probeFrontier() {
    const attempt = this.catchUp.attempt;
    const heads = this.savedHeads;
    if (!this.handle || !heads.length) return;
    void request(`/api/saved?page=${encodeURIComponent(this.pageId)}&probe=frontier`, {
      signal: AbortSignal.timeout(CATCH_UP_LIMIT_MS),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ heads, schema_features: this.buildFeatures }),
    })
      .then((result) => {
        if (this.alive) this.answerCatchUp(attempt, result);
      })
      .catch(() => {});
  }
  /** Feed the host's frontier from a `/api/saved` answer, asked during
   * `attempt`, to catch-up. A malformed answer is ignored. */
  answerCatchUp(attempt: number, result: unknown) {
    if (!plainObject(result)) return;
    if (!validHeads(result?.durableHeads)) return;
    this.catchUp.answered(attempt, {
      page: [...result.durableHeads],
      comments: validHeads(result.durableCommentHeads) ? [...result.durableCommentHeads] : null,
    });
  }
  /** Whether this replica holds a `{ page, comments }` frontier: it has
   * everything the host had when it answered. The host names comment heads
   * whenever it has a comments document, and then /api/connect names that
   * document too, so this replica opens it. Until it installs, the comments
   * replica can be behind, so it must exist and hold them. A comments
   * document that is closed or failed to open renders nothing and has its own
   * notice; it doesn't hold catch-up open. */
  holdsFrontier({ page, comments }: import("./catch-up-machine.ts").CatchUpFrontier) {
    if (!this.doc || !A.hasHeads(this.doc, page)) return false;
    if (!comments || ["closed", "failed"].includes(this.commentsOpen$.snapshot().name)) return true;
    return !!this.commentsDoc && A.hasHeads(this.commentsDoc, comments);
  }
  sameReceiptHeads(left: readonly string[], right: readonly string[]) {
    return left.length === right.length && left.every((head) => right.includes(head));
  }
  /** Step the sync-status machine and run its slow-save timer effects. A
   * rejected event changes nothing. */
  syncStatus(event: import("./sync-status-machine.ts").SyncStatusEvent) {
    const result = viewerSyncStatusMachine.step(this.sync$.snapshot(), event);
    if (result.rejected) return result;
    this.sync$.update(() => result.state);
    for (const effect of result.effects) {
      clearTimeout(this.slowSaveTimer);
      this.slowSaveTimer = undefined;
      if (effect.type === "startTimer")
        this.slowSaveTimer = setTimeout(() => {
          this.slowSaveTimer = undefined;
          if (!this.alive) return;
          if (this.syncStatus({ type: "elapsed", revision: effect.revision }).rejected) return;
          this.renderStatus();
          this.emit();
        }, effect.ms);
    }
    return result;
  }
  /** Show a `{ label, key, id, retry }` status from sync-status-machine.mjs. */
  showStatus({ label, key, id, retry = false }: StatusPresentation) {
    this.status = label;
    this.statusKey = key;
    this.statusId = id;
    this.statusRetry = retry;
  }
  /** Render `status` from the sync-status machine and the phase's pauses. */
  renderStatus() {
    this.showStatus(
      fullStatus(this.sync$.snapshot(), {
        deleted: this.deleted,
        accessDenied: this.accessDenied,
        accessReloadRequired: this.accessReloadRequired,
        authRequired: this.authRequired,
        formatUnsupported: this.formatGate.name === "stopped",
        localFailed: !!this.localProblem,
        localCopy: !!this.localPage,
        catchingUp: this.catchUp.showing,
      }),
    );
  }
  showReceiptState() {
    this.renderStatus();
    if (
      !this.authRequired &&
      !this.accessDenied &&
      !this.accessReloadRequired &&
      (this.localProblem || this.receiptState?.problem || this.connectionProblem)
    )
      this.problem = this.localProblem || this.receiptState?.problem || this.connectionProblem;
    this.emit();
  }
  cancelReceiptRetry() {
    clearTimeout(this.receiptRetryTimer);
    this.receiptRetryTimer = undefined;
  }
  /** Retry the receipt for `revision` after its bounded wait. `transient`
   * failures wait on the reconnect backoff (receiptRetryDelay). */
  scheduleReceiptRetry(revision: number | undefined, synchronize = false, transient = false) {
    const attempt = this.receiptRetryAttempts ?? 0;
    const delay = receiptRetryDelay(attempt, transient);
    if (
      !this.alive ||
      this.authRequired ||
      this.accessDenied ||
      this.accessReloadRequired ||
      this.deleted ||
      revision !== this.receiptRevision ||
      this.receiptRetryTimer ||
      delay === undefined
    )
      return;
    this.receiptRetryAttempts = attempt + 1;
    this.receiptRetryTimer = setTimeout(() => {
      this.receiptRetryTimer = undefined;
      if (
        this.alive &&
        !this.authRequired &&
        !this.accessDenied &&
        !this.accessReloadRequired &&
        !this.deleted &&
        revision === this.receiptRevision
      )
        void this.saveReceipt({ synchronize });
    }, delay);
  }
  async requestWithRenewal(url: string, options?: RequestInit) {
    try {
      return await request(url, options);
    } catch (error) {
      const info = failureInfo(error);
      if (info.status !== 401) throw error;
      await this.refreshAuthentication();
      if (!this.alive) throw Error("Page closed");
      try {
        return await request(url, options);
      } catch (retryError) {
        const info = failureInfo(retryError);
        if (info.status === 401) this.requireSignIn();
        throw retryError;
      }
    }
  }
  /** Whether `state` names both documents' current heads. */
  receiptCurrent(state: ReceiptState) {
    return (
      this.sameReceiptHeads(state.heads, A.getHeads(present(this.doc, "Page document"))) &&
      this.sameReceiptHeads(
        state.commentHeads ?? [],
        this.commentsHandle ? A.getHeads(present(this.commentsDoc, "comments document")) : [],
      )
    );
  }
  saveReceipt(options = {}) {
    if (!this.alive || !this.handle) return Promise.resolve();
    const heads = A.getHeads(present(this.doc, "Page document"));
    if (!this.receiptState || this.receiptState.revision !== this.receiptRevision) {
      this.receiptState = {
        revision: this.receiptRevision,
        heads,
        commentHeads: this.commentsHandle
          ? A.getHeads(present(this.commentsDoc, "comments document"))
          : [],
        blocked: !!(this.authRequired || this.accessDenied || this.accessReloadRequired),
        problem: "",
      };
      this.syncStatus({
        type: "queued",
        revision: this.receiptRevision ?? 0,
        edit: false,
      });
    } else if (!this.receiptCurrent(this.receiptState)) {
      this.queueSaved();
      return Promise.resolve();
    }
    const state = this.receiptState;
    // Debounce, reconnect, and retry callbacks can meet at the same frontier.
    if (this.activeReceipt?.state === state) return this.activeReceipt.promise;
    const promise = this.performSaveReceipt(state, options).finally(() => {
      if (this.activeReceipt?.state === state) this.activeReceipt = undefined;
    });
    this.activeReceipt = { state, promise };
    return promise;
  }
  async performSaveReceipt(state: ReceiptState, { synchronize = false } = {}) {
    const revision = this.receiptRevision;
    const receipt = revision ?? 0;
    const isCurrent = () => {
      if (
        !this.alive ||
        this.deleted ||
        this.authRequired ||
        this.accessDenied ||
        this.accessReloadRequired ||
        revision !== this.receiptRevision ||
        state !== this.receiptState
      )
        return false;
      if (!this.receiptCurrent(state)) {
        // A change can reach the handle before its notification reaches us.
        this.queueSaved();
        return false;
      }
      return true;
    };
    try {
      await present(this.repo, "replica").flush();
      // Every store the flush waited for has asked to be sent. The host can
      // only acknowledge heads it has, so start their rounds now.
      this.outbound.flush();
      // A replica holding edits the host hasn't acknowledged checkpoints
      // them as pending before it asks: a tab killed before the receipt
      // lands lists its copy as unsaved on the next load. A replica with
      // none writes nothing until the acknowledgement. It still reads the
      // stored entry, so another tab's deletion, revocation or grant change
      // stops it here as the write would.
      if (this.sync$.snapshot().pending) {
        await this.persistLocal({ pending: true });
        if (!isCurrent()) return;
        if (this.problem === this.localProblem) this.problem = "";
        this.localProblem = "";
      } else if (this.localPage && !this.hidden) {
        const standing = await this.#storedStanding({ grant: this.replicaKey });
        if (standing === "deleted") return void (await this.markDeleted());
        if (standing === "revoked") return void (await this.revoke());
        if (standing === "replaced") return void (await this.localAccessChanged());
      }
      if (!isCurrent()) return;
    } catch (error) {
      const info = failureInfo(error);
      if (info.code === "LOCAL_PAGE_DELETED") {
        await this.markDeleted();
        return;
      }
      if (info.code === "LOCAL_PAGE_REVOKED") {
        await this.revoke();
        return;
      }
      if (info.code === "LOCAL_PAGE_ACCESS_CHANGED") {
        await this.localAccessChanged();
        return;
      }
      if (!isCurrent()) return;
      this.localProblem = this.problem = info.message;
      state.problem = info.message;
      this.renderStatus();
      this.emit();
      return;
    }
    try {
      if (!isCurrent()) return;
      if (this.localPage && !this.connection) {
        state.localOnly = true;
        this.syncStatus({
          type: "stalled",
          revision: receipt,
          localCopy: true,
        });
        this.renderStatus();
        this.emit();
        return;
      }
      if (synchronize) {
        // A sync request can time out while its WebSocket stays open. Re-arm
        // catch-up on that connection without replacing the live document or
        // resetting this receipt's bounded retry budget.
        for (const handle of [this.handle, this.commentsHandle].filter(
          (handle) => handle !== undefined,
        )) {
          await present(this.backend, "sync backend").synchronizeTree(
            present(documentIdToBinary(handle.documentId), "binary document ID"),
            {
              create: true,
            },
          );
          if (!isCurrent()) return;
        }
        if (!isCurrent()) return;
      }
      // Catch-up is not a durability receipt; the host must still
      // acknowledge these exact heads after its storage barrier.
      const heads = state.heads;
      const commentHeads = state.commentHeads ?? [];
      // The answer proves catch-up only for the socket it was asked on.
      const catchUpAttempt = this.catchUp.attempt;
      const result = await this.requestWithRenewal(
        `/api/saved?page=${encodeURIComponent(this.pageId)}`,
        {
          // A lost response must not leave the UI at Saving forever. The host
          // retains ownership of any persistence already in progress.
          signal: AbortSignal.timeout(30_000),
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // The host refuses a receipt for edits it won't accept because this
          // build lacks a feature the Page is stamped with.
          body: JSON.stringify({
            heads,
            ...(commentHeads.length && { comment_heads: commentHeads }),
            schema_features: this.buildFeatures,
          }),
        },
      );
      if (!isCurrent()) return;
      if (
        !plainObject(result) ||
        !Array.isArray(result.durableHeads) ||
        (heads.length > 0 && result.durableHeads.length === 0) ||
        !result.durableHeads.every(
          (head: unknown) => typeof head === "string" && /^[0-9a-f]{64}$/.test(head),
        )
      )
        throw Error("Invalid durability receipt");
      // A successful receipt waits for these requested heads and flushes them.
      // The host frontier may already descend from them, so exact membership
      // in its newer durableHeads cannot decide whether this client is saved.
      this.savedHeads = heads;
      this.savedCommentHeads = commentHeads;
      if (this.problem === state.problem) this.problem = "";
      state.problem = "";
      state.outage = false;
      this.receiptOutageSince = null;
      this.syncStatus({ type: "acknowledged", revision: receipt });
      this.answerCatchUp(catchUpAttempt, result);
      this.cancelReceiptRetry();
      this.receiptRetryAttempts = 0;
      await this.persistLocal({
        pending: false,
        ...(commentHeads.length && { comment_saved_heads: commentHeads }),
        localEdits: afterAcknowledgement(
          present(this.doc, "Page document"),
          this.localEditsWithActor(),
          heads,
          {
            replica: this.replicaId,
            actor: this.actor(),
          },
        ),
      });
      if (!isCurrent()) return;
      if (this.problem === this.localProblem) this.problem = "";
      this.localProblem = "";
      this.showReceiptState();
    } catch (error) {
      const info = failureInfo(error);
      if (isCurrent()) {
        // A marker another tab wrote while the receipt was out meets this
        // write; it stops the session as the write before the request would.
        if (info.code === "LOCAL_PAGE_DELETED") {
          await this.markDeleted();
          return;
        }
        if (info.code === "LOCAL_PAGE_REVOKED") {
          await this.revoke();
          return;
        }
        if (info.code === "LOCAL_PAGE_ACCESS_CHANGED") {
          await this.localAccessChanged();
          return;
        }
        // The receipt route answers a missing Page as page_access_denied;
        // page_deleted reaches only the owner and current members.
        const refusal = classifyRefusal(error);
        if (refusal === "access" || refusal === "deleted") {
          await this.applyRefusal(refusal);
          return;
        }
        if (refusal) await this.applyRefusal(refusal);
        if (info.code === "schema_unsupported") {
          // Retrying can't help: these edits need a build with the feature.
          // Scope comments-only refusals to comments so Page editing stays open.
          if (info.document === "comments") this.stepCommentsSchema({ type: "refused" });
          else this.stepSchema({ type: "refused" });
          this.syncStatus({
            type: "stalled",
            revision: receipt,
            localCopy: !!this.localPage,
          });
          this.renderStatus();
          this.showReceiptState();
          return;
        }
        if (info.status === 401) this.requireSignIn();
        if (!this.authRequired && !this.accessDenied && !this.accessReloadRequired) {
          this.syncStatus({
            type: "stalled",
            revision: receipt,
            localCopy: !!this.localPage,
          });
          this.renderStatus();
          if (isTransientFailure(error)) {
            // The host may be restarting: retry without a banner. It is an
            // outage once the run of transient failures has lasted
            // OUTAGE_MS, or this receipt's retries are spent; the next
            // admitted connection then restarts the receipt.
            const now = this.now();
            this.receiptOutageSince ??= now;
            state.outage =
              now - this.receiptOutageSince >= OUTAGE_MS ||
              receiptRetryDelay(this.receiptRetryAttempts ?? 0, true) === undefined;
            if (this.problem === state.problem) this.problem = "";
            state.problem = state.outage ? SAVE_UNCONFIRMED : "";
            if (state.outage && !this.localProblem) this.problem = state.problem;
            this.scheduleReceiptRetry(revision, synchronize, true);
          } else {
            state.outage = false;
            state.problem = info.message;
            if (!this.localProblem) this.problem = info.message;
            if (!info.status || info.status === 409 || info.status >= 500)
              this.scheduleReceiptRetry(
                revision,
                synchronize || (info.status === 409 && info.message === MISSING_EDITS_MESSAGE),
              );
          }
        }
        this.showReceiptState();
      }
    }
  }
  /** Settles once the close and everything later added to it have settled,
   * then rejects with the close's failure, if any. This is the only way to
   * wait for a close: a late deletion can extend it after it starts, so it
   * reads the close again after each settle until the close stops changing.
   * Settles at once when nothing is closing. */
  async closeSettled(): Promise<void> {
    for (;;) {
      const closing = this.#closing;
      const [result] = await Promise.allSettled([closing]);
      if (this.#closing !== closing) continue;
      if (result.status === "rejected") throw result.reason;
      return;
    }
  }
  /** Leave the session. Through the drain it keeps syncing until its
   * receipt or CLOSE_DRAIN_MS; otherwise it writes its final checkpoint at
   * once. Either way it then releases the backend. Returns closeSettled(). */
  leave({ drain = true } = {}) {
    // A retired copy's sockets are closed: nothing it queued may go out.
    if (this.alive) this.outbound.flush();
    const phase = this.phase$.snapshot();
    // An access reload owns this close: it ends after archiving and the
    // replacement open. If archiving fails, the replica is live again, so
    // leave it then.
    if (phase.name === "checkpointing" && phase.archive)
      this.#closing = present(this.#archiving, "archive operation").then(
        () => this.#released,
        () => {
          // This leave replaces #closing, so closeSettled() callers see its
          // failure. The returned promise is a second handle on it.
          if (this.alive) this.leave({ drain }).catch(() => {});
        },
      );
    // The host leaves a session once; a draining session is already leaving.
    else if (phase.name !== "draining") {
      const { rejected, done } = this.dispatch(
        { type: "leave", drain },
        drain ? undefined : () => this.#recordLeave(),
      );
      if (!rejected) this.#closing = done;
    }
    return this.closeSettled();
  }
  close() {
    return this.leave({ drain: false });
  }
  /** The owner restored this previewed Page: the reader preview leaves
   * through the drain so the writer replica can open. Returns the close, or
   * undefined when a paused preview can't restore. */
  restore() {
    const phase = this.phase$.snapshot().name;
    if (phase !== "open" && phase !== "paused") return undefined;
    this.outbound.flush();
    const { rejected, done } = this.dispatch({ type: "restore" });
    if (rejected) return undefined;
    this.#closing = done;
    return this.closeSettled();
  }
  async releaseLocal() {
    this.#localEpoch++;
    await this.disconnectSockets();
    try {
      await this.repo?.shutdown();
    } catch {}
    if (this.backend && this.backend !== this.repo) {
      try {
        await this.backend.close();
      } catch {}
    }
    try {
      await this.storage?.close();
    } finally {
      this.local?.release();
      // The replica goes, and with it any comments, sources or view lookup.
      this.commentsOpen({ type: "close" });
      this.sources.close();
      this.#clearStateRetry();
      this.viewState.close();
      this.views.close();
      this.tables.close();
      this.repo = this.backend = this.storage = this.local = undefined;
      this.commentsHandle = this.pendingComments = undefined;
    }
  }
}
