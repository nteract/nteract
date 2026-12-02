// @ts-check
import * as A from "@automerge/automerge/slim";
import { orderedBlockIds } from "./order.mjs";
import { projectReadComments } from "./read-comments.mjs";
import { nodeFields } from "./read-content.mjs";
import { nodeIds } from "./node-ids.mjs";
import { readableImageIds } from "./image-ids.mjs";
import { tableRowsInBlock } from "./table-rows.mjs";
import { listItemsInBlock } from "./list-items.mjs";
import { commentMessageState, commentThreadState } from "./comment-content.mjs";
import {
  nativeRead,
  readMarkdown,
  readKind,
  readVisibleText,
  readFingerprint,
} from "./native-read.mjs";
import { blockMarkdown } from "./richtext-page.mjs";
import { blockAddress } from "./addresses.mjs";
import { changeWrites } from "./block-shape.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("../types/pages.d.ts").PageBlock} PageBlock
 * @typedef {import("./comments-doc.mjs").CommentsDoc} CommentsDoc
 * @typedef {import("./comments-doc.mjs").CommentThread} CommentThread
 * @typedef {import("./read-comments.mjs").ReadCommentThread} ReadCommentThread
 * @typedef {import("./native-read.mjs").ReadKind} ReadKind
 * @typedef {"none" | "summary" | "all"} CommentsChangeMode
 * @typedef {{
 *   key: string;
 *   node_id: string | null;
 *   type: ReadKind | undefined;
 *   heading_path: string[];
 *   markdown: string;
 *   fields: Record<string, unknown>;
 *   fingerprint: string;
 * }} NativeNodeEntry
 * @typedef {{
 *   block: PageBlock;
 *   address: string;
 *   pageId: string | undefined;
 *   nodes: NativeNodeEntry[] | null;
 * }} IndexedBlockEntry
 * @typedef {Record<string, unknown> & { written_by?: string[] | number[] }} ChangeRecord
 * @typedef {Readonly<Record<string, unknown>>} WriterRecord
 * @typedef {{ tooMany: true; changes?: undefined } | { tooMany?: false; changes: A.DecodedChange[] }} ChangeHistoryResult
 * @typedef {{
 *   writerOf?: (change: A.DecodedChange) => WriterRecord | null | undefined;
 *   history?: ChangeHistoryResult | null;
 * }} ProjectReadChangesOptions
 */

export const CHANGE_READ_DEFAULT_BYTES = 128 * 1024;
const encoder = new TextEncoder();
/**
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {never}
 */
const fail = (status, code, message, details) => {
  throw Object.assign(new Error(message), { status, code, ...(details ? { details } : {}) });
};
/**
 * @param {string} message
 * @returns {never}
 */
const invalid = (message) => fail(400, "invalid_change_selector", message);
/**
 * @param {unknown} value
 * @returns {string}
 */
const canonical = (value) =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = /** @type {Record<string, unknown>} */ (item);
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]]),
      );
    }
    return item;
  });

/**
 * @param {unknown} args
 * @returns {{
 *   heads: A.Heads;
 *   commentHeads: A.Heads | undefined;
 *   comments: CommentsChangeMode;
 *   maxBytes: number;
 * }}
 */
function options(args) {
  if (!args || typeof args !== "object" || Array.isArray(args))
    invalid("Change arguments must be an object");
  const record = /** @type {Record<string, unknown>} */ (args);
  if (
    Object.keys(record).some(
      (key) =>
        !["page_id", "since_heads", "since_comment_heads", "comments", "max_bytes"].includes(key),
    )
  )
    invalid("Unknown change argument");
  const heads = record.since_heads;
  /**
   * @param {unknown} value
   * @returns {value is A.Heads}
   */
  const validHeads = (value) =>
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 128 &&
    !Array.from(value).some((head) => typeof head !== "string" || !/^[a-f0-9]{64}$/.test(head)) &&
    new Set(value).size === value.length;
  if (!validHeads(heads)) invalid("since_heads must contain 1 to 128 unique Automerge heads");
  const commentHeads = record.since_comment_heads;
  if (commentHeads !== undefined && !validHeads(commentHeads))
    invalid("since_comment_heads must contain 1 to 128 unique Automerge heads");
  const comments = record.comments === undefined ? "summary" : record.comments;
  if (comments !== "none" && comments !== "summary" && comments !== "all")
    invalid("comments must be none, summary or all");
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

// A node's identity is its text object plus its node_id
// (model/node-ids.mjs), which survives text and mark changes and earlier
// insertions. Destroying a marker can produce
// delete+insert; this is a net projection, not an edit audit. A block whose
// nodes have no ids (a marker the binding can't place) returns null and is
// reported as a whole block: matching its nodes by index
// could report the wrong one.
/**
 * @param {A.Doc<PageDoc>} doc
 * @param {string} blockId
 * @param {{ level: number; text: string }[]} headings
 * @returns {NativeNodeEntry[] | null}
 */
function nativeNodes(doc, blockId, headings) {
  const block = doc.blocks[blockId],
    tree = nativeRead(block, doc.page_id),
    objectId = A.getObjectId(block, "richText");
  /** @type {NativeNodeEntry[]} */
  const entries = [];
  const idTree = /** @type {import("./node-ids.mjs").NodeIdTree} */ (/** @type {unknown} */ (tree));
  let ids;
  try {
    ids = nodeIds(doc, blockId, idTree);
  } catch {
    return null;
  }
  const imageTree =
    /** @type {{ nodes: readonly import("wordgard/doc").Node[]; source: { get(node: import("wordgard/doc").Node): number | undefined } }} */ (
      /** @type {unknown} */ (tree)
    );
  const imageIds = readableImageIds(doc, blockId, imageTree);
  /** @type {Map<number, import("./table-rows.mjs").TableRowInfo[]> | undefined} */
  let tableRowsByIndex;
  /** @type {Map<number, import("./list-items.mjs").ListItemInfo[]> | undefined} */
  let listItemsByIndex;
  if (tree.nodes.some((n) => readKind(n) === "table")) {
    try {
      tableRowsByIndex = tableRowsInBlock(doc, blockId).byTable;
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
      listItemsByIndex = listItemsInBlock(doc, blockId).byList;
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
    const nodeId = ids[nodeIndex].id;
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
    entries.push({
      // A paragraph of unmarked text has no id; its index stands in.
      key: `${objectId}:${nodeId ?? `unmarked:${nodeIndex}`}`,
      node_id: nodeId,
      type: readKind(node),
      heading_path: headings.map((heading) => heading.text),
      markdown: readMarkdown([node]),
      fields: nodeFields(node, fieldOpts),
      fingerprint: canonical(readFingerprint(node, tree.metadata)),
    });
  });
  // Never match ambiguous marker identities by an index that can have shifted.
  if (new Set(entries.map((entry) => entry.key)).size !== entries.length)
    throw Error("Native node identities are ambiguous");
  return entries;
}

/**
 * @param {A.Doc<PageDoc>} doc
 * @returns {Map<string, IndexedBlockEntry>}
 */
function index(doc) {
  /** @type {{ level: number; text: string }[]} */
  const headings = [];
  /** @type {Map<string, IndexedBlockEntry>} */
  const blocks = new Map();
  for (const id of orderedBlockIds(doc)) {
    const block = doc.blocks[id];
    const nodes = nativeNodes(doc, id, headings);
    const addr = /** @type {string} */ (blockAddress(doc, id));
    blocks.set(id, { block, address: addr, pageId: doc.page_id, nodes });
    // A block without node ids can contain headings, but has no native
    // identity. Do not invent a heading path across that boundary.
    if (!nodes) headings.length = 0;
  }
  return blocks;
}
/** A changed node's address: its id (a deleted node's id, so a caller can
 * drop what it held under it), its block's id, and its type. A live node
 * carries its heading path. A deleted node gets only its old address, never
 * its historical text or path.
 *
 * `before` is where the entry sits: the id of the next node that has one
 * (nextId), at the baseline for a deleted node and at this revision for an
 * inserted or moved one, null when no node with an id follows. Two entries
 * that have ids never name the same successor, so a caller rebuilds the
 * order of the block's nodes that have ids from its baseline and these. A
 * paragraph of unmarked text has no id to track: the feed doesn't place it
 * among the others, and a caller reaches it through its block.
 * @param {string} block
 * @param {NativeNodeEntry} entry
 * @param {"deleted" | "inserted" | "updated" | "moved"} change
 * @param {{ before?: string | null }} [placement]
 */
function address(block, entry, change, { before } = {}) {
  return {
    node_id: entry.node_id,
    block,
    scope: /** @type {const} */ ("node"),
    change,
    type: entry.type,
    ...(change !== "deleted" && { heading_path: entry.heading_path }),
    ...(before !== undefined && { before_node_id: before }),
  };
}
/** The id of the first node after `index` in `entries` that has one, or
 * null.
 * @param {readonly NativeNodeEntry[]} entries
 * @param {number} index
 * @returns {string | null}
 */
const nextId = (entries, index) =>
  entries.slice(index + 1).find((entry) => entry.node_id !== null)?.node_id ?? null;

/**
 * @param {string} block
 * @param {readonly NativeNodeEntry[]} before
 * @param {readonly NativeNodeEntry[]} after
 * @returns {ChangeRecord[]}
 */
function nodeChanges(block, before, after) {
  const previous = new Map(before.map((entry) => [entry.key, entry])),
    current = new Map(after.map((entry) => [entry.key, entry])),
    oldOrder = new Map(
      before.filter((entry) => current.has(entry.key)).map((entry, index) => [entry.key, index]),
    ),
    newOrder = new Map(
      after.filter((entry) => previous.has(entry.key)).map((entry, index) => [entry.key, index]),
    );
  /** @type {ChangeRecord[]} */
  const changes = [];
  for (const [index, entry] of before.entries())
    if (!current.has(entry.key))
      changes.push(address(block, entry, "deleted", { before: nextId(before, index) }));
  for (const [index, entry] of after.entries()) {
    const prior = previous.get(entry.key),
      moved = Boolean(prior && oldOrder.get(entry.key) !== newOrder.get(entry.key));
    if (!prior || prior.fingerprint !== entry.fingerprint || moved)
      changes.push({
        ...address(
          block,
          entry,
          !prior ? "inserted" : prior.fingerprint !== entry.fingerprint ? "updated" : "moved",
          !prior || moved ? { before: nextId(after, index) } : {},
        ),
        markdown: entry.markdown,
        ...entry.fields,
        ...(moved && prior && prior.fingerprint !== entry.fingerprint ? { moved: true } : {}),
      });
  }
  return changes;
}

/**
 * @param {A.Doc<PageDoc>} before
 * @param {A.Doc<PageDoc>} after
 * @param {((id: string) => string[]) | undefined} writtenBy
 * @returns {ChangeRecord[]}
 */
function contentChanges(before, after, writtenBy) {
  const previous = index(before),
    current = index(after);
  /** @type {ChangeRecord[]} */
  const changes = [];
  // Each change names the writers of its block (attribution below).
  /**
   * @param {string} id
   * @param {...ChangeRecord} entries
   */
  const push = (id, ...entries) => {
    const by = writtenBy?.(id);
    changes.push(...(by ? entries.map((entry) => ({ ...entry, written_by: by })) : entries));
  };
  // An inserted or moved block's place: the id of the block after it at this
  // revision, null when it is last.
  const order = [...current.values()].map((entry) => entry.address);
  /** @param {IndexedBlockEntry} entry */
  const placed = (entry) => ({ before_node_id: order[order.indexOf(entry.address) + 1] ?? null });
  // A block is named by its id; a deleted one by the id it had at the
  // baseline, which is the id it always had.
  for (const [id, prior] of previous)
    if (!current.has(id)) push(id, { node_id: prior.address, scope: "block", change: "deleted" });
  for (const [id, entry] of current) {
    const prior = previous.get(id);
    if (!prior) {
      push(id, {
        node_id: entry.address,
        scope: "block",
        change: "inserted",
        ...placed(entry),
        ...(entry.nodes ? {} : { markdown: blockMarkdown(entry.block, entry.pageId) }),
      });
      if (entry.nodes) push(id, ...nodeChanges(entry.address, [], entry.nodes));
      continue;
    }
    if (String(prior.block.position ?? "") !== String(entry.block.position ?? ""))
      push(id, { node_id: entry.address, scope: "block", change: "moved", ...placed(entry) });
    if (prior.nodes && entry.nodes)
      push(id, ...nodeChanges(entry.address, prior.nodes, entry.nodes));
    else if (blockMarkdown(prior.block, prior.pageId) !== blockMarkdown(entry.block, entry.pageId))
      push(id, {
        node_id: entry.address,
        scope: "block",
        change: "updated",
        markdown: blockMarkdown(entry.block, entry.pageId),
      });
  }
  return changes;
}

/** Thread changes between two thread maps. `project(id, messages)` reads the
 * current projection of one thread.
 * @param {Record<string, CommentThread>} prior
 * @param {Record<string, CommentThread>} current
 * @param {CommentsChangeMode} mode
 * @param {(id: string, messages: boolean) => ReadCommentThread} project
 * @returns {Record<string, unknown>[]}
 */
function commentChanges(prior, current, mode, project) {
  if (mode === "none") return [];
  /** @type {Record<string, unknown>[]} */
  const changes = [];
  for (const id of Object.keys(prior))
    if (!Object.hasOwn(current, id)) changes.push({ thread_id: id, change: "deleted" });
  for (const id of Object.keys(current)) {
    if (
      Object.hasOwn(prior, id) &&
      canonical(commentThreadState(prior[id])) === canonical(commentThreadState(current[id]))
    )
      continue;
    const thread = /** @type {ReadCommentThread & { removed_message_ids?: string[] }} */ (
      project(id, mode === "all")
    );
    if (mode === "all" && Object.hasOwn(prior, id)) {
      // Return only new/changed *current* messages. Removed/tombstoned messages
      // never expose old body or author values from the historical view.
      const priorMessages = prior[id].messages ?? {};
      const currentMessages = current[id].messages ?? {};
      thread.messages = (thread.messages ?? []).filter(
        (message) =>
          !Object.hasOwn(priorMessages, message.id) ||
          canonical(commentMessageState(priorMessages[message.id])) !==
            canonical(commentMessageState(currentMessages[message.id])),
      );
      thread.removed_message_ids = Object.keys(priorMessages).filter(
        (key) => !Object.hasOwn(currentMessages, key),
      );
    }
    changes.push({
      thread_id: id,
      change: Object.hasOwn(prior, id) ? "updated" : "inserted",
      ...thread,
    });
  }
  return changes;
}

/** An owned historical view of `doc` at `heads`, or null when it can't be
 * opened. Free `owned` when done.
 * @template T
 * @param {A.Doc<T>} doc
 * @param {A.Heads} heads
 * @returns {{ owned: A.Doc<T>; view: A.Doc<T> } | null}
 */
function historical(doc, heads) {
  /** @type {A.Doc<T> | undefined} */
  let owned;
  try {
    // In the pinned SDK, rich-text paths and getObjectId(prop) resolve map fields
    // against the underlying handle before applying a view's heads. An owned fork
    // at the baseline also handles deleted/replaced objects correctly. Never free
    // the shared A.view itself; only this separate clone belongs to the projector.
    owned = A.clone(A.view(doc, heads));
    // clone applies patches onto the supplied view and can retain its nested
    // objects' original-handle metadata. Rematerialize against the owned fork.
    return { owned, view: A.view(owned, A.getHeads(owned)) };
  } catch {
    if (owned) A.free(owned);
    return null;
  }
}

/**
 * @param {A.Heads} a
 * @param {A.Heads} b
 */
const sameHeads = (a, b) => canonical([...a].sort()) === canonical([...b].sort());

/** Comment changes from the comments document since `since`, its own heads.
 * Comments have their own history, so Page heads can't serve as their
 * baseline. Without `since` the delta is unknown: the result is a snapshot of
 * every current thread with `comments_snapshot: true`.
 * @param {A.Doc<PageDoc>} page
 * @param {A.Doc<CommentsDoc>} commentsDoc
 * @param {A.Heads | undefined} since
 * @param {CommentsChangeMode} mode
 * @returns {{ comments: Record<string, unknown>[]; comments_snapshot?: true }}
 */
function commentsDocChanges(page, commentsDoc, since, mode) {
  if (mode === "none") return { comments: [] };
  // No comments baseline: a client from before the comments document, or one
  // that never kept comment_revision. Every current thread, flagged as a
  // snapshot, so it keeps seeing comments and can tell it must replace what
  // it holds rather than merge a delta. Deleted threads can't be listed.
  if (!since)
    return {
      comments: projectReadComments(
        page,
        { state: "all", include_messages: mode === "all" },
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
  const before = historical(commentsDoc, since);
  if (!before)
    fail(
      409,
      "resync_required",
      "The comments baseline cannot be opened. Read the Page or list_page_comments to establish a new comment_revision baseline.",
    );
  try {
    /**
     * @param {string} id
     * @param {boolean} messages
     */
    const project = (id, messages) =>
      projectReadComments(page, { thread_ids: [id], include_messages: messages }, commentsDoc)[0];
    return {
      comments: commentChanges(before.view.threads ?? {}, commentsDoc.threads ?? {}, mode, project),
    };
  } catch (error) {
    const err = /** @type {{ code?: string } | null} */ (
      error && typeof error === "object" ? error : null
    );
    if (err?.code === "resync_required") throw error;
    fail(
      409,
      "resync_required",
      'Comment changes cannot be projected from this baseline. Retry with comments: "none" for content-only changes, then read current comments. No partial delta was returned.',
    );
  } finally {
    A.free(before.owned);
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
 * @param {A.Doc<PageDoc>} doc
 * @param {A.Heads} since
 * @returns {ChangeHistoryResult | null}
 */
export function changeHistory(doc, since) {
  if (!A.hasHeads(doc, since)) return null;
  const bytes = A.getChangesSince(doc, since);
  if (bytes.length > ATTRIBUTION_MAX_CHANGES) return { tooMany: true };
  return { changes: bytes.map((change) => A.decodeChange(change)) };
}

/** @type {WriterRecord} */
const UNRECORDED = Object.freeze({ recorded: false });

/**
 * Who wrote what in `changes` (changeHistory), at block granularity.
 * `writerOf(change)` is the host's answer for one decoded change, from its
 * actor and author: a writer, or null when none is recorded
 * (worker/host-writers.mjs), which reads as
 * `{ recorded: false }`. `writtenBy(blockId)` and `title` are writer keys, the
 * canonical JSON of each writer, with `writer(key)` the writer itself.
 *
 * A block's writers are the authors of every change since the baseline that
 * wrote anything in it, so a node change names everyone who wrote its block,
 * not only its node. A change that writes the blocks map itself
 * (`_root.blocks`) writes every block.
 * @param {A.Doc<PageDoc>} doc
 * @param {readonly A.DecodedChange[]} changes
 * @param {(change: A.DecodedChange) => WriterRecord | null | undefined} writerOf
 * @returns {{
 *   writer(key: string): WriterRecord | undefined;
 *   writtenBy(id: string): string[];
 *   title: string[];
 * }}
 */
function attribution(doc, changes, writerOf) {
  const backend = A.getBackend(doc);
  /** @type {Map<string, A.Prop[] | null>} */
  const paths = new Map();
  /** @type {Map<string, WriterRecord>} */
  const writers = new Map();
  /** @type {Map<string, Set<string>>} */
  const blocks = new Map();
  /** @type {Set<string>} */
  const everyBlock = new Set();
  /** @type {Set<string>} */
  const title = new Set();
  /** @param {A.DecodedChange} change */
  const keyOf = (change) => {
    const writer = writerOf(change) ?? UNRECORDED;
    const key = canonical(writer);
    writers.set(key, writer);
    return key;
  };
  for (const change of changes) {
    const { touched, root } = changeWrites(backend, change, paths);
    const replacesBlocks = change.ops.some((op) => op.obj === "_root" && op.key === "blocks");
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
 * @param {readonly ChangeRecord[]} changes
 * @param {readonly string[] | false} title
 * @param {(key: string) => WriterRecord | undefined} writerOf
 */
function writerTable(changes, title, writerOf) {
  /** @type {(WriterRecord | undefined)[]} */
  const writers = [];
  /** @type {Map<string, number>} */
  const index = new Map();
  /** @param {readonly string[]} keys */
  const indexes = (keys) =>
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
    written_by: indexes(/** @type {readonly string[]} */ (written_by ?? [])),
  }));
  return { writers, changes: named, title: title ? indexes(title) : undefined };
}

/** Bounded net changes between one known historical view and one captured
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
 * @param {A.Doc<PageDoc>} doc
 * @param {unknown} args
 * @param {A.Doc<CommentsDoc> | null} [commentsDoc]
 * @param {ProjectReadChangesOptions} [opts]
 */
export function projectReadChanges(doc, args, commentsDoc, { writerOf, history } = {}) {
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
  /** @type {{
   *   page_id: string | undefined;
   *   since_heads: A.Heads;
   *   heads: A.Heads;
   *   title_changed: boolean;
   *   title?: string;
   *   title_written_by?: number[];
   *   changes: ChangeRecord[];
   *   comments: Record<string, unknown>[];
   *   comments_mode: CommentsChangeMode;
   *   comments_snapshot?: true;
   *   comment_heads?: A.Heads;
   *   attribution: "block" | "unavailable";
   *   attribution_reason?: "too_many_changes";
   *   writers?: (WriterRecord | undefined)[];
   * }} */
  let payload = {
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
      attribution_reason: /** @type {const} */ ("too_many_changes"),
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
    const before = historical(doc, settings.heads);
    if (!before)
      fail(
        409,
        "resync_required",
        "The baseline revision cannot be opened. Read the current Page or outline to establish a new baseline.",
      );
    try {
      /** @type {ChangeRecord[]} */
      let changes;
      /** @type {ReturnType<typeof attribution> | null} */
      let written = null;
      try {
        written =
          attributed && writerOf && resolvedHistory?.changes
            ? attribution(doc, resolvedHistory.changes, writerOf)
            : null;
        changes = contentChanges(before.view, doc, written?.writtenBy);
      } catch {
        fail(
          409,
          "resync_required",
          "Content changes cannot be projected from this baseline. Read the current Page or outline to establish a new baseline. No partial delta was returned.",
        );
      }
      const titleChanged = before.view.title !== doc.title;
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
    } finally {
      A.free(before.owned);
    }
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
