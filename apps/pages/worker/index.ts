import { configuredStarters, isStarter, starters } from "../shared/starter-pages.ts";
import { ActiveNodes, activeNodesEnabled } from "./active-nodes.ts";
import {
  populateStarterDashboard,
  starterMarkdown,
  storeDashboardDataset,
} from "./starter-pages.ts";
import type { LifecycleOperation as CatalogLifecycleOperation } from "./operation-intent.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { PagesSecretsError, prepareQueuedPagesSecrets, withPagesSecrets } from "./sts-secrets.ts";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import type { LocationEntry } from "../model/location.ts";
import { pageDocument, commentsDocument, viewDocument } from "./page-document.ts";
import { isMap } from "../model/view-record.ts";
import type { DurableObjectState, WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import type { ProjectContentEnv } from "./project-content.ts";
import type { AssetR2Bucket } from "./image-assets.ts";
import type { CardR2Bucket } from "./card-images.ts";
import { socketPair, socketUpgrade } from "./socket-upgrade.ts";
import { forwarded } from "./gateway-forward.ts";
import {
  callerLifecycleArguments,
  validateCreateInput,
  validateMoveInput,
} from "./page-request.ts";
import { standardImports } from "../shared/widget-imports.ts";
import { LIBRARY_CATALOG_REVISION } from "../shared/library-catalog.ts";
import * as A from "@automerge/automerge";
import { generateAutomergeUrl, interpretAsDocumentId } from "../shared/automerge-url.ts";
import {
  createPageData,
  initializePage,
  applyPageOperation,
  insertedAssets,
  insertedViews,
} from "../model/page.ts";
import { atOperation, refusingOperation, withRefusal } from "../model/edit-refusals.ts";
import { insertOperation } from "../model/node-registry.ts";
import {
  documentFeatures,
  missingFeatures,
  parseDeclaredFeatures,
  requireSupportedSchema,
  schemaUnsupported,
  unsupportedFeatures,
} from "../model/schema-features.ts";
import { isAgentAuthor } from "../model/comment-actor.ts";
import { commentThreads } from "../model/comments-doc.ts";
import { applyComment, commentsMigrated } from "../model/comments.ts";
import { guardCommentIntent, passageComment } from "../model/comment-guard.ts";
import { authorOf } from "../model/author.ts";
import {
  checkValidatedSources,
  setSources,
  validatedSourceBatch,
  readSource,
} from "../model/sources-doc.ts";
import { checkViewBindings, readView, setView, validateViewOperation } from "../model/view-doc.ts";
import { createModuleReader, sourceImportWarnings, viewImportCheck } from "./view-imports.ts";
import { inlineSourceArguments, storeInlineSources } from "./inline-sources.ts";
import { SourceBytesCache } from "./source-bytes.ts";
import { MAX_VIEWS, validViewId } from "../shared/views.ts";
import { viewDocUuid } from "../shared/document-ids.ts";
import {
  commentsDocUuid,
  commentsDocumentId,
  derivedDocUuid,
  derivedDocumentId,
} from "./comments-store.ts";
import { SOURCES_ABSENT, sourcesStep } from "./sources-lifecycle.ts";
import { VIEW_ABSENT, viewStep } from "./view-lifecycle.ts";
import {
  MEMBER_FORMATS,
  WRITTEN_FORMATS,
  documentFormatsUnsupported,
  pageDocuments,
  parseDeclaredFormats,
  recordDocumentFormats,
  recordFormatsWritten,
} from "../model/document-types.ts";
import { storedFormUnsupported } from "../model/stored-form.ts";
import { readTargets, writeTargets } from "../model/agent-presence.ts";
import { assertDocumentLimits, assertIntentSize } from "../model/limits.ts";
import { RECORD_STORAGE_MODES } from "../shared/record-storage.ts";
import { agentFromProvenance } from "./client-provenance.ts";
import { REPLAYED_RECEIPT_HEADER, logUsage, requestClient } from "./usage.ts";
import { flushUsage } from "./usage-store.ts";
import { BrowserWrites, UsageSession } from "./usage-session.ts";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { oauthGrantActive } from "./oauth-store.ts";
import {
  ASSET_AUTHORIZE_PATH,
  ASSET_UPLOAD_OPERATION,
  UPLOAD_CREDENTIAL,
  hostUploadCapability,
  uploadSource,
  issueAssetUpload,
  openUploadCapability,
  uploadIdentity,
  uploaderEditUntil,
  uploadRefusal,
  uploadScreen,
  verifyAssetUpload,
} from "./asset-uploads.ts";
import { assetReadArguments } from "./asset-reads.ts";
import {
  DOWNLOAD_AUTHORIZE_PATH,
  verifyAssetDownload,
  openDownloadCapability,
  downloadVerdict,
  downloadRefusal,
  downloadIdentity,
  issueAssetDownload,
} from "./asset-downloads.ts";
import {
  RENDER_ASSET_PATH,
  RENDER_HOST_PATHS,
  RENDER_LINK_HEADER,
  RENDER_LINK_PREFIX,
  RENDER_SESSION_PATH,
  RENDER_SYNC_PATH,
  canIssueRenderLink,
  exchangeRenderLink,
  issueRenderLink,
  renderIdentity,
  renderLinkIneligible,
  renderLinkRefusal,
  renderLinksEnabled,
  renderSessionCandidates,
  renderSessionRefusal,
  type RenderClaims,
  renderUnavailable,
  screenRenderLink,
  screenRenderSession,
  verifyRenderLink,
  verifyRenderSession,
} from "./render-links.ts";
import { validAssetId } from "../shared/image-assets.ts";
import { applyCommentRewrites, moveComments } from "../model/move-nodes.ts";
import { MISSING_EDITS_MESSAGE } from "../shared/receipts.ts";
import { openingTitleWarning } from "../model/title-warning.ts";
import { listStartWarning } from "../model/list-start-warning.ts";
import { mermaidSyntaxWarnings } from "../model/mermaid-warning.ts";
import { pagePreview } from "../model/page-preview.ts";
import { pageCard } from "../model/page-card.ts";
import {
  authenticate,
  accountIdentity,
  extractOidcSessionCheck,
  requireWrite,
  revalidateOidcSession,
  HttpError,
  errorResponse,
  logFailure,
  json,
  readJson,
  withDomainAccess,
} from "./auth.ts";
import {
  OIDC_REAUTH_MS,
  SOCKET_JOINED_PREFIX,
  encodeSocketAttachment,
  nextAlarmAt,
  parseSocketAttachment,
  parseStoredJoined,
  socketJoinedKey,
} from "./hibernation.ts";
import { hibernatingSocketTransport } from "../sync/wire.ts";
import {
  incompleteHistory,
  isHistoryCapacityError,
  logIncompleteHistory,
} from "./history-admission.ts";
import {
  inspectOperation,
  journalTime,
  operationEntryBytes,
  raiseHorizon,
  readRevisions,
  requireJournalRoom,
  reserveOperation,
  revisionClock,
} from "./operation-journal.ts";
import { fencedHeads, headsFor, revisionPlan } from "./revisions.ts";
import { STORAGE_KEYS_PER_CALL, guardContext } from "./storage-guard.ts";
import {
  COMMENTS_MODULE,
  PAGE_MODULE,
  SOURCES_MODULE,
  VIEW_MODULE,
  keyedDoc,
} from "./document-modules.ts";
import {
  HOST_SENDER_ID,
  PlainSync,
  clearPrefixes,
  plainSessionReplaced,
  transportReason,
  treeOf,
} from "./plain-sync.ts";
import { organizationLeases } from "./organization-memberships.ts";
import { logSyncRefused, logSyncRounds } from "./plain-sync-log.ts";
import { BLOCKING as BLOCKING_COMMENT_CODES } from "../sync/comments.ts";
import { DocumentPolicy, PermissionDenied, leaseExpiryError } from "./policy.ts";
import {
  ADMISSION_ROUTES,
  admissionCloseCode,
  admissionCloseReason,
  admissionCode,
  admissionErrorResponse,
  admissionReason,
  logAdmissionDenied,
  withAdmissionReason,
} from "./admission-reasons.ts";
import { ProjectLease } from "./project-lease.ts";
import { readResponseJson } from "./tool-deadline.ts";
import {
  COMMENTS_DOC,
  PAGE_DOC,
  REANCHOR_LANE,
  SOURCES_DOC,
  documentMutation,
  recoverDocumentMutations,
  operationKey,
  requireNonce,
  fingerprint,
} from "./mutations.ts";
import {
  claimInvitation,
  rememberDirectMemberName,
  pickNeedsResolving,
  proposeSharingMutation,
  sharingProjection,
} from "./sharing.ts";
import { resolveOrganizationMember } from "./organization-members.ts";
import { identityAudienceKeys, openedAudienceKey } from "./organization-access.ts";
import { pageAccess, pageRelation, pageState, restrictAccessDuringCommit } from "./access.ts";
import { PREVIEW_READ, PREVIEW_MANAGE, publicationHost } from "./published-preview.ts";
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
import {
  CONTENT_ACTIVITY_KEY,
  ContentActivity,
  CONTENT_ACTIVITY_INTERVAL_MS,
  acceptedTime,
  changesContent,
  laterTime,
  validTime,
} from "./content-activity.ts";
import { PAGE_CARD_KEY, PageCardWriter } from "./page-card-writer.ts";
import { pageSearchSections } from "../model/search-sections.ts";
import { searchIndexEnabled, searchIndexEpoch } from "./search-gate.ts";
import { searchRecipients } from "./search-push.ts";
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
import { allowedPageCards, parsePageCardIds } from "./page-cards.ts";
import {
  CARD_IMAGE_REVISION_KEY,
  CardImageGuard,
  authorizeCardImageUpload,
  cardImageRefusal,
  cardObjectStore,
  deleteCardObjects,
} from "./card-images.ts";
import {
  NO_TIMING,
  TIMING_REQUEST_HEADER,
  attachTiming,
  createTiming,
  timingFor,
} from "./server-timing.ts";
import { TagError, normalizeTag } from "./page-tags.ts";
import {
  addPageTag,
  deletePageTags,
  pageTagsDatabase as openPageTags,
  readPageTags,
  removePageTag,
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
  listingRestricted,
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
  reportContentActivity,
  reportPageIndex,
  restrictPageIndex,
  retirePageIndex,
  sealCursor,
  sealPosition,
  settlePageMark,
  titleMatches,
  withTimeout,
} from "./catalog-index.ts";
import { readRegistration, requireRegistrationAccount, validPageId } from "./registration.ts";
import { deleteUploadedAssets, requireStoredDatasetAsset } from "./image-assets.ts";
import { DatasetCopyRequired, checkHintedAssets, copyRequiredResponse } from "./dataset-copies.ts";
import {
  SourceCopyRequired,
  parseSourceCopies,
  sourceCopyRequiredResponse,
} from "./source-copies.ts";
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
import { PROJECT_ACCESS_EMPTY, projectAccessStep, resolveProjectAccess } from "./project-access.ts";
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
import { BLOCK_STATS_ROUTE, blockStatsEnabled, reportBlockStats } from "./block-stats.ts";
import { blockReport } from "../model/block-stats.ts";
import type { PageDoc } from "../types/pages.d.ts";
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
import { readTool, requireView } from "./tool-reads.ts";
import { RoomReadProjection } from "../model/room-read-projection.ts";
import { DatasetSummaries } from "./dataset-summary.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { readChangesTool } from "./tool-changes.ts";
import { resolveWriters } from "./host-writers.ts";
import { PageActivity } from "./page-activity.ts";
import {
  checkPurgePreview,
  discussionOf,
  issuePurgePreview,
  publicTrash,
  purgeImpact,
  trashRecord,
} from "./trash.ts";
import {
  CREATION_COMMIT,
  CREATION_REPLAY,
  hostState,
  isSuperseded,
  pageLifecycle,
  recordOf,
  summarizeReceipt,
} from "./page-lifecycle.ts";
import {
  pageStartup,
  recordAnswerable,
  recordCommentsUuid,
  recordFallback,
  startupOf,
  storedTitleProjection,
} from "./page-startup.ts";
import { LINK_PREVIEW_PATH, PAGE_UNAVAILABLE, linkUnavailable } from "./link-previews.ts";
import { titleProjection } from "./title-projection.ts";
import { noop, publicIdentity, lifecycleRoutes, locationRequest } from "./gateway.ts";
import {
  ASSET_CHECKS,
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
  abandonedError,
  requirePlainSyncClient,
  requireReadableDocuments,
  recordNamesSources,
  sourceRefusal,
  viewRefusal,
  VIEW_KEY_PREFIX,
  viewKey,
  RECORD_ROUTES,
  logCommentRefused,
  refuseSocket,
  sharedChildBounds,
  sharedCheckBounds,
  projectReadBounds,
  PAGE_CARD_STORE_TIMEOUT_MS,
  PAGE_CARD_DELETE_TIMEOUT_MS,
  ASSET_DELETE_TIMEOUT_MS,
  DATASET_SUMMARY_TIMEOUT_MS,
  lifecycleBounds,
  lifecycleUnsettled,
  hasChildren,
  leafRefusalOf,
  contentMarker,
  INDEX_REPORT_PENDING,
  TRASH_INDEX_REVISION,
  TITLE_PROJECTION_KEY,
  ACTIVITY_EPOCH_KEY,
  PROJECTION_PENDING,
  LIFECYCLE_RECEIPT_LIMIT,
  lifecycleReceiptKey,
  logCreationIntentConflict,
  logCountRepair,
  LIFECYCLE_OPERATIONS,
  headsCheck,
  sameHeads,
  commentHeadsCheck,
  firstBlockAddresses,
  withPhaseTimings,
  refusingSearch,
  formatsReported,
  catalogAnswer,
  alarmRetryDelay,
  searchSyncBody,
  notifyPagesAccessChanged,
  syncCloseReason,
} from "./host-support.ts";
export {
  sharedChildBounds,
  sharedCheckBounds,
  projectReadBounds,
  lifecycleBounds,
  alarmRetryDelay,
} from "./host-support.ts";

export { default } from "./gateway.ts";

export { PageRecords } from "./page-records.ts";
// The class name is the storage identity for Projects; see spaces.ts.
export { Space } from "./spaces.ts";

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

type CatalogHostEnv = HostEnv &
  import("./catalog-index.ts").CatalogEnv & {
    DB?: import("../types/pages.d.ts").PagesD1Database;
    PAGES_SEARCH_INDEX?: string;
    PAGES_COMMENT_INBOX?: string;
  };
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

function loadedPageValue<T>(value: T | undefined | null, name: string): T {
  if (value == null) throw Error(`Page ${name} is unavailable`);
  return value;
}
type HostEnv = ProjectContentEnv & {
  DB?: import("../types/pages.d.ts").PagesD1Database;
} & import("./catalog-index.ts").CatalogEnv & {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN?: string;
    PAGES_ASSETS?: AssetR2Bucket & CardR2Bucket;
    PAGES_AUTHSU_URL?: string;
    PAGES_E2E_ONLY?: string;
    PAGES_SEARCH_INDEX?: string;
    PAGES_RENDER_LINKS?: string;
    PAGES_ACTIVE_NODES?: string;
    PAGES_COMMENT_INBOX?: string;
    PAGES_AUDIT_LOG?: string;
  };
type HostHandle = import("../sync/host-handle.ts").HostHandle;
type HostChange = import("../sync/host-handle.ts").HostHandleEventMap["change"];
type ViewEntry = {
  uuid: string;
  handle: HostHandle | undefined;
  state: import("./view-lifecycle.ts").ViewState;
  queue: Promise<void>;
};

type CompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
type Attachment = import("../types/pages.d.ts").PagesSocketAttachment;
type PlainConnection = import("./plain-sync.ts").PlainConnection;
async function pageArguments(request: Request): Promise<Record<string, unknown>> {
  const input = await readJson(request);
  if (!isMap(input)) throw new HttpError(400, "Page arguments must be an object");
  return input;
}

type PageToolCall = {
  operation: string;
  arguments?: Record<string, unknown>;
  asset_hints?: unknown;
  source_copies?: unknown;
  project_content?: boolean;
  _owner?: unknown;
};
async function pageToolCall(request: Request): Promise<PageToolCall> {
  const input = await pageArguments(request);
  if (typeof input.operation !== "string") throw new HttpError(400, "Page operation required");
  if (input.arguments != null && !isMap(input.arguments))
    throw new HttpError(400, "Page operation arguments must be an object");
  return { ...input, operation: input.operation, arguments: input.arguments ?? undefined };
}
const LIFECYCLE_ROUTES: Readonly<Record<string, keyof typeof LIFECYCLE_OPERATIONS | undefined>> = {
  "/internal/trash": "trash",
  "/internal/restore": "restore",
  "/internal/purge": "purge",
};
const finishPageRequest = (result: Response | AfterQueue<Response>) =>
  result instanceof AfterQueue ? result.finish() : result;

type SelectionAnchor = import("../model/comments.ts").SelectionAnchor;
function isReanchorPlan(
  value: unknown,
): value is { rewrites: [string, SelectionAnchor][]; detached: string[] } {
  const endpoint = (v: unknown) =>
    isMap(v) &&
    typeof v.blockId === "string" &&
    typeof v.textObjectId === "string" &&
    typeof v.relativePositionBase64 === "string";
  const pair = (v: unknown) =>
    Array.isArray(v) &&
    v.length === 2 &&
    typeof v[0] === "string" &&
    isMap(v[1]) &&
    v[1].kind === "selection" &&
    endpoint(v[1].head) &&
    endpoint(v[1].anchor) &&
    (v[1].quote === undefined || typeof v[1].quote === "string");
  return (
    isMap(value) &&
    Array.isArray(value.rewrites) &&
    value.rewrites.every(pair) &&
    Array.isArray(value.detached) &&
    value.detached.every((id: unknown) => typeof id === "string")
  );
}
type PreparedAccess = {
  args: Record<string, unknown>;
  identity: PageIdentity;
  picked?: Awaited<ReturnType<typeof resolveOrganizationMember>>;
  pickError?: unknown;
};
import type {
  HeadsCheck,
  LifecycleEffect,
  LifecycleOperation,
  LifecycleRequestEvent,
  LifecycleResponse,
  PageLifecycleState,
} from "./page-lifecycle.ts";
type LifecycleReceipt = import("./page-lifecycle.ts").ReceiptSummary & Record<string, unknown>;
type LifecycleJournalEntry = {
  operation: LifecycleOperation;
  fingerprint: string;
  revision: number;
  receipt: LifecycleReceipt;
  at: number;
};
type PendingLifecycle = {
  operation: LifecycleOperation;
  key: string;
  record: LifecycleJournalEntry;
  metadata?: PageHostRecord;
};
type LifecycleContext = {
  identity?: PageIdentity;
  key?: string;
  digest?: string;
  recorded?: LifecycleJournalEntry;
  record?: LifecycleJournalEntry;
  pending?: PendingLifecycle;
  next?: PageHostRecord;
  receipt?: LifecycleReceipt;
  intent?: PageCreationIntent;
};
function trashedMetadata(metadata: PageHostRecord | undefined) {
  if (!metadata?.trash) throw new Error("A trashed Page must have a Trash record");
  return { ...metadata, trash: metadata.trash };
}
type PageIdentity = Awaited<ReturnType<Page["identify"]>>;
/**
 * How a socket differs from a signed-in reader's (`Page.connect`). Each is
 * unset for a viewer's socket.
 */
type SocketTerms = {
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
/** What a render socket reads: the Page and its sources and views, never
 * its comments. */
const RENDER_READABLE_KINDS: ReadonlySet<string> = new Set([
  PAGE_MODULE.kind,
  SOURCES_MODULE.kind,
  VIEW_MODULE.kind,
]);
type PageHostRecord = import("./access.ts").AccessMetadata &
  import("./page-lifecycle.ts").LifecycleMetadata & {
    documentId: string;
    pageId: string;
    owner: string;
    recordStorage: string;
    trash?: import("./trash.ts").TrashRecord & { receipt: LifecycleReceipt };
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
type PageCreationIntent = { metadata: PageHostRecord; bytes: Uint8Array };

type AuthenticatedConnection = PlainConnection & {
  senderId: string;
  identity: Partial<CompactIdentity> & { principal: string };
};
function assertSocketIdentity(conn: PlainConnection): asserts conn is AuthenticatedConnection {
  if (typeof conn.senderId !== "string" || typeof conn.identity?.principal !== "string")
    throw Error("Authenticated Page socket has no sender or identity");
}
function restoredUsage(
  state: Attachment["usageState"],
): import("./usage-session.ts").UsageSessionState {
  if (state?.name === "open" && typeof state.nextAt === "number")
    return { name: "open", nextAt: state.nextAt };
  return { name: state?.name === "waiting" ? "waiting" : "closed" };
}
const PAGE_ALARM_BACKOFF_KEY = "host/alarm-backoff";
/** When the Page's JSON card is next due from its alarm (cardDuePass). */
const CARD_DUE_KEY = "host/card-due";
/** Boots the alarm tries for one due card before it gives up. */
const CARD_DUE_TRIES = 3;
type CardDue = { at: number; tries: number };

type HibernatedAttach = {
  ws: WorkerSocket;
  att: Attachment;
  labels?: import("./usage.ts").UsageLabels;
  rehydrated?: boolean;
};
type SocketWire = { disconnect(code?: number, reason?: string): Promise<void> };
type HibernatedEntry = {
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
export class Page {
  declare plain?: PlainSync;
  declare policy?: DocumentPolicy;
  declare repo?: PlainSync["repo"];
  declare serverSenderId?: typeof HOST_SENDER_ID;
  declare commentsUuid?: string;
  declare sourcesUuid?: string;
  declare projectAccessResolutions?: WeakMap<
    object,
    Awaited<ReturnType<Page["resolveProjectAccessFor"]>>
  >;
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
  declare startupState: import("./page-startup.ts").PageStartupState;
  declare ready: Promise<void>;
  declare metadata: PageHostRecord | undefined;
  declare bootFinished: Promise<void> | undefined;
  declare bootError?: unknown;
  declare booting: Promise<void> | undefined;
  declare projectAccessState: ReturnType<typeof projectAccessStep>;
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
  async catalogFromRecord(request: Request) {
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
    const identity = await this.identify(request);
    const projectAccess =
      identity.principal === metadata?.owner
        ? null
        : await this.projectAccessFor(identity, metadata);
    const effective = { ...metadata, projectAccess };
    const hidden = this.hiddenRefusal(identity, false, metadata);
    if (hidden) throw hidden;
    const deleted = this.deletedRefusal(identity, false, metadata);
    if (deleted) throw deleted;
    if (pageState(metadata) === "trashed") return null;
    if (await claimInvitation(metadata, identity, this.env)) return null;
    new DocumentPolicy({
      metadata: () => effective,
      projectUnavailable: (who) => this.projectUnavailable(who),
    }).account(identity);
    const stored = storedTitleProjection(projection);
    if (!stored) return null;
    return json(
      catalogAnswer(effective, identity, {
        title: stored.title,
        observed: { at: stored.observed_at, keep: stored.keep !== false },
        contentUpdatedAt: acceptedTime(activity?.content_updated_at),
        formats: formatsReported(this.env),
      }),
    );
  }

  /** linkPreview's answer, or the one refusal for every reason it has. */
  async linkPreviewResponse(request: Request) {
    try {
      return await this.linkPreview(request);
    } catch (error) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "status" in error &&
          typeof error.status === "number" &&
          error.status < 500
        )
      )
        logFailure(error, "link-preview-host");
      return Response.json(PAGE_UNAVAILABLE, { status: 404 });
    }
  }

  /**
   * A link preview's check (link-previews.ts): `{ page_id, title, state,
   * role, content_updated_at }` for a caller who may open this Page, or
   * linkUnavailable for anyone else.
   *
   * It decides as a shared-Page check from the record does
   * (catalogFromRecord), with the host record as the authority, except:
   *
   * - It claims no invitation. A pending invitee is refused like a
   *   stranger; opening the Page still claims it.
   * - It decides every refusal from the record without starting a boot
   *   itself. It starts or waits for one only for a reader it admitted
   *   whose title the record can't supply (no stored projection, or one not
   *   yet seen to land), and then decides again over the loaded record.
   * - It records no usage and writes no title projection, index report or
   *   Catalog entry. `identify` isn't used, so not even the cached Project
   *   access changes.
   *
   * Like every route, it can't stop the constructor booting a cold host
   * whose record starts eagerly, nor run()'s shared cleanup flushing
   * content activity that earlier requests deferred.
   *
   * State is `active`, or `trashed` for a caller who may restore it; anyone
   * else is refused for a Page in Trash. A Page whose recovery is blocked
   * answers as usual: its readers can still open it read only.
   */
  async linkPreview(request: Request) {
    // Only the caller's own credentials: an upload capability opens nothing.
    if (hostUploadCapability(request) !== undefined) throw linkUnavailable();
    // Who asks comes first, so a missing Page and a refused one do the same
    // work before they answer.
    const identity = await this.linkIdentity(request);
    for (;;) {
      const serve = this.startupDecision("catalog");
      if (serve === "record" || serve === "document") break;
      if (serve === "failed") throw linkUnavailable();
      await this.settledBoot();
    }
    const loaded = this.startup.name === "ready";
    const storage = this.ctx.storage;
    const [stored, creation, projection, activity, projectionPending] = await Promise.all([
      loaded
        ? (this.policyMetadata ?? this.metadata)
        : storage.get<PageHostRecord>("host/document"),
      storage.get<PageCreationIntent>("host/creation"),
      storage.get<import("./page-startup.ts").StoredTitleProjection>(TITLE_PROJECTION_KEY),
      storage.get<{ content_updated_at?: string }>(CONTENT_ACTIVITY_KEY),
      storage.get<boolean>(PROJECTION_PENDING),
    ]);
    // A record this build can't answer from (recordAnswerable) is one the
    // boot refuses: refused here, without the boot.
    if (!stored || creation || this.pendingLifecycle || (!loaded && !recordAnswerable(stored)))
      throw linkUnavailable();
    const projectAccess =
      identity.principal === stored.owner
        ? null
        : await resolveProjectAccess(this.env, stored).catch(() => null);
    const admit = (metadata: PageHostRecord) => {
      const effective = { ...metadata, projectAccess };
      if (
        this.hiddenRefusal(identity, false, effective) ||
        this.deletedRefusal(identity, false, effective)
      )
        throw linkUnavailable();
      let access;
      try {
        access = new DocumentPolicy({ metadata: () => effective }).account(identity);
      } catch {
        throw linkUnavailable();
      }
      if (access.trashed && !access.canRestore) throw linkUnavailable();
      return effective;
    };
    let effective = admit(stored);
    let title, contentUpdatedAt;
    const projected = projectionPending === true ? null : storedTitleProjection(projection);
    if (loaded && this.handle) {
      title = this.handle.doc().title;
      contentUpdatedAt = this.contentActivity?.value ?? null;
    } else if (projected) {
      title = projected.title;
      contentUpdatedAt = acceptedTime(activity?.content_updated_at);
    } else {
      // An admitted reader whose title the record can't name. The startup
      // state is read now, not before the reads above: another request
      // (/api/sync and /api/saved skip the queue) may have started the boot,
      // or finished it, meanwhile. Start it, or wait for it, unless it
      // failed or the object is going away.
      if (this.startup.name === "failed" || this.startup.name === "abandoned")
        throw linkUnavailable();
      await this.documentReady();
      if (this.pendingLifecycle || !this.handle) throw linkUnavailable();
      effective = admit(loadedPageValue(this.policyMetadata ?? this.metadata, "metadata"));
      title = this.handle.doc().title;
      contentUpdatedAt = this.contentActivity?.value ?? null;
    }
    const answer = catalogAnswer(effective, identity, { title, contentUpdatedAt });
    return json({
      page_id: answer.page_id,
      title: answer.title,
      state: answer.state,
      role: answer.role,
      content_updated_at: answer.content_updated_at,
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
  async identify(request: Request) {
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
    if (identity.principal !== this.metadata?.owner) {
      const metadata = this.metadata;
      const observed = this.projectAccessState ?? PROJECT_ACCESS_EMPTY;
      const { snapshot, unavailable } = await this.resolveProjectAccessFor(identity, metadata);
      // An unfinished read is this caller's alone. Only a settled answer
      // replaces the snapshot every caller is decided against.
      if (
        metadata &&
        !unavailable &&
        metadata?.owner === this.metadata?.owner &&
        metadata?.pageId === this.metadata?.pageId
      ) {
        this.projectAccessState = projectAccessStep(
          this.projectAccessState ?? PROJECT_ACCESS_EMPTY,
          {
            observed,
            owner: metadata?.owner,
            snapshot,
          },
        );
        this.applyProjectAccessUpdate();
      }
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

  /** Lazily create this Page host's Project lease renewal runner. */
  ensureProjectLease() {
    return (this.projectLease ??= new ProjectLease({
      resolve: () => this.renewProjectLease(),
      onError: (error) => {
        if (!isMap(error) || error.code !== "project_policy_unavailable")
          logFailure(error, "project-lease");
      },
    }));
  }

  /** Earliest deadline among open browser sockets currently bounded by this
   * Page's cached Project access lease, or null when none are. */
  nextProjectLeaseDeadline() {
    const validUntil = this.projectAccess?.valid_until;
    if (!Number.isFinite(validUntil) || !this.plain) return null;
    let earliest = null;
    for (const conn of this.plain.host.connections()) {
      if (
        conn.trusted ||
        conn.closed ||
        conn.expiresAt === undefined ||
        conn.expiresAt !== validUntil
      )
        continue;
      if (
        admissionReason(
          leaseExpiryError(isMap(conn.identity) ? conn.identity : {}, conn.expiresAt),
        ) !== "project_lease_expired"
      )
        continue;
      earliest = earliest === null ? conn.expiresAt : Math.min(earliest, conn.expiresAt);
    }
    return earliest;
  }

  /** Re-evaluate open sockets after a settled Project access snapshot update,
   * extending unchanged Project leases and closing revoked sockets at once. */
  applyProjectAccessUpdate() {
    if (!this.plain) return;
    const { extended, closed } = this.runExtendLeases();
    if (extended > 0) this.persistHibernatedAttachments();
    if (closed > 0) {
      this.activity?.prune();
      this.broadcastProfiles();
    }
    const deadline = this.nextProjectLeaseDeadline();
    if (deadline !== null) this.ensureProjectLease().leaseBound(deadline);
    else if (this.projectLease && this.projectLease.state.name !== "idle")
      this.projectLease.socketsGone();
    if (extended > 0 || closed > 0 || deadline !== null) void this.scheduleNextAlarm();
  }

  /** Run `plain.extendLeases()` while suppressing per-socket `socketsGone()`
   * checks until the entire batch has updated, so closing one revoked socket
   * cannot disarm renewal for unchanged peers still earlier in the loop. */
  runExtendLeases() {
    this.extendingLeases = true;
    try {
      return loadedPageValue(this.plain, "sync host").extendLeases();
    } finally {
      this.extendingLeases = false;
    }
  }

  /** Refresh this Page's Project snapshot once for all open Project-bound
   * sockets. Throws on transient Project unavailability so existing socket
   * deadlines remain untouched and still fail closed at `valid_until`. */
  async renewProjectLease() {
    const metadata = this.metadata;
    if (!metadata) return null;
    const observed = this.projectAccessState ?? PROJECT_ACCESS_EMPTY;
    const snapshot = await resolveProjectAccess(this.env, metadata);
    if (metadata.owner === this.metadata?.owner && metadata.pageId === this.metadata?.pageId) {
      this.projectAccessState = projectAccessStep(this.projectAccessState ?? PROJECT_ACCESS_EMPTY, {
        observed,
        owner: metadata.owner,
        snapshot,
      });
    }
    if (!this.plain) return null;
    const { extended, closed } = this.runExtendLeases();
    if (extended > 0) this.persistHibernatedAttachments();
    if (closed > 0) {
      this.activity?.prune();
      this.broadcastProfiles();
    }
    const deadline = this.nextProjectLeaseDeadline();
    if (deadline === null && this.projectLease && this.projectLease.state.name !== "idle")
      this.projectLease.socketsGone();
    return deadline;
  }

  supportsHibernation() {
    return (
      typeof this.ctx?.acceptWebSocket === "function" &&
      typeof this.ctx?.getWebSockets === "function" &&
      typeof this.ctx?.storage?.setAlarm === "function"
    );
  }

  hasOpenSyncSockets() {
    return (
      (this.wires?.size ?? 0) > 0 ||
      (typeof this.ctx?.getWebSockets === "function" &&
        this.ctx.getWebSockets().some((ws) => ws.readyState === WebSocket.OPEN))
    );
  }

  isProjectBound(conn: PlainConnection) {
    const validUntil = this.projectAccess?.valid_until;
    return (
      typeof validUntil === "number" &&
      Number.isFinite(validUntil) &&
      conn.expiresAt === validUntil &&
      admissionReason(leaseExpiryError(conn.identity ?? {}, conn.expiresAt)) ===
        "project_lease_expired"
    );
  }

  persistSocketAttachment(entry?: HibernatedEntry) {
    if (!entry || entry.conn.closed) return;
    const fields = {
      senderId: entry.conn.senderId,
      started: entry.started,
      expiresAt: entry.conn.expiresAt,
      reauthAt: entry.reauthAt,
      projectBound: this.isProjectBound(entry.conn),
      joined: [...entry.joined],
      features: entry.conn.features,
      formats: entry.conn.formats,
      access: entry.conn.access,
      identity: entry.conn.identity,
      sessionCheck: entry.sessionCheck,
      usageState: entry.usageSession.state,
      pageId: this.metadata?.pageId,
    };
    let attachment = entry.joinedStored ? null : encodeSocketAttachment(fields);
    if (!attachment) {
      // The joined documents no longer fit: keep them in storage instead, so
      // the socket keeps hibernating and its subscriptions survive eviction.
      attachment = encodeSocketAttachment({ ...fields, joinedStored: true });
      if (attachment && !entry.joinedStored) {
        entry.joinedStored = true;
        this.storeSocketJoined(entry);
      }
    }
    if (!attachment) {
      // Even without its documents the attachment outgrew the 2 KiB cap: close
      // with a retryable code so the client reconnects cleanly instead of
      // drifting with stale deadlines after eviction.
      void entry.wire.disconnect(4503, "temporarily_unavailable");
      return;
    }
    try {
      entry.ws.serializeAttachment(attachment);
    } catch {
      /* Socket already closed or detached. */
    }
  }

  /** Write a version 2 socket's joined documents under `socketJoinedKey`. A
   * write that fails closes the socket with a retryable code: after eviction
   * the host could not restore its subscriptions. */
  storeSocketJoined(entry: HibernatedEntry) {
    const reconnect = () => void entry.wire.disconnect(4503, "temporarily_unavailable");
    if (this.storageRefusal()) return reconnect();
    this.ctx.storage.put(socketJoinedKey(entry.conn.senderId), [...entry.joined]).catch(reconnect);
  }

  persistHibernatedAttachments() {
    for (const entry of Array.from(this.hibernated.values())) this.persistSocketAttachment(entry);
  }

  recordSocketJoined(conn: PlainConnection, doc: import("../sync/host.ts").HostDocument) {
    const entry = this.hibernatedByConn.get(conn);
    if (!entry || !doc?.id || entry.joined.has(doc.id)) return;
    entry.joined.add(doc.id);
    if (entry.joinedStored) this.storeSocketJoined(entry);
    else this.persistSocketAttachment(entry);
  }

  /** Read CARD_DUE_KEY once. */
  async loadCardDue() {
    if (this.cardDueAt === undefined) {
      const stored = await this.ctx.storage.get<CardDue>(CARD_DUE_KEY);
      const tries = stored?.tries;
      this.cardDueTries = typeof tries === "number" && Number.isFinite(tries) ? tries : 0;
      this.cardDueAt ??=
        typeof stored?.at === "number" && Number.isFinite(stored.at) ? stored.at : null;
    }
    return this.cardDueAt;
  }

  /** Store the due card, `tries` boots already failed for it. */
  async storeCardDue(at: number, tries: number) {
    await this.ctx.storage.put(CARD_DUE_KEY, { at, tries } satisfies CardDue);
    this.cardDueAt = at;
    this.cardDueTries = tries;
    await this.scheduleNextAlarm();
  }

  /** From a live request: when content changed or the Page was created
   * since, make the JSON card due one content window from now, unless one
   * is due already. The Page's alarm writes it then (cardDuePass), with no
   * request or socket open. While one is, its content flush writes the card
   * first, and the alarm finds the hash unchanged. */
  async armCardDue(now = Date.now()) {
    if (!this.cardDueWanted || !this.pageCard) return;
    if (this.storageRefusal() || !this.supportsHibernation()) return;
    this.cardDueWanted = false;
    try {
      if ((await this.loadCardDue()) !== null) return;
      await this.storeCardDue(now + CONTENT_ACTIVITY_INTERVAL_MS, 0);
    } catch (error) {
      // Not armed: the next live request tries again.
      this.cardDueWanted = true;
      throw error;
    }
  }

  /** From the alarm: write the JSON card if it is due. A change after this
   * arms the next one. A Page that isn't active is skipped without a boot. A
   * boot that fails is tried again a window later, CARD_DUE_TRIES times in
   * all, so a Page that can't boot (a format this build doesn't read) isn't
   * woken on every alarm. */
  async cardDuePass(now: number) {
    const due = await this.loadCardDue();
    if (due === null || due > now) return;
    const tries = this.cardDueTries ?? 0;
    // Null before the delete, so an arm that runs meanwhile stores the next
    // card after it rather than finding this one still due.
    this.cardDueAt = null;
    try {
      await this.ctx.storage.delete(CARD_DUE_KEY);
    } catch (error) {
      // The record stays; hold it a window, so a failing store isn't
      // retried at once and the card isn't forgotten until eviction.
      this.cardDueAt ??= now + CONTENT_ACTIVITY_INTERVAL_MS;
      await this.scheduleNextAlarm();
      throw error;
    }
    if (this.metadata && pageState(this.metadata) !== "active") return;
    try {
      await this.documentReady();
    } catch (error) {
      if (tries + 1 < CARD_DUE_TRIES && this.cardDueAt === null)
        await this.storeCardDue(now + CONTENT_ACTIVITY_INTERVAL_MS, tries + 1).catch(() => {
          // Left wanted, so the next request arms it again.
          this.cardDueWanted = true;
        });
      throw error;
    }
    if (pageState(this.metadata) !== "active") return;
    this.pageCard?.request();
    this.pageCard?.pump();
  }

  async scheduleNextAlarm({ throwOnError = false } = {}) {
    if (!this.supportsHibernation() || this.storageRefusal()) return;
    // An evicted host reads its due card back first, so the alarm it armed
    // before eviction isn't deleted as having nothing to wake for.
    // A failed read keeps the cached time: scheduling stays best effort.
    if (this.pageCard !== null)
      await this.loadCardDue().catch((error) => logFailure(error, "page-card"));
    if (this.alarmRetryAt !== undefined) {
      await this.scheduleAlarmAt(this.nextAlarmDuringBackoff(this.alarmRetryAt), throwOnError);
      return;
    }
    const sockets = [];
    for (const entry of this.hibernated.values()) {
      if (entry.conn.closed) continue;
      sockets.push({
        closed: false,
        driver: entry.conn.identity?.driver,
        usageState: entry.usageSession.state,
        reauthAt: entry.reauthAt,
        expiresAt: entry.conn.expiresAt,
      });
    }
    const target = nextAlarmAt({
      sockets,
      projectLeaseState: this.projectLease?.state ?? null,
      cardDueAt: this.cardDueAt ?? null,
      now: Date.now(),
    });
    await this.scheduleAlarmAt(target, throwOnError);
  }

  async scheduleAlarmAt(target: number | null, throwOnError: boolean) {
    if (target === null) {
      if (this.scheduledAlarmAt !== null) {
        this.scheduledAlarmAt = null;
        try {
          await this.ctx.storage.deleteAlarm?.();
        } catch (error) {
          this.scheduledAlarmAt = undefined;
          if (throwOnError) throw error;
        }
      }
      return;
    }
    if (target !== this.scheduledAlarmAt) {
      this.scheduledAlarmAt = target;
      try {
        await this.ctx.storage.setAlarm(target);
      } catch (error) {
        this.scheduledAlarmAt = undefined;
        if (throwOnError) throw error;
      }
    }
  }

  /** Fill in `joined` for each version 2 attachment in `parsed` from its
   * `socketJoinedKey`, in place. A socket whose list is missing or malformed
   * is closed with a retryable code and dropped from `parsed`: its
   * subscriptions can't be restored. Then delete stored lists that no open
   * socket names, left by a close the host never saw. */
  async restoreStoredJoined(parsed: HibernatedAttach[]) {
    if (this.storageRefusal()) return;
    for (let i = parsed.length - 1; i >= 0; i--) {
      const { ws, att } = parsed[i];
      if (!att.joinedStored) continue;
      const joined = parseStoredJoined(
        await this.ctx.storage.get(socketJoinedKey(att.senderId)).catch(() => null),
      );
      if (joined) {
        att.joined = joined;
        continue;
      }
      parsed.splice(i, 1);
      try {
        ws.close(4503, "temporarily_unavailable");
      } catch {
        /* Already closed. */
      }
    }
    const stored = await this.ctx.storage
      .list({ prefix: SOCKET_JOINED_PREFIX })
      .catch(() => new Map<string, unknown>());
    const named = new Set(parsed.map(({ att }) => att.senderId));
    for (const entry of this.hibernated.values()) named.add(entry.conn.senderId);
    const orphans = [...stored.keys()].filter(
      (key) => !named.has(key.slice(SOCKET_JOINED_PREFIX.length)),
    );
    if (orphans.length) await this.ctx.storage.delete(orphans).catch(() => {});
  }

  /** Restore surviving hibernated WebSockets once per cold Durable Object wake. */
  ensureRehydrated() {
    if (this.rehydrated || typeof this.ctx?.getWebSockets !== "function") return Promise.resolve();
    if (this.rehydrating) return this.rehydrating;
    const run = (async () => {
      const sockets = this.ctx.getWebSockets();
      if (!sockets.length) {
        this.rehydrated = true;
        return;
      }
      // Preserve activity epoch across eviction and advance revision strictly
      // past any previously broadcast snapshot so open tabs keep accepting
      // agent progress and presence updates without reconnecting.
      if (!this.storageRefusal()) {
        const storedActivity = await this.ctx.storage
          .get<{ epoch: string; revision: number }>(ACTIVITY_EPOCH_KEY)
          .catch(() => null);
        if (storedActivity?.epoch) {
          const nextRevision = Math.max((storedActivity.revision ?? 0) + 1, Date.now());
          this.storedActivity = { epoch: storedActivity.epoch, revision: nextRevision };
          if (this.activity) {
            this.activity.epoch = storedActivity.epoch;
            this.activity.revision = nextRevision;
          }
          await this.ctx.storage.put(ACTIVITY_EPOCH_KEY, this.storedActivity).catch(() => {});
        }
      }
      const parsed = [];
      let needsProject = false;
      for (const ws of sockets) {
        if (ws.readyState !== WebSocket.OPEN || this.hibernated.has(ws)) continue;
        let raw = null;
        try {
          raw = ws.deserializeAttachment?.();
        } catch {
          raw = null;
        }
        const att = parseSocketAttachment(raw);
        if (!att) {
          try {
            ws.close(4503, "temporarily_unavailable");
          } catch {
            /* Already closed. */
          }
          continue;
        }
        if (att.projectBound || (this.metadata && att.identity.principal !== this.metadata.owner))
          needsProject = true;
        parsed.push({ ws, att });
      }
      await this.restoreStoredJoined(parsed);
      let projectFailed = false;
      if (needsProject && this.projectAccess === null && this.metadata) {
        const observed = this.projectAccessState ?? PROJECT_ACCESS_EMPTY;
        try {
          const snapshot = await resolveProjectAccess(this.env, this.metadata);
          this.projectAccessState = projectAccessStep(
            this.projectAccessState ?? PROJECT_ACCESS_EMPTY,
            { observed, owner: this.metadata.owner, snapshot },
          );
        } catch (error) {
          if (!isMap(error) || error.code !== "project_policy_unavailable") throw error;
          projectFailed = true;
        }
      }
      let restored = 0;
      for (const { ws, att } of parsed) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (projectFailed && att.projectBound) {
          try {
            ws.close(4503, "project_lease_expired");
          } catch {
            /* Already closed. */
          }
          continue;
        }
        this.attachHibernatedSocket({ ws, att, rehydrated: true });
        restored++;
      }
      if (this.plain && this.hibernated.size > 0) {
        const { extended, closed } = this.runExtendLeases();
        if (extended > 0) this.persistHibernatedAttachments();
        if (closed > 0) {
          this.activity?.prune();
          this.broadcastProfiles();
        }
      }
      // Broadcast the fresh activity snapshot (preserved epoch, higher
      // revision) so open tabs clear any expired pre-eviction progress.
      if (restored > 0 && this.hibernated.size > 0) this.broadcastActivity();
      const deadline = this.nextProjectLeaseDeadline();
      if (deadline !== null) this.ensureProjectLease().leaseBound(deadline);
      this.rehydrated = true;
      await this.scheduleNextAlarm();
    })();
    this.rehydrating = run;
    const clear = () => {
      if (this.rehydrating === run) this.rehydrating = null;
    };
    void run.then(clear, clear);
    return run;
  }

  /** Register a hibernatable OIDC WebSocket (freshly accepted or rehydrated on
   * cold wake) with PlainSync, usage tracking, and close cleanup. */
  attachHibernatedSocket({ ws, att, labels = {}, rehydrated = false }: HibernatedAttach) {
    const controller = hibernatingSocketTransport(ws, {
      onRejected: (reason) =>
        logAdmissionDenied(
          withAdmissionReason(
            Object.assign(new Error("Unsupported sync frame"), { status: 400 }),
            transportReason(reason),
          ),
          { stage: "native", identity: att.identity },
        ),
    });
    const conn = rehydrated
      ? loadedPageValue(this.plain, "sync host").rehydrate(controller.transport, {
          identity: att.identity,
          senderId: att.senderId,
          features: att.features,
          formats: att.formats,
          access: att.access,
          expiresAt: att.expiresAt,
          joined: att.joined,
        })
      : loadedPageValue(this.plain, "sync host").accept(ws, att.identity, {
          features: att.features,
          formats: att.formats,
          senderId: att.senderId,
          transport: controller.transport,
        });
    assertSocketIdentity(conn);
    const wire = {
      disconnect: async (code?: number, reason?: string) =>
        conn.transport.close(code ?? 1000, reason ?? "Disconnected"),
    };
    conn.wire = wire;
    const syncUsage = {
      surface: "browser-sync" as const,
      identity: att.identity,
      labels,
      pageId: this.metadata?.pageId ?? att.pageId,
    };
    const usageSession = new UsageSession({
      ...syncUsage,
      owner: this.metadata?.owner,
      env: this.env,
      ctx: this.ctx,
    });
    if (rehydrated) usageSession.state = restoredUsage(att.usageState);
    else usageSession.event("admit");
    const entry = {
      ws,
      wire,
      conn,
      controller,
      started: att.started,
      reauthAt: att.reauthAt,
      joined: new Set(att.joined ?? []),
      joinedStored: att.joinedStored === true,
      sessionCheck: att.sessionCheck,
      usageSession,
      syncUsage,
    };
    this.wires.add(wire);
    this.wirePrincipals.set(wire, att.identity.principal);
    this.hibernated.set(ws, entry);
    this.hibernatedByConn.set(conn, entry);
    conn.transport.onClose((detail) => {
      this.markHibernatedCloseRecorded(ws);
      usageSession.event("close");
      flushUsage(this.env, this.ctx);
      this.hibernated.delete(ws);
      this.hibernatedByConn.delete(conn);
      if (entry.joinedStored && !this.storageRefusal())
        void this.ctx.storage.delete(socketJoinedKey(conn.senderId)).catch(() => {});
      this.wires.delete(wire);
      this.wirePrincipals.delete(wire);
      if (
        !this.extendingLeases &&
        this.projectLease &&
        this.projectLease.state.name !== "idle" &&
        this.nextProjectLeaseDeadline() === null
      )
        this.projectLease.socketsGone();
      this.activity?.prune();
      this.broadcastProfiles();
      const closeCode =
        !detail?.peer &&
        typeof detail?.code === "number" &&
        Number.isSafeInteger(detail.code) &&
        detail.code >= 1000 &&
        detail.code <= 4999
          ? detail.code
          : undefined;
      const closeReason = syncCloseReason(detail);
      logUsage(
        {
          action: "sync.close",
          ...syncUsage,
          latencyMs: Date.now() - entry.started,
          ...(closeCode !== undefined && { closeCode }),
          ...(closeReason && { closeReason, outcome: closeReason }),
        },
        this.env,
      );
      if (!this.sweepingAlarmDeadlines) void this.scheduleNextAlarm();
    });
    return entry;
  }

  async webSocketMessage(ws: WorkerSocket, message: string | ArrayBuffer) {
    await this.ready;
    await this.documentReady();
    await this.ensureRehydrated();
    const entry = this.hibernated.get(ws);
    if (!entry) {
      try {
        ws.close(4503, "temporarily_unavailable");
      } catch {
        /* Already closed. */
      }
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    const frame = entry.controller.deliverMessage(message);
    this.contentActivity?.pump();
    this.searchPush?.pump();
    // Starts a pass that waits from before this frame: a retry that is due,
    // or a request no live request has pumped. The pass this frame's own
    // comment asks for starts after the frame settles, below.
    this.commentInbox?.pump();
    flushUsage(this.env, this.ctx);
    await this.scheduleNextAlarm();
    await this.pumpAfterSyncFrame(frame);
    // The frame's change was observed once it settled, above.
    await this.armCardDue().catch((error) => logFailure(error, "page-card"));
  }

  /** A hibernated socket has no resident serve loop. Its change listener
   * records work when the sync host applies the queued frame. Start that
   * work on the live message handler after the document queue settles. */
  async pumpAfterSyncFrame(frame?: import("../sync/wire.ts").WireFrame) {
    if (frame?.t !== "sync") return;
    const content = this.metadata?.documentId;
    if (this.contentActivity && content && frame.doc === treeOf(content)) {
      await loadedPageValue(this.plain, "sync host").settled(content);
      this.contentActivity?.pump();
      return;
    }
    if (!this.commentInbox || !this.commentsUuid) return;
    const comments = commentsDocumentId(this.commentsUuid);
    if (frame.doc !== treeOf(comments)) return;
    await loadedPageValue(this.plain, "sync host").settled(comments);
    this.commentInbox?.pump();
  }

  markHibernatedCloseRecorded(ws: WorkerSocket) {
    (this.recordedHibernatedCloses ??= new WeakSet()).add(ws);
    try {
      ws.serializeAttachment(null);
    } catch {
      /* The socket is already detached. */
    }
  }

  async webSocketClose(ws: WorkerSocket, code: number, reason: string) {
    await this.ready;
    const entry = this.hibernated.get(ws);
    if (entry) {
      entry.controller.deliverClose(code, reason);
      return;
    }
    if (this.recordedHibernatedCloses?.has(ws)) return;
    let att = null;
    try {
      att = parseSocketAttachment(ws.deserializeAttachment?.());
    } catch {
      /* The socket is already detached. */
    }
    if (att) this.recordUnattachedSocketClose(ws, att, Date.now(), "client_close");
    if (!this.hasOpenSyncSockets()) {
      this.scheduledAlarmAt = undefined;
      await this.scheduleNextAlarm();
    }
  }

  recordUnattachedSocketClose(
    ws: WorkerSocket,
    att: Attachment,
    at: number,
    closeReason: string,
    closeCode?: number,
  ) {
    if (this.recordedHibernatedCloses?.has(ws)) return;
    this.markHibernatedCloseRecorded(ws);
    const syncUsage = {
      surface: "browser-sync",
      identity: att.identity,
      labels: {},
      pageId: this.metadata?.pageId ?? att.pageId,
    };
    const usageSession = new UsageSession({
      ...syncUsage,
      owner: this.metadata?.owner,
      env: this.env,
      ctx: this.ctx,
      now: () => at,
    });
    usageSession.state = restoredUsage(att.usageState);
    usageSession.event("close");
    logUsage(
      {
        action: "sync.close",
        ...syncUsage,
        latencyMs: at - att.started,
        closeCode,
        closeReason,
        outcome: closeReason,
        now: new Date(at),
      },
      this.env,
    );
    flushUsage(this.env, this.ctx);
  }

  async webSocketError(ws: WorkerSocket) {
    await this.ready;
    if (!this.rehydrated && this.hibernated.size === 0 && this.ctx.getWebSockets?.().length === 0) {
      this.scheduledAlarmAt = undefined;
      await this.scheduleNextAlarm();
      return;
    }
    await this.documentReady();
    await this.ensureRehydrated();
    this.hibernated.get(ws)?.controller.deliverError();
  }

  /** During backoff only authorization deadlines may wake the host before the retry. */
  nextAlarmDuringBackoff(retryAt: number, closeBy?: number) {
    const now = Date.now();
    let nextAt = retryAt;
    const due = (reauthAt = Infinity, expiresAt = Infinity) => {
      const deadline = Math.min(reauthAt, expiresAt);
      if (closeBy !== undefined && deadline <= closeBy) return true;
      nextAt = Math.min(nextAt, deadline);
      return false;
    };
    for (const entry of this.hibernated.values()) {
      if (
        !entry.conn.closed &&
        entry.ws.readyState === WebSocket.OPEN &&
        due(entry.reauthAt, entry.conn.expiresAt)
      ) {
        void entry.wire.disconnect(4503, "temporarily_unavailable");
      }
    }
    // A cold object has not restored its sockets. Use the persisted deadlines
    // without rehydrating (which would resume sync without a valid keyring).
    for (const ws of this.ctx.getWebSockets?.() ?? []) {
      if (ws.readyState !== WebSocket.OPEN || this.hibernated.has(ws)) continue;
      let attachment = null;
      try {
        attachment = parseSocketAttachment(ws.deserializeAttachment?.());
      } catch {
        // An unreadable attachment cannot establish an authorization deadline.
      }
      if (attachment ? !due(attachment.reauthAt, attachment.expiresAt) : closeBy === undefined)
        continue;
      if (attachment)
        this.recordUnattachedSocketClose(ws, attachment, now, "temporarily_unavailable", 4503);
      try {
        ws.close(4503, "temporarily_unavailable");
      } catch {
        /* Already closed. */
      }
    }
    if (typeof this.cardDueAt === "number") nextAt = Math.min(nextAt, this.cardDueAt);
    return Math.max(now, nextAt);
  }

  sweepAlarmDeadlines(retryAt: number, closeBy: number) {
    this.sweepingAlarmDeadlines = true;
    try {
      return this.nextAlarmDuringBackoff(retryAt, closeBy);
    } finally {
      this.sweepingAlarmDeadlines = false;
    }
  }

  /** Unified Durable Object alarm driving dwell ticks (`page.read`/`page.visit`),
   * Project safety-net lease renewal, periodic 60 s OIDC and organization
   * membership re-checks, and fail-closed expiry without resident timers. */
  async alarm() {
    this.scheduledAlarmAt = undefined;
    await this.ready;
    // Before the socket work and its backoff: a due card needs neither.
    try {
      await this.cardDuePass(Date.now());
    } catch (error) {
      logFailure(error, "page-card");
    }
    if (this.alarmRetryAt !== undefined) {
      const now = Date.now();
      if (now < this.alarmRetryAt) {
        await this.scheduleAlarmAt(this.sweepAlarmDeadlines(this.alarmRetryAt, now), true);
        return;
      }
      await this.ctx.storage.delete(PAGE_ALARM_BACKOFF_KEY);
      this.alarmRetryAt = undefined;
    }
    if (!this.hasOpenSyncSockets()) {
      this.alarmFailures = 0;
      return;
    }
    try {
      this.env = await withPagesSecrets(this.env);
      await this.alarmPass();
      this.alarmFailures = 0;
    } catch (error) {
      logFailure(error, "page-alarm");
      // Only this alarm checks the open sockets' leases and sessions, and the
      // runtime stops retrying a failing one after a few tries. Arm the next
      // try here, backing off, for as long as sockets stay open. If arming
      // fails too, throw, so the runtime's own retries are left.
      const failures = (this.alarmFailures ?? 0) + 1;
      this.alarmFailures = failures;
      const retryAt = Date.now() + alarmRetryDelay(failures);
      this.alarmRetryAt = retryAt;
      if (error instanceof PagesSecretsError) this.sweepAlarmDeadlines(retryAt, retryAt);
      this.scheduledAlarmAt = retryAt;
      try {
        await this.ctx.storage.transaction(async (txn) => {
          await txn.put(PAGE_ALARM_BACKOFF_KEY, { at: retryAt, failures });
          await txn.setAlarm(retryAt);
        });
      } catch {
        this.scheduledAlarmAt = undefined;
        this.alarmRetryAt = undefined;
        throw error;
      }
    }
  }

  /** One alarm's work, in order: dwell ticks, Project lease renewal, session
   * and organization re-checks, expiry, then the next wake. */
  async alarmPass() {
    await this.documentReady();
    await this.ensureRehydrated();
    const now = Date.now();

    // 1. Browser dwell ticks (30 s `page.read` / `page.visit`, then daily).
    for (const entry of Array.from(this.hibernated.values())) {
      if (entry.conn.closed) continue;
      if (
        entry.conn.identity?.driver === "Browser" &&
        entry.usageSession.state.name === "open" &&
        entry.usageSession.state.nextAt <= now
      ) {
        entry.usageSession.event("tick");
        this.persistSocketAttachment(entry);
      }
    }
    flushUsage(this.env, this.ctx);

    // 2. Project safety-net lease renewal (one shared lookup for all sockets).
    if (
      this.projectLease &&
      this.projectLease.state.name === "armed" &&
      this.projectLease.state.at <= now
    ) {
      await this.projectLease.tick(now);
      this.persistHibernatedAttachments();
    }

    // 3. Periodic 60 s OIDC session and organization membership re-checks
    // (deduplicated per session lookup + origin and per principal).
    type CheckedSession = Awaited<ReturnType<typeof revalidateOidcSession>>;
    const oidcChecks = new Map<
      string,
      Promise<{ ok: true; result: CheckedSession } | { ok: false; error: unknown }>
    >();
    const orgChecks = new Map<string, ReturnType<typeof organizationLeases>>();
    for (const entry of Array.from(this.hibernated.values())) {
      if (
        entry.conn.closed ||
        entry.reauthAt === undefined ||
        !Number.isFinite(entry.reauthAt) ||
        entry.reauthAt > now
      )
        continue;
      const first = entry.sessionCheck.entries[0];
      const key = `${first.kid}:${first.id}:${entry.sessionCheck.origin}`;
      if (!oidcChecks.has(key))
        oidcChecks.set(
          key,
          revalidateOidcSession(entry.sessionCheck, this.env, now).then(
            (result) => ({ ok: true as const, result }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
        );
      const outcome = await loadedPageValue(oidcChecks.get(key), "OIDC session check");
      if (entry.conn.closed) continue;
      if (!outcome.ok) {
        void entry.wire.disconnect(admissionCloseCode(outcome.error), admissionCode(outcome.error));
        continue;
      }
      const checked = outcome.result;
      if (
        checked.principal !== entry.conn.identity.principal ||
        checked.canWrite !== entry.conn.identity.canWrite
      ) {
        const denied = new PermissionDenied("Credential changed");
        void entry.wire.disconnect(admissionCloseCode(denied), admissionCode(denied));
        continue;
      }
      // Refresh organization leases from D1 so directory removals close
      // hibernated sockets within the same 60 s alarm window.
      const orgKey = `${entry.conn.identity.principal}:${checked.expiresAt}`;
      if (!orgChecks.has(orgKey)) {
        const baseIdentity = {
          ...entry.conn.identity,
          canWrite: checked.canWrite,
          expiresAt: checked.expiresAt,
        };
        orgChecks.set(orgKey, organizationLeases(this.env, baseIdentity, now));
      }
      let nextOrgs;
      try {
        nextOrgs = await loadedPageValue(orgChecks.get(orgKey), "organization lease check");
      } catch (error) {
        if (!entry.conn.closed)
          void entry.wire.disconnect(admissionCloseCode(error), admissionCode(error));
        continue;
      }
      if (entry.conn.closed) continue;
      const nextIdentity = Object.freeze({
        ...entry.conn.identity,
        expiresAt: checked.expiresAt,
        organizations: nextOrgs.length ? Object.freeze(nextOrgs) : undefined,
      });
      if (!loadedPageValue(this.plain, "sync host").refreshIdentity(entry.conn, nextIdentity))
        continue;
      entry.reauthAt = now + OIDC_REAUTH_MS;
      this.persistSocketAttachment(entry);
    }

    // 4. Fail-closed expiry enforcement for every open hibernated socket.
    const checkAt = Date.now();
    for (const entry of Array.from(this.hibernated.values())) {
      if (entry.conn.closed) continue;
      if (
        typeof entry.conn.expiresAt === "number" &&
        Number.isFinite(entry.conn.expiresAt) &&
        entry.conn.expiresAt <= checkAt
      ) {
        const error = leaseExpiryError(entry.conn.identity, entry.conn.expiresAt);
        void entry.wire.disconnect(admissionCloseCode(error), admissionCloseReason(error));
      }
    }

    // 5. Schedule the next earliest alarm; propagate write failures so the
    // runtime retries the alarm instead of silently stopping maintenance.
    await this.scheduleNextAlarm({ throwOnError: true });
  }

  /** Resolve the Project access for `identity` on `metadata` and record it
   * for this request: `{ owner, pageId, snapshot, unavailable }`, where
   * `unavailable` means the Project could not be read and `snapshot` is null. */
  async resolveProjectAccessFor(
    identity: object,
    metadata: Parameters<typeof resolveProjectAccess>[1],
  ) {
    let snapshot = null;
    let unavailable = false;
    try {
      snapshot = await resolveProjectAccess(this.env, metadata);
    } catch (error) {
      if (!isMap(error) || error.code !== "project_policy_unavailable")
        logFailure(error, "project-access");
      unavailable = true;
    }
    const resolved = { owner: metadata?.owner, pageId: metadata?.pageId, snapshot, unavailable };
    this.resolvedProjectAccess.set(identity, resolved);
    return resolved;
  }

  /** Whether a refusal for `identity` should say to try again: this request
   * could not read the Page's Project, and the last Project snapshot this
   * host settled, expired or not, admits the caller. Anyone else is refused
   * as for a missing Page, so an outage reveals nothing to a stranger. A
   * host with no settled snapshot (a cold one) refuses everyone that way. */
  projectUnavailable(identity?: object | null) {
    if (!identity || this.resolvedProjectAccess.get(identity)?.unavailable !== true) return false;
    const known = this.projectAccessState?.snapshot;
    if (!known) return false;
    const metadata = this.policyMetadata ?? this.metadata;
    return pageAccess({ ...metadata, projectAccess: { ...known, valid_until: Infinity } }, identity)
      .canRead;
  }

  get projectAccess() {
    return this.projectAccessState?.snapshot ?? null;
  }

  /** The record the policy enforces for `identity`: the host record with the
   * Project snapshot that caller is decided against. */
  enforcedMetadata(identity?: Partial<CompactIdentity> | null) {
    const metadata = {
      ...(this.policyMetadata ?? this.metadata),
      projectAccess: this.projectAccessForCaller(identity),
    };
    return this.recoveryBlocked ? { ...metadata, recoveryBlocked: true } : metadata;
  }

  /** The Project snapshot `identity` is decided against. A caller whose own
   * read of the Project did not finish gets none: the shared snapshot was
   * settled for other callers and may predate this caller's removal. */
  projectAccessForCaller(identity?: object | null) {
    return identity && this.resolvedProjectAccess.get(identity)?.unavailable === true
      ? null
      : this.projectAccess;
  }

  /** The Project access resolved for each identity, keyed by that identity:
   * `{ owner, pageId, snapshot, unavailable }`, the raw answer of
   * resolveProjectAccess for that owner and Page (null when it failed or
   * settled outside a Project), before projectAccessStep weighs it. Only the
   * request that holds the identity can look it up, and the entry goes with
   * the identity. */
  get resolvedProjectAccess() {
    return (this.projectAccessResolutions ??= new WeakMap());
  }

  /** The Project access for `identity` on `metadata`: what `identify`
   * resolved for it in this request when that was for the same owner and
   * Page (resolveProjectAccess reads nothing else of the record), otherwise
   * a new resolution. A failed resolution is null either way. */
  async projectAccessFor(identity: object, metadata: Parameters<typeof resolveProjectAccess>[1]) {
    const resolved = this.resolvedProjectAccess.get(identity);
    if (resolved && resolved.owner === metadata?.owner && resolved.pageId === metadata?.pageId)
      return resolved.snapshot;
    return (await this.resolveProjectAccessFor(identity, metadata)).snapshot;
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
    try {
      await recoverDocumentMutations(this.ctx.storage, this.handle, () => this.flush());
    } catch (error) {
      if (isHistoryCapacityError(error)) {
        // Capacity is checked on a clone before any pending edit reaches the
        // serving handle. Preserve accepted history and the unresolved intent.
        this.recoveryBlocked = {
          code: "page_recovery_blocked",
          pending: true,
          message:
            "A pending edit exceeds this Page's history capacity. Accepted content is available read-only.",
        };
      } else throw error;
    }
    await this.loadComments();
    await this.sourcesEvent({ type: "boot", recorded: recordNamesSources(this.metadata) });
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
      if (!opened && doc && doc.revision === undefined && this.pageEditable())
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
          threads: inboxThreads(comments),
          heads: A.getHeads(comments),
        };
      },
      metadata: () => this.metadata ?? null,
      heads: () => (this.commentsHandle ? A.getHeads(this.commentsHandle.doc()) : null),
      send: (principal, path, body) =>
        this.catalogSend(principal, path, body, {
          timeoutMs: commentInboxBounds.timeoutMs,
          label: "Comment inbox push",
        }),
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
   * under searchPushBounds.timeoutMs. */
  searchSend(principal: string, path: string, body: unknown) {
    return this.catalogSend(principal, path, body, {
      timeoutMs: searchPushBounds.timeoutMs,
      label: "Search push",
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
    await recoverDocumentMutations(
      this.ctx.storage,
      this.commentsHandle,
      () => this.flush(),
      COMMENTS_DOC,
    );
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
          if (this.pageEditable())
            await recoverDocumentMutations(
              this.ctx.storage,
              this.sourcesHandle,
              () => this.flush(),
              SOURCES_DOC,
            );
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
          if (this.pageEditable())
            await recoverDocumentMutations(
              this.ctx.storage,
              entry.handle,
              () => this.flush(),
              keyedDoc(VIEW_MODULE, viewId),
            );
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
        if (hostMessages && conn.ephemeral !== false) {
          this.broadcastProfiles();
          this.broadcastActivity();
          this.broadcastActorSnapshot();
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
    await this.applyLifecycle(this.metadata ? CREATION_REPLAY : CREATION_COMMIT, { intent });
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
    // view or its organization grant.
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
    const projections = recipients.map((principal) =>
      withTimeout(
        this.env.CATALOGS.getByName(principal).fetch(
          new Request("https://pages.internal/internal/projection", {
            method: "POST",
            body: JSON.stringify({
              page_id: loadedPageValue(this.metadata, "metadata").pageId,
              title,
              observed_at: observedAt,
              ...(keepTime && { keep_time: true }),
              ...(contentUpdatedAt && { content_updated_at: contentUpdatedAt }),
              shared: principal !== loadedPageValue(this.metadata, "metadata").owner,
            }),
          }),
        ),
        serialQueueBounds.projectionMs,
        "Catalog projection timed out",
      ),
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
          }).catch((error) => {
            logFailure(error, "catalog-index-report");
            if (reader && readers.get(reader.principal) === contentUpdatedAt)
              readers.delete(reader.principal);
          }),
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
      send: (principal, path, body) =>
        this.catalogSend(principal, path, body, {
          timeoutMs: commentInboxBounds.timeoutMs,
          label: "Comment inbox push",
        }),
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

  async fetch(request: Request) {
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
    const next = this.tail.then(() => this.run(request, prepared, secrets));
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

  /** Reject a render route before it may queue or boot documents: the
   * feature is off on this deployment, or its capability (the link on the
   * exchange, a session on the reads) doesn't open for this Page now. The
   * admitted request repeats verification and checks the OAuth grant and the
   * Page's access (render-links.ts). */
  async screenRender(request: Request) {
    try {
      if (!renderLinksEnabled(this.env)) throw renderUnavailable();
      await this.ready;
      const at = { pageId: this.metadata?.pageId, now: Date.now() };
      if (new URL(request.url).pathname === RENDER_SESSION_PATH) {
        if (
          !(await screenRenderLink(this.ctx.storage, request.headers.get(RENDER_LINK_HEADER), at))
        )
          throw renderLinkRefusal();
      } else if (
        !(await screenRenderSession(this.ctx.storage, renderSessionCandidates(request), at))
      )
        throw renderSessionRefusal();
    } catch (error) {
      return errorResponse(error, "page");
    }
    return new URL(request.url).pathname === RENDER_SYNC_PATH
      ? this.run(request).then(finishPageRequest)
      : this.enqueue(request);
  }

  /**
   * A render route, after admission has checked the minter's read access
   * (render-links.ts). Each reads an active Page only. The exchange consumes
   * the link and answers the session token to the gateway, which sets it as
   * a cookie. Connect answers what a render page needs to read the Page and
   * its views and sources, and nothing about who minted the link: no
   * identity, role or grant, no comments document, profiles, activity or
   * presence, and no write access. It records no member name and caches no
   * title. The asset route authorizes a read of the Page's asset bytes. The
   * socket is a viewer's socket on the render terms (renderSocketTerms).
   */
  async render(request: Request, identity: PageIdentity) {
    if (pageState(this.metadata) !== "active")
      throw new HttpError(410, "Page is in Trash", "page_trashed");
    const metadata = loadedPageValue(this.metadata, "metadata");
    const policy = loadedPageValue(this.policy, "access policy");
    policy.account(identity, false);
    const path = new URL(request.url).pathname;
    if (path === RENDER_SYNC_PATH)
      return this.connect(request, identity, this.renderSocketTerms(request));
    if (path === RENDER_SESSION_PATH) {
      const claims = await screenRenderLink(
        this.ctx.storage,
        request.headers.get(RENDER_LINK_HEADER),
        { pageId: metadata.pageId, now: Date.now() },
      );
      if (!claims) throw renderLinkRefusal();
      const { session, expires_at } = await exchangeRenderLink(
        this.ctx.storage,
        claims,
        metadata.owner,
      );
      logUsage(
        {
          action: "render.open",
          surface: "browser-sync",
          identity,
          pageId: metadata.pageId,
          outcome: "ok",
        },
        this.env,
      );
      return json({ page_id: metadata.pageId, session, expires_at });
    }
    const args = await pageArguments(request);
    if (args.page_id !== metadata.pageId) throw new HttpError(400, "Invalid render reference");
    if (path === RENDER_ASSET_PATH) {
      if (!validAssetId(args.asset_id)) throw new HttpError(400, "Invalid render reference");
      return json({ page_id: metadata.pageId });
    }
    return json({
      page_id: metadata.pageId,
      documentId: metadata.documentId,
      documents: pageDocuments(
        loadedPageValue(recordDocumentFormats(metadata), "document formats"),
        metadata.documentId,
        undefined,
        this.sourcesView()
          ? derivedDocumentId(loadedPageValue(this.sourcesUuid, "sources UUID"))
          : undefined,
        this.viewDocumentIds(),
      ),
      recordStorage: "automerge",
      serverSenderId: this.serverSenderId,
      canWrite: false,
      access: { canRead: true, canWrite: false, canComment: false },
    });
  }

  /**
   * A render socket reads the Page and its sources and views and never its
   * comments, writes nothing, takes no part in presence, and renews against
   * its session capability: the hop's own header, verified again with its
   * OAuth grant, never authenticate(). The rebuilt identity's leases are
   * derived again, so the socket ends at the capability's `exp` at the
   * latest.
   */
  renderSocketTerms(request: Request): SocketTerms {
    // Renewal accepts the admitted session and no other. The pin is its
    // `jti`, which is exact: the session carries its link's id, the host
    // signs one session per link (the consumed id refuses a second exchange),
    // and the signature binds the id to that session's `exp`. Another valid
    // cookie on the request carries another id and never counts.
    const jti = this.renderSessionPins.get(request);
    if (jti === undefined) throw renderSessionRefusal();
    return {
      requiredTypes: [PAGE_MODULE.type],
      readableKinds: RENDER_READABLE_KINDS,
      readOnly: true,
      ephemeral: false,
      renew: async () =>
        withDomainAccess(
          renderIdentity(
            await verifyRenderSession(
              this.ctx.storage,
              renderSessionCandidates(request),
              this.metadata?.pageId,
              (grant) => oauthGrantActive(this.env, grant),
              Date.now(),
              jti,
            ),
          ),
          this.env,
        ),
    };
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

  /** A one-time render link to this Page, or to one saved view when `viewId`
   * is set (render-links.ts issueRenderLink). */
  mintRenderLink(identity: PageIdentity, viewId: string | undefined) {
    return issueRenderLink(this.ctx.storage, {
      pageId: loadedPageValue(this.metadata, "metadata").pageId,
      viewId,
      identity,
      origin: pagesPublicOrigin({
        NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
          this.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
          "public origin",
        ),
      }),
    });
  }

  /** Mint a one-time preview link for a saved view after the write commits
   * (render-links.ts). Runs outside the persisted receipt so every retry gets
   * a fresh link, and swallows minting failures so a committed write still
   * reports success. */
  async viewPreview(identity: PageIdentity, viewId: string) {
    try {
      return await this.mintRenderLink(identity, viewId);
    } catch (error) {
      logFailure(error, "render-preview");
      return undefined;
    }
  }

  /**
   * `read_page` with `render: "link"`: a render link to the whole Page, or to
   * one saved view when `view_id` is set. Nothing else mints one from a read,
   * so ordinary reads mint nothing. The agent asked for the link, so each
   * condition under which `set_view` leaves out its preview is a refusal here.
   * It stores nothing, so a repeat makes another link. It records no member
   * name and publishes no presence: a browser reads the link later.
   */
  async renderLink(identity: PageIdentity, args: Record<string, unknown>) {
    if (!renderLinksEnabled(this.env)) throw renderUnavailable();
    if (args.render === "image") throw renderUnavailable(true);
    if (args.render !== "link")
      throw new HttpError(400, 'render takes "link"', "invalid_arguments");
    if (Object.keys(args).some((key) => !["page_id", "view_id", "render"].includes(key)))
      throw new HttpError(
        400,
        "With render, read_page takes page_id and an optional view_id only",
        "invalid_read_selector",
      );
    if (!canIssueRenderLink(identity)) throw renderLinkIneligible();
    if (pageState(this.metadata) !== "active")
      throw new HttpError(410, "Page is in Trash", "page_trashed");
    const viewId = args.view_id;
    if (viewId !== undefined) requireView(this.viewReads(), viewId);
    const link = await this.mintRenderLink(identity, viewId as string | undefined);
    return {
      kind: "render_link",
      page_id: loadedPageValue(this.metadata, "metadata").pageId,
      ...link,
    };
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

  async run(
    request: Request,
    prepared?: PreparedAccess,
    secrets?: () => Promise<HostEnv>,
  ): Promise<Response | AfterQueue<Response>> {
    this.env = await (secrets?.() ?? withPagesSecrets(this.env));
    const url = new URL(request.url);
    const admissionRoute = ADMISSION_ROUTES.includes(url.pathname);
    let admissionIdentity: PageIdentity | undefined;
    try {
      await this.ready;
      // A link preview's check (link-previews.ts) never reaches the code
      // below: it records no usage, claims no invitation, writes no
      // projection or Catalog entry, and boots only for a reader it admitted.
      if (url.pathname === LINK_PREVIEW_PATH) return await this.linkPreviewResponse(request);
      if ([PREVIEW_READ, PREVIEW_MANAGE].includes(url.pathname))
        return await publicationHost(this, request);
      if (url.pathname === "/internal/project-access-changed") {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        // With no open sync sockets, future HTTP requests already fetch fresh
        // Project policy on admission; keep the last settled snapshot intact
        // so `projectUnavailable` still distinguishes known members during an outage.
        if (!this.hasOpenSyncSockets()) return new Response(null, { status: 204 });
        await this.documentReady();
        await this.ensureRehydrated();
        try {
          const deadline = await this.renewProjectLease();
          if (deadline !== null) this.ensureProjectLease().leaseBound(deadline);
        } catch (error) {
          if (!isMap(error) || error.code !== "project_policy_unavailable") throw error;
        }
        await this.scheduleNextAlarm();
        return new Response(null, { status: 204 });
      }
      if (url.pathname === BLOCK_STATS_ROUTE) {
        // The block stats backfill (block-stats.ts) asks from the cron. It
        // runs outside the admission queue and writes only its D1 row.
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
        if (!blockStatsEnabled(this.env)) throw new HttpError(404, "Not found");
        if (!this.metadata || pageState(this.metadata) !== "active")
          return json({ outcome: "unavailable", state: pageState(this.metadata) });
        await this.documentReady();
        await this.ensureRehydrated();
        if (!this.handle) return json({ outcome: "unavailable", state: "active" });
        await this.reportBlockStats();
        return json({ outcome: "written", state: "active" });
      }
      if (url.pathname === "/internal/search-sync") {
        // A pass can take seconds, so it runs outside the admission queue.
        if (!searchIndexEnabled(this.env)) throw new HttpError(404, "Not found");
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const body = await searchSyncBody(request);
        // The answer's `state` tells a sweeping Catalog whether the Page is
        // gone for good. A missing or deleted Page opens no document, so
        // these answers come from the record alone, before documentReady.
        if (!this.metadata)
          return json({ outcome: "unavailable", recipient: false, state: "missing" });
        if (pageState(this.metadata) === "deleted") {
          // A deletion the lifecycle has not finished sends its own
          // removals (retireIndex). Otherwise every reader the record still
          // names gets its removal now; a reader that does not answer stays
          // in the record for the next ask.
          if (!this.pendingLifecycle && this.env.CATALOGS)
            try {
              await this.removeFromSearchIndexes();
            } catch (error) {
              logFailure(error, "search-remove");
            }
          return json({ outcome: "unavailable", recipient: false, state: "deleted" });
        }
        await this.documentReady();
        await this.ensureRehydrated();
        // A Catalog's backfill names itself (`recipient`): the pass pushes
        // to it whatever this host's record says it holds, and the answer
        // says whether it is a recipient, so a Catalog that is not stops
        // asking. A host with no writer (its documents are not open, or the
        // handle has no event API) still answers who the recipients are, so
        // a sweeping Catalog never tombstones a real reader's row.
        const recipient = () =>
          body.recipient !== undefined &&
          searchRecipients(this.metadata).some(({ principal }) => principal === body.recipient);
        if (!this.searchPush)
          return json({
            outcome: "unavailable",
            recipient: recipient(),
            state: pageState(this.metadata),
          });
        const outcome = await this.searchPush.sync({ refresh: body.recipient });
        return json({ outcome, recipient: recipient(), state: pageState(this.metadata) });
      }
      // A shared-Page check of a host that hasn't booted answers from its
      // record when it can (page-startup.ts).
      if (url.pathname === "/internal/catalog") {
        const answer = await this.catalogFromRecord(request);
        if (answer) return answer;
      }
      await this.documentReady();
      await this.ensureRehydrated();
      // This request is live: content effects deferred from the repository's
      // loop, or a coalesced time whose timer never fired, run now, and so
      // does a search push pass that is queued or due for its retry.
      this.contentActivity?.pump();
      this.searchPush?.pump();
      this.commentInbox?.pump();
      flushUsage(this.env, this.ctx);
      // Both an owner retry and Catalog reconciliation can be the next request
      // after a member Catalog refused delivery. Retry the current observation
      // without disturbing a newer transition or sending a settled title.
      if (
        (url.pathname === "/internal/restore" || url.pathname === "/internal/lifecycle-state") &&
        !this.pendingLifecycle &&
        pageState(this.metadata) === "active" &&
        this.titleProjection?.name === "pending"
      )
        await this.deliverTitleProjection();
      // Host-only routes for the owner's Catalog. The gateway never forwards
      // /internal/* paths, so only the host namespace reaches them.
      if (url.pathname === "/internal/lifecycle-state") {
        // Report only settled state: a pending transition completes first, or
        // the Catalog keeps counting the slot while this answers 503.
        if (this.pendingLifecycle) {
          try {
            await this.settleLifecycle();
          } catch (error) {
            logFailure(error, "lifecycle-state");
            const failed = pageLifecycle.step(this.lifecycleState(), { type: "commitFailed" });
            return this.lifecycleReply(failed.response);
          }
        }
        return json(this.metadata ? this.lifecycleCurrent() : { state: "missing" });
      }
      if (url.pathname === "/internal/tombstone") {
        // A pending trash or restore would otherwise rewrite its record over
        // the tombstone when it settles.
        if (this.pendingLifecycle) await this.settleLifecycle();
        return await this.acceptTombstone();
      }
      if (url.pathname === "/internal/content-target") {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw spaceNotFound();
        const args = await pageArguments(request);
        if (
          !this.metadata ||
          this.metadata.pageId !== args.page_id ||
          this.metadata.owner !== args.owner ||
          pageState(this.metadata) !== "active" ||
          this.pendingLifecycle
        )
          throw spaceNotFound();
        await this.ctx.storage.sync();
        return json({ page_id: this.metadata.pageId });
      }
      const identity = prepared?.identity ?? (await this.identify(request));
      admissionIdentity = identity;
      // An ambiguous storage failure retains the exact proposed ACL/receipt.
      // Normal HTTP work retries that barrier before reading or changing it.
      // The unqueued routes leave both barriers to queued work.
      const unqueued = ["/api/sync", "/api/saved", RENDER_SYNC_PATH].includes(url.pathname);
      if (this.pendingAccess && !unqueued) await this.installAccess(this.pendingAccess);
      // Likewise a lifecycle transition whose barrier failed completes first.
      if (this.pendingLifecycle && !unqueued) await this.settleLifecycle();
      if (url.pathname === "/internal/register") return await this.register(request, identity);
      if (url.pathname === "/internal/create") {
        requireWrite(identity);
        const args = await pageArguments(request);
        // A Project member's creation names the Project owner. Only the
        // owner's Catalog can vouch for it (requireDelegatedCreation).
        const owner = args.owner;
        if (owner !== undefined && (typeof owner !== "string" || !owner))
          throw new HttpError(400, "Invalid owner");
        const delegated = owner !== undefined && owner !== identity.principal;
        if (this.metadata) {
          if (delegated) {
            if (this.metadata.owner !== args.owner)
              throw new HttpError(403, "Document access denied");
            await this.requireDelegatedCreation(args.owner, this.metadata.pageId, identity);
          } else loadedPageValue(this.policy, "access policy").account(identity);
          // Metadata can be installed before creation persistence succeeds.
          // Replaying the recorded import preserves its exact history.
          const creation = await this.ctx.storage.get<PageCreationIntent>("host/creation");
          if (creation) await this.finishCreation(creation);
          else await this.flush();
          return json(
            await this.createdReply(
              this.metadata.createdReceipt ?? {
                page_id: this.metadata.pageId,
                title: pageDocument(loadedPageValue(this.handle, "document handle").doc()).title,
                heads: A.getHeads(
                  pageDocument(loadedPageValue(this.handle, "document handle").doc()),
                ),
              },
            ),
          );
        }
        if (!validPageId(args?.page_id) || (this.ctx.id.name && args.page_id !== this.ctx.id.name))
          throw new HttpError(400, "Invalid page_id");
        validateCreateInput(args);
        const creation = delegated
          ? await this.requireDelegatedCreation(args.owner, args.page_id, identity)
          : null;
        let intent = await this.ctx.storage.get<PageCreationIntent>("host/creation");
        let created;
        if (intent) {
          // Catalog handles argument replay; this DO independently pins ownership.
          if (
            intent.metadata.owner !== (delegated ? owner : identity.principal) ||
            (delegated && intent.metadata.creator?.principal !== identity.principal)
          )
            throw new HttpError(403, "Document access denied");
        } else {
          try {
            const doc = A.change(
              A.from(createPageData({ pageId: args.page_id, title: args.title })),
              (draft) => initializePage(draft, args.markdown ?? ""),
            );
            assertDocumentLimits(doc);
            const warnings = [
              openingTitleWarning(doc),
              listStartWarning(args.markdown),
              ...mermaidSyntaxWarnings(doc),
            ].filter(Boolean);
            const documentId = interpretAsDocumentId(generateAutomergeUrl());
            const metadata: PageHostRecord = {
              recordStorage: "automerge",
              pageId: args.page_id,
              owner: delegated ? owner : identity.principal,
              ...(delegated
                ? typeof creation.owner_name === "string" && { ownerName: creation.owner_name }
                : { ownerName: identity.displayName }),
              // Who asked for the Page when that isn't its owner: a Project
              // member adding a Page the Project owner owns.
              ...(delegated && {
                creator: { principal: identity.principal, displayName: identity.displayName },
              }),
              documentId,
              // The Page's comments document, by its deployment-relative id.
              comments_doc: await commentsDocUuid(args.page_id),
              // The format of each document type the Page holds. The comments
              // document is created at boot, in the format named here.
              documentFormats: { ...MEMBER_FORMATS },
              deleted: false,
              // Location lives in the owner's Catalog; the receipt there adds it.
              // The Page's initial nodes' ids, so the first edit needs no read.
              createdReceipt: {
                page_id: args.page_id,
                title: doc.title,
                heads: A.getHeads(doc),
                ...firstBlockAddresses(doc),
                ...(warnings.length ? { warnings } : {}),
              },
            };
            // The receipt's revision is minted in the put that records the
            // intent, so every reply to this creation names the same one.
            const clock = await revisionClock(this.ctx.storage);
            created = revisionPlan(this.ctx.storage, clock.at, clock.horizon);
            metadata.createdReceipt.revision = await created.handle(PAGE_DOC, A.getHeads(doc));
            intent = { metadata, bytes: A.save(doc) };
            assertIntentSize("host/creation", [intent.bytes], { metadata });
          } catch (error) {
            if (isMap(error) && error.code === "unsupported_markdown") {
              const response = errorResponse(error, "page-create");
              response.headers.set("x-pages-create-rejected", "before-intent");
              return response;
            }
            if (!isMap(error) || error.status !== 413) throw error;
            const response = json({ error: error.message }, 413);
            response.headers.set("x-pages-create-rejected", "before-intent");
            return response;
          }
          await this.ctx.storage.put({ "host/creation": intent, ...created.writes });
          await created.settle();
        }
        if (!intent) throw new Error("Missing creation intent");
        await this.initializeRepo(intent.metadata);
        await this.finishCreation(intent);
        // Creating a Page is no content change, and an agent often fills
        // the Page in over its next edits: its card is due at the window's
        // end, like an edit's.
        this.cardDueWanted = true;
        return json(await this.createdReply(intent.metadata.createdReceipt), 201);
      }
      const hidden = this.hiddenRefusal(identity, admissionRoute);
      if (hidden) throw hidden;
      if (pageState(this.metadata) === "trashed" && !this.handle && !this.formatRefusal()) {
        await this.loadDocument();
        if (!this.handle) throw new HttpError(503, "Page is temporarily unavailable");
      }
      const lifecycle = LIFECYCLE_ROUTES[url.pathname];
      if (lifecycle) {
        try {
          return await this.lifecycle(request, identity, lifecycle);
        } catch (error) {
          // Every 4xx is raised before the lifecycle record changes. The
          // Catalog can release its reservation, as for a rejected creation.
          if (
            !isMap(error) ||
            typeof error.status !== "number" ||
            !(error.status >= 400 && error.status < 500) ||
            error.status === 404
          )
            throw error;
          const response = errorResponse(error, "page-lifecycle");
          response.headers.set("x-pages-lifecycle-rejected", "before-change");
          return response;
        }
      }
      const deleted = this.deletedRefusal(identity, admissionRoute);
      if (deleted) throw deleted;
      if (url.pathname === CONTENT_IMPACT_PATH) {
        // The owner's Catalog previewing or confirming a Project's deletion:
        // what this content document holds, and the heads it holds them at.
        // Like Trash and purge it runs from the record, before the format
        // refusal: a record in a format this build doesn't write reports its
        // lifecycle revision only, with null heads and counts, and nothing
        // opens its documents.
        if (pageRelation(this.metadata, identity.principal) !== "owner")
          throw new HttpError(403, "Document access denied");
        if (pageState(this.metadata) !== "active")
          throw new HttpError(404, "Page not found", "page_not_found");
        const revision = loadedPageValue(this.metadata, "metadata").lifecycleRevision ?? 0;
        if (this.formatRefusal())
          return json({
            page_id: loadedPageValue(this.metadata, "metadata").pageId,
            revision,
            heads: null,
            comment_heads: null,
            ...discussionOf(null, undefined),
          });
        await this.loadComments();
        const doc = pageDocument(loadedPageValue(this.handle, "document handle").doc());
        const comments = this.commentsView();
        return json({
          page_id: loadedPageValue(this.metadata, "metadata").pageId,
          revision,
          heads: A.getHeads(doc),
          comment_heads: comments ? A.getHeads(comments) : [],
          ...discussionOf(doc, comments),
        });
      }
      const state = pageState(this.metadata);
      // claimInvitation ignores trashed records, so the ACL stays unchanged.
      // A render route writes nothing but its consumed id, and its identity
      // stands for a minter, never a person accepting an invitation. An
      // index report still owed waits for the next request of another kind.
      if (
        !["/api/sync", "/api/saved"].includes(url.pathname) &&
        !RENDER_HOST_PATHS.includes(url.pathname)
      ) {
        await this.repairIndex();
        const claimed = await claimInvitation(
          loadedPageValue(this.metadata, "metadata"),
          identity,
          this.env,
        );
        if (claimed) await this.installAccess(claimed);
      }
      loadedPageValue(this.policy, "access policy").account(identity);
      // A record in a format this build doesn't write opens no document. The
      // shared-Page check and sharing answer from the record; the socket
      // closes with this refusal (connect); every other route is refused.
      const unopened = this.formatRefusal();
      if (unopened && !RECORD_ROUTES.includes(url.pathname)) throw unopened;
      if (url.pathname === "/internal/comment-authors") {
        const { principals } = await pageArguments(request);
        if (
          !Array.isArray(principals) ||
          !principals.every((value: unknown) => typeof value === "string")
        )
          throw new HttpError(400, "Invalid principals");
        const wanted = new Set(principals);
        const authors = [];
        if (wanted.size && (this.env.PAGES_AUTHSU_URL || this.env.PAGES_KILO_APP_URL)) {
          await this.loadComments();
          // The caller can name any account. Only visible human messages in
          // this Page's persisted discussion admit a picture lookup.
          threads: for (const thread of Object.values(commentThreads(this.commentsView()))) {
            for (const message of Object.values(thread.messages)) {
              const author = message.author;
              if (
                !message.deletedAt &&
                !isAgentAuthor(author) &&
                typeof author.principal === "string" &&
                wanted.delete(author.principal)
              ) {
                authors.push(author.principal);
                if (!wanted.size) break threads;
              }
            }
          }
        }
        return json({ principals: authors });
      }
      if (url.pathname === DOWNLOAD_AUTHORIZE_PATH) {
        if (pageState(this.metadata) !== "active")
          throw new HttpError(410, "Page is in Trash", "page_trashed");
        const args = await pageArguments(request);
        if (
          args.page_id !== this.metadata?.pageId ||
          args.asset_id !== request.headers.get("x-pages-download-asset")
        )
          throw new HttpError(400, "Invalid download reference");
        loadedPageValue(this.policy, "access policy").account(identity, false);
        return json({ page_id: args.page_id });
      }
      if (RENDER_HOST_PATHS.includes(url.pathname)) return await this.render(request, identity);
      if (url.pathname === ASSET_AUTHORIZE_PATH) {
        const args = await pageArguments(request);
        if (
          args.page_id !== loadedPageValue(this.metadata, "metadata").pageId ||
          typeof args.write !== "boolean"
        )
          throw new HttpError(400, "Invalid image access request");
        const capability = identity.credentialKind === UPLOAD_CREDENTIAL;
        // An upload capability authorizes uploads, never reads.
        if (capability && !args.write) throw uploadRefusal("misused");
        // Uploads need edit access. Asset storage has no per-Page aggregate
        // quota, so comment access alone doesn't open it: commenters comment
        // in text, and can't attach images until that quota exists.
        loadedPageValue(this.policy, "access policy").account(identity, args.write);
        if (args.completion) {
          if (!args.write) throw new HttpError(400, "An upload completion requires write access");
          if (!isMap(args.completion)) throw uploadRefusal("misused");
          const { asset_id } = args.completion;
          const source = capability
            ? "upload" in identity && isMap(identity.upload)
              ? uploadSource(identity.upload.source)
              : undefined
            : uploadSource(args.completion.source);
          if (!source || typeof asset_id !== "string" || !/^[0-9a-f]{64}$/.test(asset_id))
            throw uploadRefusal("misused");
          const uploadId =
            capability && "uploadId" in identity ? identity.uploadId : args.completion.file_id;
          const nonce = await fingerprint("named_upload", { uploadId, source, asset_id }, identity);
          const receipt = await this.writeSources(request, identity, {
            operation: ASSET_UPLOAD_OPERATION,
            arguments: {
              nonce,
              operations: [{ op: "set_source", ...source, asset_id, source_revision: null }],
            },
          });
          const result = receipt?.result;
          const edit: unknown =
            isMap(result) && Array.isArray(result.edits) ? result.edits[0] : undefined;
          if (!isMap(edit)) throw Error("Missing source edit receipt");
          const { source_id, source_revision } = edit;
          return json({ source_id, source_revision });
        }
        // A capability's binding goes back to the gateway, which checks the
        // bytes against it before storing them.
        return json({
          page_id: loadedPageValue(this.metadata, "metadata").pageId,
          ...(capability && "upload" in identity && { upload: identity.upload }),
        });
      }
      if (url.pathname === "/internal/card-image/authorize") {
        // A writer's grid card image (card-images.ts): this host's policy
        // and its loaded document decide, never D1.
        try {
          const accepted = await authorizeCardImageUpload({
            args: await pageArguments(request),
            pageId: loadedPageValue(this.metadata, "metadata").pageId,
            owner: loadedPageValue(this.metadata, "metadata").owner,
            identity,
            account: () => loadedPageValue(this.policy, "access policy").account(identity, true),
            currentHash: async () =>
              this.handle ? (await pageCard(pageDocument(this.handle.doc()))).card_hash : null,
            guard: (this.cardImageGuard ??= new CardImageGuard()),
          });
          // Admitted uploads are numbered in order, durably, so the bucket can
          // refuse an older first screen that lands late (card-images.ts).
          const revision = ((await this.ctx.storage.get<number>(CARD_IMAGE_REVISION_KEY)) ?? 0) + 1;
          await this.ctx.storage.put(CARD_IMAGE_REVISION_KEY, revision);
          // The JSON card the grid compares against catches up from this
          // live request, so a Page untouched since cards shipped gets both.
          this.pageCard?.request();
          this.pageCard?.pump();
          return json({ ...accepted, revision });
        } catch (error) {
          return cardImageRefusal(error, "card-image");
        }
      }
      if (url.pathname === "/internal/catalog") {
        // A loaded host's first check reports this Page's current row and
        // fixes the time its title was observed.
        this.cacheTitle();
        const observation =
          this.titleProjection && "record" in this.titleProjection
            ? this.titleProjection.record
            : undefined;
        return json(
          catalogAnswer(
            {
              ...loadedPageValue(this.metadata, "metadata"),
              projectAccess: this.projectAccessForCaller(identity),
            },
            identity,
            {
              title: this.pageTitle(),
              observed: {
                at: observation?.observed_at,
                keep: observation?.keep !== false,
              },
              contentUpdatedAt: this.catalogContentTime(),
              formats: formatsReported(this.env),
            },
          ),
        );
      }
      if (url.pathname === "/internal/access") {
        const args = prepared?.args ?? (await pageArguments(request));
        if (
          identity.principal !== loadedPageValue(this.metadata, "metadata").owner &&
          identity.credentialKind === "oauth"
        )
          throw new HttpError(403, "Only the Page owner can manage sharing");
        if (args.read)
          return json(
            await sharingProjection(loadedPageValue(this.metadata, "metadata"), identity, this.env),
          );
        if (state === "trashed")
          throw new HttpError(409, "Restore this Page before changing access", "page_trashed");
        // A pick the Page holds no receipt for is resolved with the
        // organization directory after the queue releases this request, so
        // a slow directory holds no other request on this Page. The request
        // then queues again with the answer, and this pass checks it against
        // the record and receipts as they are by then.
        if (prepared?.pickError) throw prepared.pickError;
        const picked = prepared?.picked;
        if (
          !picked &&
          (await pickNeedsResolving(loadedPageValue(this.metadata, "metadata"), identity, args))
        )
          return new AfterQueue(async () => {
            let pick;
            try {
              pick = { picked: await resolveOrganizationMember(this.env, identity, args) };
            } catch (error) {
              pick = { pickError: error };
            }
            return this.enqueue(request, { identity, args, ...pick });
          });
        const result = await proposeSharingMutation(
          loadedPageValue(this.metadata, "metadata"),
          identity,
          args,
          Date.now(),
          this.env,
          { picked },
        );
        // Replays repeat persistence: an earlier barrier may have failed after
        // installing the in-memory ACL and receipt.
        await this.installAccess(result.metadata);
        return json({
          ...(await sharingProjection(
            loadedPageValue(this.metadata, "metadata"),
            identity,
            this.env,
          )),
          receipt: result.receipt,
        });
      }
      if (url.pathname === "/api/connect" && request.method === "GET") {
        if (state === "active") await this.observeMemberName(identity);
        this.cacheTitle(identity);
        const commentsId = this.commentsHandle
          ? commentsDocumentId(loadedPageValue(this.commentsUuid, "comments UUID"))
          : undefined;
        return json({
          page_id: loadedPageValue(this.metadata, "metadata").pageId,
          documentId: loadedPageValue(this.metadata, "metadata").documentId,
          // The comments document syncs on the same socket.
          ...(this.commentsHandle && { commentsDocumentId: commentsId }),
          // The sources document and each view, once they exist, sync on
          // the same socket to a client that declares their formats.
          documents: pageDocuments(
            loadedPageValue(
              recordDocumentFormats(loadedPageValue(this.metadata, "metadata")),
              "document formats",
            ),
            loadedPageValue(this.metadata, "metadata").documentId,
            commentsId,
            this.sourcesView()
              ? derivedDocumentId(loadedPageValue(this.sourcesUuid, "sources UUID"))
              : undefined,
            this.viewDocumentIds(),
          ),
          recordStorage: "automerge",
          serverSenderId: this.serverSenderId,
          identity: publicIdentity(identity),
          canWrite:
            !this.recoveryBlocked &&
            loadedPageValue(this.policy, "access policy").account(identity).canWrite,
          access: {
            ...loadedPageValue(this.policy, "access policy").account(identity),
            ...(this.recoveryBlocked && { canWrite: false, canComment: false }),
          },
          ...(this.recoveryBlocked && { recovery: this.recoveryBlocked }),
          ...(incompleteHistory(
            pageDocument(loadedPageValue(this.handle, "document handle").doc()),
          ) && {
            historyIncomplete: incompleteHistory(
              pageDocument(loadedPageValue(this.handle, "document handle").doc()),
            ),
          }),
          ...(state === "trashed" && { trash: publicTrash(trashedMetadata(this.metadata)) }),
          peerProfiles: this.profiles(),
          ...this.actorSnapshot(),
          activity: this.activityState().snapshot(),
          // The head script asks for this on a Page route, so the viewer can
          // show the Page read-only before its runtimes load and it syncs.
          // Admission above already refused anyone who can't read the Page;
          // a Page in Trash gets none, so its notice isn't hidden.
          ...(url.searchParams.get("preview") === "1" &&
            state !== "trashed" &&
            loadedPageValue(this.policy, "access policy").account(identity).canRead && {
              preview: pagePreview(
                pageDocument(loadedPageValue(this.handle, "document handle").doc()),
              ),
            }),
        });
      }
      if (url.pathname === "/api/sync" && request.method === "GET")
        return this.connect(request, identity);
      if (url.pathname === "/api/saved" && request.method === "POST") {
        const { heads, comment_heads, schema_features } = await pageArguments(request);
        await this.waitForHeads(heads, schema_features);
        // A viewer that wrote comments waits for those heads too.
        if (comment_heads !== undefined && this.commentsHandle)
          await this.waitForHeads(comment_heads, schema_features, this.commentsHandle);
        loadedPageValue(this.policy, "access policy").account(
          await authenticate(request, this.env),
        );
        const durableHeads = A.getHeads(
          pageDocument(loadedPageValue(this.handle, "document handle").doc()),
        );
        const durableCommentHeads = this.commentsHandle && A.getHeads(this.commentsHandle.doc());
        await this.flush();
        this.cacheTitle();
        return json({ durableHeads, ...(durableCommentHeads && { durableCommentHeads }) });
      }
      if (url.pathname === "/internal/tool") {
        const body = await pageToolCall(request);
        if (body.operation === "read_asset") {
          const args = body.arguments ?? {};
          const { representation } = assetReadArguments(args);
          if (representation === "download" && pageState(this.metadata) !== "active")
            throw new HttpError(410, "Page is in Trash", "page_trashed");
          loadedPageValue(this.policy, "access policy").account(identity, false);
          const source =
            args.source_id !== undefined
              ? readSource(this.sourcesView(), args.source_id)
              : undefined;
          let resolvedSourceRevision = source?.source_revision;
          let assetId = source?.asset_id ?? (args.asset_id as string);
          if (source && args.source_revision !== undefined) {
            const pinned = source.history.find((state) => state.revision === args.source_revision);
            if (!pinned)
              throw new HttpError(
                400,
                "The source history does not hold that revision",
                "unknown_source_revision",
              );
            resolvedSourceRevision = pinned.revision;
            assetId = pinned.asset_id;
          }
          return json({
            page_id: this.metadata?.pageId,
            asset_id: assetId,
            ...(source && {
              source_id: source.source_id,
              source_revision: resolvedSourceRevision,
            }),
            ...(representation === "download" &&
              (await issueAssetDownload(
                this.ctx.storage,
                loadedPageValue(this.metadata, "metadata").pageId,
                assetId,
                identity,
                pagesPublicOrigin({
                  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
                    this.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
                    "public origin",
                  ),
                }),
              ))),
          });
        }
        if (body.operation === "read_page_presence") {
          const args = body.arguments;
          if (
            !args ||
            typeof args !== "object" ||
            Array.isArray(args) ||
            args.page_id !== loadedPageValue(this.metadata, "metadata").pageId ||
            Object.keys(args).some((key) => key !== "page_id")
          )
            throw new HttpError(400, "Invalid presence arguments");
          // Who is on the Page, resolved against it now. It names no revision
          // and writes nothing; read_page names the revision an edit uses.
          return json(
            this.activityState().read(
              pageDocument(loadedPageValue(this.handle, "document handle").doc()),
            ),
          );
        }
        if (
          body.operation === "read_page" &&
          isMap(body.arguments) &&
          Object.hasOwn(body.arguments, "render")
        )
          return json(await this.renderLink(identity, body.arguments));
        if (["read_page", "read_page_changes", "list_page_comments"].includes(body.operation)) {
          this.cacheTitle(identity);
          const options: import("./tool-reads.ts").ReadToolOptions &
            import("./tool-changes.ts").ReadChangesOptions = {
            contentProjection: this.readProjection,
            activeNodes:
              body.operation === "list_page_comments"
                ? undefined
                : this.activeNodes?.read(
                    pageDocument(loadedPageValue(this.handle, "document handle").doc()),
                  ),
            recovery: this.recoveryBlocked,
            historyIncomplete: incompleteHistory(
              pageDocument(loadedPageValue(this.handle, "document handle").doc()),
            ),
            libraries: standardImports,
            getPresence: (doc) => this.activityState().read(doc, { excludeAgent: identity }),
            commentsDoc: this.commentsView(),
            sourcesDoc: this.sourcesView(),
            datasetSummary: (assetId) => this.datasetSummary(assetId),
            sourceText: (assetId, maxBytes) => this.sourceText(assetId, maxBytes),
            views: this.viewReads(),
            revisions: this.revisionTable(),
            writers: (changes) =>
              resolveWriters(
                {
                  storage: this.ctx.storage,
                  prefix: loadedPageValue(this.plain, "sync host").hostActorPrefix,
                  claim: (actor) => loadedPageValue(this.plain, "sync host").claim(actor),
                },
                changes,
              ),
          };
          const result =
            body.operation === "read_page_changes"
              ? await readChangesTool(
                  pageDocument(loadedPageValue(this.handle, "document handle").doc()),
                  body.arguments ?? {},
                  options,
                )
              : await readTool(
                  pageDocument(loadedPageValue(this.handle, "document handle").doc()),
                  body.operation,
                  body.arguments ?? {},
                  options,
                );
          if (
            body.operation === "read_page" &&
            result.status === 200 &&
            state !== "trashed" &&
            "heads" in result &&
            Array.isArray(result.heads)
          ) {
            await this.observeMemberName(identity);
            // Browser edits can land while the revision is named. Capture the
            // targets on the revision the agent read; cursors carry them forward.
            const heads = result.heads;
            this.publishAgentPresence(
              identity,
              "read",
              (doc: A.Doc<import("../types/pages.d.ts").PageDoc>) =>
                readTargets(A.view(doc, heads), body.arguments ?? {}, result.body),
              heads,
            );
          }
          if (state === "trashed" && result.body && typeof result.body === "object")
            result.body.trash = publicTrash(trashedMetadata(this.metadata));
          // The gateway asks the owner's Catalog where this Page is and shows
          // the caller what they may see of it.
          if (body.operation === "read_page" && result.status === 200 && result.body)
            result.body._owner = loadedPageValue(this.metadata, "metadata").owner;
          return json(result.body, result.status);
        }
        if (["manage_page_comment", "reply_page_comment"].includes(body.operation))
          return json(await this.writeComment(request, identity, body));
        if (body.operation === "report_comment_activity") {
          loadedPageValue(this.policy, "access policy").account(identity, "comment");
          const commentsDoc = this.commentsView();
          return json(
            this.activityState().reportCommentActivity(
              commentsDoc ? commentsDocument(commentsDoc) : null,
              identity,
              body.arguments,
            ),
          );
        }
        loadedPageValue(this.policy, "access policy").account(identity, true);
        if (body.operation === "put_page_tag" || body.operation === "delete_page_tag") {
          if (state === "trashed")
            throw new HttpError(409, "Restore this Page before changing its tags", "page_trashed");
          // Access and Trash state are decided here, in the queue. The write
          // is D1 work, so it runs after the queue releases this request
          // (writeTag).
          const tag = this.tagArgument(body.arguments);
          const pageId = loadedPageValue(this.metadata, "metadata").pageId;
          return new AfterQueue(async () => {
            try {
              return json(
                await this.writeTag(body.operation === "put_page_tag", identity, pageId, tag),
              );
            } catch (error) {
              if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
                logFailure(error, "page");
              return errorResponse(await this.agentRefusal(error), "page");
            }
          });
        }
        if (body.operation === "report_page_progress") {
          const revision = body.arguments?.revision;
          // The targets' revision resolves before the snapshot it is checked in.
          const heads =
            revision === undefined
              ? undefined
              : await headsFor(this.ctx.storage, PAGE_DOC, revision);
          return json(
            this.activityState().report(
              pageDocument(loadedPageValue(this.handle, "document handle").doc()),
              identity,
              body.arguments,
              heads,
            ),
          );
        }
        // An upload URL needs what an upload needs: write scope (checked by
        // the gateway) and current edit access (just above). It lasts no
        // longer than the access of the identity the upload will stand for.
        if (body.operation === ASSET_UPLOAD_OPERATION)
          return json(
            await issueAssetUpload(this.ctx.storage, {
              pageId: loadedPageValue(this.metadata, "metadata").pageId,
              identity,
              args: body.arguments,
              origin: pagesPublicOrigin({
                NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
                  this.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
                  "public origin",
                ),
              }),
              accessUntil: (claims) =>
                uploaderEditUntil(
                  loadedPageValue(this.policy, "access policy").metadata(undefined),
                  claims,
                  this.env,
                ),
            }),
          );
        if (body.operation !== "edit_page") throw new HttpError(400, "Unknown document operation");
        const editArgs = body.arguments ?? {};
        const ops = Array.isArray(body.arguments?.operations) ? body.arguments.operations : [];
        // One journal entry writes one document. A set_view writes one view's
        // document: its batch holds it alone, whatever else the batch holds,
        // so its rule is the one a mixed batch hears.
        if (ops.some((op) => op?.op === "set_view")) {
          if (ops.length !== 1)
            throw new HttpError(
              400,
              "A batch with set_view holds only that one operation. Send the other operations in a second edit_page request.",
              "invalid_arguments",
            );
          return json(await this.writeView(request, identity, body));
        }
        // A batch with a set_source writes the sources document and nothing
        // else.
        const sourceOps = ops.filter((op) =>
          ["set_source", "delete_source"].includes(op?.op),
        ).length;
        if (sourceOps && sourceOps !== ops.length)
          throw new HttpError(
            400,
            "A batch with set_source or delete_source holds only source operations. Send the other operations in a second edit_page request.",
            "invalid_arguments",
          );
        if (sourceOps) return json(await this.writeSources(request, identity, body));
        // Ops that create a node naming a stored asset (model/node-registry.ts).
        const inserts = ops.filter(
          (op) => insertOperation(op?.op) || op?.op === "set_image" || op?.op === "set_node",
        );
        // Where this batch landed, captured inside the change so the cursors
        // name the characters it wrote. A replayed receipt has no caret.
        const presence: { caret?: ReturnType<typeof writeTargets>; heads?: string[] } = {};

        // A move re-anchors the comment threads on the text it moves. The
        // moves read and update this copy of the thread targets, and the
        // planned rewrites are journaled inside the Page receipt
        // (result.reanchor), so a replay knows them. The host then writes
        // them to the comments document as a second journaled write under
        // the same nonce, in a lane of its own so the nonce can't meet a
        // comment call's: a first attempt and every retry, including one
        // after a restart between the two writes, run it, and it applies
        // once. The comments change names the caller as its writer. A peer
        // that moves its own thread's anchor between this read and the
        // rewrite is overwritten.
        const moves = ops.some((op) => op?.op === "move_nodes")
          ? moveComments({ threads: commentThreads(this.commentsView()) })
          : null;
        const pageReceipt = await documentMutation({
          storage: this.ctx.storage,
          hostActorPrefix: loadedPageValue(this.plain, "sync host").hostActorPrefix,
          handle: loadedPageValue(this.handle, "document handle"),
          operation: body.operation,
          args: editArgs,
          identity,
          // The edit's writer keeps what the client said about itself. The
          // labels stay out of the fingerprint: a retry under the same nonce
          // replays the first attempt and keeps its writer.
          writerAgent: agentFromProvenance(
            "clientProvenance" in identity ? identity.clientProvenance : undefined,
          ),
          prepare: inserts.length
            ? async () => {
                if (inserts.length > 100)
                  throw Object.assign(
                    new HttpError(400, "Provide up to 100 operations", "invalid_edit_selector"),
                    { editReason: "batch_invalid" },
                  );
                let assets;
                try {
                  assets = insertedAssets(
                    inserts,
                    loadedPageValue(this.metadata, "metadata").pageId,
                  );
                } catch (error) {
                  if (!isMap(error)) throw error;
                  const at = refusingOperation(ops, (one) =>
                    insertedAssets(one, loadedPageValue(this.metadata, "metadata").pageId),
                  );
                  throw atOperation(
                    withRefusal(
                      new HttpError(
                        400,
                        typeof error.message === "string" ? error.message : String(error),
                        "invalid_edit_selector",
                      ),
                      error,
                    ),
                    at,
                    ops[at],
                  );
                }
                // Each names an asset stored on this Page, of its kind. One
                // the gateway holds an asset_from for, and this Page lacks,
                // asks the gateway to copy it (dataset-copies.ts).
                await checkHintedAssets(
                  assets,
                  body.asset_hints,
                  ({ asset, assetId, mediaType }) => {
                    if (asset !== "image" && asset !== "dataset")
                      throw new Error("Unknown inserted asset kind");
                    return ASSET_CHECKS[asset](this.env.PAGES_ASSETS, {
                      pageId: loadedPageValue(this.metadata, "metadata").pageId,
                      assetId,
                      ...(mediaType && { mediaType }),
                    });
                  },
                );
                // A new table binding must resolve now. Existing consumers remain
                // readable after deletion or history eviction.
                for (const op of inserts) {
                  const binding = op.attrs?.binding;
                  if (!binding) continue;
                  const source = readSource(this.sourcesView(), binding.source_id);
                  if (
                    binding.revision !== undefined &&
                    !source.history.some((state) => state.revision === binding.revision)
                  )
                    throw new HttpError(
                      400,
                      "The source history does not hold that revision",
                      "unknown_source_revision",
                    );
                }
                // Each view node names a view this Page holds. The refusal
                // names the ones a view node can name, at most MAX_VIEWS.
                for (const viewId of insertedViews(inserts))
                  if (this.viewDoc(viewId)?.revision === undefined) {
                    const held = (await this.storedViewIds()).filter(
                      (id) => this.viewDoc(id)?.revision !== undefined,
                    );
                    throw Object.assign(
                      new HttpError(
                        400,
                        `No view "${viewId}" on this Page, which holds ${held.length ? held.join(", ") : "none"}. Create it with set_view, then insert its node.`,
                        "unknown_view",
                      ),
                      { details: { view_ids: held } },
                    );
                  }
                // The Page queue orders ACL changes; OAuth/key expiry and revocation
                // can still happen while immutable object metadata is being read.
                loadedPageValue(this.policy, "access policy").account(
                  await authenticate(request, this.env),
                  true,
                );
              }
            : undefined,
          apply: (doc, effectiveArgs) => {
            try {
              const trace: import("../model/agent-presence.ts").EditTraceEntry[] = [];
              const options = {
                operation: body.operation,
                arguments: effectiveArgs,
                identity: publicIdentity(identity),
                trace,
                comments: moves,
              };
              const result = applyPageOperation(pageDocument(doc), options);
              if (moves && (moves.rewrites.size || moves.detached.length))
                Object.assign(result, {
                  reanchor: {
                    rewrites: [...moves.rewrites],
                    detached: [...new Set(moves.detached)],
                  },
                });
              if (body.operation === "edit_page") {
                try {
                  presence.caret = writeTargets(pageDocument(doc), trace);
                } catch (error) {
                  logFailure(error, "agent-presence");
                }
              }
              return result;
            } catch (error) {
              // The batch cannot apply as written: zero or multiple matches, or
              // an unknown block, operation or mark (400). An edit to a node
              // this build can't read is refused with 409 (newer_content), as
              // a target-scoped edit does.
              if (!isMap(error)) throw error;
              const status = error.code === "newer_content" ? 409 : 400;
              throw withRefusal(
                Object.assign(
                  new HttpError(
                    status,
                    typeof error.message === "string" ? error.message : String(error),
                    typeof error.code === "string" ? error.code : "invalid_edit_selector",
                  ),
                  isMap(error.details) && { details: error.details },
                ),
                error,
              );
            }
          },
          flush: () => this.flush(),
          onHeads: (heads) => (presence.heads = heads),
        });
        // The Page's own events go out before the comments write, so its
        // peers hear of the edit even when that write fails and waits for
        // the retry.
        this.cacheTitle();
        loadedPageValue(this.handle, "document handle").broadcast({
          kind: "tool-edit",
          identity: {
            ...publicIdentity(identity),
            ...("agent" in identity && identity.agent && { agent: identity.agent }),
            ...("session" in identity && identity.session && { session: identity.session }),
          },
          heads: presence.heads,
        });
        const caret = presence.caret;
        if (caret)
          this.publishAgentPresence(
            identity,
            "write",
            () =>
              caret.map((target) =>
                target.kind === "block" ? target : { ...target, heads: presence.heads },
              ),
            undefined,
          );
        let receipt = pageReceipt;
        const editResult = pageReceipt?.result;
        if (isMap(editResult) && editResult.reanchor) {
          const { reanchor, ...result } = editResult;
          if (!isReanchorPlan(reanchor)) throw Error("Invalid comment rewrite in edit receipt");
          const rewrites = new Map(reanchor.rewrites);
          let reanchored;
          if (rewrites.size) {
            let commentHeads: string[] | undefined;
            reanchored = await documentMutation({
              storage: this.ctx.storage,
              hostActorPrefix: loadedPageValue(this.plain, "sync host").hostActorPrefix,
              handle: loadedPageValue(this.commentsHandle, "comments handle"),
              doc: COMMENTS_DOC,
              lane: REANCHOR_LANE,
              pageId: loadedPageValue(this.metadata, "metadata").pageId,
              operation: "reanchor_comments",
              args: { nonce: editArgs.nonce, threads: [...rewrites.keys()] },
              identity,
              baseRevision: () => undefined,
              guard: (input) => input,
              apply: (draft) => applyCommentRewrites({ threads: commentThreads(draft) }, rewrites),
              flush: () => this.flush(),
              onHeads: (heads) => (commentHeads = heads),
            });
            loadedPageValue(this.commentsHandle, "comments handle").broadcast({
              kind: "tool-edit",
              identity: publicIdentity(identity),
              heads: commentHeads,
              comments: true,
            });
          }
          receipt = {
            ...pageReceipt,
            result,
            ...(reanchored?.comment_revision
              ? { comment_revision: reanchored.comment_revision }
              : {}),
            comments: { reanchored: [...rewrites.keys()], detached: reanchor.detached },
          };
        }
        return json(receipt);
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      // Before anything was journaled: the gateway copies, then sends the
      // batch again.
      if (error instanceof DatasetCopyRequired) return copyRequiredResponse(error);
      if (error instanceof SourceCopyRequired) return sourceCopyRequiredResponse(error);
      if (!admissionRoute) return errorResponse(await this.agentRefusal(error), "page");
      if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
        logFailure(error, "page");
      return admissionErrorResponse(error, { stage: "page", identity: admissionIdentity });
    } finally {
      // Still live: a change this request made (a tool edit, a save that
      // waited for a peer's heads) was observed by now, and its flush runs
      // on this request's hold.
      this.contentActivity?.pump();
      await this.armCardDue().catch((error) => logFailure(error, "page-card"));
      this.searchPush?.pump();
      this.commentInbox?.pump();
      flushUsage(this.env, this.ctx);
    }
  }

  /**
   * A creation that names an owner other than its caller: a Project member
   * adding a Page to a Project another account owns (project-create.ts).
   * The owner's Catalog vouches for it only while it holds the Page's
   * pending entry with this caller as creator, which it reserves after
   * deciding create_items for the caller. A forged owner, a Page reserved
   * for someone else, or a finished creation is refused.
   */
  async requireDelegatedCreation(owner: unknown, pageId: unknown, identity: PageIdentity) {
    if (typeof owner !== "string" || !owner) throw new HttpError(400, "Invalid owner");
    const response = await this.env.CATALOGS.getByName(owner).fetch(
      new Request("https://pages.internal/internal/location", {
        method: "POST",
        body: JSON.stringify({ creation_of: pageId }),
      }),
    );
    if (!response.ok) throw new HttpError(403, "Document access denied");
    const creation = await response.json();
    if (creation?.page_id !== pageId || creation.creator !== identity.principal)
      throw new HttpError(403, "Document access denied");
    return creation;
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

  /** This Page's revision handles, as the agent-edge reads use them:
   * `handles([[doc, heads], ...])` names revisions, minting in one put when
   * needed, `handle(doc, heads)` names one, and `heads(doc, handle, name)`
   * resolves one. Runs in the Page's queue. */
  revisionTable() {
    const storage = this.ctx.storage;
    const handles = (requests: Parameters<typeof readRevisions>[1]) =>
      readRevisions(storage, requests);
    return {
      handles,
      handle: async (doc: string, heads: readonly string[]) => (await handles([[doc, heads]]))[0],
      heads: (
        doc: Parameters<typeof headsFor>[1],
        handle: Parameters<typeof headsFor>[2],
        name?: string,
      ) => headsFor(storage, doc, handle, name),
    };
  }

  /** `error` as an agent receives it. A revision refusal (stale_revision,
   * edit_conflict, resync_required) carries the live Page heads in
   * `details.current_heads`; they become `current_revision`, beside the
   * comments document's `comment_revision`, so the caller holds both
   * baselines without a read. Heads never leave the host: if a handle can't
   * be minted, the refusal goes without one. Other errors pass through. */
  async agentRefusal(caught: unknown) {
    if (!isMap(caught)) return caught;
    const error = caught;
    if (
      typeof error.code !== "string" ||
      !["stale_revision", "edit_conflict", "resync_required"].includes(error.code) ||
      !isMap(error.details)
    )
      return error;
    const { current_heads, comment_heads: _comments, ...details } = error.details;
    try {
      const comments = this.commentsView();
      const [current_revision, comment_revision] = Array.isArray(current_heads)
        ? await this.revisionTable().handles([
            [PAGE_DOC, current_heads],
            ...(comments ? [[COMMENTS_DOC, A.getHeads(comments)] as const] : []),
          ])
        : [];
      error.details = {
        ...details,
        ...(current_revision && { current_revision }),
        ...(comment_revision && { comment_revision }),
      };
    } catch (failure) {
      logFailure(failure, "page-revision");
      error.details = details;
    }
    return error;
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

  /**
   * One tag put on or deleted from the Page, after the queue has released the
   * request. The caller has edit access and the Page was not in Trash when the
   * queue admitted it. The Page host only authorizes the call; it keeps no tag
   * state, and no Durable Object does. Tags are rows in the D1 `page_tags`
   * table, the only record of them (page-tags-store.ts), and never part of
   * the document: this changes neither the Page's content nor its revision.
   * Tags are a set, so a repeat changes nothing. The result is the Page's
   * `tags` and whether this call changed them: `added` or `removed`. A Trash or
   * purge between the admission and the write is fenced in D1; a timeout
   * answers `tags_unavailable`, which doesn't say whether the write landed, and
   * the same call is safe to repeat.
   */
  async writeTag(adding: boolean, identity: PageIdentity, pageId: string, tag: string) {
    const db = await pageTagsDatabase(this.env, this.ctx);
    try {
      const result = adding
        ? await addPageTag(db, {
            pageId,
            principal: identity.principal,
            tag,
            now: new Date().toISOString(),
          })
        : await removePageTag(db, { pageId, tag });
      return { page_id: pageId, tag, ...result };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logFailure(error, "page-tags");
      throw tagsUnavailable();
    }
  }

  /**
   * One manage_page_comment or reply_page_comment call, written to the
   * comments document. It needs `comment`, never `edit`, and never changes
   * the Page document. The receipt's `comment_revision` names the comments
   * document after the write, and `revision` the Page revision it was based
   * on, journaled with it: a browser edit landing meanwhile stays after it,
   * so read_page_changes from it still returns that edit, and an exact retry
   * returns the same handles. Only a comment on selected text names a Page
   * `revision` in its request, to find the text.
   */
  async writeComment(request: Request, identity: PageIdentity, body: PageToolCall) {
    loadedPageValue(this.policy, "access policy").account(identity, "comment");
    this.commentsView();
    const role = loadedPageValue(this.policy, "access policy").account(identity).role;
    const operation = body.operation;
    const args = body.arguments ?? {};
    // A new message keeps what the client said about itself; an edit, resolve
    // or delete stores none, so a changed label never conflicts with one.
    const creates =
      operation === "reply_page_comment" ||
      args.action == null ||
      args.action === "add" ||
      args.action === "reply";
    const agent = creates
      ? agentFromProvenance("clientProvenance" in identity ? identity.clientProvenance : undefined)
      : undefined;
    // The Page snapshot a new comment anchors in. The guard captures it and
    // the edit uses it, with no await between them.
    let page: ReturnType<typeof pageDocument> | undefined;
    let applied: string[] | undefined;
    const receipt = await documentMutation({
      storage: this.ctx.storage,
      hostActorPrefix: loadedPageValue(this.plain, "sync host").hostActorPrefix,
      handle: loadedPageValue(this.commentsHandle, "comments handle"),
      doc: COMMENTS_DOC,
      pageId: loadedPageValue(this.metadata, "metadata").pageId,
      operation,
      args,
      identity,
      agent,
      baseRevision: (input) =>
        passageComment(operation, { action: input.action, selected_text: input.selected_text })
          ? input.revision
          : undefined,
      // Receipts carry no image prerequisites; this only re-checks access
      // after the journal inspection awaited storage.
      prepare: async () => {
        loadedPageValue(this.policy, "access policy").account(
          await authenticate(request, this.env),
          "comment",
        );
      },
      guard: (input, baseHeads) => {
        page = pageDocument(loadedPageValue(this.handle, "document handle").doc());
        // The Page's stamp gates both documents, as SyncHost's gate does. A
        // recorded receipt still replays; this runs for new intents only.
        requireSupportedSchema(page);
        return guardCommentIntent(page, operation, input, baseHeads);
      },
      // The Page revision this write read, journaled with its receipt.
      receiptFields: async (plan) => ({
        revision: await plan.handle(
          PAGE_DOC,
          A.getHeads(loadedPageValue(page, "comment Page snapshot")),
        ),
      }),
      onHeads: (heads) => (applied = heads),
      pageHeads: () => A.getHeads(loadedPageValue(this.handle, "document handle").doc()),
      apply: (draft, effectiveArgs) => {
        try {
          const action =
            operation === "reply_page_comment" ? "reply" : (effectiveArgs.action ?? "add");
          if (typeof action !== "string") throw Error("Unsupported comment action");
          return applyComment(
            commentsDocument(draft),
            { ...effectiveArgs, action },
            publicIdentity(identity),
            undefined,
            { page, role, agent },
          );
        } catch (error) {
          throw Object.assign(
            new HttpError(
              isMap(error) && typeof error.status === "number" ? error.status : 400,
              error instanceof Error ? error.message : String(error),
              isMap(error) && typeof error.code === "string"
                ? error.code
                : "invalid_comment_selector",
            ),
            isMap(error) && isMap(error.details) && { details: error.details },
          );
        }
      },
      flush: () => this.flush(),
    });
    loadedPageValue(this.commentsHandle, "comments handle").broadcast({
      kind: "tool-edit",
      identity: {
        ...publicIdentity(identity),
        ...("agent" in identity && identity.agent && { agent: identity.agent }),
        ...("session" in identity && identity.session && { session: identity.session }),
      },
      heads: applied,
      comments: true,
    });
    if (operation === "reply_page_comment" || args.action === "reply")
      this.activity?.clearCommentActivity(identity, args.thread_id);
    return receipt;
  }

  /**
   * One edit_page batch of set_source operations, written to the sources
   * document (model/sources-doc.ts) through the journal. The caller holds
   * edit access. The request names the Page `revision` it read, fenced like
   * any edit_page write, but a source write never conflicts with a Page
   * change: a Page revision that isn't current still writes. Each operation
   * names the source revision its caller saw instead.
   *
   * A journaled source write whose apply didn't finish (its barrier failed)
   * is replayed first, so a new write checks source revisions against every
   * write that has a receipt. For a new intent, `prepare` checks the batch
   * against the sources the Page holds (none before its document exists),
   * checks that every named asset is a dataset stored on this Page, takes its
   * media type from the stored record, and only then creates the sources
   * document when the Page has none (sources-lifecycle.ts), so a refused
   * write creates nothing. Until then the journal reads the fixed genesis.
   * The receipt's `sources_revision` names the sources document after the
   * write, and each edit the source's new `source_revision`; an exact retry
   * replays it.
   *
   * A set_source with inline `text` (inline-sources.ts) is journaled as the
   * asset_id operation of its bytes, with its media type in the fingerprinted
   * arguments, and `prepare` stores those bytes, as an upload of them would
   * be stored, after the source revisions, the other assets and the caller's
   * access are checked, and before its own asset is read back or the intent
   * journaled.
   */
  async writeSources(request: Request, identity: PageIdentity, body: PageToolCall) {
    let args, inline;
    try {
      ({ args, inline } = await inlineSourceArguments(body.arguments ?? {}));
    } catch (error) {
      throw sourceRefusal(error);
    }

    const mediaTypes = new Map<string, string>();
    let importWarnings: Awaited<ReturnType<typeof sourceImportWarnings>> = [];
    // Stored on the source as its writer's agent, so the retry fingerprint
    // covers it, as a comment's does.
    const agent = agentFromProvenance(
      "clientProvenance" in identity ? identity.clientProvenance : undefined,
    );
    await this.sourcesDocumentId();
    if (this.sourcesView() && this.pageEditable())
      await recoverDocumentMutations(
        this.ctx.storage,
        loadedPageValue(this.sourcesHandle, "sources handle"),
        () => this.flush(),
        SOURCES_DOC,
      );
    let genesis: A.Doc<Record<string, unknown>> | undefined;
    const handle: import("./mutations.ts").DocumentHandle = {
      doc: () =>
        this.sourcesView() ??
        (genesis ??= SOURCES_MODULE.derived.genesis(
          loadedPageValue(this.sourcesUuid, "sources UUID"),
        )),
      update: (fn, options) =>
        loadedPageValue(this.sourcesHandle, "sources handle").update(fn, options),
    };
    try {
      const receipt = await documentMutation({
        storage: this.ctx.storage,
        hostActorPrefix: loadedPageValue(this.plain, "sync host").hostActorPrefix,
        handle,
        doc: SOURCES_DOC,
        // edit_page's nonces share one lane, whichever document a batch writes.
        lane: PAGE_DOC,
        // A named upload is fenced by create-only source_revision. Its caller
        // has read no Page revision. Ordinary edits keep their revision check.
        ...(body.operation === ASSET_UPLOAD_OPERATION && { baseRevision: () => undefined }),
        pageId: loadedPageValue(this.metadata, "metadata").pageId,
        operation: body.operation,
        args,
        identity,
        agent,
        // The Page's stamp gates every document of the Page, as SyncHost's
        // gate does, so it is checked before the intent is journaled. A
        // recorded receipt still replays.
        guard: (input) => {
          requireSupportedSchema(loadedPageValue(this.handle, "document handle").doc());
          return input;
        },
        schemaDoc: () => loadedPageValue(this.handle, "document handle").doc(),
        pageHeads: () => A.getHeads(loadedPageValue(this.handle, "document handle").doc()),
        prepare: async () => {
          let checkedBatch;
          try {
            checkedBatch = validatedSourceBatch(args.operations);
            checkValidatedSources(handle.doc(), checkedBatch.operations);
          } catch (error) {
            throw sourceRefusal(error);
          }
          const checkAsset = async ({ assetId }: { assetId: string }) => {
            const dataset = await requireStoredDatasetAsset(this.env.PAGES_ASSETS, {
              pageId: loadedPageValue(this.metadata, "metadata").pageId,
              assetId,
              mediaType: null, // Sources may bind any admitted non-image asset.
            });
            mediaTypes.set(assetId, dataset.mime_type);
          };
          // Validate ordinary (non-inline, non-hinted) assets before asking the
          // gateway to copy any upstream source so a predictably invalid mixed
          // batch never publishes copied bytes to destination storage.
          const hintedSet = new Set(
            Array.isArray(body.asset_hints)
              ? body.asset_hints.filter((id): id is string => typeof id === "string")
              : [],
          );
          for (const assetId of checkedBatch.assetIds) {
            if (!inline.has(assetId) && !hintedSet.has(assetId)) await checkAsset({ assetId });
          }
          const resolvedCopies = parseSourceCopies(body.source_copies);
          const missingSourceCopies = checkedBatch.operations
            .filter(
              (op) => op.op === "set_source" && op.source_from && !resolvedCopies.has(op.source_id),
            )
            .map((op) => op.source_id);
          if (missingSourceCopies.length) throw new SourceCopyRequired(missingSourceCopies);
          for (const op of checkedBatch.operations) {
            if (op.op === "set_source" && op.source_from) {
              const copied = resolvedCopies.get(op.source_id);
              if (copied) await checkAsset({ assetId: copied.asset_id });
            }
          }
          // As for a Page edit, a missing asset with an asset_from asks the
          // gateway to copy it. Inline text names no asset until it is stored.
          await checkHintedAssets(
            checkedBatch.assetIds
              .filter((assetId) => !inline.has(assetId) && hintedSet.has(assetId))
              .map((assetId) => ({ assetId })),
            body.asset_hints,
            checkAsset,
          );
          if (inline.size) {
            // Inline text is stored after every check that can refuse
            // without it, access included, and its stored record is read
            // back as an uploaded asset's is.
            loadedPageValue(this.policy, "access policy").account(
              await this.identify(request),
              true,
            );
            await storeInlineSources(
              this.env.PAGES_ASSETS,
              loadedPageValue(this.metadata, "metadata").pageId,
              inline,
            );
            const cache = this.sourceBytesCache();
            if (cache) for (const [assetId, { bytes }] of inline) cache.put(assetId, bytes);
            for (const assetId of inline.keys()) await checkAsset({ assetId });
          }
          // Each loaded view that follows a module this batch changes is
          // checked against the new code; its findings are warnings.
          const resolvedOps = checkedBatch.operations.map((op) => {
            if (op.op === "set_source" && op.source_from) {
              const copied = resolvedCopies.get(op.source_id);
              if (copied) return { ...op, asset_id: copied.asset_id };
            }
            return op;
          });
          importWarnings = await sourceImportWarnings({
            operations: resolvedOps,
            mediaTypes,
            views: this.servedViews().map(([viewId]) => {
              try {
                return readView(this.viewDoc(viewId), viewId);
              } catch {
                return undefined;
              }
            }),
            sourcesDoc: handle.doc(),
            readImports: this.moduleReader(),
          });
          // Access can change while the asset records are read.
          loadedPageValue(this.policy, "access policy").account(await this.identify(request), true);
          await this.sourcesEvent({ type: "create", recorded: recordNamesSources(this.metadata) });
        },
        apply: (draft, effectiveArgs) => {
          try {
            return {
              edits: setSources(draft, effectiveArgs.operations, {
                mediaTypes,
                by: authorOf(publicIdentity(identity), agent),
                resolvedCopies: parseSourceCopies(body.source_copies),
              }).map((edit, index) =>
                importWarnings[index]?.length ? { ...edit, warnings: importWarnings[index] } : edit,
              ),
            };
          } catch (error) {
            throw sourceRefusal(error);
          }
        },
        flush: () => this.flush(),
      });
      // Summarize each named dataset now, so the first read of the source
      // finds its summary stored. A replayed receipt names no new asset.
      for (const [assetId, mediaType] of mediaTypes)
        if (mediaType === PARQUET_MEDIA_TYPE) this.ctx.waitUntil(this.datasetSummary(assetId));
      return receipt;
    } finally {
      if (genesis) A.free(genesis);
    }
  }

  /** The pre-slot checks of set_view `op`, then its view slot: the Page's
   * stamp, the operation against the view as it stands, the cap, room in
   * the journal and the caller's access, then the view's document (created
   * when the Page has none under this id). Every refusal known in advance
   * comes before the slot is taken, so a write that fails after it fails
   * from I/O or a crash; its slot stays, unlisted until a write lands, and
   * the next boot releases it if none does. An executable view's modules
   * are read and their imports checked (view-imports.ts) after the
   * operation and before the slot. Returns the warnings that check gives
   * the edit, or false, having taken nothing, when it first finished a
   * release a boot or an earlier write left unfinished: the caller runs it
   * again, since the release awaited storage. */
  async takeViewSlot(
    request: Request,
    identity: PageIdentity,
    op: Record<string, unknown> & { view_id: string },
    args: Record<string, unknown>,
    handle: import("./mutations.ts").DocumentHandle,
  ): Promise<false | { warnings: Awaited<ReturnType<typeof viewImportCheck>> }> {
    const viewId = op.view_id;
    requireSupportedSchema(loadedPageValue(this.handle, "document handle").doc());
    let warnings;
    try {
      const sourcesDoc = this.sourcesView();
      const checked = validateViewOperation(op);
      checkViewBindings(handle.doc(), checked, sourcesDoc);
      warnings = await viewImportCheck(checked, {
        sourcesDoc,
        readImports: this.moduleReader(),
      });
    } catch (error) {
      throw viewRefusal(error);
    }
    const taken = await this.viewSlot(async () => {
      const listed = await this.storedViewIds();
      if (!listed.includes(viewId) && listed.length >= MAX_VIEWS)
        throw Object.assign(
          new HttpError(
            400,
            `A Page holds up to ${MAX_VIEWS} views, and this one holds ${listed.join(", ")}. Rewrite one of them with set_view and its view_revision.`,
            "view_limit",
          ),
          { details: { view_ids: listed } },
        );
      // The journal's own check stays the check of record; this one is
      // generous, so it refuses before the slot.
      await requireJournalRoom(this.ctx.storage, {
        bytes: 2 * operationEntryBytes("", args) + 4096,
      });
      // Access can change while the view list is read. The credential is the
      // request's own, so it names the principal the write is attributed to,
      // or the write is refused.
      const current = await authenticate(request, this.env);
      if (current.principal !== identity.principal)
        throw new HttpError(403, "Document access denied");
      loadedPageValue(this.policy, "access policy").account(current, true);
      const entry = await this.viewEntry(viewId);
      try {
        // Until a release a boot or an earlier write left unfinished ends,
        // the id takes no write.
        if (entry.state.name === "releasing") {
          try {
            await this.viewEvent(viewId, { type: "release" });
          } catch (error) {
            logFailure(error, "view-release");
            throw new HttpError(
              503,
              `The view "${viewId}" is still being cleared after a failed write. Try again shortly.`,
              "view_unavailable",
            );
          }
          return false;
        }
        await this.viewEvent(viewId, { type: "create", recorded: listed.includes(viewId) });
        return true;
      } finally {
        this.forgetIdleView(viewId);
      }
    });
    return taken ? { warnings } : false;
  }

  /** A reader of module imports for one write's import check, over this
   * Page's warm source-bytes LRU with R2 fallback (view-imports.ts). */
  moduleReader() {
    const cache = this.sourceBytesCache();
    return createModuleReader({
      get: cache ? (assetId) => cache.readModuleObject(assetId) : undefined,
      onError: (error) => logFailure(error, "view-module-read"),
    });
  }

  /**
   * One edit_page set_view: the view's document (model/view-doc.ts),
   * written through the journal. The caller holds edit access. Like a source
   * write, it names the Page `revision` it read, fenced like any edit_page
   * write, and never conflicts with a Page change; the operation's
   * `view_revision` is the revision it checks instead.
   *
   * A journaled write to this view whose apply didn't finish is replayed
   * first. For a new intent, `prepare` checks the operation, its spec
   * (shared/view-spec.ts) and its bindings against the Page's sources,
   * then, in the slot queue, the view cap and the caller's access, and only
   * then creates the view's document when the Page has none under this id
   * (view-lifecycle.ts). Until then the journal reads the fixed genesis
   * and the host holds no entry for the view. The journal's room is checked
   * before the slot too, so a write that fails after it fails from I/O or a
   * crash: its slot stays unlisted until a write lands, and the next boot
   * releases it if none does. A view whose key names a format this build
   * doesn't write is refused first. The receipt's `view_revision` is the
   * view's revision after the write; an exact retry replays it.
   */
  async writeView(request: Request, identity: PageIdentity, body: PageToolCall) {
    const args = body.arguments ?? {};
    const raw: unknown = Array.isArray(args.operations) ? args.operations[0] : undefined;
    // The view id names the document, so it is checked before anything
    // else; the rest is checked in `prepare`, against the stored view.
    try {
      if (!isMap(raw) || !validViewId(raw.view_id)) validateViewOperation(raw);
    } catch (error) {
      throw viewRefusal(error);
    }
    if (!isMap(raw) || !validViewId(raw.view_id)) throw Error("Missing validated view ID");
    const viewId = raw.view_id;
    const op = { ...raw, view_id: viewId };
    const doc = keyedDoc(VIEW_MODULE, viewId);
    const unsupported = await this.viewFormatRefusal(viewId);
    if (unsupported) throw unsupported;
    // Stored as the view's producer, so the retry fingerprint covers it, as
    // a source's does.
    const agent = agentFromProvenance(
      "clientProvenance" in identity ? identity.clientProvenance : undefined,
    );
    const uuid =
      this.views?.get(viewId)?.uuid ??
      (await viewDocUuid(loadedPageValue(this.metadata, "metadata").pageId, viewId));
    if (this.viewDoc(viewId) && this.pageEditable())
      await recoverDocumentMutations(
        this.ctx.storage,
        loadedPageValue(this.views?.get(viewId)?.handle, "view handle"),
        () => this.flush(),
        doc,
      );
    let genesis: A.Doc<Record<string, unknown>> | undefined;
    let viewRevision: string | undefined;
    let warnings: Awaited<ReturnType<typeof viewImportCheck>> = [];
    const handle: import("./mutations.ts").DocumentHandle = {
      doc: () => this.viewDoc(viewId) ?? (genesis ??= VIEW_MODULE.derived.genesis(uuid)),
      update: (fn, options) =>
        loadedPageValue(this.views?.get(viewId)?.handle, "view handle").update(fn, options),
    };
    try {
      const receipt = await documentMutation({
        storage: this.ctx.storage,
        hostActorPrefix: loadedPageValue(this.plain, "sync host").hostActorPrefix,
        handle,
        doc,
        // edit_page's nonces share one lane, whichever document a batch writes.
        lane: PAGE_DOC,
        pageId: loadedPageValue(this.metadata, "metadata").pageId,
        operation: body.operation,
        args,
        identity,
        agent,
        // The Page's stamp gates every document of the Page, as SyncHost's
        // gate does, so it is checked before the intent is journaled. A
        // recorded receipt still replays.
        guard: (input) => {
          requireSupportedSchema(loadedPageValue(this.handle, "document handle").doc());
          return input;
        },
        schemaDoc: () => loadedPageValue(this.handle, "document handle").doc(),
        pageHeads: () => A.getHeads(loadedPageValue(this.handle, "document handle").doc()),
        prepare: async () => {
          // A release this write finishes first awaits storage, so every
          // check runs again after it, from the top. A release only runs
          // from `releasing`, so the second pass takes the slot or refuses.
          let taken;
          while (!(taken = await this.takeViewSlot(request, identity, op, args, handle)));
          ({ warnings } = taken);
        },
        apply: (draft, effectiveArgs) => {
          try {
            const edit = setView(
              viewDocument(draft),
              Array.isArray(effectiveArgs.operations) ? effectiveArgs.operations[0] : undefined,
              {
                catalogRevision: LIBRARY_CATALOG_REVISION,
                sourcesDoc: this.sourcesView(),
                by: authorOf(publicIdentity(identity), agent),
              },
            );
            viewRevision = edit.view_revision;
            // The import check's findings, journaled with the receipt.
            return { edits: [warnings.length ? { ...edit, warnings } : edit] };
          } catch (error) {
            throw viewRefusal(error);
          }
        },
        receiptFields: async () => ({ view_revision: viewRevision }),
        flush: () => this.flush(),
      });
      // The preview link is minted when forming the authorized response,
      // outside the persisted receipt: each retry gets a fresh unspent URL,
      // flag changes take effect immediately, Project content and ineligible
      // credentials get none, and a minting failure never fails the save.
      const preview =
        receipt &&
        !body.project_content &&
        renderLinksEnabled(this.env) &&
        canIssueRenderLink(identity) &&
        pageState(this.metadata) === "active"
          ? await this.viewPreview(identity, viewId)
          : undefined;
      return preview ? { ...receipt, preview } : receipt;
    } finally {
      if (genesis) A.free(genesis);
    }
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

  /** The state page-lifecycle.ts reads: the installed record, the
   * memory-only commit phase and the deletion barrier flag.
   */
  lifecycleState() {
    return hostState({
      metadata: this.metadata,
      pending: this.pendingLifecycle,
      deletionFinished: this.deletionFinished,
    });
  }

  /** The Page's current lifecycle state, projected into the owner's Catalog
   * even when a retry replays an older receipt.
   */
  lifecycleCurrent() {
    const state = pageState(this.metadata);
    return {
      page_id: loadedPageValue(this.metadata, "metadata").pageId,
      state,
      revision: loadedPageValue(this.metadata, "metadata").lifecycleRevision ?? 0,
      ...(state !== "deleted" &&
        (this.handle || this.pageTitle() !== undefined) && {
          title: catalogTitle(this.pageTitle()),
        }),
      ...(state === "trashed" && publicTrash(trashedMetadata(this.metadata))),
    };
  }

  lifecycleResponse(receipt: unknown) {
    return json({ receipt, current: this.lifecycleCurrent() });
  }

  /** Interpret an owner Catalog's trash, restore or purge request. run() has
   * settled any pending commit, hidden a trashed Page from everyone without a
   * grant, and loaded a trashed Page's document. This observes what the
   * transition reads, steps page-lifecycle, and runs its effects in order.
   */
  async lifecycle(
    request: Request,
    identity: PageIdentity,
    route: keyof typeof LIFECYCLE_OPERATIONS,
  ) {
    requireWrite(identity);
    const owner = pageRelation(this.metadata, identity.principal) === "owner";
    const actor = owner
      ? "owner"
      : this.disclosesDeletion(identity.principal)
        ? "member"
        : "stranger";
    // A non-owner is refused before the body is read.
    if (!owner) {
      const type = route === "purge" ? "purgeConfirm" : route;
      return this.lifecycleReply(
        pageLifecycle.step(this.lifecycleState(), { type, actor }).response,
      );
    }
    const args = await pageArguments(request);
    if (args.page_id !== loadedPageValue(this.metadata, "metadata").pageId)
      throw new HttpError(400, "Invalid page_id");
    const type =
      route !== "purge" ? route : args.action === "preview" ? "purgePreview" : "purgeConfirm";
    const event: LifecycleRequestEvent = { type, actor };
    const context: LifecycleContext = { identity };
    if (event.type !== "purgePreview") {
      const key = await operationKey(args, identity, "lifecycle");
      // The Catalog adds compare-and-set controls; they never change identity.
      const { expected_revision: _expected, replay_only: _replay, ...requested } = args;
      const digest = await fingerprint(LIFECYCLE_OPERATIONS[route], requested, identity);
      const recorded = await this.ctx.storage.get<LifecycleJournalEntry>(lifecycleReceiptKey(key));
      Object.assign(context, { key, digest, recorded });
      event.key = !recorded ? "fresh" : recorded.fingerprint === digest ? "recorded" : "conflict";
      if (recorded && event.key === "recorded") event.recorded = summarizeReceipt(recorded.receipt);
      if (args.expected_revision !== undefined) {
        // A malformed revision never matches, so it is superseded like a
        // request whose slot the Catalog could not hold.
        if (
          typeof args.expected_revision === "number" &&
          Number.isSafeInteger(args.expected_revision) &&
          args.expected_revision >= 0
        )
          event.expected = args.expected_revision;
        else event.replayOnly = true;
      }
      if (args.replay_only === true) event.replayOnly = true;
      if (
        event.type === "purgeConfirm" &&
        pageState(this.metadata) === "deleted" &&
        loadedPageValue(this.metadata, "metadata").deletion
      )
        event.deletion = summarizeReceipt(
          loadedPageValue(this.deletionReceipt(), "deletion receipt"),
        );
    }
    // A comments guard compares against the loaded comments document, which
    // a record in a format this build doesn't write never opens.
    if (type === "trash" && Array.isArray(args.base_comment_heads) && !this.formatRefusal())
      await this.loadComments();
    // A caller's trash may name a revision handle, resolved here through the
    // same fence as an edit, before the head guard: a malformed one is
    // invalid, and one that is unknown, pruned, or minted at or before the
    // receipt horizon needs a fresh read. A browser session names the heads it
    // shows instead (BROWSER_TRASH_GUARD; the gateway refuses them from any
    // other credential), never both. delete_project's own trash sends heads
    // with base_comment_heads.
    let callerHeads: unknown;
    if (type === "trash" && args.base_comment_heads === undefined && args.base_heads !== undefined)
      callerHeads = args.revision === undefined ? args.base_heads : "invalid";
    else if (
      type === "trash" &&
      args.base_comment_heads === undefined &&
      args.revision !== undefined
    )
      try {
        const { horizon } = await revisionClock(this.ctx.storage);
        callerHeads = await fencedHeads(this.ctx.storage, PAGE_DOC, args.revision, horizon);
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "invalid_revision"
        )
          callerHeads = "invalid";
        else if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "resync_required"
        )
          callerHeads = "unknown";
        else throw error;
      }
    const callerCheck = (doc: A.Doc<unknown>): HeadsCheck =>
      callerHeads === "invalid"
        ? "invalid"
        : callerHeads === "unknown"
          ? "unknown"
          : headsCheck(doc, callerHeads);
    let state = this.lifecycleState();
    if (
      event.type === "purgeConfirm" &&
      event.key === "fresh" &&
      state.name === "trashed" &&
      !isSuperseded(state, event)
    ) {
      const verified = this.metadata;
      // Null for a Page whose documents this host doesn't open.
      const doc = this.handle?.doc() ?? null;
      event.preview = await checkPurgePreview(
        this.ctx.storage,
        trashedMetadata(verified),
        doc,
        identity.principal,
        args.preview_token,
      );
      // Verification awaited crypto and storage. Recheck the live document and
      // record in the same synchronous step that tombstones the Page. While
      // trashed the policy refuses every sync write, so this only catches a
      // change accepted before Trash that applied late.
      if (
        event.preview === "valid" &&
        (this.metadata !== verified ||
          (doc &&
            !sameHeads(
              A.getHeads(loadedPageValue(this.handle, "document handle").doc()),
              A.getHeads(doc),
            )))
      )
        event.preview = "changed";
      state = this.lifecycleState();
    }
    // No await from the head guard to the policy-visible record.
    if (event.type === "trash") {
      const unopened = Boolean(this.formatRefusal());
      // A caller's trash: a Page whose documents this host doesn't open has
      // no revision to match, so a trash without one proceeds and one with
      // it is invalid. delete_project's own trash sends base_comment_heads,
      // null when the deletion read a record whose documents this host
      // doesn't open; it applies only while the host still opens exactly
      // what the deletion read, at those heads.
      const checks: HeadsCheck[] =
        args.base_comment_heads === undefined
          ? [
              this.handle
                ? callerCheck(this.handle.doc())
                : unopened && callerHeads === undefined
                  ? "absent"
                  : "invalid",
            ]
          : (args.base_comment_heads === null) !== unopened
            ? ["mismatch"]
            : unopened
              ? ["absent"]
              : [
                  this.handle ? headsCheck(this.handle.doc(), args.base_heads) : "invalid",
                  commentHeadsCheck(this.commentsHandle?.doc(), args.base_comment_heads),
                ];
      event.heads = checks.includes("invalid")
        ? "invalid"
        : checks.includes("mismatch")
          ? "mismatch"
          : checks[0];
    }
    const result = pageLifecycle.step(state, event);
    if (result.effects.length) {
      this.prepareLifecycle(type, state, context);
      await this.applyLifecycle(result.effects, context);
    }
    return this.lifecycleReply(result.response, context);
  }

  /** Build the records a transition commits: the next record, its receipt,
   * and the pending commit that `begin` installs.
   */
  prepareLifecycle(
    type: LifecycleRequestEvent["type"],
    state: PageLifecycleState,
    context: LifecycleContext,
  ) {
    if (type === "purgePreview") return;
    const key = loadedPageValue(context.key, "operation key");
    const digest = loadedPageValue(context.digest, "operation digest");
    const identity = loadedPageValue(context.identity, "request identity");
    const metadata = loadedPageValue(this.metadata, "metadata");
    const pageId = metadata.pageId;
    const revision = metadata.lifecycleRevision ?? 0;
    if (type === "trash") {
      if (state.name === "trashed") {
        context.record = this.lifecycleRecord(
          "trash_page",
          digest,
          trashedMetadata(metadata).trash.receipt,
        );
        context.receipt = context.record.receipt;
        return;
      }
      const now = new Date().toISOString();
      const receipt: LifecycleReceipt = {
        page_id: pageId,
        state: "trashed",
        trashed: true,
        title: catalogTitle(this.pageTitle()),
        trashed_at: now,
        trashed_by: identity.principal,
        trash_root_id: pageId,
      };
      const next = {
        ...metadata,
        deleted: true,
        lifecycleRevision: revision + 1,
        trash: trashRecord({ pageId, principal: identity.principal, now, receipt }),
        // Builds that predate Trash read only `deletion`: their delete retry
        // conflicts, and a fresh key completes an ordinary permanent deletion.
        deletion: { key, fingerprint: digest, receipt: { page_id: pageId, deleted: true } },
      };
      context.next = next;
      context.pending = {
        operation: "trash_page",
        key,
        record: this.lifecycleRecord("trash_page", digest, receipt, revision + 1),
        metadata: next,
      };
      context.receipt = receipt;
      return;
    }
    if (type === "restore") {
      const title = catalogTitle(this.pageTitle());
      if (state.name === "active") {
        context.record = this.lifecycleRecord("restore_page", digest, {
          page_id: pageId,
          state: "active",
          restored: false,
          title,
        });
        context.receipt = context.record.receipt;
        return;
      }
      const { trash: _trash, deletion: _deletion, ...rest } = metadata;
      const next = { ...rest, deleted: false, lifecycleRevision: revision + 1 };
      // Where the Page returns is the owner's Catalog's decision; it adds the
      // location to this receipt.
      const receipt: LifecycleReceipt = {
        page_id: pageId,
        state: "active",
        restored: true,
        title,
        restored_at: new Date().toISOString(),
      };
      context.pending = {
        operation: "restore_page",
        key,
        record: this.lifecycleRecord("restore_page", digest, receipt, revision + 1),
        metadata: next,
      };
      context.receipt = receipt;
      return;
    }
    // A deleted record repeats its barriers; nothing new is recorded.
    if (type === "purgeConfirm" && state.name === "trashed") {
      const receipt = { page_id: pageId, deleted: true, purged: true };
      context.next = {
        ...metadata,
        lifecycleRevision: revision + 1,
        purged: { purged_at: new Date().toISOString(), purged_by: identity.principal },
        deletion: { key, fingerprint: digest, receipt },
      };
      context.pending = {
        operation: "purge_page",
        key,
        record: this.lifecycleRecord("purge_page", digest, receipt, revision + 1),
      };
      context.receipt = receipt;
    }
  }

  /** Run page-lifecycle effects in order. If one fails, a begun phase stays in
   * `pendingLifecycle` and the next request repeats its sequence (commitOk).
   */
  async applyLifecycle(effects: readonly LifecycleEffect[], context: LifecycleContext = {}) {
    for (const effect of effects) await this.lifecycleEffect(effect, context);
  }

  async lifecycleEffect(effect: LifecycleEffect, context: LifecycleContext) {
    const pending = this.pendingLifecycle;
    switch (effect.type) {
      case "withdrawAccess":
        // Access is withdrawn before the record is durable, like an ACL
        // reduction. Disconnected peers rebroadcast profiles as they close.
        this.metadata = loadedPageValue(context.next, "next lifecycle record");
        return;
      case "begin":
        this.pendingLifecycle = loadedPageValue(context.pending, "pending lifecycle");
        return;
      case "restrictIndex":
        // Removes non-owner listing rows before the record is durable.
        if (catalogIndexEpoch(this.env))
          await this.restrictIndex(loadedPageValue(this.metadata, "metadata"), undefined);
        return;
      case "putRecord":
        if (!effect.receipt) await this.ctx.storage.put("host/document", this.metadata);
        else if (pending)
          await this.commitLifecycle(
            pending.key,
            pending.record,
            effect.record ? (pending.metadata ?? this.metadata) : undefined,
          );
        else
          await this.commitLifecycle(
            loadedPageValue(context.key, "operation key"),
            loadedPageValue(context.record, "lifecycle receipt"),
          );
        return;
      case "sync":
        await this.ctx.storage.sync();
        return;
      case "install":
        if (context.intent) {
          this.metadata = context.intent.metadata;
          this.observeActivity();
        } else this.metadata = loadedPageValue(pending?.metadata, "pending lifecycle metadata");
        return;
      case "refreshAccess":
        loadedPageValue(this.plain, "sync host").refresh();
        this.activity?.prune();
        return;
      case "projectTitle":
        // The restore commit already recorded the observation. Deliver it
        // with its original time, including after a retry or a restart.
        await this.deliverTitleProjection();
        this.searchPush?.request();
        this.searchPush?.pump();
        this.commentInbox?.request();
        this.commentInbox?.pump();
        return;
      case "retireIndex":
        await this.retireIndex();
        // A trashed Page leaves its readers' search indexes once its record
        // is durable. A deletion stopped the writer at `closePolicy` or
        // `dropDocument`; retireIndex sends its removals.
        if (pageState(this.metadata) === "trashed") {
          this.searchPush?.request();
          this.searchPush?.pump();
          this.commentInbox?.request();
          this.commentInbox?.pump();
        }
        return;
      case "closePolicy":
        this.contentActivity?.stop();
        this.projectLease?.stop();
        this.pageCard?.stop();
        this.searchPush?.stop();
        this.commentInbox?.stop();
        this.scheduledAlarmAt = undefined;
        this.unwatchContent();
        this.activity?.close();
        loadedPageValue(this.plain, "sync host").disconnectAll();
        return;
      case "deleteDocument": {
        await this.forgetContent();
        // Every document goes together: the Page, its comments, its sources
        // and its views. From metadata and the view list, not loaded
        // handles: a deleted Page boots without them.
        const sourcesId =
          (recordNamesSources(this.metadata) || this.sourcesHandle) &&
          (await this.sourcesDocumentId());
        // Every listed view, and any served whose record step didn't finish.
        const viewIds = new Set([
          ...(await this.storedViewIds()),
          ...this.servedViews().map(([viewId]) => viewId),
        ]);
        const viewDocumentIds = [];
        for (const viewId of viewIds)
          viewDocumentIds.push(
            derivedDocumentId(
              this.views?.get(viewId)?.uuid ??
                (await viewDocUuid(loadedPageValue(this.metadata, "metadata").pageId, viewId)),
            ),
          );
        await loadedPageValue(this.repo, "document repository").delete(
          loadedPageValue(this.metadata, "metadata").documentId,
        );
        if (this.commentsUuid)
          await loadedPageValue(this.repo, "document repository").delete(
            commentsDocumentId(this.commentsUuid),
          );
        if (sourcesId) await loadedPageValue(this.repo, "document repository").delete(sourcesId);
        for (const documentId of viewDocumentIds)
          await loadedPageValue(this.repo, "document repository").delete(documentId);
        this.dropSources();
        this.dropViews();
        // Before the asset prefix goes, so no summary or cached bytes land after it.
        this.datasetSummariesClosed = true;
        this.datasetSummaries?.close();
        this.sourceBytesClosed = true;
        this.sourceBytes?.close();
        await this.deleteAssets();
        await loadedPageValue(this.plain, "sync host").forget(
          [
            loadedPageValue(this.metadata, "metadata").documentId,
            this.commentsUuid && commentsDocumentId(this.commentsUuid),
            sourcesId,
            ...viewDocumentIds,
          ].filter((id): id is string => typeof id === "string" && id.length !== 0),
        );
        // After the documents: a restart that still finds the list repeats
        // the deletes above.
        await clearPrefixes(this.ctx.storage, [VIEW_KEY_PREFIX, RENDER_LINK_PREFIX]);
        if (loadedPageValue(this.metadata, "metadata").recordStorageMigratedFrom)
          await this.purgeConvertedRecords();
        return;
      }
      case "flush":
        // A deleted document has nothing left to flush; the barrier stays.
        await loadedPageValue(this.plain, "sync host").flush(
          pageState(this.metadata) === "deleted" ? [] : this.documentIds(),
        );
        return;
      case "finishDeletion":
        // Barriers are complete for this process; a restart repeats them.
        this.deletionFinished = true;
        return;
      case "dropDocument":
        // A tombstone deletes the Page as a purge does.
        await this.forgetContent();
        this.handle = undefined;
        this.commentsHandle = undefined;
        this.dropSources();
        this.dropViews();
        return;
      case "loadDocument":
        await this.loadDocument();
        return;
      case "importDocument": {
        const intent = loadedPageValue(context.intent, "creation intent");
        // An intent whose record names formats this build doesn't write
        // imports nothing: its record installs and the host refuses it.
        if (!recordFormatsWritten(intent.metadata)) return;
        // A replayed creation may find the document stored already.
        loadedPageValue(this.plain, "sync host").serve(
          intent.metadata.documentId,
          PAGE_MODULE.kind,
        );
        this.handle = await loadedPageValue(this.repo, "document repository").import(intent.bytes, {
          docId: intent.metadata.documentId,
        });
        await this.loadComments();
        await this.watchContent();
        // Before its record is installed, `install` starts presence instead.
        if (this.metadata) this.observeActivity();
        return;
      }
      case "deleteCreation":
        await this.ctx.storage.delete("host/creation");
        return;
      case "end":
        this.pendingLifecycle = undefined;
        return;
      default:
        throw new Error("Unknown lifecycle effect");
    }
  }

  /** Repeat a pending commit's sequence from its first step (commitOk). A
   * failure leaves the phase for the next request.
   */
  async settleLifecycle() {
    const { effects } = pageLifecycle.step(this.lifecycleState(), { type: "commitOk" });
    await this.applyLifecycle(effects);
  }

  /** The HTTP reply a page-lifecycle response describes. */
  async lifecycleReply(
    replyFromMachine: LifecycleResponse | undefined,
    context: LifecycleContext = {},
  ) {
    const response = loadedPageValue(replyFromMachine, "lifecycle response");
    if ("error" in response) {
      if (response.status >= 500) return json({ error: response.error }, response.status);
      const error = new HttpError(response.status, response.error, response.code);
      // A trash refused for a stale or unknown revision names the live one, as
      // an edit refusal does.
      if (["stale_revision", "resync_required"].includes(response.code ?? "") && this.handle)
        Object.assign(error, { details: { current_heads: A.getHeads(this.handle.doc()) } });
      const reply = errorResponse(await this.agentRefusal(error), "page-lifecycle");
      // Every refusal before the record changes lets the Catalog release its
      // reservation, as for a rejected creation.
      if (response.beforeChange) reply.headers.set("x-pages-lifecycle-rejected", "before-change");
      return reply;
    }
    switch (response.reply) {
      case "receipt":
        return this.lifecycleResponse(context.receipt);
      case "recorded": {
        const recorded = loadedPageValue(context.recorded, "recorded receipt");
        if (
          recorded.operation === "trash_page" &&
          this.metadata &&
          pageState(this.metadata) === "trashed" &&
          recorded.revision === (this.metadata.lifecycleRevision ?? 0)
        )
          await this.retireCatalogIndex(this.metadata);
        return this.lifecycleResponse(recorded.receipt);
      }
      case "deletion":
        return this.lifecycleResponse(this.deletionReceipt());
      case "superseded":
        return this.supersededResponse();
      case "preview": {
        // A Page whose documents this host doesn't open is described from
        // its record and the title it last projected. The preview_token
        // binds the content it describes; the preview names no revision.
        const doc = this.handle?.doc() ?? null;
        const metadata = trashedMetadata(this.metadata);
        return json({
          page_id: metadata.pageId,
          ...publicTrash(metadata),
          ...(doc
            ? purgeImpact(metadata, doc, this.commentsView())
            : purgeImpact(metadata, null, undefined, this.pageTitle())),
          ...(await issuePurgePreview(
            this.ctx.storage,
            metadata,
            doc,
            loadedPageValue(context.identity, "preview identity").principal,
          )),
        });
      }
      case "current":
        return json(this.metadata ? this.lifecycleCurrent() : { state: "missing" });
      case "state":
        return json({ state: response.state });
    }
    throw new Error("Unknown lifecycle reply");
  }

  /** The owner's Catalog holds a permanent-deletion tombstone for this Page.
   * Only a trashed record can disagree with it: a build without Trash deleted
   * the document but left the record. Record that deletion so the Page answers
   * like a missing one instead of retrying an absent document.
   */
  async acceptTombstone() {
    const result = pageLifecycle.step(this.lifecycleState(), { type: "tombstone" });
    const context: LifecycleContext = {};
    if (result.effects.length)
      context.next = {
        ...loadedPageValue(this.metadata, "metadata"),
        lifecycleRevision: (loadedPageValue(this.metadata, "metadata").lifecycleRevision ?? 0) + 1,
        purged: { purged_at: new Date().toISOString(), reason: "deleted_by_earlier_build" },
      };
    await this.applyLifecycle(result.effects, context);
    return this.lifecycleReply(result.response);
  }

  deletionReceipt() {
    const deletion = this.metadata?.deletion;
    return deletion && typeof deletion === "object" ? deletion.receipt : undefined;
  }

  lifecycleRecord(
    operation: LifecycleOperation,
    digest: string,
    receipt: LifecycleReceipt,
    revision = loadedPageValue(this.metadata, "metadata").lifecycleRevision ?? 0,
  ) {
    return { operation, fingerprint: digest, revision, receipt, at: Date.now() };
  }

  /** Persist a lifecycle receipt, optionally with the new record, in one
   * multi-key write. Receipts are bounded: the Catalog's expected revision
   * keeps an old request from applying again. A receipt is stamped with the
   * journal time, and pruning raises the receipt horizon to the newest
   * pruned stamp first, so a trash that names a revision handle meets the
   * same fence as an edit once its receipt is gone.
   */
  async commitLifecycle(key: string, record: LifecycleJournalEntry, metadata?: PageHostRecord) {
    const storage = this.ctx.storage;
    const at = await journalTime(storage, record.at);
    const restoredTitle =
      metadata && record.operation === "restore_page" && record.receipt.restored
        ? {
            title: catalogTitle(record.receipt.title),
            observed_at: new Date(at).toISOString(),
            keep: false,
          }
        : undefined;
    if (restoredTitle) {
      // Supersede older observations before waiting for any issued write.
      // Their queued writes and late Catalog acknowledgments are token-fenced.
      this.titleProjection = titleProjection(undefined, {
        type: "restore",
        record: restoredTitle,
      }).state;
      await this.titleStorageTail;
    }
    await storage.put({
      [lifecycleReceiptKey(key)]: { ...record, at },
      ...(metadata && { "host/document": metadata }),
      ...(restoredTitle && { [TITLE_PROJECTION_KEY]: restoredTitle, [PROJECTION_PENDING]: true }),
    });
    const records = await storage.list<LifecycleJournalEntry>({ prefix: "host/lifecycle/" });
    if (records.size <= LIFECYCLE_RECEIPT_LIMIT) return;
    const oldest = [...records]
      .sort(([, a], [, b]) => a.at - b.at)
      .slice(0, records.size - LIFECYCLE_RECEIPT_LIMIT);
    await raiseHorizon(storage, Math.max(...oldest.map(([, value]) => value.at ?? 0)));
    for (const [name] of oldest) await storage.delete(name);
  }

  supersededResponse() {
    // Not recorded: the revision only grows, so a stale expectation stays
    // stale, and the Catalog may retarget a request it has just reserved.
    return this.lifecycleResponse({
      page_id: loadedPageValue(this.metadata, "metadata").pageId,
      superseded: true,
      applied: false,
      state: pageState(this.metadata),
    });
  }

  async register(request: Request, identity: PageIdentity) {
    requireWrite(identity);
    let intent;
    // Only rejections before recording a creation may release the Catalog slot.
    // An interrupted import keeps its immutable bytes and exact request digest.
    try {
      const args = await pageArguments(request);
      requireRegistrationAccount(args, identity);
      if (!validPageId(args.page_id) || (this.ctx.id.name && args.page_id !== this.ctx.id.name))
        throw new HttpError(400, "Invalid page_id");
      requireNonce(args);
      const digest = await fingerprint("register_page", args, identity);
      intent = await this.ctx.storage.get<PageCreationIntent>("host/creation");
      const metadata = this.metadata ?? intent?.metadata;
      if (metadata) {
        if (metadata.owner !== identity.principal)
          throw new HttpError(403, "Document access denied");
        // A completed registration still replays after trashing; the browser
        // treats "Page was deleted" as permanent and forgets its local copy.
        if (pageState(metadata) === "deleted") throw new HttpError(409, "Page was deleted");
        if (metadata.registration !== digest)
          throw new HttpError(
            409,
            "Page already has another creation request",
            "creation_conflict",
          );
      } else {
        const { doc, bytes } = readRegistration(args);
        try {
          // The Page's comments and sources documents derive their ids from
          // the Page id. A draft under one of those ids would be served
          // under two kinds, and its initialization would fail on every
          // boot, so it is refused before the intent is stored. A view's id
          // is open-ended; the view write refuses that collision itself.
          if (typeof args.document_id !== "string") throw new HttpError(400, "Invalid document_id");
          const documentId = args.document_id;
          const derived = [
            commentsDocumentId(await commentsDocUuid(args.page_id)),
            derivedDocumentId(await derivedDocUuid(SOURCES_MODULE.derived.label, args.page_id)),
          ];
          if (derived.some((id) => treeOf(id) === treeOf(documentId)))
            throw new HttpError(
              409,
              "This document_id is one the Page derives for its own comments or sources. Register the draft under a new document id.",
              "document_conflict",
            );
          const metadata = {
            recordStorage: "automerge",
            pageId: args.page_id,
            owner: identity.principal,
            ownerName: identity.displayName,
            documentId: args.document_id,
            comments_doc: await commentsDocUuid(args.page_id),
            // readRegistration admitted the draft in the format this build writes.
            documentFormats: { ...MEMBER_FORMATS },
            deleted: false,
            registration: digest,
            createdReceipt: {
              page_id: args.page_id,
              document_id: args.document_id,
              title: loadedPageValue(doc.title, "registered document title"),
              heads: A.getHeads(doc),
            },
          };
          intent = { metadata, bytes };
          assertIntentSize("host/creation", [bytes], { metadata });
        } finally {
          A.free(doc);
        }
      }
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("status" in error) ||
        typeof error.status !== "number" ||
        ![400, 403, 409, 413].includes(error.status)
      )
        throw error;
      const response = errorResponse(error, "page-registration");
      response.headers.set("x-pages-create-rejected", "before-intent");
      return response;
    }
    if (intent) {
      // Put again on replay in case the prior barrier failed ambiguously.
      await this.ctx.storage.put("host/creation", intent);
      await this.initializeRepo(intent.metadata);
      await this.finishCreation(intent);
    } else await this.flush();
    return json(loadedPageValue(this.metadata, "metadata").createdReceipt, 201);
  }

  async waitForHeads(heads: unknown, declared?: unknown, target = this.handle) {
    if (
      !Array.isArray(heads) ||
      heads.length < 1 ||
      heads.length > 128 ||
      heads.some((head) => typeof head !== "string" || !/^[0-9a-f]{64}$/.test(head))
    )
      throw new HttpError(400, "Invalid heads");
    const handle = loadedPageValue(target, "document handle");
    if (A.hasHeads(handle.doc(), heads)) return;
    const features =
      declared === undefined
        ? []
        : Array.isArray(declared) && declared.every((id) => typeof id === "string")
          ? parseDeclaredFeatures(declared.join(","))
          : null;
    if (!features) throw new HttpError(400, "Invalid schema_features");
    const refusal = () => {
      // The Page's stamp gates both documents.
      const missing = missingFeatures(
        documentFeatures(loadedPageValue(this.handle, "document handle").doc()),
        features,
      );
      return missing.length
        ? withAdmissionReason(schemaUnsupported(missing), "schema_unsupported")
        : null;
    };
    const refused = refusal();
    if (refused) throw refused;
    await new Promise<void>((resolve, reject) => {
      const changed = () => {
        if (A.hasHeads(handle.doc(), heads)) {
          clearTimeout(timer);
          handle.off("heads-changed", changed);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        handle.off("heads-changed", changed);
        reject(
          refusal() ??
            withAdmissionReason(new HttpError(409, MISSING_EDITS_MESSAGE), "receipt_heads_missing"),
        );
      }, 10_000);
      handle.on("heads-changed", changed);
      changed();
    });
  }

  /** The Page, account and member socket quotas. Returns the refusal for a
   * connection over one, or undefined. `replacing` is a wire the new
   * connection will close once admitted; it doesn't count. */
  connectionCapacity(identity: Partial<CompactIdentity>, replacing?: unknown) {
    const full = (message: string) =>
      withAdmissionReason(new HttpError(429, message), "connection_capacity");
    const held =
      this.wires.size - (replacing && [...this.wires].some((wire) => wire === replacing) ? 1 : 0);
    if (held >= 24) return full("Too many connected peers");
    const principals = [...this.wirePrincipals]
      .filter(([wire]) => wire !== replacing)
      .map(([, principal]) => principal);
    if (principals.filter((principal) => principal === identity.principal).length >= 4)
      return full("Too many connections for this account");
    if (
      identity.principal !== loadedPageValue(this.metadata, "metadata").owner &&
      principals.filter(
        (principal) => principal !== loadedPageValue(this.metadata, "metadata").owner,
      ).length >= 20
    )
      return full("Member connection capacity reached");
    return undefined;
  }

  connect(request: Request, identity: PageIdentity, terms: SocketTerms = {}) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError(426, "WebSocket upgrade required");
    // A record in a format this build doesn't write serves no document.
    const unopened = this.formatRefusal();
    if (unopened) return refuseSocket(unopened, identity);
    const epochs = new URL(request.url).searchParams.getAll("activity_epoch");
    if (epochs.length) {
      if (
        epochs.length !== 1 ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(epochs[0])
      )
        throw new HttpError(400, "Invalid activity_epoch");
      // Discovery and the socket must refer to the same resident host.
      // Reject before allocating a socket so the browser rediscovers after a
      // restart instead of permanently rejecting the new host's snapshots.
      if (epochs[0] !== this.activityState().epoch)
        throw withAdmissionReason(
          new HttpError(409, "Page activity session changed; reconnect"),
          "activity_epoch_changed",
        );
    }
    // The build's schema features, for SyncHost's schema gate. A viewer from
    // before the stamp sends none: the baseline.
    const declared = new URL(request.url).searchParams.getAll("schema_features");
    const features = declared.length > 1 ? null : parseDeclaredFeatures(declared[0]);
    if (!features) throw new HttpError(400, "Invalid schema_features");
    // The document formats the client reads, for requireReadableDocuments.
    const formats = new URL(request.url).searchParams.getAll("formats");
    const readable = formats.length > 1 ? null : parseDeclaredFormats(formats[0]);
    if (!readable) throw new HttpError(400, "Invalid formats");
    // A plain socket from a tab that already holds one replaces it, so the
    // stale socket's slot is free for this one — up to the per-sender
    // replacement budget, so two processes sharing a sender ID can't thrash.
    const plainHost = loadedPageValue(this.plain, "sync host");
    // A socket outside presence never takes a requested id: it gets a fresh
    // one and replaces nothing, so it cannot displace a member's tab that
    // shares its principal and driver.
    const sender =
      terms.ephemeral === false
        ? plainHost.sender(identity, null)
        : plainHost.sender(identity, new URL(request.url).searchParams.get("sender"));
    if (sender.replaces && !plainHost.canReplace(identity, sender.senderId)) {
      return refuseSocket(
        withAdmissionReason(
          new HttpError(429, "Too many reconnections for this tab"),
          "connection_capacity",
        ),
        identity,
      );
    }
    const capacity = this.connectionCapacity(identity, sender.replaces?.wire);
    if (capacity) return refuseSocket(capacity, identity);
    try {
      requirePlainSyncClient(request);
      requireReadableDocuments(
        readable,
        loadedPageValue(
          recordDocumentFormats(loadedPageValue(this.metadata, "metadata")),
          "document format record",
        ),
        terms.requiredTypes,
      );
    } catch (error) {
      return refuseSocket(error, identity);
    }
    return this.connectPlain(request, identity, features, sender, readable, terms);
  }

  /** connect()'s socket. HTTP authentication already named the
   * principal; the socket speaks plain Automerge sync (sync/wire.ts), and
   * PlainSync checks access on every frame. No handshake, no signing key.
   * `sender` is PlainSync.sender's decision for this socket's presence id,
   * `formats` the document formats its client declared it reads, and
   * `terms` how it differs from a signed-in reader's socket. */
  connectPlain(
    request: Request,
    identity: PageIdentity,
    features: string[],
    sender: ReturnType<import("./plain-sync.ts").PlainSync["sender"]>,
    formats: import("../model/document-types.ts").FormatPair[],
    terms: SocketTerms = {},
  ) {
    const presence = terms.ephemeral !== false;
    const pair = socketPair();
    const client = pair[0],
      socket = pair[1];
    const syncUsage = {
      surface: "browser-sync",
      identity,
      labels: requestClient(request),
      pageId: this.metadata?.pageId,
    };
    const started = Date.now();
    // Validate admission before calling `ctx.acceptWebSocket`, so a refused
    // connection never enters the runtime's hibernatable socket table.
    let admittedAccess;
    let admittedExpiresAt;
    try {
      admittedAccess = loadedPageValue(this.policy, "access policy").account(identity);
      admittedExpiresAt = loadedPageValue(this.policy, "access policy").leaseExpiresAt(identity);
    } catch (error) {
      socket.accept();
      logAdmissionDenied(error, { stage: "native", identity });
      logUsage(
        {
          action: "sync.open",
          ...syncUsage,
          admitted: false,
          outcome: admissionReason(error),
          latencyMs: 0,
        },
        this.env,
      );
      try {
        socket.close(admissionCloseCode(error), admissionCode(error));
      } catch {
        /* Already closed. */
      }
      return socketUpgrade(client);
    }
    // A socket that renews its own credential stays resident: the
    // hibernated path re-authenticates with an OIDC session check only. So
    // does a socket with any other term, which a hibernated socket's
    // attachment does not carry.
    const resident =
      terms.renew !== undefined ||
      terms.readOnly !== undefined ||
      terms.readableKinds !== undefined ||
      terms.ephemeral !== undefined ||
      terms.requiredTypes !== undefined;
    const sessionCheck = resident ? null : (this.oidcSessionChecks?.get(identity) ?? null);
    const reauthAt = started + OIDC_REAUTH_MS;
    const projectBound =
      Number.isFinite(admittedExpiresAt) &&
      this.projectAccess?.valid_until === admittedExpiresAt &&
      admissionReason(leaseExpiryError(identity, admittedExpiresAt)) === "project_lease_expired";
    const attachment =
      this.supportsHibernation() && sessionCheck
        ? encodeSocketAttachment({
            senderId: sender.senderId,
            started,
            expiresAt: admittedExpiresAt,
            reauthAt,
            projectBound,
            joined: [],
            features,
            formats,
            access: {
              generation: admittedAccess.generation,
              role: admittedAccess.role,
              canWrite: admittedAccess.canWrite,
              canComment: admittedAccess.canComment,
              trashed: admittedAccess.trashed,
            },
            identity,
            sessionCheck,
            usageState: { name: "open", nextAt: started + 30_000 },
            pageId: this.metadata?.pageId,
          })
        : null;
    // Verify the slimmed attachment identity still satisfies policy before
    // registering the socket with `ctx.acceptWebSocket`.
    let parsedAttachment = attachment ? parseSocketAttachment(attachment) : null;
    if (parsedAttachment) {
      try {
        loadedPageValue(this.policy, "access policy").account(parsedAttachment.identity);
      } catch {
        parsedAttachment = null;
      }
    }

    if (parsedAttachment) {
      this.ctx.acceptWebSocket(socket);
      socket.serializeAttachment(attachment);
      this.rehydrated = true;
      let entry;
      try {
        entry = this.attachHibernatedSocket({
          ws: socket,
          att: parsedAttachment,
          labels: syncUsage.labels,
          rehydrated: false,
        });
      } catch (error) {
        try {
          socket.close(admissionCloseCode(error), admissionCode(error));
        } catch {
          /* Already closed. */
        }
        throw error;
      }
      this.persistSocketAttachment(entry);
      if (sender.replaces && !sender.replaces.closed) {
        loadedPageValue(this.plain, "sync host").recordReplacement(identity, sender.senderId);
        const replaced = plainSessionReplaced();
        logAdmissionDenied(replaced, { stage: "native", identity });
        sender.replaces.transport.close(admissionCloseCode(replaced), admissionCode(replaced));
      }
      const projectDeadline = this.nextProjectLeaseDeadline();
      if (projectDeadline !== null) this.ensureProjectLease().leaseBound(projectDeadline);
      logUsage(
        {
          action: "sync.open",
          ...syncUsage,
          admitted: true,
          outcome: "ok",
          latencyMs: Date.now() - started,
        },
        this.env,
      );
      const activity = this.activityState();
      if (!this.storedActivity && !this.storageRefusal()) {
        this.storedActivity = { epoch: activity.epoch, revision: activity.revision };
        const saveEpoch = this.ctx.storage
          .put(ACTIVITY_EPOCH_KEY, this.storedActivity)
          .catch(() => {});
        if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(saveEpoch);
        else void saveEpoch;
      }
      this.broadcastProfiles();
      this.broadcastActivity();
      this.broadcastActorSnapshot();
      const alarm = this.scheduleNextAlarm();
      if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(alarm);
      else void alarm;
      return socketUpgrade(client);
    }

    // Resident fallback when the credential is not an OIDC session with a
    // derived lookup, the runtime lacks WebSocket hibernation, the serialized
    // attachment exceeds Cloudflare's 2 KiB cap, or the slimmed attachment
    // identity does not satisfy policy.
    socket.accept();
    const conn = loadedPageValue(this.plain, "sync host").accept(socket, identity, {
      features,
      formats,
      senderId: sender.senderId,
      readableKinds: terms.readableKinds,
      readOnly: terms.readOnly,
      ephemeral: terms.ephemeral,
    });
    const wire = {
      disconnect: async (code?: number, reason?: string) =>
        conn.transport.close(code ?? 1000, reason ?? "Disconnected"),
    };
    conn.wire = wire;
    // After the new socket is in: the replaced one's close releases its slot.
    if (sender.replaces && !sender.replaces.closed) {
      loadedPageValue(this.plain, "sync host").recordReplacement(identity, sender.senderId);
      const replaced = plainSessionReplaced();
      logAdmissionDenied(replaced, { stage: "native", identity });
      sender.replaces.transport.close(admissionCloseCode(replaced), admissionCode(replaced));
    }
    this.wires.add(wire);
    this.wirePrincipals.set(wire, identity.principal);
    // Lease: each socket owns its own expiry timer in its own request context.
    // When an API key or Project lease extends `conn.expiresAt`, this timer
    // wakes at the prior deadline, sees `conn.expiresAt > Date.now()`, and
    // re-arms itself without another request taking over the timer. A deadline
    // past setTimeout's range also re-arms in steps.
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const armExpiry = () => {
      clearTimeout(expiry);
      if (typeof conn.expiresAt !== "number" || !Number.isFinite(conn.expiresAt)) return;
      const left = conn.expiresAt - Date.now();
      expiry = setTimeout(
        () => {
          if (typeof conn.expiresAt !== "number" || !Number.isFinite(conn.expiresAt)) return;
          if (conn.expiresAt > Date.now()) {
            armExpiry();
            return;
          }
          const error = leaseExpiryError(conn.identity ?? {}, conn.expiresAt);
          void wire.disconnect(admissionCloseCode(error), admissionCloseReason(error));
        },
        Math.max(1, Math.min(left, 2 ** 30)),
      );
    };
    armExpiry();
    const projectLease = this.ensureProjectLease();
    const projectDeadline = this.nextProjectLeaseDeadline();
    if (projectDeadline !== null) projectLease.leaseBound(projectDeadline);
    const renew = terms.renew ?? (() => authenticate(request, this.env));
    const renewal = setInterval(() => {
      void (async () => {
        const renewed = await renew();
        if (conn.closed) return;
        if (renewed.principal !== identity.principal || renewed.canWrite !== identity.canWrite)
          throw new PermissionDenied("Credential changed");
        loadedPageValue(this.plain, "sync host").renew(conn, renewed);
        armExpiry();
        const deadline = this.nextProjectLeaseDeadline();
        if (deadline !== null) projectLease.leaseBound(deadline);
      })().catch((error) => wire.disconnect(admissionCloseCode(error), admissionCode(error)));
    }, 15_000);
    const disconnected = new Promise((resolve) => conn.transport.onClose(resolve));
    const usageSession = new UsageSession({
      ...syncUsage,
      owner: loadedPageValue(this.metadata, "metadata").owner,
      env: this.env,
      ctx: this.ctx,
    });
    usageSession.event("admit");
    conn.transport.onClose((detail) => {
      usageSession.event("close");
      clearTimeout(expiry);
      clearInterval(renewal);
      this.wires.delete(wire);
      this.wirePrincipals.delete(wire);
      if (
        !this.extendingLeases &&
        this.projectLease &&
        this.projectLease.state.name !== "idle" &&
        this.nextProjectLeaseDeadline() === null
      )
        this.projectLease.socketsGone();
      if (this.hibernated.size > 0) void this.scheduleNextAlarm();
      if (presence) {
        this.activity?.prune();
        this.broadcastProfiles();
      }
      const closeCode =
        !detail?.peer &&
        typeof detail?.code === "number" &&
        Number.isSafeInteger(detail.code) &&
        detail.code >= 1000 &&
        detail.code <= 4999
          ? detail.code
          : undefined;
      const closeReason = syncCloseReason(detail);
      logUsage(
        {
          action: "sync.close",
          ...syncUsage,
          latencyMs: Date.now() - started,
          ...(closeCode !== undefined && { closeCode }),
          ...(closeReason && { closeReason, outcome: closeReason }),
        },
        this.env,
      );
    });
    logUsage(
      {
        action: "sync.open",
        ...syncUsage,
        admitted: true,
        outcome: "ok",
        latencyMs: Date.now() - started,
      },
      this.env,
    );
    // A socket outside presence starts no presence, activity or inbox work:
    // it keeps only its lease and its usage session.
    if (presence) {
      this.broadcastProfiles();
      this.broadcastActivity();
      this.broadcastActorSnapshot();
    }
    this.ctx.waitUntil(
      Promise.all([
        disconnected,
        presence && this.contentActivity?.serve(disconnected),
        presence && this.commentInbox?.serve(disconnected),
        projectLease.serve(disconnected),
        usageSession.serve(disconnected),
      ]),
    );
    return socketUpgrade(client);
  }
}
