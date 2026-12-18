import * as A from "@automerge/automerge/slim";
import { authorOf } from "./author.ts";
import { commentBodyProjection, setCommentContent } from "./comment-content.ts";
import {
  COMMENTS_FEATURE,
  COMMENT_AGENT_FEATURE,
  COMMENT_CELLS_FEATURE,
  COMMENT_QUOTE_FEATURE,
  COMMENT_QUOTE_LENGTH,
  commentThreads,
} from "./comments-doc.ts";
import { commentDecision, requireCommentDecision } from "./comment-rules.ts";
import { documentFeatures, stampFeatures } from "./schema-features.ts";
import { storedFormUnsupported } from "./stored-form.ts";
import { commentTables, selectedCellText, type TableContext } from "./comment-table.ts";
import { markerType } from "./node-registry.ts";
import { readViewNode, VIEW_BLOCK } from "../shared/views.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type CommentPageDoc = A.Doc<PageDoc> | PageDoc | A.Doc<unknown>;
export type PagesAgentAssertion = import("../types/pages.d.ts").PagesAgentAssertion;
export type AuthorIdentity = import("./author.ts").AuthorIdentity;
export type CommentAnchor = import("./comments-doc.ts").CommentAnchor;
export type CommentEndpoint = import("./comments-doc.ts").CommentEndpoint;
export type CommentMessage = import("./comments-doc.ts").CommentMessage;
export type CommentThread = import("./comments-doc.ts").CommentThread;
export type CommentsDoc = import("./comments-doc.ts").CommentsDoc;
export type CommentBodyProjection = import("./comment-read.ts").CommentBodyProjection;
export type SelectionContext =
  | {
      status: "attached";
      start: { blockId: string; offsetUtf16: number };
      end: { blockId: string; offsetUtf16: number };
      text: string;
      table?: TableContext;
    }
  | { status: "detached" };
export type SelectionAnchor = Extract<CommentAnchor, { kind: "selection" }>;
export type CommentInput = {
  action?: string;
  block_id?: string;
  thread_id?: string;
  thread_ids?: unknown;
  message_id?: string;
  selected_text?: unknown;
  occurrence?: number;
  body?: unknown;
  body_format?: string;
  [resolvedCommentTarget]?: SelectionAnchor;
};
export type ThreadStatusResult = {
  thread_id: string;
  outcome: "already_resolved" | "already_open" | "resolved" | "reopened";
};
export type ApplyCommentResult =
  | { threads: ThreadStatusResult[] }
  | { thread_id: string; message_id: string | null; outcome?: ThreadStatusResult["outcome"] };

/**
 * What a comment on a single selected embed quotes: "Chart" for a view,
 * "Image" for an image, null for anything else. The embed's existing text
 * cursor is the anchor; no view data, image source or renderer coordinates are
 * stored in the comments document.
 */
export function selectedEmbedLabel(
  doc: CommentPageDoc,
  blockId: string,
  from: number,
  to: number,
): "Chart" | "Image" | null {
  const page = doc as PageDoc;
  if (to !== from + 1 || page?.blocks?.[blockId]?.richText?.[from] !== "\ufffc") return null;
  let offset = 0;
  for (const span of A.spans(doc, ["blocks", blockId, "richText"])) {
    if (offset === from && span.type === "block") {
      const attrs = span.value.attrs as Record<string, unknown> | undefined;
      if (String(span.value.type) === VIEW_BLOCK)
        return readViewNode({ view_id: String(attrs?.view_id ?? "") }) ? "Chart" : null;
      return markerType(span.value) === "image" && span.value.isEmbed ? "Image" : null;
    }
    offset += span.type === "text" ? span.value.length : 1;
    if (offset > from) break;
  }
  return null;
}

// Resolve the stored character identities, even when the same quote occurs elsewhere.

export function selectionContext(
  doc: CommentPageDoc,
  target: CommentAnchor | null | undefined,
  {
    requireOriginalEnd = false,
    tables,
    onCell,
  }: {
    requireOriginalEnd?: boolean;
    tables?: ReturnType<typeof commentTables>;
    onCell?: (contentStart: number, end: number) => void;
  } = {},
): SelectionContext | undefined {
  if (target?.kind !== "selection") return undefined;
  const page = doc as PageDoc;
  const a = target.anchor,
    b = target.head;
  if (!a?.blockId || !Object.hasOwn(page.blocks, a.blockId) || a.blockId !== b?.blockId)
    return { status: "detached" };
  const block = page.blocks[a.blockId];
  try {
    const path = ["blocks", a.blockId, "richText"];
    if ([a, b].some((p) => A.getObjectId(block, "richText") !== String(p.textObjectId)))
      return { status: "detached" };
    const anchor = atob(String(a.relativePositionBase64));
    const from = A.getCursorPosition(doc, path, anchor);
    const head = atob(String(b.relativePositionBase64));
    let last = A.getCursorPosition(doc, path, head);
    if (target.cells) {
      // Cell markers must both survive. A cursor moved by deletion must never
      // silently point a discussion at the next row or column.
      if (A.getCursor(doc, path, from) !== anchor || A.getCursor(doc, path, last) !== head)
        return { status: "detached" };
      const rect = (tables ?? commentTables(page))(a.blockId, from, last + 1, true);
      if (!rect) return { status: "detached" };
      if (onCell) {
        for (let row = rect.first; row <= rect.last; row++)
          for (const cell of rect.rows[row].cells.slice(rect.left, rect.right + 1))
            if (cell.hasMarker) onCell(cell.contentStart, cell.end);
      }
      return {
        status: "attached",
        start: { blockId: a.blockId, offsetUtf16: from },
        end: { blockId: b.blockId, offsetUtf16: last + 1 },
        text: selectedCellText(rect.table),
        table: rect.table,
      };
    }
    if (A.getCursor(doc, path, last) !== head) {
      // The stored cursor moves right on deletion. If both ends now resolve
      // to that boundary, the entire selection has gone.
      if (requireOriginalEnd || last <= from) return { status: "detached" };
      // Automerge encodes a move-before cursor as "-" and the same operation
      // ID. Resolve that character to the left to exclude replacement text.
      // This also works for the forward cursors saved in existing threads.
      last = A.getCursorPosition(doc, path, `-${head}`);
    }
    const point = block.richText.codePointAt(last);
    if (point === undefined) return { status: "detached" };
    const to = last + (point > 0xffff ? 2 : 1);
    if (to <= from) return { status: "detached" };
    const table = tables?.(a.blockId, from, to, false)?.table;
    return {
      status: "attached",
      start: { blockId: a.blockId, offsetUtf16: from },
      end: { blockId: b.blockId, offsetUtf16: to },
      ...(table && { table }),
      text:
        selectedEmbedLabel(doc, a.blockId, from, to) ??
        block.richText.slice(from, to).replaceAll("\ufffc", "\n"),
    };
  } catch {
    return { status: "detached" };
  }
}

/**
 * Whether the Page carries the `comments-doc` stamp: its comments live in
 * their own document.
 */
export const commentsMigrated = (page: unknown): boolean =>
  documentFeatures(page).includes(COMMENTS_FEATURE);

/**
 * A Page's threads, from its comments document (none until it's open).
 * An unstamped Page that still holds a `comments` map kept its threads in
 * the Page document, as an earlier build wrote them, and fails closed. An
 * unstamped Page without one holds nothing to misread: a browser replica
 * opens empty and gets the stamp when the Page syncs.
 */
export function threadsOf(
  page: CommentPageDoc | null | undefined,
  commentsDoc: unknown,
): Record<string, CommentThread> {
  if (page && !commentsMigrated(page) && (page as PageDoc).comments !== undefined)
    throw storedFormUnsupported("this Page's comments");
  return commentsDoc ? commentThreads(commentsDoc) : {};
}

// The viewer needs the table projection only to render cell ranges. Agent
// reads also request surrounding rows for ordinary text passages.
export function projectComments(page: CommentPageDoc, commentsDoc: unknown) {
  const tables = commentTables(page as PageDoc);
  return Object.entries(threadsOf(page, commentsDoc)).map(([id, t]) => ({
    ...t,
    id,
    state: t.status?.value,
    selectionContext: selectionContext(
      page,
      t.target,
      t.target?.kind === "selection" && t.target.cells ? { tables } : {},
    ),
    messages: Object.entries(t.messages ?? {})
      .map(([msgId, m]) => {
        const record = m as CommentMessage & { body?: unknown };
        const { body: _body, richText: _richText, bodyFormat: _bodyFormat, ...rest } = record;
        return {
          ...rest,
          id: msgId,
          ...(!m.deletedAt &&
            commentBodyProjection(
              m as unknown as A.Doc<{ richText?: unknown; bodyFormat?: unknown }>,
            )),
        };
      })
      // Messages written in the same millisecond keep one order everywhere.
      .sort(
        (a, b) =>
          String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id),
      ),
  }));
}
/** A selection target captured by the caller, usually at an older revision.
 * Symbol keys never arrive through JSON, so a request body cannot forge one.
 */
export const resolvedCommentTarget = Symbol("resolvedCommentTarget");

/**
 * Capture the unique match, or the requested one-based occurrence, in a
 * block's raw text. A top-level node's `within` range scopes the search. `doc` may be a historical view: cursors name characters,
 * so the target follows the surviving range through later edits.
 */
export function captureSelectionTarget(
  doc: CommentPageDoc,
  id: string,
  selected: string,
  occurrence?: number,
  within?: { start: number; end: number },
): SelectionAnchor {
  const page = doc as PageDoc;
  const block = page.blocks[id];
  if (!Object.hasOwn(page.blocks, id) || !block) throw Error("Comment block not found");
  if (
    occurrence !== undefined &&
    (!Number.isSafeInteger(occurrence) || occurrence < 1 || occurrence > 10000)
  )
    throw Error("Invalid selection occurrence");
  const name = "richText";
  const source = block[name];
  const end = within?.end ?? source.length;
  let start = -1;
  let count = 0;
  if (!selected) throw Error("Select a non-empty passage");
  for (let at = within?.start ?? 0; at <= end - selected.length; ) {
    const match = source.indexOf(selected, at);
    if (match < 0 || match + selected.length > end) break;
    count++;
    if (count === 1 || count === occurrence) start = match;
    if (count === occurrence) break;
    at = match + 1; // Overlapping copies count, as in the browser's draft selector.
  }
  if (!count) throw selectorError("Selected passage changed; select it again", { match_count: 0 });
  if (occurrence !== undefined && count < occurrence)
    throw selectorError(
      `Selected passage has ${count} matches; occurrence ${occurrence} is out of range`,
      {
        match_count: count,
      },
    );
  if (occurrence === undefined && count > 1)
    throw selectorError(`Selected passage has ${count} matches; supply a one-based occurrence`, {
      match_count: count,
    });

  const endpoint = (offset: number): CommentEndpoint => ({
    blockId: id,
    textObjectId: A.getObjectId(block, name) as string,
    relativePositionBase64: btoa(A.getCursor(doc, ["blocks", id, name], offset)),
  });
  const lastChar = Array.from(selected).at(-1);
  return {
    kind: "selection",
    anchor: endpoint(start),
    head: endpoint(start + selected.length - (lastChar ? lastChar.length : 0)),
  };
}

/**
 * A selection target over one top-level node, for a comment that names the
 * node and no passage. `within` is the node's range in block `id`: its
 * opening marker, then its content. The target covers both, so the thread
 * stays attached while the marker stands, whatever happens to the content,
 * and detaches when the node is deleted. Its quote opens with the marker's
 * line break.
 */
export function captureNodeTarget(
  doc: CommentPageDoc,
  id: string,
  within: { start: number; end: number },
): SelectionAnchor {
  const page = doc as PageDoc;
  const block = page.blocks[id];
  if (!Object.hasOwn(page.blocks, id) || !block) throw Error("Comment block not found");
  const source = block.richText;
  const { start } = within;
  if (start < 0 || within.end > source.length || within.end <= start)
    throw Error("Comment node not found");
  // The head names the last character, as captureSelectionTarget's does.
  const low = source.charCodeAt(within.end - 1);
  const last = within.end - (low >= 0xdc00 && low <= 0xdfff && within.end - start > 1 ? 2 : 1);
  const endpoint = (offset: number): CommentEndpoint => ({
    blockId: id,
    textObjectId: A.getObjectId(block, "richText") as string,
    relativePositionBase64: btoa(A.getCursor(doc, ["blocks", id, "richText"], offset)),
  });
  return { kind: "selection", anchor: endpoint(start), head: endpoint(last) };
}

const encoder = new TextEncoder();
/**
 * A caller-supplied thread or block ID: nonempty, at most 256 UTF-8 bytes,
 * no control characters.
 */
export function validCommentId(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  return encoder.encode(value).byteLength <= 256;
}
export const MAX_THREAD_BATCH = 100;
const STATUS_ACTIONS = ["resolve", "reopen"];

const selectorError = (message: string, details?: Record<string, unknown>) =>
  Object.assign(Error(message), {
    status: 400,
    code: "invalid_comment_selector",
    ...(details && { details }),
  });

/**
 * The thread IDs a status batch names, or null for the single-thread form.
 * resolve and reopen take exactly one of thread_id or thread_ids; every other
 * action takes thread_id only. Shape errors are 400 invalid_comment_selector,
 * raised before any thread is read.
 */
export function threadBatch(
  input: { thread_id?: unknown; thread_ids?: unknown },
  action: unknown,
): string[] | null {
  const isStatus = typeof action === "string" && STATUS_ACTIONS.includes(action);
  if (input.thread_ids === undefined) {
    if (isStatus && input.thread_id === undefined)
      throw selectorError("Provide thread_id or thread_ids");
    return null;
  }
  if (!isStatus) throw selectorError("thread_ids is accepted only for resolve and reopen");
  if (input.thread_id !== undefined)
    throw selectorError("Provide thread_id or thread_ids, not both");
  const ids = input.thread_ids;
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > MAX_THREAD_BATCH ||
    Array.from(ids).some((id) => !validCommentId(id)) ||
    new Set(ids).size !== ids.length
  )
    throw selectorError(
      `thread_ids must contain 1–${MAX_THREAD_BATCH} unique IDs of at most 256 UTF-8 bytes each`,
    );
  return ids as string[];
}

const hasThread = (threads: Record<string, CommentThread>, id: string | undefined): id is string =>
  typeof id === "string" && Object.hasOwn(threads, id) && !!threads[id];

/**
 * One status for every named thread, in the caller's change. The batch is
 * all-or-nothing: an unknown ID rejects it before any thread is touched, and
 * the error names every unknown ID. A thread already in the target state is
 * left as it is, so its `at` keeps the time it got there.
 */
function applyThreadStatuses(
  threads: Record<string, CommentThread>,
  action: string,
  ids: readonly string[],
  now: string,
): { threads: ThreadStatusResult[] } {
  const missing = ids.filter((id) => !hasThread(threads, id));
  if (missing.length)
    throw selectorError(
      `${missing.length} of ${ids.length} comment threads not found; nothing was changed. not_found_thread_ids names them.`,
      { not_found_thread_ids: missing },
    );

  const value: "resolved" | "open" = action === "resolve" ? "resolved" : "open";

  const results: ThreadStatusResult[] = ids.map((id) => {
    const thread = threads[id];
    if (String(thread.status?.value) === value)
      return { thread_id: id, outcome: action === "resolve" ? "already_resolved" : "already_open" };
    thread.status = { value, at: now };
    return { thread_id: id, outcome: action === "resolve" ? "resolved" : "reopened" };
  });
  return { threads: results };
}

/**
 * Apply one comment action to a comments document inside its `A.change`.
 *
 * `page` is the Page document (or a view of it) that anchors resolve
 * against: a new comment's block must exist there, and a passage comment
 * captures cursors into it. `role` is the caller's Page role; comment-rules
 * decides what it may do. `nativeSpans` is the browser composer's draft;
 * without it, `input.body` and `input.body_format` are the content
 * (comment-content.ts setCommentContent). Agent Markdown refuses math and
 * HTML with `unsupported_markdown`.
 *
 * `agent` is `{ name?, model? }`, what the writing client said about itself
 * (shared/client-provenance.ts). A new message keeps it on its author, under
 * the `comment-agent` stamp; later edits never touch it.
 */
export function applyComment(
  commentsDoc: CommentsDoc,
  input: CommentInput,
  identity: AuthorIdentity,
  nativeSpans?: readonly A.Span[] | null | undefined,
  {
    page,
    role,
    agent,
  }: {
    page?: A.Doc<PageDoc> | PageDoc;
    role?: string;
    agent?: PagesAgentAssertion | null;
  } = {},
): ApplyCommentResult {
  const action = input.action ?? "add",
    now = new Date().toISOString();
  if (!page) throw Error("A comment needs its Page");
  if (!commentsDoc.threads) throw Error("Comments are not available for this Page yet");
  const stampable = commentsDoc as unknown as import("./schema-features.ts").StampableDoc;
  const threads = commentsDoc.threads;
  const principal = identity?.principal ?? "";
  const effectiveRole = role ?? "";
  const batch = threadBatch(input, action);
  if (batch) {
    requireCommentDecision(commentDecision({ action, role: effectiveRole, principal }));
    return applyThreadStatuses(threads, action, batch, now);
  }
  const author = authorOf(identity, agent);
  if ((author.actor || author.agent) && ["add", "reply"].includes(action))
    stampFeatures(stampable, [COMMENT_AGENT_FEATURE]);
  const threadId = action === "add" ? crypto.randomUUID() : input.thread_id;
  const messageId = ["add", "reply"].includes(action) ? crypto.randomUUID() : input.message_id;

  const path = (id: string) => ["threads", threadId as string, "messages", id];
  if (action === "add") {
    requireCommentDecision(commentDecision({ action, role: effectiveRole, principal }));
    const id = input.block_id;
    const block = typeof id === "string" ? page.blocks?.[id] : undefined;
    if (typeof id !== "string" || !Object.hasOwn(page.blocks ?? {}, id) || !block)
      throw Error("Comment block not found");

    let target: CommentAnchor = { kind: "block", blockId: id };
    if (input[resolvedCommentTarget]) {
      target = input[resolvedCommentTarget];
      if (target.anchor?.blockId !== id) throw Error("Selected passage changed; select it again");
    } else if (input.selected_text)
      target = captureSelectionTarget(page, id, String(input.selected_text), input.occurrence);
    if (target.kind === "selection") {
      const ctx = selectionContext(page, target);
      if (target.cells) {
        if (ctx?.status !== "attached") throw Error("Selected cells changed; select them again");
        stampFeatures(stampable, [COMMENT_CELLS_FEATURE]);
      }
      const text = ctx?.status === "attached" ? ctx.text : undefined;
      if (text) {
        const excerpt =
          text.length <= COMMENT_QUOTE_LENGTH
            ? text
            : text.slice(0, COMMENT_QUOTE_LENGTH - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
        target = { ...target, quote: excerpt };
        stampFeatures(stampable, [COMMENT_QUOTE_FEATURE]);
      }
    }
    const newThreadId = threadId as string;
    const newMessageId = messageId as string;
    threads[newThreadId] = {
      target,
      author,
      createdAt: now,
      status: { value: "open", at: now },
      messages: {
        [newMessageId]: {
          author,
          createdAt: now,
          deletedAt: null,
        } as CommentMessage,
      },
    };
    setCommentContent(stampable, path(newMessageId), input, nativeSpans);
    return { thread_id: newThreadId, message_id: newMessageId };
  }
  if (!hasThread(threads, threadId)) throw Error("Comment not found");
  const thread = threads[threadId];
  if (action === "reply") {
    requireCommentDecision(commentDecision({ action, role: effectiveRole, principal, thread }));
    const newMessageId = messageId as string;
    thread.messages[newMessageId] = {
      author,
      createdAt: now,
      deletedAt: null,
    } as CommentMessage;
    setCommentContent(stampable, path(newMessageId), input, nativeSpans);
  } else if (action === "resolve" || action === "reopen") {
    requireCommentDecision(commentDecision({ action, role: effectiveRole, principal, thread }));
    // A thread already in the target state is left as it is, as in a batch:
    // nothing is written, so no comment revision is made.
    const [{ outcome }] = applyThreadStatuses(threads, action, [threadId], now).threads;
    return { thread_id: threadId, message_id: null, outcome };
  } else if (action === "edit" || action === "delete_message") {
    const message =
      typeof messageId === "string" && Object.hasOwn(thread.messages, messageId)
        ? thread.messages[messageId]
        : undefined;
    if (!message || message.deletedAt) throw Error("Comment message not found");
    requireCommentDecision(
      commentDecision({ action, role: effectiveRole, principal, thread, message }),
    );
    if (action === "edit")
      setCommentContent(stampable, path(messageId as string), input, nativeSpans);
    else message.deletedAt = now;
  } else if (action === "delete_thread") {
    requireCommentDecision(commentDecision({ action, role: effectiveRole, principal, thread }));
    delete threads[threadId];
    return { thread_id: threadId, message_id: null };
  } else throw Error("Unsupported comment action");
  return { thread_id: threadId, message_id: messageId ?? null };
}
