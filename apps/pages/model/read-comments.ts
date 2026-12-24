import { selectionContext, threadsOf, validCommentId as validId } from "./comments.ts";
import { commentBodyProjection } from "./comment-content.ts";
import { addressIndex, nodeAddressAt, nodeAt, resolveAddressFor } from "./addresses.ts";
import { blockReads, type BlockReads } from "./block-reads.ts";
import { commentTables, type TableContext } from "./comment-table.ts";
import { normalizeIconName } from "./icon-catalog.ts";

export type PageAutomergeDoc = import("@automerge/automerge/slim").Doc<
  import("../types/pages.d.ts").PageDoc
>;
export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type CommentThread = import("./comments-doc.ts").CommentThread;
export type CommentMessage = import("./comments-doc.ts").CommentMessage;
export type ReadCommentsSelectors = {
  state?: "open" | "resolved" | "all";
  node_id?: string;
  thread_ids?: readonly string[];
  include_messages?: boolean;
};
export type ReadSelectionContext =
  | {
      status: "attached";
      text: string;
      table?: TableContext;
      start?: { offsetUtf16: number };
      end?: { offsetUtf16: number };
    }
  | { status: "detached" };
export type ReadCommentMessage = {
  id: string;
  createdAt?: string;
  deletedAt?: string;
  body?: string;
  body_format?: "markdown" | "plain";
  content_error?: "rich_text_unavailable";
  author?: Record<string, unknown>;
};
export type ReadCommentThread = {
  id: string;
  state: string | null;
  node_id: string | null;
  createdAt?: string;
  selectionContext: ReadSelectionContext | null;
  message_count: number;
  messages?: ReadCommentMessage[];
};

const fields = new Set(["state", "node_id", "thread_ids", "include_messages"]);

function invalid(message: string): never {
  throw Object.assign(Error(message), { status: 400, code: "invalid_comment_selector" });
}

function selectors(options: unknown): {
  state: string;
  block: string | undefined;
  ids: Set<string> | null;
  messages: boolean;
} {
  if (
    !options ||
    typeof options !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(options))
  )
    invalid("Comment selectors must be an object");
  const record = options as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.has(key)))
    invalid("Unknown comment selector; use state, node_id, thread_ids, or include_messages");
  const state = record.state ?? "all";
  if (
    Object.hasOwn(record, "state") &&
    (typeof record.state !== "string" || !["open", "resolved", "all"].includes(record.state))
  )
    invalid("Comment state must be open, resolved, or all");
  if (Object.hasOwn(record, "node_id") && !validId(record.node_id))
    invalid("node_id must be a node's id from read_page");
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
    state: state as string,
    block: record.node_id as string | undefined,
    ids: record.thread_ids ? new Set(record.thread_ids as string[]) : null,
    messages: (record.include_messages as boolean | undefined) ?? true,
  };
}

const strings = (value: unknown, keys: readonly string[]): Record<string, string> => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  return Object.fromEntries(
    keys
      .filter((key) => typeof record?.[key] === "string")
      .map((key) => [key, record?.[key] as string]),
  );
};
/** The agent the identity provider says wrote the message for its person, as
 * `{ actor: { id } }`, or nothing. The host set it from the verified
 * credential. */
function actorLabel(actor: unknown): { actor?: { id: string } } {
  const id = actor && typeof actor === "object" ? (actor as Record<string, unknown>).id : undefined;
  return typeof id === "string" && id ? { actor: { id } } : {};
}

/**
 * What the writing client said about itself, when the author holds it:
 * `{ name?, model?, icon? }`. Never verified identity.
 */
function agentLabels(agent: unknown): { agent?: Record<string, string> } {
  const labels = strings(agent, ["name", "model"]);
  const rawIcon =
    agent && typeof agent === "object" ? (agent as Record<string, unknown>).icon : undefined;
  if (typeof rawIcon === "string" && normalizeIconName(rawIcon) === rawIcon) labels.icon = rawIcon;
  return Object.keys(labels).length ? { agent: labels } : {};
}

function blockId(thread: CommentThread): string | null {
  const target = thread.target;
  const id = target?.kind === "selection" ? target.anchor?.blockId : target?.blockId;
  return typeof id === "string" ? id : null;
}

/**
 * A thread's resolved selection as a read returns it. `base` is the block
 * offset its node opens at (addresses.ts nodeAt), so the offsets count from
 * the node's opening marker: the marker is unit 0 and each nested marker or
 * embed is one unit. `end` passes the node's length when the passage runs on
 * into the nodes after it. A passage in a block this build can't place has
 * its text and no offsets.
 */
function selectionFromResolved(
  doc: PageAutomergeDoc | PageDoc,
  id: string | null,
  resolved: ReturnType<typeof selectionContext>,
  base: number | undefined,
): ReadSelectionContext | null {
  if (!id || !Object.hasOwn(doc.blocks ?? {}, id)) return { status: "detached" };
  if (!resolved) return null;
  if (resolved.status !== "attached") return { status: resolved.status };
  const { start, end, ...rest } = resolved;
  if (base === undefined) return rest;
  return {
    ...rest,
    start: { offsetUtf16: start.offsetUtf16 - base },
    end: { offsetUtf16: end.offsetUtf16 - base },
  };
}

function message(id: string, value: CommentMessage): ReadCommentMessage {
  const base = { id, ...strings(value, ["createdAt"]) };
  // Tombstones retain their ID/timestamp so message_count and thread history are
  // explicit. Never return the stored body of a deleted message.
  if (value.deletedAt !== null && value.deletedAt !== undefined)
    return { ...base, ...strings(value, ["deletedAt"]) };
  return {
    ...base,
    ...commentBodyProjection(
      value as unknown as import("@automerge/automerge/slim").Doc<{
        richText?: unknown;
        bodyFormat?: unknown;
      }>,
    ),
    // Author labels are mutable document content, not verified audit identity.
    author: {
      ...strings(value.author, ["principal", "displayName", "driver"]),
      ...actorLabel(value.author?.actor),
      ...agentLabels(value.author?.agent),
    },
  };
}

/**
 * The top-level node target the node_id filter names: its block's key and
 * the node's text range inside it. An image's id is refused as the wrong kind.
 */
function filterTarget(
  doc: PageAutomergeDoc | PageDoc,
  address: string,
  reads: BlockReads,
): { kind: "node"; key: string; start: number; end: number } {
  try {
    return resolveAddressFor(addressIndex(doc as PageDoc, reads), doc as PageDoc, address, {
      op: "list_page_comments",
      field: "node_id",
      kinds: ["node"],
    });
  } catch (error) {
    if ((error as { code?: unknown } | null | undefined)?.code === "wrong_address_kind")
      throw error;
    invalid("node_id doesn't name a node in this Page; read the Page again for current ids");
  }
}
/**
 * Compact read-only threads; message_count includes body-free deleted
 * tombstones. `doc` is the Page document, which anchors resolve against;
 * threads come from `commentsDoc` (model/comments.ts threadsOf). A thread
 * names the top-level node its anchor starts in (`nodeAddressAt`), null
 * once gone or unplaced; the comments document keeps internal block keys.
 */
export function projectReadComments(
  doc: PageAutomergeDoc | PageDoc,
  options: unknown = {},
  commentsDoc?: unknown,
): ReadCommentThread[] {
  const filter = selectors(options),
    comments = threadsOf(doc, commentsDoc);
  const reads = blockReads(doc as PageDoc);
  const tables = commentTables(doc as PageDoc, reads);
  const target = filter.block === undefined ? undefined : filterTarget(doc, filter.block, reads);
  if (filter.ids)
    for (const id of filter.ids)
      if (!Object.hasOwn(comments, id))
        throw Object.assign(Error(`Comment thread not found: ${id}`), {
          status: 404,
          code: "comment_not_found",
        });
  const filterIds = filter.ids;
  const resolvedByThread = new Map<CommentThread, ReturnType<typeof selectionContext>>();

  const threads: [string, CommentThread][] = filterIds
    ? Object.keys(comments)
        .filter((id) => filterIds.has(id))
        .map((id) => [id, comments[id]])
    : Object.entries(comments);
  return threads
    .filter(([, thread]) => filter.state === "all" || thread.status?.value === filter.state)
    .filter(([, thread]) => {
      if (!target) return true;
      if (blockId(thread) !== target.key) return false;
      if (thread.target?.kind === "block")
        return nodeAddressAt(doc as PageDoc, target.key, undefined, reads) === filter.block;
      if (thread.target?.kind !== "selection") return false;
      const resolved = selectionContext(doc, thread.target, { tables });
      resolvedByThread.set(thread, resolved);
      return (
        resolved?.status === "attached" &&
        resolved.start.offsetUtf16 < target.end &&
        resolved.end.offsetUtf16 > target.start
      );
    })
    .map(([id, thread]) => {
      const targetBlock = blockId(thread),
        messages = thread.messages ?? {};
      const resolved =
        thread.target?.kind === "selection"
          ? resolvedByThread.has(thread)
            ? resolvedByThread.get(thread)
            : selectionContext(doc, thread.target, { tables })
          : undefined;
      const live =
        targetBlock !== null && Object.hasOwn(doc.blocks ?? {}, targetBlock) ? targetBlock : null;
      // The node the passage starts in; its offsets count from that node.
      const holder =
        live !== null && resolved?.status === "attached"
          ? nodeAt(doc as PageDoc, live, resolved.start.offsetUtf16, reads)
          : null;
      const nodeId =
        live === null
          ? null
          : thread.target?.kind === "selection"
            ? (holder?.id ?? null)
            : nodeAddressAt(doc as PageDoc, live, undefined, reads);
      return {
        id,
        state: typeof thread.status?.value === "string" ? thread.status.value : null,
        node_id: nodeId,
        ...strings(thread, ["createdAt"]),
        selectionContext: selectionFromResolved(doc, targetBlock, resolved, holder?.start),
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
