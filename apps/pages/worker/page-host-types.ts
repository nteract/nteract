import type { WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import { isMap } from "../model/view-record.ts";
import { HttpError, readJson } from "./auth.ts";
import type { authenticate, withDomainAccess } from "./auth.ts";
import type { renderIdentity } from "./render-links.ts";
import type { downloadIdentity } from "./asset-downloads.ts";
import type { uploadIdentity } from "./asset-uploads.ts";
import type { AccessMetadata } from "./access.ts";
import type { LifecycleMetadata, LifecycleOperation, ReceiptSummary } from "./page-lifecycle.ts";
import type { TrashRecord } from "./trash.ts";
import type { ViewState } from "./view-lifecycle.ts";
import type { resolveOrganizationMember } from "./organization-members.ts";
import type { hibernatingSocketTransport } from "../sync/wire.ts";
import type { UsageSession } from "./usage-session.ts";
import type { ParentAccessSnapshot, ProjectAccessSnapshot } from "./project-access.ts";
import { AfterQueue } from "./serial-queue.ts";

export type HostHandle = import("../sync/host-handle.ts").HostHandle;

type CompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
type Attachment = import("../types/pages.d.ts").PagesSocketAttachment;
type PlainConnection = import("./plain-sync.ts").PlainConnection;

export const PAGE_ALARM_BACKOFF_KEY = "host/alarm-backoff";
/** When the Page's JSON card is next due from its alarm (cardDuePass). */
export const CARD_DUE_KEY = "host/card-due";

export type PreparedAccess =
  | {
      snapshotImage?: never;
      args: Record<string, unknown>;
      identity: PageIdentity;
      picked?: Awaited<ReturnType<typeof resolveOrganizationMember>>;
      pickError?: unknown;
    }
  | {
      // After bucket I/O, repeat identification and the caller's Project lookup.
      identity?: never;
      picked?: never;
      pickError?: never;
      args: Record<string, unknown>;
      snapshotImage: import("./image-assets.ts").StoredImageMetadata;
    };

export type AuthenticatedConnection = PlainConnection & {
  senderId: string;
  identity: Partial<CompactIdentity> & { principal: string };
};

export type HibernatedAttach = {
  ws: WorkerSocket;
  att: Attachment;
  labels?: import("./usage.ts").UsageLabels;
  rehydrated?: boolean;
};

export type SocketWire = { disconnect(code?: number, reason?: string): Promise<void> };

export type HibernatedEntry = {
  ws: WorkerSocket;
  wire: SocketWire;
  conn: AuthenticatedConnection;
  controller: ReturnType<typeof hibernatingSocketTransport>;
  started: number;
  reauthAt?: number;
  joined: Set<string>;
  joinedStored: boolean;
  sessionCheck: Attachment["sessionCheck"];
  usageSession: UsageSession;
  syncUsage: Pick<
    import("./usage.ts").UsageEventInput,
    "surface" | "identity" | "labels" | "pageId"
  >;
};

export type ProjectAccessResolution = {
  listing?: boolean;
  owner: string | undefined;
  pageId: string | null | undefined;
  snapshot: ProjectAccessSnapshot | null;
  parents: ParentAccessSnapshot[];
  scan?: string;
  /** Nothing inherited could be read: neither `snapshot` nor `parents` holds. */
  unavailable: boolean;
  /** An ancestor Page could not be read; `snapshot` still holds. */
  parentsUnavailable?: boolean;
};

export type ViewEntry = {
  uuid: string;
  handle: HostHandle | undefined;
  state: ViewState;
  queue: Promise<void>;
  /** Set when boot recovery deferred a pending view intent on history capacity
   * so boot does not release an uninitialized view slot holding that intent. */
  recoveryDeferred?: boolean;
};

export type PageToolCall = {
  operation: string;
  arguments?: Record<string, unknown>;
  asset_hints?: unknown;
  source_copies?: unknown;
  project_content?: boolean;
  _owner?: unknown;
};

export type LifecycleReceipt = ReceiptSummary & Record<string, unknown>;

export type LifecycleJournalEntry = {
  operation: LifecycleOperation;
  fingerprint: string;
  revision: number;
  receipt: LifecycleReceipt;
  at: number;
};

export type PendingLifecycle = {
  operation: LifecycleOperation;
  key: string;
  record: LifecycleJournalEntry;
  metadata?: PageHostRecord;
};

export type LifecycleContext = {
  identity?: PageIdentity;
  key?: string;
  digest?: string;
  recorded?: LifecycleJournalEntry;
  record?: LifecycleJournalEntry;
  pending?: PendingLifecycle;
  next?: PageHostRecord;
  receipt?: LifecycleReceipt;
  intent?: PageCreationIntent;
  /** What a preview says of the live tables on the Page. */
  tables?: import("./page-tables.ts").TableSurvey | null;
};

export type PageIdentity =
  | Awaited<ReturnType<typeof withDomainAccess<ReturnType<typeof renderIdentity>>>>
  | Awaited<ReturnType<typeof withDomainAccess<ReturnType<typeof downloadIdentity>>>>
  | Awaited<ReturnType<typeof withDomainAccess<ReturnType<typeof uploadIdentity>>>>
  | Awaited<ReturnType<typeof authenticate>>;

/**
 * How a socket differs from a signed-in reader's (`Page.connect`). Each is
 * unset for a viewer's socket.
 */
export type SocketTerms = {
  /** The member types the client must declare it reads, in place of
   * MEMBER_TYPES (host-support.ts requireReadableDocuments). */
  requiredTypes?: readonly string[];
  /** The only document kinds the connection reads (PlainConnection). */
  readableKinds?: ReadonlySet<string>;
  /** Every change the connection sends is stripped before admission
   * (PlainConnection). */
  readOnly?: true;
  /** `false` keeps the connection out of presence: no profile, no ephemeral
   * frame in or out (HostConnection), and opening or closing it starts no
   * presence, activity or comment inbox work. */
  ephemeral?: false;
  /** The renewed identity, every 15 seconds, in place of authenticating the
   * upgrade request again. A socket with its own renewal never hibernates,
   * nor does one with any other term: a hibernated socket's attachment
   * carries none of them. */
  renew?: () => Promise<PageIdentity>;
};

export type PageHostRecord = AccessMetadata &
  LifecycleMetadata & {
    documentId: string;
    pageId: string;
    owner: string;
    recordStorage: string;
    /** Normative promise to withdraw listing authority before mutation, even after restart. */
    memberListing?: 1;
    trash?: TrashRecord & { receipt: LifecycleReceipt };
    deletion?: boolean | null | { key?: string; fingerprint?: string; receipt: LifecycleReceipt };
    recordStorageMigratedFrom?: string;
    comments_doc?: string;
    sources_doc?: string;
    documentFormats?: Record<string, number>;
    registration?: string;
    creator?: { principal: string; displayName?: string };
    createdReceipt: {
      page_id: string;
      document_id?: string;
      title?: string;
      heads: string[];
      revision?: string;
      [field: string]: unknown;
    };
  };

export type PageCreationIntent = { metadata: PageHostRecord; bytes: Uint8Array };

export function loadedPageValue<T>(value: T | undefined | null, name: string): T {
  if (value == null) throw Error(`Page ${name} is unavailable`);
  return value;
}

export async function pageArguments(request: Request): Promise<Record<string, unknown>> {
  const input = await readJson(request);
  if (!isMap(input)) throw new HttpError(400, "Page arguments must be an object");
  return input;
}

export const finishPageRequest = (result: Response | AfterQueue<Response>) =>
  result instanceof AfterQueue ? result.finish() : result;

export function trashedMetadata(metadata: PageHostRecord | undefined) {
  if (!metadata?.trash) throw new Error("A trashed Page must have a Trash record");
  return { ...metadata, trash: metadata.trash };
}
