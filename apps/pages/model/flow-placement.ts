// Where an insert with no node anchor goes, so a Page stays one flow
// (DIRECTION.md, "One flow per Page"). An omitted after_node_id writes after
// the last top-level node of the last block, and null writes before the
// first node of the first block, with insertInPlace.
//
// The insert falls back to a new block, at the same end of the Page, when
// the edge block can't take it in place, so no insert that made a block
// before is refused now:
// - the Page has no block;
// - the block would pass MAX_PASSAGE_BLOCK_LENGTH, past which passage
//   operations can't search it, or the batch's in-place budget;
// - the block holds content this build reads lossily, or nodes whose ids it
//   can't name;
// - the new content would join a list of the same kind at that edge;
// - for null, the first block opens with unmarked text the batch didn't
//   repair.
// A blank edge block (a new Page's empty paragraph) takes the content in
// place of its paragraphs, and the first of them keeps its id for the new
// content. So a blank block that a later operation names a node in is left
// as it is, and the content goes to a new block: that operation reads the
// node the caller named, never what the batch wrote over it.
import { isBlankBlock, MAX_FLOW_BLOCK_LENGTH as FLOW_BLOCK_LIMIT } from "./richtext-format.ts";
import { nativeReadSpans, readKind } from "./native-read.ts";
import { nodeIds } from "./node-ids.ts";
import { orderedBlockIds } from "./order.ts";
import { MAX_PASSAGE_BLOCK_LENGTH } from "./replace-match.ts";
import { MAX_BATCH_IN_PLACE_UNITS } from "./insert-in-place.ts";

export type FlowEdge = "start" | "end";
export type PageBlock = import("../types/pages.d.ts").PageBlock;
export type FlowBlock = import("./order.ts").OrderedBlock & Pick<PageBlock, "richText">;
export type FlowDoc = import("@automerge/automerge/slim").Doc<{
  page_id?: string;
  blocks: Record<string, FlowBlock>;
}>;
export type WordgardNode = import("./native-read.ts").WordgardNode;
export type BatchReads = {
  decoded(key: string): { lossy: boolean };
  tree(key: string): {
    nodes: readonly WordgardNode[];
    source?:
      | WeakMap<WordgardNode, number | null>
      | { get(node: unknown): number | null | undefined };
  };
  addresses(key: string): { nodes: readonly { at: number | null; start: number; end: number }[] };
  nodeIds(key: string): import("./node-ids.ts").NodeIdEntry[];
};
export type FlowAnchor =
  | { kind: "node"; key: string; index: number; start: number; end: number }
  | { blank: true; key: string };

const LISTS = new Set(["bullet-list", "ordered-list", "task-list"]);

/** Soft ceiling (UTF-16 units) for appending into an existing edge block.
 * Past this size, an unanchored append starts a new storage block so per-block
 * Automerge span reads, editor writes, and passage guards stay bounded while
 * leaving existing nodes and comment anchors untouched (DIRECTION.md). */
export const MAX_FLOW_BLOCK_LENGTH = Math.min(FLOW_BLOCK_LIMIT, MAX_PASSAGE_BLOCK_LENGTH);

const width = (span: import("@automerge/automerge/slim").Span) =>
  span.type === "text" ? span.value.length : 1;

/**
 * "end" for an omitted after_node_id, "start" for null, or undefined for
 * an insert that names its place.
 */
export function flowEdge(op: { after_node_id?: unknown }): FlowEdge | undefined {
  if (op.after_node_id === undefined) return "end";
  if (op.after_node_id === null) return "start";
  return undefined;
}

/**
 * The block an insert with no node anchor writes into, before any
 * operation runs, so the batch repairs its markers: the last block for an
 * omitted after_node_id, the first for null.
 */
export function flowBlock(
  doc: import("./order.ts").BlocksDoc | null | undefined,
  op: { after_node_id?: unknown },
): string | undefined {
  const edge = flowEdge(op);
  if (!edge) return undefined;
  const keys = orderedBlockIds(doc);
  return edge === "end" ? keys.at(-1) : keys[0];
}

/**
 * Where `spans` (an encoded document) go for insert `op` with no node
 * anchor, at `edge` of the Page: `{ kind: "node", key, index, start, end }`
 * for insertInPlace (index -1 before the block's first node), `{ blank:
 * true, key }` for a blank edge block, or null for a new block.
 * `lastNodeUse` records the final operation naming a node, row, item or
 * image in each block.
 */
export function flowAnchor(
  doc: FlowDoc,
  spans: readonly import("@automerge/automerge/slim").Span[],
  edge: FlowEdge,
  {
    budget,
    reads,
    lastNodeUse,
    operationIndex,
  }: {
    budget?: { inPlace?: number };
    reads: BatchReads;
    lastNodeUse: ReadonlyMap<string, number>;
    operationIndex: number;
  },
): FlowAnchor | null {
  const keys = orderedBlockIds(doc);
  const key = edge === "end" ? keys.at(-1) : keys[0];
  if (key === undefined) return null;
  const block = doc.blocks[key];
  if (isBlankBlock(block))
    return (lastNodeUse.get(key) ?? -1) > operationIndex ? null : { blank: true, key };
  const length = block.richText.length;
  const adding = spans.reduce((sum, span) => sum + width(span), 0);
  if (length + adding > MAX_FLOW_BLOCK_LENGTH) return null;
  if ((budget?.inPlace ?? 0) + length > MAX_BATCH_IN_PLACE_UNITS) return null;
  let tree, nodes;
  try {
    if (reads.decoded(key).lossy) return null;
    tree = reads.tree(key);
    nodes = reads.addresses(key).nodes;
    const ids = nodeIds(
      doc,
      key,
      tree as unknown as import("./node-ids.ts").NodeIdTree,
      reads.nodeIds(key),
    );
    if (!ids.length || ids.some(({ id }) => id === null)) return null;
  } catch {
    return null;
  }
  if (!nodes.length || nodes.length !== tree.nodes.length) return null;
  const added = nativeReadSpans(spans, doc.page_id).nodes;
  if (!added.length) return null;
  const outer = readKind(edge === "end" ? tree.nodes[tree.nodes.length - 1] : tree.nodes[0]);
  const inner = readKind(edge === "end" ? added[0] : added[added.length - 1]);
  if (outer !== undefined && LISTS.has(outer) && outer === inner) return null;
  // Unmarked text before the first marker would read as part of the last
  // new node. The batch repairs the edge block it sees before any operation
  // runs; one that became the edge later in the batch may not be repaired.
  if (edge === "start") {
    if (nodes[0].at === null) return null;
    return { kind: "node", key, index: -1, start: 0, end: 0 };
  }
  const last = nodes[nodes.length - 1];
  return { kind: "node", key, index: nodes.length - 1, start: last.start, end: last.end };
}
