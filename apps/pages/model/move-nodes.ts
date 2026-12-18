// move_nodes: a run of top-level nodes moved to after another top-level node,
// in the same block or another one. It is how a section moves in one flow
// per Page (DIRECTION.md, "A section moves with a host move"). The run may
// reach several blocks (model/node-range.ts); it lands in one, the anchor's.
//
// Automerge text has no move. The run's stored spans are read, deleted, and
// written again after the anchor with insertInPlace, so every character and
// mark comes back as it was stored, under new ids: the moved nodes get new
// node ids, and the receipt names them. Every node outside the run keeps its
// id.
//
// Comment threads whose whole selection lies inside the run are re-anchored
// on the same text at its new place. The rewrites are collected in
// `comments.rewrites`; the host writes them to the comments document as its
// own write, outside the rule that only a thread's author moves its anchor. A
// thread that only partly overlaps the run loses part of its text and is
// counted as detached.
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.ts";
import { nativeReadSpans, readKind } from "./native-read.ts";
import { rangeSegments, retireEmptied } from "./node-range.ts";
import { insertInPlace, spendInPlaceRead } from "./insert-in-place.ts";
import { selectionContext } from "./comments.ts";
import { orderedBlockIds } from "./order.ts";
import { blockReads } from "./block-reads.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type BlockReads = import("./block-reads.ts").BlockReads;
export type CommentsDoc = import("./comments-doc.ts").CommentsDoc;
export type CommentAnchor = import("./comments-doc.ts").CommentAnchor;
export type CommentEndpoint = import("./comments-doc.ts").CommentEndpoint;
export type SelectionAnchor = import("./comments.ts").SelectionAnchor;
export type ResolvedTopNode = { key: string; index: number; start: number; end: number };
export type MoveCommentsState = {
  threads: Record<string, CommentAnchor>;
  rewrites: Map<string, SelectionAnchor>;
  detached: string[];
};
export type MoveTraceEntry = { type: "text"; block_id: string; start: number; end: number };
export type MoveNodesContext = {
  trace?: import("./agent-presence.ts").EditTraceEntry[];
  touched: string[];
  budget?: { inPlace?: number };
  comments?: MoveCommentsState | null;
  reads?: BlockReads;
};

const width = (span: A.Span) => (span.type === "text" ? span.value.length : 1);

/**
 * The comment state a batch of moves reads and updates: a plain copy of
 * each thread's target from `commentsDoc`, the rewrites the moves make, and
 * the threads they cut through.
 */
export function moveComments(
  commentsDoc: A.Doc<CommentsDoc> | CommentsDoc | null | undefined,
): MoveCommentsState {
  const threads: Record<string, CommentAnchor> = {};
  for (const [id, thread] of Object.entries(commentsDoc?.threads ?? {}))
    if (thread?.target) threads[id] = JSON.parse(JSON.stringify(thread.target));
  return { threads, rewrites: new Map(), detached: [] };
}

/**
 * Write `rewrites` (moveComments) into a comments document draft. A thread
 * deleted since the move read it stays deleted.
 */
export function applyCommentRewrites(
  draft: A.Doc<CommentsDoc> | CommentsDoc,
  rewrites: Map<string, SelectionAnchor>,
): { threads_reanchored: number } {
  for (const [id, target] of rewrites)
    if (draft.threads && Object.hasOwn(draft.threads, id) && draft.threads[id])
      draft.threads[id].target = target;
  return { threads_reanchored: rewrites.size };
}

/**
 * The stored spans of block `key` from `start` to `end`. The caller repaired
 * the block's markers, so both ends fall on node markers and no text span
 * crosses them.
 */
function sliceSpans(reads: BlockReads, key: string, start: number, end: number): A.Span[] {
  const slice: A.Span[] = [];
  let at = 0;
  for (const span of reads.spans(key)) {
    const next = at + width(span);
    if (at >= start && next <= end) slice.push(span);
    else if (at < end && next > start)
      throw Error("move_nodes found a node whose text crosses its range");
    at = next;
    if (at >= end) break;
  }
  return slice;
}

function endpoint(doc: A.Doc<PageDoc>, key: string, offset: number): CommentEndpoint {
  const textObjectId = A.getObjectId(doc.blocks[key], "richText") as string;
  return {
    blockId: key,
    textObjectId,
    relativePositionBase64: btoa(A.getCursor(doc, textPath(key), offset)),
  };
}

const MOVE_BUDGET =
  "This batch moves nodes in large sections of the Page too many times. Send fewer move_nodes per request.";

const refuse = (
  message: string,
  code: string = "invalid_move",
): Error & { status: 400; code: string } =>
  Object.assign(Error(message), { status: 400 as const, code });

/**
 * A selection target over `[from, to)` of block `key`: the anchor on the
 * first character, the head on the last.
 */
function selection(doc: A.Doc<PageDoc>, key: string, from: number, to: number): SelectionAnchor {
  const low = doc.blocks[key].richText.charCodeAt(to - 1);
  const head = to - (low >= 0xdc00 && low <= 0xdfff ? 2 : 1);
  return { kind: "selection", anchor: endpoint(doc, key, from), head: endpoint(doc, key, head) };
}

/**
 * Move the nodes `first` through `last` (resolved top-level nodes:
 * `{ key, index, start, end }`) to directly after `anchor` (a resolved
 * top-level node), or to the start of the Page when `op.after_node_id` is
 * null. An omitted after_node_id is refused: for an insert it appends, and a
 * move that guessed would reorder the Page.
 *
 * `comments`, when given, is `{ threads, rewrites, detached }`: `threads`
 * maps thread ids to their current targets and is updated in place, so a
 * later move in the same batch sees an earlier one's rewrites; `rewrites`
 * (a Map) collects each changed target; `detached` collects ids of threads
 * the move cut through.
 *
 * `context.reads` are the batch's reads (model/block-reads.ts); the move
 * leaves fresh reads of the blocks it wrote there.
 */
export function moveNodes(
  doc: A.Doc<PageDoc>,
  op: { after_node_id?: string | null },
  {
    first,
    last,
    anchor,
  }: { first: ResolvedTopNode; last: ResolvedTopNode; anchor: ResolvedTopNode | null },
  context: MoveNodesContext,
) {
  const { trace, touched, budget, comments, reads = blockReads(doc) } = context;
  if (op.after_node_id === undefined)
    throw refuse(
      "move_nodes needs after_node_id: the id of the node the run goes after, or null for the start of the Page",
    );
  const segments = rangeSegments(doc, first, last, reads, "move_nodes", (message) =>
    refuse(message),
  );
  const head = segments[0];
  const holding = anchor && segments.find(({ key }) => key === anchor.key);
  if (anchor && holding && anchor.index >= holding.index && anchor.index <= holding.through)
    throw refuse("after_node_id names a node inside the range move_nodes moves");
  // The run is where it is asked to go when the anchor is the node before
  // it in the Page, which can be the last node of the block before.
  const order = orderedBlockIds(doc);
  const top = order[0];
  if (!anchor && head.key === top && head.index === 0)
    throw refuse("These nodes are already at the start of the Page; nothing to move");
  if (
    anchor &&
    (anchor.key === head.key
      ? anchor.index === head.index - 1
      : head.index === 0 &&
        anchor.key === order[order.indexOf(head.key) - 1] &&
        anchor.end === doc.blocks[anchor.key].richText.length)
  )
    throw refuse("These nodes already follow after_node_id; nothing to move");
  const dst = anchor ? anchor.key : top;
  // Counted before any read, as an insert is: once for each block the run
  // leaves and once for the block it lands in, so twice for a move inside
  // one block. A move reads each about as often as an insert reads its own.
  for (const { key } of segments) spendInPlaceRead(budget, doc, key, MOVE_BUDGET);
  spendInPlaceRead(budget, doc, dst, MOVE_BUDGET);

  // The run as one sequence of stored spans, each segment at `base` in it.
  const pieces = segments.map((segment) => ({
    segment,
    base: 0,
    length: segment.end - segment.start,
    before: reads.tree(segment.key),
    spans: sliceSpans(reads, segment.key, segment.start, segment.end),
  }));
  let length = 0;
  for (const piece of pieces) {
    piece.base = length;
    length += piece.length;
  }
  const spans = pieces.flatMap((piece) => piece.spans);
  const count = segments.reduce((sum, segment) => sum + segment.count, 0);
  // Two lists of one kind that end and open neighbouring blocks read as two
  // lists; in one block they are one.
  if (nativeReadSpans(spans, doc.page_id).nodes.length < count)
    throw refuse(
      "move_nodes would join two lists of the same kind inside this run into one. Move each list to a place of its own, with another kind of node between them.",
      "nodes_would_join",
    );

  // Threads on the run's text: the ones wholly inside one segment move with
  // it; the ones that cross a segment's edge lose part of their text.

  const moving: { id: string; from: number; to: number }[] = [];
  if (comments)
    for (const [id, target] of Object.entries(comments.threads)) {
      if (target?.kind !== "selection") continue;
      const piece = pieces.find(({ segment }) => segment.key === target.anchor?.blockId);
      if (!piece) continue;
      const ctx = selectionContext(doc, target);
      if (ctx?.status !== "attached") continue;
      const { start, end } = piece.segment;
      const from = ctx.start.offsetUtf16;
      const to = ctx.end.offsetUtf16;
      if (from >= start && to <= end)
        moving.push({ id, from: piece.base + from - start, to: piece.base + to - start });
      else if (from < end && to > start) comments.detached.push(id);
    }

  // A block the run empties is never the one it lands in: the anchor is
  // outside the run, and the start of the Page is before it. So it goes,
  // and its whole-block comments, which named exactly the moved text,
  // become selections over that text once it is placed.
  const emptied = new Map<string, (typeof pieces)[number]>();
  for (const piece of pieces) {
    const { segment, before } = piece;
    A.splice(doc, textPath(segment.key), segment.start, piece.length);
    reads.wrote(segment.key);
    if (!doc.blocks[segment.key].richText.length) {
      // The block the run lands in is still there, so this one is removed.
      if (retireEmptied(doc, segment.key, true)) emptied.set(segment.key, piece);
      reads.wrote(segment.key);
      continue;
    }
    if (reads.tree(segment.key).nodes.length < before.nodes.length - segment.count) {
      const name = (index: number) => readKind(before.nodes[index]);
      throw refuse(
        `move_nodes would join the ${name(segment.index - 1)} before these nodes and the ${name(segment.through + 1)} after them into one. Move a node that sits between them too, or delete one of them first.`,
        "nodes_would_join",
      );
    }
  }

  // Where the anchor sits now that the run is gone from its block.

  let target: ResolvedTopNode;
  if (!anchor) target = { key: dst, index: -1, start: 0, end: 0 };
  else if (holding && anchor.index > holding.through) {
    const gone = holding.end - holding.start;
    target = {
      ...anchor,
      index: anchor.index - holding.count,
      start: anchor.start - gone,
      end: anchor.end - gone,
    };
  } else target = anchor;
  const placed = insertInPlace(doc, target, spans, "move_nodes", reads);

  if (comments && emptied.size)
    for (const [id, threadTarget] of Object.entries(comments.threads)) {
      if (threadTarget?.kind !== "block") continue;
      const piece = emptied.get(threadTarget.blockId);
      if (!piece) continue;
      // Past the first marker when text follows it at once (a paragraph, a
      // heading), as a person's selection of the run would start. Any other
      // opening marker stays inside: a rule, an image or a list item is a
      // marker with no text of its own, and the comment named it too.
      const text = doc.blocks[dst].richText;
      const from = placed.start + piece.base;
      const to = from + piece.length;
      const lead =
        text.charCodeAt(from) === 0xfffc && from + 1 < to && text.charCodeAt(from + 1) !== 0xfffc;
      const next = selection(doc, dst, from + (lead ? 1 : 0), to);
      comments.threads[id] = next;
      comments.rewrites.set(id, next);
    }

  if (comments)
    for (const { id, from, to } of moving) {
      const next = selection(doc, dst, placed.start + from, placed.start + to);
      const prev = comments.threads[id];
      if (prev.kind === "selection" && prev.cells) next.cells = true;
      if (prev.kind === "selection" && prev.quote) next.quote = prev.quote;
      comments.threads[id] = next;
      comments.rewrites.set(id, next);
    }

  touched.push(...segments.map(({ key }) => key), dst);
  trace?.push({ type: "text", block_id: dst, start: placed.start, end: placed.end });
  return {
    op: "move_nodes",
    nodes: placed.nodes,
    ...(comments && { comments_moved: moving.length }),
  };
}
