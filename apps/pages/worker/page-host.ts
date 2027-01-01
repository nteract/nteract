import {
  LISTING_FENCE,
  memberListingEnabled,
  pageListingStep,
  type PageListingStateName,
  sendDelegation,
} from "./member-listing.ts";
import { listOperationEntries } from "./operation-journal.ts";
import type { HostEnv } from "./host-env.ts";
import { ActiveNodes, activeNodesEnabled } from "./active-nodes.ts";
import { prepareQueuedPagesSecrets } from "./sts-secrets.ts";
import { pageDocument } from "./page-document.ts";
import type { DurableObjectState, WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import * as A from "@automerge/automerge";
import { documentFeatures, unsupportedFeatures } from "../model/schema-features.ts";
import { commentsMigrated } from "../model/comments.ts";
import { SourceBytesCache } from "./source-bytes.ts";
import { viewDocUuid } from "../shared/document-ids.ts";
import { commentsDocumentId, derivedDocUuid, derivedDocumentId } from "./comments-store.ts";
import { SOURCES_ABSENT, sourcesStep } from "./sources-lifecycle.ts";
import { VIEW_ABSENT, viewStep } from "./view-lifecycle.ts";
import {
  WRITTEN_FORMATS,
  documentFormatsUnsupported,
  recordDocumentFormats,
  recordFormatsWritten,
} from "../model/document-types.ts";
import { storedFormUnsupported } from "../model/stored-form.ts";
import { RECORD_STORAGE_MODES } from "../shared/record-storage.ts";
import { BrowserWrites } from "./usage-session.ts";
import { oauthGrantActive } from "./oauth-store.ts";
import {
  hostUploadCapability,
  openUploadCapability,
  uploadIdentity,
  uploadScreen,
  verifyAssetUpload,
} from "./asset-uploads.ts";
import {
  DOWNLOAD_AUTHORIZE_PATH,
  verifyAssetDownload,
  openDownloadCapability,
  downloadVerdict,
  downloadRefusal,
  downloadIdentity,
} from "./asset-downloads.ts";
import {
  RENDER_HOST_PATHS,
  RENDER_LINK_HEADER,
  RENDER_SESSION_PATH,
  RENDER_SYNC_PATH,
  renderIdentity,
  renderSessionCandidates,
  type RenderClaims,
  verifyRenderLink,
  verifyRenderSession,
} from "./render-links.ts";
import { pageCard } from "../model/page-card.ts";
import {
  authenticate,
  extractOidcSessionCheck,
  HttpError,
  errorResponse,
  logFailure,
  json,
  withDomainAccess,
} from "./auth.ts";
import { SOCKET_JOINED_PREFIX } from "./hibernation.ts";
import { isHistoryCapacityError, logIncompleteHistory } from "./history-admission.ts";
import { guardContext } from "./storage-guard.ts";
import {
  COMMENTS_MODULE,
  PAGE_MODULE,
  SOURCES_MODULE,
  VIEW_MODULE,
  keyedDoc,
} from "./document-modules.ts";
import { StateRateLimiter } from "./state-rate-limiter.ts";
import {
  channelTypeRules,
  viewStateMetaFromRecord,
  type StatePatchRequest,
  type ViewStateSnapshot,
} from "../shared/view-state.ts";
import { ViewStateStore } from "./view-state-store.ts";
import { readView } from "../model/view-record.ts";
import { HOST_SENDER_ID, PlainSync, clearPrefixes } from "./plain-sync.ts";
import { logSyncRefused, logSyncRounds } from "./plain-sync-log.ts";
import { BLOCKING as BLOCKING_COMMENT_CODES } from "../sync/comments.ts";
import { DocumentPolicy, PermissionDenied } from "./policy.ts";
import { withAdmissionReason } from "./admission-reasons.ts";
import type { ProjectLease } from "./project-lease.ts";
import { COMMENTS_DOC, PAGE_DOC, SOURCES_DOC, recoverDocumentMutations } from "./mutations.ts";
import { claimInvitation, rememberDirectMemberName } from "./sharing.ts";
import { openedAudienceKey } from "./organization-access.ts";
import { pageAccess, pageRelation, pageState, restrictAccessDuringCommit } from "./access.ts";
import { catalogTitle } from "./catalog.ts";
import {
  CONTENT_ACTIVITY_KEY,
  ContentActivity,
  acceptedTime,
  changesContent,
} from "./content-activity.ts";
import { PAGE_CARD_KEY, PageCardWriter } from "./page-card-writer.ts";
import { pageSearchSections } from "../model/search-sections.ts";
import { searchIndexEnabled } from "./search-gate.ts";
import {
  SearchCallRefused,
  SearchPushWriter,
  removeDeletedPage,
  searchPushBounds,
} from "./search-push-writer.ts";
import { commentInboxEnabled } from "./comment-inbox-gate.ts";
import { inboxThreads } from "./comment-inbox-push.ts";
import {
  CommentInboxWriter,
  commentInboxBounds,
  removeDeletedInboxPage,
} from "./comment-inbox-writer.ts";
import { type CardImageGuard, cardObjectStore, deleteCardObjects } from "./card-images.ts";
import { TagError, normalizeTag } from "./page-tags.ts";
import { deletePageTags } from "./page-tags-store.ts";
import {
  catalogIndexEpoch,
  catalogIndexTimeouts,
  listingRestricted,
  reportContentActivity,
  reportPageIndex,
  restrictPageIndex,
  retirePageIndex,
  withTimeout,
} from "./catalog-index.ts";
import { isPlaced, placedAccounts } from "./catalog-recipients.ts";
import { validPageId } from "./registration.ts";
import { deleteUploadedAssets } from "./image-assets.ts";
import {
  claimableParentIds,
  hasClaimableProjectInvitation,
  LISTING_HEADER,
  listingAncestors,
  listingProject,
  listingSnapshot,
  PARENT_ACCESS_EMPTY,
  parentAccessStep,
  PROJECT_ACCESS_EMPTY,
  PROJECT_ACCESS_LEASE_MS,
  projectAccessStep,
  resolveInheritedAccess,
  type ParentAccessState,
} from "./project-access.ts";
import { type AfterQueue, serialQueueBounds } from "./serial-queue.ts";
import { holdUntilSettled } from "./request-hold.ts";
import { blockStatsEnabled, reportBlockStats } from "./block-stats.ts";
import { blockReport } from "../model/block-stats.ts";
import type { PageDoc } from "../types/pages.d.ts";
import { RoomReadProjection } from "../model/room-read-projection.ts";
import { DatasetSummaries } from "./dataset-summary.ts";
import { PageActivity } from "./page-activity.ts";
import { CREATION_COMMIT, CREATION_REPLAY, pageLifecycle, recordOf } from "./page-lifecycle.ts";
import {
  pageStartup,
  recordCommentsUuid,
  recordFallback,
  startupOf,
  storedTitleProjection,
  type StoredTitleProjection,
} from "./page-startup.ts";
import { titleProjection } from "./title-projection.ts";
import { noop } from "./gateway.ts";
import {
  abandonedError,
  recordNamesSources,
  VIEW_KEY_PREFIX,
  viewKey,
  logCommentRefused,
  PAGE_CARD_STORE_TIMEOUT_MS,
  PAGE_CARD_DELETE_TIMEOUT_MS,
  ASSET_DELETE_TIMEOUT_MS,
  DATASET_SUMMARY_TIMEOUT_MS,
  INDEX_REPORT_PENDING,
  TRASH_INDEX_REVISION,
  TITLE_PROJECTION_KEY,
  ACTIVITY_EPOCH_KEY,
  PROJECTION_PENDING,
  logCreationIntentConflict,
  LIFECYCLE_OPERATIONS,
  formatsReported,
  catalogAnswer,
} from "./host-support.ts";
import type { LifecycleEffect, LifecycleResponse } from "./page-lifecycle.ts";
import {
  CARD_DUE_KEY,
  PAGE_ALARM_BACKOFF_KEY,
  type HibernatedAttach,
  type HibernatedEntry,
  type HostHandle,
  type LifecycleContext,
  type PageCreationIntent,
  type PageHostRecord,
  type PageIdentity,
  type PageToolCall,
  type PendingLifecycle,
  type PreparedAccess,
  type ProjectAccessResolution,
  type SocketTerms,
  type SocketWire,
  type ViewEntry,
  finishPageRequest,
  loadedPageValue,
} from "./page-host-types.ts";
import { attachTiming, createTiming, serverTimingEnabled, timingFor } from "./server-timing.ts";
import * as pageTables from "./page-tables.ts";
import * as pageHibernation from "./page-hibernation.ts";
import * as pageRender from "./page-render.ts";
import * as pageRouter from "./page-router.ts";
import * as pageSyncConnect from "./page-sync-connect.ts";
import * as pageTools from "./page-tools.ts";
import * as pageLifecycleHost from "./page-lifecycle-host.ts";

type HostChange = import("../sync/host-handle.ts").HostHandleEventMap["change"];

type CompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
type Attachment = import("../types/pages.d.ts").PagesSocketAttachment;
type PlainConnection = import("./plain-sync.ts").PlainConnection;
export class Page {
  declare plain?: PlainSync;
  declare policy?: DocumentPolicy;
  declare repo?: PlainSync["repo"];
  declare serverSenderId?: typeof HOST_SENDER_ID;
  declare commentsUuid?: string;
  declare sourcesUuid?: string;
  declare viewStateStore?: ViewStateStore;
  private stateFrameTail: Promise<void> = Promise.resolve();
  declare stateRate?: StateRateLimiter;
  declare projectAccessResolutions?: WeakMap<object, ProjectAccessResolution>;
  declare projectLease?: ProjectLease;
  declare contentActivity?: ContentActivity;
  declare activeNodes?: ActiveNodes;
  declare activity?: PageActivity;
  declare browserWrites?: BrowserWrites;
  declare cardImageGuard?: CardImageGuard;
  declare datasetSummaries?: DatasetSummaries;
  declare sourceBytes?: SourceBytesCache;
  declare pageCard?: PageCardWriter | null;
  /** The stored CARD_DUE_KEY: undefined until read, null when nothing is
   * due. */
  declare cardDueAt?: number | null;
  /** Boots already failed for the due card. */
  declare cardDueTries?: number;
  /** A content change, or a creation, that no live request has armed a
   * card alarm for yet (armCardDue). */
  declare cardDueWanted?: boolean;
  declare searchPush?: SearchPushWriter | null;
  declare commentInbox?: CommentInboxWriter | null;
  declare views?: Map<string, ViewEntry>;
  declare contentReadProjection?: RoomReadProjection;
  declare readHeadsChanged?: () => void;

  get readProjection(): RoomReadProjection {
    return (this.contentReadProjection ??= new RoomReadProjection());
  }
  declare contentListener?: (event: HostChange) => void;
  declare commentsListener?: () => void;

  declare ctx: DurableObjectState;
  declare env: HostEnv;
  declare wires: Set<SocketWire>;
  declare wirePrincipals: Map<SocketWire, string>;
  declare hibernated: Map<WorkerSocket, HibernatedEntry>;
  declare recordedHibernatedCloses?: WeakSet<WorkerSocket>;
  declare sweepingAlarmDeadlines?: boolean;
  declare hibernatedByConn: Map<PlainConnection, HibernatedEntry>;
  declare oidcSessionChecks: WeakMap<object, NonNullable<Attachment["sessionCheck"]>>;
  declare rehydrated: boolean;
  declare rehydrating: Promise<void> | null;
  declare scheduledAlarmAt: number | null | undefined;
  declare alarmRetryAt: number | undefined;
  declare storedActivity: { epoch: string; revision: number } | null;
  declare tail: Promise<unknown>;
  declare listingState?: PageListingStateName;
  declare startupState: import("./page-startup.ts").PageStartupState;
  declare ready: Promise<void>;
  declare metadata: PageHostRecord | undefined;
  declare bootFinished: Promise<void> | undefined;
  declare bootError?: unknown;
  declare booting: Promise<void> | undefined;
  declare projectAccessState: ReturnType<typeof projectAccessStep>;
  declare parentAccessState: ParentAccessState;
  declare extendingLeases: boolean | undefined;
  declare alarmFailures: number | undefined;
  declare handle?: HostHandle;
  declare recoveryBlocked: { code: string; pending: boolean; message: string } | undefined;
  declare contentUnobservable: boolean | undefined;
  declare contentHandle: HostHandle | undefined;
  declare commentsWatched: HostHandle | undefined;
  declare commentInboxTitle: string | undefined;
  declare commentsHandle?: HostHandle;
  declare sourcesState: import("./sources-lifecycle.ts").SourcesState | undefined;
  declare sourcesHandle?: HostHandle;
  declare viewSlots: Promise<unknown> | undefined;
  declare initializing: Promise<void> | undefined;
  declare activityHandle: HostHandle | undefined;
  declare activityListener:
    | ((event: import("../sync/host-handle.ts").HostHandleEventMap["ephemeral-message"]) => void)
    | undefined;
  declare titleProjection: import("./title-projection.ts").TitleProjectionState | undefined;
  declare titleStorageTail: Promise<unknown> | undefined;
  /** Last stored edit time for title delivery while no content recorder is open. */
  declare projectionContentTime?: string | null;
  declare indexedReaders: Map<string, string | null> | undefined;
  declare indexReportPending: boolean | undefined;
  declare indexTail: Promise<unknown> | undefined;
  declare indexRepairing: boolean | undefined;
  declare pendingAccess: PageHostRecord | undefined;
  declare policyMetadata: PageHostRecord | undefined;
  declare pendingLifecycle?: PendingLifecycle;
  declare datasetSummariesClosed: boolean | undefined;
  declare sourceBytesClosed: boolean | undefined;
  declare deletionFinished: boolean | undefined;

  constructor(ctx: DurableObjectState, env: HostEnv) {
    // Every storage user this host builds reaches storage through this one
    // context, whose writes are refused once the object is abandoned
    // (storage-guard.ts, resetBoot).
    this.ctx = guardContext(ctx, () => this.storageRefusal());
    this.env = env;
    this.wires = new Set();
    this.wirePrincipals = new Map();
    this.hibernated = new Map();
    this.hibernatedByConn = new Map();
    this.oidcSessionChecks = new WeakMap();
    this.rehydrated = false;
    this.rehydrating = null;
    this.scheduledAlarmAt = undefined;
    this.storedActivity = null;
    this.tail = Promise.resolve();
    this.startupState = pageStartup.initial;
    // `ready` means the host record is read. Booting the repo and loading the
    // document is page-startup's `boot`: here for a record that needs it at
    // once, otherwise on the first request that needs the document.
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      const [metadata, creation, retry] = await Promise.all([
        this.ctx.storage.get<PageHostRecord>("host/document"),
        this.ctx.storage.get<PageCreationIntent>("host/creation"),
        this.ctx.storage.get<{ at: number; failures: number }>(PAGE_ALARM_BACKOFF_KEY),
      ]);
      this.alarmRetryAt = retry?.at;
      this.alarmFailures = retry?.failures;
      this.metadata = metadata;
      if (metadata?.memberListing === 1) {
        // A hibernated socket might be a read-only render socket. Keep the
        // withdrawal obligation and refuse offers until the next reset.
        if (this.ctx.getWebSockets?.().length) this.listingState = "owedSync";
        // Pages with an ACL or non-active lifecycle withdrew before persisting
        // that record and never offer, so cold restarts owe no withdrawal.
        else if (metadata.acl || pageState(metadata) !== "active") this.listingState = "free";
      }
      this.stepStartup({ type: "loaded", start: startupOf(metadata, creation) }, creation);
      if (this.booting) await this.booting;
      // A failed boot fails construction, so the runtime resets the object.
      if (this.startup.name === "failed") throw this.bootError;
    });
    // At the runtime's 30 s limit this rejects while the record read or the
    // boot inside it runs on, and the object is abandoned (resetBoot).
    this.ready.catch((error) => this.resetBoot(error));
  }

  /** page-startup's state. A host built without the constructor (a test
   * fixture over a loaded document) is booted. */
  get startup() {
    return this.startupState ?? { name: "ready" };
  }

  /** Step page-startup and run its effect. `creation` is the creation intent
   * the constructor read; only its boot can have one (startupOf). */
  stepStartup(event: import("./page-startup.ts").PageStartupEvent, creation?: PageCreationIntent) {
    const result = pageStartup.step(this.startup, event);
    this.startupState = result.state;
    for (const effect of result.effects)
      if (effect.type === "boot") this.startBoot(effect.within, creation);
    return result;
  }

  /**
   * Run the one boot, ending it with a page-startup event. `booting` and
   * `bootError` are the effect's handles (machine state is JSON): `booting`
   * settles when the boot does and never rejects, and each waiter then asks
   * the machine again.
   *
   * Both boots run inside `blockConcurrencyWhile`: the constructor's own, or
   * one the request that needs the document opens. A throw there resets the
   * object, so the next request reaches a new object that starts from storage
   * again. So does the runtime's 30 s limit, but that doesn't stop this
   * object: on celld 0.6.3 its boot runs on, and so do its timers and
   * requests, all writing the storage the new object boots from
   * (scripts/celld-boot-probe.mjs). A `blockConcurrencyWhile` that rejects
   * while the boot still runs leaves the object `abandoned` (resetBoot). From
   * then on its storage refuses every write (storage-guard.ts), its
   * background work stops, and the boot ends at its next checkpoint
   * (assertNotAbandoned) or at the first write it tries. The request that
   * opened the boot awaits it and holds it, so a caller that goes away
   * doesn't strand it (request-hold.ts).
   */
  startBoot(within: "constructor" | "request", creation?: PageCreationIntent) {
    let started = false;
    let finish!: () => void;
    // Settles when bootHost itself has returned or thrown. A request's
    // `blockConcurrencyWhile` can reject at the runtime's limit while
    // bootHost runs on, so `booting` may settle first.
    this.bootFinished = new Promise<void>((resolve) => (finish = resolve));
    const boot = async () => {
      started = true;
      try {
        await this.bootHost(creation);
      } catch (error) {
        if (this.startup.name === "booting") this.bootError = error;
        this.stepStartup({ type: "bootFailed" });
        throw error;
      } finally {
        finish();
      }
      this.stepStartup({ type: "booted" });
    };
    const run = within === "request" ? this.ctx.blockConcurrencyWhile(boot) : boot();
    // Settles once a rejection is recorded, so a waiter sees `abandoned`.
    this.booting = run.then(noop, (error) => this.resetBoot(error));
    // A `blockConcurrencyWhile` that never ran the boot has nothing to wait for.
    void this.booting.then(() => started || finish());
    if (within === "request") holdUntilSettled(this.ctx, run);
  }

  /** A `blockConcurrencyWhile` that held the record read or the boot
   * rejected. While either still runs, the runtime has reset this object
   * under it: the object is abandoned, its storage refuses writes from here
   * on, and every request still here gets `error`. After the boot's own
   * throw, or once it finished, page-startup changes nothing. */
  resetBoot(error: unknown) {
    if (this.stepStartup({ type: "reset" }).rejected) return;
    this.bootError = error || abandonedError();
    this.retireAbandoned();
  }

  /** Stop what an abandoned object would go on doing. Background work stops
   * at once; plain sync closes once bootHost, which may still be building
   * it, has returned or thrown
   * (`bootFinished`). That can be long after a request's
   * `blockConcurrencyWhile` rejected, since initializeRepo assigns them only
   * at its end. The storage guard already refuses their writes. */
  retireAbandoned() {
    const stop = () => {
      this.contentActivity?.stop();
      this.projectLease?.stop();
      this.pageCard?.stop();
      this.searchPush?.stop();
      this.commentInbox?.stop();
      this.scheduledAlarmAt = undefined;
      this.unwatchContent();
    };
    stop();
    void (async () => {
      await this.bootFinished;
      // A boot that ran on may have built more since the reset.
      stop();
      await Promise.resolve()
        .then(() => this.plain?.close?.())
        .catch((error) => logFailure(error, "abandoned-close"));
    })();
  }

  /** The error this object's storage writes are refused with: the reset's,
   * once it is abandoned. Never a falsy value then, which the guard would
   * read as "allowed". */
  storageRefusal() {
    if (this.startup.name !== "abandoned") return undefined;
    return (this.bootError ||= abandonedError());
  }

  /** Throw when this object was abandoned (page-startup's `abandoned`). The
   * storage guard refuses every write anyway; these checks end the boot early,
   * before work whose writes would only be refused. */
  assertNotAbandoned() {
    const error = this.storageRefusal();
    if (error) throw error;
  }

  /** Boot the repo and run the lifecycle's boot effects over the durable
   * record and any creation intent the constructor read. A lazy start has no
   * creation intent (startupOf), and only this host writes its record, which
   * nothing does before the boot. */
  async bootHost(creation?: PageCreationIntent) {
    // Looking up an unknown page must not create plain storage or a repo.
    if (!this.metadata && !creation) return;
    if (creation && this.metadata) logCreationIntentConflict(creation.metadata, this.metadata);
    // Trash retirement needs only the durable record. A document or comment
    // repository that cannot open must not leave the index listing it active.
    if (this.metadata && pageState(this.metadata) === "trashed") {
      await this.retireCatalogIndex(this.metadata);
      this.assertNotAbandoned();
    }
    await this.initializeRepo(this.metadata ?? creation?.metadata);
    this.assertNotAbandoned();
    // The commit phase lived only in memory: the durable record and any
    // creation intent decide what boot installs or loads.
    const { effects } = pageLifecycle.step(this.lifecycleState(), {
      type: "boot",
      record: recordOf(this.metadata),
      creation: creation ? recordOf(creation.metadata) : null,
    });
    await this.applyLifecycle(effects, { intent: creation });
  }

  /** Wait until the host is booted, starting the boot if nothing has. Throws
   * the boot's error when it failed. Every request except a check answered
   * from the record passes through here before it reads host state. */
  startupDecision(type: "catalog" | "document") {
    const { response } = this.stepStartup({ type });
    if (!response) throw Error("Page startup check has no response");
    return response.serve;
  }

  async documentReady() {
    for (;;) {
      const serve = this.startupDecision("document");
      if (serve === "document") return;
      if (serve === "failed") throw this.bootError;
      await this.settledBoot();
    }
  }

  /** Wait for the running boot. Its end, or a reset of the object under it,
   * is a page-startup event recorded before `booting` settles, so the state
   * has moved on when this returns. The throw guards that invariant: without
   * it, a waiter would ask the machine again forever. */
  async settledBoot() {
    await this.booting;
    if (this.startup.name === "booting") throw Error("Page startup did not settle");
  }

  /**
   * Answer a shared-Page check (`/internal/catalog`) from the host record,
   * without booting the repo, or return null to answer from the loaded host.
   *
   * Only in page-startup's `metadata`, or `failed` while the runtime replaces
   * the object; a running boot is awaited first. Storage is read again: the host
   * record is the access authority, and its current value decides. The
   * order and refusals are run()'s: authenticate, refuse a Page hidden in
   * Trash or deleted, claim an invitation, then `policy.account`. Anything
   * the record can't answer the same way returns null (recordFallback, a
   * grant holder's check of a trashed Page, a claimable invitation).
   *
   * The title is the one this host last projected to the Catalogs and the
   * index (`host/title-projection`), with its observation, and the content
   * time is the stored one, as the loaded host's first check reports them.
   * The projection follows each `cacheTitle`, so it can trail the document
   * only by a title change no booted request has projected yet; it is the
   * title every member's Catalog was last sent.
   *
   * It projects nothing and reports nothing to the index. A loaded host's
   * first check does both, and that stays the repair for a lost projection:
   * a projection or index report not yet seen to land leaves a mark that
   * boots this check instead, and each reader's reconcile pass rewrites its
   * own row from this answer.
   */
  async catalogFromRecord(request: Request, listing?: unknown) {
    for (;;) {
      const serve = this.startupDecision("catalog");
      if (serve === "document") return null;
      if (serve === "record") break;
      if (serve === "failed") throw this.bootError;
      await this.settledBoot();
    }
    const storage = this.ctx.storage;
    const [metadata, creation, projection, activity, reportPending, projectionPending] =
      await Promise.all([
        storage.get<PageHostRecord>("host/document"),
        storage.get<PageCreationIntent>("host/creation"),
        storage.get<import("./page-startup.ts").StoredTitleProjection>(TITLE_PROJECTION_KEY),
        storage.get<{ content_updated_at?: string }>(CONTENT_ACTIVITY_KEY),
        storage.get<boolean>(INDEX_REPORT_PENDING),
        storage.get<boolean>(PROJECTION_PENDING),
      ]);
    if (
      !metadata ||
      recordFallback({ record: metadata, creation, projection, reportPending, projectionPending })
    )
      return null;
    const identity = await this.identify(request, listing);
    const projectAccess =
      identity.principal === metadata?.owner
        ? null
        : await this.projectAccessFor(identity, metadata);
    const parentAccess =
      identity.principal === metadata?.owner ? [] : this.parentAccessForCaller(identity);
    const effective = { ...metadata, projectAccess, parentAccess };
    const hidden = this.hiddenRefusal(identity, false, metadata);
    if (hidden) throw hidden;
    const deleted = this.deletedRefusal(identity, false, metadata);
    if (deleted) throw deleted;
    if (pageState(metadata) === "trashed") return null;
    if (await claimInvitation(metadata, identity, this.env)) return null;
    if (await hasClaimableProjectInvitation(projectAccess, identity, this.env)) return null;
    if ((await claimableParentIds(parentAccess, identity, this.env)).length > 0) return null;
    new DocumentPolicy({
      metadata: () => effective,
      projectUnavailable: (who) => this.projectUnavailable(who),
    }).account(identity);
    const stored = storedTitleProjection(projection);
    if (!stored) return null;
    const fence = request.headers.get(LISTING_FENCE);
    const offered = fence && (await this.offerListingFromRecord(metadata));
    const response = json(
      catalogAnswer(effective, identity, {
        listing: this.parentListing(request, identity),
        title: stored.title,
        observed: { at: stored.observed_at, keep: stored.keep !== false },
        contentUpdatedAt: acceptedTime(activity?.content_updated_at),
        formats: formatsReported(this.env),
        rolePartial: this.inheritedPartial(identity),
      }),
    );
    if (offered && fence) response.headers.set(LISTING_FENCE, fence);
    return response;
  }

  /** linkPreview's answer, or the one refusal for every reason it has. */
  linkPreviewResponse(request: Request) {
    return pageRender.linkPreviewResponse(this, request);
  }

  /** Zero-boot policy snapshot for descendant Pages and move scope checks.
   * Reads only host metadata (and live/projected title), never booting Automerge. */
  async pagePolicyResponse(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      owner?: unknown;
      page_id?: unknown;
    } | null;
    const owner = typeof body?.owner === "string" ? body.owner : "";
    if (!owner) return json({ error: "Owner required" }, 400);
    const loaded = this.startup.name === "ready";
    const storage = this.ctx.storage;
    const [metadata, creation, projection, projectionPending] = await Promise.all([
      loaded
        ? (this.policyMetadata ?? this.metadata)
        : storage.get<PageHostRecord>("host/document"),
      storage.get<PageCreationIntent>("host/creation"),
      loaded && this.handle ? null : storage.get<StoredTitleProjection>(TITLE_PROJECTION_KEY),
      loaded && this.handle ? null : storage.get<boolean>(PROJECTION_PENDING),
    ]);
    if (
      !metadata ||
      creation ||
      metadata.owner !== owner ||
      pageState(metadata) !== "active" ||
      (typeof body?.page_id === "string" && body.page_id !== metadata.pageId)
    )
      return json({ error: "Page not found" }, 404);
    const projected = projectionPending === true ? null : storedTitleProjection(projection);
    const title =
      loaded && this.handle
        ? this.handle.doc().title
        : (projected?.title ?? this.titleProjection?.record?.title);
    return json({
      page_id: metadata.pageId,
      owner: metadata.owner,
      ...(typeof title === "string" && { title }),
      acl: metadata.acl ?? { revision: 0, members: {}, invites: {} },
    });
  }

  /** The caller of a link preview's check: its own session or API key,
   * authenticated as every host route does. */
  linkIdentity(request: Request) {
    return authenticate(request, this.env);
  }

  /** Authenticate a request's caller with its own credentials. The asset
   * authorization route alone also takes an upload capability, the download
   * route a download capability, and the render routes a render capability
   * and nothing else. This Page verifies each with its own key
   * (asset-uploads.ts, asset-downloads.ts, render-links.ts); the identity it
   * stands for then meets the same checks as any other. */
  async identify(request: Request, listing?: unknown) {
    const capability = hostUploadCapability(request);
    const path = new URL(request.url).pathname;
    const download = path === DOWNLOAD_AUTHORIZE_PATH;
    const grantActive = (grant: string) => oauthGrantActive(this.env, grant);
    // A render route's caller is the minter its capability names, and
    // nothing else the request carries.
    const render = RENDER_HOST_PATHS.includes(path)
      ? await withDomainAccess(
          renderIdentity(
            path === RENDER_SESSION_PATH
              ? await verifyRenderLink(
                  this.ctx.storage,
                  request.headers.get(RENDER_LINK_HEADER),
                  this.metadata?.pageId,
                  grantActive,
                )
              : this.admitRenderSession(
                  request,
                  await verifyRenderSession(
                    this.ctx.storage,
                    renderSessionCandidates(request),
                    this.metadata?.pageId,
                    grantActive,
                  ),
                ),
          ),
          this.env,
        )
      : undefined;
    const identity =
      render ??
      (download
        ? await withDomainAccess(
            downloadIdentity(
              await verifyAssetDownload(
                this.ctx.storage,
                request.headers.get("x-pages-download") ?? "",
                this.metadata?.pageId,
                request.headers.get("x-pages-download-asset"),
                (grant) => oauthGrantActive(this.env, grant),
              ),
            ),
            this.env,
          )
        : capability === undefined
          ? await authenticate(request, this.env)
          : await withDomainAccess(
              uploadIdentity(
                await verifyAssetUpload(this.ctx.storage, capability, {
                  pageId: this.metadata?.pageId,
                  grantActive: (grantId) => oauthGrantActive(this.env, grantId),
                }),
              ),
              this.env,
            ));
    if (identity.principal !== this.metadata?.owner && this.metadata) {
      const metadata = this.metadata;
      const snapshot =
        !!listing &&
        path === "/internal/catalog" &&
        pageState(metadata) === "active" &&
        !this.pendingAccess &&
        !this.pendingLifecycle &&
        !this.hasOpenSyncSockets()
          ? listingSnapshot(
              listing,
              metadata,
              identity.principal,
              this.projectAccessState?.fence,
              this.parentAccessState?.fence,
            )
          : undefined;
      if (snapshot !== undefined) {
        // The listing knows only this caller's inherited grants. Never install
        // them as the Page's lease or let them affect another request or socket.
        (this.projectAccessResolutions ??= new WeakMap()).set(identity, {
          owner: metadata.owner,
          pageId: metadata.pageId,
          listing: true,
          snapshot: snapshot.project,
          parents: snapshot.parents,
          unavailable: false,
        });
      } else
        await timingFor(request).measure("access", () =>
          this.refreshProjectAccessFor(identity, metadata),
        );
    }
    if (
      this.supportsHibernation() &&
      identity.credentialKind === "oidc" &&
      request.headers.get("upgrade")?.toLowerCase() === "websocket"
    ) {
      const check = await extractOidcSessionCheck(request, this.env);
      if (check) this.oidcSessionChecks.set(identity, check);
    }
    return identity;
  }

  /** Only this request's own successful resolution can answer for children.
   * In particular a failed refresh must never export a previous lease. */
  parentListing(request: Request, identity: PageIdentity) {
    if (request.headers.get(LISTING_HEADER) !== "parent") return;
    const metadata = this.policyMetadata ?? this.metadata;
    if (!metadata?.owner || !metadata.pageId) return;
    const resolved = this.projectAccessResolutions?.get(identity);
    if (!resolved || resolved.unavailable || resolved.parentsUnavailable) return;
    if (resolved.snapshot !== this.projectAccessForCaller(identity)) return;
    const parents = listingAncestors(metadata, resolved.parents, identity.principal);
    if (!parents) return;
    const scan = resolved.snapshot?.scan ?? resolved.parents[0]?.scan ?? resolved.scan;
    const validUntil =
      resolved.snapshot?.valid_until ??
      resolved.parents[0]?.valid_until ??
      Date.now() + PROJECT_ACCESS_LEASE_MS;
    return listingProject(resolved.snapshot, identity.principal, {
      scan,
      owner: metadata.owner,
      parents,
      validUntil,
    });
  }

  ensureProjectLease() {
    return pageHibernation.ensureProjectLease(this);
  }

  nextProjectLeaseDeadline() {
    return pageHibernation.nextProjectLeaseDeadline(this);
  }

  applyProjectAccessUpdate() {
    return pageHibernation.applyProjectAccessUpdate(this);
  }

  renewProjectLease() {
    return pageHibernation.renewProjectLease(this);
  }

  supportsHibernation() {
    return pageHibernation.supportsHibernation(this);
  }

  hasOpenSyncSockets() {
    return pageHibernation.hasOpenSyncSockets(this);
  }

  persistSocketAttachment(entry?: HibernatedEntry) {
    return pageHibernation.persistSocketAttachment(this, entry);
  }

  recordSocketJoined(
    conn: PlainConnection,
    doc: Pick<import("../sync/host.ts").HostDocument, "id">,
  ) {
    return pageHibernation.recordSocketJoined(this, conn, doc);
  }

  armCardDue(now = Date.now()) {
    return pageHibernation.armCardDue(this, now);
  }

  cardDuePass(now: number) {
    return pageHibernation.cardDuePass(this, now);
  }

  scheduleNextAlarm(options?: { throwOnError?: boolean }) {
    return pageHibernation.scheduleNextAlarm(this, options);
  }

  ensureRehydrated() {
    return pageHibernation.ensureRehydrated(this);
  }

  attachHibernatedSocket(attach: HibernatedAttach) {
    return pageHibernation.attachHibernatedSocket(this, attach);
  }

  webSocketMessage(ws: WorkerSocket, message: string | ArrayBuffer) {
    return pageHibernation.webSocketMessage(this, ws, message);
  }

  webSocketClose(ws: WorkerSocket, code: number, reason: string) {
    return pageHibernation.webSocketClose(this, ws, code, reason);
  }

  webSocketError(ws: WorkerSocket) {
    return pageHibernation.webSocketError(this, ws);
  }

  alarm() {
    return pageHibernation.alarm(this);
  }

  alarmPass() {
    return pageHibernation.alarmPass(this);
  }

  /** The live tables on this Page, once it is permanently deleted
   * (page-tables.ts). */
  oweTables() {
    return pageTables.oweTables(this);
  }

  surveyTables() {
    return pageTables.surveyTables(this);
  }
  releaseTables(budgetMs?: number) {
    return pageTables.releaseTables(this, budgetMs);
  }

  tablesDueAt() {
    return pageTables.tablesDueAt(this);
  }

  resolveProjectAccessFor(
    identity: object,
    metadata: Parameters<typeof resolveInheritedAccess>[1],
  ) {
    return pageHibernation.resolveProjectAccessFor(this, identity, metadata);
  }

  async refreshProjectAccessFor(
    identity: object,
    metadata: Parameters<typeof resolveInheritedAccess>[1],
  ) {
    const observed = this.projectAccessState ?? PROJECT_ACCESS_EMPTY;
    const observedParents = this.parentAccessState ?? PARENT_ACCESS_EMPTY;
    const {
      snapshot,
      parents = [],
      unavailable,
      parentsUnavailable,
    } = await this.resolveProjectAccessFor(identity, metadata);
    // An unfinished read is this caller's alone. Only a settled answer
    // replaces the snapshot every caller is decided against.
    if (
      metadata?.owner &&
      !unavailable &&
      metadata.owner === this.metadata?.owner &&
      metadata.pageId === this.metadata?.pageId
    ) {
      this.projectAccessState = projectAccessStep(this.projectAccessState ?? PROJECT_ACCESS_EMPTY, {
        observed,
        owner: metadata.owner,
        snapshot,
      });
      if (!parentsUnavailable)
        this.parentAccessState = parentAccessStep(this.parentAccessState ?? PARENT_ACCESS_EMPTY, {
          observed: observedParents,
          owner: metadata.owner,
          parents,
        });
      this.applyProjectAccessUpdate();
    }
  }

  projectUnavailable(identity?: object | null) {
    return pageHibernation.projectUnavailable(this, identity);
  }

  get projectAccess() {
    return this.projectAccessState?.snapshot ?? null;
  }

  get parentAccess() {
    return this.parentAccessState?.name === "available" ? this.parentAccessState.parents : [];
  }

  /** Whether `deadline` is when this host's Project or ancestor lease ends.
   * The two are installed separately, so they can end at different times. */
  isInheritedLeaseEnd(deadline: number) {
    return (
      this.projectAccess?.valid_until === deadline || this.parentAccess[0]?.valid_until === deadline
    );
  }

  enforcedMetadata(identity?: Partial<CompactIdentity> | null) {
    return pageHibernation.enforcedMetadata(this, identity);
  }

  projectAccessForCaller(identity?: object | null) {
    return pageHibernation.projectAccessForCaller(this, identity);
  }

  parentAccessForCaller(identity?: object | null) {
    return pageHibernation.parentAccessForCaller(this, identity);
  }

  inheritedPartial(identity?: object | null) {
    return pageHibernation.inheritedPartial(this, identity);
  }

  projectAccessFor(identity: object, metadata: Parameters<typeof resolveInheritedAccess>[1]) {
    return pageHibernation.projectAccessFor(this, identity, metadata);
  }

  /** Load the serving document. A trashed record whose document cannot be
   * loaded is treated as transiently unavailable: startup completes, requests
   * answer 503, and the next request tries again. Permanent absence is only
   * established by a deleted record or the owner Catalog's tombstone.
   *
   * A record in a format this build doesn't write (formatRefusal) loads
   * neither document, only the title this host last projected, which its
   * lifecycle receipts and listings carry.
   */
  async loadDocument() {
    if (this.formatRefusal()) {
      await this.restoreTitleProjection();
      return;
    }
    try {
      this.handle = await loadedPageValue(this.repo, "document repository").find(
        loadedPageValue(this.metadata, "metadata").documentId,
      );
    } catch (error) {
      if (pageState(this.metadata) !== "trashed") throw error;
      logFailure(error, "trashed-document-load");
      return;
    }
    logIncompleteHistory(this.handle.doc());
    this.observeActivity();
    // Journal recovery writes; a boot the runtime gave up on stops here.
    this.assertNotAbandoned();
    if (this.pageEditable()) {
      try {
        await recoverDocumentMutations(this.ctx.storage, this.handle, () => this.flush());
      } catch (error) {
        if (isHistoryCapacityError(error)) {
          // Preserve accepted history and any unresolved pending intent when a
          // replayed edit exceeds this Page's history capacity.
          this.recoveryBlocked = {
            code: "page_recovery_blocked",
            pending: true,
            message:
              "A pending edit exceeds this Page's history capacity. Accepted content is available read-only.",
          };
        } else throw error;
      }
    }
    await this.loadComments();
    await this.sourcesEvent({ type: "boot", recorded: recordNamesSources(this.metadata) });
    await this.loadStateIfStored();
    for (const [viewId, format] of await this.storedViews()) {
      // A view in a format this build doesn't write is never opened: not
      // served, replayed, rewritten or released. It still counts toward the
      // cap, and purge still removes it.
      if (format !== WRITTEN_FORMATS[VIEW_MODULE.type]) continue;
      // A key whose document a release already removed: importing would
      // create its genesis, which SyncHost's gate refuses while the Page's
      // stamp names a feature this build lacks, failing the boot. The slot
      // stays, unserved, until a build that supports the stamp boots.
      if (
        !this.pageEditable() &&
        this.views?.get(viewId) === undefined &&
        !(await loadedPageValue(this.plain, "sync host").stored(
          derivedDocumentId(
            await viewDocUuid(loadedPageValue(this.metadata, "metadata").pageId, viewId),
          ),
        ))
      )
        continue;
      const opened = this.views?.get(viewId)?.state.name === "ready";
      // A slot no write landed in: the host stopped between the key and the
      // journal entry, or the write failed after the key. Released only by
      // the boot that opened it, before any socket can hold the document,
      // and not while its journal can't replay (a pending intent may fill
      // it). A release that fails leaves the slot `releasing`, unserved and
      // unlisted, and the Page boots; the next boot or write to the id runs
      // it again.
      await this.releasingTolerated(viewId, { type: "boot", recorded: true });
      const doc = this.viewDoc(viewId);
      if (
        !opened &&
        doc &&
        doc.revision === undefined &&
        this.pageEditable() &&
        !this.views?.get(viewId)?.recoveryDeferred
      )
        await this.releasingTolerated(viewId, { type: "release" });
      this.forgetIdleView(viewId);
    }
    await this.restoreTitleProjection();
    // After recovery: a replayed journal entry was accepted before the
    // restart, not now.
    await this.watchContent();
  }

  /** Record content changes on the serving document (content-activity.ts).
   * The stored time is restored first, so this host's next report carries
   * it. A change counts when its patches touch the title or blocks; the
   * comments document isn't observed.
   *
   * The listener runs on the repository's scheduler loop, in a request that
   * may have responded long ago, so it only records: requests pump the
   * effects (`run`), and so does each resident socket (`serve`). */
  async watchContent() {
    if (!this.handle) return;
    if (typeof this.handle.on !== "function" || typeof this.handle.off !== "function") {
      // A host without the event API never records content activity. Tests
      // and the local E2E fixture fail at once; a deployed host logs once.
      const error = TypeError("The serving document handle has no event API");
      if (globalThis.process?.env?.NODE_TEST_CONTEXT || this.env.PAGES_E2E_ONLY === "true")
        throw error;
      if (!this.contentUnobservable) logFailure(error, "content-activity");
      this.contentUnobservable = true;
      return;
    }
    // Deletion stops the recorder for good; nothing loads a deleted Page.
    if (this.contentActivity?.state.name === "stopped") return;
    this.contentActivity ??= new ContentActivity({
      storage: this.ctx.storage,
      report: (value) => {
        // Beside each flush, from this live request: the card, if its first
        // screen changed (page-card-writer.ts). A card failure is logged
        // there and never fails the flush.
        this.pageCard?.request();
        this.pageCard?.pump();
        // And the readers' search indexes (search-push-writer.ts), which
        // fail and retry on their own.
        this.searchPush?.request();
        this.searchPush?.pump();
        // And the readers' comment inboxes (comment-inbox-writer.ts), when
        // the title is not the one the writer last built with: a row
        // carries the Page's title and nothing else of its body, so an edit
        // to the body asks for no pass.
        if (this.commentInbox && this.commentInboxTitle !== this.listedTitle())
          this.commentInbox.request();
        this.commentInbox?.pump();
        return this.reportContent(value);
      },
      hold: (work) => holdUntilSettled(this.ctx, work),
      onError: (error) => logFailure(error, "content-activity"),
    });
    this.pageCard ??= this.cardWriter();
    this.searchPush ??= this.searchPushWriter();
    this.commentInbox ??= this.commentInboxWriter();
    await this.contentActivity.restore();
    await this.pageCard?.restore();
    await this.searchPush?.restore();
    // Every caller loads the comments document first (loadComments), so the
    // restore compares the threads it holds.
    await this.commentInbox?.restore();
    if (this.contentHandle !== this.handle) {
      this.unwatchContent();
      this.contentHandle = this.handle;
      this.activeNodes = activeNodesEnabled(this.env) ? new ActiveNodes() : undefined;
      this.contentListener ??= ({ patches, heads, beforeHeads }) => {
        // First, and for every commit: the hint's positions follow each one
        // in order, and the host swallows a throw from the calls after it.
        const content = changesContent(patches);
        const prefix = this.plain?.hostActorPrefix;
        if (content && prefix) this.activeNodes?.changed(heads, beforeHeads, patches, prefix);
        else this.activeNodes?.passed(heads, beforeHeads, content);
        this.readProjection.invalidate();
        if (content) {
          loadedPageValue(this.contentActivity, "content activity").changed();
          this.cardDueWanted = true;
        }
      };
      this.handle.on("change", this.contentListener);
      this.readHeadsChanged ??= () => this.readProjection.invalidate();
      this.handle.on("heads-changed", this.readHeadsChanged);
    }
    this.watchComments();
  }

  /** Ask the comment inbox writer for a pass on every change to the comments
   * document: a message added, edited or deleted, a thread resolved or
   * reopened. The writer coalesces requests during a pass, so there is no
   * window. As for content, the listener runs on the repository's loop and
   * only records; a live request's `pump()` starts the pass. One listener per
   * handle; unwatchContent removes it. */
  watchComments() {
    if (!this.commentInbox || this.commentsWatched === this.commentsHandle) return;
    this.unwatchComments();
    if (typeof this.commentsHandle?.on !== "function") return;
    this.commentsWatched = this.commentsHandle;
    this.commentsListener ??= () => this.commentInbox?.request();
    this.commentsHandle.on("change", this.commentsListener);
  }

  /** Detach the comments listener from the handle it was attached to. */
  unwatchComments() {
    if (this.commentsListener) this.commentsWatched?.off?.("change", this.commentsListener);
    this.commentsWatched = undefined;
  }

  /** The card writer for this host, or null without a Page assets bucket. */
  cardWriter() {
    const bucket = this.env.PAGES_ASSETS;
    if (!bucket) return null;
    return new PageCardWriter({
      storage: this.ctx.storage,
      build: async () => {
        if (!this.handle || pageState(this.metadata) !== "active") return null;
        return pageCard(pageDocument(this.handle.doc()), {
          contentUpdatedAt: this.contentActivity?.value ?? null,
          viewTitle: (viewId) => this.viewDoc(viewId)?.title,
        });
      },
      // card.json, shared with card image uploads (card-images.ts).
      store: {
        head: () =>
          withTimeout(
            cardObjectStore(bucket, loadedPageValue(this.metadata, "metadata").pageId).head(),
            PAGE_CARD_STORE_TIMEOUT_MS,
            "Page card read timed out",
          ),
        put: (bundle, options) =>
          withTimeout(
            cardObjectStore(bucket, loadedPageValue(this.metadata, "metadata").pageId).put(
              bundle,
              options,
            ),
            PAGE_CARD_STORE_TIMEOUT_MS,
            "Page card write timed out",
          ),
        delete: () => this.deleteCard(),
      },
      hold: (work) => holdUntilSettled(this.ctx, work),
      onError: (error) => logFailure(error, "page-card"),
      // A newer host's card stays: one line, no Page ID or content.
      onSkip: () =>
        console.info(
          JSON.stringify({
            service: "nteract-pages-native",
            event: "page_card.superseded",
            timestamp: new Date().toISOString(),
          }),
        ),
    });
  }

  /** The search push writer for this host (search-push-writer.ts), or null
   * while the search index gate is off (search-gate.ts) or there is no
   * Catalog namespace to push to. */
  searchPushWriter() {
    if (!searchIndexEnabled(this.env) || !this.env.CATALOGS) return null;
    return new SearchPushWriter({
      storage: this.ctx.storage,
      build: async () => {
        if (!this.handle || pageState(this.metadata) !== "active") return null;
        const doc = pageDocument(this.handle.doc());
        const { sections, truncated } = await pageSearchSections(doc);
        return {
          title: catalogTitle(doc.title),
          sections,
          truncated,
          contentUpdatedAt: this.contentActivity?.value ?? null,
          heads: A.getHeads(doc),
        };
      },
      metadata: () => this.metadata ?? null,
      heads: () => (this.handle ? A.getHeads(this.handle.doc()) : null),
      contentTime: () => this.contentActivity?.value ?? null,
      send: (principal, path, body) => this.searchSend(principal, path, body),
      hold: (work) => holdUntilSettled(this.ctx, work),
      onError: (error) => logFailure(error, "search-push"),
    });
  }

  /** The comment inbox writer for this host (comment-inbox-writer.ts), or
   * null while the comment inbox gate is off (comment-inbox-gate.ts) or
   * there is no Catalog namespace to push to. It builds nothing until the
   * comments document is open; the title is the Page document's, as
   * listings store it. */
  commentInboxWriter() {
    if (!commentInboxEnabled(this.env) || !this.env.CATALOGS) return null;
    return new CommentInboxWriter({
      storage: this.ctx.storage,
      build: async () => {
        if (!this.commentsHandle || !this.handle) return null;
        const comments = this.commentsHandle.doc();
        this.commentInboxTitle = catalogTitle(this.handle.doc().title);
        return {
          title: this.commentInboxTitle,
          threads: inboxThreads(comments, this.handle.doc() as unknown as PageDoc),
          heads: A.getHeads(comments),
        };
      },
      metadata: () => this.metadata ?? null,
      heads: () => (this.commentsHandle ? A.getHeads(this.commentsHandle.doc()) : null),
      send: (principal, path, body) => this.inboxSend(principal, path, body),
      hold: (work) => holdUntilSettled(this.ctx, work),
      onError: (error) => logFailure(error, "comment-inbox-push"),
    });
  }

  /** The open Page's title as listings store it, or undefined before the
   * Page document is open. */
  listedTitle() {
    return this.handle ? catalogTitle(this.handle.doc().title) : undefined;
  }

  /** The search push writer's `send` (search-push-writer.ts): catalogSend
   * under searchPushBounds.timeoutMs. An account with no Catalog yet has no
   * index to bring up to date. Once it has one, its search backfill asks this
   * host for the Page (search-backfill.ts). */
  async searchSend(principal: string, path: string, body: unknown) {
    if (!(await this.reaches(principal))) return { applied: true };
    return this.catalogSend(principal, path, body, {
      timeoutMs: searchPushBounds.timeoutMs,
      label: "Search push",
    });
  }

  /** Whether this host may call `principal`'s Catalog. The owner's exists:
   * it made this Page. */
  async reaches(principal: string) {
    return principal === this.metadata?.owner || (await isPlaced(this.env, principal));
  }

  /** The comment inbox writer's `send`. An account with no Catalog yet holds
   * no thread to remove. A push to it is not applied, so the writer keeps the
   * threads and tries again on a later request. */
  async inboxSend(principal: string, path: string, body: unknown) {
    if (!(await this.reaches(principal)))
      return { applied: path === "/internal/comment-inbox-remove" };
    return this.catalogSend(principal, path, body, {
      timeoutMs: commentInboxBounds.timeoutMs,
      label: "Comment inbox push",
    });
  }

  /** POST `body` to `principal`'s Catalog host route `path`, under
   * `timeoutMs`. The answer is read inside the deadline too: a body that
   * never ends is a timeout. A 4xx rejects with SearchCallRefused (the
   * Catalog answered); a 5xx, a throw or a timeout with another error, whose
   * message starts with `label`. */
  catalogSend(
    principal: string,
    path: string,
    body: unknown,
    { timeoutMs, label }: { timeoutMs: number; label: string },
  ) {
    return withTimeout(
      (async () => {
        const response = await this.env.CATALOGS.getByName(principal).fetch(
          new Request(`https://pages.internal${path}`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        );
        if (response.status >= 400 && response.status < 500) {
          await response.body?.cancel();
          throw new SearchCallRefused(response.status);
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw Error(`${label} failed with ${response.status}`);
        }
        return await response.json();
      })(),
      timeoutMs,
      `${label} timed out`,
    );
  }

  /** Remove this Page's card object and card images (card-images.ts),
   * under a short deadline so bucket trouble never holds a purge or
   * tombstone. Best-effort: page_cards serves a card only to a caller its
   * Catalog check admits, and a deleted Page admits no one, so a missed
   * delete leaves an orphan no one reads. */
  async deleteCard() {
    const pageId = this.metadata?.pageId ?? this.ctx.id?.name;
    if (!this.env.PAGES_ASSETS || !validPageId(pageId)) return;
    try {
      await withTimeout(
        deleteCardObjects(this.env.PAGES_ASSETS, pageId),
        PAGE_CARD_DELETE_TIMEOUT_MS,
        "Page card delete timed out",
      );
    } catch (error) {
      logFailure(error, "page-card");
    }
  }

  /** The summary of one of this Page's datasets (dataset-summary.ts), or
   * null. A summary is advisory: a missing bucket, a failure or a slow read
   * leaves it out rather than failing what asked for it. One store per host
   * keeps summaries in memory between reads; a purge closes it for good. */
  async datasetSummary(assetId: string) {
    const bucket = this.env.PAGES_ASSETS;
    if (!bucket || this.datasetSummariesClosed) return null;
    this.datasetSummaries ??= new DatasetSummaries({
      bucket,
      pageId: loadedPageValue(this.metadata, "metadata").pageId,
    });
    try {
      return await withTimeout(
        this.datasetSummaries.summary(assetId),
        DATASET_SUMMARY_TIMEOUT_MS,
        "Dataset summary timed out",
      );
    } catch (error) {
      logFailure(error, "dataset-summary");
      return null;
    }
  }

  /** This Page host's byte-capped in-memory LRU of immutable text/module
   * source bytes (source-bytes.ts), or null without a bucket or after purge. */
  sourceBytesCache(): SourceBytesCache | null {
    const bucket = this.env.PAGES_ASSETS;
    if (!bucket || this.sourceBytesClosed) return null;
    this.sourceBytes ??= new SourceBytesCache({
      bucket,
      pageId: loadedPageValue(this.metadata, "metadata").pageId,
    });
    return this.sourceBytes;
  }

  /** The UTF-8 text of one of this Page's text sources, served from the
   * host's in-memory LRU when warm or fetched via a bounded R2 range read
   * (at most `maxBytes` bytes). Advisory like datasetSummary: a missing
   * bucket, missing object, failure or timeout leaves it out rather than
   * failing the read. */
  async sourceText(
    assetId: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean } | null> {
    const cache = this.sourceBytesCache();
    if (!cache) return null;
    try {
      return await withTimeout(
        cache.readText(assetId, maxBytes),
        DATASET_SUMMARY_TIMEOUT_MS,
        "Source text read timed out",
      );
    } catch (error) {
      logFailure(error, "source-text");
      return null;
    }
  }

  /** Remove this Page's uploaded images and datasets (image-assets.ts
   * `deleteUploadedAssets`) under a deadline, so bucket trouble never holds
   * a purge. Best-effort: a deleted Page authorizes no asset read, so a
   * missed delete leaves bytes no one is served. */
  async deleteAssets() {
    const pageId = this.metadata?.pageId;
    if (!this.env.PAGES_ASSETS || !validPageId(pageId)) return;
    try {
      await withTimeout(
        deleteUploadedAssets(this.env.PAGES_ASSETS, pageId),
        ASSET_DELETE_TIMEOUT_MS,
        "Page asset delete timed out",
      );
    } catch (error) {
      logFailure(error, "page-assets");
    }
  }

  /** Detach the content listener, and the comments listener
   * (watchComments), from the handles they were attached to. */
  unwatchContent() {
    this.readProjection.invalidate();
    if (this.readHeadsChanged) this.contentHandle?.off?.("heads-changed", this.readHeadsChanged);
    if (this.contentListener) this.contentHandle?.off?.("change", this.contentListener);
    this.contentHandle = undefined;
    this.unwatchComments();
  }

  /** Stop recording for good and forget the stored content time, title
   * projection, card and due card: the Page is being deleted. The search push record
   * and the comment inbox push record stay for `retireIndex`, which deletes
   * each once every reader's index or inbox has answered its removal. A
   * flush already storing
   * its time lands before this delete. A card write still running when it
   * stops deletes the object again as it ends, whether its put landed or
   * timed out (page-card-writer.ts); a delete that still misses leaves an
   * object page_cards never serves. */
  async forgetContent() {
    this.contentActivity?.stop();
    this.projectLease?.stop();
    this.pageCard?.stop({ deleting: true });
    this.searchPush?.stop();
    this.commentInbox?.stop();
    this.scheduledAlarmAt = undefined;
    this.storedActivity = null;
    this.unwatchContent();
    await this.ctx.storage.delete(ACTIVITY_EPOCH_KEY);
    await this.ctx.storage.delete(CONTENT_ACTIVITY_KEY);
    await this.ctx.storage.delete(TITLE_PROJECTION_KEY);
    await this.ctx.storage.delete(PROJECTION_PENDING);
    await this.ctx.storage.delete(PAGE_CARD_KEY);
    await this.ctx.storage.delete(CARD_DUE_KEY);
    this.cardDueAt = null;
    this.cardDueTries = undefined;
    this.cardDueWanted = false;
    await clearPrefixes(this.ctx.storage, [SOCKET_JOINED_PREFIX]);
    await this.deleteCard();
  }

  /** Report a stored content time: one D1 batch and one call to the owner's
   * Catalog. Members' Catalogs get it with the next title projection; their
   * listings read it from this host's check. A Page that isn't active has
   * nothing to list, so it reports nothing. Rejects if either write fails.
   *
   * The Catalog call has its own route. A Catalog without it answers non-OK,
   * and the flush retries with backoff until that node runs this build; a
   * Catalog from before content activity would read a title-less projection
   * as a title, "Untitled". */
  async reportContent(value: string) {
    if (!this.metadata || pageState(this.metadata) !== "active") return;
    const pageId = this.metadata.pageId;
    const tasks = [];
    if (this.env.CATALOGS)
      tasks.push(
        withTimeout(
          this.env.CATALOGS.getByName(this.metadata.owner).fetch(
            new Request("https://pages.internal/internal/content-activity", {
              method: "POST",
              body: JSON.stringify({ page_id: pageId, content_updated_at: value }),
            }),
          ),
          serialQueueBounds.projectionMs,
          "Catalog projection timed out",
        ).then((response) => {
          if (!response.ok) throw Error(`Content projection failed with ${response.status}`);
        }),
      );
    if (catalogIndexEpoch(this.env))
      tasks.push(
        withTimeout(
          reportContentActivity(this.env, this.ctx, { pageId, contentUpdatedAt: value }),
          catalogIndexTimeouts.write,
        ),
      );
    // Block stats ride along but never fail the flush: a missed row is
    // rewritten by the next flush or the hourly backfill.
    if (blockStatsEnabled(this.env))
      holdUntilSettled(
        this.ctx,
        this.reportBlockStats(value).catch((error) => logFailure(error, "block-stats")),
      );
    await Promise.all(tasks);
  }

  /** Write this Page's row in the block stats projection (block-stats.ts),
   * fenced by `contentUpdatedAt`, the content time it reflects. */
  async reportBlockStats(contentUpdatedAt = this.contentActivity?.value ?? null) {
    const handle = this.handle;
    if (!this.metadata || !handle) return;
    const report = blockReport(handle.doc() as unknown as A.Doc<PageDoc>);
    await reportBlockStats(this.env, this.ctx, {
      pageId: this.metadata.pageId,
      report,
      contentUpdatedAt,
    });
  }

  /** Open the Page's comments document (model/comments-doc.ts) and finish
   * any journaled write to it. Importing its deterministic genesis is a
   * no-op once it exists, so this also creates it the first time. */
  async loadComments() {
    if (this.commentsHandle || !this.commentsUuid) return;
    this.commentsHandle = await this.importDerived(COMMENTS_MODULE, this.commentsUuid);
    this.assertNotAbandoned();
    if (this.pageEditable() && !unsupportedFeatures(this.commentsHandle.doc()).length) {
      try {
        await recoverDocumentMutations(
          this.ctx.storage,
          this.commentsHandle,
          () => this.flush(),
          COMMENTS_DOC,
        );
      } catch (error) {
        if (isHistoryCapacityError(error)) {
          this.recoveryBlocked = {
            code: "page_recovery_blocked",
            pending: true,
            message:
              "A pending edit exceeds this Page's history capacity. Accepted content is available read-only.",
          };
        } else throw error;
      }
    }
    // Opened after watchContent (a boot opens it before): the inbox writer
    // restored without its threads, so it watches the handle from here and
    // asks for a pass over what it holds.
    if (this.commentInbox && this.commentsWatched !== this.commentsHandle) {
      this.watchComments();
      this.commentInbox.request();
    }
  }

  /** Serve the document `module` derives for this Page (`module.derived`)
   * under UUID `uuid`, and import its fixed genesis. Importing is a no-op
   * once the document is stored, so this also creates it. Returns its
   * handle; the caller replays its journal. */
  async importDerived(
    module: typeof COMMENTS_MODULE | typeof SOURCES_MODULE | typeof VIEW_MODULE,
    uuid: string,
  ) {
    const documentId = derivedDocumentId(uuid);
    loadedPageValue(this.plain, "sync host").serve(documentId, module.kind);
    return loadedPageValue(this.repo, "document repository").import(
      A.save<object>(module.derived.genesis(uuid)),
      { docId: documentId },
    );
  }

  /** The id of this Page's sources document, derived from the Page id
   * whether or not the document exists. */
  async sourcesDocumentId() {
    this.sourcesUuid ??= await derivedDocUuid(
      SOURCES_MODULE.derived.label,
      loadedPageValue(this.metadata, "metadata").pageId,
    );
    return derivedDocumentId(this.sourcesUuid);
  }

  /** Step the sources lifecycle (sources-lifecycle.ts) and run its effects
   * in order. A failed effect leaves the lifecycle where the next write
   * starts over, and throws. */
  async sourcesEvent(event: import("./sources-lifecycle.ts").SourcesEvent) {
    const result = sourcesStep(this.sourcesState ?? SOURCES_ABSENT, event);
    if (result.rejected)
      throw Error(`The sources lifecycle refused ${event.type} in ${this.sourcesState?.name}`);
    this.sourcesState = result.state;
    for (const effect of result.effects) {
      let done;
      try {
        done = await this.sourcesEffect(effect);
      } catch (error) {
        this.sourcesState = sourcesStep(this.sourcesState, { type: "failed" }).state;
        throw error;
      }
      await this.sourcesEvent(done);
    }
  }

  /** One sources lifecycle effect. Returns the event that reports it. */
  async sourcesEffect(
    effect: import("./sources-lifecycle.ts").SourcesEffect,
  ): Promise<import("./sources-lifecycle.ts").SourcesEvent> {
    switch (effect) {
      case "load":
      case "store": {
        const documentId = await this.sourcesDocumentId();
        this.sourcesHandle = await this.importDerived(
          SOURCES_MODULE,
          loadedPageValue(this.sourcesUuid, "sources ID"),
        );
        this.assertNotAbandoned();
        if (effect === "load") {
          if (this.pageEditable()) {
            try {
              await recoverDocumentMutations(
                this.ctx.storage,
                this.sourcesHandle,
                () => this.flush(),
                SOURCES_DOC,
              );
            } catch (error) {
              if (isHistoryCapacityError(error)) logFailure(error, "sources-recovery");
              else throw error;
            }
          }
          return { type: "loaded" };
        }
        await loadedPageValue(this.plain, "sync host").flush([documentId]);
        await this.ctx.storage.sync();
        return { type: "stored" };
      }
      case "record": {
        const metadata = {
          ...loadedPageValue(this.metadata, "metadata"),
          documentFormats: {
            ...recordDocumentFormats(loadedPageValue(this.metadata, "metadata")),
            [SOURCES_MODULE.type]: WRITTEN_FORMATS[SOURCES_MODULE.type],
          },
        };
        await this.ctx.storage.put("host/document", metadata);
        await this.ctx.storage.sync();
        this.metadata = metadata;
        return { type: "recorded" };
      }
      default:
        throw Error(`Unknown sources effect ${effect}`);
    }
  }

  /** Whether this build can write the Page's documents: the Page's schema
   * stamp names no feature it lacks. While it does, a pending intent for
   * the sources or a view document isn't replayed (SyncHost's gate would
   * refuse it, and the boot with it); it stays pending for a build that
   * supports the stamp, and the document loads at its stored state. */
  pageEditable() {
    return !unsupportedFeatures(loadedPageValue(this.handle, "document handle").doc()).length;
  }

  /** Forget the sources document: the Page's documents are gone. */
  dropSources() {
    this.sourcesHandle = undefined;
    this.sourcesState = sourcesStep(this.sourcesState ?? SOURCES_ABSENT, { type: "drop" }).state;
  }

  /** The Page's sources document, or undefined while it doesn't exist. */
  sourcesView() {
    return this.sourcesState?.name === "ready" ? this.sourcesHandle?.doc() : undefined;
  }

  /** Plain DO-backed store for this Page's shared view state. */
  get viewState(): ViewStateStore {
    return (this.viewStateStore ??= new ViewStateStore(this.ctx.storage));
  }

  /** The Page's shared view state snapshot, or undefined while empty and untouched. */
  stateDoc(): ViewStateSnapshot | undefined {
    return this.viewStateStore?.snapshot();
  }

  /** Load plain view state on boot (or lazily migrate a legacy Automerge
   * `pages.state` document once). An unsupported format is skipped on boot so
   * the Page still opens; writes refuse to overwrite it. */
  async loadStateIfStored() {
    const pageId = loadedPageValue(this.metadata, "metadata").pageId;
    await this.viewState.load(pageId, { editable: this.pageEditable() });
    this.assertNotAbandoned();
  }

  /** Refuse view-state mutations or persisted-view creation when storage holds
   * an unsupported view-state format. */
  assertStateWritable() {
    this.viewState.assertWritable();
  }

  /** Forget in-memory view state when the Page is purged or dropped. */
  dropState() {
    this.viewStateStore?.drop();
  }

  /** Remove stored plain view state (and any unmigrated legacy Automerge doc). */
  async purgeState() {
    await this.viewStateSettled();
    const pageId = this.metadata?.pageId;
    if (pageId) await this.viewState.purge(pageId);
    else this.dropState();
  }

  /** Wait until any in-flight view-state mutations and replies have settled. */
  async viewStateSettled() {
    await this.stateFrameTail;
    await this.viewStateStore?.settled();
  }

  /** Send the current view-state snapshot to one joined connection, or to
   * every joined connection when `conn` is omitted (optionally echoing `r` to
   * `ackTo`, e.g. after recovering from an ambiguous `storage.sync()` failure). */
  sendStateSnapshot(conn?: PlainConnection, options?: { ackTo?: PlainConnection; r?: number }) {
    const pageDocId = this.metadata?.documentId;
    if (!pageDocId || !this.plain || (conn && conn.stateFrames === false)) return;
    const snap = this.viewState.wireSnapshot();
    try {
      this.plain.broadcastState(
        pageDocId,
        { seq: snap.seq, values: { ...snap.values } },
        conn ? { to: conn, r: options?.r } : options,
      );
    } catch (error) {
      logFailure(error, "view-state-snapshot");
    }
  }

  /** Broadcast a committed view-state delta to every joined reader whose build
   * speaks `t: "state"` frames, optionally echoing `r` to the writer. */
  broadcastStateDelta(
    result: {
      seq: number;
      sets: Readonly<Record<string, string>>;
      deletes: readonly string[];
    },
    options?: { ackTo?: PlainConnection; r?: number },
  ) {
    const pageDocId = this.metadata?.documentId;
    if (!pageDocId || !this.plain) return;
    const payload: {
      seq: number;
      sets?: Record<string, string>;
      deletes?: string[];
    } = { seq: result.seq };
    if (Object.keys(result.sets).length > 0) payload.sets = { ...result.sets };
    if (result.deletes.length > 0) payload.deletes = [...result.deletes];
    try {
      this.plain.broadcastState(pageDocId, payload, options);
    } catch (error) {
      logFailure(error, "view-state-broadcast");
    }
  }

  /** Check whether `conn` currently has authority to write view state on this Page. */
  #checkStateFrameAuthority(conn: PlainConnection): { code: string; message: string } | null {
    if (conn.closed || !this.plain) {
      return { code: "request_rejected", message: "Connection is closed." };
    }
    if (conn.readOnly) {
      return {
        code: "permission_denied",
        message: "Read-only connection cannot update view state.",
      };
    }
    if (this.recoveryBlocked) {
      return {
        code: "page_recovery_blocked",
        message: "Page recovery is pending; try again shortly.",
      };
    }
    let canWrite = false;
    try {
      canWrite = loadedPageValue(this.policy, "access policy").account(
        conn.identity,
        true,
      ).canWrite;
    } catch {
      canWrite = false;
    }
    if (!canWrite) {
      return { code: "permission_denied", message: "Cannot update view state on this Page." };
    }
    if (pageState(this.metadata) !== "active") {
      return { code: "request_rejected", message: "Cannot update view state on this Page." };
    }
    if (this.handle) {
      const missing = unsupportedFeatures(this.handle.doc(), conn.features ?? []);
      if (missing.length > 0) {
        return {
          code: "unsupported_schema_feature",
          message: "This version of Pages cannot update view state on this Page.",
        };
      }
    }
    return null;
  }

  /** Handle an incoming browser `t: "state"` write frame over the Page socket. */
  handleStateFrame(
    conn: PlainConnection,
    doc: import("../sync/host.ts").HostDocument,
    frame: import("../sync/wire.ts").StateWireFrame,
  ) {
    if (doc.kind !== PAGE_MODULE.kind || !frame.op) return;
    const pageDocId = this.metadata?.documentId;
    if (!pageDocId || !this.plain) return;
    const replyError = (code: string, message: string) => {
      if (conn.closed) return;
      try {
        this.plain?.broadcastState(
          pageDocId,
          { error: { code, message } },
          { to: conn, r: frame.r },
        );
      } catch (error) {
        logFailure(error, "view-state-error");
      }
    };

    const denied = this.#checkStateFrameAuthority(conn);
    if (denied) {
      replyError(denied.code, denied.message);
      return;
    }

    const op = frame.op;
    const target = op.view_id ? `view:${op.view_id}` : op.channel ? "channels" : null;
    if (!target) {
      replyError("invalid_state", "View state update requires view_id or channel.");
      return;
    }
    const principal = typeof conn.principal === "string" ? conn.principal : "unknown";
    const tripped = this.chargeStateFrame(principal, [target]);
    if (tripped) {
      replyError("state_rate_limited", `Too many view state updates (${tripped} rate limit).`);
      return;
    }

    const req: StatePatchRequest = {
      ...(op.view_id !== undefined && { view_id: op.view_id }),
      ...(op.channel !== undefined && { channel: op.channel }),
      ...(op.model_id !== undefined && { model_id: op.model_id }),
      ...(op.patch !== undefined && { patch: op.patch }),
      ...(Object.hasOwn(op, "value") && { value: op.value }),
      ...(op.reset !== undefined && { reset: op.reset }),
      ...(op.state_since !== undefined && { state_since: op.state_since }),
      ...(op.view_revision !== undefined && { view_revision: op.view_revision }),
    };

    const run = async () => {
      // Re-check write authority, Page state, and schema inside the serialized
      // queue so a write queued before revocation or purge never lands after it.
      const queuedDenied = this.#checkStateFrameAuthority(conn);
      if (queuedDenied) {
        replyError(queuedDenied.code, queuedDenied.message);
        return;
      }
      let reloadedBeforeError = false;
      try {
        const viewMeta = req.view_id ? this.stateViewMeta(req.view_id) : undefined;
        const result = await this.viewState.mutate({
          req,
          viewMeta,
          channelRules: (name) => this.channelTypeRules(name),
          onReloaded: () => {
            reloadedBeforeError = true;
          },
        });
        if (result.reloaded) {
          if (result.changed) this.browserWrite(conn, conn.identity, "state");
          this.sendStateSnapshot(undefined, { ackTo: conn, r: frame.r });
        } else if (result.changed) {
          this.browserWrite(conn, conn.identity, "state");
          this.broadcastStateDelta(result, { ackTo: conn, r: frame.r });
        } else if (!conn.closed) {
          this.plain?.broadcastState(pageDocId, { seq: result.seq }, { to: conn, r: frame.r });
        }
      } catch (error) {
        if (reloadedBeforeError) this.sendStateSnapshot();
        if (error instanceof HttpError) {
          replyError(error.code ?? "invalid_state", error.message);
        } else {
          logFailure(error, "view-state-frame");
          replyError("io", "Failed to persist view state.");
        }
      }
    };

    const task = this.stateFrameTail.then(run, run);
    this.stateFrameTail = task.then(
      () => undefined,
      () => undefined,
    );
    this.ctx.waitUntil(this.stateFrameTail);
  }

  /** The types this Page's views declare for channel `name`. A view whose
   * record can't be read draws nothing, so it constrains nothing. */
  channelTypeRules(name: string) {
    return channelTypeRules(
      this.servedViews().flatMap(([viewId]) => {
        try {
          const view = readView(this.viewDoc(viewId), viewId);
          return view ? [viewStateMetaFromRecord(view)] : [];
        } catch {
          return [];
        }
      }),
      name,
    );
  }

  /** View persistence metadata for `viewId`, or undefined if not served. */
  stateViewMeta(viewId: string) {
    try {
      const view = readView(this.viewDoc(viewId), viewId);
      return view ? viewStateMetaFromRecord(view) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Charge the per-view/principal/Page state rate limiter for an MCP write,
   * throwing 429 if exceeded. */
  chargeStateRate(principal: string, target: string | readonly string[]) {
    this.stateRate ??= new StateRateLimiter();
    const targets = typeof target === "string" ? [target] : target.map(String);
    const tripped = this.stateRate.chargeFrame(principal, targets);
    if (tripped)
      throw new HttpError(
        429,
        `Too many view state updates (${tripped} rate limit).`,
        "state_rate_limited",
      );
  }

  /** Charge the per-frame state rate limiter for a PlainSync browser write. */
  chargeStateFrame(principal: string, targets: readonly string[]) {
    this.stateRate ??= new StateRateLimiter();
    return this.stateRate.chargeFrame(principal, targets);
  }

  /** The views the host lists (VIEW_KEY_PREFIX), `[view_id, format]` by
   * id, whatever their format. At most MAX_VIEWS, so one list call reads
   * them all. */
  async storedViews() {
    const keys = await this.ctx.storage.list<{ format?: number }>({ prefix: VIEW_KEY_PREFIX });
    return [...keys]
      .map(([key, value]) => [key.slice(VIEW_KEY_PREFIX.length), value?.format] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** The ids of the views the host lists, whatever their format. */
  async storedViewIds() {
    return (await this.storedViews()).map(([viewId]) => viewId);
  }

  /** The refusal for a write to view `viewId` when its key names a format
   * this build doesn't write, or undefined. */
  async viewFormatRefusal(viewId: string) {
    const stored = await this.ctx.storage.get<{ format?: number }>(viewKey(viewId));
    if (stored === undefined || stored?.format === WRITTEN_FORMATS[VIEW_MODULE.type]) return;
    return Object.assign(
      new HttpError(
        409,
        `The view "${viewId}" is stored in a format this version of Pages doesn't open.`,
        "document_format_unsupported",
      ),
      { details: { view_id: viewId } },
    );
  }

  /** The host's entry for view `viewId`: its document UUID, handle,
   * lifecycle state (view-lifecycle.ts) and the queue its events run in.
   * `views` is keyed by view id. An entry is made by boot or by a write that
   * passed its checks, in the slot queue, and dropped there once it is
   * absent (forgetIdleView). */
  async viewEntry(viewId: string): Promise<ViewEntry> {
    this.views ??= new Map();
    let entry = this.views.get(viewId);
    if (!entry) {
      entry = {
        uuid: await viewDocUuid(loadedPageValue(this.metadata, "metadata").pageId, viewId),
        handle: undefined,
        state: VIEW_ABSENT,
        queue: Promise.resolve(),
      };
      // Another caller may have made it while the UUID was hashed.
      const concurrent = this.views.get(viewId);
      if (concurrent) return concurrent;
      this.views.set(viewId, entry);
    }
    return entry;
  }

  /** Drop view `viewId`'s entry once it is absent. */
  forgetIdleView(viewId: string) {
    if (this.views?.get(viewId)?.state.name === "absent") this.views.delete(viewId);
  }

  /** Step view `viewId` with `event`; a failed release, which leaves the
   * view `releasing`, is logged instead of thrown. Any other failure throws. */
  async releasingTolerated(viewId: string, event: import("./view-lifecycle.ts").ViewEvent) {
    try {
      await this.viewEvent(viewId, event);
    } catch (error) {
      if (this.views?.get(viewId)?.state.name !== "releasing") throw error;
      logFailure(error, "view-release");
    }
  }

  /** Run `step` after every earlier one. A write takes its view slot here,
   * so the view cap is read and the key written as one step. */
  viewSlot<T>(step: () => Promise<T>) {
    const run = (this.viewSlots ?? Promise.resolve()).then(step);
    this.viewSlots = run.catch(() => {});
    return run;
  }

  /** Step view `viewId`'s lifecycle and run its effects in order, after its
   * earlier events. A failed effect steps `failed` and throws. */
  async viewEvent(viewId: string, event: import("./view-lifecycle.ts").ViewEvent) {
    const entry = await this.viewEntry(viewId);
    const run = entry.queue.then(() => this.stepView(viewId, entry, event));
    entry.queue = run.catch(() => {});
    return run;
  }

  async stepView(viewId: string, entry: ViewEntry, event: import("./view-lifecycle.ts").ViewEvent) {
    const result = viewStep(entry.state, event);
    if (result.rejected)
      throw Error(`The view lifecycle refused ${event.type} in ${entry.state.name}`);
    entry.state = result.state;
    for (const effect of result.effects) {
      let done;
      try {
        done = await this.viewEffect(viewId, entry, effect);
      } catch (error) {
        entry.state = viewStep(entry.state, { type: "failed" }).state;
        throw error;
      }
      await this.stepView(viewId, entry, done);
    }
  }

  /** One view lifecycle effect. Returns the event that reports it. */
  async viewEffect(
    viewId: string,
    entry: ViewEntry,
    effect: import("./view-lifecycle.ts").ViewEffect,
  ): Promise<import("./view-lifecycle.ts").ViewEvent> {
    switch (effect) {
      case "load":
      case "store": {
        // Served from here on: a tab the Page body tells about the view can
        // sync it at once.
        entry.handle = await this.importDerived(VIEW_MODULE, entry.uuid);
        this.assertNotAbandoned();
        if (effect === "load") {
          entry.recoveryDeferred = false;
          if (this.pageEditable()) {
            try {
              await recoverDocumentMutations(
                this.ctx.storage,
                entry.handle,
                () => this.flush(),
                keyedDoc(VIEW_MODULE, viewId),
              );
            } catch (error) {
              if (isHistoryCapacityError(error)) {
                entry.recoveryDeferred = true;
                logFailure(error, "view-recovery");
              } else throw error;
            }
          }
          return { type: "loaded" };
        }
        await loadedPageValue(this.plain, "sync host").flush([derivedDocumentId(entry.uuid)]);
        await this.ctx.storage.sync();
        return { type: "stored" };
      }
      case "record":
        // The key alone records the view. The Page record never names
        // `pages.view`, so a host that predates views opens the Page.
        await this.ctx.storage.put(viewKey(viewId), {
          format: WRITTEN_FORMATS[VIEW_MODULE.type],
        });
        await this.ctx.storage.sync();
        return { type: "recorded" };
      case "release":
        // The document first, then the key: until the key is gone, the next
        // boot or create finds the view `releasing` and runs this again.
        // Each step is idempotent.
        entry.handle = undefined;
        await loadedPageValue(this.repo, "document repository").delete(
          derivedDocumentId(entry.uuid),
        );
        await this.ctx.storage.delete(viewKey(viewId));
        await this.ctx.storage.sync();
        return { type: "released" };
      default:
        throw Error(`Unknown view effect ${effect}`);
    }
  }

  /** Forget every view: the Page's documents are gone. */
  dropViews() {
    for (const entry of this.views?.values() ?? []) {
      entry.handle = undefined;
      entry.state = viewStep(entry.state, { type: "drop" }).state;
    }
  }

  /** View `viewId`'s document, or undefined while it doesn't exist. */
  viewDoc(viewId: string) {
    const entry = this.views?.get(viewId);
    return entry?.state.name === "ready" ? entry.handle?.doc() : undefined;
  }

  /** `[viewId, entry]` of each view whose document is served, by id. */
  servedViews() {
    return [...(this.views ?? [])]
      .filter(([, entry]) => entry.handle)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** `{ [view_id]: documentId }` of each view that holds a write. A slot
   * with no revision is never advertised. */
  viewDocumentIds() {
    return Object.fromEntries(
      this.servedViews()
        .filter(([viewId]) => this.viewDoc(viewId)?.revision !== undefined)
        .map(([viewId, entry]) => [viewId, derivedDocumentId(entry.uuid)]),
    );
  }

  /** What a read sees of the Page's views: the ids of the views that hold
   * one, and each one's document. */
  viewReads() {
    return {
      ids: () =>
        this.servedViews()
          .map(([viewId]) => viewId)
          .filter((viewId) => this.viewDoc(viewId)?.revision !== undefined),
      doc: (viewId: string) => this.viewDoc(viewId),
    };
  }

  /** Boot plain Automerge sync for the Page: DocumentPolicy for access, and
   * PlainSync for history, admission and the host's Repo
   * (worker/plain-sync.ts). A Page record that names other storage (a
   * Subduction Page from before every Page was plain) is refused unless the
   * Page is deleted. */
  initializeRepo(metadata = this.metadata) {
    if (this.repo) return Promise.resolve();
    if (this.initializing) return this.initializing;
    const attempt = (async () => {
      const deleted = pageState(metadata) === "deleted";
      if (metadata && !RECORD_STORAGE_MODES.includes(metadata.recordStorage) && !deleted)
        throw Error("Unsupported Page record storage mode");
      await this.initializePlain(metadata, { deleted });
    })();
    this.initializing = attempt;
    const clear = () => {
      if (this.initializing === attempt) this.initializing = undefined;
    };
    void attempt.then(clear, clear);
    return attempt;
  }

  async initializePlain(metadata: PageHostRecord | undefined, { deleted }: { deleted: boolean }) {
    const ctx = this.ctx;
    const commentsUuid = recordCommentsUuid(metadata);
    const policy = new DocumentPolicy({
      metadata: (identity) => this.enforcedMetadata(identity),
      projectUnavailable: (identity) => this.projectUnavailable(identity),
    });
    const plain = new PlainSync({
      storage: ctx.storage,
      policy,
      pageFeatures: () => (this.handle ? documentFeatures(this.handle.doc()) : []),
      onStateFrame: (conn, doc, frame) => this.handleStateFrame(conn, doc, frame),
      onRefused: (conn, refusal, { doc, repeats }) => {
        if (conn.trusted) return logFailure(refusal, "plain-host-write");
        logSyncRefused({
          pageId: metadata?.pageId,
          kind: doc.kind,
          refusal,
          credential: conn.identity?.credentialKind,
          repeats,
        });
        // Comment queries read this event.
        if (!repeats && BLOCKING_COMMENT_CODES.has(refusal.code))
          logCommentRefused(metadata?.pageId, { code: refusal.code });
      },
      onRounds: (conn, summary) =>
        logSyncRounds({
          pageId: metadata?.pageId,
          summary,
          credential: conn.identity?.credentialKind,
        }),
      onCompactionFailed: (_doc, error) => logFailure(error, "plain-compaction"),
      // PlainSync already published the delta to the Page's readers.
      onActors: () => {},
      onWrite: (conn, doc) => this.browserWrite(conn, conn.identity, doc.kind),
      // A browser receives host messages once it has joined the document
      // that carries them, the Page document (document-modules.ts). A
      // connection outside presence joins without telling anyone.
      onJoined: (conn, doc, hostMessages) => {
        this.recordSocketJoined(conn, doc);
        if (hostMessages) {
          if (conn.ephemeral !== false) {
            this.broadcastProfiles();
            this.broadcastActivity();
            this.broadcastActorSnapshot();
          }
          if (conn.stateFrames !== false) {
            this.sendStateSnapshot(conn);
          }
        }
      },
    });
    // A deleted Page serves nothing: its documents are gone, and a record
    // from a Subduction Page may name one plain sync can't address. A record
    // in a format this build doesn't write serves nothing either; a purge
    // still deletes its stored documents by id.
    const documents: [string, string][] = [];
    const serving = !deleted && !this.formatRefusal(metadata);
    if (serving && metadata?.documentId) documents.push([metadata.documentId, PAGE_MODULE.kind]);
    if (serving && commentsUuid)
      documents.push([commentsDocumentId(commentsUuid), COMMENTS_MODULE.kind]);
    await plain.load(documents, { deleted });
    Object.assign(this, {
      serverSenderId: HOST_SENDER_ID,
      policy,
      plain,
      repo: plain.repo,
      ...(commentsUuid && { commentsUuid }),
    });
  }

  /** Finish a recorded creation intent. An installed record wins over it, so
   * a replay never undoes a later Trash, restore or ACL change. */
  async finishCreation(intent: PageCreationIntent) {
    const fresh = !this.metadata;
    await this.applyLifecycle(this.metadata ? CREATION_REPLAY : CREATION_COMMIT, { intent });
    if (fresh && this.metadata?.memberListing === 1 && this.listingState === undefined)
      this.listingState = "free";
  }

  profiles() {
    return {
      ...loadedPageValue(this.plain, "sync host").profiles(),
      [this.serverSenderId ?? HOST_SENDER_ID]: {
        principal: "service:pages",
        displayName: "Pages",
        driver: "API",
      },
    };
  }

  activityState() {
    this.activity ??= new PageActivity({
      pageId: loadedPageValue(this.metadata, "metadata").pageId,
      access: (identity) => loadedPageValue(this.policy, "access policy").account(identity, true),
      commentAccess: (identity) =>
        loadedPageValue(this.policy, "access policy").account(identity, "comment"),
      readAccess: (identity) => loadedPageValue(this.policy, "access policy").account(identity),
      profiles: () => this.plain?.profiles() ?? {},
      onChange: (snapshot) => this.broadcastActivity(snapshot),
      ...(this.storedActivity && {
        epoch: this.storedActivity.epoch,
        revision: this.storedActivity.revision,
      }),
    });
    return this.activity;
  }

  observeActivity() {
    const activity = this.activityState();
    if (this.activityHandle === this.handle) return;
    if (this.activityHandle && this.activityListener)
      this.activityHandle.off?.("ephemeral-message", this.activityListener);
    this.activityHandle = this.handle;
    this.activityListener = (event) => activity.receive(event);
    loadedPageValue(this.handle, "document handle").on?.(
      "ephemeral-message",
      this.activityListener,
    );
  }

  broadcastActivity(snapshot = this.activity?.snapshot()) {
    if (!this.handle || !snapshot) return;
    try {
      this.handle.broadcast(snapshot);
    } catch (error) {
      logFailure(error, "page-activity");
    }
  }

  /** Presence describes a call that already succeeded; it never fails it. */
  publishAgentPresence(
    identity: PageIdentity,
    type: "read" | "write",
    targetsOf: (
      doc: ReturnType<typeof pageDocument>,
    ) => import("../model/agent-presence.ts").AgentPresenceTarget[],
    observedHeads?: string[],
  ) {
    try {
      const doc = pageDocument(loadedPageValue(this.handle, "document handle").doc());
      const heads = observedHeads ?? A.getHeads(doc);
      const targets = targetsOf(doc).map((target) =>
        target.kind === "block" || ("heads" in target && target.heads)
          ? target
          : { ...target, heads },
      );
      this.activityState().agentEvent(identity, type, targets);
    } catch (error) {
      logFailure(error, "agent-presence");
    }
  }

  broadcastProfiles() {
    if (!this.handle) return;
    try {
      this.handle.broadcast({ kind: "identity-profiles", peerProfiles: this.profiles() });
    } catch (error) {
      // Cleanup must still release socket capacity if the document is closing.
      logFailure(error, "presence-profiles");
    }
  }

  browserWrite(
    session: object | null | undefined,
    identity: Partial<CompactIdentity> | null | undefined,
    kind: string,
  ) {
    this.browserWrites ??= new BrowserWrites();
    this.browserWrites.admitted(session, identity, kind, this.metadata?.pageId, this.env);
  }

  /** Attested actors and their recent attested change hashes, now. */
  actorSnapshot() {
    return loadedPageValue(this.plain, "sync host").actorSnapshot();
  }

  /** Resend the whole snapshot once a socket subscribes: an attestation made
   * after its /api/connect response reached only earlier subscribers. */
  broadcastActorSnapshot() {
    if (!this.handle || !this.plain) return;
    try {
      this.handle.broadcast({ kind: "actor-profiles", ...this.actorSnapshot(), snapshot: true });
    } catch (error) {
      logFailure(error, "actor-profiles");
    }
  }

  /** Read the title this host last projected and when it observed it. Call
   * once the serving document is loaded, before the first projection. */
  async restoreTitleProjection() {
    const [stored, pending] = await Promise.all([
      this.ctx.storage.get<import("./page-startup.ts").StoredTitleProjection>(TITLE_PROJECTION_KEY),
      this.ctx.storage.get<boolean>(PROJECTION_PENDING),
    ]);
    this.advanceTitleProjection({ type: "restore", record: storedTitleProjection(stored) });
    // A member whose listing dropped this Page in Trash cannot discover it
    // to trigger a repair. Resume its owed delivery as soon as the host boots.
    if (pending && pageState(this.metadata) === "active") await this.deliverTitleProjection();
  }

  /** One edit time for the Catalog row, the member's check and D1 repair. */
  catalogContentTime() {
    return this.contentActivity ? this.contentActivity.value : (this.projectionContentTime ?? null);
  }

  async deliverTitleProjection() {
    // A host still booting, or one that cannot open the document format,
    // has no recorder. Preserve the last edit time on every delivery attempt.
    if (!this.contentActivity) {
      const activity = await this.ctx.storage.get<{ content_updated_at?: string }>(
        CONTENT_ACTIVITY_KEY,
      );
      this.projectionContentTime = acceptedTime(activity?.content_updated_at);
    }
    this.cacheTitle();
  }

  /** Advance before effects. Local writes run in order, including clears:
   * a delete already awaiting storage cannot overtake a newer mark. Queued
   * obsolete effects are skipped; completions are fenced again by the machine.
   * Catalog delivery is started by cacheTitle and never waits on this queue. */
  advanceTitleProjection(event: Parameters<typeof titleProjection>[1]) {
    const { state, effects } = titleProjection(this.titleProjection, event);
    this.titleProjection = state;
    for (const effect of effects) {
      if (effect.type === "deliver") continue;
      const run = async () => {
        const current = this.titleProjection;
        if ((effect.type === "clear" ? current?.token : current?.storage?.token) !== effect.token)
          return;
        let ok = true;
        try {
          if (effect.type === "clear") await this.ctx.storage.delete(PROJECTION_PENDING);
          else if (effect.type === "mark") await this.ctx.storage.put(PROJECTION_PENDING, true);
          else await this.ctx.storage.put(TITLE_PROJECTION_KEY, effect.record);
        } catch (error) {
          ok = false;
          logFailure(
            error,
            effect.type === "store" ? "title-projection" : "title-projection-pending",
          );
        }
        this.advanceTitleProjection({ ...effect, type: `${effect.type}Finished`, ok });
      };
      this.titleStorageTail = (this.titleStorageTail ?? Promise.resolve()).then(run);
      this.ctx.waitUntil(this.titleStorageTail);
    }
    return effects;
  }

  /** Project this Page's title to the Catalogs that list it, and report its
   * row to the index. `observe` marks a new observation of an unchanged
   * title: an ACL commit or a restore. */
  cacheTitle(identity?: Partial<CompactIdentity> | null, { observe = false } = {}) {
    // A trashed Page must not relist itself in owner or member catalogs.
    if (pageState(this.metadata) !== "active") return;
    // A Page whose documents this host doesn't open sends the title it last
    // projected, and nothing when it never projected one.
    if (!this.handle && this.pageTitle() === undefined) return;
    const title = catalogTitle(this.pageTitle());
    // A link audience's reader: someone who opened the Page through company
    // view, its organization grant or its signed-in link.
    const audience = identity
      ? openedAudienceKey(this.metadata, identity, pageAccess(this.metadata, identity))
      : null;
    const observedReader = audience && identity ? identity.principal : null;
    const effects = this.advanceTitleProjection({
      type: "project",
      title,
      observe,
      now: Date.now(),
    });
    const fanout = effects.find((effect) => effect.type === "deliver");
    if (!fanout && !observedReader) return;
    const recipients = !fanout
      ? observedReader
        ? [observedReader]
        : []
      : [
          loadedPageValue(this.metadata, "metadata").owner,
          ...Object.entries(loadedPageValue(this.metadata, "metadata").acl?.members ?? {})
            .filter(([, value]) => ["viewer", "commenter", "editor"].includes(value.role))
            .map(([principal]) => principal),
          ...(observedReader ? (observedReader ? [observedReader] : []) : []),
        ];
    // A domain reader's open alone is that reader's discovery, observed now.
    const record = loadedPageValue(this.titleProjection?.record, "observed title");
    const observedAt = fanout ? record.observed_at : new Date().toISOString();
    const keepTime = fanout ? record.keep !== false : false;
    // A failed delivery can resume from any caller, including a member's
    // Catalog check before this host can open the document format.
    const contentUpdatedAt = this.catalogContentTime();
    const { owner, pageId } = loadedPageValue(this.metadata, "metadata");
    // An account with no Catalog yet finds this Page in D1 instead, from the
    // report below (catalog-recipients.ts).
    const others = recipients.filter((principal) => principal !== owner);
    const placed = placedAccounts(this.env, others);
    const deliver = (principal: string) => {
      const body = JSON.stringify({
        page_id: pageId,
        title,
        observed_at: observedAt,
        ...(keepTime && { keep_time: true }),
        ...(contentUpdatedAt && { content_updated_at: contentUpdatedAt }),
        shared: principal !== owner,
      });
      return withTimeout(
        this.env.CATALOGS.getByName(principal).fetch(
          new Request("https://pages.internal/internal/projection", { method: "POST", body }),
        ),
        serialQueueBounds.projectionMs,
        "Catalog projection timed out",
      );
    };
    // `reported`: whether D1 took the row. If not, a Catalog far from its
    // owner beats a share they never see. If so, an account placed meanwhile
    // may have read D1 before the row landed, so it is told after all.
    const deliverHeld = async (reported: boolean) => {
      const known = await placed;
      const held = others.filter((principal) => !known.has(principal));
      if (!held.length) return;
      const due = reported ? await placedAccounts(this.env, held) : new Set(held);
      await Promise.allSettled([...due].map(deliver));
    };
    const projections = recipients.map((principal) =>
      principal === owner
        ? deliver(principal)
        : placed.then((known) => (known.has(principal) ? deliver(principal) : { ok: true })),
    );
    this.ctx.waitUntil(
      Promise.allSettled(projections).then((results) => {
        if (fanout)
          this.advanceTitleProjection({
            ...fanout,
            type: "deliverFinished",
            ok: results.every(
              (result, index) =>
                recipients[index] === observedReader ||
                (result.status === "fulfilled" && result.value.ok),
            ),
          });
      }),
    );
    if (catalogIndexEpoch(this.env)) {
      // A domain reader's row is rewritten when the reader opens the Page for
      // the first time in this host's life, after a title change, and after
      // the content time moved past the one its last report carried. A flush
      // never rewrites these rows (reportContentActivity).
      if (fanout) this.indexedReaders = new Map();
      this.indexedReaders ??= new Map();
      const reported = observedReader ? this.indexedReaders.get(observedReader) : undefined;
      const reader =
        observedReader &&
        audience &&
        (reported === undefined || (contentUpdatedAt !== null && contentUpdatedAt !== reported))
          ? { principal: observedReader, domain: audience }
          : undefined;
      if (fanout || reader) {
        if (reader) this.indexedReaders.set(reader.principal, contentUpdatedAt);
        const readers = this.indexedReaders;
        this.ctx.waitUntil(
          this.reportIndex({
            title,
            observedAt,
            reader,
            readerOnly: !fanout,
            contentUpdatedAt,
            keepTime,
          }).then(
            () => deliverHeld(true),
            async (error) => {
              logFailure(error, "catalog-index-report");
              if (reader && readers.get(reader.principal) === contentUpdatedAt)
                readers.delete(reader.principal);
              await deliverHeld(false);
            },
          ),
        );
      }
    }
  }

  /** Post-commit catalog index reconcile. Writes start in order per Page; one
   * that outlives its timeout carries an older ACL revision, which the index
   * ignores once a newer report has landed. A failed report leaves a durable
   * marker, and the next request to this Page repeats it. */
  reportIndex(details: Omit<Parameters<typeof reportPageIndex>[2], "metadata">) {
    const run = async () => {
      try {
        await withTimeout(
          reportPageIndex(this.env, this.ctx, {
            metadata: loadedPageValue(this.metadata, "metadata"),
            ...details,
          }),
          catalogIndexTimeouts.write,
        );
      } catch (error) {
        this.indexReportPending = true;
        // Synced: a check from the host record reads it to decide whether
        // to boot and repeat the report (recordFallback).
        await this.ctx.storage.put(INDEX_REPORT_PENDING, true);
        await this.ctx.storage.sync();
        throw error;
      }
      if (this.indexReportPending !== false) {
        this.indexReportPending = false;
        await this.ctx.storage.delete(INDEX_REPORT_PENDING);
      }
    };
    const next = (this.indexTail ?? Promise.resolve()).then(run, run);
    this.indexTail = next.catch(() => {});
    return next;
  }

  /** Repeat a report that failed earlier, possibly before a restart. */
  async repairIndex() {
    if (!catalogIndexEpoch(this.env) || !this.handle || this.metadata?.deleted) return;
    this.indexReportPending ??=
      (await this.ctx.storage.get<boolean>(INDEX_REPORT_PENDING)) === true;
    if (!this.indexReportPending || this.indexRepairing) return;
    this.indexRepairing = true;
    const title = catalogTitle(this.handle.doc().title);
    // A repeat observes nothing new: the title keeps its observation time.
    this.advanceTitleProjection({ type: "observe", title, now: Date.now() });
    const record = loadedPageValue(this.titleProjection?.record, "observed title");
    this.ctx.waitUntil(
      this.reportIndex({
        title,
        observedAt: record.observed_at,
        keepTime: record.keep !== false,
        contentUpdatedAt: this.catalogContentTime(),
      })
        .catch((error) => logFailure(error, "catalog-index-repair"))
        .finally(() => {
          this.indexRepairing = false;
        }),
    );
  }

  /** Pre-commit removal of listing rows. Best-effort: revocation and deletion
   * never wait on D1 beyond a short bound, and listings verify every
   * non-owner title with this host, so a row left behind cannot leak one. */
  async restrictIndex(
    metadata: Parameters<typeof restrictPageIndex>[2],
    revision: Parameters<typeof restrictPageIndex>[3],
  ) {
    try {
      await withTimeout(
        restrictPageIndex(this.env, this.ctx, metadata, revision),
        catalogIndexTimeouts.write,
      );
    } catch (error) {
      logFailure(error, "catalog-index-restrict");
    }
  }

  /** Project a committed lifecycle revision to D1. The durable Trash record
   * is the work to do; a matching acknowledgment lets a retry or cold boot
   * skip it. A timed-out D1 write is fenced by the same lifecycle revision. */
  async retireCatalogIndex(metadata: PageHostRecord) {
    const epoch = catalogIndexEpoch(this.env);
    if (!epoch) return;
    try {
      const trash = pageState(metadata) === "trashed" ? metadata.trash : undefined;
      const revision = metadata.lifecycleRevision ?? 0;
      if (trash) {
        const ack = await this.ctx.storage.get<{ epoch: string; revision: number }>(
          TRASH_INDEX_REVISION,
        );
        if (ack?.epoch === epoch && ack.revision === revision) return;
      }
      await withTimeout(
        retirePageIndex(this.env, this.ctx, metadata, trash?.trashed_at),
        catalogIndexTimeouts.write,
      );
      if (trash) await this.ctx.storage.put(TRASH_INDEX_REVISION, { epoch, revision });
    } catch (error) {
      // The host record still governs listings while D1 is unavailable.
      logFailure(error, "catalog-index-retire");
    }
  }

  /** Lifecycle state for the index, after the host record is durable. */
  async retireIndex() {
    await this.retireCatalogIndex(loadedPageValue(this.metadata, "metadata"));
    // A permanent deletion deletes the Page's tag rows itself, after the
    // tombstone above fences late tag writes, and whether or not the catalog
    // index is on. Unlike the projection it is not best-effort: the rows are
    // the only record, so a failure fails this step and the lifecycle repeats
    // it. Trash keeps tags.
    if (pageState(this.metadata) !== "deleted") return;
    await deletePageTags(this.env, this.ctx, loadedPageValue(this.metadata, "metadata").pageId);
    // Every reader's search index removes the Page, at the deleted record's
    // revisions, before the search push record goes. It is a deletion step
    // as the tag delete is: a Catalog that does not answer fails it and the
    // lifecycle repeats it. With the search gate off it reads and writes
    // nothing (search-gate.ts).
    if (searchIndexEnabled(this.env) && this.env.CATALOGS) await this.removeFromSearchIndexes();
    // The same for every comment inbox the Page reached, purged so its read
    // marks go too. It runs whatever the comment inbox gate says: a Page
    // pushed while the inbox was on is removed after it is turned off. A
    // Page that never pushed has no record, and the step reads one key.
    if (this.env.CATALOGS) await this.removeFromCommentInboxes();
  }

  /** removeDeletedInboxPage (comment-inbox-writer.ts) for this deleted
   * Page. */
  removeFromCommentInboxes() {
    return removeDeletedInboxPage({
      storage: this.ctx.storage,
      metadata: loadedPageValue(this.metadata, "metadata"),
      send: (principal, path, body) => this.inboxSend(principal, path, body),
      onError: (error) => logFailure(error, "comment-inbox-remove"),
    });
  }

  /** removeDeletedPage (search-push-writer.ts) for this deleted Page: its
   * readers' indexes remove it at the deleted record's revisions. Only with
   * the search gate on. */
  removeFromSearchIndexes() {
    return removeDeletedPage({
      storage: this.ctx.storage,
      metadata: loadedPageValue(this.metadata, "metadata"),
      send: (principal, path, body) => this.searchSend(principal, path, body),
      onError: (error) => logFailure(error, "search-remove"),
    });
  }

  // Called only on the Page's admission queue, after an explicit, authorized open.
  async observeMemberName(identity: PageIdentity) {
    this.metadata = await rememberDirectMemberName(
      this.ctx.storage,
      "host/document",
      loadedPageValue(this.metadata, "metadata"),
      identity,
    );
  }

  async installAccess(metadata: PageHostRecord) {
    await this.withdrawListing();
    // Restrict immediately, but make no new grant visible before the single
    // host record containing the ACL and receipt has crossed durability.
    this.pendingAccess = metadata;
    const previous = loadedPageValue(this.policyMetadata ?? this.metadata, "metadata");
    const restricted = restrictAccessDuringCommit(previous, metadata);
    this.policyMetadata = { ...restricted, aclCommitting: true };
    this.activity?.prune();
    loadedPageValue(this.plain, "sync host").refresh();
    if (catalogIndexEpoch(this.env) && listingRestricted(previous, restricted, this.env))
      await this.restrictIndex(restricted, metadata.acl?.revision ?? 0);
    await this.ctx.storage.put("host/document", metadata);
    await this.ctx.storage.sync();
    this.metadata = metadata;
    this.policyMetadata = undefined;
    loadedPageValue(this.plain, "sync host").refresh();
    this.activity?.prune();
    this.pendingAccess = undefined;
    this.cacheTitle(undefined, { observe: true });
    // A new reader gets the Page, a revoked one a removal, at this revision.
    this.searchPush?.request();
    this.searchPush?.pump();
    this.commentInbox?.request();
    this.commentInbox?.pump();
    // Notify active descendant sub-pages best-effort so open sockets drop or
    // refresh inherited access immediately; the 60 s lease bounds missed pushes.
    this.notifyDescendantsAccessChanged(metadata);
  }

  notifyDescendantsAccessChanged(metadata: PageHostRecord) {
    if (!this.env.CATALOGS || !metadata.owner || !metadata.pageId) return;
    const push = this.env.CATALOGS.getByName(metadata.owner)
      .fetch(
        new Request("https://pages.internal/internal/page/access-changed", {
          method: "POST",
          body: JSON.stringify({ page_id: metadata.pageId }),
        }),
      )
      .then((response) => response.body?.cancel())
      .catch(() => {});
    if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(push);
    else void push;
  }

  /** The refusal for opening this Page's documents, or undefined. A record
   * whose `documentFormats` aren't the ones this build writes opens neither
   * document (recordFormatsWritten); the owner still manages the Page from
   * its record. A deleted Page serves nothing either way, so it never gets
   * this refusal. */
  formatRefusal(metadata = this.metadata) {
    if (!metadata || pageState(metadata) === "deleted" || recordFormatsWritten(metadata))
      return undefined;
    return documentFormatsUnsupported();
  }

  /** The Page's title: its document's, or for a Page whose documents this
   * host doesn't open, the one it last projected. Undefined without either. */
  pageTitle() {
    return this.handle ? this.handle.doc().title : this.titleProjection?.record?.title;
  }

  /** The Page's comments document. The Page's `comments-doc` stamp says its
   * comments live there; a Page without the stamp fails closed. */
  commentsView() {
    if (this.handle && !commentsMigrated(this.handle.doc()))
      throw storedFormUnsupported("this Page's comments");
    return this.commentsHandle?.doc();
  }

  /** The repo document IDs this Page host holds: the Page and, once open,
   * its comments and sources documents and its views. A record in a format this build
   * doesn't write holds none. */
  documentIds() {
    if (this.formatRefusal()) return [];
    return [
      loadedPageValue(this.metadata, "metadata").documentId,
      ...(this.commentsHandle
        ? [commentsDocumentId(loadedPageValue(this.commentsUuid, "comments ID"))]
        : []),
      ...(this.sourcesHandle
        ? [derivedDocumentId(loadedPageValue(this.sourcesUuid, "sources ID"))]
        : []),
      ...this.servedViews().map(([, entry]) => derivedDocumentId(entry.uuid)),
    ];
  }

  async flush() {
    await loadedPageValue(this.plain, "sync host").flush(this.documentIds());
    await this.ctx.storage.sync();
  }

  /** Whether the booted document's title disagrees with the stored title
   * projection (possible after a crash between Automerge flush and the
   * projection mark). Used to withdraw any stale record-served delegation. */
  hasTitleDrift() {
    return Boolean(
      this.handle &&
      this.titleProjection &&
      "record" in this.titleProjection &&
      this.titleProjection.record &&
      this.titleProjection.record.title !== this.listedTitle(),
    );
  }

  /** Whether this host cannot currently delegate a listing row. Called both
   * before and after storage awaits so unqueued routes cannot slip past. */
  listingBlocked(metadata: PageHostRecord | undefined = this.metadata) {
    return (
      !memberListingEnabled(this.env) ||
      metadata?.memberListing !== 1 ||
      Boolean(metadata.acl) ||
      this.listingState === "sync" ||
      this.listingState === "owedSync" ||
      this.hasOpenSyncSockets() ||
      Boolean(this.pendingLifecycle) ||
      Boolean(this.pendingAccess) ||
      this.recoveryBlocked ||
      pageState(metadata) !== "active" ||
      Boolean(this.formatRefusal(metadata))
    );
  }

  /** Allow an unbooted lazy Page (`metadata` startup state) to delegate its
   * settled stored listing row to the owner Catalog without booting Automerge. */
  async offerListingFromRecord(metadata: PageHostRecord) {
    if (this.startupState.name !== "metadata" || this.listingBlocked(metadata)) return false;
    try {
      if (
        [...(await listOperationEntries(this.ctx.storage)).values()].some((entry) => entry.pending)
      )
        return false;
      await this.ctx.storage.sync();
      // Re-check after awaiting: unqueued routes (/api/saved, render sockets)
      // can boot the Page or attach a socket while storage settles.
      if (this.startupState.name !== "metadata" || this.listingBlocked()) return false;
      this.listingState = pageListingStep(this.listingState ?? "owed", "offer");
      return true;
    } catch (error) {
      logFailure(error, "listing-offer");
      return false;
    }
  }

  /** Only a loaded, settled Page with no independent grants or invitations
   * can delegate. The queue holds admission through the check. A lost reply
   * is indistinguishable from success for the next writer. */
  async offerListing() {
    if (!this.handle || this.listingBlocked()) return;
    try {
      // Storing the observation follows marking it pending. The first
      // completion can append the second write to the tail.
      while (
        this.titleProjection?.storage?.name === "marking" ||
        this.titleProjection?.storage?.name === "storing"
      )
        await this.titleStorageTail;
      const title = this.titleProjection;
      const activity = this.contentActivity?.state;
      if (
        !title?.record ||
        title.storage?.name !== "stored" ||
        title.record.title !== this.listedTitle() ||
        activity?.name !== "idle" ||
        activity.latest !== activity.durable ||
        (await this.ctx.storage.get("host/creation")) ||
        [...(await listOperationEntries(this.ctx.storage)).values()].some((entry) => entry.pending)
      )
        return;
      await this.ctx.storage.sync();
      if (
        this.listingBlocked() ||
        this.titleProjection?.record?.title !== this.listedTitle() ||
        this.contentActivity?.state?.name !== "idle" ||
        this.contentActivity.state.latest !== this.contentActivity.state.durable
      )
        return false;
      this.listingState = pageListingStep(this.listingState ?? "owed", "offer");
      return true;
    } catch (error) {
      logFailure(error, "listing-offer");
      return false;
    }
  }

  /** In the Page queue, before any authorized mutation that can change a
   * delegated fact (including a sync socket). A failed barrier keeps the
   * obligation and refuses the mutation with 503. Retrying withdrawal is safe. */
  async withdrawListing(socket = false) {
    const metadata = this.metadata;
    if (metadata?.memberListing !== 1) return;
    const state = this.listingState ?? "owed";
    if (state === "owed" || state === "owedSync") {
      try {
        await sendDelegation(this.env, metadata.owner, {
          type: "withdraw",
          page_id: metadata.pageId,
        });
      } catch (error) {
        logFailure(error, "listing-withdraw");
        throw new HttpError(503, "Page listing is temporarily unavailable");
      }
      this.listingState = pageListingStep(state, "withdrawn");
    }
    if (socket) this.listingState = pageListingStep(this.listingState ?? "owed", "socket");
  }

  /** Serialize a withdrawal barrier onto the Page queue for unqueued routes
   * (such as `/api/sync` or `/api/saved` title-drift recovery). */
  async withdrawListingOnQueue(socket = false) {
    if (this.metadata?.memberListing !== 1 || this.listingState === "sync") return;
    const barrier = this.tail.then(() => this.withdrawListing(socket));
    this.tail = barrier.catch(noop);
    await barrier;
  }

  /** Only the pre-connect barrier joins admission order, after authentication.
   * Sync frames and saves keep their own queue. */
  async prepareListingSocket() {
    await this.withdrawListingOnQueue(true);
  }

  async fetch(request: Request) {
    // A viewer opening the Page waits for these two answers. The router puts
    // their phases on a reader's (withOpenTiming).
    if (
      request.method === "GET" &&
      ["/api/connect", "/api/sync"].includes(new URL(request.url).pathname) &&
      serverTimingEnabled(this.env)
    )
      timingFor(attachTiming(request, createTiming())).start("page");
    // Permission changes/claims and HTTP mutations share one admission order.
    // Sync frames run directly through SyncHost's own queue. Both paths hold
    // the request until it settles (request-hold.ts): a save waits for heads
    // and the host's flush.
    const settle = <T>(work: Promise<T>) => {
      holdUntilSettled(this.ctx, work.then(noop, noop));
      return work;
    };
    // A render route carries a render capability and no other credential.
    // It is screened here, first. The render socket then runs unqueued, as
    // /api/sync does; the other render routes queue.
    if (RENDER_HOST_PATHS.includes(new URL(request.url).pathname))
      return settle(this.screenRender(request));
    if (
      [
        "/api/sync",
        "/api/saved",
        "/internal/page/policy",
        "/internal/project-access-changed",
        "/internal/search-sync",
      ].includes(new URL(request.url).pathname)
    ) {
      const running = this.run(request).then(finishPageRequest);
      return settle(running);
    }
    // Asset capabilities bypass gateway authentication. Screen their MAC,
    // scope and expiry before they may queue or boot documents.
    const capability = hostUploadCapability(request);
    if (capability !== undefined) return settle(this.screenUpload(request, capability));
    if (new URL(request.url).pathname === DOWNLOAD_AUTHORIZE_PATH)
      return settle(this.screenDownload(request));
    return this.enqueue(request);
  }

  /** Run `request` in admission order. A request that returns `AfterQueue`
   * has decided its admission in the queue and finishes its work here, after
   * the queue has moved on, so a slow dependency can't hold later requests.
   * `prepared` is what an earlier pass of the same request settled outside
   * the queue (`run` says what). */
  enqueue(request: Request, prepared?: PreparedAccess): Promise<Response> {
    const endQueue = timingFor(request).start("queue");
    const next = this.tail.then(() => {
      endQueue();
      return this.run(request, prepared, secrets);
    });
    this.tail = next.catch(() => {});
    const answer = next.then(finishPageRequest);
    holdUntilSettled(this.ctx, answer);
    const secrets = prepareQueuedPagesSecrets(this.env);
    return answer;
  }

  /** Reject invalid read capabilities before queuing or booting documents.
   * The admitted request repeats verification and checks live grants and ACLs. */
  async screenDownload(request: Request) {
    try {
      await this.ready;
      const claims = await openDownloadCapability(
        this.ctx.storage,
        request.headers.get("x-pages-download") ?? "",
      );
      if (
        !downloadVerdict(
          claims,
          this.metadata?.pageId,
          request.headers.get("x-pages-download-asset"),
          Date.now(),
        )
      )
        throw downloadRefusal();
    } catch (error) {
      return errorResponse(error, "page");
    }
    return this.enqueue(request);
  }

  screenRender(request: Request) {
    return pageRender.screenRender(this, request);
  }

  render(request: Request, identity: PageIdentity) {
    return pageRender.render(this, request, identity);
  }

  renderSocketTerms(request: Request): SocketTerms {
    return pageRender.renderSocketTerms(this, request);
  }

  /** The session a render socket's request was admitted with, by `jti`, for
   * renderSocketTerms. Weak: it lives as long as the request. */
  renderSessionPins = new WeakMap<Request, string>();

  /** Record `claims` as the session `request` was admitted with, when it is
   * a socket's, and answer them. */
  admitRenderSession(request: Request, claims: RenderClaims) {
    if (new URL(request.url).pathname === RENDER_SYNC_PATH)
      this.renderSessionPins.set(request, claims.jti);
    return claims;
  }

  viewPreview(identity: PageIdentity, viewId: string) {
    return pageRender.viewPreview(this, identity, viewId);
  }

  renderLink(identity: PageIdentity, args: Record<string, unknown>) {
    return pageRender.renderLink(this, identity, args);
  }

  /** An upload capability's screen (asset-uploads.ts uploadScreen): only the
   * host record and this Page's key, never the queue or the document. A
   * forged, foreign or expired token is refused here; a valid one queues,
   * and run() decides it against current state (identify). */
  async screenUpload(request: Request, token: string) {
    let refusal;
    try {
      await this.ready;
      refusal = uploadScreen(await openUploadCapability(this.ctx.storage, token), {
        pageId: this.metadata?.pageId,
        now: Date.now(),
      });
    } catch (error) {
      return errorResponse(error, "page");
    }
    return refusal ? errorResponse(refusal, "page") : this.enqueue(request);
  }

  /** What a Page converted from Subduction still holds of it in its own
   * storage, which the plain host never reads: native records under `repo/`,
   * actor entries, signing-key bindings and the signer seed. A permanent
   * deletion deletes them with the rest of the Page. Each step is idempotent,
   * so a repeated deletion finishes the job. The Page's `PageRecords` object
   * is not called. */
  async purgeConvertedRecords() {
    await clearPrefixes(this.ctx.storage, ["repo/", "host/actor/", "host/binding/"]);
    await this.ctx.storage.delete("host/signer");
  }

  run(
    request: Request,
    prepared?: PreparedAccess,
    secrets?: () => Promise<HostEnv>,
  ): Promise<Response | AfterQueue<Response>> {
    return pageRouter.run(this, request, prepared, secrets);
  }

  requireDelegatedCreation(owner: unknown, pageId: unknown, identity: PageIdentity) {
    return pageTools.requireDelegatedCreation(this, owner, pageId, identity);
  }

  /** The create_page receipt as an agent reads it: the created revision as a
   * handle, so the first edit needs no read. The stored receipt keeps its
   * heads beside the handle minted with the creation intent; every reply,
   * and the owner's Catalog journal, names that handle. */
  async createdReply({
    heads,
    revision,
    ...receipt
  }: Record<string, unknown> & { heads?: string[]; revision?: unknown }) {
    return {
      ...receipt,
      revision:
        revision ??
        (await this.revisionTable().handle(PAGE_DOC, loadedPageValue(heads, "creation heads"))),
    };
  }

  revisionTable() {
    return pageTools.revisionTable(this);
  }

  agentRefusal(caught: unknown) {
    return pageTools.agentRefusal(this, caught);
  }

  /**
   * The normalized `tag` of one put_page_tag or delete_page_tag call, or
   * `invalid_tag`. Pure, so it runs in the Page's queue.
   */
  tagArgument(args: Record<string, unknown> = {}) {
    try {
      return normalizeTag(args.tag);
    } catch (error) {
      if (!(error instanceof TagError)) throw error;
      throw new HttpError(400, `tag: ${error.message}`, "invalid_tag");
    }
  }

  writeTag(adding: boolean, identity: PageIdentity, pageId: string, tag: string) {
    return pageTools.writeTag(this, adding, identity, pageId, tag);
  }

  writeComment(request: Request, identity: PageIdentity, body: PageToolCall) {
    return pageTools.writeComment(this, request, identity, body);
  }

  writeSources(request: Request, identity: PageIdentity, body: PageToolCall) {
    return pageTools.writeSources(this, request, identity, body);
  }

  writeView(request: Request, identity: PageIdentity, body: PageToolCall) {
    return pageTools.writeView(this, request, identity, body);
  }

  async writeViewState(request: Request, identity: PageIdentity, body: PageToolCall) {
    return pageTools.writeViewState(this, request, identity, body);
  }

  /** Owner or a valid viewer/editor grant on the deleted metadata. A role
   * "none" row is a deny tombstone, which an owner can create for a principal
   * who never had access, so it discloses nothing. Company view discloses
   * nothing either. */
  disclosesDeletion(principal: string | null | undefined, metadata = this.metadata) {
    return pageRelation(metadata, principal) !== "none";
  }

  /** A trashed Page is disclosed like a deleted one: only to its owner and
   * current viewer/editor grant holders. */
  hiddenWhileTrashed(identity: Partial<CompactIdentity>, metadata = this.metadata) {
    return (
      pageState(metadata) === "trashed" && !this.disclosesDeletion(identity?.principal, metadata)
    );
  }

  /** The refusal for a Page this caller can't know about, or undefined:
   * there is no record, or it is in Trash and the caller holds no grant.
   * Anyone without a current grant cannot tell a trashed Page from a missing
   * one. Only the owner and current members learn it exists. */
  hiddenRefusal(identity: PageIdentity, admissionRoute: boolean, metadata = this.metadata) {
    if (metadata && !this.hiddenWhileTrashed(identity, metadata)) return undefined;
    // Admission routes answer a missing Page exactly as an unreadable one.
    if (admissionRoute) return withAdmissionReason(new PermissionDenied(), "page_not_found");
    return new HttpError(404, "Page not found", "page_not_found");
  }

  /** The refusal for a deleted Page, or undefined. Only the owner and current
   * grant holders learn that it was deleted. */
  deletedRefusal(identity: PageIdentity, admissionRoute: boolean, metadata = this.metadata) {
    if (pageState(metadata) !== "deleted") return undefined;
    if (admissionRoute && !this.disclosesDeletion(identity.principal, metadata))
      return withAdmissionReason(new PermissionDenied(), "page_deleted", "page_access_denied");
    return withAdmissionReason(new HttpError(404, "Page not found"), "page_deleted");
  }

  lifecycleState() {
    return pageLifecycleHost.lifecycleState(this);
  }

  lifecycleCurrent() {
    return pageLifecycleHost.lifecycleCurrent(this);
  }

  lifecycle(request: Request, identity: PageIdentity, route: keyof typeof LIFECYCLE_OPERATIONS) {
    return pageLifecycleHost.lifecycle(this, request, identity, route);
  }

  applyLifecycle(effects: readonly LifecycleEffect[], context: LifecycleContext = {}) {
    return pageLifecycleHost.applyLifecycle(this, effects, context);
  }

  settleLifecycle() {
    return pageLifecycleHost.settleLifecycle(this);
  }

  lifecycleReply(replyFromMachine: LifecycleResponse | undefined, context: LifecycleContext = {}) {
    return pageLifecycleHost.lifecycleReply(this, replyFromMachine, context);
  }

  acceptTombstone() {
    return pageLifecycleHost.acceptTombstone(this);
  }

  register(request: Request, identity: PageIdentity) {
    return pageLifecycleHost.register(this, request, identity);
  }

  waitForHeads(heads: unknown, declared?: unknown, target = this.handle) {
    return pageSyncConnect.waitForHeads(this, heads, declared, target);
  }

  connect(request: Request, identity: PageIdentity, terms: SocketTerms = {}) {
    return pageSyncConnect.connect(this, request, identity, terms);
  }
}
