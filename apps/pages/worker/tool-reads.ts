import type { RoomReadProjection } from "../model/room-read-projection.ts";
import { footnoteDefinitions, referencedFootnotes } from "../model/footnotes.ts";
import * as A from "@automerge/automerge";
import { collectMarkdownUserMentions } from "../model/mention-refs.ts";
import { orderedBlockIds } from "../model/order.ts";
import {
  agentBlock,
  OUTLINE_MODES,
  prepareReadContent,
  projectReadContent,
  tableOfContents,
  validateReadSelectors,
  type OutlineMode,
  type LiveRead,
} from "../model/read-content.ts";
import { projectReadComments } from "../model/read-comments.ts";
import { documentFeatures } from "../model/schema-features.ts";
import { listSources, readSource } from "../model/sources-doc.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { INLINE_SOURCE_MEDIA_TYPES } from "../shared/sources.ts";
import { readView, viewSummary } from "../model/view-doc.ts";
import {
  channelValue,
  readViewLiveState,
  stateSeq,
  viewStateMetaFromRecord,
  type ViewStateDocShape,
} from "../shared/view-state.ts";
import {
  badgeValue,
  formatStat,
  inlineText,
  sparklineLabel,
  sparklinePoints,
} from "../shared/component-values.ts";
import { validViewId, viewType } from "../shared/views.ts";
import { presenceFor } from "./read-presence.ts";
import { fitActiveNodes } from "./active-nodes.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type SourcesDoc = import("../types/pages.d.ts").SourcesDoc;
export type ViewRecordDoc = import("../model/view-doc.ts").ViewRecordDoc;
export type PresenceSnapshot = import("./read-presence.ts").Roster;
export type RevisionTable = {
  heads: (doc: string, handle: unknown, name?: string) => Promise<string[]>;
  handles: (requests: Array<readonly [string, readonly string[]]>) => Promise<string[]>;
};
export type ViewReads = {
  ids: () => string[];
  doc: (viewId: string) => ViewRecordDoc | null | undefined;
};
export type DatasetSummary = {
  columns: unknown[];
  columns_truncated?: boolean;
  [key: string]: unknown;
};
export type SourceText = {
  text: string;
  truncated: boolean;
};
export type OutlinePage = {
  entries: unknown[];
  total: number;
  offset: number;
  next_offset: number | null;
};
export type ReadToolOptions = {
  viewSnapshot?: import("../shared/view-snapshot.ts").ViewSnapshot;
  activeNodes?: import("./active-nodes.ts").ActiveNodeSummary;
  resolveMentionProfiles?: (principals: readonly string[]) => Promise<Record<string, string>>;
  revisions: RevisionTable;
  contentProjection?: RoomReadProjection;
  recovery?: unknown;
  historyIncomplete?:
    | ReturnType<typeof import("./history-admission.ts").incompleteHistory>
    | boolean;
  libraries?: unknown;
  getPresence?: (doc: A.Doc<PageDoc>) => PresenceSnapshot | null | undefined;
  commentsDoc?: A.Doc<Record<string, unknown>> | null;
  sourcesDoc?: A.Doc<SourcesDoc> | null;
  stateDoc?: ViewStateDocShape | null;
  views?: ViewReads | null;
  datasetSummary?: (assetId: string) => Promise<DatasetSummary | null>;
  sourceText?: (assetId: string, maxBytes: number) => Promise<SourceText | null>;
};

export const DEFAULT_READ_BYTES = 128 * 1024;
/** The largest max_bytes a read takes (read_page, list_page_comments,
 * read_page_changes). */
export const MAX_READ_BYTES = 262144;
/**
 * What an over-budget refusal tells the caller to do: raise max_bytes while
 * it can still rise, then `instead`, a sentence fragment starting lowercase.
 */
export const budgetAdvice = (maxBytes: number, instead: string): string =>
  maxBytes < MAX_READ_BYTES
    ? `Raise it, up to ${MAX_READ_BYTES}, or ${instead}`
    : `${instead[0].toUpperCase()}${instead.slice(1)}`;
const encoder = new TextEncoder();

const bytes = (value: unknown) =>
  value === undefined ? 0 : encoder.encode(JSON.stringify(value)).byteLength;
const selectorKeys = [
  "projection",
  "node_ids",
  "section",
  "section_occurrence",
  "search",
  "context_nodes",
  "include_content",
  "include_images",
  "max_images",
  "max_image_bytes",
  "comments",
  "outline",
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

function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400, code: "invalid_read_selector" });
}

function integer(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    invalid(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function validate(
  operation: string,
  args: unknown,
): { maxBytes: number; offset: number; limit: number } {
  if (!args || typeof args !== "object" || Array.isArray(args)) invalid("Invalid read arguments");
  const record = args as Record<string, unknown>;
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
  if (record.outline !== undefined && !OUTLINE_MODES.includes(record.outline as OutlineMode))
    invalid("outline must be none, toc or nodes");
  if (
    ((record.projection !== undefined && record.outline === undefined) ||
      record.outline === "none" ||
      record.outline === "toc") &&
    (record.outline_offset !== undefined || record.outline_limit !== undefined)
  )
    invalid("outline_offset and outline_limit page the node outline; use them with outline:nodes");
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
/**
 * A read's `revision` against the revision it reads. The handle resolves
 * through the host's table (`revisions.heads`): an unknown handle is
 * `resync_required`, a known one that isn't current `read_revision_changed`.
 */
async function checkRevision(
  args: Record<string, unknown>,
  heads: readonly string[],
  offset: number,
  revisions: RevisionTable,
): Promise<void> {
  const expected = args.revision;
  if (expected === undefined && offset > 0)
    invalid("revision from the outline read is required for outline pagination");
  if (expected === undefined) return;

  let named: string[];
  try {
    named = await revisions.heads("page", expected);
  } catch (error) {
    // The refusal names the revision to read instead.
    if (error && typeof error === "object" && "code" in error && error.code === "resync_required")
      (error as Record<string, unknown>).details = { current_heads: heads };
    throw error;
  }
  if (JSON.stringify([...named].sort()) !== JSON.stringify([...heads].sort()))
    throw Object.assign(new Error("Page changed; read a fresh outline before paging through it."), {
      status: 409,
      code: "read_revision_changed",
    });
}

function outlinePage(entries: unknown[], offset: number, limit: number): OutlinePage {
  const selected = entries.slice(offset, offset + limit);
  const next = offset + selected.length;
  return {
    entries: selected,
    total: entries.length,
    offset,
    next_offset: next < entries.length ? next : null,
  };
}

/** Apply the largest size from `min` to `max` whose result `fits`, or `min`
 * when none does. */
function largestFit(min: number, max: number, apply: (size: number) => void, fits: () => boolean) {
  let [low, high] = [Math.min(min, max), max];
  while (low < high) {
    const size = Math.ceil((low + high) / 2);
    apply(size);
    if (fits()) low = size;
    else high = size - 1;
  }
  apply(low);
}

/** Cut an outline page to its longest prefix of `entries` that `fits`, but no
 * shorter than `min`. */
const fitOutline = (page: OutlinePage, entries: unknown[], min: number, fits: () => boolean) =>
  largestFit(
    min,
    entries.length,
    (count) => {
      const next = page.offset + count;
      page.entries = entries.slice(0, count);
      page.next_offset = next < page.total ? next : null;
    },
    fits,
  );

/** Prefix length in UTF-16 code units that never splits a surrogate pair. */
function safeUtf16Prefix(text: string, length: number): number {
  if (length <= 0 || length >= text.length) return Math.max(0, Math.min(length, text.length));
  const last = text.charCodeAt(length - 1);
  return last >= 0xd800 && last <= 0xdbff ? length - 1 : length;
}

/**
 * The sources a read_page asks for: `{ sources }` listing every source
 * for `sources: true`, `{ source }` with its dataset's summary (or inline
 * text for text sources), producer and history for `source_id`, or both. A
 * Page with no sources document lists none. `datasetSummary(assetId)` and
 * `sourceText(assetId, maxBytes)` are the host's: each resolves to the
 * advisory payload or null, and never rejects.
 */
async function sourcesRead(
  sourcesDoc: A.Doc<SourcesDoc> | null | undefined,
  { sources, source_id }: { sources?: unknown; source_id?: unknown },
  datasetSummary: ((assetId: string) => Promise<DatasetSummary | null>) | undefined,
  sourceText: ((assetId: string, maxBytes: number) => Promise<SourceText | null>) | undefined,
  maxBytes: number,
) {
  const source = source_id === undefined ? undefined : readSource(sourcesDoc, source_id as string);
  return {
    ...(sources === true && { sources: listSources(sourcesDoc) }),
    ...(source && { source: await withSummary(source, datasetSummary, sourceText, maxBytes) }),
  };
}

/**
 * `source` with `summary` (and `text` for text sources) after its media type:
 * the summary of the Parquet asset it names now, or null without one or when
 * the source is derived and has a problem, since that asset is its last good
 * result; inline
 * text for `INLINE_SOURCE_MEDIA_TYPES` when available.
 */
async function withSummary(
  source: {
    asset_id: string;
    media_type: string;
    derive?: { problem?: unknown };
    producer?: unknown;
    history?: unknown;
    history_truncated?: unknown;
    [key: string]: unknown;
  },
  datasetSummary: ((assetId: string) => Promise<DatasetSummary | null>) | undefined,
  sourceText: ((assetId: string, maxBytes: number) => Promise<SourceText | null>) | undefined,
  maxBytes: number,
) {
  const { producer, history, history_truncated, ...current } = source;
  const summary =
    datasetSummary && source.media_type === PARQUET_MEDIA_TYPE && !source.derive?.problem
      ? await datasetSummary(source.asset_id)
      : null;
  const content =
    sourceText && (INLINE_SOURCE_MEDIA_TYPES as readonly string[]).includes(source.media_type)
      ? await sourceText(source.asset_id, maxBytes)
      : null;
  // A copy: the read budget may trim its columns or text, and the host keeps the original.
  return {
    ...current,
    summary: summary && { ...summary },
    ...(content && { text: content.text, ...(content.truncated && { truncated: true }) }),
    producer,
    history,
    history_truncated,
  };
}

/**
 * The views a read_page asks for: `{ views }` listing every view for
 * `views: true`, `{ view }` with its spec for `view_id`, or both. `views` is
 * the host's `{ ids(), doc(view_id) }` (worker/index.ts viewReads).
 */
function authorView(record: Record<string, unknown> | null | undefined) {
  if (!record) return record;
  const { media_type, ...fields } = record;
  const view_type = typeof media_type === "string" ? viewType(media_type) : null;
  if (!view_type) return record;
  if (view_type === "module" && fields.spec && typeof fields.spec === "object") {
    const { spec, ...rest } = fields;
    return { ...rest, view_type, ...(spec as Record<string, unknown>) };
  }
  return { ...fields, view_type };
}

/**
 * The stored view `view_id` names on this Page, or the refusal read_page
 * gives for it: `invalid_view` for a malformed ID, `view_not_found` for one
 * the Page doesn't hold.
 */
export function requireView(views: ViewReads | null | undefined, view_id: unknown) {
  if (typeof view_id !== "string" || !validViewId(view_id))
    throw Object.assign(Error("Invalid view ID"), { status: 400, code: "invalid_view" });
  const found = views?.ids().includes(view_id) ? readView(views.doc(view_id), view_id) : null;
  if (!found)
    throw Object.assign(Error("No view with this ID on this Page"), {
      status: 404,
      code: "view_not_found",
    });
  return found;
}

function viewsRead(
  views: ViewReads | null | undefined,
  { views: list, view_id }: { views?: unknown; view_id?: unknown },
  snapshot?: ReadToolOptions["viewSnapshot"],
  stateDoc?: ViewStateDocShape | null,
) {
  const view = () => {
    const { legacyBindings, ...raw } = requireView(views, view_id);
    const authored = authorView(raw);
    const meta = viewStateMetaFromRecord(raw);
    const hasPersistence = Object.keys(meta.persistence).length > 0;
    const live_state = hasPersistence ? readViewLiveState(stateDoc, meta) : undefined;
    const view_hint =
      legacyBindings === "translated"
        ? "Older files bindings appear as data. On the next set_view, keep data and pass the view's revision as view_revision."
        : legacyBindings === "conflict"
          ? "This view has both files and data on the same model. Review both maps and keep the intended bindings in data before saving."
          : undefined;
    return {
      view: {
        ...authored,
        ...(live_state && { live_state }),
        ...(snapshot && { snapshot }),
      },
      ...(view_hint && { view_hint }),
    };
  };
  return {
    ...(list === true && {
      views: (views?.ids() ?? []).map((id) => authorView(viewSummary(views?.doc(id), id))),
    }),
    ...(view_id !== undefined && view()),
  };
}

/**
 * One captured CRDT revision supplies content, comments and revisions.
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
 * the blocks it returns whole (read-presence.ts).
 */
function mentionedUsersInPayload(body: Record<string, unknown>): string[] {
  const texts: string[] = [];
  const collectList = (items: unknown, field: string) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (item && typeof item === "object") {
        const value = (item as Record<string, unknown>)[field];
        if (typeof value === "string") texts.push(value);
      }
    }
  };
  collectList(body.blocks, "markdown");
  collectList(body.nodes, "markdown");
  collectList(body.nodes, "annotated_markdown");
  collectList(body.footnotes, "markdown");
  if (Array.isArray(body.comments)) {
    for (const thread of body.comments) {
      if (!thread || typeof thread !== "object") continue;
      const t = thread as Record<string, unknown>;
      if (typeof t.quote === "string") texts.push(t.quote);
      if (Array.isArray(t.messages)) {
        for (const msg of t.messages) {
          if (msg && typeof msg === "object") {
            const b = (msg as Record<string, unknown>).body;
            if (typeof b === "string") texts.push(b);
          }
        }
      }
    }
  }
  return collectMarkdownUserMentions(texts);
}

export async function readTool(
  doc: A.Doc<PageDoc>,
  operation: string,
  args: unknown,
  {
    revisions,
    contentProjection,
    recovery,
    historyIncomplete,
    libraries,
    getPresence,
    activeNodes,
    commentsDoc,
    sourcesDoc,
    stateDoc,
    views,
    viewSnapshot,
    datasetSummary,
    sourceText,
    resolveMentionProfiles,
  }: ReadToolOptions = {} as ReadToolOptions,
): Promise<{ status: number; body: Record<string, unknown>; heads: string[] }> {
  // Capture every owner before the first await. These versions are a read
  // snapshot, not a transaction across the independent documents.
  const capturedViews = new Map((views?.ids() ?? []).map((id) => [id, views!.doc(id)]));
  views = { ids: () => [...capturedViews.keys()], doc: (id) => capturedViews.get(id) };
  let capturedPresence: PresenceSnapshot | null | undefined;
  const heads = A.getHeads(doc);
  const commentHeads = commentsDoc ? A.getHeads(commentsDoc) : undefined;
  const sourceHeads = sourcesDoc ? A.getHeads(sourcesDoc) : undefined;
  // validate() refuses arguments that aren't an object.
  const argObj =
    args && typeof args === "object" && !Array.isArray(args)
      ? { ...(args as Record<string, unknown>) }
      : {};
  if (argObj.include_images === false) delete argObj.include_images;
  const { sources, source_id, views: listViews, view_id, ...contentArgs } = argObj;
  const sourceSelector = { sources, source_id };
  const viewSelector = { views: listViews, view_id };
  const readsSources = sources === true || source_id !== undefined;
  const readsViews = listViews === true || view_id !== undefined;
  const reads = async () => ({
    ...(readsSources &&
      (await sourcesRead(
        sourcesDoc,
        sourceSelector,
        datasetSummary,
        sourceText,
        settings.maxBytes,
      ))),
    ...(readsViews && viewsRead(views, viewSelector, viewSnapshot, stateDoc)),
  });
  const summaries = {
    viewSummary: (id: string) =>
      views?.ids().includes(id) ? viewSummary(views.doc(id), id) : undefined,
  };
  // A single channel may occur hundreds of times. Bound expansion before
  // serializing the response and keep live data out of the Page heads cache.
  const liveRead = (): LiveRead => {
    let remaining = settings.maxBytes;
    const cache = new Map<string, Record<string, unknown>>();
    function bounded(key: string, read: () => Record<string, unknown>) {
      if (remaining <= 0) return { omitted: "budget" };
      let value = cache.get(key);
      if (!value) {
        value = read();
        cache.set(key, value);
      }
      remaining -= bytes(value);
      return remaining < 0 ? { omitted: "budget" } : value;
    }
    return {
      display({ name, attrs }) {
        return bounded(JSON.stringify([name, attrs.channel, attrs.format, attrs.color]), () => {
          const raw = channelValue(stateDoc ?? undefined, attrs.channel);
          let display: unknown;
          if (name === "Text") {
            display = inlineText(raw);
          } else if (name === "Badge") {
            const parsed = badgeValue(raw);
            display = parsed
              ? parsed.color && !attrs.color
                ? { text: parsed.text, color: parsed.color }
                : parsed.text
              : undefined;
          } else if (name === "Sparkline") {
            const points = sparklinePoints(raw);
            display = points ? sparklineLabel(attrs.channel, points) : undefined;
          } else if (typeof raw === "number" && Number.isFinite(raw)) {
            display = formatStat(raw, attrs.format);
          }
          return { display: display ?? null };
        });
      },
      channels(id) {
        return bounded("view/" + id, () => {
          const view = readView(capturedViews.get(id), id);
          if (!view) return { channels: null };
          return { channels: readViewLiveState(stateDoc, viewStateMetaFromRecord(view)).channels };
        });
      },
    };
  };
  const project = (args: unknown) =>
    projectReadContent(doc, args, {
      ...summaries,
      live: argObj.projection !== undefined ? liveRead() : undefined,
      projection: contentProjection?.read(doc),
    });
  let settings = { maxBytes: DEFAULT_READ_BYTES, offset: 0, limit: 100 },
    legacy = false,
    // A read of sources alone has no outline to offer when it is too large.
    sourcesOnly = false,
    content: ReturnType<typeof projectReadContent> | undefined,
    payload: Record<string, unknown>,
    status = 200;
  const wholeOutline = () =>
    outlinePage(
      project({ include_content: false, outline: "nodes" }).outline ?? [],
      settings.offset,
      settings.limit,
    );
  // Who is on the Page, for a read returning `blocks`; nothing when it is idle.

  const activePresence = (includeQuotes: boolean) => {
    if (!getPresence) return undefined;
    const presence = capturedPresence;
    return presence &&
      ((presence.participants?.length ?? 0) > 0 ||
        (presence.progress?.length ?? 0) > 0 ||
        (presence.agents?.length ?? 0) > 0)
      ? presenceFor(presence, includeQuotes)
      : undefined;
  };
  try {
    settings = validate(operation, args);
    sourcesOnly =
      operation === "read_page" &&
      (readsSources || readsViews) &&
      Object.keys(contentArgs).every((key) => ["page_id", "max_bytes", "revision"].includes(key));
    if (operation === "read_page" && !sourcesOnly) {
      validateReadSelectors(contentArgs);
      // Presence is an owner read with its own limits. Capture it only for
      // responses that can expose it, still before the first await.
      if (getPresence && argObj.include_content !== false)
        capturedPresence = structuredClone(getPresence(doc));
    }
    await checkRevision(argObj, heads, settings.offset, revisions);
    if (operation === "list_page_comments") {
      const { page_id: _id, max_bytes: _bytes, revision: _revision, ...filters } = argObj;
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        comments: projectReadComments(doc, { state: "open", ...filters }, commentsDoc),
      };
    } else if (sourcesOnly) {
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        ...(await reads()),
      };
    } else if (Object.keys(argObj).every((key) => key === "page_id")) {
      // A read with no selector: every block whole, the outline, and every
      // thread with its messages, without a budget cap.
      legacy = true;
      const blocks = contentProjection
        ? [...contentProjection.read(doc).blocks.values()].map((block) => ({ ...block }))
        : orderedBlockIds(doc).map((key) => agentBlock(doc, key));
      const presence = activePresence(true);
      const notes = footnoteDefinitions(doc, referencedFootnotes(doc));
      const imageManifest = project({ include_content: false, outline: "none" }).image_manifest;
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        blocks,
        outline: wholeOutline(),
        ...(notes.length ? { footnotes: notes } : {}),
        ...(imageManifest && { image_manifest: imageManifest }),
        comments: projectReadComments(doc, { state: "all" }, commentsDoc),
        ...(presence && { presence }),
      };
    } else {
      content = project(contentArgs);
      const mode = argObj.comments ?? (argObj.include_content === false ? "none" : "summary");
      // A read without content has no presence.
      const presence =
        argObj.include_content === false ? undefined : activePresence(content.wholePage);
      payload = {
        page_id: doc.page_id,
        title: doc.title,
        ...(argObj.projection !== undefined
          ? { projection: argObj.projection, state_seq: stateSeq(stateDoc) }
          : { blocks: content.blocks }),
        ...(content.footnotes && { footnotes: content.footnotes }),
        ...(content.image_manifest && { image_manifest: content.image_manifest }),
        ...(content.image_asset_ids && { image_asset_ids: content.image_asset_ids }),
        ...(content.nodes ? { nodes: content.nodes } : {}),
        ...(content.matches && { matches: content.matches }),
        ...(content.toc && { toc: content.toc }),
        ...(content.outline && {
          outline: outlinePage(content.outline, settings.offset, settings.limit),
        }),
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
        ...(argObj.include_content !== false && { truncated: false }),
        ...(presence && { presence }),
        ...(await reads()),
      };
    }
  } catch (error) {
    const readError =
      error && typeof error === "object"
        ? (error as { code?: unknown; status?: unknown; message?: unknown; details?: unknown })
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
        ? (readError.details as Record<string, unknown>)
        : {}),
      ...(readError.code === "read_revision_changed" && { outline: wholeOutline() }),
    };
  }

  const revisionRequests: Array<readonly [string, readonly string[]]> = [["page", heads]];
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
    ...(operation === "read_page" && status === 200 && readsViews && libraries
      ? { libraries }
      : {}),
    ...(recovery ? { recovery } : {}),
    ...(historyIncomplete && { history_incomplete: historyIncomplete }),
  };

  let body: Record<string, unknown> = {
    ...payload,
    ...common,
    ...(operation === "read_page" && status === 200 && activeNodes),
  };
  if (
    status === 200 &&
    resolveMentionProfiles &&
    (operation === "read_page" || operation === "list_page_comments")
  ) {
    const mentioned = mentionedUsersInPayload(body);
    if (mentioned.length > 0) {
      const profiles = await resolveMentionProfiles(mentioned).catch(() => ({}));
      if (Object.keys(profiles).length > 0) body.profiles = profiles;
    }
  }
  if (legacy) return { status, body, heads };
  // Reserve room for the public URL added by the MCP transport.

  const fits = (value: unknown, limit = settings.maxBytes) => {
    // The gateway enriches each manifest entry after the host read. Reserve
    // the largest status/metadata delta, including a later wire-budget omission.
    const manifest = (value as { image_manifest?: { assets?: unknown[] } })?.image_manifest;
    const count = argObj.include_images === true ? (manifest?.assets?.length ?? 0) : 0;
    const initial = bytes({ status: "available" });
    const omitted = bytes({ status: "omitted", reason: "image_byte_limit" }) - initial;
    const included =
      bytes({
        status: "omitted",
        reason: "wire_byte_limit",
        content_index: 4,
        mime_type: "image/jpeg",
        size_bytes: 5242880,
      }) - initial;
    const enrichment = Math.min(count, 4) * included + Math.max(0, count - 4) * omitted;
    return bytes(value) + 512 + enrichment <= limit;
  };
  // The read as asked, measured before anything is shortened.
  const actual_bytes = bytes(body);
  const measured = {
    content_bytes: bytes(body.blocks) + bytes(body.nodes),
    outline_bytes: bytes(body.outline) + bytes(body.toc),
    comments_bytes: bytes(body.comments),
  };
  fitActiveNodes(body, fits);
  if (!fits(body) && body.profiles) delete body.profiles;
  // Shorten only what the response marks as shortened, least wanted first,
  // before refusing a read: the paginated outline, a toc the caller didn't
  // name, search matches, then a source's dataset summary and inline text.
  // Requested document and comment content is never cut.
  const bodyOutline =
    body.outline && typeof body.outline === "object" ? (body.outline as OutlinePage) : null;
  if (!fits(body) && bodyOutline) {
    const entries = bodyOutline.entries;
    fitOutline(bodyOutline, entries, 1, () => fits(body));
    if (!fits(body) && body.toc && argObj.outline === undefined) {
      delete body.toc;
      body.toc_omitted = true;
      fitOutline(bodyOutline, entries, 1, () => fits(body));
    }
  }
  if (!fits(body) && Array.isArray(body.matches) && body.matches.length) {
    const matches = body.matches;
    body.matches_truncated = true;
    largestFit(
      0,
      matches.length,
      (count) => (body.matches = matches.slice(0, count)),
      () => fits(body),
    );
  }
  const bodySource =
    body.source && typeof body.source === "object"
      ? (body.source as { summary?: DatasetSummary | null; text?: string; truncated?: boolean })
      : null;
  const summary = bodySource?.summary ?? null;
  if (!fits(body) && summary?.columns.length) {
    const columns = summary.columns;
    summary.columns_truncated = true;
    largestFit(
      0,
      columns.length,
      (count) => (summary.columns = columns.slice(0, count)),
      () => fits(body),
    );
  }
  if (!fits(body) && typeof bodySource?.text === "string" && bodySource.text.length) {
    const full = bodySource.text;
    bodySource.truncated = true;
    largestFit(
      0,
      full.length,
      (length) => (bodySource.text = full.slice(0, safeUtf16Prefix(full, length))),
      () => fits(body),
    );
  }
  if (!fits(body) && sourcesOnly) {
    status = 413;
    const viewsOnly = readsViews && !readsSources;
    const noun = viewsOnly ? "Views" : readsViews ? "Sources and views" : "Sources";
    const advice =
      sources === true && listViews === true
        ? budgetAdvice(
            settings.maxBytes,
            "read one source with source_id or one view with view_id rather than listing both.",
          )
        : sources === true
          ? budgetAdvice(
              settings.maxBytes,
              "read one source with source_id rather than listing them with sources:true.",
            )
          : listViews === true
            ? budgetAdvice(
                settings.maxBytes,
                "read one view with view_id rather than listing them with views:true.",
              )
            : "Retry with a larger max_bytes.";
    body = {
      page_id: doc.page_id,
      error: `${noun} exceed max_bytes (${settings.maxBytes}). ${advice}`,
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
    // Everything that can be shortened is at its shortest here, so this says
    // whether any max_bytes would hold the read.
    const raisable = fits(body, MAX_READ_BYTES);
    const instead =
      operation === "list_page_comments"
        ? "narrow the read with thread_ids, node_id or include_messages:false."
        : "narrow the read: pick a section from toc or node_ids from the outline, set outline:none or comments:none, or read comments with list_page_comments.";
    // The refused selection's own nodes, whichever outline the read asked for,
    // so the caller can pick a smaller read from the answer.
    const budgetOutline = content
      ? outlinePage(
          content.outline ??
            project({
              node_ids: contentArgs.node_ids,
              section: contentArgs.section,
              section_occurrence: contentArgs.section_occurrence,
              search: contentArgs.search,
              context_nodes: contentArgs.context_nodes,
              include_content: false,
              outline: "nodes",
            }).outline ??
            [],
          settings.offset,
          settings.limit,
        )
      : wholeOutline();
    const budgetEntries = budgetOutline.entries;
    const wantsToc = operation === "read_page";
    body = {
      page_id: doc.page_id,
      error: `Read exceeds max_bytes (${settings.maxBytes}). ${
        raisable
          ? budgetAdvice(settings.maxBytes, instead)
          : `It is too large for any max_bytes (up to ${MAX_READ_BYTES}); ${instead}`
      }`,
      code: "read_budget_exceeded",
      max_bytes: settings.maxBytes,
      actual_bytes,
      max_allowed_bytes: MAX_READ_BYTES,
      breakdown: {
        ...measured,
        other_bytes:
          actual_bytes - measured.content_bytes - measured.outline_bytes - measured.comments_bytes,
      },
      ...common,
      ...(wantsToc && {
        toc:
          content?.toc ??
          tableOfContents((contentProjection?.read(doc) ?? prepareReadContent(doc)).nodes),
      }),
      outline: budgetOutline,
    };
    // Both lists are navigation. The outline pages, so it gives way first; a
    // toc is whole or absent, and its room then goes to outline entries.
    fitOutline(budgetOutline, budgetEntries, 0, () => fits(body));
    if (!fits(body) && wantsToc) {
      delete body.toc;
      body.toc_omitted = true;
      fitOutline(budgetOutline, budgetEntries, 0, () => fits(body));
    }
    if (!budgetOutline.entries.length && budgetOutline.total > budgetOutline.offset) {
      const hint = body.toc
        ? "No outline entry fits beside toc. Read a section from toc, or increase max_bytes."
        : "An outline entry exceeds this budget. Increase max_bytes or select known nodes with node_ids.";
      if (fits({ ...body, hint })) body.hint = hint;
    }
    if (!fits(body))
      body = {
        error: "Revision metadata exceeds max_bytes; retry with a larger budget.",
        code: "read_metadata_budget_exceeded",
        max_bytes: settings.maxBytes,
      };
  }
  return { status, body, heads };
}
