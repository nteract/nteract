import type { DurableObjectState } from "@cloudflare/workers-types";
import * as A from "@automerge/automerge";
import type { HostEnv } from "./host-env.ts";
import { pageDocument, commentsDocument, viewDocument } from "./page-document.ts";
import { isMap } from "../model/view-record.ts";
import { LIBRARY_CATALOG_REVISION } from "../shared/library-catalog.ts";
import { requireSupportedSchema } from "../model/schema-features.ts";
import { applyComment } from "../model/comments.ts";
import { guardCommentIntent, passageComment } from "../model/comment-guard.ts";
import { authorOf } from "../model/author.ts";
import {
  checkValidatedSources,
  pendingDerivations,
  setSources,
  validatedSourceBatch,
  type ComputedDerivation,
} from "../model/sources-doc.ts";
import { checkViewBindings, readView, setView, validateViewOperation } from "../model/view-doc.ts";
import { createModuleReader, sourceImportWarnings, viewImportCheck } from "./view-imports.ts";
import { computeDerivations } from "./derived-sources.ts";
import { inlineSourceArguments, storeInlineSources } from "./inline-sources.ts";
import type { SourceBytesCache } from "./source-bytes.ts";
import { MAX_VIEWS, validViewId } from "../shared/views.ts";
import { viewDocUuid } from "../shared/document-ids.ts";
import type { SourcesEvent } from "./sources-lifecycle.ts";
import type { ViewEvent } from "./view-lifecycle.ts";
import { agentFromProvenance } from "./client-provenance.ts";
import { ASSET_UPLOAD_OPERATION } from "./asset-uploads.ts";
import { canIssueRenderLink, renderLinksEnabled } from "./render-links.ts";
import { authenticate, HttpError, logFailure } from "./auth.ts";
import {
  inspectOperation,
  operationEntryBytes,
  readRevisions,
  requireJournalRoom,
  reserveOperation,
  revisionClock,
} from "./operation-journal.ts";
import { fencedHeads, headsFor, parseRevision } from "./revisions.ts";
import { SOURCES_MODULE, VIEW_MODULE, keyedDoc } from "./document-modules.ts";
import {
  readViewLiveState,
  viewStateMetaFromRecord,
  type ChannelTypeRule,
  type StatePatchRequest,
  type ViewStateSnapshot,
} from "../shared/view-state.ts";
import type { ViewStateStore } from "./view-state-store.ts";
import type { PlainSync } from "./plain-sync.ts";
import type { DocumentPolicy } from "./policy.ts";
import {
  COMMENTS_DOC,
  PAGE_DOC,
  SOURCES_DOC,
  type DocumentHandle,
  documentMutation,
  fingerprint,
  operationKey,
  recoverDocumentMutations,
  requireNonce,
} from "./mutations.ts";
import { pageState } from "./access.ts";
import { isHistoryCapacityError } from "./history-admission.ts";
import { addPageTag, removePageTag } from "./page-tags-store.ts";
import { requireStoredDatasetAsset } from "./image-assets.ts";
import { checkHintedAssets } from "./dataset-copies.ts";
import { SourceCopyRequired, parseSourceCopies } from "./source-copies.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import type { PageActivity } from "./page-activity.ts";
import { publicIdentity } from "./gateway.ts";
import {
  pageTagsDatabase,
  recordNamesSources,
  sourceRefusal,
  tagsUnavailable,
  viewRefusal,
} from "./host-support.ts";
import {
  type HostHandle,
  type PageHostRecord,
  type PageIdentity,
  type PageToolCall,
  type ViewEntry,
  loadedPageValue,
} from "./page-host-types.ts";

export interface PageToolsHost {
  readonly ctx: DurableObjectState;
  readonly env: HostEnv;
  readonly policy?: DocumentPolicy;
  readonly plain?: PlainSync;
  readonly metadata: PageHostRecord | undefined;
  readonly handle?: HostHandle;
  readonly commentsHandle?: HostHandle;
  readonly sourcesHandle?: HostHandle;
  readonly sourcesUuid?: string;
  readonly viewState: ViewStateStore;
  readonly views?: Map<string, ViewEntry>;
  readonly activity?: PageActivity;
  commentsView(): ReturnType<HostHandle["doc"]> | undefined;
  flush(): Promise<void>;
  sourcesDocumentId(): Promise<string>;
  sourcesView(): ReturnType<HostHandle["doc"]> | undefined;
  stateDoc(): ViewStateSnapshot | undefined;
  assertStateWritable(): void;
  sendStateSnapshot(): void;
  broadcastStateDelta(result: {
    seq: number;
    sets: Readonly<Record<string, string>>;
    deletes: readonly string[];
  }): void;
  chargeStateRate(principal: string, target: string | readonly string[]): void;
  channelTypeRules(name: string): ChannelTypeRule[];
  pageEditable(): boolean;
  identify(request: Request): Promise<PageIdentity>;
  sourceBytesCache(): SourceBytesCache | null;
  servedViews(): [string, ViewEntry][];
  viewDoc(viewId: string): ReturnType<HostHandle["doc"]> | undefined;
  sourcesEvent(event: SourcesEvent): Promise<unknown>;
  datasetSummary(assetId: string): Promise<unknown>;
  viewSlot<T>(step: () => Promise<T>): Promise<T>;
  storedViewIds(): Promise<string[]>;
  viewEntry(viewId: string): Promise<ViewEntry>;
  viewEvent(viewId: string, event: ViewEvent): Promise<unknown>;
  forgetIdleView(viewId: string): void;
  viewFormatRefusal(viewId: string): Promise<Error | undefined>;
  viewPreview(identity: PageIdentity, viewId: string): Promise<Record<string, unknown> | undefined>;
}

/** A pending derived write can block its own document without blocking the Page. */
async function derivedMutation(options: Parameters<typeof documentMutation>[0]) {
  try {
    return await documentMutation(options);
  } catch (error) {
    if (!isHistoryCapacityError(error)) throw error;
    throw new HttpError(
      409,
      "A pending edit exceeds this document's history capacity.",
      "page_recovery_blocked",
    );
  }
}

/**
 * Confirm that `owner`'s Catalog reserved `pageId` for a delegated creation
 * (a Project editor creating a Page inside the Project). The Catalog keeps a
 * pending entry with this caller as creator, which it reserves after
 * deciding create_items for the caller. A forged owner, a Page reserved
 * for someone else, or a finished creation is refused.
 */
export async function requireDelegatedCreation(
  host: PageToolsHost,
  owner: unknown,
  pageId: unknown,
  identity: PageIdentity,
) {
  if (typeof owner !== "string" || !owner) throw new HttpError(400, "Invalid owner");
  const response = await host.env.CATALOGS.getByName(owner).fetch(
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

/** This Page's revision handles, as the agent-edge reads use them:
 * `handles([[doc, heads], ...])` names revisions, minting in one put when
 * needed, `handle(doc, heads)` names one, and `heads(doc, handle, name)`
 * resolves one. Runs in the Page's queue. */
export function revisionTable(host: PageToolsHost) {
  const storage = host.ctx.storage;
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
export async function agentRefusal(host: PageToolsHost, caught: unknown) {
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
    const comments = host.commentsView();
    const [current_revision, comment_revision] = Array.isArray(current_heads)
      ? await revisionTable(host).handles([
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
export async function writeTag(
  host: PageToolsHost,
  adding: boolean,
  identity: PageIdentity,
  pageId: string,
  tag: string,
) {
  const db = await pageTagsDatabase(host.env, host.ctx);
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
export async function writeComment(
  host: PageToolsHost,
  request: Request,
  identity: PageIdentity,
  body: PageToolCall,
) {
  loadedPageValue(host.policy, "access policy").account(identity, "comment");
  host.commentsView();
  const role = loadedPageValue(host.policy, "access policy").account(identity).role;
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
    ? agentFromProvenance("clientProvenance" in identity ? identity.clientProvenance : undefined, {
        includeIcon: true,
      })
    : undefined;
  // The Page snapshot a new comment anchors in. The guard captures it and
  // the edit uses it, with no await between them.
  let page: ReturnType<typeof pageDocument> | undefined;
  let applied: string[] | undefined;
  const receipt = await documentMutation({
    storage: host.ctx.storage,
    hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
    handle: loadedPageValue(host.commentsHandle, "comments handle"),
    doc: COMMENTS_DOC,
    pageId: loadedPageValue(host.metadata, "metadata").pageId,
    operation,
    args,
    identity,
    agent,
    schemaDoc: () => loadedPageValue(host.handle, "document handle").doc(),
    baseRevision: (input) =>
      passageComment(operation, { action: input.action, selected_text: input.selected_text })
        ? input.revision
        : undefined,
    // Receipts carry no image prerequisites; this only re-checks access
    // after the journal inspection awaited storage.
    prepare: async () => {
      loadedPageValue(host.policy, "access policy").account(
        await authenticate(request, host.env),
        "comment",
      );
    },
    guard: (input, baseHeads) => {
      page = pageDocument(loadedPageValue(host.handle, "document handle").doc());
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
    pageHeads: () => A.getHeads(loadedPageValue(host.handle, "document handle").doc()),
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
    flush: () => host.flush(),
  });
  loadedPageValue(host.commentsHandle, "comments handle").broadcast({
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
    host.activity?.clearCommentActivity(identity, args.thread_id);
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
 *
 * `prepare` also computes the derived sources the batch defines or feeds
 * (derived-sources.ts), so an input and its results change together. A
 * definition that gives no result is refused; an input that stops giving one
 * is written, and its derived source reports the problem.
 */
export async function writeSources(
  host: PageToolsHost,
  request: Request,
  identity: PageIdentity,
  body: PageToolCall,
) {
  let args, inline;
  try {
    ({ args, inline } = await inlineSourceArguments(body.arguments ?? {}));
  } catch (error) {
    throw sourceRefusal(error);
  }

  const mediaTypes = new Map<string, string>();
  let derived: ComputedDerivation[] = [];
  let importWarnings: Awaited<ReturnType<typeof sourceImportWarnings>> = [];
  // Stored on the source as its writer's agent, so the retry fingerprint
  // covers it, as a comment's does.
  const agent = agentFromProvenance(
    "clientProvenance" in identity ? identity.clientProvenance : undefined,
  );
  await host.sourcesDocumentId();
  let genesis: A.Doc<Record<string, unknown>> | undefined;
  const handle: DocumentHandle = {
    doc: () =>
      host.sourcesView() ??
      (genesis ??= SOURCES_MODULE.derived.genesis(
        loadedPageValue(host.sourcesUuid, "sources UUID"),
      )),
    update: (fn, options) =>
      loadedPageValue(host.sourcesHandle, "sources handle").update(fn, options),
  };
  try {
    const receipt = await derivedMutation({
      storage: host.ctx.storage,
      hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
      handle,
      doc: SOURCES_DOC,
      beforeNewIntent: async () => {
        if (host.sourcesView() && host.pageEditable())
          await recoverDocumentMutations(
            host.ctx.storage,
            loadedPageValue(host.sourcesHandle, "sources handle"),
            () => host.flush(),
            SOURCES_DOC,
          );
      },
      // edit_page's nonces share one lane, whichever document a batch writes.
      lane: PAGE_DOC,
      // A named upload is fenced by create-only source_revision. Its caller
      // has read no Page revision. Ordinary edits keep their revision check.
      ...(body.operation === ASSET_UPLOAD_OPERATION && { baseRevision: () => undefined }),
      pageId: loadedPageValue(host.metadata, "metadata").pageId,
      operation: body.operation,
      args,
      identity,
      agent,
      // The Page's stamp gates every document of the Page, as SyncHost's
      // gate does, so it is checked before the intent is journaled. A
      // recorded receipt still replays.
      guard: (input) => {
        requireSupportedSchema(loadedPageValue(host.handle, "document handle").doc());
        return input;
      },
      schemaDoc: () => loadedPageValue(host.handle, "document handle").doc(),
      pageHeads: () => A.getHeads(loadedPageValue(host.handle, "document handle").doc()),
      prepare: async () => {
        let checkedBatch;
        try {
          checkedBatch = validatedSourceBatch(args.operations);
          checkValidatedSources(handle.doc(), checkedBatch.operations);
        } catch (error) {
          throw sourceRefusal(error);
        }
        const checkAsset = async ({ assetId }: { assetId: string }) => {
          const dataset = await requireStoredDatasetAsset(host.env.PAGES_ASSETS, {
            pageId: loadedPageValue(host.metadata, "metadata").pageId,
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
          loadedPageValue(host.policy, "access policy").account(await host.identify(request), true);
          await storeInlineSources(
            host.env.PAGES_ASSETS,
            loadedPageValue(host.metadata, "metadata").pageId,
            inline,
          );
          const cache = host.sourceBytesCache();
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
          views: host.servedViews().map(([viewId]) => {
            try {
              return readView(host.viewDoc(viewId), viewId);
            } catch {
              return undefined;
            }
          }),
          sourcesDoc: handle.doc(),
          readImports: moduleReader(host),
        });
        // The batch's derived sources, and each source derived from one it
        // changes. Results are stored before the change that names them.
        const pending = pendingDerivations(handle.doc(), checkedBatch.operations, (op) => {
          const assetId = resolvedCopies.get(op.source_id)?.asset_id ?? op.asset_id;
          const mediaType = assetId === undefined ? undefined : mediaTypes.get(assetId);
          if (assetId === undefined || mediaType === undefined)
            throw Error("A source's asset has no checked media type");
          return { asset_id: assetId, media_type: mediaType };
        });
        if (pending.length) {
          loadedPageValue(host.policy, "access policy").account(await host.identify(request), true);
          derived = await computeDerivations(pending, {
            bucket: host.env.PAGES_ASSETS,
            pageId: loadedPageValue(host.metadata, "metadata").pageId,
          });
          for (const { result } of derived)
            if ("asset_id" in result) mediaTypes.set(result.asset_id, result.media_type);
        }
        // Access can change while the asset records are read.
        loadedPageValue(host.policy, "access policy").account(await host.identify(request), true);
        await host.sourcesEvent({ type: "create", recorded: recordNamesSources(host.metadata) });
      },
      apply: (draft, effectiveArgs) => {
        try {
          return {
            edits: setSources(draft, effectiveArgs.operations, {
              mediaTypes,
              by: authorOf(publicIdentity(identity), agent),
              resolvedCopies: parseSourceCopies(body.source_copies),
              derived,
            }).map((edit, index) =>
              importWarnings[index]?.length ? { ...edit, warnings: importWarnings[index] } : edit,
            ),
          };
        } catch (error) {
          throw sourceRefusal(error);
        }
      },
      flush: () => host.flush(),
    });
    // Summarize each named dataset now, so the first read of the source
    // finds its summary stored. A replayed receipt names no new asset.
    for (const [assetId, mediaType] of mediaTypes)
      if (mediaType === PARQUET_MEDIA_TYPE) host.ctx.waitUntil(host.datasetSummary(assetId));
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
async function takeViewSlot(
  host: PageToolsHost,
  request: Request,
  identity: PageIdentity,
  op: Record<string, unknown> & { view_id: string },
  args: Record<string, unknown>,
  handle: DocumentHandle,
): Promise<false | { warnings: Awaited<ReturnType<typeof viewImportCheck>> }> {
  const viewId = op.view_id;
  requireSupportedSchema(loadedPageValue(host.handle, "document handle").doc());
  let warnings;
  try {
    const sourcesDoc = host.sourcesView();
    const checked = validateViewOperation(op);
    checkViewBindings(handle.doc(), checked, sourcesDoc);
    warnings = await viewImportCheck(checked, {
      sourcesDoc,
      readImports: moduleReader(host),
    });
  } catch (error) {
    throw viewRefusal(error);
  }
  const taken = await host.viewSlot(async () => {
    const listed = await host.storedViewIds();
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
    await requireJournalRoom(host.ctx.storage, {
      bytes: 2 * operationEntryBytes("", args) + 4096,
    });
    // Access can change while the view list is read. The credential is the
    // request's own, so it names the principal the write is attributed to,
    // or the write is refused.
    const current = await authenticate(request, host.env);
    if (current.principal !== identity.principal)
      throw new HttpError(403, "Document access denied");
    loadedPageValue(host.policy, "access policy").account(current, true);
    const entry = await host.viewEntry(viewId);
    try {
      // Until a release a boot or an earlier write left unfinished ends,
      // the id takes no write.
      if (entry.state.name === "releasing") {
        try {
          await host.viewEvent(viewId, { type: "release" });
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
      await host.viewEvent(viewId, { type: "create", recorded: listed.includes(viewId) });
      return true;
    } finally {
      host.forgetIdleView(viewId);
    }
  });
  return taken ? { warnings } : false;
}

/** A reader of module imports for one write's import check, over this
 * Page's warm source-bytes LRU with R2 fallback (view-imports.ts). */
function moduleReader(host: PageToolsHost) {
  const cache = host.sourceBytesCache();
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
export async function writeView(
  host: PageToolsHost,
  request: Request,
  identity: PageIdentity,
  body: PageToolCall,
) {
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
  const unsupported = await host.viewFormatRefusal(viewId);
  if (unsupported) throw unsupported;
  // Stored as the view's producer, so the retry fingerprint covers it, as
  // a source's does.
  const agent = agentFromProvenance(
    "clientProvenance" in identity ? identity.clientProvenance : undefined,
  );
  const uuid =
    host.views?.get(viewId)?.uuid ??
    (await viewDocUuid(loadedPageValue(host.metadata, "metadata").pageId, viewId));
  let genesis: A.Doc<Record<string, unknown>> | undefined;
  let viewRevision: string | undefined;
  let warnings: Awaited<ReturnType<typeof viewImportCheck>> = [];
  const handle: DocumentHandle = {
    doc: () => host.viewDoc(viewId) ?? (genesis ??= VIEW_MODULE.derived.genesis(uuid)),
    update: (fn, options) =>
      loadedPageValue(host.views?.get(viewId)?.handle, "view handle").update(fn, options),
  };
  try {
    // Confirm the stored view-state format is supported BEFORE committing the
    // view document, so an unsupported format fails cleanly without leaving a
    // committed view behind.
    const rawPersistence = (op as Record<string, unknown>).persistence;
    if (isMap(rawPersistence) && Object.keys(rawPersistence).length > 0) {
      host.assertStateWritable();
    }
    const receipt = await derivedMutation({
      storage: host.ctx.storage,
      hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
      handle,
      beforeNewIntent: async () => {
        if (host.viewDoc(viewId) && host.pageEditable())
          await recoverDocumentMutations(
            host.ctx.storage,
            loadedPageValue(host.views?.get(viewId)?.handle, "view handle"),
            () => host.flush(),
            doc,
          );
      },
      doc,
      // edit_page's nonces share one lane, whichever document a batch writes.
      lane: PAGE_DOC,
      pageId: loadedPageValue(host.metadata, "metadata").pageId,
      operation: body.operation,
      args,
      identity,
      agent,
      // The Page's stamp gates every document of the Page, as SyncHost's
      // gate does, so it is checked before the intent is journaled. A
      // recorded receipt still replays.
      guard: (input) => {
        requireSupportedSchema(loadedPageValue(host.handle, "document handle").doc());
        return input;
      },
      schemaDoc: () => loadedPageValue(host.handle, "document handle").doc(),
      pageHeads: () => A.getHeads(loadedPageValue(host.handle, "document handle").doc()),
      prepare: async () => {
        // A release this write finishes first awaits storage, so every
        // check runs again after it, from the top. A release only runs
        // from `releasing`, so the second pass takes the slot or refuses.
        let taken;
        while (!(taken = await takeViewSlot(host, request, identity, op, args, handle)));
        ({ warnings } = taken);
      },
      apply: (draft, effectiveArgs) => {
        try {
          const edit = setView(
            viewDocument(draft),
            Array.isArray(effectiveArgs.operations) ? effectiveArgs.operations[0] : undefined,
            {
              catalogRevision: LIBRARY_CATALOG_REVISION,
              sourcesDoc: host.sourcesView(),
              by: authorOf(publicIdentity(identity), agent),
            },
          );
          viewRevision = edit.view_revision;
          const allWarnings = [
            ...warnings,
            ...(edit.removed_state_keys?.length
              ? [
                  {
                    code: "state_key_removed",
                    keys: edit.removed_state_keys,
                    suggested_action: `Removed persisted key(s) (${edit.removed_state_keys.join(", ")}) from persistence; their live shared values are no longer read.`,
                  },
                ]
              : []),
          ];
          return { edits: [allWarnings.length ? { ...edit, warnings: allWarnings } : edit] };
        } catch (error) {
          throw viewRefusal(error);
        }
      },
      receiptFields: async () => ({ view_revision: viewRevision }),
      flush: () => host.flush(),
    });
    // The preview link is minted when forming the authorized response,
    // outside the persisted receipt: each retry gets a fresh unspent URL,
    // flag changes take effect immediately, Project content and ineligible
    // credentials get none, and a minting failure never fails the save.
    const preview =
      receipt &&
      !body.project_content &&
      renderLinksEnabled(host.env) &&
      canIssueRenderLink(identity) &&
      pageState(host.metadata) === "active"
        ? await host.viewPreview(identity, viewId)
        : undefined;
    return preview ? { ...receipt, preview } : receipt;
  } finally {
    if (genesis) A.free(genesis);
  }
}

/**
 * Homogeneous `edit_page` `set_view_state` batch (one or more ops): journaled
 * with nonce idempotency and committed atomically with the plain DO view-state
 * store in one `storage.put` + `storage.sync()` call, then broadcast to
 * connected sockets as a single combined delta.
 */
export async function writeViewState(
  host: PageToolsHost,
  _request: Request,
  identity: PageIdentity,
  body: PageToolCall,
) {
  const args = body.arguments ?? {};
  const rawOps: unknown[] = Array.isArray(args.operations) ? args.operations : [];
  if (rawOps.length === 0)
    throw new HttpError(400, "Not a set_view_state operation", "invalid_state");
  if (rawOps.length > 100)
    throw new HttpError(400, "Provide up to 100 operations", "invalid_arguments");
  for (const raw of rawOps) {
    if (!isMap(raw) || raw.op !== "set_view_state")
      throw new HttpError(400, "Not a set_view_state operation", "invalid_state");
  }
  requireNonce(args);
  const agent = agentFromProvenance(
    "clientProvenance" in identity ? identity.clientProvenance : undefined,
  );
  const key = await operationKey(args, identity, PAGE_DOC);
  const digest = await fingerprint(body.operation, args, identity, agent);
  const inspected = await inspectOperation(host.ctx.storage, { key, digest });
  if (inspected.entry && !inspected.entry.pending) {
    // A prior attempt may have written the receipt before its sync barrier failed.
    if (typeof host.ctx.storage.sync === "function") await host.ctx.storage.sync();
    if (await host.viewState.reloadIfDirty()) host.sendStateSnapshot();
    return inspected.entry.receipt;
  }

  const pageDoc = loadedPageValue(host.handle, "document handle").doc();
  requireSupportedSchema(pageDoc);
  if (args.revision === undefined)
    throw new HttpError(400, "revision from read_page is required", "invalid_revision");
  parseRevision(args.revision, PAGE_DOC);
  await fencedHeads(
    host.ctx.storage,
    PAGE_DOC,
    args.revision,
    (await revisionClock(host.ctx.storage)).horizon,
  ).catch((error) => {
    if (error && typeof error === "object" && "code" in error && error.code === "resync_required") {
      (error as Record<string, unknown>).details = { current_heads: A.getHeads(pageDoc) };
    }
    throw error;
  });

  const entries = rawOps.map((raw) => {
    const op = raw as Record<string, unknown>;
    const req: StatePatchRequest = {
      ...(op.view_id !== undefined ? { view_id: op.view_id as string } : {}),
      ...(op.channel !== undefined ? { channel: op.channel as string } : {}),
      ...(op.patch !== undefined ? { patch: op.patch as Record<string, unknown> } : {}),
      ...(Object.hasOwn(op, "value") ? { value: op.value } : {}),
      ...(Object.hasOwn(op, "expected") ? { expected: op.expected } : {}),
      ...(op.reset !== undefined ? { reset: op.reset as string[] | boolean } : {}),
    };
    const viewRecord =
      typeof req.view_id === "string"
        ? readView(host.viewDoc(req.view_id), req.view_id)
        : undefined;
    const viewMeta = viewRecord ? viewStateMetaFromRecord(viewRecord) : undefined;
    return { req, viewMeta };
  });
  const channelRules = (name: string) => host.channelTypeRules(name);
  const pageId = loadedPageValue(host.metadata, "metadata").pageId;

  const rateTargets = entries.map(({ req }) => (req.view_id ? `view:${req.view_id}` : "channels"));
  host.chargeStateRate(identity.principal, rateTargets);

  let reloadedBeforeError = false;
  let committed;
  try {
    committed = await host.viewState.mutateBatch({
      items: entries,
      channelRules,
      onReloaded: () => {
        reloadedBeforeError = true;
      },
      prepareExtra: async ({ checked, nextSnapshot }) => {
        requireSupportedSchema(loadedPageValue(host.handle, "document handle").doc());
        const lastViewIdx = new Map<string, number>();
        entries.forEach(({ req }, i) => {
          if (req.view_id) lastViewIdx.set(req.view_id, i);
        });
        const edits = entries.map(({ req, viewMeta }, i) => {
          const attachState = viewMeta && req.view_id && lastViewIdx.get(req.view_id) === i;
          const live_state = attachState ? readViewLiveState(nextSnapshot, viewMeta) : undefined;
          return {
            op: "set_view_state",
            ...(req.view_id ? { view_id: req.view_id } : {}),
            ...(req.channel ? { channel: req.channel } : {}),
            changed: checked[i].changed,
            ...(live_state ? { live_state } : {}),
          };
        });
        const receipt: Record<string, unknown> = {
          page_id: pageId,
          result: { edits },
        };
        const reserved = await reserveOperation(host.ctx.storage, {
          key,
          entry: { pending: true, fingerprint: digest, receipt },
        });
        return {
          puts: { [key]: { ...reserved, pending: false } },
          value: receipt,
        };
      },
    });
  } catch (error) {
    if (reloadedBeforeError) host.sendStateSnapshot();
    throw error;
  }

  if (committed.reloaded) {
    host.sendStateSnapshot();
  } else if (committed.changed) {
    host.broadcastStateDelta(committed);
  }
  return committed.extra;
}
