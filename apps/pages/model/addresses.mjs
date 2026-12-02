// Addresses: one id for anything an agent names in a Page.
//
// An address is the id of the Automerge op that made the thing,
// `<counter>@<actor hex>`:
//
// - a block: its map object, `A.getObjectId(doc.blocks[key])`
// - a top-level node: the cursor on its opening marker (node-ids.mjs)
// - an image: the cursor on its embed (image-ids.mjs)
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
// build can't place has its block's address and its images', and none for
// its nodes (node-ids.mjs readableNodeIds).
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.mjs";
import { orderedBlockIds } from "./order.mjs";
import { spanNodeIds } from "./node-ids.mjs";
import { spanImageIds } from "./image-ids.mjs";
import { blockAddresses } from "./node-addresses.mjs";
import { tableRowsInBlock } from "./table-rows.mjs";
import { listItemsInBlock } from "./list-items.mjs";
import { nativeRead, readKind } from "./native-read.mjs";
import { refused } from "./edit-refusals.mjs";
import { ADDRESS_PATTERN, MAX_ADDRESS } from "./address-shape.mjs";

export { ADDRESS_PATTERN, MAX_ADDRESS };

/** The address of block `key`: the id of its map object. */
export function blockAddress(doc, key) {
  return A.getObjectId(doc.blocks[key]);
}

/** The node and image addresses in block `key`: `{ nodes, byId }`, `nodes`
 * as nodeIds gives them (none for a block with a node this build can't
 * place), and `byId` each address's entry. Never throws for content a merge
 * or a newer build left. `reads`, when given, are a batch's reads
 * (model/block-reads.mjs). */
function indexBlock(doc, key, reads) {
  const path = textPath(key);
  const spans = reads ? reads.spans(key) : A.spans(doc, path);
  let nodes;
  try {
    nodes = reads ? reads.nodeIds(key) : spanNodeIds(doc, path, spans);
  } catch {
    nodes = [];
  }
  const byId = new Map();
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
  return { nodes, byId };
}

/** A lookup from address to the thing it names, over one captured document
 * or a draft inside `A.change`. It reads lazily: every block's address on
 * the first lookup, then each block's node and image addresses in document
 * order, once per block, only as far as the address it is looking for.
 *
 * After a write to block `key` (or one that adds, deletes or moves it)
 * inside the same change, call `forget(key)` before the next lookup. Inside
 * an edit_page batch, `reads` are the batch's block reads
 * (model/block-reads.mjs), so a block the batch already read isn't read
 * again. */
export function addressIndex(doc, reads) {
  let blocks = null;
  const indexed = new Map();
  return {
    /** The key of the block `address` names, or undefined. */
    block(address) {
      if (!blocks) {
        blocks = { order: orderedBlockIds(doc), keys: new Map() };
        for (const key of blocks.order) {
          const id = blockAddress(doc, key);
          if (id) blocks.keys.set(id, key);
        }
      }
      return blocks.keys.get(address);
    },
    /** The node or image `address` names, as `{ key, entry, nodes }`, or
     * undefined. */
    find(address) {
      this.block(address);
      for (const key of blocks.order) {
        if (!indexed.has(key)) indexed.set(key, indexBlock(doc, key, reads));
        const { byId, nodes } = indexed.get(key);
        const entry = byId.get(address);
        if (entry) return { key, entry, nodes };
      }
    },
    /** Whether block `key`'s node and image addresses are read. */
    isIndexed(key) {
      return indexed.has(key);
    },
    /** Drop what the index read from block `key`, and the block list. */
    forget(key) {
      indexed.delete(key);
      blocks = null;
    },
  };
}

/** The addresses of block `key`'s top-level nodes, in order: null for a
 * paragraph of unmarked text, and for every node of a block holding one this
 * build can't place. */
export function nodeAddresses(doc, key) {
  const path = textPath(key);
  const spans = A.spans(doc, path);
  try {
    return spanNodeIds(doc, path, spans).map(({ id }) => id);
  } catch {
    return blockAddresses(spans).nodes.map(() => null);
  }
}

const notFound = (message, field) =>
  Object.assign(Error(message), { code: "node_not_found", editField: field });

/** What kind of thing `address` names in `index`'s document, and the key
 * of its block: `{ kind, key }`, without a node's range or an image's
 * offset. Throws as resolveAddress does; a refusal names `field`, the
 * argument that held the address. */
export function addressKind(index, address, field = "node_id") {
  if (typeof address !== "string" || address.length > MAX_ADDRESS || !ADDRESS_PATTERN.test(address))
    throw refused(
      "address_malformed",
      `${field} must be an id from read_page: <counter>@<actor hex>, up to ${MAX_ADDRESS} characters`,
      field,
    );
  const key = index.block(address);
  if (key !== undefined) return { kind: "block", key };
  const found = index.find(address);
  if (!found)
    throw notFound(
      `${field} doesn't name a block, node or image in this Page: it was deleted, or it is not an id read_page gave. Read the Page again for current ids. A node read_page reports with node_id null is reached through its block's id.`,
      field,
    );
  return { kind: found.entry.kind, key: found.key, found };
}

/** What `address` names in `index`'s document: `{ kind: "block", key }`,
 * `{ kind: "node", key, index, start, end }` with the node's index among its
 * block's top-level nodes and its text range, from its marker to where the
 * reader ends it (the next node's start, unmarked text included), or
 * `{ kind: "image", key, at, index }` with the embed's offset and span
 * index. Throws `node_not_found` when the address names nothing live, and
 * a plain Error when it isn't an address. */
export function resolveAddress(index, address, field) {
  const { kind, key, found } = addressKind(index, address, field);
  if (kind === "block") return { kind, key };
  const { entry, nodes } = found;
  if (kind === "image") return { kind, key, at: entry.at, index: entry.index };
  if (kind === "table-row")
    return {
      kind,
      key,
      tableIndex: entry.tableIndex,
      rowIndex: entry.rowIndex,
      tableId: entry.tableId,
      start: entry.start,
      end: entry.end,
    };
  if (kind === "list-item")
    return {
      kind,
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
  return { kind, key, index: entry.index, start, end };
}

// What each kind of address is for, in a wrong_address_kind refusal.
const KIND_USES = {
  block: "replace_match, format_match, set_node, and an insert's after_node_id take it",
  node: "delete_node removes it, replace_nodes rewrites it, move_nodes moves it, and an insert's after_node_id puts new content after it",
  image: "set_image changes it; to insert after it, name the node that holds it",
  "table-row":
    "replace_match, format_match, delete_node, and insert_markdown's after_node_id take it",
  "list-item":
    "replace_match, format_match, set_node, delete_node, and insert_markdown's after_node_id take it",
};
const WANTED = {
  block: "a block's id: the block field of the block's first outline entry",
  node: "a node's id from the outline",
  image: "an image's id from summary.images",
  "table-row": "a table row's id from a table's rows field",
  "list-item": "a list item's id from a list's items field",
};

/** What `resolved` (resolveAddress) names, as a refusal says it: "a block",
 * "an image", "a table row", "a list item", or the node's type with its article. */
function addressLabel(doc, resolved) {
  if (resolved.kind === "table-row") return "a table row";
  if (resolved.kind === "list-item") return "a list item";
  if (resolved.kind !== "node") return `${resolved.kind === "image" ? "an" : "a"} ${resolved.kind}`;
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
export function resolveAddressFor(index, doc, address, { op, field, kinds }) {
  const resolved = resolveAddress(index, address, field);
  if (kinds.includes(resolved.kind)) return resolved;
  throw Object.assign(
    Error(
      `This id names ${addressLabel(doc, resolved)}; ${KIND_USES[resolved.kind]}. ${op} takes ${kinds
        .map((kind) => WANTED[kind])
        .join(", or ")} as ${field}.`,
    ),
    { status: 400, code: "wrong_address_kind", editField: field },
  );
}
