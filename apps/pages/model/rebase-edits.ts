// Edits that apply past a changed revision.
//
// An edit_page batch that names no conflict_scope, and read a revision the
// Page has moved past, still applies when nothing it depends on changed:
//
// - A passage operation (replace_match, format_match, set_node) depends on
//   its passage. passage-edits.ts proves the passage unchanged.
// - An insert (insert_markdown, insert_image, insert_node) reads no text. It
//   depends on the node its after_node_id names, and on nothing when it goes
//   to the Page's start or end.
//
// - A row operation (upsert_rows, patch_rows, delete_rows) depends on the
//   rows and columns it names. keyed-tables.ts compares them.
//
// Every other operation removes, moves or rewrites content the caller may
// not have read, so a batch that holds one needs the exact revision. So does
// insert_markdown that gives a footnote the Page holds a new body: the
// definition rewrites that note as set_footnote does.
//
// The two kinds share a batch in any order. An insert writes whole nodes at
// a node boundary: in its anchor's block (insert-in-place.ts, table-rows.ts,
// list-items.ts) or in a block of its own. It takes the place of a blank edge
// block's paragraphs only when no later operation names a node in that block
// (flow-placement.ts). So it changes no stored run of text between two node
// markers that a later operation reads. A passage operation finds its match,
// context included, inside one such run (replace-match.ts visibleMatches). So
// the passage the guard proved is still a match when its operation runs after
// an insert in the batch: the operation edits that passage, or refuses
// match_many when the batch's own new text matches as well. It never lands on
// text another writer changed.
import * as A from "@automerge/automerge/slim";
import { addressIndex } from "./addresses.ts";
import { guardRowEdits, ROW_OPS } from "./keyed-tables.ts";
import { blockReads } from "./block-reads.ts";
import { noteKey } from "./footnote-ref.ts";
import { definableNoteIds } from "./markdown-tokenizer.ts";
import { isInsert, resolveInsertAnchor } from "./page.ts";
import {
  PASSAGE_OPS,
  rebasePassageEdits,
  revisionHeads,
  revisionSnapshot,
  selectorRefusal,
} from "./passage-edits.ts";

type PageDoc = import("../types/pages.d.ts").PageDoc;
type Insert = Parameters<typeof resolveInsertAnchor>[2];

/** A batch admitted by what it depends on: its operations as sent, whether
 * the Page moved past the revision it read, the heads of that revision and
 * the heads it met. */
export type RebasedEdits = {
  operations: unknown[];
  rebased: boolean;
  base_heads: A.Heads;
  current_heads: A.Heads;
};

// What resolving an address refuses with (addresses.ts): an id that names
// nothing live, one that names a kind the insert doesn't take, and a value
// that isn't an id. Any other error is a defect, never a decision about the
// request.
const isAddressRefusal = (error: unknown) => {
  const refusal = error as { code?: unknown; editReason?: unknown } | null;
  return (
    refusal?.code === "node_not_found" ||
    refusal?.code === "wrong_address_kind" ||
    refusal?.editReason === "address_malformed"
  );
};

/** Whether insert `op` carries Markdown that defines a footnote `current`
 * holds, by its note id. The definition replaces that note's body. */
const rewritesFootnote = (current: A.Doc<PageDoc>, op: Insert) =>
  op.op === "insert_markdown" &&
  typeof op.markdown === "string" &&
  definableNoteIds(op.markdown).some((id) => Object.hasOwn(current, noteKey(id)));

/** What an insert after `anchor` depends on in it: the kind of address, and
 * for a list item the kind of list, which the new items must match. */
const anchorShape = (anchor: ReturnType<typeof resolveInsertAnchor>) =>
  anchor?.kind === "list-item" ? anchor.kind + ":" + anchor.listKind : anchor?.kind;

/**
 * Refuse insert `op` because the node its after_node_id named at the base
 * revision is gone, or is no longer the same kind of thing.
 */
function anchorConflict(currentHeads: A.Heads, op: Insert, reason: string): never {
  throw Object.assign(
    Error(
      "The node after_node_id names was deleted or restructured since this revision; read changes before inserting again",
    ),
    {
      status: 409,
      code: "edit_conflict",
      details: {
        current_heads: currentHeads,
        conflicts: [{ node_id: op.after_node_id, reason }],
      },
    },
  );
}

/**
 * Check `inserts`, each with an id as after_node_id, against `current` and
 * the same document at `baseHeads`. Returns false when an id is not what a
 * read at the base revision gave an insert to follow: page scope decides
 * that request. Throws edit_conflict when an id named a node there and names
 * none now (anchor_deleted), or names another kind of thing
 * (anchor_structure_changed).
 *
 * The kinds are compared because one id can change kind while its marker
 * lives: a paragraph wrapped into a list item keeps its id, and so does a
 * list item lifted out to a paragraph or turned into another kind of list's
 * item. insert_markdown takes each of these and writes differently after
 * each, so the caller reads again.
 */
function anchorsHold(current: A.Doc<PageDoc>, baseHeads: A.Heads, inserts: Insert[]): boolean {
  const currentHeads = A.getHeads(current);
  const snapshot = revisionSnapshot(current, baseHeads);
  try {
    const base = snapshot.doc;
    const baseIndex = addressIndex(base, blockReads(base));
    const currentIndex = addressIndex(current, blockReads(current));
    for (const op of inserts) {
      let was: ReturnType<typeof resolveInsertAnchor>;
      try {
        was = resolveInsertAnchor(baseIndex, base, op);
      } catch (error) {
        if (!isAddressRefusal(error)) throw error;
        return false;
      }
      let now: ReturnType<typeof resolveInsertAnchor>;
      try {
        now = resolveInsertAnchor(currentIndex, current, op);
      } catch (error) {
        if (!isAddressRefusal(error)) throw error;
        anchorConflict(
          currentHeads,
          op,
          (error as { code?: unknown }).code === "node_not_found"
            ? "anchor_deleted"
            : "anchor_structure_changed",
        );
      }
      if (anchorShape(now) !== anchorShape(was))
        anchorConflict(currentHeads, op, "anchor_structure_changed");
    }
    return true;
  } finally {
    snapshot.free();
  }
}

/**
 * Admit a batch that names no conflict_scope and read `baseHeads`, a
 * revision `current` has moved past. Returns the batch when every operation
 * is a passage operation, a row operation or an insert and nothing they
 * depend on changed. Throws edit_conflict when something did: a passage
 * (passage-edits.ts), a row (keyed-tables.ts) or the node an insert follows.
 *
 * Returns null when it can't decide: the batch holds another operation or
 * Markdown that rewrites a footnote, the passage guard can't decide its
 * passage operations (rebasePassageEdits), the base revision is unavailable,
 * or an insert follows an id no read at that revision gave. The caller
 * refuses null as page scope refuses any stale revision.
 *
 * An admitted batch then applies to `current` as the same batch does at a
 * current revision. What its operations refuse there, they refuse here: an
 * insert that would join a list beside its anchor, or rows that don't fit
 * their table's columns as they are now.
 */
export function rebaseEdits(
  current: A.Doc<PageDoc>,
  baseHeads: unknown,
  operations: unknown,
): RebasedEdits | null {
  if (
    !Array.isArray(operations) ||
    !operations.length ||
    operations.length > 100 ||
    operations.some((op) => !op || typeof op !== "object" || Array.isArray(op))
  )
    return null;
  const ops: Insert[] = operations;
  const inserts = ops.filter((op) => isInsert(op.op));
  const rowEdits = ops.filter((op) => ROW_OPS.has(op.op));
  if (!inserts.length && !rowEdits.length) return rebasePassageEdits(current, baseHeads, ops);
  const passages = ops.filter((op) => !isInsert(op.op) && !ROW_OPS.has(op.op));
  if (passages.some((op) => !PASSAGE_OPS.has(op.op))) return null;
  if (inserts.some((op) => rewritesFootnote(current, op))) return null;
  const heads = revisionHeads(baseHeads);
  if (!heads || !A.hasHeads(current, heads)) return null;
  if (passages.length && !rebasePassageEdits(current, heads, passages)) return null;
  // The Page's start (null) and end (omitted) name no node.
  const anchored = inserts.filter((op) => (op.after_node_id ?? null) !== null);
  if (anchored.length && !anchorsHold(current, heads, anchored)) return null;
  if (rowEdits.length) {
    const snapshot = revisionSnapshot(current, heads);
    try {
      if (!guardRowEdits(current, snapshot.doc, ops)) return null;
    } catch (error) {
      // A malformed operation is refused as it is at a current revision.
      const { code, editReason } = error as { code?: unknown; editReason?: unknown };
      throw code === undefined && editReason !== undefined ? selectorRefusal(error) : error;
    } finally {
      snapshot.free();
    }
  }
  return {
    operations: ops,
    rebased: true,
    base_heads: [...heads],
    current_heads: A.getHeads(current),
  };
}
