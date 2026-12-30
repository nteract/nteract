import type { DurableObjectState } from "@cloudflare/workers-types";
import * as A from "@automerge/automerge";
import type { HostEnv } from "./host-env.ts";
import type { SourceBytesCache } from "./source-bytes.ts";
import { viewDocUuid } from "../shared/document-ids.ts";
import {
  commentsDocUuid,
  commentsDocumentId,
  derivedDocUuid,
  derivedDocumentId,
} from "./comments-store.ts";
import { MEMBER_FORMATS, recordFormatsWritten } from "../model/document-types.ts";
import { assertIntentSize } from "../model/limits.ts";
import { VIEW_SNAPSHOT_PREFIX } from "./view-snapshots.ts";
import { RENDER_LINK_PREFIX } from "./render-links.ts";
import { HttpError, errorResponse, json, requireWrite } from "./auth.ts";
import { journalTime, raiseHorizon, revisionClock } from "./operation-journal.ts";
import { fencedHeads } from "./revisions.ts";
import { PAGE_MODULE, SOURCES_MODULE } from "./document-modules.ts";
import { type PlainSync, clearPrefixes, treeOf } from "./plain-sync.ts";
import type { ProjectLease } from "./project-lease.ts";
import { PAGE_DOC, fingerprint, operationKey, requireNonce } from "./mutations.ts";
import { pageRelation, pageState } from "./access.ts";
import { previewRecordKey } from "./image-assets.ts";
import { catalogTitle } from "./catalog.ts";
import type { ContentActivity } from "./content-activity.ts";
import type { PageCardWriter } from "./page-card-writer.ts";
import type { SearchPushWriter } from "./search-push-writer.ts";
import type { CommentInboxWriter } from "./comment-inbox-writer.ts";
import { catalogIndexEpoch } from "./catalog-index.ts";
import { readRegistration, requireRegistrationAccount, validPageId } from "./registration.ts";
import type { DatasetSummaries } from "./dataset-summary.ts";
import { shownTables, tableReleaseBounds, tablesBinding, type TableSurvey } from "./page-tables.ts";
import type { LeavingMark } from "./table-access.ts";
import { holdUntilSettled } from "./request-hold.ts";
import type { PageActivity } from "./page-activity.ts";
import {
  checkPurgePreview,
  issuePurgePreview,
  publicTrash,
  purgeImpact,
  trashRecord,
} from "./trash.ts";
import {
  type HeadsCheck,
  type LifecycleEffect,
  type LifecycleOperation,
  type LifecycleRequestEvent,
  type LifecycleResponse,
  type PageLifecycleState,
  hostState,
  isSuperseded,
  pageLifecycle,
  summarizeReceipt,
} from "./page-lifecycle.ts";
import { type TitleProjectionState, titleProjection } from "./title-projection.ts";
import {
  LIFECYCLE_OPERATIONS,
  LIFECYCLE_RECEIPT_LIMIT,
  PROJECTION_PENDING,
  TITLE_PROJECTION_KEY,
  VIEW_KEY_PREFIX,
  commentHeadsCheck,
  headsCheck,
  lifecycleReceiptKey,
  recordNamesSources,
  sameHeads,
} from "./host-support.ts";
import {
  type HostHandle,
  type LifecycleContext,
  type LifecycleJournalEntry,
  type LifecycleReceipt,
  type PageCreationIntent,
  type PageHostRecord,
  type PageIdentity,
  type PendingLifecycle,
  type ViewEntry,
  loadedPageValue,
  pageArguments,
  trashedMetadata,
} from "./page-host-types.ts";

export interface PageLifecycleHost {
  readonly ctx: DurableObjectState;
  readonly env: HostEnv;
  metadata: PageHostRecord | undefined;
  pendingLifecycle?: PendingLifecycle;
  deletionFinished: boolean | undefined;
  handle?: HostHandle;
  commentsHandle?: HostHandle;
  readonly commentsUuid?: string;
  readonly sourcesHandle?: HostHandle;
  readonly views?: Map<string, ViewEntry>;
  readonly repo?: PlainSync["repo"];
  readonly plain?: PlainSync;
  readonly contentActivity?: ContentActivity;
  readonly projectLease?: ProjectLease;
  readonly pageCard?: PageCardWriter | null;
  readonly searchPush?: SearchPushWriter | null;
  readonly commentInbox?: CommentInboxWriter | null;
  scheduledAlarmAt: number | null | undefined;
  readonly activity?: PageActivity;
  datasetSummariesClosed: boolean | undefined;
  readonly datasetSummaries?: DatasetSummaries;
  sourceBytesClosed: boolean | undefined;
  readonly sourceBytes?: SourceBytesCache;
  titleProjection: TitleProjectionState | undefined;
  readonly titleStorageTail: Promise<unknown> | undefined;
  pageTitle(): unknown;
  disclosesDeletion(principal: string | null | undefined, metadata?: PageHostRecord): boolean;
  formatRefusal(metadata?: PageHostRecord): Error | undefined;
  loadComments(): Promise<unknown>;
  restrictIndex(metadata: PageHostRecord, revision: number | undefined): Promise<unknown>;
  observeActivity(): void;
  deliverTitleProjection(): Promise<unknown>;
  withdrawListing?(): Promise<void>;
  retireIndex(): Promise<unknown>;
  retireCatalogIndex(metadata: PageHostRecord): Promise<unknown>;
  unwatchContent(): void;
  forgetContent(): Promise<unknown>;
  sourcesDocumentId(): Promise<string>;
  stateDocumentId(): Promise<string>;
  storedViewIds(): Promise<string[]>;
  servedViews(): [string, ViewEntry][];
  dropSources(): void;
  dropState(): void;
  dropViews(): void;
  deleteAssets(): Promise<unknown>;
  purgeConvertedRecords(): Promise<unknown>;
  oweTables(): Promise<unknown>;
  releaseTables(budgetMs?: number): Promise<unknown>;
  surveyTables(mark?: LeavingMark): Promise<TableSurvey | null>;
  documentIds(): string[];
  loadDocument(): Promise<unknown>;
  watchContent(): Promise<unknown>;
  agentRefusal(caught: unknown): Promise<unknown>;
  commentsView(): ReturnType<HostHandle["doc"]> | undefined;
  initializeRepo(metadata?: PageHostRecord): Promise<unknown>;
  finishCreation(intent: PageCreationIntent): Promise<unknown>;
  flush(): Promise<void>;
}

/** The state page-lifecycle.ts reads: the installed record, the
 * memory-only commit phase and the deletion barrier flag.
 */
export function lifecycleState(host: PageLifecycleHost) {
  return hostState({
    metadata: host.metadata,
    pending: host.pendingLifecycle,
    deletionFinished: host.deletionFinished,
  });
}

/** The Page's current lifecycle state, projected into the owner's Catalog
 * even when a retry replays an older receipt.
 */
export function lifecycleCurrent(host: PageLifecycleHost) {
  const state = pageState(host.metadata);
  return {
    page_id: loadedPageValue(host.metadata, "metadata").pageId,
    state,
    revision: loadedPageValue(host.metadata, "metadata").lifecycleRevision ?? 0,
    ...(state !== "deleted" &&
      (host.handle || host.pageTitle() !== undefined) && {
        title: catalogTitle(host.pageTitle()),
      }),
    ...(state === "trashed" && publicTrash(trashedMetadata(host.metadata))),
  };
}

function lifecycleResponse(host: PageLifecycleHost, receipt: unknown) {
  return json({ receipt, current: lifecycleCurrent(host) });
}

/** Interpret an owner Catalog's trash, restore or purge request. run() has
 * settled any pending commit, hidden a trashed Page from everyone without a
 * grant, and loaded a trashed Page's document. This observes what the
 * transition reads, steps page-lifecycle, and runs its effects in order.
 */
export async function lifecycle(
  host: PageLifecycleHost,
  request: Request,
  identity: PageIdentity,
  route: keyof typeof LIFECYCLE_OPERATIONS,
) {
  requireWrite(identity);
  const owner = pageRelation(host.metadata, identity.principal) === "owner";
  const actor = owner
    ? "owner"
    : host.disclosesDeletion(identity.principal)
      ? "member"
      : "stranger";
  // A non-owner is refused before the body is read.
  if (!owner) {
    const type = route === "purge" ? "purgeConfirm" : route;
    return lifecycleReply(host, pageLifecycle.step(lifecycleState(host), { type, actor }).response);
  }
  const args = await pageArguments(request);
  if (args.page_id !== loadedPageValue(host.metadata, "metadata").pageId)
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
    const recorded = await host.ctx.storage.get<LifecycleJournalEntry>(lifecycleReceiptKey(key));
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
      pageState(host.metadata) === "deleted" &&
      loadedPageValue(host.metadata, "metadata").deletion
    )
      event.deletion = summarizeReceipt(loadedPageValue(deletionReceipt(host), "deletion receipt"));
  }
  // A comments guard compares against the loaded comments document, which
  // a record in a format this build doesn't write never opens.
  if (type === "trash" && Array.isArray(args.base_comment_heads) && !host.formatRefusal())
    await host.loadComments();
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
  else if (type === "trash" && args.base_comment_heads === undefined && args.revision !== undefined)
    try {
      const { horizon } = await revisionClock(host.ctx.storage);
      callerHeads = await fencedHeads(host.ctx.storage, PAGE_DOC, args.revision, horizon);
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
  let state = lifecycleState(host);
  // Withdraw any delegated member listing before checking heads or committing
  // a lifecycle transition, after owner authentication and request validation.
  if (
    event.type !== "purgePreview" &&
    event.key === "fresh" &&
    !event.replayOnly &&
    !("revision" in state && isSuperseded(state, event))
  ) {
    await host.withdrawListing?.();
    state = lifecycleState(host);
  }
  if (event.type === "purgePreview" && state.name === "trashed") {
    context.tables = await host.surveyTables();
    state = lifecycleState(host);
  }
  let tables: TableSurvey | null = null;
  if (
    event.type === "purgeConfirm" &&
    event.key === "fresh" &&
    state.name === "trashed" &&
    !isSuperseded(state, event)
  ) {
    // Marked in the tables as they answer, so a Page deleted at the same time
    // counts a table this one is leaving as its own to delete.
    tables = await host.surveyTables("leave");
    state = lifecycleState(host);
  }
  if (
    event.type === "purgeConfirm" &&
    event.key === "fresh" &&
    state.name === "trashed" &&
    !isSuperseded(state, event)
  ) {
    const verified = host.metadata;
    // Null for a Page whose documents this host doesn't open.
    const doc = host.handle?.doc() ?? null;
    event.preview = await checkPurgePreview(
      host.ctx.storage,
      trashedMetadata(verified),
      doc,
      identity.principal,
      args.preview_token,
      tablesBinding(tables),
    );
    // Verification awaited crypto and storage. Recheck the live document and
    // record in the same synchronous step that tombstones the Page. While
    // trashed the policy refuses every sync write, so this only catches a
    // change accepted before Trash that applied late.
    if (
      event.preview === "valid" &&
      (host.metadata !== verified ||
        (doc &&
          !sameHeads(
            A.getHeads(loadedPageValue(host.handle, "document handle").doc()),
            A.getHeads(doc),
          )))
    )
      event.preview = "changed";
    state = lifecycleState(host);
  }
  if (tables && !(event.type === "purgeConfirm" && event.preview === "valid"))
    holdUntilSettled(host.ctx, host.surveyTables("stay"));
  // No await from the head guard to the policy-visible record.
  if (event.type === "trash") {
    const unopened = Boolean(host.formatRefusal());
    // A caller's trash: a Page whose documents this host doesn't open has
    // no revision to match, so a trash without one proceeds and one with
    // it is invalid. delete_project's own trash sends base_comment_heads,
    // null when the deletion read a record whose documents this host
    // doesn't open; it applies only while the host still opens exactly
    // what the deletion read, at those heads.
    const checks: HeadsCheck[] =
      args.base_comment_heads === undefined
        ? [
            host.handle
              ? callerCheck(host.handle.doc())
              : unopened && callerHeads === undefined
                ? "absent"
                : "invalid",
          ]
        : (args.base_comment_heads === null) !== unopened
          ? ["mismatch"]
          : unopened
            ? ["absent"]
            : [
                host.handle ? headsCheck(host.handle.doc(), args.base_heads) : "invalid",
                commentHeadsCheck(host.commentsHandle?.doc(), args.base_comment_heads),
              ];
    event.heads = checks.includes("invalid")
      ? "invalid"
      : checks.includes("mismatch")
        ? "mismatch"
        : checks[0];
  }
  const result = pageLifecycle.step(state, event);
  if (result.effects.length) {
    prepareLifecycle(host, type, state, context);
    await applyLifecycle(host, result.effects, context);
  }
  return lifecycleReply(host, result.response, context);
}

/** Build the records a transition commits: the next record, its receipt,
 * and the pending commit that `begin` installs.
 */
function prepareLifecycle(
  host: PageLifecycleHost,
  type: LifecycleRequestEvent["type"],
  state: PageLifecycleState,
  context: LifecycleContext,
) {
  if (type === "purgePreview") return;
  const key = loadedPageValue(context.key, "operation key");
  const digest = loadedPageValue(context.digest, "operation digest");
  const identity = loadedPageValue(context.identity, "request identity");
  const metadata = loadedPageValue(host.metadata, "metadata");
  const pageId = metadata.pageId;
  const revision = metadata.lifecycleRevision ?? 0;
  if (type === "trash") {
    if (state.name === "trashed") {
      context.record = lifecycleRecord(
        host,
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
      title: catalogTitle(host.pageTitle()),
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
      record: lifecycleRecord(host, "trash_page", digest, receipt, revision + 1),
      metadata: next,
    };
    context.receipt = receipt;
    return;
  }
  if (type === "restore") {
    const title = catalogTitle(host.pageTitle());
    if (state.name === "active") {
      context.record = lifecycleRecord(host, "restore_page", digest, {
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
      record: lifecycleRecord(host, "restore_page", digest, receipt, revision + 1),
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
      record: lifecycleRecord(host, "purge_page", digest, receipt, revision + 1),
    };
    context.receipt = receipt;
  }
}

/** Run page-lifecycle effects in order. If one fails, a begun phase stays in
 * `pendingLifecycle` and the next request repeats its sequence (commitOk).
 */
export async function applyLifecycle(
  host: PageLifecycleHost,
  effects: readonly LifecycleEffect[],
  context: LifecycleContext = {},
) {
  for (const effect of effects) await lifecycleEffect(host, effect, context);
}

async function lifecycleEffect(
  host: PageLifecycleHost,
  effect: LifecycleEffect,
  context: LifecycleContext,
) {
  const pending = host.pendingLifecycle;
  switch (effect.type) {
    case "withdrawAccess":
      // Access is withdrawn before the record is durable, like an ACL
      // reduction. Disconnected peers rebroadcast profiles as they close.
      host.metadata = loadedPageValue(context.next, "next lifecycle record");
      // The published image goes with access. A failed delete is not held
      // against the transition: the image route checks an old record with
      // this host again (PREVIEW_RECORD_FRESH_MS).
      try {
        await host.env.PAGES_ASSETS?.delete(previewRecordKey(host.metadata.pageId));
      } catch {
        // Left to the image route's recheck.
      }
      return;
    case "begin":
      host.pendingLifecycle = loadedPageValue(context.pending, "pending lifecycle");
      return;
    case "restrictIndex":
      // Removes non-owner listing rows before the record is durable.
      if (catalogIndexEpoch(host.env))
        await host.restrictIndex(loadedPageValue(host.metadata, "metadata"), undefined);
      return;
    case "putRecord":
      if (!effect.receipt) await host.ctx.storage.put("host/document", host.metadata);
      else if (pending)
        await commitLifecycle(
          host,
          pending.key,
          pending.record,
          effect.record ? (pending.metadata ?? host.metadata) : undefined,
        );
      else
        await commitLifecycle(
          host,
          loadedPageValue(context.key, "operation key"),
          loadedPageValue(context.record, "lifecycle receipt"),
        );
      return;
    case "sync":
      await host.ctx.storage.sync();
      return;
    case "install":
      if (context.intent) {
        host.metadata = context.intent.metadata;
        host.observeActivity();
      } else host.metadata = loadedPageValue(pending?.metadata, "pending lifecycle metadata");
      return;
    case "refreshAccess":
      loadedPageValue(host.plain, "sync host").refresh();
      host.activity?.prune();
      return;
    case "projectTitle":
      // The restore commit already recorded the observation. Deliver it
      // with its original time, including after a retry or a restart.
      await host.deliverTitleProjection();
      host.searchPush?.request();
      host.searchPush?.pump();
      host.commentInbox?.request();
      host.commentInbox?.pump();
      return;
    case "retireIndex":
      await host.retireIndex();
      // A trashed Page leaves its readers' search indexes once its record
      // is durable. A deletion stopped the writer at `closePolicy` or
      // `dropDocument`; retireIndex sends its removals.
      if (pageState(host.metadata) === "trashed") {
        host.searchPush?.request();
        host.searchPush?.pump();
        host.commentInbox?.request();
        host.commentInbox?.pump();
      }
      return;
    case "oweTables":
      await host.oweTables();
      return;
    case "releaseTables":
      await host.releaseTables(tableReleaseBounds.purgeMs);
      return;
    case "closePolicy":
      host.contentActivity?.stop();
      host.projectLease?.stop();
      host.pageCard?.stop();
      host.searchPush?.stop();
      host.commentInbox?.stop();
      host.scheduledAlarmAt = undefined;
      host.unwatchContent();
      host.activity?.close();
      loadedPageValue(host.plain, "sync host").disconnectAll();
      return;
    case "deleteDocument": {
      await host.forgetContent();
      // Every document goes together: the Page, its comments, its sources
      // and its views. From metadata and the view list, not loaded
      // handles: a deleted Page boots without them.
      const sourcesId =
        (recordNamesSources(host.metadata) || host.sourcesHandle) &&
        (await host.sourcesDocumentId());
      // Every listed view, and any served whose record step didn't finish.
      const viewIds = new Set([
        ...(await host.storedViewIds()),
        ...host.servedViews().map(([viewId]) => viewId),
      ]);
      const viewDocumentIds = [];
      for (const viewId of viewIds)
        viewDocumentIds.push(
          derivedDocumentId(
            host.views?.get(viewId)?.uuid ??
              (await viewDocUuid(loadedPageValue(host.metadata, "metadata").pageId, viewId)),
          ),
        );
      await loadedPageValue(host.repo, "document repository").delete(
        loadedPageValue(host.metadata, "metadata").documentId,
      );
      if (host.commentsUuid)
        await loadedPageValue(host.repo, "document repository").delete(
          commentsDocumentId(host.commentsUuid),
        );
      if (sourcesId) await loadedPageValue(host.repo, "document repository").delete(sourcesId);
      if (await host.ctx.storage.get("host/state")) {
        await loadedPageValue(host.repo, "document repository").delete(
          await host.stateDocumentId(),
        );
        await host.ctx.storage.delete("host/state");
      }
      for (const documentId of viewDocumentIds)
        await loadedPageValue(host.repo, "document repository").delete(documentId);
      host.dropSources();
      host.dropState();
      host.dropViews();
      // Before the asset prefix goes, so no summary or cached bytes land after it.
      host.datasetSummariesClosed = true;
      host.datasetSummaries?.close();
      host.sourceBytesClosed = true;
      host.sourceBytes?.close();
      await host.deleteAssets();
      await loadedPageValue(host.plain, "sync host").forget(
        [
          loadedPageValue(host.metadata, "metadata").documentId,
          host.commentsUuid && commentsDocumentId(host.commentsUuid),
          sourcesId,
          ...viewDocumentIds,
        ].filter((id): id is string => typeof id === "string" && id.length !== 0),
      );
      // After the documents: a restart that still finds the list repeats
      // the deletes above.
      await clearPrefixes(host.ctx.storage, [
        VIEW_KEY_PREFIX,
        VIEW_SNAPSHOT_PREFIX,
        RENDER_LINK_PREFIX,
      ]);
      if (loadedPageValue(host.metadata, "metadata").recordStorageMigratedFrom)
        await host.purgeConvertedRecords();
      return;
    }
    case "flush":
      // A deleted document has nothing left to flush; the barrier stays.
      await loadedPageValue(host.plain, "sync host").flush(
        pageState(host.metadata) === "deleted" ? [] : host.documentIds(),
      );
      return;
    case "finishDeletion":
      // Barriers are complete for this process; a restart repeats them.
      host.deletionFinished = true;
      return;
    case "dropDocument":
      // A tombstone deletes the Page as a purge does.
      await host.forgetContent();
      host.handle = undefined;
      host.commentsHandle = undefined;
      host.dropSources();
      host.dropState();
      host.dropViews();
      return;
    case "loadDocument":
      await host.loadDocument();
      return;
    case "importDocument": {
      const intent = loadedPageValue(context.intent, "creation intent");
      // An intent whose record names formats this build doesn't write
      // imports nothing: its record installs and the host refuses it.
      if (!recordFormatsWritten(intent.metadata)) return;
      // A replayed creation may find the document stored already.
      loadedPageValue(host.plain, "sync host").serve(intent.metadata.documentId, PAGE_MODULE.kind);
      host.handle = await loadedPageValue(host.repo, "document repository").import(intent.bytes, {
        docId: intent.metadata.documentId,
      });
      await host.loadComments();
      await host.watchContent();
      // Before its record is installed, `install` starts presence instead.
      if (host.metadata) host.observeActivity();
      return;
    }
    case "deleteCreation":
      await host.ctx.storage.delete("host/creation");
      return;
    case "end":
      host.pendingLifecycle = undefined;
      return;
    default:
      throw new Error("Unknown lifecycle effect");
  }
}

/** Repeat a pending commit's sequence from its first step (commitOk). A
 * failure leaves the phase for the next request.
 */
export async function settleLifecycle(host: PageLifecycleHost) {
  const { effects } = pageLifecycle.step(lifecycleState(host), { type: "commitOk" });
  await applyLifecycle(host, effects);
}

/** The HTTP reply a page-lifecycle response describes. */
export async function lifecycleReply(
  host: PageLifecycleHost,
  replyFromMachine: LifecycleResponse | undefined,
  context: LifecycleContext = {},
) {
  const response = loadedPageValue(replyFromMachine, "lifecycle response");
  if ("error" in response) {
    if (response.status >= 500) return json({ error: response.error }, response.status);
    const error = new HttpError(response.status, response.error, response.code);
    // A trash refused for a stale or unknown revision names the live one, as
    // an edit refusal does.
    if (["stale_revision", "resync_required"].includes(response.code ?? "") && host.handle)
      Object.assign(error, { details: { current_heads: A.getHeads(host.handle.doc()) } });
    const reply = errorResponse(await host.agentRefusal(error), "page-lifecycle");
    // Every refusal before the record changes lets the Catalog release its
    // reservation, as for a rejected creation.
    if (response.beforeChange) reply.headers.set("x-pages-lifecycle-rejected", "before-change");
    return reply;
  }
  switch (response.reply) {
    case "receipt":
      return lifecycleResponse(host, context.receipt);
    case "recorded": {
      const recorded = loadedPageValue(context.recorded, "recorded receipt");
      if (
        recorded.operation === "trash_page" &&
        host.metadata &&
        pageState(host.metadata) === "trashed" &&
        recorded.revision === (host.metadata.lifecycleRevision ?? 0)
      )
        await host.retireCatalogIndex(host.metadata);
      return lifecycleResponse(host, recorded.receipt);
    }
    case "deletion":
      return lifecycleResponse(host, deletionReceipt(host));
    case "superseded":
      return supersededResponse(host);
    case "preview": {
      // A Page whose documents this host doesn't open is described from
      // its record and the title it last projected. The preview_token
      // binds the content it describes; the preview names no revision.
      const doc = host.handle?.doc() ?? null;
      const metadata = trashedMetadata(host.metadata);
      return json({
        page_id: metadata.pageId,
        ...publicTrash(metadata),
        ...(doc
          ? purgeImpact(metadata, doc, host.commentsView())
          : purgeImpact(metadata, null, undefined, host.pageTitle())),
        ...(await issuePurgePreview(
          host.ctx.storage,
          metadata,
          doc,
          loadedPageValue(context.identity, "preview identity").principal,
          tablesBinding(context.tables),
        )),
        ...(context.tables && { live_tables: shownTables(context.tables) }),
      });
    }
    case "current":
      return json(host.metadata ? lifecycleCurrent(host) : { state: "missing" });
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
export async function acceptTombstone(host: PageLifecycleHost) {
  const result = pageLifecycle.step(lifecycleState(host), { type: "tombstone" });
  if (result.effects.length) await host.withdrawListing?.();
  const context: LifecycleContext = {};
  if (result.effects.length)
    context.next = {
      ...loadedPageValue(host.metadata, "metadata"),
      lifecycleRevision: (loadedPageValue(host.metadata, "metadata").lifecycleRevision ?? 0) + 1,
      purged: { purged_at: new Date().toISOString(), reason: "deleted_by_earlier_build" },
    };
  await applyLifecycle(host, result.effects, context);
  return lifecycleReply(host, result.response);
}

function deletionReceipt(host: PageLifecycleHost) {
  const deletion = host.metadata?.deletion;
  return deletion && typeof deletion === "object" ? deletion.receipt : undefined;
}

function lifecycleRecord(
  host: PageLifecycleHost,
  operation: LifecycleOperation,
  digest: string,
  receipt: LifecycleReceipt,
  revision = loadedPageValue(host.metadata, "metadata").lifecycleRevision ?? 0,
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
async function commitLifecycle(
  host: PageLifecycleHost,
  key: string,
  record: LifecycleJournalEntry,
  metadata?: PageHostRecord,
) {
  const storage = host.ctx.storage;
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
    host.titleProjection = titleProjection(undefined, {
      type: "restore",
      record: restoredTitle,
    }).state;
    await host.titleStorageTail;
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

function supersededResponse(host: PageLifecycleHost) {
  // Not recorded: the revision only grows, so a stale expectation stays
  // stale, and the Catalog may retarget a request it has just reserved.
  return lifecycleResponse(host, {
    page_id: loadedPageValue(host.metadata, "metadata").pageId,
    superseded: true,
    applied: false,
    state: pageState(host.metadata),
  });
}

export async function register(host: PageLifecycleHost, request: Request, identity: PageIdentity) {
  requireWrite(identity);
  let intent;
  // Only rejections before recording a creation may release the Catalog slot.
  // An interrupted import keeps its immutable bytes and exact request digest.
  try {
    const args = await pageArguments(request);
    requireRegistrationAccount(args, identity);
    if (!validPageId(args.page_id) || (host.ctx.id.name && args.page_id !== host.ctx.id.name))
      throw new HttpError(400, "Invalid page_id");
    requireNonce(args);
    const digest = await fingerprint("register_page", args, identity);
    intent = await host.ctx.storage.get<PageCreationIntent>("host/creation");
    const metadata = host.metadata ?? intent?.metadata;
    if (metadata) {
      if (metadata.owner !== identity.principal) throw new HttpError(403, "Document access denied");
      // A completed registration still replays after trashing; the browser
      // treats "Page was deleted" as permanent and forgets its local copy.
      if (pageState(metadata) === "deleted") throw new HttpError(409, "Page was deleted");
      if (metadata.registration !== digest)
        throw new HttpError(409, "Page already has another creation request", "creation_conflict");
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
    await host.ctx.storage.put("host/creation", intent);
    await host.initializeRepo(intent.metadata);
    await host.finishCreation(intent);
  } else await host.flush();
  return json(loadedPageValue(host.metadata, "metadata").createdReceipt, 201);
}
