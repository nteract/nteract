// @ts-check
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.mjs";
import { readKind } from "./native-read.mjs";
import { blockAddresses } from "./node-addresses.mjs";
import { markdownSpans, setRichEmpty } from "./richtext-page.mjs";
import { markExpand } from "./marks.mjs";
import { stampSpans } from "./schema-features.mjs";
import { newerContent } from "./richtext-spans.mjs";
import { spendInPlaceRead } from "./insert-in-place.mjs";
import { refused } from "./edit-refusals.mjs";
import { blockReads } from "./block-reads.mjs";

const width = (/** @type {{ type: string; value: any }} */ span) =>
  span.type === "text" ? span.value.length : 1;

/**
 * @typedef {"bullet-list" | "ordered-list" | "task-list"} ListKind
 *
 * @typedef {{
 *   id: string | null;
 *   at: number | null;
 *   outerAt: number | null;
 *   start: number;
 *   end: number;
 *   listIndex: number;
 *   itemIndex: number;
 *   listKind: ListKind;
 * }} ListItemInfo
 */

/** @param {any} node @returns {ListKind | null} */
function listKindOf(node) {
  if (!node) return null;
  const kind = readKind(node);
  if (kind === "bullet-list" || kind === "ordered-list" || kind === "task-list") return kind;
  return null;
}

/**
 * Extract top-level list items from a block's `blockAddresses`.
 *
 * A list has no outer container marker in Automerge (`node-ids.mjs`), so its
 * top-level `node_id` is item 0's outer `*-list-item` marker. Each item's own
 * `node_id` therefore anchors on its inner first-child block marker (typically
 * `[paragraph]`), which never collides with `list.node_id` and survives even
 * when item 0 is deleted and item 1 becomes the new first item.
 * @param {any} doc
 * @param {string} blockId
 * @param {any} [addresses]
 * @returns {{ items: ListItemInfo[]; byList: Map<number, ListItemInfo[]> }}
 */
export function listItemsInBlock(doc, blockId, addresses) {
  const path = textPath(blockId);
  const addr = addresses ?? blockAddresses(A.spans(doc, path));
  /** @type {ListItemInfo[]} */
  const items = [];
  /** @type {Map<number, ListItemInfo[]>} */
  const byList = new Map();
  if (!addr.placed) return { items, byList };

  /** @type {Map<number, any>} */
  const childByWgStart = new Map();
  let wg = 0;
  for (const child of addr.tree.content) {
    childByWgStart.set(wg, child);
    wg += child.length;
  }

  for (let listIndex = 0; listIndex < addr.nodes.length; listIndex++) {
    const nodeEntry = addr.nodes[listIndex];
    const list = childByWgStart.get(nodeEntry.wgStart);
    const listKind = listKindOf(list);
    if (!listKind) continue;
    /** @type {ListItemInfo[]} */
    const listItems = [];
    let itemWg = nodeEntry.wgStart + 1;
    for (let itemIndex = 0; itemIndex < list.content.length; itemIndex++) {
      const item = list.content[itemIndex];
      const is = addr.map.wgToAm[itemWg];
      const ie = addr.map.wgToAm[itemWg + item.length];
      const hasOuter = addr.map.wgToAm[itemWg + 1] > is && addr.opening.has(is);
      const innerStart = addr.map.wgToAm[itemWg + 1];
      const hasInner =
        item.content.length > 0 &&
        (hasOuter ? innerStart > is : innerStart === is) &&
        innerStart < ie &&
        addr.opening.has(innerStart);
      const at = hasInner ? innerStart : null;
      const id = at === null ? null : A.getCursor(doc, path, at);
      /** @type {ListItemInfo} */
      const info = {
        id,
        at,
        outerAt: hasOuter ? is : null,
        start: is,
        end: ie,
        listIndex,
        itemIndex,
        listKind,
      };
      listItems.push(info);
      items.push(info);
      itemWg += item.length;
    }
    byList.set(listIndex, listItems);
  }
  return { items, byList };
}

/**
 * Parse `markdown` as one or more list items matching `expectedKind` (bullet,
 * ordered, or task list), returning Automerge spans ready to splice inside the
 * list. Refuses non-list Markdown, multi-block Markdown, or mismatched list
 * kinds with 400 `invalid_edit_selector` (`field_invalid`).
 * @param {string} markdown
 * @param {ListKind} expectedKind
 */
export function parseInsertedListItems(markdown, expectedKind) {
  if (typeof markdown !== "string" || !markdown.trim())
    throw refused(
      "field_invalid",
      `insert_markdown after a ${expectedKind} item requires one or more ${expectedKind} items`,
      "markdown",
    );
  const spans = markdownSpans(markdown);
  const parsed = blockAddresses(spans);
  if (!parsed.placed || parsed.tree.content.length !== 1)
    throw refused(
      "field_invalid",
      `insert_markdown after a ${expectedKind} item takes ${expectedKind} item(s) only`,
      "markdown",
    );
  const only = /** @type {any} */ (parsed.tree.content[0]);
  const parsedKind = listKindOf(only);
  if (parsedKind !== expectedKind)
    throw refused(
      "field_invalid",
      `insert_markdown after a ${expectedKind} item requires ${expectedKind} item(s), not ${parsedKind ?? "other Markdown"}`,
      "markdown",
    );
  return { spans, itemCount: only.content.length };
}

/**
 * Insert one or more list items directly after `anchor` (`list-item` target)
 * inside `anchor.key`, bypassing `nodes_would_join` and preserving every
 * untouched item's `node_id` (and the list's `node_id`).
 * @param {any} doc
 * @param {{ key: string; listIndex: number; itemIndex: number; listKind: ListKind; end: number }} anchor
 * @param {string} markdown
 * @param {{ trace?: any[]; touched?: string[]; budget?: any; reads?: any }} [context]
 */
export function insertListItems(doc, anchor, markdown, { trace, touched, budget, reads } = {}) {
  const key = anchor.key;
  const r = reads ?? blockReads(doc);
  spendInPlaceRead(budget, doc, key);
  const decoded = r.decoded(key);
  if (decoded.lossy && decoded.newer)
    throw newerContent(
      "This block holds content from a newer version of Pages that this version can't read, so insert_markdown can't write inside it.",
    );

  const beforeAddresses = r.addresses(key);
  const beforeItems = listItemsInBlock(doc, key, beforeAddresses).byList.get(anchor.listIndex);
  if (!beforeItems?.length || !beforeItems[anchor.itemIndex])
    throw Object.assign(Error("List item not found"), {
      code: "node_not_found",
      editField: "after_node_id",
    });

  const beforeIds = beforeItems.map((item) => item.id);
  const { spans, itemCount } = parseInsertedListItems(markdown, anchor.listKind);

  const path = textPath(key);
  const start = beforeItems[anchor.itemIndex].end;
  let at = start;
  /** @type {Array<{ at: number; length: number; marks: Record<string, any> }>} */
  const runs = [];
  for (const span of spans) {
    if (span.type === "block") A.splitBlock(doc, path, at, span.value);
    else {
      A.splice(doc, path, at, 0, span.value);
      runs.push({ at, length: span.value.length, marks: span.marks ?? {} });
    }
    at += width(span);
  }
  const end = at;
  const present = new Set(
    A.marks(doc, path)
      .filter((mark) => mark.start < end && mark.end > start)
      .map((mark) => mark.name),
  );
  for (const name of present) A.unmark(doc, path, { start, end, expand: "after" }, name);
  for (const run of runs)
    for (const name of Object.keys(run.marks))
      if (run.marks[name] !== undefined && run.marks[name] !== null)
        A.mark(
          doc,
          path,
          {
            start: run.at,
            end: run.at + run.length,
            expand: /** @type {"none" | "both" | "after" | "before"} */ (markExpand(name)),
          },
          name,
          run.marks[name],
        );
  stampSpans(doc, spans);
  r.wrote(key);

  const afterAddresses = r.addresses(key);
  const afterItems = listItemsInBlock(doc, key, afterAddresses).byList.get(anchor.listIndex) ?? [];
  const afterIds = afterItems.map((item) => item.id);
  const fresh = afterIds.slice(anchor.itemIndex + 1, anchor.itemIndex + 1 + itemCount);
  const kept =
    afterIds.length === beforeIds.length + itemCount &&
    beforeIds.every((id, i) => afterIds[i <= anchor.itemIndex ? i : i + itemCount] === id) &&
    fresh.every((id) => id !== null && !beforeIds.includes(id));
  if (!kept)
    throw Object.assign(Error("insert_markdown changed list structure unexpectedly"), {
      status: 400,
      code: "invalid_edit_selector",
    });

  touched?.push(key);
  trace?.push({ type: "text", block_id: key, start, end });
  return { nodes: fresh, start, end };
}

/**
 * Delete contiguous list item(s) `first` through `last` (inclusive) in place,
 * keeping surviving items' `node_id`s intact (even when item 0 is deleted).
 * Deleting every item removes the whole list cleanly.
 * @param {any} doc
 * @param {{ node_id: string; through_node_id?: string }} op
 * @param {{
 *   first: { kind: string; key: string; listIndex: number; itemIndex: number; start: number; end: number };
 *   last: { kind: string; key: string; listIndex: number; itemIndex: number; start: number; end: number };
 * }} range
 * @param {any[]} [trace]
 * @param {any} [reads]
 */
export function deleteListItems(doc, op, { first, last }, trace, reads) {
  if (first.kind !== last.kind)
    throw Object.assign(
      Error("delete_node cannot mix a list item id with a top-level node or table row id"),
      { status: 400, code: "invalid_delete", editField: "through_node_id" },
    );
  if (first.key !== last.key || first.listIndex !== last.listIndex)
    throw Object.assign(
      Error(
        "delete_node deletes items of one list: node_id and through_node_id name different lists",
      ),
      { status: 400, code: "invalid_delete", editField: "through_node_id" },
    );
  if (last.itemIndex < first.itemIndex)
    throw Object.assign(
      Error("delete_node needs through_node_id at or after node_id in the list"),
      { status: 400, code: "invalid_delete", editField: "through_node_id" },
    );

  const key = first.key;
  const r = reads ?? blockReads(doc);
  const decoded = r.decoded(key);
  if (decoded.lossy && decoded.newer)
    throw newerContent(
      "This block holds content from a newer version of Pages that this version can't read, so delete_node can't remove an item inside it.",
    );

  const beforeItems = listItemsInBlock(doc, key, r.addresses(key)).byList.get(first.listIndex);
  if (!beforeItems || !beforeItems[first.itemIndex] || !beforeItems[last.itemIndex])
    throw Object.assign(Error("List item not found"), {
      code: "node_not_found",
      editField: "node_id",
    });

  const count = last.itemIndex - first.itemIndex + 1;
  const removesWholeList = count === beforeItems.length;
  const beforeTree = removesWholeList ? r.tree(key) : null;
  A.splice(
    doc,
    textPath(key),
    beforeItems[first.itemIndex].start,
    beforeItems[last.itemIndex].end - beforeItems[first.itemIndex].start,
  );
  if (!doc.blocks[key].richText.length) setRichEmpty(doc, key);
  r.wrote(key);
  if (removesWholeList && beforeTree && beforeTree.nodes.length > 1) {
    const afterTree = r.tree(key);
    if (afterTree.nodes.length < beforeTree.nodes.length - 1)
      throw Object.assign(
        Error("Deleting every item of this list would join the two lists on either side of it"),
        { status: 400, code: "nodes_would_join", editField: "node_id" },
      );
  }
  trace?.push({ type: "block", block_id: key });
  return { count };
}
