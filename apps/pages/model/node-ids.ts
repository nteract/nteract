// Node ids: a stable name for a top-level node in a rich-text block.
//
// A top-level node (a paragraph, heading, list, quote, table, rule or
// dataframe) opens with a block marker: a character in the block's text. A
// node's id is an Automerge cursor at that marker. It survives edits to the
// node's text and marks, insertions before it, and concurrent edits
// elsewhere, because a cursor names the marker character itself, not an
// offset. It stops resolving once the marker is deleted, which is when the
// node is gone (or retyped by a writer that replaces markers).
//
// A list has no marker of its own: its id is the marker of its first item,
// and changes when that item is deleted or moved. A quote has its own
// marker. A Markdown rewrite diffs the block and can replace markers, so it
// can mint new ids.
//
// Every writer opens every node with a marker, the block's first node
// included, so every written node has an id. A paragraph of unmarked text,
// which only a merge leaves (decode in model/wordgard-doc.ts), has none
// (null) until the next host write to its block marks it. Inline embeds
// (images, line breaks) are markers too, but they sit inside a node and
// never open one.
//
// Ids are unique across the document; model/addresses.ts resolves one to
// its block by comparing it with the ids minted from the live document.
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.ts";
import { blockAddresses } from "./node-addresses.ts";

export type NodeIdEntry = { id: A.Cursor | null; at: number | null; end: number };
export type ReadableNodeIdEntry = { id: A.Cursor | null; at: number | null; end?: number };
export type NodeIdTree =
  | {
      nodes: readonly unknown[];
      content?: readonly unknown[];
      source?: { get(node: unknown): number | null | undefined };
    }
  | { nodes?: undefined; content: readonly unknown[]; source?: undefined };

// A cursor is `<counter>@<actor hex>`; Pages accepts actors of up to 64 bytes
// (worker/actor-authorship.mjs), 128 hex characters.
export const MAX_NODE_ID = 192;

/**
 * For each top-level node of rich block `blockId`, in order: `{ id, at,
 * end }`, the cursor at its opening marker, that marker's index in the text
 * and where the node's text ends (the next node's start as the reader draws
 * it, unmarked text included), or `{ id: null, at: null, end }` for a
 * paragraph of unmarked text. Addresses come from the stored spans (model/node-addresses.ts). `tree` is the block's
 * richDoc, when the caller pairs the ids with its nodes; the ids line up with
 * them, or this throws. Also throws when the block holds a node this build
 * can't place where it was stored. `ids` are spanNodeIds of the block's spans
 * when the caller already has them.
 */
export function nodeIds(
  doc: A.Doc<unknown>,
  blockId: string,
  tree?: NodeIdTree | null | undefined,
  ids?: NodeIdEntry[] | null | undefined,
): NodeIdEntry[] {
  const path = textPath(blockId);
  const resolved = ids ?? spanNodeIds(doc, path, A.spans(doc, path));
  // richDoc can read a node through notice text (a dataframe naming another
  // Page's asset), which changes its size but never the number of top-level
  // nodes.
  if (tree && (tree.nodes ? tree.nodes.length : tree.content.length) !== resolved.length)
    throw Error("The stored and readable trees disagree on top-level nodes");
  const source = tree?.source;
  if (
    source &&
    tree?.nodes?.some((node, index) => {
      const at = source.get(node);
      return at != null && at !== resolved[index].at;
    })
  )
    throw Error("The readable nodes do not correspond to the stored markers");
  return resolved;
}

const LIST_NODE_NAMES = new Set(["BulletList", "OrderedList", "TaskList"]);
const LIST_ITEM_MARKERS = new Set(["unordered-list-item", "ordered-list-item", "task-list-item"]);

/**
 * nodeIds for the text at `path`, from `spans` the caller already read
 * from it, with no readable tree to check against.
 */
export function spanNodeIds(
  doc: A.Doc<unknown>,
  path: A.Prop[],
  spans: readonly A.Span[],
): NodeIdEntry[] {
  return addressedNodeIds(doc, path, blockAddresses(spans));
}

/** Resolve cursors against the same revision that supplied the addresses. */
export function addressedNodeIds(
  doc: A.Doc<unknown>,
  path: A.Prop[],
  { nodes, placed, tree, opening }: ReturnType<typeof blockAddresses>,
  cursorAt = (at: number) => A.getCursor(doc, path, at),
): NodeIdEntry[] {
  if (!placed) throw Error("This block holds a node this build can't place");

  const childByWgStart = new Map<number, (typeof tree.content)[number]>();
  let wg = 0;
  for (const child of tree.content) {
    childByWgStart.set(wg, child);
    wg += child.length;
  }
  return nodes.map(({ at, end, wgStart }) => {
    const child = childByWgStart.get(wgStart);
    const isList = child && LIST_NODE_NAMES.has(child.name);
    const marker = at === null ? null : opening.get(at);
    const rawType = marker && typeof marker === "object" ? marker.type : null;
    const markerName =
      typeof rawType === "string" ? rawType : A.isImmutableString(rawType) ? String(rawType) : "";
    // A list whose first item lost its outer item marker gets no top-level id
    // (while preserving `at` for blockAddresses/marker repair) so item 0's
    // inner block marker never aliases the whole list.
    const listWithoutOuter = isList && !LIST_ITEM_MARKERS.has(markerName);
    return {
      id: at === null || listWithoutOuter ? null : cursorAt(at),
      at,
      end,
    };
  });
}

/**
 * nodeIds, or no ids (all null) when the block holds a node this build
 * can't place: a node a newer build wrote inside a table cell, say. richDoc
 * still reads such a block, through text it rewrites, so its positions don't
 * name stored markers and no id is better than a wrong one.
 */
export function readableNodeIds(
  doc: A.Doc<unknown>,
  blockId: string,
  tree: NodeIdTree,
  ids?: () => NodeIdEntry[],
): ReadableNodeIdEntry[] {
  try {
    return nodeIds(doc, blockId, tree, ids?.());
  } catch {
    return Array.from({ length: tree.nodes ? tree.nodes.length : tree.content.length }, () => ({
      id: null,
      at: null,
    }));
  }
}
