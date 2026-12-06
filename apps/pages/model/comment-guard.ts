import * as A from "@automerge/automerge/slim";
import {
  captureSelectionTarget,
  resolvedCommentTarget,
  selectionContext,
  threadBatch,
} from "./comments.ts";
import { addressIndex, resolveAddressFor } from "./addresses.ts";

function fail(
  status: number,
  message: string,
  code?: string,
  details?: Record<string, unknown>,
): never {
  throw Object.assign(Error(message), {
    status,
    ...(code ? { code } : {}),
    ...(details ? { details } : {}),
  });
}

const headsShape = (heads: unknown): heads is A.Heads =>
  Array.isArray(heads) &&
  heads.length > 0 &&
  heads.length <= 128 &&
  heads.every((head) => typeof head === "string" && /^[a-f0-9]{64}$/.test(head));

const sameHeads = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * Whether a comment write is a comment on selected text: the one comment
 * write that names a Page revision, to find its text.
 */
export const passageComment = (
  operation: string,
  args: { action?: unknown; selected_text?: unknown } | null | undefined,
): boolean =>
  operation !== "reply_page_comment" && (args?.action ?? "add") === "add" && !!args?.selected_text;

/**
 * Where a new comment's node_id points in `doc`: its block's key, and the
 * node's text range when it names a node. A comment on a block names the
 * block's id; a node's id scopes selected_text to that node.
 */
function commentTarget(
  doc: A.Doc<import("../types/pages.d.ts").PageDoc>,
  args: { node_id?: unknown },
  kinds: readonly ("block" | "node")[],
): { key: string; within: { start: number; end: number } | undefined } {
  try {
    const target = resolveAddressFor(addressIndex(doc), doc, args.node_id, {
      op: "manage_page_comment",
      field: "node_id",
      kinds,
    });
    return {
      key: target.key,
      within: target.kind === "node" ? { start: target.start, end: target.end } : undefined,
    };
  } catch (error) {
    const err = error as { message?: unknown; code?: unknown };
    fail(
      400,
      typeof err?.message === "string" ? err.message : String(error),
      typeof err?.code === "string" ? err.code : "invalid_comment_selector",
    );
  }
}

/**
 * Revision guard for a new comment intent against one captured snapshot of
 * the Page document, and the agent edge for its address: the intent it
 * returns names the block by its key, as the comments document stores it.
 * Comments live in their own document, so only a passage comment depends on
 * the Page text the caller read.
 *
 * Replies, status changes, edits and deletions touch only the comments
 * document and name no revision; applyComment still requires the thread and
 * message to exist. A block comment needs only its block to exist, and names
 * none either. A passage comment (`add` with `selected_text`) is located at
 * `baseHeads`, the heads of the revision the caller read (the host resolves
 * its handle), and its cursors must still resolve in the current snapshot.
 *
 * The caller must build its edit from this same snapshot without awaiting.
 * Receipt replay never calls this: an exact retry returns its recorded result.
 */
export function guardCommentIntent(
  current: A.Doc<import("../types/pages.d.ts").PageDoc>,
  operation: string,
  args: Record<string, unknown>,
  baseHeads?: unknown,
): Record<string, unknown> {
  const action = operation === "reply_page_comment" ? "reply" : (args.action ?? "add");
  // A malformed thread_ids batch fails before prepare or any thread lookup.
  threadBatch(args, action);
  if (action !== "add") return args;
  const { node_id: _address, ...intent } = args;
  if (!passageComment(operation, args))
    return { ...intent, block_id: commentTarget(current, args, ["block", "node"]).key };
  if (!headsShape(baseHeads))
    fail(400, "revision from read_page is required for a passage comment", "invalid_revision");
  const currentHeads = A.getHeads(current);
  if (!A.hasHeads(current, baseHeads))
    fail(409, "The base revision is unavailable; read the Page again", "resync_required", {
      current_heads: currentHeads,
    });
  const exact = sameHeads(baseHeads, currentHeads);
  // Pin an owned backend to the historical snapshot, then re-view it. See
  // guardPassageEdits: path helpers on a plain view can read latest state.
  const owned = exact ? null : A.clone(A.view(current, baseHeads));
  try {
    const base = owned ? A.view(owned, A.getHeads(owned)) : current;
    const { key, within } = commentTarget(base, args, ["block", "node"]);
    let target;
    try {
      target = captureSelectionTarget(
        base,
        key,
        String(args.selected_text),
        args.occurrence as number | undefined,
        within,
      );
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "invalid_comment_selector")
        throw error;
      fail(400, error instanceof Error ? error.message : String(error), "invalid_comment_selector");
    }
    if (selectionContext(current, target)?.status !== "attached")
      fail(
        409,
        "The selected passage changed; read changes before commenting again",
        "edit_conflict",
        {
          current_heads: currentHeads,
          conflicts: [{ node_id: args.node_id, reason: "target_detached" }],
        },
      );
    return { ...intent, block_id: key, [resolvedCommentTarget]: target };
  } finally {
    if (owned) A.free(owned);
  }
}
