import { footnoteDefinitions, referencedFootnotes } from "./footnotes.ts";
import { noteKey } from "./footnote-ref.ts";
import * as A from "@automerge/automerge/slim";
import { orderedBlockIds } from "./order.ts";
import { projectReadComments } from "./read-comments.ts";
import { nodeFields } from "./read-content.ts";
import { historicalText, textPath } from "./richtext-format.ts";
import { blockAddresses } from "./node-addresses.ts";
import { addressedNodeIds, nodeIds } from "./node-ids.ts";
import { readableImageIds } from "./image-ids.ts";
import { tableRowsInBlock } from "./table-rows.ts";
import { listItemsInBlock } from "./list-items.ts";
import { commentMessageState, commentThreadState } from "./comment-content.ts";
import {
  nativeReadSpans,
  readMarkdown,
  readKind,
  readVisibleText,
  readFingerprint,
} from "./native-read.ts";
import { blockMarkdown } from "./richtext-page.ts";
import { changeWrites } from "./block-shape.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type PageBlock = import("../types/pages.d.ts").PageBlock;
export type CommentsDoc = import("./comments-doc.ts").CommentsDoc;
export type CommentThread = import("./comments-doc.ts").CommentThread;
export type ReadCommentThread = import("./read-comments.ts").ReadCommentThread;
export type ReadKind = import("./native-read.ts").ReadKind;
export type CommentsChangeMode = "none" | "summary" | "open" | "all";

export function commentsChangeMode(value: unknown): CommentsChangeMode {
  if (value === undefined) return "summary";
  if (value === "none" || value === "summary" || value === "open" || value === "all") return value;
  return invalid("comments must be none, summary, open or all");
}
export type NativeNodeEntry = {
  blockId: string;
  key: string;
  node_id: string | null;
  type: ReadKind | undefined;
  heading_path?: string[];
  markdown?: string;
  fields?: Record<string, unknown>;
  fingerprint: string;
};
export type IndexedBlockEntry = {
  block: PageBlock;
  pageId: string | undefined;
  nodes: NativeNodeEntry[] | null;
};
export type ChangeRecord = Record<string, unknown> & { written_by?: string[] | number[] };
export type WriterRecord = Readonly<Record<string, unknown>>;
export type ChangeHistoryResult =
  | { tooMany: true; changes?: undefined }
  | { tooMany?: false; changes: A.DecodedChange[] };
export type ProjectReadChangesOptions = {
  writerOf?: (change: A.DecodedChange) => WriterRecord | null | undefined;
  history?: ChangeHistoryResult | null;
};

export const CHANGE_READ_DEFAULT_BYTES = 128 * 1024;
const encoder = new TextEncoder();

function fail(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw Object.assign(new Error(message), { status, code, ...(details ? { details } : {}) });
}

function invalid(message: string): never {
  return fail(400, "invalid_change_selector", message);
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]]),
      );
    }
    return item;
  });

function options(args: unknown): {
  heads: A.Heads;
  commentHeads: A.Heads | undefined;
  comments: CommentsChangeMode;
  maxBytes: number;
} {
  if (!args || typeof args !== "object" || Array.isArray(args))
    invalid("Change arguments must be an object");
  const record = args as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) =>
        !["page_id", "since_heads", "since_comment_heads", "comments", "max_bytes"].includes(key),
    )
  )
    invalid("Unknown change argument");
  const heads = record.since_heads;

  const validHeads = (value: unknown): value is A.Heads =>
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 128 &&
    !Array.from(value).some((head) => typeof head !== "string" || !/^[a-f0-9]{64}$/.test(head)) &&
    new Set(value).size === value.length;
  if (!validHeads(heads)) invalid("since_heads must contain 1 to 128 unique Automerge heads");
  const commentHeads = record.since_comment_heads;
  if (commentHeads !== undefined && !validHeads(commentHeads))
    invalid("since_comment_heads must contain 1 to 128 unique Automerge heads");
  const comments = commentsChangeMode(record.comments);
  const maxBytes = record.max_bytes === undefined ? CHANGE_READ_DEFAULT_BYTES : record.max_bytes;
  if (
    typeof maxBytes !== "number" ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 4096 ||
    maxBytes > 262144
  )
    invalid("max_bytes must be an integer from 4096 to 262144");
  return {
    heads: [...heads],
    commentHeads: commentHeads && [...commentHeads],
    comments,
    maxBytes,
  };
}

// A historical getCursor scans up to the requested offset. Older/imported
// blocks can be much larger than today's append limit. Gate bulk reads on
// UTF-16 length (zero-width marks can add keys), and budget direct scans
// across all blocks in the historical projection.
const MAX_BULK_TEXT_LENGTH = 128 * 1024;
const MAX_CURSOR_SCAN_UNITS = 2 * 1024 * 1024;
class CursorScanLimit extends Error {}

function markerCursors(
  doc: A.Doc<PageDoc>,
  text: ReturnType<typeof historicalText>,
  addresses: ReturnType<typeof blockAddresses>,
  scan: { remaining: number },
) {
  const direct = () => {
    // Charge the whole block before the first scan. A large baseline can
    // otherwise spend seconds resolving ids that will never be returned.
    for (const { at } of addresses.nodes) {
      if (at !== null) scan.remaining -= at + 1;
    }
    if (scan.remaining < 0) throw new CursorScanLimit();
    return text.cursorAt;
  };
  if (addresses.nodes.length < 8 || addresses.length > MAX_BULK_TEXT_LENGTH) return direct();
  const backend = A.getBackend(doc);
  const keys = backend.keys(text.objectId, A.getHeads(doc));
  const markers = new Map<number, A.Cursor>();
  let offset = 0;
  let i = 0;
  for (const span of text.spans) {
    if (span.type === "text") {
      // One key per Unicode scalar, but addresses count UTF-16 units.
      for (const _char of span.value) i++;
      offset += span.value.length;
      continue;
    }
    // keys also includes zero-width marks. Only a block marker is a map;
    // its creation ID is the default forward cursor at that position.
    while (i < keys.length) {
      const key = keys[i++];
      try {
        if (backend.objInfo(key).type !== "map") break;
        markers.set(offset, key);
        break;
      } catch {
        // Scalar and mark keys are not object IDs.
      }
    }
    if (!markers.has(offset)) return direct();
    offset++;
  }
  for (const { at } of addresses.nodes) {
    if (at !== null && !markers.has(at)) return direct();
  }
  return (at: number) => markers.get(at) ?? text.cursorAt(at);
}

// A node's identity is its text object plus its node_id
// (model/node-ids.ts), which survives text and mark changes and earlier
// insertions. Destroying a marker can produce
// delete+insert; this is a net projection, not an edit audit. A block whose
// nodes have no ids (a marker the binding can't place) returns null and is
// reported as a whole block: matching its nodes by index
// could report the wrong one.

export function nativeNodes(
  doc: A.Doc<PageDoc>,
  blockId: string,
  headings: { level: number; text: string }[] | null,
  scan = { remaining: MAX_CURSOR_SCAN_UNITS },
): NativeNodeEntry[] | null {
  // Automerge joins path segments with "/". A block with that literal in
  // its key needs the whole-block projection: a root-path cursor could
  // otherwise refer to another object.
  if (blockId.includes("/")) return null;
  const block = doc.blocks[blockId];
  const path = textPath(blockId);
  const baseline = headings ? null : historicalText(doc, block);
  const objectId = baseline?.objectId ?? A.getObjectId(block, "richText");
  const spans = baseline?.spans ?? A.spans(doc, path);
  let addresses;
  let cursorAt;
  try {
    addresses = blockAddresses(spans);
    cursorAt = baseline ? markerCursors(doc, baseline, addresses, scan) : undefined;
  } catch (error) {
    // Let the projection request a fresh baseline, even for unchanged text.
    if (error instanceof CursorScanLimit) throw error;
    return null;
  }
  // An over-budget baseline never needs a second, readable tree.
  const tree = nativeReadSpans(spans, doc.page_id);
  let ids;
  try {
    ids = nodeIds(doc, blockId, tree, addressedNodeIds(doc, path, addresses, cursorAt));
  } catch {
    return null;
  }
  const entries: NativeNodeEntry[] = tree.nodes.map((node, i) => ({
    blockId,
    key: `${objectId}:${ids[i].id ?? `unmarked:${i}`}`,
    node_id: ids[i].id,
    type: readKind(node),
    fingerprint: canonical(readFingerprint(node, tree.metadata)),
  }));
  // Never match ambiguous marker identities by an index that can have shifted.
  if (new Set(entries.map((entry) => entry.key)).size !== entries.length)
    throw Error("Native node identities are ambiguous");
  // Only current nodes need Markdown, heading paths and nested addresses.
  if (!headings) return entries;
  const imageIds = readableImageIds(doc, blockId, tree, spans);

  let tableRowsByIndex: Map<number, import("./table-rows.ts").TableRowInfo[]> | undefined;

  let listItemsByIndex: Map<number, import("./list-items.ts").ListItemInfo[]> | undefined;
  if (tree.nodes.some((n) => readKind(n) === "table")) {
    try {
      tableRowsByIndex = tableRowsInBlock(doc, blockId, addresses).byTable;
    } catch {
      tableRowsByIndex = undefined;
    }
  }
  if (
    tree.nodes.some((n) => {
      const k = readKind(n);
      return k === "bullet-list" || k === "ordered-list" || k === "task-list";
    })
  ) {
    try {
      listItemsByIndex = listItemsInBlock(doc, blockId, addresses).byList;
    } catch {
      listItemsByIndex = undefined;
    }
  }
  tree.nodes.forEach((node, nodeIndex) => {
    if (readKind(node) === "heading" && node.isPlot) {
      const level = Number(node.tag.param);
      while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
      headings.push({
        level,
        text: readVisibleText(node),
      });
    }
    const tableRowIds = tableRowsByIndex?.get(nodeIndex)?.map((row) => row.id);
    const listItemIds = listItemsByIndex?.get(nodeIndex)?.map((item) => item.id);
    const fieldOpts = {
      pageId: doc.page_id,
      maxItems: Infinity,
      imageIds,
      tableRowIds,
      listItemIds,
      metadata: tree.metadata,
    };
    const entry = entries[nodeIndex];
    entry.heading_path = headings.map((heading) => heading.text);
    entry.markdown = readMarkdown([node]);
    entry.fields = nodeFields(node, fieldOpts);
  });
  return entries;
}

function index(doc: A.Doc<PageDoc>, historical = false): Map<string, IndexedBlockEntry> {
  const headings: { level: number; text: string }[] | null = historical ? null : [];

  const scan = { remaining: MAX_CURSOR_SCAN_UNITS };
  const blocks: Map<string, IndexedBlockEntry> = new Map();
  for (const id of orderedBlockIds(doc)) {
    const block = doc.blocks[id];
    const nodes = nativeNodes(doc, id, headings, scan);
    blocks.set(id, { block, pageId: doc.page_id, nodes });
    // A block without node ids can contain headings, but has no native
    // identity. Do not invent a heading path across that boundary.
    if (!nodes && headings) headings.length = 0;
  }
  return blocks;
}
/**
 * A changed node's address: its id (a deleted node's id, so a caller can
 * drop what it held under it) and its type. A live node carries its heading
 * path. A deleted node gets only its old address, never its historical text
 * or path.
 *
 * `before` is where the entry sits: the id of the next node that has one
 * at the baseline for a deleted node and at this revision for an
 * inserted or moved one, null when no node with an id follows. Two entries
 * that have ids never name the same successor, so a caller rebuilds the
 * order of the Page's nodes that have ids from its baseline and these. A
 * paragraph of unmarked text has no id to track: the feed doesn't place it
 * among the others.
 */
function address(
  entry: NativeNodeEntry,
  change: "deleted" | "inserted" | "updated" | "moved",
  { before }: { before?: string | null } = {},
) {
  return {
    node_id: entry.node_id,
    scope: "node" as const,
    change,
    type: entry.type,
    ...(change !== "deleted" && { heading_path: entry.heading_path }),
    ...(before !== undefined && { before_node_id: before }),
  };
}
/** Each pass requests successors in increasing index order. Reuse the
 * lookahead across runs of unmarked nodes, which share a successor. */
function successors(entries: readonly NativeNodeEntry[]) {
  let next = 0;
  return (index: number) => {
    next = Math.max(next, index + 1);
    while (next < entries.length && entries[next].node_id === null) next++;
    return entries[next]?.node_id ?? null;
  };
}

function nodeChanges(
  before: readonly NativeNodeEntry[],
  after: readonly NativeNodeEntry[],
  writtenBy: ((id: string) => string[]) | undefined,
): ChangeRecord[] {
  const previous = new Map(before.map((entry) => [entry.key, entry])),
    current = new Map(after.map((entry) => [entry.key, entry])),
    oldOrder = new Map(
      before.filter((entry) => current.has(entry.key)).map((entry, index) => [entry.key, index]),
    ),
    newOrder = new Map(
      after.filter((entry) => previous.has(entry.key)).map((entry, index) => [entry.key, index]),
    );

  const withWriter = (blockId: string, record: ChangeRecord): ChangeRecord => {
    const by = writtenBy?.(blockId);
    return by ? { ...record, written_by: by } : record;
  };
  const changes: ChangeRecord[] = [];
  const oldNext = successors(before);
  for (const [index, entry] of before.entries())
    if (!current.has(entry.key))
      changes.push(
        withWriter(entry.blockId, address(entry, "deleted", { before: oldNext(index) })),
      );
  const newNext = successors(after);
  for (const [index, entry] of after.entries()) {
    const prior = previous.get(entry.key),
      moved = Boolean(prior && oldOrder.get(entry.key) !== newOrder.get(entry.key));
    if (!prior || prior.fingerprint !== entry.fingerprint || moved)
      changes.push(
        withWriter(entry.blockId, {
          ...address(
            entry,
            !prior ? "inserted" : prior.fingerprint !== entry.fingerprint ? "updated" : "moved",
            !prior || moved ? { before: newNext(index) } : {},
          ),
          markdown: entry.markdown,
          ...entry.fields,
          ...(moved && prior && prior.fingerprint !== entry.fingerprint ? { moved: true } : {}),
        }),
      );
  }
  return changes;
}

function contentChanges(
  before: A.Doc<PageDoc>,
  after: A.Doc<PageDoc>,
  writtenBy: ((id: string) => string[]) | undefined,
): ChangeRecord[] {
  const previous = index(before, true),
    current = index(after);

  for (const [id, prior] of previous) {
    if (prior.nodes) continue;
    const curr = current.get(id);
    if (
      !curr ||
      curr.nodes !== null ||
      String(prior.block.position ?? "") !== String(curr.block.position ?? "") ||
      readMarkdown(
        nativeReadSpans(historicalText(before, prior.block).spans, prior.pageId).nodes,
      ) !== blockMarkdown(curr.block, curr.pageId)
    )
      throw Error("Unindexed block changed");
  }
  for (const [id, entry] of current) {
    if (entry.nodes) continue;
    const prior = previous.get(id);
    if (!prior || prior.nodes !== null) throw Error("Unindexed block inserted");
  }

  const beforeNodes = [...previous.values()].flatMap((entry) => entry.nodes ?? []);
  const afterNodes = [...current.values()].flatMap((entry) => entry.nodes ?? []);
  const changes = nodeChanges(beforeNodes, afterNodes, writtenBy);

  const push = (id: string, ...entries: ChangeRecord[]) => {
    const by = writtenBy?.(id);
    changes.push(...(by ? entries.map((entry) => ({ ...entry, written_by: by })) : entries));
  };
  const previousNotes = new Map(
    footnoteDefinitions(before, referencedFootnotes(before, true), true).map((note) => [
      note.note_id,
      note.markdown,
    ]),
  );
  for (const note of footnoteDefinitions(after, referencedFootnotes(after))) {
    if (!previousNotes.has(note.note_id) || previousNotes.get(note.note_id) !== note.markdown) {
      push(noteKey(note.note_id), {
        scope: "footnote",
        change: previousNotes.has(note.note_id) ? "updated" : "inserted",
        ...note,
      });
    }
    previousNotes.delete(note.note_id);
  }
  for (const note_id of previousNotes.keys())
    push(noteKey(note_id), { scope: "footnote", change: "deleted", note_id });
  return changes;
}

/**
 * Thread changes between two thread maps. `project(id, messages)` reads the
 * current projection of one thread.
 */
function commentChanges(
  baseline: A.Doc<CommentsDoc>,
  current: Record<string, CommentThread>,
  mode: CommentsChangeMode,
  project: (id: string, messages: boolean) => ReadCommentThread,
): Record<string, unknown>[] {
  if (mode === "none") return [];
  const prior = baseline.threads ?? {};

  const changes: Record<string, unknown>[] = [];
  for (const id of Object.keys(prior))
    if (!Object.hasOwn(current, id) && (mode !== "open" || prior[id].status?.value === "open"))
      changes.push({ thread_id: id, change: "deleted" });
  for (const id of Object.keys(current)) {
    // A reader keeping only open threads needs an eviction when one closes,
    // and the full current conversation when one reopens.
    const inBaseline =
      Object.hasOwn(prior, id) && (mode !== "open" || prior[id].status?.value === "open");
    if (mode === "open" && current[id].status?.value !== "open") {
      if (inBaseline) changes.push({ thread_id: id, change: "resolved" });
      continue;
    }
    if (
      inBaseline &&
      canonical(commentThreadState(prior[id], baseline)) ===
        canonical(commentThreadState(current[id]))
    )
      continue;
    const thread = project(id, mode !== "summary") as ReadCommentThread & {
      removed_message_ids?: string[];
    };
    if (mode !== "summary" && inBaseline) {
      // Return only new/changed *current* messages. Removed/tombstoned messages
      // never expose old body or author values from the historical view.
      const priorMessages = prior[id].messages ?? {};
      const currentMessages = current[id].messages ?? {};
      thread.messages = (thread.messages ?? []).filter(
        (message) =>
          !Object.hasOwn(priorMessages, message.id) ||
          canonical(commentMessageState(priorMessages[message.id], baseline)) !==
            canonical(commentMessageState(currentMessages[message.id])),
      );
      thread.removed_message_ids = Object.keys(priorMessages).filter(
        (key) => !Object.hasOwn(currentMessages, key),
      );
    }
    changes.push({
      thread_id: id,
      change: inBaseline ? "updated" : "inserted",
      ...thread,
    });
  }
  return changes;
}

const sameHeads = (a: A.Heads, b: A.Heads) => canonical([...a].sort()) === canonical([...b].sort());

/**
 * Comment changes from the comments document since `since`, its own heads.
 * Comments have their own history, so Page heads can't serve as their
 * baseline. Without `since` the delta is unknown: the result is a snapshot of
 * every current thread with `comments_snapshot: true`.
 */
function commentsDocChanges(
  page: A.Doc<PageDoc>,
  commentsDoc: A.Doc<CommentsDoc>,
  since: A.Heads | undefined,
  mode: CommentsChangeMode,
): { comments: Record<string, unknown>[]; comments_snapshot?: true } {
  if (mode === "none") return { comments: [] };
  // No comments baseline: a client from before the comments document, or one
  // that never kept comment_revision. Every matching thread, flagged as a
  // snapshot, so it keeps seeing comments and can tell it must replace what
  // it holds rather than merge a delta. Deleted threads can't be listed.
  if (!since)
    return {
      comments: projectReadComments(
        page,
        { state: mode === "open" ? "open" : "all", include_messages: mode !== "summary" },
        commentsDoc,
      ).map((thread) => ({ thread_id: thread.id, change: "snapshot", ...thread })),
      comments_snapshot: true,
    };
  if (!A.hasHeads(commentsDoc, since))
    fail(
      409,
      "resync_required",
      "The comments baseline is unavailable. Read the Page or list_page_comments to establish a new comment_revision baseline.",
    );
  if (sameHeads(since, A.getHeads(commentsDoc))) return { comments: [] };
  try {
    const before = A.view(commentsDoc, since);
    const project = (id: string, messages: boolean) =>
      projectReadComments(page, { thread_ids: [id], include_messages: messages }, commentsDoc)[0];
    return {
      comments: commentChanges(before, commentsDoc.threads ?? {}, mode, project),
    };
  } catch (error) {
    const err = (error && typeof error === "object" ? error : null) as { code?: string } | null;
    if (err?.code === "resync_required") throw error;
    fail(
      409,
      "resync_required",
      'Comment changes cannot be projected from this baseline. Retry with comments: "none" for content-only changes, then read current comments. No partial delta was returned.',
    );
  }
}

/** The most changes between a baseline and the current heads that a read
 * attributes. Past it the delta is returned without writers. */
export const ATTRIBUTION_MAX_CHANGES = 10_000;

/**
 * The Page changes after `since`, decoded once for the host to resolve their
 * actors and authors into writers and for the projection to map onto blocks
 * (projectReadChanges' `history`). Null when `since` isn't in the
 * document's history: the projection refuses that itself. `{ tooMany: true }`
 * when more than ATTRIBUTION_MAX_CHANGES changes follow `since`; nothing is
 * decoded then.
 */
export function changeHistory(doc: A.Doc<PageDoc>, since: A.Heads): ChangeHistoryResult | null {
  if (!A.hasHeads(doc, since)) return null;
  const bytes = A.getChangesSince(doc, since);
  if (bytes.length > ATTRIBUTION_MAX_CHANGES) return { tooMany: true };
  return { changes: bytes.map((change) => A.decodeChange(change)) };
}

const UNRECORDED: WriterRecord = Object.freeze({ recorded: false });

/**
 * Who wrote what in `changes` (changeHistory), at block granularity.
 * `writerOf(change)` is the host's answer for one decoded change, from its
 * actor and author: a writer, or null when none is recorded
 * (worker/host-writers.ts), which reads as
 * `{ recorded: false }`. `writtenBy(blockId)` and `title` are writer keys, the
 * canonical JSON of each writer, with `writer(key)` the writer itself.
 *
 * A block's writers are the authors of every change since the baseline that
 * wrote anything in it, so a node change names everyone who wrote its block,
 * not only its node. A change that writes the blocks map itself
 * (`_root.blocks`) writes every block.
 */
function attribution(
  doc: A.Doc<PageDoc>,
  changes: readonly A.DecodedChange[],
  writerOf: (change: A.DecodedChange) => WriterRecord | null | undefined,
): {
  writer(key: string): WriterRecord | undefined;
  writtenBy(id: string): string[];
  title: string[];
} {
  const backend = A.getBackend(doc);

  const paths: Map<string, A.Prop[] | null> = new Map();

  const writers: Map<string, WriterRecord> = new Map();

  const blocks: Map<string, Set<string>> = new Map();

  const everyBlock: Set<string> = new Set();

  const title: Set<string> = new Set();

  const keyOf = (change: A.DecodedChange) => {
    const writer = writerOf(change) ?? UNRECORDED;
    const key = canonical(writer);
    writers.set(key, writer);
    return key;
  };
  for (const change of changes) {
    const { touched, root } = changeWrites(backend, change, paths);
    const replacesBlocks = change.ops.some((op) => op.obj === "_root" && op.key === "blocks");
    for (const field of root) if (field.startsWith("footnote:")) touched.add(field);
    if (!touched.size && !replacesBlocks && !root.has("title")) continue;
    const key = keyOf(change);
    for (const id of touched) {
      let set = blocks.get(id);
      if (!set) {
        set = new Set();
        blocks.set(id, set);
      }
      set.add(key);
    }
    if (replacesBlocks) everyBlock.add(key);
    if (root.has("title")) title.add(key);
  }
  return {
    writer: (key) => writers.get(key),
    writtenBy: (id) => [...new Set([...(blocks.get(id) ?? []), ...everyBlock])],
    title: [...title],
  };
}

/**
 * `changes` and the title's writer keys as indexes into one `writers` table
 * holding only the writers they name, numbered in the order first named. Each
 * change's indexes are sorted.
 */
function writerTable(
  changes: readonly ChangeRecord[],
  title: readonly string[] | false,
  writerOf: (key: string) => WriterRecord | undefined,
) {
  const writers: (WriterRecord | undefined)[] = [];

  const index: Map<string, number> = new Map();

  const indexes = (keys: readonly string[]) =>
    keys
      .map((key) => {
        let id = index.get(key);
        if (id === undefined) {
          id = writers.length;
          index.set(key, id);
          writers.push(writerOf(key));
        }
        return id;
      })
      .sort((a, b) => a - b);
  const named = changes.map(({ written_by, ...change }) => ({
    ...change,
    written_by: indexes((written_by ?? []) as readonly string[]),
  }));
  return { writers, changes: named, title: title ? indexes(title) : undefined };
}

/**
 * Bounded net changes between one known historical view and one captured
 * current revision. No historical body export. The caller names these heads
 * as revision handles.
 *
 * With `writerOf` (see attribution), the result says who wrote each change:
 * `attribution: "block"`, a `writers` table, `written_by` on each content
 * change and `title_written_by` beside a title change. `history` is
 * changeHistory's result when the caller already has it. Past
 * ATTRIBUTION_MAX_CHANGES the delta comes without writers, with
 * `attribution: "unavailable"` and `attribution_reason: "too_many_changes"`.
 * Without `writerOf`, `attribution: "unavailable"`.
 */
export function projectReadChanges(
  doc: A.Doc<PageDoc>,
  args: unknown,
  commentsDoc?: A.Doc<CommentsDoc> | null,
  { writerOf, history }: ProjectReadChangesOptions = {},
) {
  const settings = options(args),
    heads = A.getHeads(doc);
  // Pinned Automerge diff tolerates unknown heads and may return root-to-tip
  // patches, so never use diff/view as a test of whether the baseline exists.
  if (!A.hasHeads(doc, settings.heads))
    fail(
      409,
      "resync_required",
      "The baseline revision is unavailable. Read the current Page or outline to establish a new baseline.",
    );
  const resolvedHistory = writerOf ? (history ?? changeHistory(doc, settings.heads)) : undefined;
  const attributed = Boolean(resolvedHistory && !resolvedHistory.tooMany);

  let payload: {
    page_id: string | undefined;
    since_heads: A.Heads;
    heads: A.Heads;
    title_changed: boolean;
    title?: string;
    title_written_by?: number[];
    changes: ChangeRecord[];
    comments: Record<string, unknown>[];
    comments_mode: CommentsChangeMode;
    comments_snapshot?: true;
    comment_heads?: A.Heads;
    attribution: "block" | "unavailable";
    attribution_reason?: "too_many_changes";
    writers?: (WriterRecord | undefined)[];
  } = {
    page_id: doc.page_id,
    since_heads: settings.heads,
    heads,
    title_changed: false,
    changes: [],
    comments: [],
    comments_mode: settings.comments,
    ...(commentsDoc && { comment_heads: A.getHeads(commentsDoc) }),
    attribution: attributed ? "block" : "unavailable",
    ...(resolvedHistory?.tooMany && {
      attribution_reason: "too_many_changes" as const,
    }),
    ...(attributed && { writers: [] }),
  };
  if (commentsDoc)
    payload = {
      ...payload,
      ...commentsDocChanges(doc, commentsDoc, settings.commentHeads, settings.comments),
    };
  // The common polling case needs no historical backend or content projection.
  if (!sameHeads(settings.heads, heads)) {
    let before: A.Doc<PageDoc>;
    let changes: ChangeRecord[];

    let written: ReturnType<typeof attribution> | null = null;
    try {
      before = A.view(doc, settings.heads);
      written =
        attributed && writerOf && resolvedHistory?.changes
          ? attribution(doc, resolvedHistory.changes, writerOf)
          : null;
      changes = contentChanges(before, doc, written?.writtenBy);
    } catch (error) {
      if (error instanceof CursorScanLimit)
        fail(
          409,
          "resync_required",
          "This comparison exceeds the historical scan limit. No delta was returned. Do not retry the same since_revision. Call read_page with include_content: false, then use the outline’s revision and node_ids to read the content you track. Save the new baseline only after reconciling it.",
        );
      fail(
        409,
        "resync_required",
        "Content changes cannot be projected from this baseline. Read the current Page or outline to establish a new baseline. No partial delta was returned.",
      );
    }
    const titleChanged = before.title !== doc.title;
    const table = written
      ? writerTable(changes, titleChanged && written.title, written.writer)
      : null;
    payload = {
      ...payload,
      title_changed: titleChanged,
      ...(titleChanged ? { title: doc.title } : {}),
      ...(table?.title && { title_written_by: table.title }),
      changes: table ? table.changes : changes,
      ...(table && { writers: table.writers }),
    };
  }
  const size = encoder.encode(JSON.stringify(payload)).byteLength;
  if (size > settings.maxBytes)
    fail(
      413,
      "changes_budget_exceeded",
      "Changes exceed max_bytes. Read the current outline and targeted passages to establish a new baseline; no partial change feed was returned.",
      {
        max_bytes: settings.maxBytes,
        required_bytes: size,
        counts: { changes: payload.changes.length, comments: payload.comments.length },
      },
    );
  return payload;
}
