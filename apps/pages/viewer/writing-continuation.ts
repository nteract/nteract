import { GardState } from "wordgard/state";
import { appendBlock } from "../model/page.ts";
import { orderedBlockIds } from "../model/order.ts";
import { isBlankBlock, MAX_FLOW_BLOCK_LENGTH } from "../model/richtext-format.ts";
import { elements } from "./wordgard-model.ts";
import { createWordgardBinding } from "./wordgard-binding.ts";
import { atContinuation, continueAtEnd } from "./wordgard-leave-block.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type ContinuationSessionLike = {
  alive: boolean;
  canWrite: boolean;
  doc: PageDoc;
  change: import("./wordgard-binding.ts").BindingReplica["change"];
  observeChange: import("./wordgard-binding.ts").BindingReplica["observeChange"];
};
export type ContinuationEditorLike = {
  state: GardState;
  dispatch: import("wordgard/editor").Wordgard["dispatch"];
};

/**
 * Whether a Page document is still empty: one block with nothing a reader
 * would see, as a new Page starts. Such a Page opens with the caret in that
 * block. Reads the stored spans, not the Markdown projection.
 */
export function isEmptyPage(doc: PageDoc | null | undefined): boolean {
  if (!doc?.blocks) return false;
  const ids = orderedBlockIds(doc);
  return ids.length === 1 && isBlankBlock(doc.blocks[ids[0]]);
}

/**
 * A new empty block after the last one.
 */
function newBlock(session: ContinuationSessionLike): string | null {
  let id: string | undefined;
  session.change((doc) => {
    id = appendBlock(doc);
  });
  return id ?? null;
}

/**
 * Write continueAtEnd into block `id` with no editor on screen: the same
 * edit, committed through a binding as the block's editor would commit it.
 * Returns false for a block the editor would draw read-only (lossy: content
 * from a newer build, or a tree that differs from what is stored), and for
 * one this build can't decode at all, which the Page draws as a notice.
 */
function continueInBlock(
  session: ContinuationSessionLike,
  id: string,
  blank: boolean,
  overLimit: boolean,
): boolean {
  let binding;
  try {
    binding = createWordgardBinding(session, id);
  } catch {
    return false;
  }
  try {
    const projection = binding.current;
    if (projection.lossy) return false;
    const state = GardState.create({
      doc: projection.doc,
      config: [GardState.schemaElement.of(elements)],
    });
    const spec = continueAtEnd(state, { blank });
    if (spec && "changes" in spec && spec.changes) {
      if (overLimit) return false;
      binding.applyEditorTransaction(state.update(spec));
    }
    return true;
  } finally {
    binding.destroy();
  }
}

/**
 * "Continue writing" below the last block: an empty paragraph at the end of
 * the last block, inside that block, so the Page stays one flow a selection
 * can cross. Returns the block's id, or null for a read-only or closed
 * session, which writes nothing.
 *
 * - A Page with no block gets its first block.
 * - A last block that is blank, or ends in an empty paragraph, is left as it
 *   is: the caret goes in that paragraph. Repeated activation writes nothing.
 * - A non-blank last block at or past MAX_FLOW_BLOCK_LENGTH starts a new empty
 *   block after it, keeping existing nodes and comment anchors untouched and
 *   per-block editor/host work bounded.
 * - Otherwise one empty paragraph is added after the block's last node.
 *   Existing nodes keep their markers, so node ids and comment anchors stay.
 *
 * `editorOf(id)` returns block `id`'s mounted Wordgard editor, if any. With
 * one that is editable, the edit is dispatched there (continueAtEnd, the same
 * edit ArrowDown and Mod-Enter make below a final node) and the editor's
 * selection is left in the paragraph; an edit that editor rolls back returns
 * null and writes nothing. Without one, the same edit is committed through a
 * binding of the block.
 *
 * A last block nobody can write inside gets a new empty block after it, so a
 * person can still add to the Page: its editor is read-only, it holds content
 * this build draws lossily or can't decode, or `failed(id)` says the Page
 * shows a notice in its place because drawing it threw. A paragraph written
 * into a block with no editor on screen would have no caret to take.
 */
export function writingContinuation(
  session: ContinuationSessionLike | null | undefined,
  {
    editorOf,
    failed,
  }: {
    editorOf?: (id: string) => ContinuationEditorLike | null | undefined;
    failed?: (id: string) => boolean;
  } = {},
): string | null {
  if (!session?.alive || !session.canWrite) return null;
  const id = orderedBlockIds(session.doc).at(-1);
  if (!id || failed?.(id)) return newBlock(session);
  const block = session.doc.blocks[id];
  const blank = isBlankBlock(block);
  const overLimit = !blank && (block?.richText?.length ?? 0) >= MAX_FLOW_BLOCK_LENGTH;
  const view = editorOf?.(id);
  if (view && !view.state.readOnly) {
    const spec = continueAtEnd(view.state, { blank });
    if (spec && "changes" in spec && spec.changes && overLimit) return newBlock(session);
    if (spec) view.dispatch(spec);
    // The editor rolls back a write the Page refuses and reports it itself.
    // Nothing else is tried, so its report stays true: pressing again does.
    return atContinuation(view.state) ? id : null;
  }
  if (!view && continueInBlock(session, id, blank, overLimit)) return id;
  return newBlock(session);
}

/**
 * Put block `view`'s caret where writingContinuation left the paragraph, for
 * an editor that mounted after the write. Writes nothing.
 */
export function placeContinuationCaret(view: ContinuationEditorLike | null | undefined) {
  const spec = view && continueAtEnd(view.state, { blank: true });
  if (spec && !("changes" in spec && spec.changes)) view.dispatch(spec);
}
