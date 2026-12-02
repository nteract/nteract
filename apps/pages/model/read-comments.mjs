// @ts-check
import { selectionContext, threadsOf, validCommentId as validId } from "./comments.mjs";
import { commentBodyProjection } from "./comment-content.mjs";
import { addressIndex, blockAddress, resolveAddressFor } from "./addresses.mjs";

/**
 * @typedef {import("@automerge/automerge/slim").Doc<import("../types/pages.d.ts").PageDoc>} PageAutomergeDoc
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("./comments-doc.mjs").CommentThread} CommentThread
 * @typedef {import("./comments-doc.mjs").CommentMessage} CommentMessage
 * @typedef {{
 *   state?: "open" | "resolved" | "all";
 *   node_id?: string;
 *   thread_ids?: readonly string[];
 *   include_messages?: boolean;
 * }} ReadCommentsSelectors
 * @typedef {{
 *   status: "attached";
 *   text: string;
 *   start: { offsetUtf16: number };
 *   end: { offsetUtf16: number };
 * } | { status: "detached" }} ReadSelectionContext
 * @typedef {{
 *   id: string;
 *   createdAt?: string;
 *   deletedAt?: string;
 *   body?: string;
 *   body_format?: "markdown" | "plain";
 *   content_error?: "rich_text_unavailable";
 *   author?: Record<string, unknown>;
 * }} ReadCommentMessage
 * @typedef {{
 *   id: string;
 *   state: string | null;
 *   node_id: string | null;
 *   createdAt?: string;
 *   selectionContext: ReadSelectionContext | null;
 *   message_count: number;
 *   messages?: ReadCommentMessage[];
 * }} ReadCommentThread
 */

const fields = new Set(["state", "node_id", "thread_ids", "include_messages"]);
/**
 * @param {string} message
 * @returns {never}
 */
const invalid = (message) => {
  throw Object.assign(Error(message), { status: 400, code: "invalid_comment_selector" });
};
/**
 * @param {unknown} options
 * @returns {{ state: string; block: string | undefined; ids: Set<string> | null; messages: boolean }}
 */
function selectors(options) {
  if (
    !options ||
    typeof options !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(options))
  )
    invalid("Comment selectors must be an object");
  const record = /** @type {Record<string, unknown>} */ (options);
  if (Object.keys(record).some((key) => !fields.has(key)))
    invalid("Unknown comment selector; use state, node_id, thread_ids, or include_messages");
  const state = record.state ?? "all";
  if (
    Object.hasOwn(record, "state") &&
    (typeof record.state !== "string" || !["open", "resolved", "all"].includes(record.state))
  )
    invalid("Comment state must be open, resolved, or all");
  if (Object.hasOwn(record, "node_id") && !validId(record.node_id))
    invalid("node_id must be a block's id from read_page");
  if (Object.hasOwn(record, "include_messages") && typeof record.include_messages !== "boolean")
    invalid("include_messages must be a boolean");
  if (Object.hasOwn(record, "thread_ids")) {
    const ids = record.thread_ids;
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 100 ||
      Array.from(ids).some((id) => !validId(id)) ||
      new Set(ids).size !== ids.length
    )
      invalid("thread_ids must contain 1–100 unique IDs of at most 256 UTF-8 bytes each");
  }
  return {
    state: /** @type {string} */ (state),
    block: /** @type {string | undefined} */ (record.node_id),
    ids: record.thread_ids ? new Set(/** @type {string[]} */ (record.thread_ids)) : null,
    messages: /** @type {boolean | undefined} */ (record.include_messages) ?? true,
  };
}
/**
 * @param {unknown} value
 * @param {readonly string[]} keys
 * @returns {Record<string, string>}
 */
const strings = (value, keys) => {
  const record =
    value && typeof value === "object" ? /** @type {Record<string, unknown>} */ (value) : undefined;
  return Object.fromEntries(
    keys
      .filter((key) => typeof record?.[key] === "string")
      .map((key) => [key, /** @type {string} */ (record?.[key])]),
  );
};
/** What the writing client said about itself, when the author holds it:
 * `{ name?, model? }`. Never verified identity.
 * @param {unknown} agent
 * @returns {{ agent?: Record<string, string> }}
 */
function agentLabels(agent) {
  const labels = strings(agent, ["name", "model"]);
  return Object.keys(labels).length ? { agent: labels } : {};
}
/**
 * @param {CommentThread} thread
 * @returns {string | null}
 */
function blockId(thread) {
  const target = thread.target;
  const id = target?.kind === "selection" ? target.anchor?.blockId : target?.blockId;
  return typeof id === "string" ? id : null;
}
/**
 * @param {PageAutomergeDoc | PageDoc} doc
 * @param {CommentThread} thread
 * @param {string | null} id
 * @returns {ReadSelectionContext | null}
 */
function context(doc, thread, id) {
  if (!id || !Object.hasOwn(doc.blocks ?? {}, id)) return { status: "detached" };
  if (thread.target?.kind !== "selection") return null;
  // Resolve only selected threads. These coordinates are the current projection,
  // not the durable cursor/object identities kept in the shared document. The
  // thread names its block, so the endpoints carry only their offsets.
  const resolved = selectionContext(doc, thread.target);
  if (!resolved) return null;
  if (resolved.status !== "attached") return { status: resolved.status };
  const { start, end, ...rest } = resolved;
  return {
    ...rest,
    start: { offsetUtf16: start.offsetUtf16 },
    end: { offsetUtf16: end.offsetUtf16 },
  };
}
/**
 * @param {string} id
 * @param {CommentMessage} value
 * @returns {ReadCommentMessage}
 */
function message(id, value) {
  const base = { id, ...strings(value, ["createdAt"]) };
  // Tombstones retain their ID/timestamp so message_count and thread history are
  // explicit. Never return the stored body of a deleted message.
  if (value.deletedAt !== null && value.deletedAt !== undefined)
    return { ...base, ...strings(value, ["deletedAt"]) };
  return {
    ...base,
    ...commentBodyProjection(
      /** @type {import("@automerge/automerge/slim").Doc<{ richText?: unknown; bodyFormat?: unknown }>} */ (
        /** @type {unknown} */ (value)
      ),
    ),
    // Author labels are mutable document content, not verified audit identity.
    author: {
      ...strings(value.author, ["principal", "displayName", "driver"]),
      ...agentLabels(value.author?.agent),
    },
  };
}

/** The target the node_id filter names: a whole block or a top-level node's
 * range inside its block. An image's id is refused as the wrong kind.
 * @param {PageAutomergeDoc | PageDoc} doc
 * @param {string} address
 * @returns {{ kind: "block"; key: string } | { kind: "node"; key: string; start: number; end: number }}
 */
function filterTarget(doc, address) {
  try {
    return resolveAddressFor(addressIndex(doc), doc, address, {
      op: "list_page_comments",
      field: "node_id",
      kinds: ["block", "node"],
    });
  } catch (error) {
    if (/** @type {{ code?: unknown } | null | undefined} */ (error)?.code === "wrong_address_kind")
      throw error;
    invalid(
      "node_id doesn't name a block or node in this Page; read the Page again for current ids",
    );
  }
}
/** Compact read-only threads; message_count includes body-free deleted
 * tombstones. `doc` is the Page document, which anchors resolve against;
 * threads come from `commentsDoc` (model/comments.mjs threadsOf). A thread
 * names its block by the block's id (model/addresses.mjs), null once the
 * block is gone; the comments document keeps the block's key.
 * @param {PageAutomergeDoc | PageDoc} doc
 * @param {unknown} [options]
 * @param {unknown} [commentsDoc]
 * @returns {ReadCommentThread[]}
 */
export function projectReadComments(doc, options = {}, commentsDoc) {
  const filter = selectors(options),
    comments = threadsOf(doc, commentsDoc);
  const target = filter.block === undefined ? undefined : filterTarget(doc, filter.block);
  if (filter.ids)
    for (const id of filter.ids)
      if (!Object.hasOwn(comments, id))
        throw Object.assign(Error(`Comment thread not found: ${id}`), {
          status: 404,
          code: "comment_not_found",
        });
  const filterIds = filter.ids;
  /** @type {[string, CommentThread][]} */
  const threads = filterIds
    ? Object.keys(comments)
        .filter((id) => filterIds.has(id))
        .map((id) => [id, comments[id]])
    : Object.entries(comments);
  return threads
    .filter(([, thread]) => filter.state === "all" || thread.status?.value === filter.state)
    .filter(([, thread]) => {
      if (!target) return true;
      if (blockId(thread) !== target.key) return false;
      if (target.kind === "block") return true;
      if (thread.target?.kind !== "selection") return false;
      const resolved = selectionContext(doc, thread.target);
      return (
        resolved?.status === "attached" &&
        resolved.start.offsetUtf16 < target.end &&
        resolved.end.offsetUtf16 > target.start
      );
    })
    .map(([id, thread]) => {
      const targetBlock = blockId(thread),
        messages = thread.messages ?? {};
      return {
        id,
        state: typeof thread.status?.value === "string" ? thread.status.value : null,
        node_id:
          targetBlock && Object.hasOwn(doc.blocks ?? {}, targetBlock)
            ? blockAddress(doc, targetBlock)
            : null,
        ...strings(thread, ["createdAt"]),
        selectionContext: context(doc, thread, targetBlock),
        message_count: Object.keys(messages).length,
        ...(filter.messages
          ? {
              messages: Object.entries(messages)
                .map(([msgId, value]) => message(msgId, value))
                .sort(
                  (a, b) =>
                    (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
                    a.id.localeCompare(b.id),
                ),
            }
          : {}),
      };
    });
}
