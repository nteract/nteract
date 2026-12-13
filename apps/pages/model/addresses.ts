// Addresses: one id for anything an agent names in a Page.
//
// An address is the id of the Automerge op that made the thing,
// `<counter>@<actor hex>`:
//
// - a top-level node: the cursor on its opening marker (node-ids.ts)
// - an image: the cursor on its embed (image-ids.ts)
// - a table row or list item: the cursor on its opening marker
//
// Op ids are unique across the whole document, so one id names one thing
// and its block, with no block key beside it. A character never moves
// between text objects, so a node or image stays in the block it was made
// in until it is deleted.
//
// A caller's id never reaches Automerge. getCursorPosition throws on a
// cursor from another text object, and answers with a position for a
// deleted marker without saying it is gone. Ids resolve by string
// comparison against the ids minted from the live document.
//
// A paragraph of unmarked text has no address. A block holding a node this
// build can't place has its images' addresses, and none for its nodes
// (node-ids.ts readableNodeIds).
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.ts";
import { orderedBlockIds } from "./order.ts";
import { spanNodeIds } from "./node-ids.ts";
import { spanImageIds } from "./image-ids.ts";
import { blockAddresses } from "./node-addresses.ts";
import { tableRowsInBlock } from "./table-rows.ts";
import { listItemsInBlock } from "./list-items.ts";
import { nativeRead, readKind } from "./native-read.ts";
import { refused } from "./edit-refusals.ts";
import { ADDRESS_PATTERN, MAX_ADDRESS } from "./address-shape.ts";

import type { PageDoc } from "../types/pages.d.ts";
import type { BlockReads } from "./block-reads.ts";

import type { NodeIdEntry } from "./node-ids.ts";
import type { ListItemInfo } from "./list-items.ts";
import type { TableRowInfo } from "./table-rows.ts";

type Entry =
  | { kind: "node"; index: number }
  | { kind: "image"; index: number; at: number }
  | ({ kind: "table-row"; tableId: string | null } & Pick<
      TableRowInfo,
      "tableIndex" | "rowIndex" | "start" | "end" | "at"
    >)
  | ({ kind: "list-item"; listId: string | null } & Omit<ListItemInfo, "id">);
type AddressIndex = ReturnType<typeof addressIndex>;
export { ADDRESS_PATTERN, MAX_ADDRESS };

/** The top-level node of block `key` that holds UTF-16 `offset` of the
 * block's text (the first addressable node when omitted): its id, null for
 * a paragraph of unmarked text, and `start`, the block offset its range
 * opens at. An offset at or past the block's end names the last node. Null
 * when the block is gone or holds a node this build can't place.
 *
 * This is how the host turns a position it keeps by block, such as a
 * comment anchor or a presence cursor, into what an agent reads: the node's
 * id and `offset - start`, the offset from the node's opening marker. */
export function nodeAt(
  doc: A.Doc<PageDoc> | PageDoc,
  key: string,
  offset?: number,
  reads?: BlockReads,
): { id: string | null; start: number } | null {
  if (
    !key ||
    !Object.hasOwn(doc.blocks ?? {}, key) ||
    typeof doc.blocks[key]?.richText !== "string"
  )
    return null;
  try {
    const path = textPath(key);
    const spans = reads ? reads.spans(key) : A.spans(doc, path);
    const nodes = reads ? reads.nodeIds(key) : spanNodeIds(doc, path, spans);
    let index =
      offset === undefined
        ? nodes.findIndex((entry) => entry.id !== null)
        : nodes.findIndex((entry) => offset < entry.end);
    if (index < 0 && offset !== undefined) index = nodes.length - 1;
    if (index < 0) return null;
    // A marked node opens at its marker; unmarked text opens where the node
    // before it ends.
    const { id, at } = nodes[index];
    return { id, start: at ?? (index ? nodes[index - 1].end : 0) };
  } catch {
    return null;
  }
}

/** The id of the top-level node `nodeAt` finds, or null. */
export function nodeAddressAt(
  doc: A.Doc<PageDoc> | PageDoc,
  key: string,
  offset?: number,
  reads?: BlockReads,
): string | null {
  return nodeAt(doc, key, offset, reads)?.id ?? null;
}

/** The node and image addresses in block `key`: `{ nodes, byId }`, `nodes`
 * as nodeIds gives them (none for a block with a node this build can't
 * place), and `byId` each address's entry. Never throws for content a merge
 * or a newer build left. `reads`, when given, are a batch's reads
 * (model/block-reads.ts). */
function indexBlock(doc: A.Doc<PageDoc>, key: string, reads?: BlockReads) {
  const path = textPath(key);
  const spans = reads ? reads.spans(key) : A.spans(doc, path);
  let nodes: NodeIdEntry[];
  try {
    nodes = reads ? reads.nodeIds(key) : spanNodeIds(doc, path, spans);
  } catch {
    nodes = [];
  }
  const byId = new Map<string, Entry>();
  for (const [index, { id }] of nodes.entries())
    if (id !== null) byId.set(id, { kind: "node", index });
  if (nodes.length) {
    try {
      const addresses = reads ? reads.addresses(key) : blockAddresses(spans);
      const { rows } = tableRowsInBlock(doc, key, addresses);
      for (const row of rows) {
        if (row.id !== null && !byId.has(row.id)) {
          byId.set(row.id, {
            kind: "table-row",
            tableIndex: row.tableIndex,
            rowIndex: row.rowIndex,
            tableId: nodes[row.tableIndex]?.id ?? null,
            start: row.start,
            end: row.end,
            at: row.at,
          });
        }
      }
      const { items } = listItemsInBlock(doc, key, addresses);
      for (const item of items) {
        if (item.id !== null && !byId.has(item.id)) {
          byId.set(item.id, {
            kind: "list-item",
            listIndex: item.listIndex,
            itemIndex: item.itemIndex,
            listId: nodes[item.listIndex]?.id ?? null,
            listKind: item.listKind,
            start: item.start,
            end: item.end,
            at: item.at,
            outerAt: item.outerAt,
          });
        }
      }
    } catch {
      // Unreadable or unplaced blocks carry no child addresses.
    }
  }
  for (const { id, at, index } of spanImageIds(doc, path, spans))
    byId.set(id, { kind: "image", at, index });
  return { nodes, byId, imagesDirty: false };
}

function shiftBlockIndex(
  indexed: ReturnType<typeof indexBlock>,
  at: number,
  remove: number,
  insert: string,
): void {
  indexed.imagesDirty = true;
  const delta = insert.length - remove;
  if (!delta) return;
  const spliceEnd = at + remove;
  let prevOriginalEnd = 0;
  for (let i = 0; i < indexed.nodes.length; i++) {
    const node = indexed.nodes[i];
    const origStart = node.at ?? prevOriginalEnd;
    const origEnd = node.end;
    prevOriginalEnd = origEnd;
    if (node.at !== null && node.at >= spliceEnd) node.at += delta;
    if (spliceEnd <= origStart) node.end += delta;
    else if (at <= origEnd) node.end += delta;
  }
  for (const entry of indexed.byId.values()) {
    if (entry.kind === "table-row" || entry.kind === "list-item") {
      if (entry.at !== null && entry.at >= spliceEnd) entry.at += delta;
      if (entry.kind === "list-item" && entry.outerAt !== null && entry.outerAt >= spliceEnd)
        entry.outerAt += delta;
      if (spliceEnd <= entry.start) {
        entry.start += delta;
        entry.end += delta;
      } else if (at <= entry.end) {
        entry.end += delta;
      }
    }
  }
}

function refreshBlockImages(
  doc: A.Doc<PageDoc>,
  key: string,
  entry: ReturnType<typeof indexBlock>,
  reads?: BlockReads,
): void {
  for (const [id, item] of entry.byId) if (item.kind === "image") entry.byId.delete(id);
  const path = textPath(key);
  const spans = reads ? reads.spans(key) : A.spans(doc, path);
  for (const { id, at, index } of spanImageIds(doc, path, spans))
    entry.byId.set(id, { kind: "image", at, index });
  entry.imagesDirty = false;
}

/** A lookup from address to the thing it names, over one captured document
 * or a draft inside `A.change`. It reads lazily: each block's node and
 * image addresses in document order, once per block, only as far as the
 * address it is looking for.
 *
 * Inside an edit_page batch, `reads` are the batch's block reads
 * (model/block-reads.ts): mark-only writes and visible-text splices keep the
 * block's node, row and list-item addresses in place without re-reading
 * `A.spans`, refreshing image span indexes only if an image address is looked
 * up. Any other write forgets the block automatically through `reads`. */
export function addressIndex(doc: A.Doc<PageDoc>, reads?: BlockReads) {
  let order: string[] | null = null;
  const indexed = new Map<string, ReturnType<typeof indexBlock>>();
  const forget = (key: string) => {
    indexed.delete(key);
    order = null;
  };
  reads?.observe({
    onForget: forget,
    onMarked(key) {
      const block = indexed.get(key);
      if (block) block.imagesDirty = true;
    },
    onSpliced(key, at, remove, insert) {
      const block = indexed.get(key);
      if (block) shiftBlockIndex(block, at, remove, insert);
    },
  });
  return {
    /** The node or image `address` names, as `{ key, entry, nodes }`, or
     * undefined. */
    find(address: string) {
      order ??= orderedBlockIds(doc);
      for (const key of order) {
        if (!indexed.has(key)) indexed.set(key, indexBlock(doc, key, reads));
        const block = indexed.get(key)!;
        // Marks and text splices never create or delete images; they only
        // shift an existing image's span index. Refresh only when an image
        // address in this block is actually looked up.
        let entry = block.byId.get(address);
        if (block.imagesDirty && entry?.kind === "image") {
          refreshBlockImages(doc, key, block, reads);
          entry = block.byId.get(address);
        }
        if (entry) return { key, entry, nodes: block.nodes };
      }
      return undefined;
    },
    /** Whether block `key`'s node and image addresses are read. */
    isIndexed(key: string) {
      return indexed.has(key);
    },
    /** Drop what the index read from block `key`, and the block order. */
    forget,
  };
}

/** The addresses of block `key`'s top-level nodes, in order: null for a
 * paragraph of unmarked text, and for every node of a block holding one this
 * build can't place. */
export function nodeAddresses(doc: A.Doc<PageDoc>, key: string) {
  const path = textPath(key);
  const spans = A.spans(doc, path);
  try {
    return spanNodeIds(doc, path, spans).map(({ id }) => id);
  } catch {
    return blockAddresses(spans).nodes.map(() => null);
  }
}

const notFound = (message: string, field: string) =>
  Object.assign(Error(message), { code: "node_not_found", editField: field });

/** What kind of thing `address` names in `index`'s document, and the key
 * of its block: `{ kind, key }`, without a node's range or an image's
 * offset. Throws as resolveAddress does; a refusal names `field`, the
 * argument that held the address. */
export function addressKind(index: AddressIndex, address: unknown, field = "node_id") {
  if (typeof address !== "string" || address.length > MAX_ADDRESS || !ADDRESS_PATTERN.test(address))
    throw refused(
      "address_malformed",
      `${field} must be an id from read_page: <counter>@<actor hex>, up to ${MAX_ADDRESS} characters`,
      field,
    );
  const found = index.find(address);
  if (!found)
    throw notFound(
      `${field} doesn't name a node or image in this Page: it was deleted, or it is not an id read_page gave. Read the Page again for current ids.`,
      field,
    );
  return { kind: found.entry.kind, key: found.key, found };
}

/** What `address` names in `index`'s document:
 * `{ kind: "node", key, index, start, end }` with the node's index among its
 * block's top-level nodes and its text range, from its marker to where the
 * reader ends it (the next node's start, unmarked text included), or
 * `{ kind: "image", key, at, index }` with the embed's offset and span
 * index. Throws `node_not_found` when the address names nothing live, and
 * a plain Error when it isn't an address. */
export function resolveAddress(index: AddressIndex, address: unknown, field?: string) {
  const { key, found } = addressKind(index, address, field);
  const { entry, nodes } = found;
  if (entry.kind === "image") return { kind: entry.kind, key, at: entry.at, index: entry.index };
  if (entry.kind === "table-row")
    return {
      kind: entry.kind,
      key,
      tableIndex: entry.tableIndex,
      rowIndex: entry.rowIndex,
      tableId: entry.tableId,
      start: entry.start,
      end: entry.end,
    };
  if (entry.kind === "list-item")
    return {
      kind: entry.kind,
      key,
      listIndex: entry.listIndex,
      itemIndex: entry.itemIndex,
      listId: entry.listId,
      listKind: entry.listKind,
      start: entry.start,
      end: entry.end,
      outerAt: entry.outerAt,
    };
  const { at: start, end } = nodes[entry.index];
  return { kind: entry.kind, key, index: entry.index, start: start!, end };
}

// What each kind of address is for, in a wrong_address_kind refusal.
const KIND_USES = {
  node: "delete_node removes it, replace_nodes rewrites it, move_nodes moves it, and an insert's after_node_id puts new content after it",
  image: "set_image changes it; to insert after it, name the node that holds it",
  "table-row":
    "replace_match, format_match, delete_node, and insert_markdown's after_node_id take it",
  "list-item":
    "replace_match, format_match, set_node, delete_node, and insert_markdown's after_node_id take it",
};
const WANTED = {
  node: "a node's id from the outline",
  image: "an image's id from summary.images",
  "table-row": "a table row's id from a table's rows field",
  "list-item": "a list item's id from a list's items field",
};

/** What `resolved` (resolveAddress) names, as a refusal says it: "an image",
 * "a table row", "a list item", or the node's type with its article. */
function addressLabel(doc: A.Doc<PageDoc>, resolved: ReturnType<typeof resolveAddress>) {
  if (resolved.kind === "table-row") return "a table row";
  if (resolved.kind === "list-item") return "a list item";
  if (resolved.kind === "image") return "an image";
  let type = "node";
  try {
    type =
      readKind(nativeRead(doc.blocks[resolved.key], doc.page_id).nodes[resolved.index]) ?? type;
  } catch {
    // The label is advisory; the refusal stands without it.
  }
  return `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`;
}

/** resolveAddress for field `field` of operation `op`, which takes the
 * address `kinds` listed. Any other kind is refused with 400
 * `wrong_address_kind`, naming what the id names and what takes it. */
export function resolveAddressFor<K extends keyof typeof KIND_USES>(
  index: AddressIndex,
  doc: A.Doc<PageDoc>,
  address: unknown,
  { op, field, kinds }: { op: string; field: string; kinds: readonly K[] },
) {
  const resolved = resolveAddress(index, address, field);
  if (kinds.some((kind) => kind === resolved.kind))
    return resolved as Extract<typeof resolved, { kind: K }>;
  throw Object.assign(
    Error(
      `This id names ${addressLabel(doc, resolved)}; ${KIND_USES[resolved.kind]}. ${op} takes ${kinds
        .map((kind) => WANTED[kind])
        .join(", or ")} as ${field}.`,
    ),
    { status: 400, code: "wrong_address_kind", editField: field },
  );
}
