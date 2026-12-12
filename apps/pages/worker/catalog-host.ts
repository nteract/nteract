import type { CatalogHostEnv } from "./host-env.ts";
import { configuredStarters, isStarter, starters } from "../shared/starter-pages.ts";
import {
  populateStarterDashboard,
  starterMarkdown,
  storeDashboardDataset,
} from "./starter-pages.ts";
import type { LifecycleOperation as CatalogLifecycleOperation } from "./operation-intent.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { prepareQueuedPagesSecrets, withPagesSecrets } from "./sts-secrets.ts";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import type { LocationEntry } from "../model/location.ts";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { forwarded } from "./gateway-forward.ts";
import {
  callerLifecycleArguments,
  validateCreateInput,
  validateMoveInput,
} from "./page-request.ts";
import * as A from "@automerge/automerge";
import { REPLAYED_RECEIPT_HEADER } from "./usage.ts";
import {
  authenticate,
  accountIdentity,
  requireWrite,
  HttpError,
  errorResponse,
  logFailure,
  json,
  readJson,
} from "./auth.ts";
import { inspectOperation, reserveOperation } from "./operation-journal.ts";
import { STORAGE_KEYS_PER_CALL } from "./storage-guard.ts";
import { readResponseJson } from "./tool-deadline.ts";
import { operationKey, fingerprint } from "./mutations.ts";
import { identityAudienceKeys } from "./organization-access.ts";
import {
  capacityFor,
  catalogTitle,
  countCapacity,
  countSlot,
  intentState,
  listAll,
  knownRevision,
  lifecycleSlot,
  lifecycleSlotKey,
  observedLifecycleRevision,
  lifecycleIndexItem,
  projectLifecycle,
  pruneTombstonedTrash,
  refreshCatalogTitle,
  releaseLifecycleSlot,
  runSlot,
  trashFields,
} from "./catalog.ts";
import { holdsSlot, operationIntent, replies } from "./operation-intent.ts";
import { acceptedTime, laterTime, validTime } from "./content-activity.ts";
import { searchIndexEnabled, searchIndexEpoch } from "./search-gate.ts";
import { commentInboxEnabled } from "./comment-inbox-gate.ts";
import { allowedPageCards, parsePageCardIds } from "./page-cards.ts";
import {
  NO_TIMING,
  TIMING_REQUEST_HEADER,
  attachTiming,
  createTiming,
  timingFor,
} from "./server-timing.ts";
import {
  pageTagsDatabase as openPageTags,
  readPageTags,
  tagMatchingIds,
} from "./page-tags-store.ts";
import {
  CatalogIndexUnavailable,
  SHORT_CURSOR_MAX_LENGTH,
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  catalogSource,
  childIdSource,
  indexOwnedEntries,
  indexSource,
  listScope,
  markCatalogIndexDirty,
  coolIndex,
  markPagesForIndex,
  markSpaceIndexDirty,
  openCursor,
  openListingCursor,
  positionOf,
  parseListArguments,
  reconcileSpaceIndex,
  spaceCatalogSource,
  spaceIndexSource,
  pruneIndexRows,
  readIndexCooldown,
  reconcileAccountIndex,
  sealCursor,
  sealPosition,
  settlePageMark,
  titleMatches,
  withTimeout,
} from "./catalog-index.ts";
import { readRegistration, requireRegistrationAccount, validPageId } from "./registration.ts";
import {
  appendPosition,
  childrenOf,
  locationAnswer,
  locationEntries,
  locationScan,
  parentActive,
  projectHoldsPages,
  projectOf,
  publicLocation,
  receiptLocation,
  movedTrashEntries,
  rekeyedEntries,
  restoreTarget,
} from "./catalog-location.ts";
import { migrateLocationShape } from "./location-shape.ts";
import { LOCATION_REVISION_KEY, movePage } from "./move-page.ts";
import { invitedProjects } from "./project-invitations.ts";
import { openedProjects, recordOpenedProject } from "./project-opened.ts";
import {
  FORWARD_REJECTED_HEADER,
  PROJECT_CREATE_PATH,
  fenceMoved,
  forwardAnswer,
  forwardKey,
  forwardedCreationState,
  forwardedCreationTransition,
  projectOwnerQuotaError,
  requireCreateItems,
  validForwardId,
} from "./project-create.ts";
import { MAX_DEPTH, deriveLocation, planMove, subtreeOf } from "../model/location.ts";
import {
  SPACE_LIMIT,
  projectContentMarkdown,
  newSpaceId,
  requirePageIdArgument,
  requireSpaceIdArgument,
  spaceNotFound,
  validateSpaceDeletion,
  validateSpaceInput,
} from "./spaces.ts";
import {
  PROJECT_NOT_EMPTY,
  spaceCreationEffect,
  spaceCreationTransition,
  spaceDeletion,
} from "./space-lifecycle.ts";
import { ALL_KEYS, countedStorage } from "./catalog-counts.ts";
import {
  forwardedPageLimit,
  quotaError,
  quotaRefusal,
  resolvePageQuota,
  validPageLimit,
} from "./page-quota.ts";
import { AfterQueue, serialQueue, serialQueueBounds } from "./serial-queue.ts";
import { opensIndex } from "./account-index-machine.ts";
import { holdUntilSettled } from "./request-hold.ts";
import { INBOX_OPERATIONS, catalogLane } from "./catalog-lanes.ts";
import {
  adoptSearchEpoch,
  migrateSearchIndex,
  readSearchOwner,
  rememberSearchOwner,
} from "./user-search-index.ts";
import {
  commentInboxUnavailable,
  inboxOtherAccount,
  inboxRefusal,
  markInbox,
  readInbox,
} from "./comment-inbox-read.ts";
import {
  CommentInboxError,
  applyInboxPush,
  applyInboxRemoval,
  commentInboxExists,
  migrateCommentInbox,
} from "./user-comment-inbox.ts";
import {
  activePageIds,
  applySearchPush,
  applySearchRemoval,
  parseSearchArguments,
  projectPageIds,
  searchAccount,
  searchScopeUnavailable,
  searchUnavailable,
} from "./search-catalog.ts";
import {
  SearchBackfill,
  backfillPass,
  backfillStatus,
  searchBackfillBounds,
} from "./search-backfill.ts";
import { locationScanMemo } from "./catalog-scan-memo.ts";
import { accessBasis, projectReads } from "./project-read-memo.ts";
import { boundedMap } from "./bounded-map.ts";
import { lifecycleRoutes, locationRequest } from "./gateway.ts";
import {
  PROJECT_CHANGES,
  createdProjectId,
  PAGE_LIMIT_KEY,
  CONTENT_IMPACT_PATH,
  requireAnswer,
  refusalOf,
  slotPrefix,
  lifecycleFingerprint,
  sharedPagesUnavailable,
  tagsUnavailable,
  pageTagsDatabase,
  sharedChildBounds,
  sharedCheckBounds,
  projectReadBounds,
  lifecycleBounds,
  lifecycleUnsettled,
  hasChildren,
  leafRefusalOf,
  contentMarker,
  logCountRepair,
  withPhaseTimings,
  refusingSearch,
  notifyPagesAccessChanged,
} from "./host-support.ts";
import { SPACE_CREATION_STATES, SPACE_DELETION_STATES } from "./space-lifecycle.ts";
import type { CatalogEntry, LifecycleSnapshot } from "./catalog.ts";
import type {
  CandidateRow,
  CandidateSource,
  ListingPosition,
  ListOptions,
  D1Database,
  PageIndexMark,
  OwnedIndexItem,
  VerifySharedResult,
  PruneIndexRow,
  ListingRow,
} from "./catalog-index.ts";
import type { OperationEntry } from "./operation-journal.ts";
import type {
  OperationIntentState,
  OperationIntentEvent,
  OperationIntentEffect,
  PendingIntentState,
  IntentRefusal,
  NewRequestEvent,
  ResumeRequestEvent,
  PageReplyEvent,
  LeafEvent,
} from "./operation-intent.ts";
import type {
  SpaceCreationState,
  SpaceCreationEvent,
  SpaceDeletionState,
  SpaceDeletionPhase,
  SpaceDeletionEvent,
  SpaceDeletionEffect,
} from "./space-lifecycle.ts";
import type {
  MovePageState,
  MovePageEvent,
  MoveInspectedEvent,
  MovePlannedEvent,
  MoveCode,
  MovePageEffect,
  MoveReceipt,
} from "./move-page.ts";
import type { CountedPrefix } from "./catalog-counts.ts";
import type { SpaceRecord } from "./spaces.ts";
import type { SearchHit } from "./user-search-index.ts";

type CatalogSpaceEntry = Pick<
  SpaceRecord,
  "space_id" | "title" | "description" | "document_id" | "created_at" | "updated_at" | "pending"
> & { deletion?: string };
type ProjectMetadata = Pick<
  SpaceRecord,
  "space_id" | "title" | "description" | "created_at" | "updated_at"
>;
function isProjectMetadata(value: unknown): value is ProjectMetadata {
  return (
    catalogObject(value) &&
    typeof value.space_id === "string" &&
    typeof value.title === "string" &&
    (value.description === undefined || typeof value.description === "string") &&
    typeof value.created_at === "string" &&
    typeof value.updated_at === "string"
  );
}
type ForwardBinding = { forward_id: string; owner: string; space_id: string; parent_id?: string };
function forwardBinding(row: OperationEntry | undefined): ForwardBinding {
  const forward = row?.forward;
  if (
    !catalogObject(forward) ||
    typeof forward.forward_id !== "string" ||
    typeof forward.owner !== "string" ||
    typeof forward.space_id !== "string" ||
    (forward.parent_id !== undefined && typeof forward.parent_id !== "string")
  )
    throw new Error("Missing forwarded creation binding");
  return {
    forward_id: forward.forward_id,
    owner: forward.owner,
    space_id: forward.space_id,
    ...(forward.parent_id !== undefined && { parent_id: forward.parent_id }),
  };
}
function hasCreationId(entry: OperationEntry): entry is Creation {
  return (
    typeof entry.pageId === "string" &&
    (entry.receipt === undefined || catalogObject(entry.receipt))
  );
}
function projectCreation(entry: OperationEntry): entry is ProjectCreation {
  return (
    hasCreationId(entry) &&
    (entry.space === undefined || isProjectMetadata(entry.space)) &&
    (entry.contentTitle === undefined || typeof entry.contentTitle === "string") &&
    (entry.description === undefined || typeof entry.description === "string") &&
    (entry.title === undefined || typeof entry.title === "string") &&
    typeof entry.spaceId === "string" &&
    typeof entry.createdAt === "string" &&
    (entry.phase === undefined || SPACE_CREATION_STATES.some((phase) => phase === entry.phase))
  );
}
function projectDeletion(entry: OperationEntry): entry is ProjectDeletion {
  return (
    typeof entry.spaceId === "string" &&
    typeof entry.documentId === "string" &&
    typeof entry.deletionId === "string" &&
    typeof entry.previewToken === "string" &&
    typeof entry.trashKey === "string" &&
    (entry.heads == null ||
      (Array.isArray(entry.heads) && entry.heads.every((head) => typeof head === "string"))) &&
    (entry.contentRevision === undefined || typeof entry.contentRevision === "number") &&
    (entry.receipt === undefined || catalogObject(entry.receipt)) &&
    (entry.purge === undefined ||
      (catalogObject(entry.purge) &&
        typeof entry.purge.key === "string" &&
        typeof entry.purge.token === "string")) &&
    SPACE_DELETION_STATES.some((phase) => phase === entry.phase)
  );
}
type CatalogObject = Record<string, unknown>;
function catalogObject(value: unknown): value is CatalogObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function catalogFields(value: unknown): CatalogObject {
  if (!catalogObject(value)) throw new HttpError(400, "Expected a JSON object");
  return value;
}
type LifecycleRun = {
  request: Request;
  operation: CatalogLifecycleOperation;
  args: CatalogObject;
  pageId: string;
  key: string;
  digest: string;
  limit: number;
  principal: string;
  row?: OperationEntry;
  reply?: Response;
  capacity?: { room: boolean; count: number; limit: number };
};
type MoveRun = ReturnType<typeof validateMoveInput> & {
  identity: AuthenticatedPagesIdentity;
  key: string;
  digest: string;
  plan?: import("../model/location.ts").PlannedMoveWrite;
  receipt?: MoveReceipt;
  sourceSpace?: string | null;
  movedActiveIds?: string[];
  trashedDescendants?: string[];
};
type Inspection = Awaited<ReturnType<typeof inspectOperation>>;
// A Catalog serializes creations. Until the dataset is confirmed, every Dashboard
// attempt reuses this unassigned Page ID. An uncertain R2 write therefore
// consumes neither a Page slot nor a second asset key after a reload.
const DASHBOARD_STAGE = "host/starter-dashboard-stage";
type Creation = OperationEntry & { pageId: string; receipt?: CatalogObject };
type ProjectCreation = Creation & {
  spaceId: string;
  phase?: SpaceCreationState;
  space?: ProjectMetadata;
  title?: string;
  contentTitle?: string;
  description?: string;
  createdAt: string;
};
type ProjectDeletion = OperationEntry & {
  spaceId: string;
  documentId: string;
  deletionId: string;
  previewToken: string;
  trashKey: string;
  phase: SpaceDeletionPhase;
  heads?: string[] | null;
  purge?: { key: string; token: string };
  contentRevision?: number;
  receipt?: CatalogObject;
};
type DeletionRun = {
  request: Request;
  key: string;
  intent: ProjectDeletion;
  principal: string | null;
  reply?: Response;
};
type ListingScope = {
  locations: Map<string, LocationEntry>;
  located: (id: string) => boolean;
  sharedChildren: Set<string> | null | undefined;
  exhaustive: boolean;
  keepVerified: ((ids: string[]) => Promise<Set<string>>) | null;
};
/** Small, private per-account index. Document ownership stays in each Page DO. */
export class Catalog {
  declare counted?: ReturnType<typeof countedStorage<DurableObjectStorage>>;
  declare lifecycleReads?: Map<string, Promise<LifecycleSnapshot>>;
  declare backfill?: SearchBackfill;

  declare ctx: DurableObjectState;
  declare env: CatalogHostEnv;
  declare queue: ReturnType<typeof serialQueue>;
  declare scans: ReturnType<typeof locationScanMemo>;
  declare projectReads: ReturnType<typeof projectReads>;
  declare searchEpoch?: string;
  declare searchPrincipal?: string;
  declare commentInboxMigrated?: boolean;

  constructor(ctx: DurableObjectState, env: CatalogHostEnv) {
    this.ctx = ctx;
    this.env = env;
    this.queue = serialQueue(ctx, "catalog-queue");
    /** The location scan, kept until a write changes a key it covers
     * (catalog-scan-memo.ts). Every write reaches it through `storage`. */
    this.scans = locationScanMemo();
    /** Project host answers for list_projects, kept for 30 seconds
     * (project-read-memo.ts). */
    this.projectReads = projectReads();
  }
  /** Storage that keeps the `page/` and `trash/` key counts (catalog.ts)
   * and reports every write to the scan memo. A settled write that touched
   * a `page/` or `shared/` key tells the search backfill, when this object
   * has one, that its entries changed (search-backfill.ts); a write never
   * creates the backfill, so with the search gate off nothing more runs. */
  get storage() {
    return (this.counted ??= countedStorage(this.ctx.storage, {
      ctx: this.ctx,
      onWrite: (keys) => {
        const settled = this.scans.writing(keys);
        const entries =
          keys === ALL_KEYS ||
          keys.some((key) => key.startsWith("page/") || key.startsWith("shared/"));
        if (!entries) return settled;
        return () => {
          settled();
          this.backfill?.changed();
        };
      },
    }));
  }
  async fetch(request: Request) {
    // catalog-lanes.ts says which requests skip the serial queue and why.
    const lane = catalogLane(request);
    if (lane === "location" || lane === "discovery") {
      const answer = lane === "location" ? this.location(request) : this.run(request);
      holdUntilSettled(this.ctx, answer);
      return answer;
    }
    // A gateway forward that asks for phase timings gets them back in an
    // internal header (server-timing.ts). `queue` is the wait for this
    // Catalog's serial queue; a `cards`, `search` or `inbox` request never
    // waits there and records no `queue` phase.
    const timing = request.headers.has(TIMING_REQUEST_HEADER) ? createTiming() : NO_TIMING;
    attachTiming(request, timing);
    let started;
    if (lane === "cards" || lane === "search" || lane === "inbox")
      started = this.run(request, { lane });
    else {
      const endQueue = timing.start("queue");
      started = this.queue(() => {
        endQueue();
        return this.run(request, undefined, secrets);
      });
      const secrets = prepareQueuedPagesSecrets(this.env);
    }
    // A request whose `run` returns `AfterQueue` finishes after the queue has
    // released it, and holds itself open until then (request-hold.ts). Every
    // lane here holds the request open until its answer settles.
    const answer = started
      .then((result) => (result instanceof AfterQueue ? result.finish() : result))
      .then((response) => withPhaseTimings(response, timing));
    holdUntilSettled(this.ctx, answer);
    return answer;
  }
  /**
   * Host-only location route: the gateway never forwards /internal/* paths.
   * It answers IDs only, for a Page's ancestors or a parent's children, and
   * its callers filter them with the caller's access. Host requests carry no
   * credential. A request that carries one answers only to this Catalog's
   * own account, like every other Catalog route.
   */
  async location(request: Request) {
    this.env = await withPagesSecrets(this.env);
    try {
      if (request.headers.has("authorization") || request.headers.has("cookie")) {
        const identity = await authenticate(request, this.env);
        if (this.ctx.id.name && this.ctx.id.name !== identity.principal)
          throw new HttpError(403, "Account access denied");
      }
      const query = catalogFields(await readJson(request));
      if (query?.creation_of !== undefined) {
        // A Page host checking a forwarded creation (Page
        // requireDelegatedCreation): the creator this Catalog reserved the
        // Page for, while the creation is still pending. Host only.
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        if (!validPageId(query.creation_of)) throw new HttpError(400, "Invalid creation_of");
        const entry = await this.storage.get<CatalogEntry>(`page/${query.creation_of}`);
        if (!entry?.pending || typeof entry.creator !== "string")
          throw new HttpError(404, "No pending creation");
        return json({
          page_id: entry.page_id,
          creator: entry.creator,
          owner_name: typeof entry.owner_name === "string" ? entry.owner_name : null,
        });
      }
      const { entries, contents } = (await this.scans.read(this.storage)).scan;
      if (query?.project_content !== undefined) {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw spaceNotFound();
        requireSpaceIdArgument(query.project_content);
        const record = await this.storage.get<CatalogSpaceEntry>(`space/${query.project_content}`);
        const content = typeof query.page_id === "string" ? contents.get(query.page_id) : undefined;
        if (
          !record ||
          record.pending ||
          record.deletion ||
          record.space_id !== query.project_content ||
          record.document_id !== query.page_id ||
          content?.state !== "active" ||
          content.space_id !== query.project_content
        )
          throw spaceNotFound();
        await this.storage.sync();
        return json({ page_id: query.page_id });
      }
      if (query?.project_pages !== undefined) {
        requireSpaceIdArgument(query.project_pages);
        return json({
          pages: [...entries.values()]
            .filter(
              (entry) =>
                entry.state === "active" &&
                projectOf(entries, entry.page_id) === query.project_pages,
            )
            .map((entry) => ({ ...entry, space_id: query.project_pages })),
        });
      }
      if (query?.children_of !== undefined) {
        if (!validPageId(query.children_of)) throw new HttpError(400, "Invalid children_of");
        return json({ children: childrenOf(entries, query.children_of) });
      }
      if (!validPageId(query?.page_id)) throw new HttpError(400, "Invalid page_id");
      const answer = locationAnswer(entries, query.page_id, contents);
      if (!answer) throw new HttpError(404, "Page not found");
      return json(answer);
    } catch (error) {
      return errorResponse(error, "catalog-location");
    }
  }
  /** One of PROJECT_CHANGES, run as its own route runs it. */
  async changeProject(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    operation: string,
    args: CatalogObject,
    limit: number,
  ) {
    if (operation === "get_space") return await this.getSpace(request, args);
    if (operation === "manage_project_access") {
      const spaceId = requireSpaceIdArgument(args.space_id);
      return this.env.PROJECTS.getByName(spaceId).fetch(
        forwarded(request, "/internal/space/access", args),
      );
    }
    requireWrite(identity);
    if (operation === "create_space") return await this.createSpace(request, identity, args, limit);
    if (operation === "update_space") return await this.updateSpace(request, identity, args);
    return await this.deleteSpace(request, identity, args);
  }
  async countEntries(prefix: CountedPrefix) {
    return countCapacity(this.storage, prefix, { current: (pageId) => this.pageLifecycle(pageId) });
  }
  /** Room for one more entry under `prefix` within `limit`: `{ room, count }`.
   * `slotKey` names the caller's own reservation slot, which is counted (and
   * released when stale) first, as a full count would. */
  async capacity(prefix: CountedPrefix, limit: number, slotKey?: string) {
    return capacityFor(this.storage, prefix, limit, {
      slotKey,
      current: (pageId) => this.pageLifecycle(pageId),
    });
  }
  /** Room at a lifecycle request's destination: `{ room, count, limit }`.
   * Restore applies the account's Page limit, and Trash the same limit, except
   * that a paused account (limit 0) can always move Pages to Trash. Its Trash
   * then holds at most the Pages it already had, since it can't create more. */
  async destinationCapacity(run: LifecycleRun, slotKey?: string) {
    if (run.operation === "purge_page") throw new Error("Purge does not reserve capacity");
    const limit = run.limit;
    const exempt = run.operation === "delete_page" && limit === 0;
    const capacity = await this.capacity(
      slotPrefix[run.operation] as CountedPrefix,
      exempt ? Infinity : limit,
      slotKey,
    );
    return { ...capacity, limit };
  }
  /** Refuse a new Page when the account is at its limit. */
  async requirePageRoom(limit: number) {
    const { room, count } = await this.capacity("page/", limit);
    if (!room) throw quotaError("page/", { limit, count });
  }
  /** Read a Page's current lifecycle state. The Catalog may call its Pages;
   * a Page never calls its owner's Catalog.
   */
  /**
   * Read a Page's lifecycle, waiting at most `ms`. Every Catalog request
   * shares one queue, so reads are shared and capped: a pass reuses the read
   * already in flight for the same Page, and no more than
   * `lifecycleBounds.concurrency` underlying reads run at once across passes.
   * A read counts against that cap until it settles, not when a caller stops
   * waiting. At the cap the call fails at once and the caller treats the Page
   * as unsettled.
   */
  async pageLifecycle(pageId: string, ms = lifecycleBounds.readMs) {
    this.lifecycleReads ??= new Map();
    let read = this.lifecycleReads.get(pageId);
    if (!read) {
      if (this.lifecycleReads.size >= lifecycleBounds.concurrency)
        throw Error("Page lifecycle reads are at capacity");
      read = this.readLifecycle(pageId);
      // Later passes reuse this read after its request stops waiting.
      holdUntilSettled(this.ctx, read);
      this.lifecycleReads.set(pageId, read);
      const reads = this.lifecycleReads;
      const clear = () => {
        if (reads.get(pageId) === read) reads.delete(pageId);
      };
      read.then(clear, clear);
    }
    return withTimeout(read, Math.max(1, ms), "Page lifecycle read timed out");
  }

  /**
   * One underlying lifecycle read, aborted after `lifecycleBounds.readMs`.
   * celld 0.6.3 honors an AbortSignal on a Durable Object stub fetch: the
   * call rejects and the Page sees its request signal abort. An abort after
   * the headers does not interrupt a body read, so the body is read through
   * a reader that the abort cancels.
   */
  async readLifecycle(pageId: string): Promise<LifecycleSnapshot> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Page lifecycle read timed out")),
      lifecycleBounds.readMs,
    );
    try {
      const response = await this.env.PAGES.getByName(pageId).fetch(
        new Request("https://pages.internal/internal/lifecycle-state"),
        { signal: controller.signal },
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Error(`Page lifecycle state unavailable: ${response.status}`);
      }
      const answer = await readResponseJson(response, controller.signal);
      if (
        !catalogObject(answer) ||
        typeof answer.state !== "string" ||
        (answer.revision !== undefined && typeof answer.revision !== "number")
      )
        throw new Error("Invalid Page lifecycle response");
      return {
        ...answer,
        state: answer.state,
        ...(typeof answer.revision === "number" && { revision: answer.revision }),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  /** Tell a trashed Page that this account recorded its permanent deletion. */
  async notifyTombstone(pageId: string) {
    try {
      await this.env.PAGES.getByName(pageId).fetch(
        new Request("https://pages.internal/internal/tombstone", { method: "POST" }),
      );
    } catch (error) {
      logFailure(error, "catalog-tombstone");
    }
  }
  /**
   * The Catalog's location shape, brought up to date. Every queued write
   * runs this once its input is sound and before it reserves or writes
   * anything; a `migrated` record costs one read (location-shape.ts).
   */
  async locationShape() {
    return migrateLocationShape(this.storage);
  }
  /** One Catalog request. `lane` is `cards`, `search` or `inbox` for a
   * request that runs outside the serial queue (catalog-lanes.ts); a
   * `cards` request may only name `page_cards`, a `search` one only
   * `search_pages` or a search route, and an `inbox` one is always an inbox
   * route. */
  async run(request: Request, { lane = "queued" } = {}, secrets?: () => Promise<CatalogHostEnv>) {
    this.env = await (secrets?.() ?? withPagesSecrets(this.env));
    try {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/internal/space/access-changed") {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const value = catalogFields(await readJson(request));
        requireSpaceIdArgument(value.space_id);
        const { entries } = (await this.scans.read(this.storage)).scan;
        const pageIds = [];
        for (const [pageId, entry] of entries) {
          if (entry.state === "pending" || entry.state === "trashed") continue;
          const location = deriveLocation(entries, pageId);
          if (location.ok && location.space_id === value.space_id) pageIds.push(pageId);
        }
        const push = notifyPagesAccessChanged(this.env, pageIds);
        if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(push);
        else void push;
        return json({ ok: true, notified: pageIds.length });
      }
      if (pathname === "/internal/search-push" || pathname === "/internal/search-remove")
        return await this.searchWrite(request, pathname);
      if (
        pathname === "/internal/comment-inbox-push" ||
        pathname === "/internal/comment-inbox-remove"
      )
        return await this.commentInboxWrite(request, pathname);
      if (pathname === "/internal/project-discovery") {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const value = catalogFields(await readJson(request));
        requireSpaceIdArgument(value.space_id);
        // A hint added or removed may change who reads the Project, so its
        // remembered answers go. An opened-hint refresh, which the Project
        // host sends on every organization-grant read, changes nothing.
        if (value.opened !== true || value.remove === true) this.projectReads.evict(value.space_id);
        // An opened hint (project-opened.ts) is written with storage
        // operations only: this route runs outside the queue, inside the
        // Project host's read, so it never awaits another host. A body that
        // also says `remove` drops the member hint in the same request, for a
        // member removed from a Project with an organization grant. The
        // opened hint goes first: a failure after it leaves the member hint,
        // which the list re-checks and the member reclaim drops, never
        // neither.
        if (value.opened === true) {
          if (typeof value.owner !== "string") throw new HttpError(400, "Missing Project owner");
          await recordOpenedProject(this.storage, {
            space_id: requireSpaceIdArgument(value.space_id),
            owner: value.owner,
          });
          if (value.remove === true)
            await this.storage.delete(`project-discovery/${value.space_id}`);
          return json({ ok: true });
        }
        if (value.remove === true) {
          await this.storage.delete(`project-discovery/${value.space_id}`);
          return json({ ok: true });
        }
        const known = await this.storage.get<{ space_id: string; owner: string }>(
          `project-discovery/${value.space_id}`,
        );
        if (
          !known &&
          (
            await this.storage.list<{ space_id: string; owner: string }>({
              prefix: "project-discovery/",
              limit: 500,
            })
          ).size >= 500
        ) {
          for (const [key, hint] of await this.storage.list<{ space_id: string; owner: string }>({
            prefix: "project-discovery/",
          })) {
            const response = await this.env.PROJECTS.getByName(hint.space_id).fetch(
              new Request("https://pages.internal/internal/space/policy", {
                method: "POST",
                body: JSON.stringify({ space_id: hint.space_id, owner: hint.owner }),
              }),
            );
            if (
              response.status === 404 ||
              (response.ok &&
                !["viewer", "commenter", "editor"].includes(
                  (await response.json()).acl?.members?.[this.ctx.id.name ?? ""]?.role,
                ))
            )
              await this.storage.delete(key);
          }
          if (
            (
              await this.storage.list<{ space_id: string; owner: string }>({
                prefix: "project-discovery/",
                limit: 500,
              })
            ).size >= 500
          )
            throw new HttpError(409, "This account already has 500 shared Projects");
        }
        await this.storage.put(`project-discovery/${value.space_id}`, {
          space_id: value.space_id,
          owner: value.owner,
        });
        return json({ ok: true });
      }
      if (pathname === "/internal/projection" || pathname === "/internal/content-activity") {
        // Reachable only through the host's CATALOGS namespace, never the gateway.
        const value = catalogFields(await readJson(request));
        if (!validPageId(value.page_id)) throw new HttpError(400, "Invalid page_id");
        // A content report never names a title. The projection route also
        // reads a title-less body as one: the first content-activity build's
        // Page hosts send their reports there.
        const contentOnly = pathname === "/internal/content-activity" || value.title === undefined;
        if (
          pathname === "/internal/content-activity" &&
          (value.title !== undefined || value.remove)
        )
          throw new HttpError(400, "A content report carries only page_id and content_updated_at");
        await this.locationShape();
        const key = `${value.shared ? "shared/" : "page/"}${value.page_id}`;
        const previous = await this.storage.get<CatalogEntry>(key);
        // The Page host's newest content time. It only moves forward, and
        // it never moves `updated_at`, which keeps its own meaning. A time
        // further ahead of this clock than nodes skew is dropped.
        const content = laterTime(
          previous?.content_updated_at,
          acceptedTime(value.content_updated_at),
        );
        const contentMoved = content !== null && content !== (previous?.content_updated_at ?? null);
        if (value.remove) await this.storage.delete(key);
        else if (contentOnly) {
          // A content-only report updates an entry that's already listed.
          if (previous && !previous.pending && contentMoved)
            await this.storage.put(key, { ...previous, content_updated_at: content });
        } else {
          const projectedTitle = catalogTitle(value.title);
          // A Project's content document projects its title into the Project
          // record, the owner's `space/` entry and the D1 space index.
          // `keep_time: true` marks an actual title observation (or its retry);
          // ACL fan-out reports omit `keep_time` with a fresh timestamp and must
          // not revert a newer `update_project` title.
          if (
            !value.shared &&
            value.keep_time === true &&
            previous &&
            !previous.pending &&
            typeof previous.project_content === "string" &&
            typeof value.observed_at === "string"
          )
            await this.projectSpaceTitle(
              previous.project_content,
              value.page_id,
              projectedTitle,
              value.observed_at,
            );
          if (
            value.keep_time === true &&
            previous &&
            !previous.pending &&
            previous.title === projectedTitle
          ) {
            // The host repeats an observation of the title this entry holds
            // (a restart, a retry): `updated_at` keeps its time.
            if (contentMoved)
              await this.storage.put(key, { ...previous, content_updated_at: content });
          } else if (
            !previous?.pending &&
            !(await this.storage.get(`host/deleted/${value.page_id}`)) &&
            // A projection observed before trashing must not relist the Page.
            (value.shared || !(await this.storage.get<CatalogEntry>(`trash/${value.page_id}`))) &&
            (!previous?.updated_at ||
              (typeof value.observed_at === "string" && previous.updated_at <= value.observed_at))
          ) {
            // A new entry D1 may not hold, such as a discovery whose host
            // report hasn't landed: the next listing settles its Page's mark.
            if (!previous) await markPagesForIndex(this.env, this.storage, [value.page_id]);
            await this.storage.put(key, {
              ...previous,
              page_id: value.page_id,
              title: projectedTitle,
              created_at: previous?.created_at ?? value.observed_at,
              updated_at: value.observed_at,
              ...(content && { content_updated_at: content }),
              shared: value.shared === true,
            });
          } else if (previous && !previous.pending && contentMoved)
            // An older title observation still carries a newer content time.
            await this.storage.put(key, { ...previous, content_updated_at: content });
        }
        return json({ ok: true });
      }
      // A Project member's create_page, forwarded by the member's Catalog.
      // It runs as the member, so it comes before the own-account check.
      if (pathname === PROJECT_CREATE_PATH) return await this.projectCreate(request);
      const identity = await authenticate(request, this.env);
      if (this.ctx.id.name && this.ctx.id.name !== identity.principal)
        throw new HttpError(403, "Account access denied");
      const body = catalogFields(await readJson(request));
      // Only page_cards, search_pages and the comment inbox's operations
      // write no Catalog key, so only they may run outside the queue, each
      // in its own lane.
      if (lane === "cards" && body.operation !== "page_cards")
        throw new HttpError(400, "Only page_cards runs in the cards lane");
      if (lane === "search" && body.operation !== "search_pages")
        throw new HttpError(400, "Only search_pages runs in the search lane");
      if (
        lane === "inbox" &&
        !(typeof body.operation === "string" && INBOX_OPERATIONS.includes(body.operation))
      )
        throw new HttpError(400, "Only the comment inbox's operations run in the inbox lane");
      if (new URL(request.url).pathname === "/internal/title") {
        if (
          !validPageId(body.page_id) ||
          typeof body.title !== "string" ||
          body.title.length > 500 ||
          typeof body.observed_at !== "string" ||
          !Number.isFinite(Date.parse(body.observed_at))
        )
          throw new HttpError(400, "Invalid title projection");
        await this.locationShape();
        await refreshCatalogTitle(this.storage, {
          page_id: body.page_id,
          title: body.title,
          observed_at: body.observed_at,
        });
        return json({ ok: true });
      }
      if (typeof body.operation !== "string") throw new HttpError(400, "Unknown catalog operation");
      const args = catalogFields(body.arguments ?? {});
      const limit = forwardedPageLimit(body.page_limit, this.env);
      if (body.operation === "list_pages") {
        // An editor's request cannot supply the owner's verified email.
        await this.rememberPageLimit(body.page_fallback_limit ?? body.page_limit);
        return await this.listPages(request, identity, args, limit);
      }
      if (body.operation === "page_cards") return await this.pageCards(request, identity, args);
      if (body.operation === "search_pages") return await this.searchPages(request, identity, args);
      if (INBOX_OPERATIONS.includes(body.operation))
        return await this.commentInboxCall(request, identity, body.operation, args);
      if (body.operation === "list_spaces") return await this.listSpaces(request, identity, args);
      if (body.operation === "get_project_access") {
        const spaceId = requireSpaceIdArgument(args.space_id);
        return this.env.PROJECTS.getByName(spaceId).fetch(
          forwarded(request, "/internal/space/access", args),
        );
      }
      if (PROJECT_CHANGES.has(body.operation)) {
        // A change to a Project, or a read that can claim an invitation to
        // it, drops its remembered list_projects answers before and after.
        this.projectReads.evict(args.space_id);
        const response = await this.changeProject(request, identity, body.operation, args, limit);
        this.projectReads.evict(args.space_id ?? (await createdProjectId(response)));
        return response;
      }
      requireWrite(identity);
      if (body.operation === "move_page") return await this.movePage(identity, args);
      const operation = body.operation;
      const lifecycleOperation =
        operation === "delete_page" || operation === "restore_page" || operation === "purge_page"
          ? operation
          : undefined;
      const lifecycle = lifecycleOperation && lifecycleRoutes[lifecycleOperation];
      if (!["create_page", "register_page"].includes(body.operation) && !lifecycle)
        throw new HttpError(400, "Unknown catalog operation");
      // Reject deterministic input errors before reserving an intent or page.
      const registering = body.operation === "register_page";
      if (
        lifecycle &&
        args.expected_principal !== undefined &&
        args.expected_principal !== identity.principal
      )
        throw new HttpError(403, "Sign in with this Page's original account to change it");
      if (lifecycle) requirePageIdArgument(args.page_id);
      // A Project's content leaves Trash or storage only through
      // delete_project, which trashes and purges it itself.
      if (
        ["restore_page", "purge_page"].includes(body.operation) &&
        (await this.storage.get<CatalogEntry>(`page/${args.page_id}`))?.project_content
      )
        throw new HttpError(
          409,
          "This is a Project's content. It belongs to its Project and can't be restored or purged on its own; delete_project removes it",
          "project_content_protected",
        );
      if (body.operation === "purge_page") {
        if (args.action !== "preview" && args.action !== "confirm")
          throw new HttpError(400, "action must be preview or confirm");
        // A preview is an owner read of the trashed Page; it reserves nothing.
        if (args.action === "preview") {
          if (await this.storage.get(`host/deleted/${args.page_id}`)) {
            await this.storage.delete(`trash/${args.page_id}`);
            await this.notifyTombstone(requirePageIdArgument(args.page_id));
            throw new HttpError(404, "Page not found", "page_not_found");
          }
          return this.env.PAGES.getByName(requirePageIdArgument(args.page_id)).fetch(
            forwarded(request, lifecycleRoutes.purge_page, args),
          );
        }
        if (typeof args.preview_token !== "string")
          throw new HttpError(
            400,
            "Call purge_page with action preview, then confirm with its unchanged preview_token",
            "purge_preview_required",
          );
      }
      if (body.operation === "create_page") {
        validateCreateInput(args);
        if (
          args.starter !== undefined &&
          (!isStarter(args.starter) ||
            args.project_id ||
            args.space_id ||
            args.parent_id ||
            args.title !== undefined ||
            args.markdown !== undefined)
        )
          throw new HttpError(
            400,
            "A starter creates a personal Page with its own title and content",
          );
      }
      if (registering) {
        if (args.starter !== undefined)
          throw new HttpError(400, "Only create_page accepts a starter", "invalid_arguments");
        requireRegistrationAccount(args, identity);
        // A retry of a registration this Catalog already recorded resends the
        // bytes the browser saved with the draft, which this build may no
        // longer accept fresh. Its receipt, or for a pending one the Page
        // host's record, answers it, so only a new request is validated.
        const recorded = await this.storage.get<OperationEntry>(
          await operationKey(args, identity, "catalog"),
        );
        const digest =
          recorded &&
          (await fingerprint(
            lifecycleOperation ? lifecycleFingerprint[lifecycleOperation] : operation,
            args,
            identity,
          ));
        if (recorded?.fingerprint !== digest || !digest) A.free(readRegistration(args).doc);
        // The browser knows its UUID before the Page host has an intent. A
        // successful deletion must also cancel retries of that local creation.
        if (await this.storage.get(`host/deleted/${args.page_id}`))
          throw new HttpError(409, "Page was deleted");
      }
      // Input is sound: this write runs the shape pass first.
      await this.locationShape();
      const key = await operationKey(args, identity, "catalog");
      const digest = await fingerprint(
        lifecycleOperation ? lifecycleFingerprint[lifecycleOperation] : operation,
        args,
        identity,
      );
      const inspected = await inspectOperation(this.storage, { key, digest });
      if (lifecycleOperation)
        return await this.runLifecycle(
          request,
          lifecycleOperation,
          { ...args, page_id: requirePageIdArgument(args.page_id) },
          {
            key,
            digest,
            inspected,
            limit,
            principal: identity.principal,
          },
        );
      // A placement in a Project another account owns goes to that owner's
      // Catalog; this Catalog keeps only the forwarding record.
      if (
        body.operation === "create_page" &&
        (inspected.entry ? !!inspected.entry.forward : await this.placedElsewhere(args))
      )
        return await this.forwardCreate(request, identity, args, { key, digest, inspected });
      let intent = inspected.entry;
      if (intent && !intent.pending) {
        // A previous attempt may have stored its receipt before sync failed.
        await this.storage.sync();
        const replay = json(intent.receipt);
        replay.headers.set(REPLAYED_RECEIPT_HEADER, "1");
        return replay;
      }
      if (!intent) {
        if (
          isStarter(args.starter) &&
          (!configuredStarters(this.env.PAGES_STARTERS).includes(args.starter) ||
            (args.starter === "dashboard" && !this.env.PAGES_ASSETS))
        )
          throw new HttpError(400, "This starter is unavailable");
        await this.requirePageRoom(limit);
        if (
          registering &&
          ((await this.storage.get<CatalogEntry>(`page/${args.page_id}`)) ||
            (await this.storage.get<CatalogEntry>(`trash/${args.page_id}`)))
        )
          throw new HttpError(
            409,
            "Page already has another creation request",
            "creation_conflict",
          );
        let templateBody: string | undefined;
        if (isStarter(args.starter)) {
          const configured = this.env[`PAGES_STARTER_${args.starter.toUpperCase()}_MARKDOWN`];
          templateBody =
            typeof configured === "string" ? configured : starterMarkdown[args.starter];
          validateCreateInput({ markdown: templateBody });
        }
        let pageId = registering ? requirePageIdArgument(args.page_id) : crypto.randomUUID();
        let dataset: string | undefined;
        if (args.starter === "dashboard" && this.env.PAGES_ASSETS) {
          const staged = await this.storage.get<string>(DASHBOARD_STAGE);
          if (staged) pageId = staged;
          else await this.storage.put(DASHBOARD_STAGE, pageId);
          dataset = await storeDashboardDataset(this.env.PAGES_ASSETS, pageId);
        }
        intent = {
          fingerprint: digest,
          pending: true,
          ...(dataset && { dataset }),
          ...(templateBody !== undefined && { templateBody }),
          pageId,
          createdAt: new Date().toISOString(),
        };
        const placement = dataset
          ? undefined
          : await this.resolveLocation(request, registering ? {} : args);
        intent = await reserveOperation(this.storage, { key, entry: intent });
        if (!placement) {
          // Dashboard has no parent or Project. Its journal holds the ID, dataset
          // and body until every document is ready. Only a published Dashboard
          // gets a page/ key, which is what consumes the account's Page quota.
          await this.storage.put({ [key]: intent, [DASHBOARD_STAGE]: null });
        } else {
          const { location, rekeyed } = placement;
          await this.storage.put({
            ...(await rekeyedEntries(this.storage, rekeyed)),
            [key]: intent,
            [`page/${intent.pageId}`]: {
              page_id: intent.pageId,
              title: catalogTitle(args.title),
              created_at: intent.createdAt,
              updated_at: intent.createdAt,
              pending: true,
              ...location,
            },
          });
        }
      }
      if (!hasCreationId(intent)) throw new Error("Missing creation page ID");
      if (inspected.entry && args.starter === "dashboard") {
        // Earlier starter builds reserved a counted row before the rich edits.
        // Its journal already has everything needed to resume without the row.
        const pageKey = `page/${intent.pageId}`;
        const previous = await this.storage.get<CatalogEntry>(pageKey);
        if (previous?.pending) await this.storage.delete(pageKey);
        await this.requirePageRoom(limit);
      }
      return await this.completeCreation(request, {
        key,
        intent,
        args,
        registering,
        resumed: !!inspected.entry,
        owner: identity.principal,
      });
    } catch (error) {
      return errorResponse(error, "catalog");
    }
  }

  /** Finish a reserved create_page or register_page: the Page host creates
   * the document, then this Catalog commits the entry and the receipt. A
   * pending entry with a `creator` is a forwarded creation (projectCreate):
   * the Page host learns this Catalog's account as its owner and checks the
   * creator with this Catalog before it accepts. */
  async completeCreation(
    request: Request,
    {
      key,
      intent,
      args,
      registering = false,
      resumed,
      owner,
    }: {
      key: string;
      intent: Creation;
      args: CatalogObject;
      registering?: boolean;
      resumed: boolean;
      owner: string;
    },
  ) {
    const pageId = intent.pageId;
    const starter = !registering && isStarter(args.starter) ? args.starter : null;
    const pending =
      starter === "dashboard" ? undefined : await this.storage.get<CatalogEntry>(`page/${pageId}`);
    if (!pending && starter !== "dashboard")
      throw new Error("A pending creation has no Catalog entry");
    if (resumed && pending?.parent_id) await this.activeParent(pending.parent_id);
    const delegated = typeof pending?.creator === "string";
    // The Page learns its content and owner, never its location.
    const response = await this.env.PAGES.getByName(pageId).fetch(
      forwarded(
        request,
        registering ? "/internal/register" : "/internal/create",
        registering
          ? { ...args, page_id: pageId }
          : {
              title: starter ? starters[starter].title : args.title,
              markdown: starter ? intent.templateBody : args.markdown,
              page_id: pageId,
              ...(delegated && { owner }),
            },
      ),
    );
    if (!response.ok && response.headers.get("x-pages-create-rejected") === "before-intent") {
      // Only this explicit pre-intent rejection proves there is no Page
      // creation to recover. Ambiguous failures retain their reservation.
      await this.storage.delete(`page/${pageId}`);
      await this.storage.delete(key);
      await this.storage.sync();
    }
    if (!response.ok) return response;
    // The receipt reports the location this Catalog recorded.
    const createdReceipt = await response.json();
    if (starter === "dashboard") {
      if (!this.env.PAGES_ASSETS)
        throw new HttpError(503, "Dashboard asset storage is unavailable");
      const result = await populateStarterDashboard(
        request,
        this.env.PAGES.getByName(pageId),
        typeof intent.dataset === "string"
          ? intent.dataset
          : await storeDashboardDataset(this.env.PAGES_ASSETS, pageId),
        pageId,
        createdReceipt.revision,
      );
      if (result instanceof Response) return result;
      createdReceipt.revision = result;
    }
    // The Catalog serializes creates through publication. An interrupted
    // Dashboard joins the current root order when it finally succeeds.
    const placement = pending ? undefined : await this.resolveLocation(request, {});
    const recorded: CatalogEntry = pending ?? {
      page_id: pageId,
      ...(typeof intent.createdAt === "string" && {
        created_at: intent.createdAt,
        updated_at: intent.createdAt,
      }),
      ...placement?.location,
    };
    intent.receipt = {
      ...createdReceipt,
      ...(pending && receiptLocation(await locationEntries(this.storage), pageId)),
    };
    intent.pending = false;
    const { pending: _pending, owner_name: _ownerName, ...created } = recorded;
    const entry = { ...created, title: catalogTitle(intent.receipt?.title) };
    // The mark lands before the entry, so no listing reads D1 without the
    // new Page; the owner's row is written after the response.
    const marks = await markPagesForIndex(this.env, this.storage, [pageId]);
    await this.storage.put({
      ...(placement && (await rekeyedEntries(this.storage, placement.rekeyed))),
      [key]: intent,
      [`page/${pageId}`]: entry,
    });
    await this.storage.sync();
    this.indexInBackground(owner, [{ entry, state: "active" }], marks);
    return json(intent.receipt);
  }

  /** Keep the fallback from the owner's listing for Project editors. The
   * current principal override is resolved independently on each creation. */
  async rememberPageLimit(limit: unknown) {
    if (!validPageLimit(limit)) return;
    if ((await this.storage.get<{ limit: number }>(PAGE_LIMIT_KEY))?.limit === limit) return;
    await this.storage.put(PAGE_LIMIT_KEY, { limit, at: Date.now() });
  }

  /** The owner may be offline while an editor adds a Page. Only the email
   * fallback needs the owner's last listing; the principal is known here. */
  async ownerPageLimit(owner: string) {
    const quota = await resolvePageQuota(this.env, { principal: owner, canWrite: false });
    if (quota.source === "principal") return quota.limit;
    return forwardedPageLimit(
      (await this.storage.get<{ limit: number }>(PAGE_LIMIT_KEY))?.limit,
      this.env,
    );
  }

  /** Whether create_page's placement names a Project or parent this account
   * doesn't hold: a parent with no entry of its own, or a Project with no
   * `space/` record. Such a placement is a Project member's request. */
  async placedElsewhere(args: CatalogObject) {
    if (args.parent_id !== undefined && args.parent_id !== null) {
      const parentId = requirePageIdArgument(args.parent_id, "parent_id");
      if (args.space_id !== undefined && args.space_id !== null)
        requireSpaceIdArgument(args.space_id);
      return (
        !(await this.storage.get<CatalogEntry>(`page/${parentId}`)) &&
        !(await this.storage.get<CatalogEntry>(`trash/${parentId}`))
      );
    }
    if (args.space_id === undefined || args.space_id === null) return false;
    return !(await this.storage.get<CatalogSpaceEntry>(
      `space/${requireSpaceIdArgument(args.space_id)}`,
    ));
  }

  /** The policy snapshot of Project `spaceId` as its owner `owner` holds it:
   * `{ space_id, owner, owner_name, acl }`. Host only, never the caller's
   * credential. */
  async projectPolicy(spaceId: string | null, owner: string | undefined) {
    if (spaceId === null) throw spaceNotFound();
    const response = await this.env.PROJECTS.getByName(spaceId).fetch(
      new Request("https://pages.internal/internal/space/policy", {
        method: "POST",
        body: JSON.stringify({ space_id: spaceId, owner }),
      }),
    );
    if (response.status === 404) throw spaceNotFound();
    if (!response.ok) throw new HttpError(503, "Project is temporarily unavailable");
    return response.json();
  }

  /** Where a member's create_page goes: `{ owner, space_id, parent_id,
   * fence }`. A parent names its owner (the Page host answers to a reader)
   * and its Project (the owner's Catalog derives it). The caller must hold
   * create_items on that Project at ACL revision `fence`. A Project or
   * parent the caller can't open looks missing, as it does today. */
  async projectCreateTarget(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
  ) {
    const spaceArg =
      args.space_id === undefined || args.space_id === null
        ? null
        : requireSpaceIdArgument(args.space_id);
    const parentId =
      args.parent_id === undefined || args.parent_id === null
        ? null
        : requirePageIdArgument(args.parent_id, "parent_id");
    const parentMissing = () =>
      new HttpError(
        404,
        "Parent Page not found. Sub-pages go under Pages you own, or Pages in a Project where you're an editor.",
        "parent_unavailable",
      );
    let owner;
    let spaceId = spaceArg;
    if (parentId) {
      const page = await this.env.PAGES.getByName(parentId).fetch(
        forwarded(request, "/internal/catalog", {}),
      );
      if (!page.ok) throw parentMissing();
      owner = (await page.json()).owner;
      if (typeof owner !== "string" || owner === identity.principal) throw parentMissing();
      const located = await this.env.CATALOGS.getByName(owner).fetch(
        new Request("https://pages.internal/internal/location", {
          method: "POST",
          body: JSON.stringify({ page_id: parentId }),
        }),
      );
      if (!located.ok) throw parentMissing();
      const location = await located.json();
      if (location.state === "trashed")
        throw new HttpError(
          409,
          "The parent Page is in Trash; restore it before adding Pages under it",
          "parent_unavailable",
        );
      if (location.state !== "active" || location.content || !location.complete)
        throw parentMissing();
      if (!location.space_id) throw parentMissing();
      if (spaceArg && location.space_id !== spaceArg)
        throw new HttpError(
          400,
          "parent_id is not in that Project. Omit project_id: a parent implies its Project.",
          "placement_mismatch",
        );
      spaceId = location.space_id;
    } else {
      if (spaceArg === null) throw spaceNotFound();
      const read = await this.env.PROJECTS.getByName(spaceArg).fetch(
        forwarded(request, "/internal/space/read", { space_id: spaceArg }),
      );
      if (read.status === 404) throw spaceNotFound();
      if (!read.ok) throw new HttpError(503, "Project is temporarily unavailable");
      owner = (await read.json()).owner;
      if (typeof owner !== "string" || owner === identity.principal) throw spaceNotFound();
    }
    const record = await this.projectPolicy(spaceId, owner);
    requireCreateItems(record, identity, parentId ? parentMissing : spaceNotFound);
    return { owner, space_id: spaceId, parent_id: parentId, fence: record.acl?.revision ?? 0 };
  }

  /**
   * A Project member's create_page from this Catalog, driven by the
   * forwarding-record machine (project-create.ts). The record lives under
   * the caller's nonce and names the owner-side forward_id, so a
   * retry resumes the creation the owner's Catalog reserved. The caller's
   * own Page limit is untouched; the owner's Catalog applies its owner's.
   */
  async forwardCreate(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
    { key, digest, inspected }: { key: string; digest: string; inspected: Inspection },
  ) {
    const storage = this.storage;
    let record = inspected.entry;
    let state: import("./project-create.ts").ForwardedCreationState =
      forwardedCreationState(record);
    let event: {
      type: Parameters<typeof forwardedCreationTransition>[1];
      receipt?: CatalogObject | null;
      error?: unknown;
      response?: Response;
    } = { type: "request" };
    let target;
    let fence = null;
    let fences = 0;
    for (;;) {
      const step = forwardedCreationTransition(state, event.type);
      state = step.state;
      switch (step.effect) {
        case "replay": {
          // A previous attempt may have stored its receipt before sync failed.
          await storage.sync();
          if (!record) throw new Error("Missing forwarded creation receipt");
          const replay = json(record.receipt);
          replay.headers.set(REPLAYED_RECEIPT_HEADER, "1");
          return replay;
        }
        case "resolve":
          try {
            target = await this.projectCreateTarget(request, identity, args);
            event = { type: "authorized" };
          } catch (error) {
            event = { type: "denied", error };
          }
          break;
        case "reserve":
          if (!target) throw new Error("Missing forwarded creation target");
          record = await reserveOperation(storage, {
            key,
            entry: {
              fingerprint: digest,
              pending: true,
              forward: {
                forward_id: crypto.randomUUID(),
                owner: target.owner,
                space_id: target.space_id,
                ...(target.parent_id && { parent_id: target.parent_id }),
              },
            },
          });
          await storage.put(key, record);
          fence = target.fence;
          event = { type: "reserved" };
          break;
        case "fence": {
          // The revision this attempt carries. A forward the owner already
          // reserved ignores it; a new one is refused unless it is current.
          const { owner, space_id } = forwardBinding(record);
          fence = await this.projectPolicy(space_id, owner).then(
            (policy) => policy.acl?.revision ?? 0,
            (error) => {
              if (error.code !== "project_not_found") throw error;
              return null;
            },
          );
          event = { type: "fenced" };
          break;
        }
        case "forward": {
          const { forward_id, owner, space_id, parent_id } = forwardBinding(record);
          const response = await this.env.CATALOGS.getByName(owner).fetch(
            forwarded(request, PROJECT_CREATE_PATH, {
              forward_id,
              fence,
              space_id,
              ...(parent_id && { parent_id }),
              title: args.title,
              markdown: args.markdown,
            }),
          );
          const body = await response
            .clone()
            .json()
            .catch(() => null);
          event = { ...forwardAnswer(response, body, ++fences), response };
          break;
        }
        case "complete":
          if (!record || !event.receipt) throw new Error("Missing forwarded creation receipt");
          record = { ...record, pending: false, receipt: event.receipt };
          await storage.put(key, record);
          await storage.sync();
          return json(record.receipt);
        case "release":
          // The owner's Catalog reserved nothing: this key is free again.
          await storage.delete(key);
          await storage.sync();
          if (!event.response) throw new Error("Missing forwarded creation response");
          return event.response;
        case "reply":
          if (event.error) throw event.error;
          if (!event.response) throw new Error("Missing forwarded creation response");
          return event.response;
        default:
          throw new Error(`Unknown forwarded creation effect ${step.effect}`);
      }
    }
  }

  /**
   * The owner's side of a Project member's create_page (forwardCreate). It
   * runs in this Catalog's queue as the member, whose credential the Page
   * host needs to issue the member's edit authority. The new Page is this
   * account's: it takes a slot of this account's Page limit and its entry
   * records the member as `creator`.
   *
   * A new forward is checked here before anything is reserved: the ACL
   * revision fence the member decided at, create_items for the member,
   * this account's limit, and the placement. Each refusal says it reserved
   * nothing (FORWARD_REJECTED_HEADER). A reserved forward resumes or
   * replays without deciding again: reservation was the authorized moment,
   * so a creation completes once even if the member's role changes after.
   */
  async projectCreate(request: Request) {
    const storage = this.storage;
    const owner = this.ctx.id.name;
    let reserved = false;
    try {
      const identity = await authenticate(request, this.env);
      requireWrite(identity);
      if (!owner || identity.principal === owner)
        throw new HttpError(400, "A forwarded creation comes from a Project member");
      const body = catalogFields(await readJson(request));
      if (!validForwardId(body?.forward_id)) throw new HttpError(400, "Invalid forward_id");
      requireSpaceIdArgument(body.space_id);
      const parentId =
        body.parent_id === undefined ? null : requirePageIdArgument(body.parent_id, "parent_id");
      if (body.fence !== null && !Number.isSafeInteger(body.fence))
        throw new HttpError(400, "Invalid fence");
      validateCreateInput(body);
      await this.locationShape();
      const key = forwardKey(body.forward_id);
      const digest = await fingerprint(
        "create_page_forwarded",
        {
          forward_id: body.forward_id,
          space_id: body.space_id,
          parent_id: parentId,
          title: body.title,
          markdown: body.markdown,
        },
        identity,
      );
      let intent = await storage.get<Creation>(key);
      if (intent && intent.fingerprint !== digest)
        throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
      reserved = !!intent;
      if (intent && !intent.pending) {
        await storage.sync();
        return json(intent.receipt);
      }
      if (!intent) {
        const policy = await this.forwardedPolicy(identity, body, parentId);
        const limit = await this.ownerPageLimit(owner);
        const { room } = await this.capacity("page/", limit);
        if (!room) throw projectOwnerQuotaError(limit);
        const { location, rekeyed } = await this.resolveLocation(
          request,
          parentId ? { parent_id: parentId } : { space_id: body.space_id },
        );
        intent = {
          fingerprint: digest,
          pending: true,
          pageId: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
        };
        intent = await reserveOperation(storage, { key, entry: intent });
        reserved = true;
        await storage.put({
          ...(await rekeyedEntries(storage, rekeyed)),
          [key]: intent,
          [`page/${intent.pageId}`]: {
            page_id: intent.pageId,
            title: catalogTitle(body.title),
            created_at: intent.createdAt,
            updated_at: intent.createdAt,
            pending: true,
            creator: identity.principal,
            ...(typeof policy.owner_name === "string" && { owner_name: policy.owner_name }),
            ...location,
          },
        });
      }
      if (!hasCreationId(intent)) throw new Error("Missing creation page ID");
      return await this.completeCreation(request, {
        key,
        intent,
        args: body,
        resumed: reserved,
        owner,
      });
    } catch (error) {
      const response = errorResponse(error, "catalog");
      if (!reserved && response.status < 500)
        response.headers.set(FORWARD_REJECTED_HEADER, "before-intent");
      return response;
    }
  }

  /** The checks a new forward passes before it reserves anything: the
   * Project is this account's and live, a parent is still in it, the ACL is
   * still at the member's fence, and the member holds create_items. Returns
   * the Project policy snapshot. */
  async forwardedPolicy(
    identity: AuthenticatedPagesIdentity,
    body: CatalogObject,
    parentId: string | null,
  ) {
    const storage = this.storage;
    if (parentId) {
      const entries = await locationEntries(storage);
      const derived = entries.get(parentId) ? deriveLocation(entries, parentId) : null;
      if (!derived?.ok || derived.space_id !== body.space_id)
        throw new HttpError(
          409,
          "The parent Page is no longer in that Project",
          "parent_unavailable",
        );
    }
    const space = await storage.get<CatalogSpaceEntry>(`space/${body.space_id}`);
    if (!space || space.pending || space.deletion) throw spaceNotFound();
    const policy = await this.projectPolicy(
      requireSpaceIdArgument(body.space_id),
      this.ctx.id.name,
    );
    if ((policy.acl?.revision ?? 0) !== body.fence) throw fenceMoved();
    requireCreateItems(policy, identity, spaceNotFound);
    return policy;
  }

  /**
   * Run one delete_page, restore_page or purge_page confirmation through the
   * operation-intent machine. The machine decides each transition. This
   * method reads the facts it needs, runs its effects against storage and the
   * Page in order, and feeds the Page's answers back in until it replies.
   * Requests reach it one at a time through this Catalog's queue.
   */
  async runLifecycle(
    request: Request,
    operation: CatalogLifecycleOperation,
    args: CatalogObject & { page_id: string },
    {
      key,
      digest,
      inspected,
      limit,
      principal,
    }: { key: string; digest: string; inspected: Inspection; limit: number; principal: string },
  ) {
    const storage = this.storage;
    const pageId = args.page_id;
    const run: LifecycleRun = {
      request,
      operation,
      args,
      pageId,
      key,
      digest,
      limit,
      principal,
    };
    run.row = inspected.entry;
    let state = await intentState(storage, key, operation, pageId);
    let outcome;
    // A permanent deletion this account observed is terminal, even when a
    // build without Trash wrote the tombstone. A completed request replays
    // first; any other checks here, so a Page never has to ask its owner's
    // Catalog.
    if (
      !["completed", "superseded"].includes(state.name) &&
      (await storage.get(`host/deleted/${pageId}`))
    ) {
      outcome = await this.stepIntent(run, state, { type: "tombstone" });
      if (outcome.reply) return outcome.reply;
      state = outcome.state;
    }
    if (state.name === "absent") {
      outcome = await this.stepIntent(run, state, await this.newIntentFacts(run));
      if (outcome.reply) return outcome.reply;
      state = outcome.state;
    }
    let event: OperationIntentEvent = { type: "request" };
    if (state.name === "reserved" || state.name === "forwarded")
      ({ event, state } = await this.pendingIntentFacts(run, state));
    for (;;) {
      outcome = await this.stepIntent(run, state, event);
      if (outcome.reply) return outcome.reply;
      if (!outcome.next) throw new Error("An operation intent stopped without a reply");
      ({ state, next: event } = outcome);
    }
  }

  /** Step the machine and run its effects. `next` is the event the last
   * effect produced (the Page's reply to a forward); `reply` is the HTTP
   * response when the machine answered. */
  async stepIntent(run: LifecycleRun, state: OperationIntentState, event: OperationIntentEvent) {
    const result = operationIntent.step(state, event);
    if (result.rejected !== undefined && result.response === undefined)
      throw new Error(`An operation intent refused ${event.type}: ${result.rejected}`);
    let next;
    for (const effect of result.effects) next = await this.runIntentEffect(run, effect);
    const { response } = result;
    return {
      state: result.state,
      next,
      reply:
        response === undefined
          ? undefined
          : "source" in response && response.source === "page"
            ? run.reply
            : "body" in response
              ? this.intentReply(run, response)
              : undefined,
    };
  }

  /** A reply the machine gave. A full destination's reply names its code
   * only; the message, limit and count come from the capacity check. */
  intentReply(run: LifecycleRun, response: IntentRefusal) {
    if (
      response.body?.code === replies.trashFull.body.code ||
      response.body?.code === replies.pageQuota.body.code
    ) {
      if (run.operation === "purge_page" || !run.capacity)
        throw new Error("Missing lifecycle capacity");
      const prefix = slotPrefix[run.operation];
      // Every path to a full reply runs a capacity check first.
      const { status, body } = quotaRefusal(prefix, run.capacity);
      return json(body, status);
    }
    return json(response.body, response.status);
  }

  async runIntentEffect(
    run: LifecycleRun,
    effect: OperationIntentEffect,
  ): Promise<OperationIntentEvent | undefined> {
    const storage = this.storage;
    const { operation, pageId, key } = run;
    switch (effect.type) {
      case "persist":
        if (effect.state === "reserved") {
          run.row = await reserveOperation(storage, {
            key,
            entry: {
              fingerprint: run.digest,
              pending: true,
              pageId,
              createdAt: new Date().toISOString(),
              // The Page applies a lifecycle request only at this revision.
              expectedRevision: effect.expectedRevision,
            },
          });
          // The capacity check holds while the slot stays reserved. The
          // intent and its slot commit in one write.
          if (effect.slot)
            await storage.put({
              [key]: run.row,
              ...lifecycleSlot(
                operation,
                pageId,
                key,
                undefined,
                await this.slotPlacement(operation, pageId),
              ),
            });
          else await storage.put(key, run.row);
          return;
        }
        // Once forwarded, the Page may apply the request, so its slot can no
        // longer simply expire. The output gate holds the Page request until
        // this write is durable.
        if (!run.row) throw new Error("Missing lifecycle intent row");
        if (effect.state === "forwarded") run.row.forwarded = true;
        if (effect.expectedRevision !== undefined)
          run.row.expectedRevision = effect.expectedRevision;
        if (effect.receipt) {
          run.row.receipt = effect.receipt;
          run.row.pending = false;
        }
        await storage.put(key, run.row);
        return;
      case "reserve_slot":
        await storage.put(
          lifecycleSlot(
            operation,
            pageId,
            key,
            undefined,
            await this.slotPlacement(operation, pageId),
          ),
        );
        return;
      case "release_slot":
        await releaseLifecycleSlot(storage, operation, pageId, key);
        return;
      case "delete_intent":
        await storage.delete(key);
        return;
      case "sync":
        await storage.sync();
        return;
      case "project": {
        // A replayed receipt may be older than the Page's current state.
        // The mark lands before the projection, so it survives a projection
        // that fails: the next listing settles the Page from whatever entry
        // it has. The owner's row is written after the response.
        const now = new Date().toISOString();
        const item = await lifecycleIndexItem(storage, pageId, effect.current, now);
        const marks = item ? await markPagesForIndex(this.env, storage, [pageId]) : [];
        await projectLifecycle(storage, pageId, effect.current, { marked: true, now });
        if (item && run.principal) this.indexInBackground(run.principal, [item], marks);
        return;
      }
      case "forget_trash":
        await storage.delete(`trash/${pageId}`);
        return;
      case "notify_tombstone":
        await this.notifyTombstone(pageId);
        return;
      case "forward":
        return this.forwardIntent(run, effect);
      case "check_leaf":
        return this.checkLeaf(pageId);
    }
    throw new Error(`An operation intent can't run ${effect.type}`);
  }

  /** The leaf guard as a `leaf` event. It runs requireLeafPage whatever the
   * Page's revision, settling children's unsettled reservations first. */
  async checkLeaf(pageId: string): Promise<LeafEvent> {
    try {
      await this.requireLeafPage(pageId);
      return { type: "leaf" };
    } catch (error) {
      if (catalogObject(error) && error.code === replies.unsettled.body.code)
        return { type: "leaf", unavailable: true };
      const refusal = leafRefusalOf(error);
      if (!refusal) throw error;
      return { type: "leaf", refusal };
    }
  }

  /** Forward the request to its Page and return the Page's answer as a
   * `page_reply`. An unread failure is kept to pass through unchanged. */
  async forwardIntent(
    run: LifecycleRun,
    effect: Extract<OperationIntentEffect, { type: "forward" }>,
  ): Promise<PageReplyEvent> {
    const { request, operation, args, pageId } = run;
    if (operation === "restore_page") await this.settleRestoreParent(pageId);
    let response;
    try {
      response = await this.env.PAGES.getByName(pageId).fetch(
        forwarded(request, lifecycleRoutes[operation], {
          ...callerLifecycleArguments(args),
          page_id: pageId,
          ...(effect.expectedRevision !== undefined && {
            expected_revision: effect.expectedRevision,
          }),
          ...(effect.replayOnly && { replay_only: true }),
        }),
      );
    } catch (error) {
      logFailure(error, "catalog");
      return { type: "page_reply", unavailable: true };
    }
    run.reply = response;
    if (!response.ok) {
      const rejected = response.headers.get("x-pages-lifecycle-rejected");
      return {
        type: "page_reply",
        status: response.status,
        ...(rejected === "before-change" && { rejected }),
      };
    }
    const { receipt, current } = await response.json();
    // A restore's receipt reports where this Catalog's projection, the next
    // effect, puts the Page.
    if (operation === "restore_page" && receipt?.restored === true && current?.state === "active") {
      const { location } = await restoreTarget(this.storage, pageId);
      const spaceId =
        typeof location.parent_id === "string"
          ? projectOf(await locationEntries(this.storage), location.parent_id)
          : (location.space_id ?? null);
      if (spaceId || location.parent_id)
        Object.assign(receipt, { space_id: spaceId, parent_id: location.parent_id });
    }
    const known = await knownRevision(this.storage, pageId);
    return {
      type: "page_reply",
      status: response.status,
      receipt,
      current,
      ...(known !== undefined && { known }),
    };
  }

  /** What a new lifecycle request needs before it is reserved: the leaf
   * guard for Trash, room at its destination, and the lifecycle revision
   * this account last observed for the Page. */
  async newIntentFacts(run: LifecycleRun): Promise<NewRequestEvent> {
    const { operation, pageId } = run;
    const storage = this.storage;
    if (operation === "delete_page") await this.requireLeafPage(pageId);
    const slotKey = lifecycleSlotKey(operation, pageId);
    let destination: NewRequestEvent["destination"] = "none";
    if (slotKey) {
      // The check counts this Page's own slot first, removing it when stale.
      run.capacity = await this.destinationCapacity(run, slotKey);
      const entry = await storage.get<CatalogEntry>(slotKey);
      destination = !entry
        ? run.capacity.room
          ? "room"
          : "full"
        : entry.reservation
          ? "taken"
          : "entry";
    }
    const revision = await observedLifecycleRevision(storage, pageId);
    return { type: "request", operation, pageId, destination, revision };
  }

  /** What a pending request needs before it continues. Capacity, and for
   * Trash the leaf guard, are read only when it no longer holds its slot. */
  async pendingIntentFacts(run: LifecycleRun, state: PendingIntentState) {
    const storage = this.storage;
    const { operation, pageId, key } = run;
    const entry =
      state.slot === "live" && operation !== "purge_page"
        ? await storage.get<CatalogEntry>(slotPrefix[operation] + pageId)
        : null;
    const event: ResumeRequestEvent = {
      type: "request",
      expired: entry ? !((entry.expires_at ?? 0) > Date.now()) : false,
    };
    if (holdsSlot(state, event.expired)) return { event, state };
    const slotKey = lifecycleSlotKey(operation, pageId);
    run.capacity = await this.destinationCapacity(run, slotKey);
    event.capacity = run.capacity.room;
    // Counting may have removed this intent's own expired slot.
    const refreshed = await intentState(storage, key, operation, pageId);
    if (refreshed.name !== "forwarded" && refreshed.name !== "reserved")
      throw new Error("Missing reserved lifecycle state");
    state = { ...state, slot: refreshed.slot };
    // A trash that lost its slot never applied (an applied one leaves a real
    // Trash entry), so it runs the leaf guard again before it may apply: a
    // child can have arrived since.
    if (event.capacity && operation === "delete_page") {
      const refusal = await this.leafRefusal(pageId, state);
      event.leaf = refusal ? "refused" : "ok";
      if (refusal) event.refusal = refusal;
    }
    return { event, state };
  }

  /** The leaf guard for a resumed trash that lost its slot. If the Page's
   * lifecycle is still at the intent's revision, forwarding would apply the
   * request, so a new child refuses it here. If the lifecycle moved,
   * forwarding replays a recorded receipt or comes back superseded, and the
   * machine runs the guard again before any retarget. */
  async leafRefusal(pageId: string, state: PendingIntentState) {
    const current = await this.boundedLifecycle(pageId, Date.now() + lifecycleBounds.passMs);
    if (current.state !== "active" || (current.revision ?? 0) !== state.expectedRevision) return;
    try {
      await this.requireLeafPage(pageId);
      return undefined;
    } catch (error) {
      const refusal = leafRefusalOf(error);
      if (!refusal) throw error;
      return refusal;
    }
  }

  /** A new Page's Catalog location from create_page's space_id and
   * parent_id: `{ location, rekeyed }`. A parent implies its Project, which
   * is derived from the parent's root; naming a different Project is an
   * error. A Project alone means its top level: a root carrying its
   * space_id. Neither means a root in Your items. Only Pages and
   * Projects this account owns can hold new Pages in this build, so this
   * account's own entries settle parent, depth and sibling order, and the
   * Project record confirms the Project.
   */
  async resolveLocation(request: Request, args: CatalogObject) {
    const storage = this.storage;
    const spaceArg =
      args.space_id === undefined || args.space_id === null
        ? null
        : requireSpaceIdArgument(args.space_id);
    let parentId =
      args.parent_id === undefined || args.parent_id === null
        ? null
        : requirePageIdArgument(args.parent_id, "parent_id");
    if (spaceArg && !parentId) {
      const entry = await storage.get<CatalogSpaceEntry>(`space/${spaceArg}`);
      if (!entry || entry.pending || entry.deletion) throw spaceNotFound();
      const response = await this.env.PROJECTS.getByName(spaceArg).fetch(
        forwarded(request, "/internal/space/read", { space_id: spaceArg }),
      );
      if (response.status === 404) throw spaceNotFound();
      if (!response.ok) throw new HttpError(503, "Project is temporarily unavailable");
    }
    if (parentId) await this.activeParent(parentId);
    const entries = await locationEntries(storage);
    if (parentId) {
      const parent = deriveLocation(entries, parentId);
      if (!parent.ok)
        throw new HttpError(
          409,
          "The parent Page's location can't be resolved",
          "parent_unavailable",
        );
      if (spaceArg && parent.space_id !== spaceArg)
        throw new HttpError(
          400,
          "parent_id is not in that Project. Omit project_id: a parent implies its Project.",
          "placement_mismatch",
        );
      // Depth is the model's: a root is at depth 1, and the new Page sits one
      // below its parent.
      if (parent.depth + 1 > MAX_DEPTH)
        throw new HttpError(
          400,
          `Pages nest at most ${MAX_DEPTH} levels deep`,
          "nesting_depth_exceeded",
        );
      const { position, rekeyed } = appendPosition(entries, parentId, undefined);
      return { location: { parent_id: parentId, position }, rekeyed };
    }
    const { position, rekeyed } = appendPosition(entries, null, undefined, spaceArg);
    return {
      location: { parent_id: null, position, ...(spaceArg && { space_id: spaceArg }) },
      rekeyed,
    };
  }

  /** The parent's Catalog entry when it can take a new child: owned, created
   * and not in Trash. A trash slot (even one still being reserved) counts as
   * Trash, so a child is never created under a Page that is leaving. The slot
   * is counted first, so one that went stale no longer holds the parent. */
  async activeParent(parentId: string) {
    const storage = this.storage;
    await countSlot(storage, `trash/${parentId}`, {
      current: (pageId) => this.pageLifecycle(pageId),
    });
    if (await storage.get<CatalogEntry>(`trash/${parentId}`))
      throw new HttpError(
        409,
        "The parent Page is in Trash; restore it before adding Pages under it",
        "parent_unavailable",
      );
    const parent = await storage.get<CatalogEntry>(`page/${parentId}`);
    if (!parent || parent.pending || parent.reservation)
      throw new HttpError(
        404,
        "Parent Page not found. In this build, only Pages you own can have sub-pages.",
        "parent_unavailable",
      );
    return parent;
  }

  /** Trash moves one Page at a time in this build. A Page with active
   * children, or children still being created, stays put until they move,
   * so no Page is ever active under a trashed parent. A Project's content
   * document stays with its Project. Both checks run before anything is
   * reserved.
   *
   * A child with an unsettled Trash or restore reservation is settled against
   * its Page first: a lost response can hide a transition that already
   * applied. A restore reservation counts through the parent it records. One
   * still unapplied afterwards is not a child: once this Page is in Trash,
   * that restore returns to the top level. */
  async requireLeafPage(pageId: string) {
    const storage = this.storage;
    const entry = await storage.get<CatalogEntry>(`page/${pageId}`);
    if (!entry) return;
    if (entry.project_content)
      throw new HttpError(
        409,
        "This is a Project's content. It belongs to its Project and can't move to Trash",
        "project_content_protected",
      );
    const unsettled = [];
    for (const child of (await listAll<CatalogEntry>(storage, "page/")).values()) {
      if (!child?.page_id || child.page_id === pageId) continue;
      const trashed = await storage.get<CatalogEntry>(`trash/${child.page_id}`);
      const parent =
        child.parent_id ?? (child.reservation && trashed ? (trashed.parent_id ?? null) : null);
      if (parent !== pageId) continue;
      if (child.reservation || trashed?.reservation) unsettled.push(child.page_id);
      else throw hasChildren();
    }
    await this.settleReservations(unsettled);
    for (const childId of unsettled) {
      const child = await storage.get<CatalogEntry>(`page/${childId}`);
      if (child && !child.reservation) throw hasChildren();
    }
  }

  /** Settle several Pages' reservations within one budget: at most
   * `lifecycleBounds.concurrency` reads at a time, each bounded, and no read
   * starts after the pass deadline. An exhausted budget refuses the request
   * as retryable instead of holding the Catalog queue. */
  async settleReservations(pageIds: string[], deadline = Date.now() + lifecycleBounds.passMs) {
    const queue = [...pageIds];
    const failures: unknown[] = [];
    const worker = async () => {
      while (queue.length && !failures.length) {
        try {
          const pageId = queue.shift();
          if (pageId === undefined) break;
          await this.settleReservation(pageId, deadline);
        } catch (error) {
          failures.push(error);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(lifecycleBounds.concurrency, queue.length) }, worker),
    );
    if (failures.length) throw failures[0];
  }

  /** Reconcile a Page's pending Trash or restore reservation with the Page,
   * the authority for its lifecycle. A transition the Page already applied is
   * projected into this account's entries; an unapplied one keeps its
   * reservation, since its intent may still apply on retry. A reservation
   * whose intent is no longer pending is stale and removed. When the Page
   * can't answer, the caller is refused rather than left to guess. Each
   * reservation is a `settle` event for its operation intent. */
  async settleReservation(pageId: string, deadline = Date.now() + lifecycleBounds.passMs) {
    const storage = this.storage;
    for (const key of [`page/${pageId}`, `trash/${pageId}`]) {
      const entry = await storage.get<CatalogEntry>(key);
      if (!entry?.reservation) continue;
      const { response } = await runSlot(storage, key, entry, { type: "settle" }, (id) =>
        this.boundedLifecycle(id, deadline),
      );
      if (response && "body" in response)
        throw new HttpError(
          response.status,
          String(response.body.error),
          String(response.body.code),
        );
    }
  }

  /** A Page's lifecycle read within `deadline`, or a retryable refusal. */
  async boundedLifecycle(pageId: string, deadline: number) {
    const left = deadline - Date.now();
    if (left <= 0) throw lifecycleUnsettled();
    try {
      return await this.pageLifecycle(pageId, Math.min(lifecycleBounds.readMs, left));
    } catch (error) {
      logFailure(error, "lifecycle-state");
      throw lifecycleUnsettled();
    }
  }

  /** Where a pending restore returns its Page: the parent (or a root's
   * Project) its Trash entry records. */
  async slotPlacement(operation: string, pageId: string) {
    if (operation !== "restore_page") return undefined;
    const entry = await this.storage.get<CatalogEntry>(`trash/${pageId}`);
    return entry && !entry.reservation
      ? { space_id: entry.space_id ?? null, parent_id: entry.parent_id ?? null }
      : undefined;
  }

  /** Settle the restoring Page's parent's Trash reservation, so a trash that
   * already applied is projected before this restore's projection decides
   * whether the parent can still hold it. */
  async settleRestoreParent(pageId: string) {
    const storage = this.storage;
    const parentId = (await storage.get<CatalogEntry>(`trash/${pageId}`))?.parent_id;
    if (parentId && (await storage.get<CatalogEntry>(`trash/${parentId}`))?.reservation)
      await this.settleReservation(parentId);
  }

  /**
   * Run one move_page through the move-page machine (move-page.ts). This
   * method validates the input, runs the shape pass, then feeds the machine
   * what it reads: the journal row, the settled reservations, the plan and
   * the barrier. The machine decides every step; the plan it approves is kept
   * here for the one put. Requests reach this one at a time through the
   * Catalog's queue.
   */
  async movePage(identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    const { pageId, parentId, spaceId, position } = validateMoveInput(args);
    // Input is sound: the shape pass runs first, as for every queued write.
    await this.locationShape();
    const run: MoveRun = {
      identity,
      pageId,
      parentId,
      spaceId,
      position,
      key: await operationKey(args, identity, "catalog"),
      digest: await fingerprint("move_page", args, identity),
    };
    let state: MovePageState = { name: "received" };
    let event: MovePageEvent = await this.inspectMove(run);
    for (;;) {
      const result = movePage.step(state, event);
      if (result.rejected !== undefined)
        throw new Error(`move_page refused ${event.type}: ${result.rejected}`);
      let next;
      for (const effect of result.effects) next = await this.runMoveEffect(run, effect);
      if (result.response !== undefined) return json(result.response.body, result.response.status);
      if (!next) throw new Error("move_page stopped without a reply");
      ({ state } = result);
      event = next;
    }
  }

  /** The journal's answer for this key as an `inspected` event. */
  async inspectMove(run: MoveRun): Promise<MoveInspectedEvent> {
    let inspected;
    try {
      inspected = await inspectOperation(this.storage, { key: run.key, digest: run.digest });
    } catch (error) {
      if (catalogObject(error) && error.code === "nonce_conflict")
        return { type: "inspected", row: "conflict" };
      throw error;
    }
    const row = inspected.entry;
    if (!row) return { type: "inspected", row: "absent" };
    if (row.pending) return { type: "inspected", row: "pending" };
    const receipt = row.receipt;
    if (
      !catalogObject(receipt) ||
      typeof receipt.page_id !== "string" ||
      (receipt.parent_id !== null && typeof receipt.parent_id !== "string") ||
      typeof receipt.position !== "string" ||
      typeof receipt.location_revision !== "number"
    )
      throw new Error("Invalid completed move receipt");
    return {
      type: "inspected",
      row: "completed",
      receipt: {
        ...receipt,
        page_id: receipt.page_id,
        parent_id: receipt.parent_id,
        position: receipt.position,
        location_revision: receipt.location_revision,
      },
    };
  }

  async runMoveEffect(run: MoveRun, effect: MovePageEffect): Promise<MovePageEvent | undefined> {
    const storage = this.storage;
    switch (effect.type) {
      case "settle":
        try {
          await this.settleReservations([
            ...new Set([run.pageId, run.parentId].filter((id) => id !== null)),
          ]);
          return { type: "settled", ok: true };
        } catch (error) {
          if (catalogObject(error) && error.code === replies.unsettled.body.code)
            return { type: "settled", ok: false };
          throw error;
        }
      case "plan":
        return this.planMoveEvent(run);
      case "write":
        await this.writeMove(run);
        return undefined;
      case "sync":
        try {
          await storage.sync();
          return { type: "synced", ok: true };
        } catch (error) {
          logFailure(error, "catalog-move");
          return { type: "synced", ok: false };
        }
    }
    throw new Error(`move_page can't run ${effect.type}`);
  }

  /**
   * Plan the move as a `planned` event. The model's `planMove` decides over
   * this Catalog's location entries; what it can't see is checked here first:
   * a Page this account only has shared (`not_page_owner`), one still being
   * created (`page_not_found`, as listings hide it), a parent leaving for
   * Trash (its reservation, which the entries skip), and a named Project
   * this account doesn't own (`project_not_found`). A Page can move between
   * containers: from Your items into a Project, out of one to Your items, or
   * from one Project to another. Trashed descendants move with the subtree
   * and are reported apart from the active ones.
   */
  async planMoveEvent(run: MoveRun): Promise<MovePlannedEvent> {
    const storage = this.storage;
    const { pageId, parentId, spaceId, position } = run;
    const refuse = (code: MoveCode, message: string): MovePlannedEvent => ({
      type: "planned",
      ok: false,
      code,
      message,
    });
    const { entries, contents } = await locationScan(storage);
    if (contents.has(pageId))
      return refuse(
        "project_content_protected",
        "This is a Project's content. It belongs to its Project and can't be moved",
      );
    const entry = entries.get(pageId);
    if (!entry) {
      if (await storage.get<CatalogEntry>(`shared/${pageId}`))
        return refuse(
          "not_page_owner",
          "Only the Page's owner can move it; this Page is shared with you",
        );
      return refuse("page_not_found", "Page not found");
    }
    if (entry.state === "pending") return refuse("page_not_found", "Page not found");
    if (parentId && !(await parentActive(storage, parentId)))
      return refuse("parent_unavailable", "The parent Page is missing, pending or in Trash");
    // Placement supplies inherited Project access; direct Page grants stay on
    // the Page. Both source and destination belong to this owner's Catalog,
    // and cross-container moves notify moved Pages to refresh their lease.
    const derivedParent = parentId ? deriveLocation(entries, parentId) : null;
    const destinationSpace =
      typeof spaceId === "string" ? spaceId : derivedParent?.ok ? derivedParent.space_id : null;
    if (typeof destinationSpace === "string") {
      const record = await storage.get<CatalogSpaceEntry>(`space/${destinationSpace}`);
      if (!record || record.pending || record.deletion)
        return refuse("project_not_found", "Project not found");
    }
    const sourceSpace = projectOf(entries, pageId);
    const destination = {
      ...(spaceId !== undefined && { project_id: spaceId }),
      ...(parentId && { parent_id: parentId }),
    };
    const revision = (await storage.get<number>(LOCATION_REVISION_KEY)) ?? 0;
    const projects = [...(await listAll<CatalogSpaceEntry>(storage, "space/")).values()]
      .filter((record) => record?.space_id && !record.pending && !record.deletion)
      .map((record) => record.space_id);
    const plan = planMove({ revision, entries, contents, projects }, pageId, destination, position);
    if (!plan.ok) return refuse(plan.code, plan.message);
    const trashedIds = subtreeOf(entries, pageId)
      .filter(({ page_id }) => entries.get(page_id)?.state === "trashed")
      .map(({ page_id }) => page_id);
    const trashed = trashedIds.length;
    run.sourceSpace = sourceSpace;
    run.movedActiveIds = subtreeOf(entries, pageId)
      .filter(({ page_id }) => entries.get(page_id)?.state !== "trashed")
      .map(({ page_id }) => page_id);
    run.plan = plan;
    run.trashedDescendants = trashedIds;
    run.receipt = {
      page_id: pageId,
      space_id: plan.moved.space_id,
      parent_id: plan.moved.parent_id,
      position: plan.moved.position,
      location_revision: plan.revision,
      descendants: plan.moved.descendants - trashed,
      trashed_descendants: trashed,
    };
    return { type: "planned", ok: true, receipt: run.receipt };
  }

  /**
   * The one put: the moved entry with its new parent and position, the
   * destination siblings the plan rekeyed, the location revision, the
   * completed journal row with its receipt. D1 rows carry no location, so
   * a move writes no index mark.
   * `reserveOperation` checks capacity and writes nothing, so the row goes
   * in with the rest. Storage takes at most STORAGE_KEYS_PER_CALL keys per
   * put, so a large rebalance is several puts inside one transaction; a
   * counted put may add the two count keys to a chunk, so chunks leave room.
   * Trashed descendants' `trash/` entries are rewritten in the same
   * transaction and count toward the same per-put limit.
   */
  async writeMove(run: MoveRun) {
    const storage = this.storage;
    const { pageId, key, plan } = run;
    if (!plan || !run.receipt) throw new Error("Missing planned move");
    const row: OperationEntry = await reserveOperation(storage, {
      key,
      entry: {
        fingerprint: run.digest,
        pending: true,
        pageId,
        createdAt: new Date().toISOString(),
      },
    });
    row.pending = false;
    row.receipt = run.receipt;
    const rekeyed: Record<string, string> = {};
    for (const [id, entry] of Object.entries(plan.entries))
      if (id !== pageId) rekeyed[id] = entry.position;
    const transact = (
      work: (
        target: Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">,
      ) => Promise<void>,
    ) => (typeof storage.transaction === "function" ? storage.transaction(work) : work(storage));
    await transact(async (target) => {
      const current = await target.get<CatalogEntry>(`page/${pageId}`);
      if (!current || current.reservation) throw new Error("The moved Page lost its entry");
      const { space_id: _space, ...kept } = current;
      const puts = Object.entries({
        ...(await rekeyedEntries(target, rekeyed)),
        [`page/${pageId}`]: {
          ...kept,
          parent_id: plan.moved.parent_id,
          position: plan.moved.position,
          // Only a root carries its Project.
          ...(plan.moved.parent_id === null &&
            plan.moved.space_id && { space_id: plan.moved.space_id }),
        },
        // Trashed sub-pages record the Project they would restore to if
        // their parent is gone by then; after a move that is the
        // destination's Project, or none for Your items.
        ...(await movedTrashEntries(target, run.trashedDescendants ?? [], plan.moved.space_id)),
        [LOCATION_REVISION_KEY]: plan.revision,
        [key]: row,
      });
      // D1 rows carry no location, so a move leaves the account index as it
      // was. Location filters read these entries.
      const perPut = STORAGE_KEYS_PER_CALL - 2;
      for (let at = 0; at < puts.length; at += perPut)
        await target.put(Object.fromEntries(puts.slice(at, at + perPut)));
    });
    if (run.sourceSpace !== plan.moved.space_id && run.movedActiveIds?.length) {
      const push = notifyPagesAccessChanged(this.env, run.movedActiveIds);
      if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(push);
      else void push;
    }
  }

  async createSpace(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
    limit: number,
  ) {
    const storage = this.storage;
    const { title, description } = validateSpaceInput(args, { creating: true });
    // Input is sound: the shape pass runs first, as for every queued write.
    await this.locationShape();
    const key = await operationKey(args, identity, "catalog");
    const digest = await fingerprint("create_space", args, identity);
    const inspected = await inspectOperation(storage, { key, digest });
    let intent = inspected.entry;
    if (intent && !intent.pending) {
      await storage.sync();
      return json(intent.receipt);
    }
    if (!intent) {
      const spaces = await storage.list<CatalogSpaceEntry>({
        prefix: "space/",
        limit: SPACE_LIMIT + 1,
      });
      if (spaces.size >= SPACE_LIMIT)
        throw new HttpError(
          409,
          `This prototype permits ${SPACE_LIMIT} Projects per account`,
          "project_capacity",
        );
      await this.requirePageRoom(limit);
      const createdAt = new Date().toISOString();
      intent = await reserveOperation(storage, {
        key,
        entry: {
          fingerprint: digest,
          pending: true,
          spaceId: newSpaceId(),
          pageId: crypto.randomUUID(),
          phase: "reserved",
          createdAt,
          title,
          description: description ?? "",
        },
      });
      // The intent, the Space entry and the content document's quota slot
      // commit together. A crash after this resumes from the same IDs.
      await storage.put({
        [key]: intent,
        [`space/${intent.spaceId}`]: {
          space_id: intent.spaceId,
          title,
          description: intent.description,
          document_id: intent.pageId,
          created_at: createdAt,
          updated_at: createdAt,
          pending: true,
        },
        [`page/${intent.pageId}`]: {
          page_id: intent.pageId,
          title: catalogTitle(title),
          created_at: createdAt,
          updated_at: createdAt,
          pending: true,
          ...contentMarker(intent.spaceId),
        },
      });
    }
    if (!projectCreation(intent)) throw new Error("Invalid project creation journal entry");
    return this.completeSpaceCreation(request, key, intent, identity.principal);
  }

  /** Run the creation lifecycle from its persisted state. Each effect is
   * idempotent; its outcome is persisted with the next state before the
   * following effect starts, so a retry resumes where the last one stopped. */
  async completeSpaceCreation(
    request: Request,
    key: string,
    intent: ProjectCreation,
    principal: string,
  ) {
    const storage = this.storage;
    intent.phase ??= "reserved";
    for (let effect = spaceCreationEffect(intent.phase); effect; ) {
      let event: SpaceCreationEvent;
      if (effect === "create_space_record") {
        const response = await this.env.PROJECTS.getByName(intent.spaceId).fetch(
          forwarded(request, "/internal/space/create", {
            space_id: intent.spaceId,
            title: intent.title,
            description: intent.description,
            document_id: intent.pageId,
          }),
        );
        if (!response.ok) return response;
        const space: unknown = await response.json();
        if (!isProjectMetadata(space)) throw new Error("Invalid created Project metadata");
        intent.space = space;
        event = "space_recorded";
      } else if (effect === "create_content_document") {
        const response = await this.env.PAGES.getByName(intent.pageId).fetch(
          forwarded(request, "/internal/create", {
            page_id: intent.pageId,
            title: intent.title,
            markdown: projectContentMarkdown(intent.description),
          }),
        );
        if (!response.ok) return response;
        const content: unknown = await response.json();
        if (!catalogObject(content) || typeof content.title !== "string")
          throw new Error("Invalid created content title");
        intent.contentTitle = content.title;
        event = "content_created";
      } else {
        const space = intent.space;
        if (!space) throw new Error("Missing created project record");
        intent.receipt = { ...space };
        const content = {
          page_id: intent.pageId,
          title: catalogTitle(intent.contentTitle),
          created_at: intent.createdAt,
          updated_at: intent.createdAt,
          ...contentMarker(intent.spaceId),
        };
        // Marked before its entry, as a creation is.
        const marks = await markPagesForIndex(this.env, storage, [intent.pageId]);
        await storage.put({
          [`space/${intent.spaceId}`]: {
            space_id: intent.spaceId,
            title: space.title,
            description: space.description,
            document_id: intent.pageId,
            created_at: space.created_at,
            updated_at: space.updated_at,
          },
          [`page/${intent.pageId}`]: content,
        });
        this.indexInBackground(principal, [{ entry: content, state: "active" }], marks);
        await markSpaceIndexDirty(storage);
        intent.pending = false;
        event = "committed";
      }
      ({ state: intent.phase, effect } = spaceCreationTransition(intent.phase, event));
      await storage.put(key, intent);
    }
    await storage.sync();
    return json(intent.receipt);
  }

  async updateSpace(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    const storage = this.storage;
    validateSpaceInput(args, { creating: false });
    await this.locationShape();
    const key = await operationKey(args, identity, "catalog");
    const digest = await fingerprint("update_space", args, identity);
    const inspected = await inspectOperation(storage, { key, digest });
    let intent = inspected.entry;
    if (intent && !intent.pending) {
      await storage.sync();
      return json(intent.receipt);
    }
    // The intent records its revision fence before the Space sees the
    // request. Every attempt carries that fence, so once the Space moves past
    // it the request can never apply again, even after the Space has evicted
    // this key's receipt.
    if (!intent) {
      intent = await reserveOperation(storage, {
        key,
        entry: {
          fingerprint: digest,
          pending: true,
          spaceId: args.space_id,
          expectedRevision: args.expected_revision,
        },
      });
      await storage.put(key, intent);
    }
    if (typeof intent.spaceId !== "string") throw new Error("Missing Project ID in update intent");
    const response = await this.env.PROJECTS.getByName(intent.spaceId).fetch(
      forwarded(request, "/internal/space/update", {
        space_id: intent.spaceId,
        // The Space keys its receipt as this Catalog does: by account and nonce.
        nonce: args.nonce,
        expected_revision: intent.expectedRevision,
        ...(args.title !== undefined && { title: args.title }),
        ...(args.description !== undefined && { description: args.description }),
      }),
    );
    if (response.status >= 400 && response.status < 500) {
      const failure = await response.json();
      // A retry past its fence may already have applied before its receipt
      // was evicted, or lost to a newer change. Either way it must not apply
      // now; the outcome is the Space as it is.
      if (inspected.entry && failure.code === "project_revision_conflict") {
        const current = await this.env.PROJECTS.getByName(intent.spaceId).fetch(
          forwarded(request, "/internal/space/read", { space_id: intent.spaceId }),
        );
        if (!current.ok) return current;
        intent.receipt = { superseded: true, applied: false, space: await current.json() };
        intent.pending = false;
        await storage.put(key, intent);
        await storage.sync();
        return json(intent.receipt);
      }
      // Otherwise the Space rejected input, access or a stale fence before
      // changing anything; the key is free for a corrected request.
      await storage.delete(key);
      await storage.sync();
      return json(failure, response.status);
    }
    if (!response.ok) return response;
    const receipt: unknown = await response.json();
    if (!catalogObject(receipt) || typeof receipt.updated_at !== "string")
      throw new Error("Invalid Project update receipt");
    intent.receipt = receipt;
    const entry = await storage.get<CatalogSpaceEntry>(`space/${intent.spaceId}`);
    if (entry && !entry.pending && entry.updated_at <= receipt.updated_at) {
      await storage.put(`space/${intent.spaceId}`, {
        ...entry,
        title: receipt.title,
        description: receipt.description,
        updated_at: receipt.updated_at,
      });
      await markSpaceIndexDirty(storage);
    }
    intent.pending = false;
    await storage.put(key, intent);
    await storage.sync();
    return json(intent.receipt);
  }

  /**
   * delete_project. Only the owner's Catalog holds the Project's `space/`
   * entry; anyone else is refused as update_project refuses them. A Project
   * that still holds a Page, active, being created or in Trash, is refused.
   * A preview reads and reserves nothing. A confirm runs the spaceDeletion
   * machine (space-lifecycle.ts) from its intent's persisted phase, so an
   * exact retry resumes or replays it.
   */
  async deleteSpace(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    const storage = this.storage;
    const action = validateSpaceDeletion(args);
    const spaceId = requireSpaceIdArgument(args.space_id);
    let key;
    let digest;
    let inspected;
    if (action === "confirm") {
      await this.locationShape();
      key = await operationKey(args, identity, "catalog");
      digest = await fingerprint("delete_project", args, identity);
      inspected = await inspectOperation(storage, { key, digest });
      const recorded = inspected.entry;
      if (recorded && !recorded.pending) {
        await storage.sync();
        return json(recorded.receipt);
      }
      if (recorded) {
        if (!projectDeletion(recorded)) throw new Error("Invalid project deletion journal entry");
        return await this.runSpaceDeletion(request, key, recorded);
      }
    }
    const entry = await storage.get<CatalogSpaceEntry>(`space/${spaceId}`);
    if (!entry || entry.deletion) return await this.spaceDeletionRefusal(request, spaceId);
    if (entry.pending)
      throw new HttpError(
        409,
        "This Project is still being created. Retry create_project with the same nonce and arguments.",
        "project_pending",
      );
    if (await projectHoldsPages(storage, spaceId)) {
      const { status, body } = PROJECT_NOT_EMPTY;
      return json(body, status);
    }
    if (action === "preview") return await this.previewSpaceDeletion(request, entry);
    if (!key || !digest || typeof args.preview_token !== "string")
      throw new Error("Missing confirmed deletion key or token");
    const intent = await reserveOperation(storage, {
      key,
      entry: {
        fingerprint: digest,
        pending: true,
        spaceId,
        documentId: entry.document_id,
        // Names this deletion to the Space, which holds it while it runs.
        deletionId: crypto.randomUUID(),
        previewToken: args.preview_token,
        // The content's Trash request key, fixed so a resumed trash replays.
        trashKey: `pd_${crypto.randomUUID()}`,
        phase: "reserved" as const,
        createdAt: new Date().toISOString(),
      },
    });
    await storage.put(key, intent);
    return await this.runSpaceDeletion(request, key, intent);
  }

  /** The refusal for a Project this Catalog doesn't own: the owner-only
   * refusal for a member, and a missing Project for everyone else. */
  async spaceDeletionRefusal(request: Request, spaceId: string) {
    const response = await this.env.PROJECTS.getByName(spaceId).fetch(
      forwarded(request, "/internal/space/read", { space_id: spaceId, claim: false }),
    );
    await response.body?.cancel();
    if (response.ok) throw new HttpError(403, "Only the Project owner can delete it");
    if (response.status >= 500) throw new HttpError(503, "Project is temporarily unavailable");
    throw spaceNotFound();
  }

  /** What the owner's content document holds now: its heads and discussion. */
  contentImpact(request: Request, documentId: string) {
    return this.env.PAGES.getByName(documentId).fetch(
      forwarded(request, CONTENT_IMPACT_PATH, { page_id: documentId }),
    );
  }

  /** delete_project's preview: what the deletion removes, from the Space and
   * the content document, and the Space's token bound to both. */
  async previewSpaceDeletion(request: Request, entry: CatalogSpaceEntry) {
    const content = await this.contentImpact(request, entry.document_id);
    if (!content.ok) return content;
    const { revision, heads, comment_heads, comment_threads, comment_count } = await content.json();
    const response = await this.env.PROJECTS.getByName(entry.space_id).fetch(
      forwarded(request, "/internal/space/delete", {
        space_id: entry.space_id,
        step: "preview",
        content_revision: revision,
        heads,
        comment_heads,
      }),
    );
    if (!response.ok) return response;
    const { preview_token, preview_expires_at, ...space } = await response.json();
    // The preview token binds the content's heads; the agent needs none.
    return json({
      ...space,
      comment_threads,
      comment_count,
      preview_token,
      preview_expires_at,
    });
  }

  /** Step the spaceDeletion machine from the intent's phase and run its
   * effects until it answers. A failure that leaves the outcome open throws,
   * and the intent stays at its last persisted phase for the retry. */
  async runSpaceDeletion(request: Request, key: string, intent: ProjectDeletion) {
    const run: DeletionRun = { request, key, intent, principal: this.ctx.id.name ?? null };
    let state: SpaceDeletionState = { name: intent.phase };
    let event: SpaceDeletionEvent = { type: "resume" };
    for (;;) {
      const result = spaceDeletion.step(state, event);
      let next;
      for (const effect of result.effects)
        next = (await this.runDeletionEffect(run, effect)) ?? next;
      if (result.response) {
        if ("reply" in result.response && result.response.reply === "receipt")
          return json(intent.receipt);
        if ("reply" in result.response) return run.reply;
        return json(result.response.body, result.response.status);
      }
      if (!next) throw new Error("A Project deletion stopped without an answer");
      ({ state } = result);
      event = next;
    }
  }

  async runDeletionEffect(
    run: DeletionRun,
    effect: SpaceDeletionEffect,
  ): Promise<SpaceDeletionEvent | undefined> {
    const storage = this.storage;
    const { request, key, intent } = run;
    const spaceKey = `space/${intent.spaceId}`;
    const page = this.env.PAGES.getByName(intent.documentId);
    const space = (body: CatalogObject) =>
      this.env.PROJECTS.getByName(intent.spaceId).fetch(
        forwarded(request, "/internal/space/delete", {
          space_id: intent.spaceId,
          deletion_id: intent.deletionId,
          ...body,
        }),
      );
    switch (effect.type) {
      case "close_space": {
        // Resumed after a crash, the Project may have gained a Page.
        if (await projectHoldsPages(storage, intent.spaceId))
          return { type: "closed", ok: false, refusal: "not_empty" };
        const content = await this.contentImpact(request, intent.documentId);
        if (!content.ok) {
          await requireAnswer(content);
          run.reply = content;
          return { type: "closed", ok: false, refusal: "space" };
        }
        const { revision, heads, comment_heads } = await content.json();
        const closed = await space({
          step: "close",
          content_revision: revision,
          heads,
          comment_heads,
          preview_token: intent.previewToken,
        });
        if (!closed.ok) {
          await requireAnswer(closed);
          run.reply = closed;
          return { type: "closed", ok: false, refusal: "space" };
        }
        // The heads the Space recorded when it closed, which a repeated close
        // answers too: the trash compares against exactly these.
        const recorded = await closed.json();
        intent.heads = recorded.heads;
        intent.commentHeads = recorded.comment_heads;
        return { type: "closed", ok: true };
      }
      case "hide_project": {
        const entry = await storage.get<CatalogSpaceEntry>(spaceKey);
        if (entry && entry.deletion !== intent.deletionId)
          await storage.put(spaceKey, { ...entry, deletion: intent.deletionId });
        await markSpaceIndexDirty(storage);
        return;
      }
      case "show_project": {
        const entry = await storage.get<CatalogSpaceEntry>(spaceKey);
        if (entry?.deletion === intent.deletionId) {
          const { deletion: _deletion, ...shown } = entry;
          await storage.put(spaceKey, shown);
          await markSpaceIndexDirty(storage);
        }
        return;
      }
      case "persist":
        intent.phase = effect.state;
        if (effect.state === "deleted") {
          intent.pending = false;
          intent.receipt = { space_id: intent.spaceId, deleted: true };
        }
        await storage.put(key, intent);
        return;
      case "trash_content": {
        const response = await page.fetch(
          forwarded(request, "/internal/trash", {
            page_id: intent.documentId,
            nonce: intent.trashKey,
            // Null heads: the content's documents weren't opened, and the
            // trash applies only while that holds.
            ...(intent.heads && { base_heads: intent.heads }),
            base_comment_heads: intent.commentHeads,
          }),
        );
        if (response.ok) {
          // The purge applies only at the revision this trash reached.
          intent.contentRevision = (await response.json()).current.revision;
          return { type: "trashed", outcome: "trashed" };
        }
        if (response.status === 404) return { type: "trashed", outcome: "missing" };
        const failure = await refusalOf(response);
        if (failure.code === "stale_revision") return { type: "trashed", outcome: "changed" };
        throw failure;
      }
      case "reopen_space": {
        const response = await space({ step: "reopen" });
        if (!response.ok) throw await refusalOf(response);
        return { type: "reopened" };
      }
      case "purge_content":
        for (let previewed = false; ; previewed = true) {
          if (!intent.purge) {
            const preview = await page.fetch(
              forwarded(request, "/internal/purge", {
                page_id: intent.documentId,
                action: "preview",
              }),
            );
            if (preview.status === 404) return { type: "purged" };
            if (!preview.ok) throw await refusalOf(preview);
            // Kept with the intent: a resumed confirm repeats the same
            // payload, so the Page replays a purge it already applied.
            intent.purge = {
              key: `pd_${crypto.randomUUID()}`,
              token: (await preview.json()).preview_token,
            };
            await storage.put(key, intent);
          }
          const confirmed = await page.fetch(
            forwarded(request, "/internal/purge", {
              page_id: intent.documentId,
              action: "confirm",
              preview_token: intent.purge.token,
              nonce: intent.purge.key,
              expected_revision: intent.contentRevision,
            }),
          );
          if (confirmed.status === 404) return { type: "purged" };
          if (confirmed.ok) {
            if ((await confirmed.json()).current?.state === "deleted") return { type: "purged" };
            throw new HttpError(503, "The Project's content was not deleted; retry");
          }
          const failure = await refusalOf(confirmed);
          // A stored preview that expired was refused before anything
          // changed: preview once more under a new key.
          if (failure.code !== "purge_preview_invalid" || previewed) throw failure;
          delete intent.purge;
          await storage.put(key, intent);
        }
      case "forget_catalog": {
        const now = new Date().toISOString();
        const current = { state: "deleted", revision: (intent.contentRevision ?? 0) + 1 };
        const item = await lifecycleIndexItem(storage, intent.documentId, current, now);
        const marks = item ? await markPagesForIndex(this.env, storage, [intent.documentId]) : [];
        // The deletion tombstone lands with the content's entry removal, so a
        // late title projection never lists the content again.
        await projectLifecycle(storage, intent.documentId, current, { marked: true, now });
        await storage.delete(spaceKey);
        await markSpaceIndexDirty(storage);
        if (item && run.principal) this.indexInBackground(run.principal, [item], marks);
        return { type: "forgotten" };
      }
      case "remove_space": {
        const response = await space({ step: "delete" });
        if (!response.ok) throw await refusalOf(response);
        return { type: "removed" };
      }
      case "release":
        await storage.delete(key);
        await storage.sync();
        return;
      case "sync":
        await storage.sync();
        return;
    }
    throw new Error("Unknown Project deletion effect");
  }

  /** Project a renamed Project content document's title to the Project host,
   * the owner's `space/` entry and the D1 space index. Throws 503 when the
   * Project host is unavailable so the Page host's title projection retries. */
  async projectSpaceTitle(
    spaceId: string,
    documentId: string,
    title: string,
    observedAt: string,
  ): Promise<void> {
    const spaceKey = `space/${spaceId}`;
    const entry = await this.storage.get<CatalogSpaceEntry>(spaceKey);
    if (
      !entry ||
      entry.pending ||
      entry.deletion ||
      entry.updated_at > observedAt ||
      entry.title === title
    )
      return;
    let nextTitle = title;
    let nextUpdatedAt = observedAt;
    if (this.env.PROJECTS) {
      const response = await withTimeout(
        this.env.PROJECTS.getByName(spaceId).fetch(
          new Request("https://pages.internal/internal/space/projection", {
            method: "POST",
            body: JSON.stringify({
              space_id: spaceId,
              document_id: documentId,
              title,
              observed_at: observedAt,
            }),
          }),
        ),
        serialQueueBounds.projectionMs,
        "Project title projection timed out",
      );
      if (response.status >= 500) throw new HttpError(503, "Project unavailable");
      if (!response.ok) {
        await response.body?.cancel?.();
        return;
      }
      const projected = catalogFields(await response.json());
      if (typeof projected.title === "string") nextTitle = projected.title;
      if (typeof projected.updated_at === "string") nextUpdatedAt = projected.updated_at;
    }
    if (entry.title === nextTitle && entry.updated_at >= nextUpdatedAt) return;
    await this.storage.put(spaceKey, {
      ...entry,
      title: nextTitle,
      updated_at: nextUpdatedAt,
    });
    await markSpaceIndexDirty(this.storage);
    this.projectReads.evict(spaceId);
  }

  /** The Space record answers with the caller's credentials. This account's
   * own entry only says whether its creation finished. */
  async getSpace(request: Request, args: CatalogObject) {
    const spaceId = requireSpaceIdArgument(args.space_id);
    if (Object.keys(args).some((name) => name !== "space_id"))
      throw new HttpError(400, "get_project takes only project_id");
    const entry = await this.storage.get<CatalogSpaceEntry>(`space/${spaceId}`);
    if (entry?.pending)
      throw new HttpError(
        409,
        "This Project is still being created. Retry create_project with the same nonce and arguments.",
        "project_pending",
      );
    const response = await this.env.PROJECTS.getByName(spaceId).fetch(
      forwarded(request, "/internal/space/read", { space_id: spaceId, opened: true }),
    );
    if (!response.ok) return response;
    const space = await response.json();
    if (entry && entry.updated_at < space.updated_at) {
      await this.storage.put(`space/${spaceId}`, {
        ...entry,
        title: space.title,
        description: space.description,
        updated_at: space.updated_at,
      });
      await markSpaceIndexDirty(this.storage);
    }
    return json(space);
  }

  /** Spaces this account owns, newest change first. D1 rows choose
   * candidates; each must match this account's own `space/` entry, which
   * supplies what is returned. */
  async listSpaces(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    const storage = this.storage;
    if (!args || typeof args !== "object" || Array.isArray(args))
      throw new HttpError(400, "Invalid list arguments", "invalid_list_arguments");
    const limit = args.limit ?? 50;
    if (
      typeof limit !== "number" ||
      (args.limit !== undefined && !Number.isSafeInteger(args.limit)) ||
      limit < 1 ||
      limit > 100
    )
      throw new HttpError(400, "limit must be an integer from 1 to 100", "invalid_list_arguments");
    if (args.cursor !== undefined && args.cursor !== null && typeof args.cursor !== "string")
      throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
    const timing = timingFor(request);
    // One Project host read, timed as a `space_read` run.
    const readSpace = (spaceId: string) =>
      timing.measure("space_read", () =>
        this.env.PROJECTS.getByName(spaceId).fetch(
          forwarded(request, "/internal/space/read", { space_id: spaceId }),
        ),
      );
    for (const spaceId of await timing.measure("invites", () =>
      invitedProjects(this.env, identity),
    )) {
      // A read here may claim the invitation on the Project's side, so it
      // runs on every listing and is never answered from memory.
      // An invitation is an untrusted candidate, not an existing membership.
      // Capacity conflicts or unavailable candidate hosts must not prevent
      // this account from listing unrelated Projects. The next listing retries.
      try {
        const response = await readSpace(spaceId);
        await response.body?.cancel();
      } catch {
        // Nothing from a failed candidate, including its title, is disclosed.
      }
    }
    const endDiscovery = timing.start("discovery");
    const discovered = await storage.list<{ space_id: string; owner: string }>({
      prefix: "project-discovery/",
    });
    const opened = await openedProjects(storage);
    endDiscovery();
    if (discovered.size || opened.length) {
      // Owned Projects, member hints and opened hints, one candidate per
      // Project, so a Project with more than one is read once.
      type Candidate = { space_id: string; pending?: boolean; deletion?: string };
      const candidates = new Map<string, Candidate>();
      for (const candidate of [
        ...(await storage.list<CatalogSpaceEntry>({ prefix: "space/" })).values(),
        ...discovered.values(),
        ...opened,
      ])
        if (!candidates.has(candidate.space_id)) candidates.set(candidate.space_id, candidate);
      // Each candidate's answer is remembered for 30 seconds
      // (project-read-memo.ts); a reuse counts as `space_memo`. Only a 200
      // answer is kept.
      const basis = accessBasis(identity);
      // Each Project is its own host, so the reads run
      // `projectReadBounds.concurrency` at a time: a listing waits about as
      // long as its slowest reads, not their sum. The answers are sorted
      // below, so the order they arrive in decides nothing. `space_read`
      // still sums every read, so it can exceed the listing's own time.
      const readCandidate = async (candidate: Candidate) => {
        if (candidate.pending || candidate.deletion) return null;
        const kept = this.projectReads.lookup(candidate.space_id, basis, Date.now());
        if (isProjectMetadata(kept)) {
          timing.count("space_memo");
          return kept;
        }
        const generation = this.projectReads.begin(candidate.space_id);
        const response = await readSpace(candidate.space_id);
        if (response.ok) {
          const space: unknown = await response.json();
          if (!isProjectMetadata(space)) throw new Error("Invalid listed Project metadata");
          this.projectReads.answered(candidate.space_id, generation, basis, space, Date.now());
          return space;
        }
        if (![403, 404, 409].includes(response.status))
          throw new HttpError(503, "Project access is temporarily unavailable");
        return null;
      };
      const spaces = (
        await boundedMap([...candidates.values()], projectReadBounds.concurrency, readCandidate)
      ).filter((space) => space !== null);
      const context = {
        principal: identity.principal,
        needle: null,
        inTrash: false,
        scope: "spaces",
      };
      const after = args.cursor
        ? await openCursor(this.env, context, args.cursor, undefined, {
            maxLength: SHORT_CURSOR_MAX_LENGTH,
          })
        : null;
      const sorted = [...new Map(spaces.map((space) => [space.space_id, space])).values()]
        .sort(
          (a, b) =>
            b.updated_at.localeCompare(a.updated_at) || b.space_id.localeCompare(a.space_id),
        )
        .filter(
          (space) =>
            !after ||
            space.updated_at < after.updated_at ||
            (space.updated_at === after.updated_at && space.space_id < after.page_id),
        );
      const last = sorted[limit - 1];
      return json({
        spaces: sorted.slice(0, limit),
        limit,
        next_cursor:
          sorted.length > limit
            ? await sealCursor(this.env, context, {
                updated_at: last.updated_at,
                page_id: last.space_id,
              })
            : null,
        principal: identity.principal,
      });
    }
    const context = {
      principal: identity.principal,
      needle: null,
      inTrash: false,
      scope: "spaces",
    };
    // Project positions are an update time and a Project ID, never a title
    // key, so their cursors keep the short bound.
    const after = args.cursor
      ? await openCursor(this.env, context, args.cursor, undefined, {
          maxLength: SHORT_CURSOR_MAX_LENGTH,
        })
      : null;
    let source;
    const epoch = catalogIndexEpoch(this.env);
    if (epoch) {
      try {
        const db = await timing.measure("d1_open", () =>
          withTimeout(catalogIndexDatabase(this.env, this.ctx), catalogIndexTimeouts.read),
        );
        await timing.measure("reconcile", () =>
          reconcileSpaceIndex({ db, storage, principal: identity.principal, epoch }),
        );
        source = spaceIndexSource(db, { principal: identity.principal });
      } catch (error) {
        logFailure(error, "catalog-index");
      }
    }
    const scan = async (candidates: import("./catalog-index.ts").SpaceCandidateSource) => {
      const spaces = [];
      let position: import("./catalog-index.ts").SpacePosition | null = after;
      // Stale candidates are skipped; an account has at most SPACE_LIMIT.
      for (let scanned = 0; scanned < SPACE_LIMIT * 4; ) {
        const want = limit + 1 - spaces.length;
        const rows = await candidates.next(position, want);
        scanned += rows.length;
        for (const row of rows) {
          const entry = await storage.get<CatalogSpaceEntry>(`space/${row.page_id}`);
          if (!entry || entry.pending || entry.deletion) continue;
          spaces.push({
            row,
            space: {
              space_id: entry.space_id,
              role: "owner",
              owner: identity.principal,
              title: entry.title,
              description: entry.description ?? "",
              document_id: entry.document_id,
              created_at: entry.created_at,
              updated_at: entry.updated_at,
            },
          });
        }
        position = rows.at(-1) ?? position;
        if (spaces.length > limit || rows.length < want) return spaces;
      }
      return spaces;
    };
    let found;
    if (source) {
      try {
        found = await timing.measure("candidates", () => scan(source));
      } catch (error) {
        if (!(error instanceof CatalogIndexUnavailable)) throw error;
        logFailure(error, "catalog-index");
      }
    }
    found ??= await timing.measure("candidates", async () =>
      scan(await spaceCatalogSource(storage)),
    );
    const more = found.length > limit;
    return json({
      spaces: found.slice(0, limit).map(({ space }) => space),
      limit,
      next_cursor: more
        ? await sealCursor(this.env, context, {
            updated_at: found[limit - 1].row.updated_at,
            page_id: found[limit - 1].row.page_id,
          })
        : null,
      principal: identity.principal,
    });
  }

  /** Write owned entries' D1 rows (catalog-index.ts `indexOwnedEntries`)
   * after this request responds, and settle their Pages' `marks` once they
   * land. Started in the live request and held with waitUntil, so celld
   * runs its I/O to the end (request-hold.ts). A failed write leaves the
   * marks, which the next listing settles. */
  indexInBackground(principal: string, items: OwnedIndexItem[], marks: PageIndexMark[]) {
    if (!marks.length) return;
    const work = (async () => {
      try {
        if (!(await indexOwnedEntries(this.env, this.ctx, principal, items))) return;
      } catch (error) {
        logFailure(error, "catalog-index-write");
        return;
      }
      for (const mark of marks) await settlePageMark(this.storage, mark, "indexed");
    })();
    holdUntilSettled(this.ctx, work);
  }

  /** The access step of page_cards (page-cards.ts): which of up to
   * PAGE_CARDS_MAX IDs the caller may read, each checked as list_pages
   * checks its row. Answers IDs only; the gateway reads the objects. It runs
   * outside the serial queue (catalog-lanes.ts), so it must stay read-only:
   * a refused shared entry is pruned by the next listing that meets it. */
  async pageCards(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    const ids = parsePageCardIds(args.page_ids);
    const allowed = await timingFor(request).measure("cards", () =>
      allowedPageCards(ids, {
        storage: this.storage,
        verifyShared: (pageId) => this.verifyShared(request, pageId),
        map: boundedMap,
        checks: sharedCheckBounds.concurrency,
      }),
    );
    return json({ allowed, principal: identity.principal });
  }

  /** Ask the Page host, with the caller's own credentials, for one shared
   * title. A host that does not answer within the deadline counts as
   * unavailable, never as denied. Each check is one `verify` run. */
  async verifyShared(
    request: Request,
    pageId: string,
  ): Promise<VerifySharedResult & { overloaded?: boolean }> {
    const end = timingFor(request).start("verify");
    try {
      return await this.checkShared(request, pageId);
    } finally {
      end();
    }
  }
  async checkShared(
    request: Request,
    pageId: string,
  ): Promise<VerifySharedResult & { overloaded?: boolean }> {
    try {
      const response = await withTimeout(
        this.env.PAGES.getByName(pageId).fetch(forwarded(request, "/internal/catalog", {})),
        catalogIndexTimeouts.verify,
        "Shared Page check timed out",
      );
      if (response.ok) return { status: "ok", page: await response.json() };
      if ([403, 404].includes(response.status)) return { status: "denied" };
    } catch (error) {
      logFailure(error, "catalog-verify");
      // Cloudflare throws from the stub fetch of an overloaded object.
      if (catalogObject(error) && error.overloaded === true)
        return { status: "unavailable", overloaded: true };
    }
    return { status: "unavailable" };
  }

  /** This object's raw storage with the search index's schema current and
   * its rows brought under the gate's label, or null while the search gate
   * is off (search-gate.ts), when no SQL runs at all. Once per object life
   * and label: the schema migrates, and a label other than the stored one
   * marks every live row incomplete (adoptSearchEpoch), so the backfill
   * asks every Page's host again; a complete backfill then compares again.
   * Search SQL goes through `ctx.storage`, never the counted `storage`,
   * which keeps the Catalog's key counts. */
  searchIndexStorage() {
    const epoch = searchIndexEpoch(this.env);
    if (!epoch) return null;
    if (this.searchEpoch !== epoch) {
      migrateSearchIndex(this.ctx.storage);
      if (adoptSearchEpoch(this.ctx.storage, epoch)) this.backfill?.changed();
      this.searchEpoch = epoch;
    }
    return this.ctx.storage;
  }

  /** `/internal/search-push` and `/internal/search-remove` from a Page host
   * (search-catalog.ts). Unknown while the gate is off; host only. */
  async searchWrite(request: Request, pathname: string) {
    const storage = this.searchIndexStorage();
    if (!storage) throw new HttpError(404, "Not found");
    if (request.headers.has("authorization") || request.headers.has("cookie"))
      throw new HttpError(403, "Host only");
    const body = catalogFields(await readJson(request));
    return refusingSearch(() =>
      json(
        pathname === "/internal/search-push"
          ? applySearchPush(storage, body)
          : applySearchRemoval(storage, body),
      ),
    );
  }

  /** Remember this Catalog's principal in the search SQLite table so a cold
   * alarm wake (where `ctx.id.name` may be undefined on Cloudflare DOs) still
   * identifies itself to Page hosts during `/internal/search-sync`, without
   * writing any Catalog KV key. */
  rememberSearchPrincipal(storage: DurableObjectStorage, principal: string) {
    if (typeof principal !== "string" || !principal || this.searchPrincipal === principal) return;
    try {
      rememberSearchOwner(storage, principal);
      this.searchPrincipal = principal;
    } catch (error) {
      logFailure(error, "search-owner");
    }
  }

  /** Resolve this Catalog's principal for `/internal/search-sync`. Throws if
   * unknown rather than sending `{}` (which would make Page hosts answer
   * `recipient: false` and permanently settle or tombstone live Pages). */
  searchRecipientPrincipal(storage: DurableObjectStorage) {
    const known = this.ctx.id?.name ?? this.searchPrincipal ?? readSearchOwner(storage);
    if (typeof known !== "string" || !known)
      throw Error("Catalog principal unknown during search sync");
    this.searchPrincipal = known;
    return known;
  }

  /** This object's raw storage with the comment inbox's schema current
   * (user-comment-inbox.ts), or null while the comment inbox gate is off
   * (comment-inbox-gate.ts), when no inbox SQL runs. The schema migrates
   * once per object life. Inbox SQL goes through `ctx.storage`, never the
   * counted `storage`. */
  commentInboxStorage() {
    if (!commentInboxEnabled(this.env)) return null;
    if (!this.commentInboxMigrated) {
      migrateCommentInbox(this.ctx.storage);
      this.commentInboxMigrated = true;
    }
    return this.ctx.storage;
  }

  /** `/internal/comment-inbox-push` (`{ source, push }`) and
   * `/internal/comment-inbox-remove` (the removal) from a Page host
   * (comment-inbox-writer.ts). Host only. A malformed delivery is a 400
   * with the CommentInboxError's code.
   *
   * Unknown while the gate is off, with one exception: a purged Page's
   * removal is honored, so turning the inbox off never strands a deleted
   * Page's rows. An object with no inbox tables holds nothing and says so
   * without creating any. */
  async commentInboxWrite(request: Request, pathname: string) {
    const enabled = this.commentInboxStorage();
    const removing = pathname === "/internal/comment-inbox-remove";
    if (!enabled && !removing) throw new HttpError(404, "Not found");
    if (request.headers.has("authorization") || request.headers.has("cookie"))
      throw new HttpError(403, "Host only");
    const body = catalogFields(await readJson(request));
    if (!enabled) {
      if (body?.purged !== true) throw new HttpError(404, "Not found");
      if (!commentInboxExists(this.ctx.storage)) return json({ applied: true });
      migrateCommentInbox(this.ctx.storage);
    }
    const storage = this.ctx.storage;
    try {
      return json(
        pathname === "/internal/comment-inbox-push"
          ? applyInboxPush(storage, body?.push, { source: body?.source })
          : applyInboxRemoval(storage, body),
      );
    } catch (error) {
      if (error instanceof CommentInboxError)
        return Response.json({ error: error.message, code: error.code }, { status: 400 });
      throw error;
    }
  }

  /** `list_comment_inbox` and `mark_comment_inbox_read`
   * (comment-inbox-read.ts), in the `inbox` lane: they read and write the
   * inbox tables and no Catalog key. Unknown while the gate is off. */
  async commentInboxCall(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    operation: string,
    args: CatalogObject,
  ) {
    try {
      const storage = this.commentInboxStorage();
      if (!storage) throw commentInboxUnavailable();
      const principal = identity.principal;
      if (operation === "mark_comment_inbox_read") {
        requireWrite(identity);
        // The account whose rows the browser read, when it names one.
        const { expected_principal: expected, ...mark } = args;
        if (expected !== undefined && expected !== principal) throw inboxOtherAccount();
        if (mark.page_id !== undefined) requirePageIdArgument(mark.page_id);
        return json(markInbox({ storage, principal, args: mark }));
      }
      return json({
        ...(await readInbox({
          storage,
          principal,
          args,
          confirm: (pageId) => this.confirmInboxPage(request, pageId),
          map: boundedMap,
          concurrency: sharedCheckBounds.concurrency,
        })),
        principal,
      });
    } catch (error) {
      const refused = inboxRefusal(error);
      if (refused) return refused;
      throw error;
    }
  }

  /** Whether the caller can open one Page, for the comment inbox
   * (comment-inbox-read.ts `confirm`): the Page host's check with the
   * caller's credentials finds the Page active with its documents opened
   * (`documents_unopened` absent), as a shared search hit needs
   * (confirmSearchHit). A Page in Trash is denied, as its rows are removed
   * from every inbox; so is one whose documents this build does not open,
   * since read_page serves none of it. */
  async confirmInboxPage(request: Request, pageId: string) {
    const check = await this.verifyShared(request, pageId);
    if (check.status === "unavailable") return "unavailable";
    return check.status === "ok" &&
      (!check.page?.state || check.page.state === "active") &&
      check.page?.documents_unopened !== true
      ? "ok"
      : "denied";
  }

  /** search_pages (search-catalog.ts), in the `search` lane: read-only for
   * Catalog keys. Each search notices the backfill (search-backfill.ts). */
  async searchPages(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    return refusingSearch(async () => {
      const storage = this.searchIndexStorage();
      if (!storage) throw searchUnavailable();
      this.rememberSearchPrincipal(storage, identity.principal);
      const options = parseSearchArguments(args);
      const { entries } = (await this.scans.read(this.storage)).scan;
      let pageIds: string[];
      if (options.spaceId !== null) {
        requireSpaceIdArgument(options.spaceId);
        // Only a Project this account owns, as list_pages' owner path reads it.
        const space = await this.storage.get<CatalogSpaceEntry>(`space/${options.spaceId}`);
        if (!space || space.pending || space.deletion) throw searchScopeUnavailable();
        pageIds = projectPageIds(entries, options.spaceId);
      }
      const found = await timingFor(request).measure("search", () =>
        searchAccount({
          storage,
          query: options.query,
          limit: options.limit,
          sort: options.sort,
          source: options.source,
          pageIds,
          confirm: (hit) => this.confirmSearchHit(request, entries, hit),
          map: boundedMap,
          concurrency: sharedCheckBounds.concurrency,
        }),
      );
      // Once this object's backfill has nothing left to ask, a search no
      // longer lists the account's entries to compare them with the index,
      // until a write to its `page/` or `shared/` keys (`storage`) makes it
      // compare again.
      let pending = 0;
      if (this.searchBackfill.state.name !== "complete") {
        const status = backfillStatus(
          storage,
          await this.searchBackfillCandidates(entries),
          Date.now(),
        );
        await this.searchBackfill.notice(status);
        pending = status.pending;
      }
      return json({
        results: found.results,
        limit: options.limit,
        sort: options.sort,
        partial: found.partial,
        indexing: pending > 0 ? { pending } : null,
        principal: identity.principal,
      });
    });
  }

  /** Whether the caller may see one search candidate, with its title and
   * content time (search-catalog.ts searchAccount's `confirm`). An owned
   * hit needs this Catalog's own entry active in the location scan
   * `entries`, and takes its title and content time from that entry; it
   * wakes no Page object. So an owned Page whose documents this build does
   * not open still shows its snippet to its owner, and opening it shows the
   * refusal. A shared hit needs the Page host's check with the caller's
   * credentials to find the Page active with its documents opened
   * (`documents_unopened` absent), so no snippet shows for a shared Page
   * whose body read_page refuses. Its title and content time come from that
   * check, never from the index row, as a listing's do. */
  async confirmSearchHit(
    request: Request,
    entries: Map<string, LocationEntry>,
    hit: SearchHit,
  ): Promise<import("./search-catalog.ts").SearchConfirmResult> {
    if (hit.source === "owned") {
      if (entries.get(hit.page_id)?.state !== "active") return { status: "denied" };
      const entry = await this.storage.get<CatalogEntry>(`page/${hit.page_id}`);
      if (!entry || entry.pending || entry.reservation) return { status: "denied" };
      return {
        status: "ok",
        title: entry.title ?? hit.title,
        contentUpdatedAt: validTime(entry.content_updated_at)
          ? entry.content_updated_at
          : hit.content_updated_at,
      };
    }
    if (hit.source !== "shared") return { status: "denied" };
    const check = await this.verifyShared(request, hit.page_id);
    if (check.status === "unavailable") return { status: "unavailable" };
    if (
      check.status !== "ok" ||
      (check.page?.state && check.page.state !== "active") ||
      check.page?.documents_unopened === true
    )
      return { status: "denied" };
    return {
      status: "ok",
      title: typeof check.page.title === "string" ? check.page.title : hit.title,
      contentUpdatedAt: validTime(check.page.content_updated_at)
        ? check.page.content_updated_at
        : null,
    };
  }

  /** The Pages the backfill keeps in this account's index, as `[{ pageId,
   * contentMs }]`: its active owned Pages from the location scan `entries`,
   * then its `shared/` entries, each with the content time its entry holds
   * in ms (null without one). The location scan carries no content time, so
   * this lists every `page/` record as well: one more read of the owned
   * entries per comparison, the size of the scan itself. A comparison runs
   * per search only until the backfill is complete, and once per pass. */
  async searchBackfillCandidates(entries: Map<string, LocationEntry>) {
    const contentMs = (entry: CatalogEntry | undefined) =>
      validTime(entry?.content_updated_at) ? Date.parse(entry.content_updated_at) : null;
    const owned = await listAll<CatalogEntry>(this.storage, "page/");
    const shared = [...(await listAll<CatalogEntry>(this.storage, "shared/")).values()]
      .filter((entry) => validPageId(entry?.page_id) && !entries.has(entry.page_id))
      .map((entry) => ({ pageId: entry.page_id, contentMs: contentMs(entry) }));
    return [
      ...activePageIds(entries).map((pageId) => ({
        pageId,
        contentMs: contentMs(owned.get(`page/${pageId}`)),
      })),
      ...shared,
    ];
  }

  /** The search index backfill (search-backfill.ts), one per object life. */
  get searchBackfill() {
    return (this.backfill ??= new SearchBackfill({
      pass: async () => {
        const storage = this.searchIndexStorage();
        if (!storage) return { remaining: 0, retryAt: null };
        const { entries } = (await this.scans.read(this.storage)).scan;
        // Resolve recipient once per pass before asking any Page host so a
        // cold alarm with no known principal backs off the pass as a whole
        // without incrementing per-Page backoff attempts.
        const recipient = this.searchRecipientPrincipal(storage);
        return backfillPass({
          storage,
          candidates: await this.searchBackfillCandidates(entries),
          ask: (pageId) => this.askSearchSync(pageId, recipient),
          isListed: async (pageId) => {
            // Active owned Pages live under `page/<id>` (trashed live under
            // `trash/<id>`); match `locationScan` (catalog-location.ts) and
            // exclude reservations, pending creates, and Project content docs.
            const owned = await this.storage.get<CatalogEntry>(`page/${pageId}`);
            if (
              owned?.page_id &&
              !owned.reservation &&
              !owned.pending &&
              typeof owned.project_content !== "string"
            )
              return true;
            return Boolean(await this.storage.get<CatalogEntry>(`shared/${pageId}`));
          },
        });
      },
      arm: (at) => this.ctx.storage.setAlarm(at),
      onError: (error) => logFailure(error, "search-backfill"),
    }));
  }

  /** Ask a Page host to bring its readers' indexes up to date
   * (`/internal/search-sync`), naming this Catalog's principal as the
   * `recipient` to push to whatever the host's record says, waiting at most
   * searchBackfillBounds.timeoutMs for the answer, `{ outcome, recipient,
   * state }`. Rejects when the host does not answer with a 2xx. */
  async askSearchSync(pageId: string, recipient: string) {
    return await withTimeout(
      (async () => {
        const response = await this.env.PAGES.getByName(pageId).fetch(
          new Request("https://pages.internal/internal/search-sync", {
            method: "POST",
            body: JSON.stringify({ recipient }),
          }),
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw Error(`Search sync failed with ${response.status}`);
        }
        return await response.json();
      })(),
      searchBackfillBounds.timeoutMs,
      "Search sync timed out",
    );
  }

  /** The Durable Object alarm. Only the search backfill arms it
   * (search-backfill.ts); with the search gate off it does nothing. */
  async alarm() {
    if (!searchIndexEnabled(this.env)) return;
    await this.searchBackfill.alarm();
  }

  /** Child IDs of a Page another account owns, from that account's
   * Catalog. Only its owner's Catalog records what sits under it. */
  async childIdsFromOwner(owner: unknown, parentId: string, timing = NO_TIMING) {
    try {
      if (typeof owner !== "string") throw Error("Shared Page check named no owner");
      const response = await timing.measure("location", () =>
        withTimeout(
          this.env.CATALOGS.getByName(owner).fetch(locationRequest({ children_of: parentId })),
          catalogIndexTimeouts.verify,
          "Owner location read timed out",
        ),
      );
      if (!response.ok) throw Error(`Owner location read failed: ${response.status}`);
      const { children } = await response.json();
      return Array.isArray(children) ? children.filter(validPageId) : [];
    } catch (error) {
      logFailure(error, "catalog-location");
      throw sharedPagesUnavailable({
        overloaded: catalogObject(error) && error.overloaded === true,
      });
    }
  }

  /**
   * D1 or this Catalog's entries supply candidates; neither is authority for a
   * title. Owner rows must match this account's own `page/` (or `trash/`)
   * entry, and every other row is checked by its Page host. Titles shown come
   * from those checks; search matches the caller's own authorized snapshots.
   * The scan looks ahead for one verified row past the page, so rejected rows
   * set next_cursor only when the scan stops at its bound, and then only over
   * stale rows whose snapshots the caller was previously authorized to see.
   * The cursor is sealed to the caller, query, in_trash and filters (location,
   * kind, access and sort), and rejected rows are pruned on encounter. Rows
   * come back in the candidate source's order; a title sort orders by the
   * source's title snapshot, not the verified title shown.
   */
  async listPages(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
    limit: number,
  ) {
    const timing = timingFor(request);
    const options = parseListArguments(args);
    const storage = this.storage;
    const tagDb = options.tags ? await timing.measure("tag_db", () => this.tagDatabase()) : null;
    const keep = this.tagKeep(options, tagDb);
    if (options.inTrash) await pruneTombstonedTrash(storage);
    if (options.spaceId) {
      // Only the owner can see a Space in this build, and the owner's own
      // entry records it. A Space the caller can't see looks missing.
      const space = await storage.get<CatalogSpaceEntry>(`space/${options.spaceId}`);
      if (!space) return this.listSharedProjectPages(request, identity, options);
      if (space.pending || space.deletion) throw spaceNotFound();
    }
    // This account's entries record where each owned Page is, and its
    // Project is derived from them. A listing reads the map once, from the
    // scan memo when no write has changed an entry since the last scan
    // (counted as `scan_memo`). The scan counts every key, which checks the
    // stored counts: a build that wrote keys without them leaves them wrong
    // until this repairs them. A kept scan is checked once; until a write
    // drops it, nothing can change either count.
    const endScan = timing.start("scan");
    const scanned = await this.scans.read(storage);
    if (scanned.hit) timing.count("scan_memo");
    const { entries: locations, counts } = scanned.scan;
    if (!scanned.verified) {
      if (await storage.verifyCounts(counts)) logCountRepair(counts);
      this.scans.verified(scanned.token);
    }
    endScan();
    const quota = { limit, count: counts["page/"], trash_count: counts["trash/"] };
    // Child IDs of a shared parent, from its owner's Catalog.
    let sharedChildren: string[] | null | undefined;
    if (typeof options.parentId === "string") {
      if (locations.get(options.parentId)?.state === "active") {
        if (options.spaceId && projectOf(locations, options.parentId) !== options.spaceId)
          throw new HttpError(400, "parent_id is not in that Project", "placement_mismatch");
      } else {
        // Children of a Page shared with this account: the caller must be
        // able to read the parent before learning what sits under it.
        const shared = await this.verifyShared(request, options.parentId);
        if (shared.status === "unavailable") throw sharedPagesUnavailable(shared);
        if (shared.status !== "ok" || (shared.page.state && shared.page.state !== "active"))
          throw new HttpError(404, "Parent Page not found", "parent_unavailable");
        // Only a Page's owner places Pages under it, so no child of a shared
        // parent is the caller's own: an owned-only listing of one is empty.
        sharedChildren =
          options.access === "owned"
            ? []
            : await this.childIdsFromOwner(shared.page.owner, options.parentId, timing);
      }
    }
    // A Project's top level (`project_id` with `parent_id: null`) is its
    // roots. Its content document is not in `locations`, so never listed.
    const located = (pageId: string) => {
      const entry = locations.get(pageId);
      if (!entry) return false;
      if (options.spaceId && projectOf(locations, pageId) !== options.spaceId) return false;
      if (options.parentId === null && entry.parent_id !== null) return false;
      if (options.parentId && entry.parent_id !== options.parentId) return false;
      return true;
    };
    const filtered = options.spaceId !== null || options.parentId !== undefined;
    // Children of a shared parent come from its owner's Catalog, so a
    // rejected one may be a Page the caller can't see at all. That listing
    // checks every child before it paginates or filters by tag; see
    // scanCandidates.
    const scope = {
      locations,
      located,
      sharedChildren: sharedChildren && new Set(sharedChildren),
      exhaustive: !!sharedChildren,
      // The owner's Catalog names these children whether or not the caller
      // can read them, so the tag filter runs only on the ones that passed
      // the access check (scanCandidates).
      keepVerified: sharedChildren ? keep : null,
    };
    const context = {
      principal: identity.principal,
      needle: options.needle,
      inTrash: options.inTrash,
      scope: listScope(options),
    };
    // Every item is a Page today; other kinds list nothing until they exist.
    if (options.kind && options.kind !== "page")
      return json({
        pages: [],
        limit: options.limit,
        next_cursor: null,
        quota,
        principal: identity.principal,
        account: accountIdentity(identity),
      });
    // A position in this sort's shape (positionOf); the scan and the next
    // cursor keep that shape. `pinned` is the source that issued the cursor,
    // or null for a first page or a cursor from an earlier build.
    const { position: after, source: pinned } = options.cursor
      ? await openListingCursor(this.env, context, options.cursor, options.sort)
      : { position: null, source: null };
    const epoch = catalogIndexEpoch(this.env);
    let db: D1Database | null = null;
    let source;
    // While D1 is cooling after failing a D1 walk, only that kind of walk
    // opens it, so a restart can't pin D1 again (opensIndex).
    const opens = opensIndex({ pinned, cooldown: await readIndexCooldown(storage) });
    // D1 rows don't carry the location derived from this account's entries,
    // so a listing filtered by Project or parent reads the entries.
    if (epoch && !filtered && opens) {
      try {
        db = await timing.measure("d1_open", () =>
          withTimeout(catalogIndexDatabase(this.env, this.ctx), catalogIndexTimeouts.read),
        );
        const handle = db;
        const ready = await timing.measure("reconcile", () =>
          reconcileAccountIndex({
            db: handle,
            storage,
            principal: identity.principal,
            epoch,
            verify: (pageId) => this.verifyShared(request, pageId),
          }),
        );
        // While D1 may miss a Catalog write, a walk over it would end
        // early with no cursor; the Catalog entries serve while the pass
        // and the Page marks settle. A walk continues on the source that
        // issued its cursor, whatever the account's state now: the two order
        // shared rows differently (LIST_SOURCES). A walk that began on a
        // ready D1 misses at most rows written since it began. If D1 can't
        // serve a walk that began there, it restarts (below).
        if (pinned === "index" || (pinned === null && ready))
          source = indexSource(db, {
            principal: identity.principal,
            audiences: identityAudienceKeys(identity),
            inTrash: options.inTrash,
            needle: options.needle,
            access: options.access,
            sort: options.sort,
            tags: options.tags?.ast ?? null,
          });
      } catch (error) {
        // Listing degrades to the Catalog entries; editing never waits on D1.
        logFailure(error, "catalog-index");
      }
    }
    let result;
    if (source) {
      try {
        result = {
          ...(await timing.measure("candidates", () =>
            this.scanCandidates(request, identity, source, options, scope, after, db),
          )),
          source: "index" as const,
        };
      } catch (error) {
        if (!(error instanceof CatalogIndexUnavailable)) throw error;
        logFailure(error, "catalog-index");
      }
    }
    // A walk that began on D1 never continues on the Catalog entries: its
    // position is in D1's order. When D1 can't serve it (the database, the
    // pass or the scan failed, or the index is off), the walk restarts from
    // its first page. The refusal starts a cooldown, during which first
    // pages read the Catalog, so the restart lands there and stays there
    // even if D1 serves first pages and fails later ones. A Catalog walk
    // never needs D1.
    if (!result && pinned === "index") {
      await coolIndex(storage);
      throw new HttpError(
        400,
        "This listing's source is unavailable; restart from the first page",
        "invalid_cursor",
      );
    }
    result ??= {
      ...(await timing.measure("candidates", async () =>
        this.scanCandidates(
          request,
          identity,
          // Children of a shared parent are the IDs its owner's Catalog
          // returned, whether or not this account has discovered them.
          sharedChildren
            ? childIdSource(sharedChildren, options.sort)
            : await catalogSource(storage, {
                inTrash: options.inTrash,
                needle: options.needle,
                sort: options.sort,
                keep,
                owned:
                  options.access === "shared" ? () => false : (entry) => located(entry.page_id),
                // Shared Pages are never in a Project here, and never under a
                // parent this account owns.
                shared:
                  options.access !== "owned" && !options.spaceId && options.parentId === undefined,
              }),
          options,
          scope,
          after,
          null,
        ),
      )),
      source: "catalog" as const,
    };
    if (options.tags || options.includeTags)
      await timing.measure("tags", () => this.attachTags(result.pages, tagDb, !!options.tags));
    const response = json({
      pages: result.pages,
      limit: options.limit,
      next_cursor: result.next
        ? await sealPosition(
            this.env,
            { ...context, source: result.source },
            options.sort,
            result.next,
          )
        : null,
      quota,
      principal: identity.principal,
      account: accountIdentity(identity),
      ...(options.tags && { tag_filter: options.tags.canonical }),
    });
    response.headers.set("x-pages-catalog-source", result.source);
    return response;
  }

  async tagDatabase() {
    return pageTagsDatabase(this.env, this.ctx);
  }

  /** For a listing with a tag filter, `keep(pageIds)` answers the Set of IDs
   * that satisfy it, read from the `page_tags` table in D1. A failure is `tags_unavailable`: the
   * Catalog entries have no tags, so the listing can't answer without it. */
  tagKeep(options: ListOptions, db: Awaited<ReturnType<typeof openPageTags>> | null) {
    const tags = options.tags;
    if (!tags) return null;
    return async (pageIds: string[]) => {
      try {
        if (!db) throw tagsUnavailable();
        return await tagMatchingIds(db, tags.ast, pageIds);
      } catch (error) {
        logFailure(error, "page-tags");
        throw tagsUnavailable();
      }
    };
  }

  /** Set `tags` on each listed Page: an array, empty when it has none. Best
   * effort without a tag filter: a listing never fails for want of tags, and
   * a Page with no `tags` field means they could not be read. A tag filter
   * promises `tags` on every Page it returns, so when it can't read them the
   * listing is `tags_unavailable`, never Pages without their tags (`strict`).
   * `tagDb` is a handle from `tagDatabase`, or null to open one here: either
   * way the tag schema is current before the read. */
  async attachTags(
    pages: { page_id: string; tags?: string[] }[],
    tagDb: Awaited<ReturnType<typeof openPageTags>> | null,
    strict = false,
  ) {
    if (!pages.length) return;
    try {
      const handle =
        tagDb ?? (catalogIndexEpoch(this.env) ? await openPageTags(this.env, this.ctx) : null);
      if (!handle) {
        if (strict) throw tagsUnavailable();
        return;
      }
      const tags = await readPageTags(
        handle,
        pages.map((page) => page.page_id),
      );
      for (const page of pages) page.tags = tags.get(page.page_id) ?? [];
    } catch (error) {
      logFailure(error, "page-tags");
      if (strict) throw tagsUnavailable();
    }
  }

  /** Up to `options.limit` verified Pages after the position `after`, and the
   * position the next page resumes from, or null. Every position here is
   * `positionOf(options.sort, row)`: the refetch after a rejected candidate
   * and the next cursor resume from the order's key, never a row's own
   * `updated_at`. */
  async listSharedProjectPages(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    options: ListOptions,
  ) {
    const tagDb = options.tags ? await this.tagDatabase() : null;
    const keep = this.tagKeep(options, tagDb);
    const timing = timingFor(request);
    const spaceId = options.spaceId;
    if (!spaceId) throw spaceNotFound();
    const response = await timing.measure("space_read", () =>
      this.env.PROJECTS.getByName(spaceId).fetch(
        forwarded(request, "/internal/space/read", { space_id: options.spaceId }),
      ),
    );
    if (!response.ok) throw spaceNotFound();
    const project = await response.json();
    const locations = await timing.measure("location", () =>
      this.env.CATALOGS.getByName(project.owner).fetch(
        locationRequest({ project_pages: options.spaceId }),
      ),
    );
    if (!locations.ok) throw new HttpError(503, "Project Pages are temporarily unavailable");
    const payload: unknown = await locations.json();
    if (!catalogObject(payload) || !Array.isArray(payload.pages))
      throw new Error("Invalid Project locations");
    const entries = payload.pages.map((entry: unknown) => {
      if (
        !catalogObject(entry) ||
        typeof entry.page_id !== "string" ||
        (entry.parent_id !== null && typeof entry.parent_id !== "string")
      )
        throw new Error("Invalid Project location");
      return { page_id: entry.page_id, parent_id: entry.parent_id };
    });
    if (options.parentId && !entries.some((entry) => entry.page_id === options.parentId))
      throw new HttpError(400, "parent_id is not in that Project", "placement_mismatch");
    const ids = entries.filter(
      (entry) =>
        options.parentId === undefined ||
        (options.parentId === null
          ? entry.parent_id === null
          : entry.parent_id === options.parentId),
    );
    const context = {
      principal: identity.principal,
      needle: options.needle,
      inTrash: options.inTrash,
      scope: listScope(options),
    };
    const { position: after } = options.cursor
      ? await openListingCursor(this.env, context, options.cursor, options.sort)
      : { position: null };
    const candidates =
      options.inTrash || options.access === "owned" ? [] : ids.map((e) => e.page_id);
    const result = await this.scanCandidates(
      request,
      identity,
      childIdSource(candidates, options.sort),
      { ...options, spaceId: null },
      {
        locations: new Map(),
        located: () => false,
        sharedChildren: new Set(ids.map((entry) => entry.page_id)),
        exhaustive: true,
        // Filtered after each Page's access check, never before it.
        keepVerified: keep,
      },
      after,
      null,
    );
    const pages = result.pages.map((page) => ({
      ...page,
      space_id: options.spaceId,
      parent_id: entries.find((entry) => entry.page_id === page.page_id)?.parent_id,
    }));
    if (options.tags || options.includeTags) await this.attachTags(pages, tagDb, !!options.tags);
    return json({
      pages,
      limit: options.limit,
      next_cursor: result.next
        ? await sealPosition(this.env, { ...context, source: "catalog" }, options.sort, result.next)
        : null,
      principal: identity.principal,
      ...(options.tags && { tag_filter: options.tags.canonical }),
    });
  }

  async scanCandidates(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    source: CandidateSource,
    options: ListOptions,
    scope: ListingScope,
    after: ListingPosition | null,
    db: D1Database | null,
  ) {
    const storage = this.storage;
    const resumeAt = (row: ListingRow) => positionOf(options.sort, row);
    const pruned: PruneIndexRow[] = [];
    let stale = false;
    const check = async (row: CandidateRow) => {
      // A D1 row that matched only the cut search pattern (likePattern): it
      // counts as scanned and moves the position, but its snapshot lacks
      // the needle, so it lists nothing and asks no Page host.
      if (row.unmatched) return null;
      // Sources already apply `access`; these guards keep the other kind of
      // row out even if one doesn't, and keep owned-only listings from ever
      // asking a Page host about a shared row.
      if (row.owned ? options.access === "shared" : options.access === "owned") return null;
      if (row.owned) {
        const entry = await storage.get<CatalogEntry>(
          `${options.inTrash ? "trash/" : "page/"}${row.page_id}`,
        );
        if (!entry) {
          stale = true;
          pruned.push({
            page_id: row.page_id,
            principal: identity.principal,
            revision: row.revision,
            // Index rows carry the access row's time; a newer write survives.
            ...(row.revision !== undefined && { updated_at: row.updated_at }),
          });
        }
        if (!entry || entry.pending) return null;
        const title = catalogTitle(entry.title);
        if (!titleMatches(title, options.needle)) return null;
        // This account's entries record location; a candidate row only chose it.
        if (!options.inTrash && !scope.located(row.page_id)) return null;
        return {
          page_id: row.page_id,
          title,
          // D1 indexes an entry with no listing time at '', where the
          // Catalog fallback has no key: both leave the field out.
          created_at: entry.created_at ?? (row.created_at || undefined),
          updated_at: row.updated_at || undefined,
          // Both are this owner's observations of its own Page.
          content_updated_at: laterTime(entry.content_updated_at, row.content_updated_at),
          ...(entry.trashed_at ? { trashed_at: entry.trashed_at } : {}),
          ...(options.inTrash && trashFields({ ...entry, page_id: row.page_id })),
          // Top-level Pages in Your items keep the original row shape.
          ...publicLocation(scope.locations, row.page_id),
        };
      }
      // Pages in a Project belong to its owner in this build, and only owned
      // Pages hold sub-pages: a shared Page is listed under a parent only
      // when that parent's owner lists it as a child.
      if (options.inTrash || options.spaceId) return null;
      if (options.parentId !== undefined && !scope.sharedChildren?.has(row.page_id)) return null;
      const result = await this.verifyShared(request, row.page_id);
      if (result.status === "unavailable") throw sharedPagesUnavailable(result);
      if (result.status === "denied" || (result.page.state && result.page.state !== "active")) {
        pruned.push({
          page_id: row.page_id,
          principal: identity.principal,
          revision: row.revision,
          ...(row.revision !== undefined && { updated_at: row.updated_at }),
        });
        await storage.delete(`shared/${row.page_id}`);
        return null;
      }
      const title = catalogTitle(result.page.title);
      if (!titleMatches(title, options.needle)) return null;
      // A shared Page's parent shows only under a parent the caller can
      // already read; its Project never shows.
      // A child found through its parent's owner has no discovery time; the
      // host's title observation stands in.
      const observed = row.updated_at || result.page.title_observed_at;
      return {
        page_id: row.page_id,
        title,
        created_at: row.created_at || observed,
        updated_at: observed,
        // From the check, never from the candidate row: the caller can read
        // the Page, so when it last changed is theirs to see.
        content_updated_at: validTime(result.page.content_updated_at)
          ? result.page.content_updated_at
          : null,
        shared: true,
        ...(options.parentId !== undefined && { parent_id: options.parentId }),
      };
    };
    const limit = options.limit;
    // A bounded scan may stop on rejected candidates and return a cursor
    // over them. That is safe when every candidate is already disclosed to
    // the caller: its own entries, or Pages it discovered. A D1 row a cut
    // search pattern matched without the whole needle is the caller's own
    // row too, and the position after it carries only its own snapshot.
    // Candidates from another account's Catalog are not. An exhaustive scan checks up to
    // sharedChildBounds.scan of them per request, sharedCheckBounds at a time. Within that
    // bound it returns a cursor only when another authorized result follows
    // the page. Past it, the sealed cursor continues from the last child
    // checked; it shows the caller only that the parent has more children.
    const scanBound = scope.exhaustive ? sharedChildBounds.scan : limit * 2 + 16;
    const verified = [];
    let position = after;
    let scanned = 0;
    let exhausted = false;
    while (verified.length <= limit && scanned < scanBound) {
      const want = Math.min(limit + 1 - verified.length, scanBound - scanned);
      const rows = await source.next(position, want);
      let checked = await boundedMap(rows, sharedCheckBounds.concurrency, check);
      // A tag filter on candidates the caller may not be able to see runs on
      // the ones that passed their check, so a tag never decides what a
      // refused Page reveals, and a Page that fails the filter still counts
      // as scanned.
      if (scope.keepVerified && checked.some(Boolean)) {
        const matched = await scope.keepVerified(
          checked.filter((page) => page !== null).map((page) => page.page_id),
        );
        checked = checked.map((page) => (page && matched.has(page.page_id) ? page : null));
      }
      for (const [index, page] of checked.entries())
        if (page) verified.push({ page, row: rows[index] });
      scanned += rows.length;
      const lastRow = rows.at(-1);
      if (lastRow) position = resumeAt(lastRow);
      if (rows.length < want) {
        exhausted = true;
        break;
      }
    }
    // An exhaustive scan that stopped at its bound continues only if another
    // child remains. Its source is in memory, so the check is free.
    if (scope.exhaustive && !exhausted && verified.length <= limit)
      exhausted = (await source.next(position, 1)).length === 0;
    if (db) {
      // A rejected owner row means D1 missed a lifecycle change; reconcile it.
      if (stale) await markCatalogIndexDirty(storage);
      await pruneIndexRows(db, pruned).catch((error) => logFailure(error, "catalog-index-prune"));
    }
    if (verified.length > limit)
      return {
        pages: verified.slice(0, limit).map(({ page }) => page),
        next: resumeAt(verified[limit - 1].row),
      };
    // Only a scan stopped by its bound, not by the end of the candidates,
    // continues from the last scanned row.
    return { pages: verified.map(({ page }) => page), next: exhausted ? null : position };
  }
}
