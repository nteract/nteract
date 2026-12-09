// How a Page document is split into storage blocks. Counts only: no text,
// titles or node ids leave this module.
import type * as A from "@automerge/automerge";
import type { PageDoc } from "../types/pages.d.ts";
import { nodeAddresses } from "./addresses.ts";
import { orderedBlockIds } from "./order.ts";
import { isBlankBlock } from "./richtext-format.ts";

export type BlockReport = {
  blocks: number;
  /** Top-level node count of each block, in flow order. */
  nodes_per_block: number[];
  /** Blocks whose only content is an empty paragraph. */
  blank_blocks: number;
  /** More than one block, and every block holds exactly one top-level node. */
  one_node_per_block: boolean;
};

export function blockReport(doc: A.Doc<PageDoc>): BlockReport {
  const ids = orderedBlockIds(doc);
  const nodes = ids.map((id) => nodeAddresses(doc, id).length);
  return {
    blocks: ids.length,
    nodes_per_block: nodes,
    blank_blocks: ids.filter((id) => isBlankBlock(doc.blocks[id] as A.Doc<{ richText: string }>))
      .length,
    one_node_per_block: ids.length > 1 && nodes.every((n) => n === 1),
  };
}
