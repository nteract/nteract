import { LISTING_FENCE, memberListingEnabled } from "./member-listing.ts";
import { timingFor, withOpenTiming } from "./server-timing.ts";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as A from "@automerge/automerge";
import type { HostEnv } from "./host-env.ts";
import type { ActiveNodes } from "./active-nodes.ts";
import { withPagesSecrets } from "./sts-secrets.ts";
import { pageDocument, commentsDocument } from "./page-document.ts";
import { isMap } from "../model/view-record.ts";
import { validateCreateInput } from "./page-request.ts";
import { standardImports } from "../shared/widget-imports.ts";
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
import { isAgentAuthor } from "../model/comment-actor.ts";
import { agentPictureKey, agentProfileLabel, agentProfileSlug } from "../shared/agent-avatars.ts";
import { withRegisteredAgentProfile } from "./agent-profiles-store.ts";
import { commentThreads } from "../model/comments-doc.ts";
import { collectDocumentMentions } from "../model/mention-refs.ts";
import { listSources, readSource } from "../model/sources-doc.ts";
import { boundVersion } from "../model/view-doc.ts";
import { DATAFRAME_MEDIA_TYPES, PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { commentsDocUuid, commentsDocumentId, derivedDocumentId } from "./comments-store.ts";
import { MEMBER_FORMATS, pageDocuments, recordDocumentFormats } from "../model/document-types.ts";
import { readTargets, writeTargets } from "../model/agent-presence.ts";
import { assertDocumentLimits, assertIntentSize } from "../model/limits.ts";
import { agentFromProvenance } from "./client-provenance.ts";
import { shownTables, tablesBinding, tablesOn } from "./page-tables.ts";
import { PAGE_TABLE_PREFIX, tableActor, type PageTableAccess } from "./table-access.ts";
import { validTableId } from "../shared/tables.ts";
import { flushUsage } from "./usage-store.ts";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import {
  ASSET_AUTHORIZE_PATH,
  ASSET_UPLOAD_OPERATION,
  UPLOAD_CREDENTIAL,
  uploadSource,
  issueAssetUpload,
  uploaderEditUntil,
  uploadRefusal,
} from "./asset-uploads.ts";
import { assetReadArguments } from "./asset-reads.ts";
import { DOWNLOAD_AUTHORIZE_PATH, issueAssetDownload } from "./asset-downloads.ts";
import { RENDER_HOST_PATHS, RENDER_SYNC_PATH } from "./render-links.ts";
import { applyCommentRewrites, moveComments } from "../model/move-nodes.ts";
import { titleLengthWarning } from "../model/title-length-warning.ts";
import { openingTitleWarning } from "../model/title-warning.ts";
import { listStartWarning } from "../model/list-start-warning.ts";
import { mermaidSyntaxWarnings } from "../model/mermaid-warning.ts";
import { placeholderTextWarnings } from "../model/placeholder-warning.ts";
import { pagePreview } from "../model/page-preview.ts";
import { pageCard } from "../model/page-card.ts";
import { currentSnapshots, saveViewSnapshot } from "./view-snapshots.ts";
import {
  authenticate,
  requireSharing,
  requireWrite,
  HttpError,
  errorResponse,
  logFailure,
  json,
} from "./auth.ts";
import { incompleteHistory } from "./history-admission.ts";
import { revisionClock } from "./operation-journal.ts";
import { headsFor, revisionPlan } from "./revisions.ts";
import type { HOST_SENDER_ID, PlainSync } from "./plain-sync.ts";
import type { DocumentPolicy } from "./policy.ts";
import { ADMISSION_ROUTES, admissionErrorResponse } from "./admission-reasons.ts";
import type { ProjectLease } from "./project-lease.ts";
import { COMMENTS_DOC, PAGE_DOC, documentMutation, fingerprint } from "./mutations.ts";
import {
  claimInvitation,
  pickNeedsResolving,
  proposeSharingMutation,
  sharingProjection,
  type SharingIdentity,
} from "./sharing.ts";
import { resolveOrganizationMember } from "./organization-members.ts";
import { pageRelation, pageState } from "./access.ts";
import { memberRow } from "./authz.ts";
import { PROFILE_NAMESPACE, profileSubjectKey, readProfilesByKeys } from "./profiles-store.ts";
import { PREVIEW_READ, PREVIEW_MANAGE, publicationHost } from "./published-preview.ts";
import type { ContentActivity } from "./content-activity.ts";
import type { PageCardWriter } from "./page-card-writer.ts";
import { searchIndexEnabled } from "./search-gate.ts";
import { searchRecipients } from "./search-push.ts";
import type { SearchPushWriter } from "./search-push-writer.ts";
import type { CommentInboxWriter } from "./comment-inbox-writer.ts";
import {
  CARD_IMAGE_REVISION_KEY,
  CardImageGuard,
  authorizeCardImageUpload,
  cardImageRefusal,
} from "./card-images.ts";
import { validPageId } from "./registration.ts";
import { DatasetCopyRequired, checkHintedAssets, copyRequiredResponse } from "./dataset-copies.ts";
import { SourceCopyRequired, sourceCopyRequiredResponse } from "./source-copies.ts";
import {
  claimParentInvitations,
  claimProjectInvitation,
  inheritedFromSources,
  resolveInheritedAccess,
  type ParentAccessSnapshot,
  type ProjectAccessEnv,
  LISTING_HEADER,
  type ListingProject,
  type ProjectAccessSnapshot,
} from "./project-access.ts";
import { spaceNotFound } from "./spaces.ts";
import { AfterQueue } from "./serial-queue.ts";
import { BLOCK_STATS_ROUTE, blockStatsEnabled } from "./block-stats.ts";
import { readTool } from "./tool-reads.ts";
import type { RoomReadProjection } from "../model/room-read-projection.ts";
import { readChangesTool } from "./tool-changes.ts";
import { normalizeAgentId } from "../model/author.ts";
import { resolveWriters } from "./host-writers.ts";
import type { PageActivity } from "./page-activity.ts";
import { discussionOf, publicTrash } from "./trash.ts";
import {
  type LifecycleResponse,
  type PageLifecycleState,
  pageLifecycle,
} from "./page-lifecycle.ts";
import { LINK_PREVIEW_PATH } from "./link-previews.ts";
import type { TitleProjectionState } from "./title-projection.ts";
import { publicIdentity } from "./gateway.ts";
import {
  ASSET_CHECKS,
  CONTENT_IMPACT_PATH,
  TRASHED_TABLES_PATH,
  LIFECYCLE_OPERATIONS,
  RECORD_ROUTES,
  catalogAnswer,
  firstBlockAddresses,
  formatsReported,
  searchSyncBody,
} from "./host-support.ts";
import {
  type HostHandle,
  type LifecycleContext,
  type PageCreationIntent,
  type PageHostRecord,
  type PageIdentity,
  type PageToolCall,
  type PendingLifecycle,
  type PreparedAccess,
  type SocketTerms,
  loadedPageValue,
  pageArguments,
  trashedMetadata,
} from "./page-host-types.ts";

type CompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;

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

type SelectionAnchor = import("../model/comments.ts").SelectionAnchor;

// Only receipts recorded by the old two-write move protocol include this plan.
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

export interface PageRouterHost {
  surveyTables(): Promise<import("./page-tables.ts").TableSurvey | null>;
  readonly ctx: DurableObjectState;
  env: HostEnv;
  readonly ready: Promise<void>;
  readonly metadata: PageHostRecord | undefined;
  readonly handle?: HostHandle;
  readonly commentsHandle?: HostHandle;
  readonly commentsUuid?: string;
  readonly sourcesUuid?: string;
  readonly stateUuid?: string;
  readonly plain?: PlainSync;
  readonly policy?: DocumentPolicy;
  readonly serverSenderId?: typeof HOST_SENDER_ID;
  readonly pendingLifecycle?: PendingLifecycle;
  readonly pendingAccess: PageHostRecord | undefined;
  readonly recoveryBlocked: { code: string; pending: boolean; message: string } | undefined;
  readonly titleProjection: TitleProjectionState | undefined;
  readonly contentActivity?: ContentActivity;
  readonly pageCard?: PageCardWriter | null;
  readonly searchPush?: SearchPushWriter | null;
  readonly commentInbox?: CommentInboxWriter | null;
  readonly activeNodes?: ActiveNodes;
  readonly readProjection: RoomReadProjection;
  cardDueWanted?: boolean;
  cardImageGuard?: CardImageGuard;
  linkPreviewResponse(request: Request): Promise<Response>;
  pagePolicyResponse(request: Request): Promise<Response>;
  hasOpenSyncSockets(): boolean;
  documentReady(): Promise<void>;
  ensureRehydrated(): Promise<void>;
  renewProjectLease(): Promise<number | null>;
  ensureProjectLease(): ProjectLease;
  scheduleNextAlarm(options?: { throwOnError?: boolean }): Promise<void>;
  reportBlockStats(): Promise<void>;
  removeFromSearchIndexes(): Promise<void>;
  hasTitleDrift(): boolean;
  offerListing(): Promise<boolean | undefined>;
  withdrawListing(): Promise<void>;
  withdrawListingOnQueue(socket?: boolean): Promise<void>;
  prepareListingSocket(): Promise<void>;
  parentListing(request: Request, identity: PageIdentity): ListingProject | undefined;
  catalogFromRecord(request: Request, listing?: unknown): Promise<Response | null>;
  deliverTitleProjection(): Promise<void>;
  settleLifecycle(): Promise<void>;
  lifecycleState(): PageLifecycleState;
  lifecycleReply(
    replyFromMachine: LifecycleResponse | undefined,
    context?: LifecycleContext,
  ): Promise<Response>;
  lifecycleCurrent(): Record<string, unknown>;
  acceptTombstone(): Promise<Response>;
  identify(request: Request, listing?: unknown): Promise<PageIdentity>;
  installAccess(metadata: PageHostRecord): Promise<void>;
  register(request: Request, identity: PageIdentity): Promise<Response>;
  requireDelegatedCreation(
    owner: unknown,
    pageId: unknown,
    identity: PageIdentity,
  ): Promise<{ owner_name?: unknown }>;
  finishCreation(intent: PageCreationIntent): Promise<void>;
  flush(): Promise<void>;
  createdReply(
    receipt: Record<string, unknown> & { heads?: string[]; revision?: unknown },
  ): Promise<Record<string, unknown>>;
  initializeRepo(metadata: PageHostRecord): Promise<void>;
  hiddenRefusal(identity: PageIdentity, admissionRoute: boolean): unknown;
  formatRefusal(): unknown;
  loadDocument(): Promise<void>;
  lifecycle(
    request: Request,
    identity: PageIdentity,
    operation: keyof typeof LIFECYCLE_OPERATIONS,
  ): Promise<Response>;
  deletedRefusal(identity: PageIdentity, admissionRoute: boolean): unknown;
  loadComments(): Promise<void>;
  commentsView(): ReturnType<HostHandle["doc"]> | undefined;
  repairIndex(): Promise<void>;
  render(request: Request, identity: PageIdentity): Promise<Response>;
  writeSources(
    request: Request,
    identity: PageIdentity,
    body: PageToolCall,
  ): Promise<Record<string, unknown> | undefined>;
  cacheTitle(identity?: Partial<CompactIdentity> | null): void;
  projectAccessForCaller(identity?: object | null): ProjectAccessSnapshot | null;
  parentAccessForCaller(identity?: object | null): readonly ParentAccessSnapshot[];
  inheritedPartial(identity?: object | null): boolean;
  refreshProjectAccessFor(identity: object, metadata: PageHostRecord): Promise<void>;
  pageTitle(): unknown;
  catalogContentTime(): string | null;
  enqueue(request: Request, prepared?: PreparedAccess): Promise<Response>;
  observeMemberName(identity: PageIdentity): Promise<void>;
  sourcesView(): ReturnType<HostHandle["doc"]> | undefined;
  stateDoc(): import("../model/view-state-doc.ts").ViewStateDoc | undefined;
  mutateViewState(
    identity: PageIdentity,
    request: import("../model/view-state-doc.ts").StatePatchRequest,
  ): Promise<unknown>;
  writeViewState(request: Request, identity: PageIdentity, body: PageToolCall): Promise<unknown>;
  viewDocumentIds(): Record<string, string>;
  profiles(): Record<string, unknown>;
  actorSnapshot(): Record<string, unknown>;
  activityState(): PageActivity;
  connect(request: Request, identity: PageIdentity, terms?: SocketTerms): Response;
  waitForHeads(heads: unknown, declared?: unknown, target?: HostHandle): Promise<void>;
  renderLink(identity: PageIdentity, args: Record<string, unknown>): Promise<unknown>;
  datasetSummary(
    assetId: string,
  ): ReturnType<NonNullable<import("./tool-reads.ts").ReadToolOptions["datasetSummary"]>>;
  sourceText(
    assetId: string,
    maxBytes: number,
  ): ReturnType<NonNullable<import("./tool-reads.ts").ReadToolOptions["sourceText"]>>;
  viewReads(): NonNullable<import("./tool-reads.ts").ReadToolOptions["views"]>;
  revisionTable(): NonNullable<import("./tool-reads.ts").ReadToolOptions["revisions"]>;
  publishAgentPresence(
    identity: PageIdentity,
    type: "read" | "write",
    targetsOf: (
      doc: ReturnType<typeof pageDocument>,
    ) => import("../model/agent-presence.ts").AgentPresenceTarget[],
    observedHeads?: string[],
  ): void;
  writeComment(request: Request, identity: PageIdentity, body: PageToolCall): Promise<unknown>;
  tagArgument(args?: Record<string, unknown>): string;
  writeTag(adding: boolean, identity: PageIdentity, pageId: string, tag: string): Promise<unknown>;
  agentRefusal(caught: unknown): Promise<unknown>;
  writeView(request: Request, identity: PageIdentity, body: PageToolCall): Promise<unknown>;
  viewDoc(viewId: string): ReturnType<HostHandle["doc"]> | undefined;
  storedViewIds(): Promise<string[]>;
  armCardDue(now?: number): Promise<void>;
}

// Preparing a large report should cost at most one snapshot lookup.
// The actual open still checks every view against its current inputs.
function firstPreviewView(nodes: unknown[]): string | undefined {
  for (const node of nodes) {
    if (!Array.isArray(node)) continue;
    const [tag, attrs, ...children] = node;
    if (tag === "figure" && isMap(attrs) && typeof attrs["data-view"] === "string")
      return attrs["data-view"];
    const nested = firstPreviewView(children);
    if (nested) return nested;
  }
  return undefined;
}

const MAX_PROFILE_SUBJECTS = 200;

/**
 * Collects the distinct human principals and verified canonical agent actors
 * from visible (non-deleted) comments on this Page, bounded to
 * `MAX_PROFILE_SUBJECTS`.
 */
const MENTION_READER_ROLES = new Set(["viewer", "commenter", "editor", "owner"]);
const MAX_MENTION_AGENT_PROFILES = 50;

/**
 * Principals authorized to resolve as `<User id="..." />` on this Page:
 * owner, active direct ACL members, and visible comment authors. Never
 * returned whole — callers always intersect with mentioned IDs so no reader
 * can enumerate the Page's member roster.
 */
function authorizedMentionPrincipals(
  host: PageRouterHost,
  commentsDoc: Parameters<typeof commentThreads>[0],
): { authorized: Set<string>; fallbackNames: Map<string, string> } {
  const authorized = new Set<string>();
  const fallbackNames = new Map<string, string>();
  if (typeof host.metadata?.owner === "string" && host.metadata.owner) {
    authorized.add(host.metadata.owner);
  }
  const members = host.metadata?.acl?.members;
  if (members && typeof members === "object") {
    for (const principal of Object.keys(members)) {
      const role = memberRow(members, principal)?.role;
      if (typeof role === "string" && MENTION_READER_ROLES.has(role)) {
        authorized.add(principal);
      }
    }
  }
  for (const thread of Object.values(commentThreads(commentsDoc))) {
    for (const message of Object.values(thread.messages)) {
      if (message.deletedAt) continue;
      const author = message.author;
      if (typeof author?.principal === "string" && author.principal.length > 0) {
        authorized.add(author.principal);
        if (
          !isAgentAuthor(author) &&
          typeof author.displayName === "string" &&
          author.displayName.trim() &&
          !fallbackNames.has(author.principal)
        ) {
          fallbackNames.set(author.principal, author.displayName.trim());
        }
      }
    }
  }
  return { authorized, fallbackNames };
}

/**
 * Resolves display names for `<User id="..." />` principals mentioned in a
 * `read_page` / `list_page_comments` payload, strictly intersected with
 * principals authorized on this Page.
 */
async function resolvePageMentionProfiles(
  host: PageRouterHost,
  wanted: readonly string[],
): Promise<Record<string, string>> {
  const commentsDoc = host.commentsView();
  const { authorized, fallbackNames } = authorizedMentionPrincipals(host, commentsDoc);
  const allowed = [...new Set(wanted)].filter((id) => authorized.has(id));
  if (!allowed.length) return {};

  const out: Record<string, string> = {};
  if (host.env.DB) {
    try {
      const keys = await Promise.all(
        allowed.map((principal) => profileSubjectKey(PROFILE_NAMESPACE.USER, principal)),
      );
      const found = await readProfilesByKeys(host.env.DB, keys);
      for (let i = 0; i < allowed.length; i++) {
        const displayName = found.get(keys[i])?.displayName?.trim();
        if (displayName) out[allowed[i]] = displayName;
      }
    } catch {
      // Fall back to known comment-author display names if D1 is unavailable.
    }
  }
  for (const principal of allowed) {
    if (!out[principal]) {
      const fallback = fallbackNames.get(principal);
      if (fallback) out[principal] = fallback;
    }
  }
  return out;
}

async function pageProfileSubjects(
  host: PageRouterHost,
  readerPrincipal?: string,
): Promise<{
  authors: string[];
  principals: string[];
  actors: string[];
  agentProfiles?: Array<{ principal: string; slug: string }>;
}> {
  const commentPrincipals = new Set<string>();
  const actors = new Set<string>();
  const commentAgentKeys = new Set<string>();

  await host.documentReady();
  await host.loadComments();
  const commentsDoc = host.commentsView();
  const pageDoc = host.handle ? pageDocument(host.handle.doc()) : null;

  for (const thread of Object.values(commentThreads(commentsDoc))) {
    for (const message of Object.values(thread.messages)) {
      if (message.deletedAt) continue;
      const author = message.author;
      if (typeof author?.principal === "string" && author.principal.length > 0) {
        commentPrincipals.add(author.principal);
      }
      if (typeof author?.actor?.id === "string" && author.actor.id.length > 0) {
        actors.add(normalizeAgentId(author.actor.id));
      }
      if (isAgentAuthor(author) && !author?.actor?.id && typeof author?.principal === "string") {
        const label = agentProfileLabel({
          agentName: author.agent?.name,
          driver: author.driver,
        });
        const slug = agentProfileSlug(label);
        const key = slug ? agentPictureKey(author.principal, slug) : null;
        if (key) commentAgentKeys.add(key);
      }
    }
  }

  const mentions = collectDocumentMentions(pageDoc, commentsDoc);
  const { authorized } = authorizedMentionPrincipals(host, commentsDoc);
  const mentionedAuthorized: string[] = [];
  for (const principal of mentions.users) {
    if (authorized.has(principal) && !commentPrincipals.has(principal)) {
      mentionedAuthorized.push(principal);
    }
  }

  // Reserve room for mentioned subjects so active comment threads don't starve
  // inline `<User />` chits within `MAX_PROFILE_SUBJECTS`.
  const principals = new Set<string>();
  const keptActors: string[] = [];
  const mentionReserve = Math.min(mentionedAuthorized.length, 50);
  const authorCap = Math.max(0, MAX_PROFILE_SUBJECTS - mentionReserve);
  for (const principal of commentPrincipals) {
    if (principals.size >= authorCap) break;
    principals.add(principal);
  }
  for (const principal of mentionedAuthorized) {
    if (principals.size >= MAX_PROFILE_SUBJECTS) break;
    principals.add(principal);
  }
  for (const principal of commentPrincipals) {
    if (principals.size >= MAX_PROFILE_SUBJECTS) break;
    principals.add(principal);
  }
  for (const actor of actors) {
    if (principals.size + keptActors.length >= MAX_PROFILE_SUBJECTS) break;
    keptActors.push(actor);
  }

  // Admit `<Agent slug="..." owner="..." />` lookups only for the reader's own
  // agents or agents that visibly wrote in this Page's comments (no private
  // registry probing across accounts).
  const agentProfiles: Array<{ principal: string; slug: string }> = [];
  for (const { owner, slug } of mentions.agents.values()) {
    if (agentProfiles.length >= MAX_MENTION_AGENT_PROFILES) break;
    const key = agentPictureKey(owner, slug);
    if (owner === readerPrincipal || (key && commentAgentKeys.has(key))) {
      agentProfiles.push({ principal: owner, slug });
    }
  }

  const authors = [...principals];
  return {
    authors,
    principals: authors,
    actors: keptActors,
    ...(agentProfiles.length && { agentProfiles }),
  };
}

export async function run(
  host: PageRouterHost,
  request: Request,
  prepared?: PreparedAccess,
  secrets?: () => Promise<HostEnv>,
): Promise<Response | AfterQueue<Response>> {
  host.env = await (secrets?.() ?? withPagesSecrets(host.env));
  const url = new URL(request.url);
  const admissionRoute = ADMISSION_ROUTES.includes(url.pathname);
  let admissionIdentity: PageIdentity | undefined;
  try {
    await timingFor(request).measure("start", () => host.ready);
    // A link preview's check (link-previews.ts) never reaches the code
    // below: it records no usage, claims no invitation, writes no
    // projection or Catalog entry, and boots only for a reader it admitted.
    if (url.pathname === LINK_PREVIEW_PATH) return await host.linkPreviewResponse(request);
    if (url.pathname === "/internal/page/policy") {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
      return await host.pagePolicyResponse(request);
    }
    if ([PREVIEW_READ, PREVIEW_MANAGE].includes(url.pathname))
      return await publicationHost(host, request);
    if (url.pathname === "/internal/project-access-changed") {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      // With no open sync sockets, future HTTP requests already fetch fresh
      // Project policy on admission; keep the last settled snapshot intact
      // so `projectUnavailable` still distinguishes known members during an outage.
      if (!host.hasOpenSyncSockets()) return new Response(null, { status: 204 });
      await host.documentReady();
      await host.ensureRehydrated();
      try {
        const deadline = await host.renewProjectLease();
        if (deadline !== null) host.ensureProjectLease().leaseBound(deadline);
      } catch (error) {
        if (!isMap(error) || error.code !== "project_policy_unavailable") throw error;
      }
      await host.scheduleNextAlarm();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === BLOCK_STATS_ROUTE) {
      // The block stats backfill (block-stats.ts) asks from the cron. It
      // runs outside the admission queue and writes only its D1 row.
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
      if (!blockStatsEnabled(host.env)) throw new HttpError(404, "Not found");
      if (!host.metadata || pageState(host.metadata) !== "active")
        return json({ outcome: "unavailable", state: pageState(host.metadata) });
      await host.documentReady();
      await host.ensureRehydrated();
      if (!host.handle) return json({ outcome: "unavailable", state: "active" });
      await host.reportBlockStats();
      return json({ outcome: "written", state: "active" });
    }
    if (url.pathname === "/internal/search-sync") {
      // A pass can take seconds, so it runs outside the admission queue.
      if (!searchIndexEnabled(host.env)) throw new HttpError(404, "Not found");
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      const body = await searchSyncBody(request);
      // The answer's `state` tells a sweeping Catalog whether the Page is
      // gone for good. A missing or deleted Page opens no document, so
      // these answers come from the record alone, before documentReady.
      if (!host.metadata)
        return json({ outcome: "unavailable", recipient: false, state: "missing" });
      if (pageState(host.metadata) === "deleted") {
        // A deletion the lifecycle has not finished sends its own
        // removals (retireIndex). Otherwise every reader the record still
        // names gets its removal now; a reader that does not answer stays
        // in the record for the next ask.
        if (!host.pendingLifecycle && host.env.CATALOGS)
          try {
            await host.removeFromSearchIndexes();
          } catch (error) {
            logFailure(error, "search-remove");
          }
        return json({ outcome: "unavailable", recipient: false, state: "deleted" });
      }
      await host.documentReady();
      await host.ensureRehydrated();
      // A Catalog's backfill names itself (`recipient`): the pass pushes
      // to it whatever this host's record says it holds, and the answer
      // says whether it is a recipient, so a Catalog that is not stops
      // asking. A host with no writer (its documents are not open, or the
      // handle has no event API) still answers who the recipients are, so
      // a sweeping Catalog never tombstones a real reader's row.
      const recipient = () =>
        body.recipient !== undefined &&
        searchRecipients(host.metadata).some(({ principal }) => principal === body.recipient);
      if (!host.searchPush)
        return json({
          outcome: "unavailable",
          recipient: recipient(),
          state: pageState(host.metadata),
        });
      const outcome = await host.searchPush.sync({ refresh: body.recipient });
      return json({ outcome, recipient: recipient(), state: pageState(host.metadata) });
    }
    // A shared-Page check of a host that hasn't booted answers from its
    // record when it can (page-startup.ts).
    let listing: unknown;
    if (url.pathname === "/internal/catalog") {
      if (request.headers.get(LISTING_HEADER) === "candidate")
        listing = await request.json().catch(() => undefined);
      const answer = await host.catalogFromRecord(request, listing);
      if (answer) return answer;
    }
    await timingFor(request).measure("boot", async () => {
      await host.documentReady();
      await host.ensureRehydrated();
    });
    // This request is live: content effects deferred from the repository's
    // loop, or a coalesced time whose timer never fired, run now, and so
    // does a search push pass that is queued or due for its retry.
    host.contentActivity?.pump();
    host.searchPush?.pump();
    host.commentInbox?.pump();
    flushUsage(host.env, host.ctx);
    // Both an owner retry and Catalog reconciliation can be the next request
    // after a member Catalog refused delivery. Retry the current observation
    // without disturbing a newer transition or sending a settled title.
    if (
      (url.pathname === "/internal/restore" || url.pathname === "/internal/lifecycle-state") &&
      !host.pendingLifecycle &&
      pageState(host.metadata) === "active" &&
      host.titleProjection?.name === "pending"
    ) {
      if (host.metadata?.memberListing === 1 && host.hasTitleDrift()) await host.withdrawListing();
      await host.deliverTitleProjection();
    }
    // Host-only routes for the owner's Catalog. The gateway never forwards
    // /internal/* paths, so only the host namespace reaches them.
    if (url.pathname === "/internal/lifecycle-state") {
      // Report only settled state: a pending transition completes first, or
      // the Catalog keeps counting the slot while this answers 503.
      if (host.pendingLifecycle) {
        try {
          await host.settleLifecycle();
        } catch (error) {
          logFailure(error, "lifecycle-state");
          const failed = pageLifecycle.step(host.lifecycleState(), { type: "commitFailed" });
          return host.lifecycleReply(failed.response);
        }
      }
      return json(host.metadata ? host.lifecycleCurrent() : { state: "missing" });
    }
    if (url.pathname === "/internal/tombstone") {
      // A pending trash or restore would otherwise rewrite its record over
      // the tombstone when it settles.
      if (host.pendingLifecycle) await host.settleLifecycle();
      return await host.acceptTombstone();
    }
    if (url.pathname === "/internal/content-target") {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw spaceNotFound();
      const args = await pageArguments(request);
      if (
        !host.metadata ||
        host.metadata.pageId !== args.page_id ||
        host.metadata.owner !== args.owner ||
        pageState(host.metadata) !== "active" ||
        host.pendingLifecycle
      )
        throw spaceNotFound();
      await host.ctx.storage.sync();
      return json({ page_id: host.metadata.pageId });
    }
    const identity = prepared?.identity ?? (await host.identify(request, listing));
    admissionIdentity = identity;
    // An ambiguous storage failure retains the exact proposed ACL/receipt.
    // Normal HTTP work retries that barrier before reading or changing it.
    // The unqueued routes leave both barriers to queued work.
    const unqueued = ["/api/sync", "/api/saved", RENDER_SYNC_PATH].includes(url.pathname);
    if (host.pendingAccess && !unqueued) await host.installAccess(host.pendingAccess);
    // Likewise a lifecycle transition whose barrier failed completes first.
    if (host.pendingLifecycle && !unqueued) await host.settleLifecycle();
    if (url.pathname === "/internal/register") return await host.register(request, identity);
    if (url.pathname === "/internal/create") {
      requireWrite(identity);
      const args = await pageArguments(request);
      // A Project member's creation names the Project owner. Only the
      // owner's Catalog can vouch for it (requireDelegatedCreation).
      const owner = args.owner;
      if (owner !== undefined && (typeof owner !== "string" || !owner))
        throw new HttpError(400, "Invalid owner");
      const delegated = owner !== undefined && owner !== identity.principal;
      if (host.metadata) {
        if (delegated) {
          if (host.metadata.owner !== args.owner)
            throw new HttpError(403, "Document access denied");
          await host.requireDelegatedCreation(args.owner, host.metadata.pageId, identity);
        } else loadedPageValue(host.policy, "access policy").account(identity);
        // Metadata can be installed before creation persistence succeeds.
        // Replaying the recorded import preserves its exact history.
        const creation = await host.ctx.storage.get<PageCreationIntent>("host/creation");
        if (creation) await host.finishCreation(creation);
        else await host.flush();
        return json(
          await host.createdReply(
            host.metadata.createdReceipt ?? {
              page_id: host.metadata.pageId,
              title: pageDocument(loadedPageValue(host.handle, "document handle").doc()).title,
              heads: A.getHeads(
                pageDocument(loadedPageValue(host.handle, "document handle").doc()),
              ),
            },
          ),
        );
      }
      if (!validPageId(args?.page_id) || (host.ctx.id.name && args.page_id !== host.ctx.id.name))
        throw new HttpError(400, "Invalid page_id");
      validateCreateInput(args);
      const creation = delegated
        ? await host.requireDelegatedCreation(args.owner, args.page_id, identity)
        : null;
      let intent = await host.ctx.storage.get<PageCreationIntent>("host/creation");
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
            titleLengthWarning(doc.title),
            openingTitleWarning(doc),
            listStartWarning(args.markdown),
            ...mermaidSyntaxWarnings(doc),
            ...placeholderTextWarnings(doc),
          ].filter(Boolean);
          const documentId = interpretAsDocumentId(generateAutomergeUrl());
          const metadata: PageHostRecord = {
            recordStorage: "automerge",
            ...(memberListingEnabled(host.env) && { memberListing: 1 }),
            pageId: args.page_id,
            owner: delegated ? owner : identity.principal,
            ...(delegated
              ? typeof creation?.owner_name === "string" && { ownerName: creation.owner_name }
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
          const clock = await revisionClock(host.ctx.storage);
          created = revisionPlan(host.ctx.storage, clock.at, clock.horizon);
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
        await host.ctx.storage.put({ "host/creation": intent, ...created.writes });
        await created.settle();
      }
      if (!intent) throw new Error("Missing creation intent");
      await host.initializeRepo(intent.metadata);
      await host.finishCreation(intent);
      // Creating a Page is no content change, and an agent often fills
      // the Page in over its next edits: its card is due at the window's
      // end, like an edit's.
      host.cardDueWanted = true;
      return json(await host.createdReply(intent.metadata.createdReceipt), 201);
    }
    const hidden = host.hiddenRefusal(identity, admissionRoute);
    if (hidden) throw hidden;
    if (pageState(host.metadata) === "trashed" && !host.handle && !host.formatRefusal()) {
      await host.loadDocument();
      if (!host.handle) throw new HttpError(503, "Page is temporarily unavailable");
    }
    const lifecycle = LIFECYCLE_ROUTES[url.pathname];
    if (lifecycle) {
      try {
        return await host.lifecycle(request, identity, lifecycle);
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
    if (url.pathname === TRASHED_TABLES_PATH) {
      if (pageRelation(host.metadata, identity.principal) !== "owner")
        throw new HttpError(403, "Document access denied");
      if (pageState(host.metadata) !== "trashed")
        throw new HttpError(409, "This Page isn't in Trash", "page_not_in_trash");
      const survey = await host.surveyTables();
      return json({
        page_id: loadedPageValue(host.metadata, "metadata").pageId,
        ...(survey && { live_tables: shownTables(survey, 200) }),
      });
    }
    const deleted = host.deletedRefusal(identity, admissionRoute);
    if (deleted) throw deleted;
    if (url.pathname === CONTENT_IMPACT_PATH) {
      // The owner's Catalog previewing or confirming a Project's deletion:
      // what this content document holds, and the heads it holds them at.
      // Like Trash and purge it runs from the record, before the format
      // refusal: a record in a format this build doesn't write reports its
      // lifecycle revision only, with null heads and counts, and nothing
      // opens its documents.
      if (pageRelation(host.metadata, identity.principal) !== "owner")
        throw new HttpError(403, "Document access denied");
      if (pageState(host.metadata) !== "active")
        throw new HttpError(404, "Page not found", "page_not_found");
      const survey = await host.surveyTables();
      const tables = survey && {
        live_tables: shownTables(survey),
        content_tables: tablesBinding(survey),
      };
      const revision = loadedPageValue(host.metadata, "metadata").lifecycleRevision ?? 0;
      if (host.formatRefusal())
        return json({
          page_id: loadedPageValue(host.metadata, "metadata").pageId,
          revision,
          heads: null,
          comment_heads: null,
          ...discussionOf(null, undefined),
          ...tables,
        });
      await host.loadComments();
      const doc = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      const comments = host.commentsView();
      return json({
        page_id: loadedPageValue(host.metadata, "metadata").pageId,
        revision,
        heads: A.getHeads(doc),
        comment_heads: comments ? A.getHeads(comments) : [],
        ...discussionOf(doc, comments),
        ...tables,
      });
    }
    const state = pageState(host.metadata);
    // The gateway checked the Project and resolved its content Page.
    // Recheck the Page as the caller, before invitation claims or opens.
    if (url.pathname === "/internal/project-intro") {
      if (state !== "active") throw spaceNotFound();
      if (!loadedPageValue(host.policy, "access policy").account(identity).canRead)
        throw spaceNotFound();
      const unopened = host.formatRefusal();
      if (unopened) throw unopened;
      if (host.recoveryBlocked) throw new HttpError(503, "Page is temporarily unavailable");
      const doc = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      return json({ identity: { principal: identity.principal }, preview: pagePreview(doc) });
    }
    // Pointer intent isn't an open. Only the owner can prepare a Page.
    // Never claim an invitation, observe a reader, or send sync metadata.
    if (url.pathname === "/internal/open-preview") {
      const metadata = loadedPageValue(host.metadata, "metadata");
      if (
        state !== "active" ||
        identity.principal !== metadata.owner ||
        host.recoveryBlocked ||
        host.formatRefusal()
      )
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      if (!loadedPageValue(host.policy, "access policy").account(identity).canRead)
        throw new HttpError(403, "Document access denied");
      const doc = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      const preview = pagePreview(doc);
      const view = firstPreviewView(preview.blocks[0]?.content ?? []);
      return json({
        page_id: metadata.pageId,
        identity: { principal: identity.principal },
        preview,
        view_snapshots: view
          ? await currentSnapshots(host, [view]).catch(() => undefined)
          : undefined,
      });
    }
    // Breadcrumb enrichment is a passive read. Do not claim invitations,
    // record an open or load source text on behalf of a Page reader.
    if (url.pathname === "/internal/project-modules") {
      const { owner, page_id } = await pageArguments(request);
      if (state !== "active" || host.metadata?.owner !== owner || host.metadata?.pageId !== page_id)
        throw spaceNotFound();
      loadedPageValue(host.policy, "access policy").account(identity);
      const unopened = host.formatRefusal();
      if (unopened) throw unopened;
      const modules = listSources(host.sourcesView()).filter(
        (s) => s.media_type === "text/javascript",
      );
      const limit = 6;
      return json({
        modules: modules.slice(0, limit).map(({ source_id, name, source_revision }) => ({
          source_id,
          name,
          source_revision,
        })),
        more: modules.length > limit,
      });
    }
    // claimInvitation ignores trashed records, so the ACL stays unchanged.
    // A render route writes nothing but its consumed id, and its identity
    // stands for a minter, never a person accepting an invitation. An
    // index report still owed waits for the next request of another kind.
    if (
      !["/api/sync", "/api/saved"].includes(url.pathname) &&
      !RENDER_HOST_PATHS.includes(url.pathname)
    ) {
      await host.repairIndex();
      const metadata = loadedPageValue(host.metadata, "metadata");
      const claimed = await claimInvitation(metadata, identity, host.env);
      if (claimed) await host.installAccess(claimed);
      if (
        state === "active" &&
        url.pathname !== DOWNLOAD_AUTHORIZE_PATH &&
        identity.credentialKind !== UPLOAD_CREDENTIAL &&
        identity.principal !== metadata.owner
      ) {
        const project = host.projectAccessForCaller(identity);
        const parents = host.parentAccessForCaller(identity);
        const projectClaimed = await claimProjectInvitation(
          host.env as ProjectAccessEnv,
          request,
          project,
          identity as SharingIdentity,
        );
        const parentClaimed = await claimParentInvitations(
          host.env as ProjectAccessEnv,
          request,
          parents,
          identity as SharingIdentity,
        );
        if (projectClaimed || parentClaimed) {
          await host.refreshProjectAccessFor(identity, metadata);
        }
      }
    }
    loadedPageValue(host.policy, "access policy").account(identity);
    // A record in a format this build doesn't write opens no document. The
    // shared-Page check and sharing answer from the record; the socket
    // closes with this refusal (connect); every other route is refused.
    const unopened = host.formatRefusal();
    if (unopened && !RECORD_ROUTES.includes(url.pathname)) throw unopened;
    if (!unqueued && host.metadata?.memberListing === 1 && host.hasTitleDrift())
      await host.withdrawListing();
    if (url.pathname === "/internal/comment-authors") {
      const args = await pageArguments(request);
      if (args.all === true) {
        return json(await pageProfileSubjects(host, identity.principal));
      }
      const { principals = [], agents = [] } = args;
      if (
        !Array.isArray(principals) ||
        !principals.every((value: unknown) => typeof value === "string") ||
        !Array.isArray(agents) ||
        !agents.every(
          (value: unknown) =>
            isMap(value) && typeof value.principal === "string" && typeof value.agent === "string",
        )
      )
        throw new HttpError(400, "Invalid principals");
      const wantedPrincipals = new Set(principals);
      const wantedAgents = new Map<string, { principal: string; agent: string }>();
      for (const pair of agents as Array<{ principal: string; agent: string }>) {
        const slug = agentProfileSlug(pair.agent);
        const key = slug ? agentPictureKey(pair.principal, slug) : null;
        if (slug && key && !wantedAgents.has(key))
          wantedAgents.set(key, { principal: pair.principal, agent: slug });
      }
      const authors: string[] = [];
      const agentAuthors: Array<{ principal: string; agent: string }> = [];
      const needHumans =
        wantedPrincipals.size > 0 &&
        Boolean(host.env.PAGES_AUTHSU_URL || host.env.PAGES_KILO_APP_URL);
      const needAgents = wantedAgents.size > 0;
      if (needHumans || needAgents) {
        await host.loadComments();
        // The caller can name any account or agent. Only visible messages in
        // this Page's persisted discussion admit a picture lookup.
        threads: for (const thread of Object.values(commentThreads(host.commentsView()))) {
          for (const message of Object.values(thread.messages)) {
            if (message.deletedAt) continue;
            const author = message.author;
            if (typeof author.principal !== "string") continue;
            if (!isAgentAuthor(author)) {
              if (needHumans && wantedPrincipals.delete(author.principal))
                authors.push(author.principal);
            } else if (needAgents && !author.actor?.id) {
              const label = agentProfileLabel({
                agentName: author.agent?.name,
                driver: author.driver,
              });
              const slug = agentProfileSlug(label);
              const key = slug ? agentPictureKey(author.principal, slug) : null;
              if (key && wantedAgents.has(key)) {
                agentAuthors.push(wantedAgents.get(key)!);
                wantedAgents.delete(key);
              }
            }
            if ((!needHumans || !wantedPrincipals.size) && (!needAgents || !wantedAgents.size))
              break threads;
          }
        }
      }
      return json({
        principals: authors,
        ...(agentAuthors.length && { agents: agentAuthors }),
      });
    }
    if (url.pathname === DOWNLOAD_AUTHORIZE_PATH) {
      if (pageState(host.metadata) !== "active")
        throw new HttpError(410, "Page is in Trash", "page_trashed");
      const args = await pageArguments(request);
      if (
        args.page_id !== host.metadata?.pageId ||
        args.asset_id !== request.headers.get("x-pages-download-asset")
      )
        throw new HttpError(400, "Invalid download reference");
      loadedPageValue(host.policy, "access policy").account(identity, false);
      return json({ page_id: args.page_id });
    }
    if (RENDER_HOST_PATHS.includes(url.pathname)) return await host.render(request, identity);
    if (url.pathname === ASSET_AUTHORIZE_PATH) {
      const args = await pageArguments(request);
      if (
        args.page_id !== loadedPageValue(host.metadata, "metadata").pageId ||
        typeof args.write !== "boolean"
      )
        throw new HttpError(400, "Invalid image access request");
      const capability = identity.credentialKind === UPLOAD_CREDENTIAL;
      // An upload capability authorizes uploads, never reads.
      if (capability && !args.write) throw uploadRefusal("misused");
      // Uploads need edit access. Asset storage has no per-Page aggregate
      // quota, so comment access alone doesn't open it: commenters comment
      // in text, and can't attach images until that quota exists.
      loadedPageValue(host.policy, "access policy").account(identity, args.write);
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
        const receipt = await host.writeSources(request, identity, {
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
        page_id: loadedPageValue(host.metadata, "metadata").pageId,
        ...(capability && "upload" in identity && { upload: identity.upload }),
      });
    }
    if (url.pathname === "/internal/view-snapshot" && request.method === "POST") {
      const args = prepared?.args ?? (await pageArguments(request));
      requireWrite(identity);
      loadedPageValue(host.policy, "access policy").account(identity, true);
      if (state !== "active" || host.recoveryBlocked || args.principal !== identity.principal)
        throw new HttpError(403, "Cannot save figure preview");
      return await saveViewSnapshot(host, request, args, prepared?.snapshotImage);
    }
    if (url.pathname === "/internal/view-state" && request.method === "POST") {
      const args = prepared?.args ?? (await pageArguments(request));
      return json(
        await host.mutateViewState(
          identity,
          args as import("../model/view-state-doc.ts").StatePatchRequest,
        ),
      );
    }
    if (url.pathname === "/internal/table-access") {
      // A live table on this Page asks what the caller may do here
      // (table-host.ts). Its rows aren't this host's.
      const { hold, table_id: tableId } = await pageArguments(request);
      if (!validTableId(tableId)) throw new HttpError(400, "Invalid table_id", "invalid_table");
      const access = loadedPageValue(host.policy, "access policy").account(identity);
      const project = host.projectAccessForCaller(identity);
      const { pageId, owner } = loadedPageValue(host.metadata, "metadata");
      const canWrite =
        access.canWrite &&
        identity.canWrite === true &&
        !host.recoveryBlocked &&
        !host.pendingLifecycle &&
        pageState(host.metadata) === "active";
      const page = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      if (hold === true && canWrite) {
        // Issued in the same step as the check, so it is stored before any
        // deletion of this Page, which reads the list after its own record.
        await host.ctx.storage.put(`${PAGE_TABLE_PREFIX}${tableId}`, { at: Date.now() });
        await host.ctx.storage.sync();
      }
      return json({
        page_id: pageId,
        title: String(page.title ?? "").slice(0, 200),
        can_write: canWrite,
        shows: tablesOn(page, host.viewReads()).shown.includes(tableId),
        owner,
        project_id: project?.id ?? null,
        project_content: project?.content === true,
        actor: tableActor(identity),
      } satisfies PageTableAccess);
    }
    if (url.pathname === "/internal/card-image/authorize") {
      // A writer's grid card image (card-images.ts): this host's policy
      // and its loaded document decide, never D1.
      try {
        const accepted = await authorizeCardImageUpload({
          args: await pageArguments(request),
          pageId: loadedPageValue(host.metadata, "metadata").pageId,
          owner: loadedPageValue(host.metadata, "metadata").owner,
          identity,
          account: () => loadedPageValue(host.policy, "access policy").account(identity, true),
          currentHash: async () =>
            host.handle ? (await pageCard(pageDocument(host.handle.doc()))).card_hash : null,
          guard: (host.cardImageGuard ??= new CardImageGuard()),
        });
        // Admitted uploads are numbered in order, durably, so the bucket can
        // refuse an older first screen that lands late (card-images.ts).
        const revision = ((await host.ctx.storage.get<number>(CARD_IMAGE_REVISION_KEY)) ?? 0) + 1;
        await host.ctx.storage.put(CARD_IMAGE_REVISION_KEY, revision);
        // The JSON card the grid compares against catches up from this
        // live request, so a Page untouched since cards shipped gets both.
        host.pageCard?.request();
        host.pageCard?.pump();
        return json({ ...accepted, revision });
      } catch (error) {
        return cardImageRefusal(error, "card-image");
      }
    }
    if (url.pathname === "/internal/catalog") {
      // A loaded host's first check reports this Page's current row and
      // fixes the time its title was observed.
      host.cacheTitle();
      const fence = request.headers.get(LISTING_FENCE);
      const offered = fence && (await host.offerListing());
      const observation =
        host.titleProjection && "record" in host.titleProjection
          ? host.titleProjection.record
          : undefined;
      const response = json(
        catalogAnswer(
          {
            ...loadedPageValue(host.metadata, "metadata"),
            projectAccess: host.projectAccessForCaller(identity),
            parentAccess: host.parentAccessForCaller(identity),
          },
          identity,
          {
            listing: host.parentListing(request, identity),
            title: host.pageTitle(),
            observed: {
              at: observation?.observed_at,
              keep: observation?.keep !== false,
            },
            contentUpdatedAt: host.catalogContentTime(),
            formats: formatsReported(host.env),
            rolePartial: host.inheritedPartial(identity),
          },
        ),
      );
      if (offered && fence) response.headers.set(LISTING_FENCE, fence);
      return response;
    }
    if (url.pathname === "/internal/access") {
      requireSharing(identity);
      const args = prepared?.args ?? (await pageArguments(request));
      if (
        identity.principal !== loadedPageValue(host.metadata, "metadata").owner &&
        identity.credentialKind === "oauth"
      )
        throw new HttpError(403, "Only the Page owner can manage sharing");
      if (args.read) {
        const metadata = loadedPageValue(host.metadata, "metadata");
        const effective = {
          ...metadata,
          projectAccess: host.projectAccessForCaller(identity),
          parentAccess: host.parentAccessForCaller(identity),
        };
        const projection = await sharingProjection(effective, identity, host.env);
        if (identity.principal !== metadata.owner) return json(projection);
        const inherited = await resolveInheritedAccess(
          host.env as ProjectAccessEnv,
          metadata,
        ).catch(() => null);
        const inheritedFrom = inheritedFromSources(inherited?.parents ?? []);
        return json({
          ...projection,
          ...(inheritedFrom.length > 0 && { inheritedFrom }),
          // The owner must not read a failed lookup as "not shared".
          ...((!inherited || inherited.parentsUnavailable) && { inheritedFromUnavailable: true }),
        });
      }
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
        (await pickNeedsResolving(loadedPageValue(host.metadata, "metadata"), identity, args))
      )
        return new AfterQueue(async () => {
          let pick;
          try {
            pick = { picked: await resolveOrganizationMember(host.env, identity, args) };
          } catch (error) {
            pick = { pickError: error };
          }
          return host.enqueue(request, { identity, args, ...pick });
        });
      const result = await proposeSharingMutation(
        loadedPageValue(host.metadata, "metadata"),
        identity,
        args,
        Date.now(),
        host.env,
        { picked },
      );
      // Replays repeat persistence: an earlier barrier may have failed after
      // installing the in-memory ACL and receipt.
      await host.installAccess(result.metadata);
      return json({
        ...(await sharingProjection(
          loadedPageValue(host.metadata, "metadata"),
          identity,
          host.env,
        )),
        receipt: result.receipt,
      });
    }
    if (url.pathname === "/api/connect" && request.method === "GET") {
      if (state === "active") await host.observeMemberName(identity);
      host.cacheTitle(identity);
      const doc = pageDocument(loadedPageValue(host.handle, "document handle").doc());
      const viewIds = host.viewDocumentIds();
      const pictures =
        state === "active" &&
        !host.recoveryBlocked &&
        loadedPageValue(host.policy, "access policy").account(identity).canRead
          ? await timingFor(request)
              .measure("snapshots", () => currentSnapshots(host, Object.keys(viewIds)))
              .catch(() => undefined)
          : undefined;
      const commentsId = host.commentsHandle
        ? commentsDocumentId(loadedPageValue(host.commentsUuid, "comments UUID"))
        : undefined;
      const answer = json({
        page_id: loadedPageValue(host.metadata, "metadata").pageId,
        documentId: loadedPageValue(host.metadata, "metadata").documentId,
        // The comments document syncs on the same socket.
        ...(host.commentsHandle && { commentsDocumentId: commentsId }),
        // The sources document and each view, once they exist, sync on
        // the same socket to a client that declares their formats.
        documents: pageDocuments(
          loadedPageValue(
            recordDocumentFormats(loadedPageValue(host.metadata, "metadata")),
            "document formats",
          ),
          loadedPageValue(host.metadata, "metadata").documentId,
          commentsId,
          host.sourcesView()
            ? derivedDocumentId(loadedPageValue(host.sourcesUuid, "sources UUID"))
            : undefined,
          viewIds,
          host.stateDoc()
            ? derivedDocumentId(loadedPageValue(host.stateUuid, "state UUID"))
            : undefined,
        ),
        view_snapshots: pictures,
        recordStorage: "automerge",
        serverSenderId: host.serverSenderId,
        identity: publicIdentity(identity),
        canWrite:
          !host.recoveryBlocked &&
          loadedPageValue(host.policy, "access policy").account(identity).canWrite,
        access: {
          ...loadedPageValue(host.policy, "access policy").account(identity),
          ...(host.recoveryBlocked && { canWrite: false, canComment: false }),
        },
        ...(host.recoveryBlocked && { recovery: host.recoveryBlocked }),
        ...(incompleteHistory(doc) && { historyIncomplete: incompleteHistory(doc) }),
        ...(state === "trashed" && { trash: publicTrash(trashedMetadata(host.metadata)) }),
        peerProfiles: host.profiles(),
        ...host.actorSnapshot(),
        activity: host.activityState().snapshot(),
        // The head script asks for this on a Page route, so the viewer can
        // show the Page read-only before its runtimes load and it syncs.
        // Admission above already refused anyone who can't read the Page;
        // a Page in Trash gets none, so its notice isn't hidden.
        ...(url.searchParams.get("preview") === "1" &&
          state !== "trashed" &&
          loadedPageValue(host.policy, "access policy").account(identity).canRead && {
            // Bind the preview to the same snapshot, outside its byte budget.
            preview: pagePreview(doc),
            previewHeads: A.getHeads(doc),
          }),
      });
      return withOpenTiming(answer, timingFor(request));
    }
    if (url.pathname === "/api/sync" && request.method === "GET") {
      if (host.metadata?.memberListing === 1)
        await timingFor(request).measure("listing", () => host.prepareListingSocket());
      return withOpenTiming(host.connect(request, identity), timingFor(request));
    }
    if (url.pathname === "/api/saved" && request.method === "POST") {
      const { heads, comment_heads, schema_features } = await pageArguments(request);
      await host.waitForHeads(heads, schema_features);
      // A viewer that wrote comments waits for those heads too.
      if (comment_heads !== undefined && host.commentsHandle)
        await host.waitForHeads(comment_heads, schema_features, host.commentsHandle);
      loadedPageValue(host.policy, "access policy").account(await authenticate(request, host.env));
      const durableHeads = A.getHeads(
        pageDocument(loadedPageValue(host.handle, "document handle").doc()),
      );
      const durableCommentHeads = host.commentsHandle && A.getHeads(host.commentsHandle.doc());
      await host.flush();
      if (host.metadata?.memberListing === 1 && host.hasTitleDrift())
        await host.withdrawListingOnQueue();
      host.cacheTitle();
      return json({ durableHeads, ...(durableCommentHeads && { durableCommentHeads }) });
    }
    if (url.pathname === "/internal/tool") {
      const body = await pageToolCall(request);
      if (body.operation === "read_asset") {
        const args = body.arguments ?? {};
        const { representation } = assetReadArguments(args);
        if (representation === "download" && pageState(host.metadata) !== "active")
          throw new HttpError(410, "Page is in Trash", "page_trashed");
        loadedPageValue(host.policy, "access policy").account(identity, false);
        const source =
          args.source_id !== undefined ? readSource(host.sourcesView(), args.source_id) : undefined;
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
        } else if (source?.derive?.problem)
          throw new HttpError(
            409,
            `${source.source_id} has no current result: ${source.derive.problem.message} Pass source_revision "${source.source_revision}" for the last one.`,
            "source_unavailable",
          );
        return json({
          page_id: host.metadata?.pageId,
          asset_id: assetId,
          ...(source && {
            source_id: source.source_id,
            source_revision: resolvedSourceRevision,
          }),
          ...(representation === "download" &&
            (await issueAssetDownload(
              host.ctx.storage,
              loadedPageValue(host.metadata, "metadata").pageId,
              assetId,
              identity,
              pagesPublicOrigin({
                NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
                  host.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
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
          args.page_id !== loadedPageValue(host.metadata, "metadata").pageId ||
          Object.keys(args).some((key) => key !== "page_id")
        )
          throw new HttpError(400, "Invalid presence arguments");
        // Who is on the Page, resolved against it now. It names no revision
        // and writes nothing; read_page names the revision an edit uses.
        return json(
          host
            .activityState()
            .read(pageDocument(loadedPageValue(host.handle, "document handle").doc())),
        );
      }
      if (
        body.operation === "read_page" &&
        isMap(body.arguments) &&
        Object.hasOwn(body.arguments, "render")
      )
        return json(await host.renderLink(identity, body.arguments));
      if (body.operation === "read_table") {
        // The tables the Page shows, and any others it was told of, which may
        // belong here with no node. Each is asked for the rest (table-tools.ts).
        const tables = tablesOn(
          pageDocument(loadedPageValue(host.handle, "document handle").doc()),
          host.viewReads(),
        );
        return json({
          page_id: loadedPageValue(host.metadata, "metadata").pageId,
          table_ids: tables.shown,
          bound_ids: tables.bound,
          known_ids: [
            ...(await host.ctx.storage.list({ prefix: PAGE_TABLE_PREFIX, limit: 200 })).keys(),
          ].map((key) => key.slice(PAGE_TABLE_PREFIX.length)),
        });
      }
      if (["read_page", "read_page_changes", "list_page_comments"].includes(body.operation)) {
        host.cacheTitle(identity);
        const options: import("./tool-reads.ts").ReadToolOptions &
          import("./tool-changes.ts").ReadChangesOptions = {
          contentProjection: host.readProjection,
          activeNodes:
            body.operation === "list_page_comments"
              ? undefined
              : host.activeNodes?.read(
                  pageDocument(loadedPageValue(host.handle, "document handle").doc()),
                ),
          recovery: host.recoveryBlocked,
          historyIncomplete: incompleteHistory(
            pageDocument(loadedPageValue(host.handle, "document handle").doc()),
          ),
          libraries: standardImports,
          getPresence: (doc) => host.activityState().read(doc, { excludeAgent: identity }),
          commentsDoc: host.commentsView(),
          resolveMentionProfiles: (wanted) => resolvePageMentionProfiles(host, wanted),
          sourcesDoc: host.sourcesView(),
          stateDoc: host.stateDoc(),
          datasetSummary: (assetId) => host.datasetSummary(assetId),
          sourceText: (assetId, maxBytes) => host.sourceText(assetId, maxBytes),
          views: host.viewReads(),
          revisions: host.revisionTable(),
          writers: (changes) =>
            resolveWriters(
              {
                storage: host.ctx.storage,
                prefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
                claim: (actor) => loadedPageValue(host.plain, "sync host").claim(actor),
              },
              changes,
            ),
        };
        if (
          body.operation === "read_page" &&
          isMap(body.arguments) &&
          typeof body.arguments.view_id === "string" &&
          state === "active" &&
          !host.recoveryBlocked
        ) {
          const id = body.arguments.view_id;
          const pictures = await currentSnapshots(host, [id]).catch(() => undefined);
          options.viewSnapshot = pictures?.[id]?.light ?? pictures?.[id]?.dark;
        }
        const result =
          body.operation === "read_page_changes"
            ? await readChangesTool(
                pageDocument(loadedPageValue(host.handle, "document handle").doc()),
                body.arguments ?? {},
                options,
              )
            : await readTool(
                pageDocument(loadedPageValue(host.handle, "document handle").doc()),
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
          await host.observeMemberName(identity);
          // Browser edits can land while the revision is named. Capture the
          // targets on the revision the agent read; cursors carry them forward.
          const heads = result.heads;
          const presenceIdentity = await withRegisteredAgentProfile(identity, host.env.DB);
          host.publishAgentPresence(
            presenceIdentity,
            "read",
            (doc: A.Doc<import("../types/pages.d.ts").PageDoc>) =>
              readTargets(A.view(doc, heads), body.arguments ?? {}, result.body),
            heads,
          );
        }
        if (state === "trashed" && result.body && typeof result.body === "object")
          result.body.trash = publicTrash(trashedMetadata(host.metadata));
        // The gateway asks the owner's Catalog where this Page is and shows
        // the caller what they may see of it.
        if (body.operation === "read_page" && result.status === 200 && result.body)
          result.body._owner = loadedPageValue(host.metadata, "metadata").owner;
        return json(result.body, result.status);
      }
      if (["manage_page_comment", "reply_page_comment"].includes(body.operation))
        return json(await host.writeComment(request, identity, body));
      if (body.operation === "report_comment_activity") {
        loadedPageValue(host.policy, "access policy").account(identity, "comment");
        const commentsDoc = host.commentsView();
        const presenceIdentity = await withRegisteredAgentProfile(identity, host.env.DB);
        return json(
          host
            .activityState()
            .reportCommentActivity(
              commentsDoc ? commentsDocument(commentsDoc) : null,
              presenceIdentity,
              body.arguments,
            ),
        );
      }
      loadedPageValue(host.policy, "access policy").account(identity, true);
      if (body.operation === "put_page_tag" || body.operation === "delete_page_tag") {
        if (state === "trashed")
          throw new HttpError(409, "Restore this Page before changing its tags", "page_trashed");
        // Access and Trash state are decided here, in the queue. The write
        // is D1 work, so it runs after the queue releases this request
        // (writeTag).
        const tag = host.tagArgument(body.arguments);
        const pageId = loadedPageValue(host.metadata, "metadata").pageId;
        return new AfterQueue(async () => {
          try {
            return json(
              await host.writeTag(body.operation === "put_page_tag", identity, pageId, tag),
            );
          } catch (error) {
            if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
              logFailure(error, "page");
            return errorResponse(await host.agentRefusal(error), "page");
          }
        });
      }
      if (body.operation === "report_page_progress") {
        const revision = body.arguments?.revision;
        // The targets' revision resolves before the snapshot it is checked in.
        const heads =
          revision === undefined ? undefined : await headsFor(host.ctx.storage, PAGE_DOC, revision);
        const presenceIdentity = await withRegisteredAgentProfile(identity, host.env.DB);
        return json(
          host
            .activityState()
            .report(
              pageDocument(loadedPageValue(host.handle, "document handle").doc()),
              presenceIdentity,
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
          await issueAssetUpload(host.ctx.storage, {
            pageId: loadedPageValue(host.metadata, "metadata").pageId,
            identity,
            args: body.arguments,
            origin: pagesPublicOrigin({
              NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
                host.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
                "public origin",
              ),
            }),
            accessUntil: (claims) =>
              uploaderEditUntil(
                loadedPageValue(host.policy, "access policy").metadata(undefined),
                claims,
                host.env,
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
        return json(await host.writeView(request, identity, body));
      }
      if (ops.some((op) => op?.op === "set_view_state")) {
        if (ops.length !== 1)
          throw new HttpError(
            400,
            "A batch with set_view_state holds only that one operation. Send the other operations in a second edit_page request.",
            "invalid_arguments",
          );
        return json(await host.writeViewState(request, identity, body));
      }
      // A batch with a set_source writes the sources document and nothing
      // else.
      const sourceOps = ops.filter((op) => ["set_source", "delete_source"].includes(op?.op)).length;
      if (sourceOps && sourceOps !== ops.length)
        throw new HttpError(
          400,
          "A batch with set_source or delete_source holds only source operations. Send the other operations in a second edit_page request.",
          "invalid_arguments",
        );
      if (sourceOps) return json(await host.writeSources(request, identity, body));
      // Ops that create a node naming a stored asset (model/node-registry.ts).
      const inserts = ops.filter(
        (op) => insertOperation(op?.op) || op?.op === "set_image" || op?.op === "set_node",
      );
      // Where this batch landed, captured inside the change so the cursors
      // name the characters it wrote. A replayed receipt has no caret.
      const presence: {
        caret?: ReturnType<typeof writeTargets>;
        heads?: string[];
        commentHeads?: string[];
      } = {};
      const bindingKey = (binding: { source_id: string; revision?: string }) =>
        `${binding.source_id}\0${binding.revision ?? ""}`;
      const bindingMediaTypes = new Map<string, string>();

      // A move re-anchors the comment threads on the text it moves. Both the
      // Page change and the comments rewrite are journaled in one entry under
      // edit_page's nonce, so a restart between the two handle updates finishes
      // re-anchoring on boot without waiting for a caller retry. Both changes
      // name the caller as their writer. A peer that moves its own thread's
      // anchor between this read and the rewrite is overwritten.
      const moves = ops.some((op) => op?.op === "move_nodes")
        ? moveComments({ threads: commentThreads(host.commentsView()) })
        : null;
      await host.withdrawListing();
      const pageReceipt = await documentMutation({
        storage: host.ctx.storage,
        hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
        handle: loadedPageValue(host.handle, "document handle"),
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
                assets = insertedAssets(inserts, loadedPageValue(host.metadata, "metadata").pageId);
              } catch (error) {
                if (!isMap(error)) throw error;
                const at = refusingOperation(ops, (one) =>
                  insertedAssets(one, loadedPageValue(host.metadata, "metadata").pageId),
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
              await checkHintedAssets(assets, body.asset_hints, ({ asset, assetId, mediaType }) => {
                if (asset !== "image" && asset !== "dataset")
                  throw new Error("Unknown inserted asset kind");
                return ASSET_CHECKS[asset](host.env.PAGES_ASSETS, {
                  pageId: loadedPageValue(host.metadata, "metadata").pageId,
                  assetId,
                  ...(mediaType && { mediaType }),
                });
              });
              // A new table binding must resolve now. Existing consumers remain
              // readable after deletion or history eviction.
              for (const op of inserts) {
                const binding = op.attrs?.binding;
                if (!binding) continue;
                // The gateway has checked that the caller may show it here
                // (table-tools.ts placeInsertedTables).
                if (validTableId(binding.source_id)) {
                  if (binding.revision !== undefined)
                    throw new HttpError(
                      400,
                      "A live table has only its rows now. Leave revision out.",
                      "invalid_table",
                    );
                  bindingMediaTypes.set(bindingKey(binding), PARQUET_MEDIA_TYPE);
                  continue;
                }
                const source = readSource(host.sourcesView(), binding.source_id);
                const target = boundVersion(source, binding);
                if (!target)
                  throw new HttpError(
                    400,
                    "The source history does not hold that revision",
                    "unknown_source_revision",
                  );
                if (!DATAFRAME_MEDIA_TYPES.includes(target.media_type))
                  throw new HttpError(
                    415,
                    `A dataframe can only bind Parquet or CSV sources; source "${binding.source_id}" is ${target.media_type}. Use a view to display it.`,
                  );
                if (op.attrs.media_type !== undefined && op.attrs.media_type !== target.media_type)
                  throw new HttpError(
                    415,
                    `Source "${binding.source_id}" is ${target.media_type}, not ${op.attrs.media_type}`,
                  );
                bindingMediaTypes.set(bindingKey(binding), target.media_type);
              }
              // Each view node names a view this Page holds. The refusal
              // names the ones a view node can name, at most MAX_VIEWS.
              for (const viewId of insertedViews(inserts))
                if (host.viewDoc(viewId)?.revision === undefined) {
                  const held = (await host.storedViewIds()).filter(
                    (id) => host.viewDoc(id)?.revision !== undefined,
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
              loadedPageValue(host.policy, "access policy").account(
                await authenticate(request, host.env),
                true,
              );
            }
          : undefined,
        apply: (doc, effectiveArgs) => {
          try {
            const trace: import("../model/agent-presence.ts").EditTraceEntry[] = [];
            const resolvedArgs =
              bindingMediaTypes.size > 0 && Array.isArray(effectiveArgs.operations)
                ? {
                    ...effectiveArgs,
                    operations: effectiveArgs.operations.map((op) => {
                      if (
                        !isMap(op) ||
                        !(
                          (op.op === "insert_node" && op.type === "dataframe") ||
                          op.op === "set_node"
                        ) ||
                        !isMap(op.attrs) ||
                        !isMap(op.attrs.binding) ||
                        op.attrs.media_type !== undefined
                      )
                        return op;
                      const media_type = bindingMediaTypes.get(
                        bindingKey(op.attrs.binding as { source_id: string; revision?: string }),
                      );
                      return media_type ? { ...op, attrs: { ...op.attrs, media_type } } : op;
                    }),
                  }
                : effectiveArgs;
            const options = {
              operation: body.operation,
              arguments: resolvedArgs,
              identity: publicIdentity(identity),
              trace,
              comments: moves,
              sourceMediaType: (binding: import("../types/pages.d.ts").PagesSourceBinding) => {
                if (validTableId(binding.source_id)) return PARQUET_MEDIA_TYPE;
                try {
                  return boundVersion(readSource(host.sourcesView(), binding.source_id), binding)
                    ?.media_type;
                } catch {
                  // A deleted source has no type to correct the node to.
                  return undefined;
                }
              },
            };
            const result = applyPageOperation(pageDocument(doc), options);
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
        ...(moves && {
          companion: {
            doc: COMMENTS_DOC,
            handle: loadedPageValue(host.commentsHandle, "comments handle"),
            prepare: () =>
              moves.rewrites.size
                ? (draft) =>
                    applyCommentRewrites({ threads: commentThreads(draft) }, moves.rewrites)
                : null,
            receipt: async (_result, plan, heads) => {
              if (!moves.rewrites.size && !moves.detached.length) return undefined;
              return {
                ...(heads && { comment_revision: await plan.handle(COMMENTS_DOC, heads) }),
                comments: {
                  reanchored: [...moves.rewrites.keys()],
                  detached: [...new Set(moves.detached)],
                },
              };
            },
            onHeads: (heads) => (presence.commentHeads = heads),
          },
        }),
        flush: () => host.flush(),
        onHeads: (heads) => (presence.heads = heads),
      });
      host.cacheTitle();
      loadedPageValue(host.handle, "document handle").broadcast({
        kind: "tool-edit",
        identity: {
          ...publicIdentity(identity),
          ...("agent" in identity && identity.agent && { agent: identity.agent }),
          ...("session" in identity && identity.session && { session: identity.session }),
        },
        heads: presence.heads,
      });
      const caret = presence.caret;
      if (caret) {
        const presenceIdentity = await withRegisteredAgentProfile(identity, host.env.DB);
        host.publishAgentPresence(
          presenceIdentity,
          "write",
          () =>
            caret.map((target) =>
              target.kind === "block" ? target : { ...target, heads: presence.heads },
            ),
          undefined,
        );
      }
      // An exact retry can cross an upgrade. Resume the old comments lane with
      // its original nonce and fingerprint, or replay its completed receipt.
      // New moves store both changes together and never enter this branch.
      let receipt = pageReceipt;
      const editResult = pageReceipt?.result;
      if (isMap(editResult) && editResult.reanchor) {
        const { reanchor, ...result } = editResult;
        if (!isReanchorPlan(reanchor)) throw Error("Invalid comment rewrite in edit receipt");
        const rewrites = new Map(reanchor.rewrites);
        let reanchored;
        if (rewrites.size) {
          reanchored = await documentMutation({
            storage: host.ctx.storage,
            hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
            handle: loadedPageValue(host.commentsHandle, "comments handle"),
            doc: COMMENTS_DOC,
            lane: "reanchor",
            pageId: loadedPageValue(host.metadata, "metadata").pageId,
            operation: "reanchor_comments",
            args: { nonce: editArgs.nonce, threads: [...rewrites.keys()] },
            identity,
            schemaDoc: () => loadedPageValue(host.handle, "document handle").doc(),
            baseRevision: () => undefined,
            guard: (input) => input,
            apply: (draft) => applyCommentRewrites({ threads: commentThreads(draft) }, rewrites),
            flush: () => host.flush(),
            onHeads: (heads) => (presence.commentHeads = heads),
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
      if (presence.commentHeads) {
        loadedPageValue(host.commentsHandle, "comments handle").broadcast({
          kind: "tool-edit",
          identity: publicIdentity(identity),
          heads: presence.commentHeads,
          comments: true,
        });
      }
      return json(receipt);
    }
    throw new HttpError(404, "Not found");
  } catch (error) {
    // Before anything was journaled: the gateway copies, then sends the
    // batch again.
    if (error instanceof DatasetCopyRequired) return copyRequiredResponse(error);
    if (error instanceof SourceCopyRequired) return sourceCopyRequiredResponse(error);
    if (!admissionRoute) return errorResponse(await host.agentRefusal(error), "page");
    if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
      logFailure(error, "page");
    return admissionErrorResponse(error, { stage: "page", identity: admissionIdentity });
  } finally {
    // Still live: a change this request made (a tool edit, a save that
    // waited for a peer's heads) was observed by now, and its flush runs
    // on this request's hold.
    host.contentActivity?.pump();
    await host.armCardDue().catch((error) => logFailure(error, "page-card"));
    host.searchPush?.pump();
    host.commentInbox?.pump();
    flushUsage(host.env, host.ctx);
  }
}
