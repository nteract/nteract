import * as A from "@automerge/automerge/slim";
import {
  selectionContext,
  resolvedCommentTarget,
  type SelectionAnchor,
} from "../model/comments.ts";
import { draftComment, hasDraftText } from "./comment-composer.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type PageBlock = import("../types/pages.d.ts").PageBlock;
export type CommentDraftEndpoint = Readonly<{
  blockId: string;
  textObjectId: string;
  relativePositionBase64: string;
}>;
export type CommentDraftTarget =
  | Readonly<{ kind: "block"; blockId: string }>
  | Readonly<SelectionAnchor>;
export type CommentDraft = Readonly<{
  blockId: string;
  blockObjectId: string;
  target: CommentDraftTarget;
}>;
export type CommentDraftSelection =
  | { text: string; occurrence: number }
  | { text: string; cells: { first: number; last: number } };
export type ResolvedCommentTarget =
  | { block_id: string }
  | { block_id: string; selected_text: string; occurrence: number }
  | { block_id: string; selected_text: string; [resolvedCommentTarget]: SelectionAnchor };
export type CommentDraftSessionLike = {
  doc: PageDoc;
  commentThreads?: Record<string, unknown> | null;
  comment: import("./session.ts").PageSession["comment"];
};

const changedPassage = () => Error("Selected passage was removed or replaced; select it again");

function commentBlock(doc: PageDoc, blockId: string): PageBlock {
  if (!Object.hasOwn(doc.blocks, blockId))
    throw Error("Comment block was removed; choose another passage");
  return doc.blocks[blockId];
}

// This is local composer state. Its anchors use the existing comment target
// shape; nothing is added to the shared document until the comment is sent.

export function captureCommentDraft(
  doc: PageDoc,
  blockId: string,
  selection?: CommentDraftSelection | null | undefined,
): CommentDraft {
  const block = commentBlock(doc, blockId);
  const blockObjectId = A.getObjectId(block);
  if (!blockObjectId) throw Error("Comment block is unavailable");

  let target: CommentDraftTarget = { kind: "block", blockId };
  if (selection) {
    const field = "richText",
      source = block[field],
      textObjectId = A.getObjectId(block, field);
    if (typeof source !== "string" || !textObjectId) throw changedPassage();
    const endpoint = (offset: number): CommentDraftEndpoint =>
      Object.freeze({
        blockId,
        textObjectId,
        relativePositionBase64: btoa(A.getCursor(doc, ["blocks", blockId, field], offset)),
      });
    if ("cells" in selection) {
      const { first, last } = selection.cells;
      target = Object.freeze({
        kind: "selection",
        cells: true,
        anchor: endpoint(first),
        head: endpoint(last),
      });
      if (selectionContext(doc, target)?.status !== "attached") throw changedPassage();
      return Object.freeze({ blockId, blockObjectId, target });
    }
    const { text, occurrence } = selection;
    if (
      typeof text !== "string" ||
      !text ||
      !Number.isSafeInteger(occurrence) ||
      occurrence < 1 ||
      occurrence > 10000
    )
      throw Error("Select a passage before commenting");
    let start = -1;
    for (let i = 0; i < occurrence; i++) {
      start = source.indexOf(text, start + 1);
      if (start < 0) throw changedPassage();
    }

    const lastChar = Array.from(text).at(-1) ?? "";
    target = {
      kind: "selection",
      anchor: endpoint(start),
      head: endpoint(start + text.length - lastChar.length),
    };
  }
  return Object.freeze({ blockId, blockObjectId, target: Object.freeze(target) });
}

// Resolve immediately before session.comment so the semantic operation receives
// today's occurrence, even when a peer inserted another copy ahead of the draft.

export function resolveCommentDraft(doc: PageDoc, draft: CommentDraft): ResolvedCommentTarget {
  const block = commentBlock(doc, draft.blockId);
  if (A.getObjectId(block) !== draft.blockObjectId)
    throw Error("Comment block was replaced; choose another passage");
  if (draft.target.kind === "block") return { block_id: draft.blockId };
  const field = "richText",
    path = ["blocks", draft.blockId, field],
    context = selectionContext(doc, draft.target);
  if (context?.status !== "attached") throw changedPassage();
  // Published comments may contract when either endpoint goes away. A draft must instead ask the writer to choose its passage again.
  for (const endpoint of [draft.target.anchor, draft.target.head]) {
    const cursor = atob(
      endpoint.relativePositionBase64,
    ) as import("@automerge/automerge/slim").Cursor;
    const offset = A.getCursorPosition(doc, path, cursor);
    if (A.getCursor(doc, path, offset) !== cursor) throw changedPassage();
  }
  if (draft.target.cells)
    return {
      block_id: draft.blockId,
      selected_text: context.text,
      [resolvedCommentTarget]: draft.target,
    };
  const source = block[field],
    start = context.start.offsetUtf16,
    selected = source.slice(start, context.end.offsetUtf16);
  let occurrence = 0,
    at = -1;
  do {
    at = source.indexOf(selected, at + 1);
    occurrence++;
  } while (at >= 0 && at < start && occurrence <= 10000);
  if (at !== start || occurrence > 10000) throw changedPassage();
  return { block_id: draft.blockId, selected_text: selected, occurrence };
}

/**
 * Add a thread for `draft` through `session.comment` and resolve with the new
 * thread's id once the change is stored. Resolving and writing happen without
 * an await between them. The id is read by comparing thread keys around the
 * local change, which applies synchronously.
 */
export async function sendCommentDraft(
  session: CommentDraftSessionLike,
  draft: CommentDraft,
  body: import("./comment-composer.ts").CommentDraftBody,
): Promise<string | null> {
  if (!hasDraftText(body)) throw Error("Write a comment first");
  const target = resolveCommentDraft(session.doc, draft);
  const before = new Set(Object.keys(session.commentThreads ?? {}));
  const [content, spans] = draftComment(body);
  const stored = session.comment({ ...target, action: "add", ...content }, spans);
  const threadId = Object.keys(session.commentThreads ?? {}).find((id) => !before.has(id)) ?? null;
  await stored;
  return threadId;
}
