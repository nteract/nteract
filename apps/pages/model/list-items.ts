import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.ts";
import { readKind } from "./native-read.ts";
import { blockAddresses } from "./node-addresses.ts";
import { markdownSpans, setRichEmpty } from "./richtext-page.ts";
import { markExpand } from "./marks.ts";
import { stampSpans } from "./schema-features.ts";
import { newerContent } from "./richtext-spans.ts";
import { spendInPlaceRead } from "./insert-in-place.ts";
import { refused } from "./edit-refusals.ts";
import { blockReads } from "./block-reads.ts";

import type { PageDoc } from "../types/pages.d.ts";
import type { BlockReads } from "./block-reads.ts";
import type { EditTraceEntry } from "./agent-presence.ts";
import type { Node } from "wordgard/doc";

const width = (span: A.Span) => (span.type === "text" ? span.value.length : 1);

export type ListKind = "bullet-list" | "ordered-list" | "task-list";
export type ListItemInfo = {
  id: string | null;
  at: number | null;
  outerAt: number | null;
  start: number;
  end: number;
  listIndex: number;
  itemIndex: number;
  listKind: ListKind;
};

function listKindOf(node: Node | undefined): ListKind | null {
  if (!node) return null;
  const kind = readKind(node);
  if (kind === "bullet-list" || kind === "ordered-list" || kind === "task-list") return kind;
  return null;
}

/**
 * Extract top-level list items from a block's `blockAddresses`.
 *
 * A list has no outer container marker in Automerge (`node-ids.ts`), so its
 * top-level `node_id` is item 0's outer `*-list-item` marker. Each item's own
 * `node_id` therefore anchors on its inner first-child block marker (typically
 * `[paragraph]`), which never collides with `list.node_id` and survives even
 * when item 0 is deleted and item 1 becomes the new first item.
 */
export function listItemsInBlock(
  doc: A.Doc<PageDoc>,
  blockId: string,
  addresses?: ReturnType<typeof blockAddresses>,
): { items: ListItemInfo[]; byList: Map<number, ListItemInfo[]> } {
  const path = textPath(blockId);
  const addr = addresses ?? blockAddresses(A.spans(doc, path));

  const items: ListItemInfo[] = [];

  const byList: Map<number, ListItemInfo[]> = new Map();
  if (!addr.placed) return { items, byList };

  let wg = 0;
  let nextAddress = 0;
  for (const child of addr.tree.content) {
    const start = wg;
    wg += child.length;
    // A decoded paragraph containing an unknown block's trailing text shares
    // that block's address. Skip it without consuming the next outline entry.
    if (addr.nodes[nextAddress]?.wgStart !== start) continue;
    const listIndex = nextAddress++;
    const listKind = listKindOf(child);
    if (!child.isPlot || !listKind) continue;

    const listItems: ListItemInfo[] = [];
    let itemWg = start + 1;
    for (const item of child.content) {
      const is = addr.map.wgToAm[itemWg];
      const ie = addr.map.wgToAm[itemWg + item.length];
      const hasOuter = addr.map.wgToAm[itemWg + 1] > is && addr.opening.has(is);
      const innerStart = addr.map.wgToAm[itemWg + 1];
      const hasInner =
        item.isPlot &&
        item.content.length > 0 &&
        (hasOuter ? innerStart > is : innerStart === is) &&
        innerStart < ie &&
        addr.opening.has(innerStart);
      const at = hasInner ? innerStart : null;
      const id = at === null ? null : A.getCursor(doc, path, at);

      const info: ListItemInfo = {
        id,
        at,
        outerAt: hasOuter ? is : null,
        start: is,
        end: ie,
        listIndex,
        itemIndex: listItems.length,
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
 */
export function parseInsertedListItems(markdown: string, expectedKind: ListKind, doc?: PageDoc) {
  if (typeof markdown !== "string" || !markdown.trim())
    throw refused(
      "field_invalid",
      `insert_markdown after a ${expectedKind} item requires one or more ${expectedKind} items`,
      "markdown",
    );
  const spans = markdownSpans(markdown, doc);
  const parsed = blockAddresses(spans);
  if (!parsed.placed || parsed.tree.content.length !== 1)
    throw refused(
      "field_invalid",
      `insert_markdown after a ${expectedKind} item takes ${expectedKind} item(s) only`,
      "markdown",
    );
  const only = parsed.tree.content[0];
  const parsedKind = listKindOf(only);
  if (!only.isPlot || parsedKind !== expectedKind)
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
 */
export function insertListItems(
  doc: A.Doc<PageDoc>,
  anchor: { key: string; listIndex: number; itemIndex: number; listKind: ListKind; end: number },
  markdown: string,
  {
    trace,
    touched,
    budget,
    reads,
  }: {
    trace?: EditTraceEntry[];
    touched?: string[];
    budget?: { inPlace?: number };
    reads?: BlockReads;
  } = {},
) {
  const key = anchor.key;
  const r = reads ?? blockReads(doc);
  spendInPlaceRead(budget, doc, key);
  const decoded = r.decoded(key);
  if (decoded.lossy && decoded.newer)
    throw newerContent(
      "This section holds content from a newer version of Pages that this version can't read, so insert_markdown can't write inside it.",
    );

  const beforeAddresses = r.addresses(key);
  const beforeItems = listItemsInBlock(doc, key, beforeAddresses).byList.get(anchor.listIndex);
  if (!beforeItems?.length || !beforeItems[anchor.itemIndex])
    throw Object.assign(Error("List item not found"), {
      code: "node_not_found",
      editField: "after_node_id",
    });

  const beforeIds = beforeItems.map((item) => item.id);
  const { spans, itemCount } = parseInsertedListItems(markdown, anchor.listKind, doc);

  const path = textPath(key);
  const start = beforeItems[anchor.itemIndex].end;
  let at = start;

  const runs: Array<{ at: number; length: number; marks: A.MarkSet }> = [];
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
            expand: markExpand(name) as "none" | "both" | "after" | "before",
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
 */
export function deleteListItems(
  doc: A.Doc<PageDoc>,
  op: { node_id?: unknown; through_node_id?: unknown },
  {
    first,
    last,
  }: {
    first: ReturnType<typeof import("./addresses.ts").resolveAddressFor>;
    last: ReturnType<typeof import("./addresses.ts").resolveAddressFor>;
  },
  trace?: EditTraceEntry[],
  reads?: BlockReads,
) {
  if (first.kind !== "list-item" || last.kind !== "list-item")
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
      "This section holds content from a newer version of Pages that this version can't read, so delete_node can't remove an item inside it.",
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
  trace?.push({ type: "block", block_id: key, at: beforeItems[first.itemIndex].start });
  return { count };
}
