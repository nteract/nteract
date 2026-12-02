// @ts-check
import * as A from "@automerge/automerge";
import { orderedBlockIds } from "../model/order.mjs";
import { agentBlock, projectReadContent } from "../model/read-content.mjs";
import { projectReadComments } from "../model/read-comments.mjs";
import { documentFeatures } from "../model/schema-features.mjs";
import { listSources, readSource } from "../model/sources-doc.mjs";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.mjs";
import { readView, viewSummary } from "../model/view-doc.mjs";
import { validViewId, viewType } from "../shared/views.mjs";
import { presenceFor } from "./read-presence.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("../types/pages.d.ts").SourcesDoc} SourcesDoc
 * @typedef {import("../model/view-doc.mjs").ViewRecordDoc} ViewRecordDoc
 * @typedef {import("./read-presence.mjs").Roster} PresenceSnapshot
 * @typedef {{
 *   heads: (doc: string, handle: unknown, name?: string) => Promise<string[]>;
 *   handles: (requests: Array<readonly [string, readonly string[]]>) => Promise<string[]>;
 * }} RevisionTable
 * @typedef {{
 *   ids: () => string[];
 *   doc: (viewId: string) => ViewRecordDoc | null | undefined;
 * }} ViewReads
 * @typedef {{
 *   columns: unknown[];
 *   columns_truncated?: boolean;
 *   [key: string]: unknown;
 * }} DatasetSummary
 * @typedef {{
 *   entries: unknown[];
 *   total: number;
 *   offset: number;
 *   next_offset: number | null;
 * }} OutlinePage
 * @typedef {{
 *   revisions: RevisionTable;
 *   recovery?: unknown;
 *   historyIncomplete?: boolean;
 *   libraries?: unknown;
 *   getPresence?: (doc: A.Doc<PageDoc>) => PresenceSnapshot | null | undefined;
 *   commentsDoc?: A.Doc<Record<string, unknown>> | null;
 *   sourcesDoc?: A.Doc<SourcesDoc> | null;
 *   views?: ViewReads | null;
 *   datasetSummary?: (assetId: string) => Promise<DatasetSummary | null>;
 * }} ReadToolOptions
 */

export const DEFAULT_READ_BYTES = 128 * 1024;
/** The largest max_bytes a read takes (read_page, list_page_comments,
 * read_page_changes). */
export const MAX_READ_BYTES = 262144;
/** What an over-budget refusal tells the caller to do: raise max_bytes while
 * it can still rise, then `instead`, a sentence fragment starting lowercase.
 * @param {number} maxBytes
 * @param {string} instead
 * @returns {string}
 */
export const budgetAdvice = (maxBytes, instead) =>
  maxBytes < MAX_READ_BYTES
    ? `Raise it, up to ${MAX_READ_BYTES}, or ${instead}`
    : `${instead[0].toUpperCase()}${instead.slice(1)}`;
const encoder = new TextEncoder();
/** @param {unknown} value */
const bytes = (value) => encoder.encode(JSON.stringify(value)).byteLength;
const selectorKeys = [
  "node_ids",
  "section",
  "section_occurrence",
  "search",
  "context_nodes",
  "include_content",
  "comments",
  "outline_offset",
  "outline_limit",
  "max_bytes",
  "revision",
  "sources",
  "source_id",
  "views",
  "view_id",
];
const commentKeys = ["state", "node_id", "thread_ids", "include_messages", "max_bytes", "revision"];
/** Read refusals that reach the caller with their own code. */
export const READ_ERROR_CODES = new Set([
  "invalid_read_selector",
  "read_target_not_found",
  "ambiguous_section",
  "invalid_comment_selector",
  "comment_not_found",
  "read_revision_changed",
  "wrong_address_kind",
  "invalid_source",
  "source_not_found",
  "invalid_view",
  "view_not_found",
]);
/**
 * @param {string} message
 * @returns {never}
 */
function invalid(message) {
  throw Object.assign(new Error(message), { status: 400, code: "invalid_read_selector" });
}
/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @param {string} name
 * @returns {number}
 */
function integer(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    invalid(`${name} must be an integer from ${min} to ${max}`);
  return value;
}
/**
 * @param {string} operation
 * @param {unknown} args
 * @returns {{ maxBytes: number; offset: number; limit: number }}
 */
function validate(operation, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) invalid("Invalid read arguments");
  const record = /** @type {Record<string, unknown>} */ (args);
  const keys = operation === "read_page" ? selectorKeys : commentKeys;
  if (Object.keys(record).some((key) => key !== "page_id" && !keys.includes(key)))
    invalid("Unknown read argument");
  const maxBytes = integer(record.max_bytes, DEFAULT_READ_BYTES, 4096, MAX_READ_BYTES, "max_bytes");
  const offset = integer(record.outline_offset, 0, 0, Number.MAX_SAFE_INTEGER, "outline_offset");
  const limit = integer(record.outline_limit, 100, 1, 100, "outline_limit");
  if (
    record.comments !== undefined &&
    (typeof record.comments !== "string" ||
      !["none", "summary", "open", "all"].includes(record.comments))
  )
    invalid("comments must be none, summary, open or all");
  if (record.sources !== undefined && typeof record.sources !== "boolean")
    invalid("sources must be a boolean: true lists the Page's sources");
  if (record.source_id !== undefined && typeof record.source_id !== "string")
    invalid("source_id must be one source's ID");
  if (record.views !== undefined && typeof record.views !== "boolean")
    invalid("views must be a boolean: true lists the Page's views");
  if (record.view_id !== undefined && typeof record.view_id !== "string")
    invalid("view_id must be one view's ID");
  return { maxBytes, offset, limit };
}
/** A read's `revision` against the revision it reads. The handle resolves
 * through the host's table (`revisions.heads`): an unknown handle is
 * `resync_required`, a known one that isn't current `read_revision_changed`.
 * @param {Record<string, unknown>} args
 * @param {readonly string[]} heads
 * @param {number} offset
 * @param {RevisionTable} revisions
 * @returns {Promise<void>}
 */
async function checkRevision(args, heads, offset, revisions) {
  const expected = args.revision;
  if (expected === undefined && offset > 0)
    invalid("revision from the outline read is required for outline pagination");
  if (expected === undefined) return;
  /** @type {string[]} */
  let named;
  try {
    named = await revisions.heads("page", expected);
  } catch (error) {
    // The refusal names the revision to read instead.
    if (error && typeof error === "object" && "code" in error && error.code === "resync_required")
      /** @type {Record<string, unknown>} */ (error).details = { current_heads: heads };
    throw error;
  }
  if (JSON.stringify([...named].sort()) !== JSON.stringify([...heads].sort()))
    throw Object.assign(new Error("Page changed; read a fresh outline before paging through it."), {
      status: 409,
      code: "read_revision_changed",
    });
}
/**
 * @param {unknown[]} entries
 * @param {number} offset
 * @param {number} limit
 * @returns {OutlinePage}
 */
function outlinePage(entries, offset, limit) {
  const selected = entries.slice(offset, offset + limit);
  const next = offset + selected.length;
  return {
    entries: selected,
    total: entries.length,
    offset,
    next_offset: next < entries.length ? next : null,
  };
}

/** The sources a read_page asks for: `{ sources }` listing every source
 * for `sources: true`, `{ source }` with its dataset's summary, producer and
 * history for `source_id`, or both. A Page with no sources document lists
 * none. `datasetSummary(assetId)` is the host's: it resolves to the agent
 * summary (worker/dataset-summary.mjs) or null, and never rejects.
 * @param {A.Doc<SourcesDoc> | null | undefined} sourcesDoc
 * @param {{ sources?: unknown; source_id?: unknown }} selector
 * @param {((assetId: string) => Promise<DatasetSummary | null>) | undefined} datasetSummary
 */
async function sourcesRead(sourcesDoc, { sources, source_id }, datasetSummary) {
  const source =
    source_id === undefined ? undefined : readSource(sourcesDoc, /** @type {string} */ (source_id));
  return {
    ...(sources === true && { sources: listSources(sourcesDoc) }),
    ...(source && { source: await withSummary(source, datasetSummary) }),
  };
}

/** `source` with `summary` after its media type: the summary of the asset
 * it names now, or null without one.
 * @param {{
 *   asset_id: string;
 *   media_type: string;
 *   producer?: unknown;
 *   history?: unknown;
 *   history_truncated?: unknown;
 *   [key: string]: unknown;
 * }} source
 * @param {((assetId: string) => Promise<DatasetSummary | null>) | undefined} datasetSummary
 */
async function withSummary(source, datasetSummary) {
  const { producer, history, history_truncated, ...current } = source;
  const summary =
    datasetSummary && source.media_type === PARQUET_MEDIA_TYPE
      ? await datasetSummary(source.asset_id)
      : null;
  // A copy: the read budget may trim its columns, and the host keeps the original.
  return {
    ...current,
    summary: summary && { ...summary },
    producer,
    history,
    history_truncated,
  };
}

/** The views a read_page asks for: `{ views }` listing every view for
 * `views: true`, `{ view }` with its spec for `view_id`, or both. `views` is
 * the host's `{ ids(), doc(view_id) }` (worker/index.mjs viewReads).
 * @param {Record<string, unknown> | null | undefined} record
 */
function authorView(record) {
  if (!record) return record;
  const { media_type, ...fields } = record;
  const view_type = typeof media_type === "string" ? viewType(media_type) : null;
  if (!view_type) return record;
  if (view_type === "module" && fields.spec && typeof fields.spec === "object") {
    const { spec, ...rest } = fields;
    const moduleSpec = /** @type {{ module?: unknown; files?: unknown; imports?: unknown }} */ (
      spec
    );
    return {
      ...rest,
      view_type,
      module: moduleSpec.module,
      ...(moduleSpec.files ? { data: moduleSpec.files } : {}),
      ...(moduleSpec.imports ? { imports: moduleSpec.imports } : {}),
    };
  }
  return { ...fields, view_type };
}
/**
 * @param {ViewReads | null | undefined} views
 * @param {{ views?: unknown; view_id?: unknown }} selector
 */
function viewsRead(views, { views: list, view_id }) {
  const view = () => {
    if (typeof view_id !== "string" || !validViewId(view_id))
      throw Object.assign(Error("Invalid view ID"), { status: 400, code: "invalid_view" });
    const found = views?.ids().includes(view_id) ? readView(views.doc(view_id), view_id) : null;
    if (!found)
      throw Object.assign(Error("No view with this ID on this Page"), {
        status: 404,
        code: "view_not_found",
      });
    return authorView(found);
  };
  return {
    ...(list === true && {
      views: (views?.ids() ?? []).map((id) => authorView(viewSummary(views?.doc(id), id))),
    }),
    ...(view_id !== undefined && { view: view() }),
  };
}

/** One captured CRDT revision supplies content, comments and revisions.
 * `revisions` is the host's handle table: `handles([[doc, heads], ...])`
 * names revisions, minting handles when needed, and `heads(doc, handle)`
 * resolves one. The result names the Page revision as `revision`, the comments
 * document's as `comment_revision`, the baseline read_page_changes takes as
 * `since_comment_revision`, and the sources document's, once the Page has
 * one, as `sources_revision`; comment and source writes never move
 * `revision`. `heads` beside the body is the Page revision read, for the
 * host's own use.
 *
 * read_page's `sources` and `source_id` read the Page's sources
 * (`sourcesDoc`), with the summary of `source_id`'s dataset from the host's
 * `datasetSummary`, and `views` and `view_id` its views (`views`, the host's
 * viewReads). Alone, they read them without the Page's content; beside
 * other selectors, such as include_content false, they add them to that
 * read. An outline entry for a view node carries its view's title and media
 * type.
 *
 * A read_page that returns content adds `presence`, the host's
 * `getPresence(doc)`, while anyone is on the Page, with passage text only for
 * the blocks it returns whole (read-presence.mjs).
 * @param {A.Doc<PageDoc>} doc
 * @param {string} operation
 * @param {unknown} args
 * @param {ReadToolOptions} options
 * @returns {Promise<{ status: number; body: Record<string, unknown>; heads: string[] }>}
 */
export async function readTool(
  doc,
  operation,
  args,
  {
    revisions,
    recovery,
    historyIncomplete,
    libraries,
    getPresence,
    commentsDoc,
    sourcesDoc,
    views,
    datasetSummary,
  } = /** @type {ReadToolOptions} */ ({}),
) {
  const heads = A.getHeads(doc);
  const commentHeads = commentsDoc ? A.getHeads(commentsDoc) : undefined;
  const sourceHeads = sourcesDoc ? A.getHeads(sourcesDoc) : undefined;
  // validate() refuses arguments that aren't an object.
  const argObj =
    args && typeof args === "object" && !Array.isArray(args)
      ? /** @type {Record<string, unknown>} */ (args)
      : {};
  const { sources, source_id, views: listViews, view_id, ...contentArgs } = argObj;
  const sourceSelector = { sources, source_id };
  const viewSelector = { views: listViews, view_id };
  const readsSources = sources === true || source_id !== undefined;
  const readsViews = listViews === true || view_id !== undefined;
  const reads = async () => ({
    ...(readsSources && (await sourcesRead(sourcesDoc, sourceSelector, datasetSummary))),
    ...(readsViews && viewsRead(views, viewSelector)),
  });
  const summaries = {
    /** @param {string} id */
    viewSummary: (id) => (views?.ids().includes(id) ? viewSummary(views.doc(id), id) : undefined),
  };
  let settings = { maxBytes: DEFAULT_READ_BYTES, offset: 0, limit: 100 },
    legacy = false,
    // A read of sources alone has no outline to offer when it is too large.
    sourcesOnly = false,
    /** @type {ReturnType<typeof projectReadContent> | undefined} */
    content,
    /** @type {Record<string, unknown>} */
    payload,
    status = 200;
  const outline = () => {
    content ??= projectReadContent(doc, { include_content: false }, summaries);
    return outlinePage(content.outline, settings.offset, settings.limit);
  };
  // Who is on the Page, for a read returning `blocks`; nothing when it is idle.
  /** @param {Array<{ node_id?: string | null; [key: string]: unknown }>} blocks */
  const activePresence = (blocks) => {
    if (!getPresence) return undefined;
    const presence = getPresence(doc);
    return presence &&
      ((presence.participants?.length ?? 0) > 0 ||
        (presence.progress?.length ?? 0) > 0 ||
        (presence.agents?.length ?? 0) > 0)
      ? presenceFor(presence, /** @type {import("./read-presence.mjs").ReadBlock[]} */ (blocks))
      : undefined;
  };
  try {
    settings = validate(operation, args);
    await checkRevision(argObj, heads, settings.offset, revisions);
    if (operation === "list_page_comments") {
      const { page_id: _id, max_bytes: _bytes, revision: _revision, ...filters } = argObj;
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        comments: projectReadComments(doc, { state: "open", ...filters }, commentsDoc),
      };
    } else if (
      (readsSources || readsViews) &&
      Object.keys(contentArgs).every((key) => ["page_id", "max_bytes", "revision"].includes(key))
    ) {
      sourcesOnly = true;
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        ...(await reads()),
      };
    } else if (Object.keys(argObj).every((key) => key === "page_id")) {
      // A read with no selector: every block whole and every thread with its
      // messages, without an outline or a budget.
      legacy = true;
      const blocks = orderedBlockIds(doc).map((key) => agentBlock(doc, key));
      const presence = activePresence(blocks);
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        blocks,
        comments: projectReadComments(doc, { state: "all" }, commentsDoc),
        ...(presence && { presence }),
      };
    } else {
      content = projectReadContent(doc, contentArgs, summaries);
      const mode = argObj.comments ?? (argObj.include_content === false ? "none" : "summary");
      // A read without content has no presence.
      const presence =
        argObj.include_content === false ? undefined : activePresence(content.blocks);
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        blocks: content.blocks,
        ...(content.nodes ? { nodes: content.nodes } : {}),
        outline: outline(),
        comments_mode: mode,
        comments:
          mode === "none"
            ? []
            : projectReadComments(
                doc,
                {
                  state: mode === "open" ? "open" : "all",
                  include_messages: mode !== "summary",
                },
                commentsDoc,
              ),
        ...("selection" in content && content.selection ? { selection: content.selection } : {}),
        ...(presence && { presence }),
        ...(await reads()),
      };
    }
  } catch (error) {
    const readError =
      error && typeof error === "object"
        ? /** @type {{ code?: unknown; status?: unknown; message?: unknown; details?: unknown }} */ (
            error
          )
        : null;
    if (typeof readError?.code !== "string" || !READ_ERROR_CODES.has(readError.code)) throw error;
    if (readError.code === "read_revision_changed") settings.offset = 0;
    status = typeof readError.status === "number" ? readError.status : 500;
    payload = {
      page_id: doc.page_id,
      error: typeof readError.message === "string" ? readError.message : "Read failed",
      code: readError.code,
      ...(readError.code === "ambiguous_section" &&
      readError.details &&
      typeof readError.details === "object"
        ? /** @type {Record<string, unknown>} */ (readError.details)
        : {}),
      ...(readError.code === "read_revision_changed" && { outline: outline() }),
    };
  }
  /** @type {Array<readonly [string, readonly string[]]>} */
  const revisionRequests = [["page", heads]];
  if (commentHeads) revisionRequests.push(["comments", commentHeads]);
  if (sourceHeads) revisionRequests.push(["sources", sourceHeads]);
  const [revision, ...others] = await revisions.handles(revisionRequests);
  const comment_revision = commentHeads ? others.shift() : undefined;
  const sources_revision = sourceHeads ? others.shift() : undefined;
  const common = {
    revision,
    ...(comment_revision && { comment_revision }),
    ...(sources_revision && { sources_revision }),
    // The Page's schema stamp; empty when it uses only the baseline.
    ...(operation === "read_page" && { schema_features: documentFeatures(doc) }),
    ...(operation === "read_page" && status === 200 && libraries ? { libraries } : {}),
    ...(recovery ? { recovery } : {}),
    ...(historyIncomplete && { history_incomplete: historyIncomplete }),
  };
  /** @type {Record<string, unknown>} */
  let body = { ...payload, ...common };
  if (legacy) return { status, body, heads };
  // Reserve room for the public URL added by the MCP transport.
  /** @param {unknown} value */
  const fits = (value) => bytes(value) + 512 <= settings.maxBytes;
  // Requested content has priority over the optional outline page. Shorten
  // only that explicitly paginated metadata before rejecting a fitting passage.
  const bodyOutline =
    body.outline && typeof body.outline === "object"
      ? /** @type {OutlinePage} */ (body.outline)
      : null;
  if (
    !fits(body) &&
    bodyOutline &&
    fits({
      ...body,
      outline: { ...bodyOutline, entries: [], next_offset: bodyOutline.offset },
    })
  ) {
    while (!fits(body) && bodyOutline.entries.length > 1) {
      bodyOutline.entries.pop();
      bodyOutline.next_offset = bodyOutline.offset + bodyOutline.entries.length;
    }
  }
  // A source's dataset summary is advisory: it gives up columns, from the
  // end, before the read is refused.
  const bodySource =
    body.source && typeof body.source === "object"
      ? /** @type {{ summary?: DatasetSummary | null }} */ (body.source)
      : null;
  const summary = bodySource?.summary ?? null;
  if (!fits(body) && summary?.columns.length) {
    const columns = summary.columns;
    let [low, high] = [0, columns.length];
    while (low < high) {
      const keep = Math.ceil((low + high) / 2);
      summary.columns = columns.slice(0, keep);
      if (fits(body)) low = keep;
      else high = keep - 1;
    }
    summary.columns = columns.slice(0, low);
    summary.columns_truncated = true;
  }
  if (!fits(body) && sourcesOnly) {
    status = 413;
    body = {
      page_id: doc.page_id,
      error: `Sources exceed max_bytes (${settings.maxBytes}). ${budgetAdvice(settings.maxBytes, "read one source with source_id rather than listing them with sources:true.")}`,
      code: "read_budget_exceeded",
      max_bytes: settings.maxBytes,
      ...common,
    };
    if (!fits(body))
      body = {
        error: "Revision metadata exceeds max_bytes; retry with a larger budget.",
        code: "read_metadata_budget_exceeded",
        max_bytes: settings.maxBytes,
      };
  } else if (!fits(body)) {
    status = 413;
    const budgetOutline = outline();
    body = {
      page_id: doc.page_id,
      error:
        "Read exceeds max_bytes. Use the outline to select a section or node_ids; reduce outline_limit, request comments:none or list_page_comments with thread_ids/include_messages:false.",
      code: "read_budget_exceeded",
      max_bytes: settings.maxBytes,
      ...common,
      outline: budgetOutline,
    };
    // The outline is explicitly paginated; selected document/comment content is never truncated.
    while (!fits(body) && budgetOutline.entries.length) {
      budgetOutline.entries.pop();
      budgetOutline.next_offset = budgetOutline.offset + budgetOutline.entries.length;
    }
    if (!budgetOutline.entries.length && budgetOutline.total > budgetOutline.offset)
      body.hint =
        "An outline entry exceeds this budget. Increase max_bytes or select known blocks or nodes with node_ids.";
    if (!fits(body))
      body = {
        error: "Revision metadata exceeds max_bytes; retry with a larger budget.",
        code: "read_metadata_budget_exceeded",
        max_bytes: settings.maxBytes,
      };
  }
  return { status, body, heads };
}
