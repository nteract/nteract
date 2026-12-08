// A run of top-level nodes, `node_id` through `through_node_id`, as storage
// holds it.
//
// An agent names a run by its two end nodes and reads the Page as one flow.
// Storage keeps the flow in blocks, each its own Automerge text, so a run is
// one segment per block it reaches: the tail of the first block, every block
// between whole, and the head of the last. delete_node, replace_nodes and
// move_nodes each write the segments one block at a time.
//
// A block that a run empties, when the run reaches another block too, is
// removed (retireEmptied). A block is storage, not content: the run named
// every node it held, and an empty paragraph left in its place would be a
// node the caller never wrote. A run inside one block keeps its block, with
// one empty paragraph, as delete_node always has.
import { orderedBlockIds } from "./order.ts";
import { setRichEmpty } from "./richtext-page.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type BlockReads = import("./block-reads.ts").BlockReads;
export type Doc = import("@automerge/automerge/slim").Doc<PageDoc>;
/** A resolved top-level node (resolveAddress): its block, its index among
 * the block's top-level nodes, and its text range from its marker. */
export type RangeEnd = { key: string; index: number; start: number; end: number };
/** The part of a run that one block holds: nodes `index` through `through`
 * of block `key`, over the text `[start, end)`. `whole` when they are all
 * the block's nodes. */
export type RangeSegment = {
  key: string;
  index: number;
  through: number;
  start: number;
  end: number;
  count: number;
  whole: boolean;
};

/**
 * The segments of the run `first` through `last`, in Page order.
 *
 * `refuse(message, field)` makes the operation's refusal for a run that ends
 * before it starts. Throws `node_not_found` for a run that reaches a block
 * holding nodes this build can't place: it can't name what it would write
 * over.
 *
 * The caller repaired the markers of every block in the run (rangeBlocks),
 * so each block's text opens on a node marker.
 */
export function rangeSegments(
  doc: Doc,
  first: RangeEnd,
  last: RangeEnd,
  reads: BlockReads,
  op: string,
  refuse: (message: string, field: string) => Error,
): RangeSegment[] {
  const reversed = () =>
    refuse(`${op} needs through_node_id at or after node_id in the Page`, "through_node_id");
  const nodeCount = (key: string) => {
    try {
      return reads.nodeIds(key).length;
    } catch {
      throw Object.assign(
        Error(
          `The nodes from node_id through through_node_id include content this version of Pages reads differently from how it's stored, so ${op} can't write across it. Name a shorter run on either side of it.`,
        ),
        { status: 400, code: "node_not_found", editField: "through_node_id" },
      );
    }
  };
  if (first.key === last.key) {
    if (last.index < first.index) throw reversed();
    const count = last.index - first.index + 1;
    return [
      {
        key: first.key,
        index: first.index,
        through: last.index,
        start: first.start,
        end: last.end,
        count,
        whole: count === nodeCount(first.key),
      },
    ];
  }
  const order = orderedBlockIds(doc);
  const from = order.indexOf(first.key);
  const to = order.indexOf(last.key);
  if (from < 0 || to < 0) throw Error("A run's end names a block outside the Page's order");
  if (to < from) throw reversed();
  return order.slice(from, to + 1).map((key, i, keys) => {
    const nodes = nodeCount(key);
    const index = i === 0 ? first.index : 0;
    const through = i === keys.length - 1 ? last.index : nodes - 1;
    return {
      key,
      index,
      through,
      start: i === 0 ? first.start : 0,
      end: i === keys.length - 1 ? last.end : doc.blocks[key].richText.length,
      count: through - index + 1,
      whole: index === 0 && through === nodes - 1,
    };
  });
}

/**
 * The keys of the blocks the run from the node in block `firstKey` through
 * the node in block `lastKey` reaches, in Page order: the batch repairs
 * their markers before any operation runs. Empty for a run that ends before
 * it starts; the operation refuses that.
 */
export function rangeBlocks(
  doc: import("./order.ts").BlocksDoc,
  firstKey: string,
  lastKey: string,
): string[] {
  if (firstKey === lastKey) return [firstKey];
  const order = orderedBlockIds(doc);
  const from = order.indexOf(firstKey);
  const to = order.indexOf(lastKey);
  return from < 0 || to < from ? [] : order.slice(from, to + 1);
}

/**
 * Settle block `key` after a run took every character it held. A run that
 * reached another block removes it, unless it is the Page's only block;
 * any other gets the one empty paragraph a block always holds. Returns
 * whether the block was removed.
 *
 * Removing a block's map entry discards what a peer writes into the block
 * at the same time. A run that stays inside one block keeps the block for
 * that reason. A run across blocks accepts it: it deleted every node the
 * peer could have been writing in.
 */
export function retireEmptied(doc: Doc, key: string, acrossBlocks: boolean): boolean {
  if (acrossBlocks && Object.keys(doc.blocks).length > 1) {
    delete doc.blocks[key];
    return true;
  }
  setRichEmpty(doc, key);
  return false;
}
