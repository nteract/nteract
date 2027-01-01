import { blockReads, type BlockReads } from "./block-reads.ts";
import { footnoteDefinitions } from "./footnotes.ts";
import { validAlignment } from "./node-registry.ts";
import { orderedBlockIds } from "./order.ts";
import { readableNodeIds } from "./node-ids.ts";
import { readableImageIds } from "./image-ids.ts";
import { tableRowsInBlock } from "./table-rows.ts";
import { listItemsInBlock } from "./list-items.ts";
import { DATAFRAME_TITLE_MAX, parseAssetPath, readDataframe } from "../shared/dataset-assets.ts";
import { componentMarkdown } from "./component-nodes.ts";
import { componentInlines } from "./markdown-serializer.ts";
import type { PageComponent } from "./component-catalog.ts";
import { readViewNode } from "../shared/views.ts";
import { headingAnchorsByBlock } from "./heading-anchors.ts";
import { quotableNodeType } from "./richtext-notices.ts";
import {
  readMarkdown,
  readKind,
  readTableRow,
  readChildren,
  readDescendants,
  readVisibleText,
} from "./native-read.ts";
import { ListItemIcon, parseIconParam } from "./icon-nodes.ts";
import { Alignment, CodeBlockLanguage, TaskChecked } from "./wordgard-doc.ts";
import { blockMarkdown } from "./richtext-page.ts";
import { addressIndex, addressKind } from "./addresses.ts";
import { firstLiteralMatch } from "./search-fold.ts";

import type { Node, Plot } from "wordgard/doc";
import type { NativeReadResult } from "./native-read.ts";
import type { PageDoc } from "../types/pages.d.ts";
type ReadArgs = {
  include_content?: boolean;
  include_images?: boolean;
  max_images?: number;
  max_image_bytes?: number;
  section?: string;
  section_occurrence?: number;
  search?: string[];
  context_nodes?: number;
  node_ids?: string[];
  projection?: "nodes" | "annotated";
  outline?: OutlineMode;
};
/** What a read lists beside its content: nothing, every heading (`toc`), or
 * the selected nodes (`outline`). */
export const OUTLINE_MODES = ["none", "toc", "nodes"] as const;
export type OutlineMode = (typeof OUTLINE_MODES)[number];
/** One heading of the whole Page. `occurrence` is what section_occurrence
 * takes; `node_count` and `section_bytes` measure what `section` returns. */
export type TocEntry = {
  node_id: string | null;
  heading: string;
  level: number;
  occurrence: number;
  anchor?: string;
  node_count: number;
  section_bytes: number;
};
type SearchMatch = {
  node_id: string | null;
  type: string | null | undefined;
  heading_path: string[];
  snippet: string;
};
type ViewSummary = (id: string) => { title?: unknown; media_type?: unknown } | undefined | null;
type FieldsOptions = {
  pageId?: string;
  maxItems?: number;
  metadata?: NativeReadResult["metadata"];
  imageIds?: Map<Node, string>;
  tableRowIds?: (string | null)[];
  listItemIds?: (string | null)[];
  viewSummary?: ViewSummary;
};
type NodeEntry = {
  node: Node;
  blockId: string;
  nodeIndex: number;
  nodeId: string | null;
  metadata: NativeReadResult["metadata"];
  imageIds: Map<Node, string>;
  tableRowIds?: (string | null)[];
  listItemIds?: (string | null)[];
  heading?: string;
  level?: number;
  anchor?: string;
  headingPath: string[];
};
type NamedAddresses = NonNullable<ReturnType<typeof namedAddresses>>;
type NodeFields = {
  attrs?: Record<string, unknown>;
  summary?: Record<string, unknown>;
  node_type?: string | null;
  readable?: boolean;
  [key: string]: unknown;
};
const utf8 = new TextEncoder();
function fail(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw Object.assign(new Error(message), { status, code, ...(details ? { details } : {}) });
}
function invalid(message: string): never {
  return fail(400, "invalid_read_selector", message);
}
function missing(message: string): never {
  return fail(404, "read_target_not_found", message);
}
const boundedString = (value: unknown, max: number) =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export function validateReadSelectors(input: unknown): asserts input is ReadArgs {
  const args = input as Record<string, unknown> | undefined;
  if (!args || typeof args !== "object" || Array.isArray(args))
    invalid("Read arguments must be an object");
  if (
    args.projection !== undefined &&
    args.projection !== "nodes" &&
    args.projection !== "annotated"
  )
    invalid("projection must be nodes or annotated");
  if (args.projection !== undefined && args.include_content === false)
    invalid("projection requires content");
  if (args.include_content !== undefined && typeof args.include_content !== "boolean")
    invalid("include_content must be a boolean");
  if (args.include_images !== undefined && typeof args.include_images !== "boolean")
    invalid("include_images must be a boolean");
  if (args.include_content === false && args.include_images === true)
    invalid(
      "An outline-only read contains image references. Omit include_content:false to request image content.",
    );
  for (const [key, ceiling] of [
    ["max_images", 4],
    ["max_image_bytes", 5 * 1024 * 1024],
  ] as const) {
    const value = args[key];
    if (
      value !== undefined &&
      (!Number.isInteger(value) || (value as number) < 0 || (value as number) > ceiling)
    )
      invalid(key + " must be an integer from 0 to " + ceiling);
  }
  if (
    args.node_ids !== undefined &&
    (!Array.isArray(args.node_ids) ||
      args.node_ids.length < 1 ||
      args.node_ids.length > 100 ||
      args.node_ids.some((id) => typeof id !== "string") ||
      new Set(args.node_ids).size !== args.node_ids.length)
  )
    invalid("node_ids must contain 1 to 100 unique ids from read_page");
  if (args.section !== undefined && !boundedString(args.section, 1024))
    invalid("section must be a nonempty heading text of up to 1024 characters");
  if (
    args.section_occurrence !== undefined &&
    (args.section === undefined ||
      typeof args.section_occurrence !== "number" ||
      !Number.isSafeInteger(args.section_occurrence) ||
      args.section_occurrence < 1)
  )
    invalid("section_occurrence requires section and a positive one-based integer");
  if (
    args.search !== undefined &&
    (!Array.isArray(args.search) ||
      args.search.length < 1 ||
      args.search.length > 8 ||
      args.search.some((term) => !boundedString(term, 512)))
  )
    invalid("search must contain 1 to 8 nonempty literal strings of up to 512 characters");
  if (args.outline !== undefined && !OUTLINE_MODES.includes(args.outline as OutlineMode))
    invalid("outline must be none, toc or nodes");
  if (
    args.context_nodes !== undefined &&
    (args.search === undefined ||
      typeof args.context_nodes !== "number" ||
      !Number.isInteger(args.context_nodes) ||
      args.context_nodes < 0 ||
      args.context_nodes > 2)
  )
    invalid("context_nodes requires search and an integer from 0 to 2");
}

/** What `node_ids` names: the addresses of the top-level nodes it names,
 * and the table rows and list items it names, as `children`: by `parentKey`
 * of the table or list that holds them, each `{ id, kind, index }` with the
 * row's or item's index in it. */
function namedAddresses(doc: PageDoc, args: ReadArgs, index = addressIndex(doc)) {
  if (args.node_ids === undefined) return null;
  if (args.section !== undefined || args.search !== undefined)
    invalid("node_ids cannot be combined with section or search");
  const nodes = new Set<string | null>(),
    children = new Map<string, { id: string; kind: "table-row" | "list-item"; index: number }[]>();
  for (const id of args.node_ids) {
    let resolved;
    try {
      resolved = addressKind(index, id);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if ("code" in error && error.code === "node_not_found")
        missing(`Nothing in this Page has node_id ${id}`);
      invalid(error.message.replace("node_id must", "Each node_ids entry must"));
    }
    if (resolved.kind === "image")
      fail(
        400,
        "wrong_address_kind",
        `${id} names an image; read_page reports it in its node's summary.images. node_ids takes a node's, a table row's or a list item's id.`,
      );
    else if (resolved.kind === "table-row" || resolved.kind === "list-item") {
      const { entry } = resolved.found;
      if (entry.kind !== "table-row" && entry.kind !== "list-item")
        throw Error("Invalid child address");
      const row = entry.kind === "table-row";
      const parent = parentKey(resolved.key, row ? entry.tableIndex : entry.listIndex);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push({
        id,
        kind: resolved.kind,
        index: row ? entry.rowIndex : entry.itemIndex,
      });
    } else nodes.add(id);
  }
  return { nodes, children };
}

/** The key `namedAddresses` files a table's or list's named rows or items
 * under: its block and its index among the block's top-level nodes. */
const parentKey = (blockId: string, nodeIndex: number) => `${nodeIndex}:${blockId}`;

const visibleText = readVisibleText;

const markdownFor = readMarkdown;

/**
 * Every top-level rich-text node of this captured document version, in
 * order, one block at a time; lists, tables and other containers stay
 * intact. Each entry carries `blockId`, `nodeIndex`, `node`, `nodeId`
 * (model/node-ids.ts, null where the node has no stable name), `headingPath`
 * (the headings it sits under, itself last when it is one), and for a
 * top-level heading `heading` (visible text), `level` and `anchor`
 * (model/heading-anchors.ts; undefined when the block's tree and spans
 * disagree on its headings). A block is read only when the caller asks for
 * its first entry, so a caller that stops early reads no further. `trees`,
 * when given, collects each read block's tree by id.
 */
export function* readNodeEntries(
  doc: PageDoc,
  trees?: Map<string, NativeReadResult>,
  reads: BlockReads = blockReads(doc),
): Generator<NodeEntry> {
  const headings: { heading: string; level: number }[] = [],
    anchorsByBlock = headingAnchorsByBlock(doc, (key) => reads.spans(key));
  for (const blockId of orderedBlockIds(doc)) {
    const tree = reads.tree(blockId),
      ids = readableNodeIds(doc, blockId, tree, () => reads.nodeIds(blockId)),
      imageIds = readableImageIds(doc, blockId, tree, reads.spans(blockId)),
      anchors = blockAnchors(tree, anchorsByBlock.get(blockId) ?? []);
    let tableRowsByIndex;
    let listItemsByIndex;
    // A placed block has a marker for each node but an unmarked paragraph;
    // a list whose first item lost its outer marker has no id of its own
    // but still holds item ids.
    if (ids.some((entry) => entry.at !== null)) {
      if (tree.nodes.some((n) => readKind(n) === "table")) {
        try {
          tableRowsByIndex = tableRowsInBlock(doc, blockId, reads.addresses(blockId)).byTable;
        } catch {
          tableRowsByIndex = undefined;
        }
      }
      if (
        tree.nodes.some((n) =>
          ["bullet-list", "ordered-list", "task-list"].includes(readKind(n) ?? ""),
        )
      ) {
        try {
          listItemsByIndex = listItemsInBlock(doc, blockId, reads.addresses(blockId)).byList;
        } catch {
          listItemsByIndex = undefined;
        }
      }
    }
    trees?.set(blockId, tree);
    for (let nodeIndex = 0; nodeIndex < tree.nodes.length; nodeIndex++) {
      const node = tree.nodes[nodeIndex];
      const tableRows = tableRowsByIndex?.get(nodeIndex);
      const listItems = listItemsByIndex?.get(nodeIndex);
      const entry: NodeEntry = {
        headingPath: [],
        blockId,
        nodeIndex,
        node,
        nodeId: ids[nodeIndex]?.id ?? null,
        imageIds,
        ...(tableRows && { tableRowIds: tableRows.map((row) => row.id) }),
        ...(listItems && { listItemIds: listItems.map((item) => item.id) }),
        metadata: tree.metadata,
      };
      if (readKind(node) === "heading") {
        entry.heading = visibleText(node);
        entry.level = Number(node.tag.param);
        entry.anchor = anchors.get(nodeIndex);
        while (headings.length && headings[headings.length - 1].level >= entry.level)
          headings.pop();
        headings.push({ heading: entry.heading, level: entry.level });
      }
      entry.headingPath = headings.map((heading) => heading.heading);
      yield entry;
    }
  }
}

/** A read-only derived index of one immutable content version. View documents,
 * presence and authorization are deliberately joined by each request. */
export function prepareReadContent(doc: PageDoc) {
  const reads = blockReads(doc);
  const trees = new Map<string, NativeReadResult>();
  const nodes = [...readNodeEntries(doc, trees, reads)];
  const addresses = addressIndex(doc, reads);
  const blocks = new Map([...trees].map(([key, tree]) => [key, agentBlock(doc, key, tree)]));
  // A representation budget, not a V8 heap measurement. This charges stored
  // markers/attributes as well as text; assets and dataset bytes never enter it.
  const bytes = [...trees.keys()].reduce(
    (n, key) =>
      n +
      utf8.encode(JSON.stringify(reads.spans(key))).byteLength +
      utf8.encode(blocks.get(key)!.markdown).byteLength,
    0,
  );
  return { nodes, trees, addresses, blocks, bytes };
}
export type ReadContentProjection = ReturnType<typeof prepareReadContent>;

/** Each top-level heading's anchor (model/heading-anchors.ts), by node
 * index. Anchors count every heading in the block's spans, nested ones too,
 * so they're matched to the tree by ordinal. A block whose tree draws a
 * different number of headings than its spans hold (a node this build reads
 * as a notice) reports none rather than a wrong one. */
function blockAnchors(tree: NativeReadResult, anchors: readonly string[]) {
  const byIndex = new Map<number, string>();
  let ordinal = 0;
  tree.nodes.forEach((node, nodeIndex) => {
    if (readKind(node) === "heading") byIndex.set(nodeIndex, anchors[ordinal++]);
    else
      readDescendants(node, (child) => {
        if (readKind(child) === "heading") ordinal++;
      });
  });
  return ordinal === anchors.length ? byIndex : new Map<number, string>();
}

/** The most per-item values (task states, column alignments) an outline
 * entry lists. One entry can't be split across outline pages, so its size
 * stays bounded; the change feed, which already carries the node's Markdown,
 * lists them all. */
export const OUTLINE_MAX_ITEMS = 200;

const bounded = <T>(name: string, values: readonly T[], max: number) =>
  values.length > max
    ? { [name]: values.slice(0, max), [`${name}_truncated`]: true }
    : { [name]: values };

/** The typed read of a top-level node, as fields to spread into an outline
 * entry or a changed node:
 *
 * - `attrs`: the node's own stored attributes, under the names set_node and
 *   insert_node take (`level`, `language`, a dataframe's `asset_id`).
 * - `summary`: values computed from the node's children (a task list's
 *   states, a table's size and column alignment), or for a view, its
 *   view's `title` and `media_type` when `viewSummary(view_id)` reads them.
 * - `node_type`: the type of a node this build doesn't know.
 * - `readable: false`: a dataframe this build can't show. richDoc already
 *   reads one naming another Page's asset as a notice paragraph, so this is
 *   the backstop if one reaches here: nothing of its stored attrs is
 *   reported.
 *
 * Nested lists read as their own Markdown. `maxItems` bounds per-item
 * arrays. */
export function nodeFields(node: Node, options: FieldsOptions = {}) {
  const { pageId, maxItems = Infinity, imageIds } = options;
  // Child-index paths are relative to this top-level node at the read revision,
  // not stable identities. Image occurrences stay bounded even in change feeds.
  const fields = ownNodeFields(node, options, maxItems);
  const images: Record<string, unknown>[] = [];
  let count = 0;
  const limit = Math.min(maxItems, OUTLINE_MAX_ITEMS);
  const visit = (child: Node, path: number[]) => {
    if (readKind(child) === "image") {
      count++;
      if (images.length < limit) {
        const attrs = child.tag.param as Record<string, unknown>; // The image leaf schema validates its attributes.
        const { src, dark_src, alt, title } = attrs;
        const asset = parseAssetPath(src);
        const darkAsset = parseAssetPath(dark_src);
        images.push({
          path,
          ...(validAlignment(attrs.align) && { align: attrs.align }),
          node_id: imageIds?.get(child) ?? null,
          src: String(src ?? "").slice(0, 4096),
          alt: String(alt ?? "").slice(0, 2048),
          title: title == null ? null : String(title).slice(0, 2048),
          ...(dark_src != null && { dark_src: String(dark_src).slice(0, 4096) }),
          ...(darkAsset &&
            (!pageId || darkAsset.pageId === pageId) && { dark_asset_id: darkAsset.assetId }),
          ...(asset && (!pageId || asset.pageId === pageId) && { asset_id: asset.assetId }),
          ...(String(src ?? "").length > 4096 ||
          String(alt ?? "").length > 2048 ||
          String(title ?? "").length > 2048 ||
          String(dark_src ?? "").length > 4096
            ? { truncated: true }
            : {}),
        });
      }
    }
    readChildren(child).forEach((nested, index) => visit(nested, [...path, index]));
  };
  visit(node, []);
  if (count)
    fields.summary = {
      ...fields.summary,
      images,
      ...(count > images.length && { images_truncated: true }),
    };
  return fields;
}

function tableRowRef(node_id: string | null, rowIndex: number) {
  return rowIndex === 0 ? { node_id, is_header: true } : { node_id };
}

function ownNodeFields(
  node: Node,
  { pageId, tableRowIds, listItemIds, metadata, viewSummary }: FieldsOptions,
  maxItems: number,
): NodeFields {
  switch (readKind(node)) {
    case "view": {
      const value = readViewNode(node.tag.param);
      if (!value) return { readable: false };
      const view = viewSummary?.(value.view_id);
      return {
        attrs: { view_id: value.view_id },
        ...(view && { summary: { title: view.title, media_type: view.media_type } }),
      };
    }
    case "heading":
      return { attrs: { level: node.tag.param } };
    case "display-math":
      return { attrs: { tex: readVisibleText(node) } };
    case "code-block":
      return { attrs: { language: String(node.mark(CodeBlockLanguage) ?? "") } };
    case "task-list": {
      const checked: boolean[] = [];
      readChildren(node).forEach((item) => checked.push(item.mark(TaskChecked) === true));
      return {
        summary: {
          items: checked.length,
          checked_count: checked.filter(Boolean).length,
          ...bounded("checked", checked, maxItems),
        },
        ...(listItemIds &&
          bounded(
            "items",
            listItemIds.map((node_id) => ({ node_id })),
            maxItems,
          )),
      };
    }
    case "bullet-list":
    case "ordered-list": {
      return {
        ...(listItemIds &&
          bounded(
            "items",
            listItemIds.map((node_id) => ({ node_id })),
            maxItems,
          )),
      };
    }
    case "table": {
      // As wide as its widest row, like its Markdown; a concurrent structural
      // edit can leave rows ragged. Alignment comes from the first row.
      let columns = 0;
      readChildren(node).forEach((row) => (columns = Math.max(columns, readChildren(row).length)));
      const align: unknown[] = Array.from({ length: columns }, () => null);
      (readChildren(node)[0] ? readChildren(readChildren(node)[0]) : []).forEach(
        (cell, index) =>
          (align[index] = metadata?.get(cell)?.align ?? cell.mark(Alignment) ?? null),
      );
      return {
        summary: { rows: readChildren(node).length, columns, ...bounded("align", align, maxItems) },
        ...(tableRowIds && bounded("rows", tableRowIds.map(tableRowRef), maxItems)),
      };
    }
    case "dataframe": {
      // The same check the Markdown projection and the viewer make: a
      // dataframe is readable only when it names an asset on this Page.
      const value = readDataframe(node.tag.param);
      const src = value && "src" in value ? value.src : undefined;
      const binding = value && "binding" in value ? value.binding : undefined;
      const asset = parseAssetPath(src);
      if (!value || (!binding && (!asset || (pageId && asset.pageId !== pageId))))
        return { readable: false };
      return {
        attrs: {
          ...(binding ? { binding } : { asset_id: asset!.assetId, src }),
          media_type: value.media_type,
          // Writers cap a title; a peer-written one can be longer.
          title: value.title?.slice(0, DATAFRAME_TITLE_MAX) ?? null,
        },
      };
    }
    case "unknown":
      return {
        node_type: quotableNodeType(
          (node.tag.param as { type?: unknown } | null)?.type ?? node.tag.param,
        ),
      };
    default:
      return {};
  }
}

/** Bytes of a node's standalone Markdown projection, excluding inter-node
 * separators. An entry belongs to one immutable content version. */
const markdownSizes = new WeakMap<NodeEntry, number>();
function markdownBytes(entry: NodeEntry) {
  let size = markdownSizes.get(entry);
  if (size === undefined) {
    size = utf8.encode(markdownFor([entry.node])).byteLength;
    markdownSizes.set(entry, size);
  }
  return size;
}

/** Every top-level heading of the Page in order, each measured to the next
 * heading of its level or higher, where a `section` read stops. */
export function tableOfContents(nodes: readonly NodeEntry[]): TocEntry[] {
  const toc: TocEntry[] = [],
    occurrences = new Map<string, number>(),
    open: { entry: TocEntry; index: number; bytesBefore: number }[] = [];
  let bytes = 0;
  const closeTo = (level: number, index: number) => {
    while (open.length && open[open.length - 1].entry.level >= level) {
      const section = open.pop()!;
      section.entry.node_count = index - section.index;
      section.entry.section_bytes = bytes - section.bytesBefore;
    }
  };
  nodes.forEach((node, index) => {
    if (node.heading !== undefined && node.level !== undefined) {
      closeTo(node.level, index);
      const occurrence = (occurrences.get(node.heading) ?? 0) + 1;
      occurrences.set(node.heading, occurrence);
      const entry: TocEntry = {
        node_id: node.nodeId,
        heading: node.heading,
        level: node.level,
        occurrence,
        ...(node.anchor !== undefined && { anchor: node.anchor }),
        node_count: 0,
        section_bytes: 0,
      };
      toc.push(entry);
      open.push({ entry, index, bytesBefore: bytes });
    }
    bytes += markdownBytes(node);
  });
  closeTo(-Infinity, nodes.length);
  return toc;
}

function outlineEntry(entry: NodeEntry, pageId?: string, viewSummary?: ViewSummary) {
  return {
    // Stable across edits. Null for a paragraph of unmarked text, which a
    // merge can leave and the next write to the block marks, and in a block
    // holding a node this build can't place (readableNodeIds).
    node_id: entry.nodeId,
    // The agent-facing name set_node and insert_node take (node-registry.ts).
    type: readKind(entry.node),
    heading_path: [...entry.headingPath],
    markdown_bytes: markdownBytes(entry),
    ...(entry.heading !== undefined
      ? {
          heading: entry.heading,
          level: entry.level,
          // Link to it as [text](#anchor) on this Page, /p/<page_id>#anchor elsewhere.
          ...(entry.anchor !== undefined && { anchor: entry.anchor }),
        }
      : {}),
    ...nodeFields(entry.node, {
      pageId,
      maxItems: OUTLINE_MAX_ITEMS,
      imageIds: entry.imageIds,
      tableRowIds: entry.tableRowIds,
      listItemIds: entry.listItemIds,
      metadata: entry.metadata,
      viewSummary,
    }),
  };
}

/** The UTF-16 length a match's snippet aims for, ellipses aside. */
const SNIPPET_UNITS = 160;

/** The text around `[start, end)`, exact but for an ellipsis on each trimmed
 * side. A cut never splits a surrogate pair. */
function snippetAround(text: string, [start, end]: readonly [number, number]) {
  const lead = Math.max(0, Math.floor((SNIPPET_UNITS - (end - start)) / 2));
  let from = Math.max(0, Math.min(start - lead, text.length - SNIPPET_UNITS)),
    to = Math.min(text.length, from + SNIPPET_UNITS);
  const splits = (at: number) => /^[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(at - 1, at + 1));
  if (from > 0 && splits(from)) from--;
  if (to < text.length && splits(to)) to++;
  return (from > 0 ? "…" : "") + text.slice(from, to) + (to < text.length ? "…" : "");
}

/** The nodes `section` or `search` selects. With both, `search` and its
 * context stay inside the section. `complete` says the selection holds
 * everything the selector names, though each block may be `partial`. */
function selectedNodes(
  nodes: NodeEntry[],
  args: ReadArgs,
  inScope: (entry: NodeEntry) => boolean,
): { nodes: NodeEntry[]; selection?: Record<string, unknown>; matches?: SearchMatch[] } {
  let scope = nodes.filter(inScope),
    section: { section: string; section_occurrence: number } | undefined;
  if (args.section !== undefined) {
    const candidates = scope.filter((entry) => entry.heading === args.section);
    if (!candidates.length) missing("Section heading not found");
    if (candidates.length > 1 && args.section_occurrence === undefined)
      fail(
        409,
        "ambiguous_section",
        "Section heading occurs more than once; choose section_occurrence",
        {
          total: candidates.length,
          candidates: candidates.slice(0, 20).map((entry) => ({
            node_id: entry.nodeId,
            level: entry.level,
          })),
        },
      );
    const occurrence = args.section_occurrence ?? 1,
      start = candidates[occurrence - 1];
    if (!start) missing("Section occurrence not found");
    const from = nodes.indexOf(start);
    let to = from + 1;
    while (to < nodes.length && !((nodes[to].level ?? Infinity) <= (start.level ?? 0))) to++;
    scope = nodes.slice(from, to).filter(inScope);
    section = { section: args.section, section_occurrence: occurrence };
  }
  if (args.search !== undefined) {
    const search = args.search;
    const context = args.context_nodes ?? 1,
      included = new Set<NodeEntry>(),
      matches: SearchMatch[] = [];
    scope.forEach((entry, index) => {
      const text = visibleText(entry.node),
        hit = firstLiteralMatch(text, search);
      if (!hit) return;
      matches.push({
        node_id: entry.nodeId,
        type: readKind(entry.node),
        heading_path: [...entry.headingPath],
        snippet: snippetAround(text, hit),
      });
      for (
        let i = Math.max(0, index - context);
        i <= Math.min(scope.length - 1, index + context);
        i++
      )
        included.add(scope[i]);
    });
    return {
      nodes: scope.filter((entry) => included.has(entry)),
      matches,
      selection: {
        type: "search",
        ...section,
        search: [...args.search],
        context_nodes: context,
        matched_nodes: matches.length,
        complete: true,
      },
    };
  }
  return {
    nodes: scope,
    ...(section && { selection: { type: "section", ...section, complete: true } }),
  };
}

/** A whole block as an agent reads it. */
export const agentBlock = (doc: PageDoc, key: string, tree?: NativeReadResult) => ({
  position: doc.blocks[key].position,
  markdown: tree ? readMarkdown(tree.nodes) : blockMarkdown(doc.blocks[key], doc.page_id),
});

/** Runs of consecutive selected nodes in one block, as partial blocks: the
 * block's position, the run's Markdown and the run's node ids (null for a
 * node with no id). */
function projectedSlices(doc: PageDoc, nodes: readonly NodeEntry[]) {
  const slices: { blockId: string; to: number; entries: NodeEntry[] }[] = [];
  for (const entry of nodes) {
    const prior = slices.at(-1);
    if (prior?.blockId === entry.blockId && prior.to === entry.nodeIndex) {
      prior.to++;
      prior.entries.push(entry);
    } else slices.push({ blockId: entry.blockId, to: entry.nodeIndex + 1, entries: [entry] });
  }
  return slices.map(({ blockId, entries }) => ({
    position: doc.blocks[blockId].position,
    markdown: markdownFor(entries.map((entry) => entry.node)),
    partial: true,
    nodes: entries.map((entry) => entry.nodeId),
  }));
}

export type LiveRead = {
  display: (component: PageComponent) => Record<string, unknown>;
  channels: (id: string) => Record<string, unknown>;
};

// A channel value is untrusted. Keep it within one HTML comment, even
// when the label itself contains a terminator or looks like a mention.
function displayComment(value: Record<string, unknown>) {
  if (value.omitted) return "<!-- omitted: budget -->";
  const json = JSON.stringify(value.display ?? null).replace(
    /[<>]|-(?=-)/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return "<!-- display: " + json + " -->";
}

function projectedBody(node: Node, mode: ReadArgs["projection"], live?: LiveRead) {
  const type = readKind(node);
  if (type === "view") {
    const view = readViewNode(node.tag.param);
    if (view) return live?.channels(view.view_id) ?? {};
  }
  if (type === "paragraph" || type === "heading") {
    const inlines = componentInlines(node, (component) => {
      const { name, attrs } = component;
      const observation = attrs.channel
        ? (live?.display(component) ?? { display: null })
        : undefined;
      if (mode === "annotated")
        return {
          markdown: componentMarkdown(component) + (observation ? displayComment(observation) : ""),
        };
      return observation
        ? { type: name, ...attrs, ...observation }
        : { type: name, attrs, resolution: "source" };
    });
    if (inlines && mode === "annotated") {
      const prefix = type === "heading" ? "#".repeat(Number(node.tag.param)) + " " : "";
      return { annotated_markdown: prefix + inlines.map((part) => part.markdown).join("") };
    }
    if (inlines) return { inlines };
  }
  return { markdown: markdownFor([node]) };
}

/** A node node_ids names, read whole: its Markdown and every typed field,
 * with no per-item cap, as the change feed reports a node. */
const namedNode = (
  entry: NodeEntry,
  pageId?: string,
  viewSummary?: ViewSummary,
  mode?: ReadArgs["projection"],
  live?: LiveRead,
) => ({
  node_id: entry.nodeId,
  type: readKind(entry.node),
  ...(mode
    ? projectedBody(entry.node, mode, live)
    : { heading_path: [...entry.headingPath], markdown: markdownFor([entry.node]) }),
  ...nodeFields(entry.node, {
    pageId,
    imageIds: entry.imageIds,
    tableRowIds: entry.tableRowIds,
    listItemIds: entry.listItemIds,
    metadata: entry.metadata,
    viewSummary,
  }),
});

/** A table row node_ids names, read alone: its line of the table's
 * Markdown, which insert_markdown after a row takes, and each cell's inline
 * Markdown in column order, which replace_match with `column` and no
 * match_text takes as replacement_markdown for the whole cell. */
function namedTableRow(entry: NodeEntry, id: string, rowIndex: number) {
  return {
    ...tableRowRef(id, rowIndex),
    type: "table-row",
    heading_path: [...entry.headingPath],
    table: entry.nodeId,
    row: rowIndex,
    ...readTableRow(entry.node, rowIndex),
  };
}

/** A list item node_ids names, read alone: the item with its nested
 * content, as a one-item list of its list's kind, which insert_markdown after
 * an item takes. An ordered item reads as item 1. */
function namedListItem(entry: NodeEntry, id: string, itemIndex: number) {
  const item = readChildren(entry.node)[itemIndex];
  const icon =
    readKind(entry.node) === "bullet-list" ? parseIconParam(item.mark(ListItemIcon)) : null;
  return {
    node_id: id,
    type: "list-item",
    heading_path: [...entry.headingPath],
    list: entry.nodeId,
    index: itemIndex,
    markdown: markdownFor([(entry.node as Plot).tag.create([item])]),
    ...(readKind(entry.node) === "task-list" && { checked: item.mark(TaskChecked) === true }),
    ...(icon && { icon: icon.name, ...(icon.color ? { icon_color: icon.color } : {}) }),
  };
}

/** Every node node_ids names, in document order: a named top-level node,
 * then the rows or items it holds that node_ids names, in their order. A row
 * or item resolves only when this build's reading of its block gives it the
 * same id (readNodeEntries tableRowIds, listItemIds). */
function namedEntries(
  nodes: NodeEntry[],
  named: NamedAddresses,
  pageId: string | undefined,
  viewSummary: ViewSummary | undefined,
  content: boolean,
  mode: ReadArgs["projection"],
  live?: LiveRead,
) {
  const out = [];
  let found = 0;
  for (const entry of nodes) {
    if (named.nodes.has(entry.nodeId)) {
      found++;
      if (content) out.push(namedNode(entry, pageId, viewSummary, mode, live));
    }
    const children = named.children.get(parentKey(entry.blockId, entry.nodeIndex));
    if (!children) continue;
    for (const child of [...children].sort((a, b) => a.index - b.index)) {
      const ids = child.kind === "table-row" ? entry.tableRowIds : entry.listItemIds;
      if (ids?.[child.index] !== child.id) continue;
      found++;
      if (content)
        out.push(
          child.kind === "table-row"
            ? namedTableRow(entry, child.id, child.index)
            : namedListItem(entry, child.id, child.index),
        );
    }
  }
  return { entries: out, found };
}

/** Page-local rasters in the selected passage, in first occurrence order. */
function visitSelection(
  entries: NodeEntry[],
  named: NamedAddresses | null,
  visit: (node: Node) => void,
) {
  for (const entry of entries) {
    const whole = !named || named.nodes.has(entry.nodeId);
    const children = named?.children.get(parentKey(entry.blockId, entry.nodeIndex));
    const roots = whole
      ? [entry.node]
      : readChildren(entry.node).filter((_, i) => children?.some((child) => child.index === i));
    for (const root of roots) {
      visit(root);
      readDescendants(root, visit);
    }
  }
}

export type ImageManifestAsset = {
  asset_id: string;
  occurrences: {
    node_id: string | null;
    parent_node_id: string | null;
    occurrence_index: number;
  }[];
  occurrence_count: number;
  status: "available" | "included" | "omitted";
  reason?: string;
  content_index?: number;
  mime_type?: string;
  size_bytes?: number;
  followup: {
    tool: "read_asset";
    arguments: { page_id: string; asset_id: string; representation: "preview" };
  };
};
export type ImageManifest = {
  assets: ImageManifestAsset[];
  total_assets: number;
  truncated: boolean;
  hint: string;
};

function selectedImageManifest(
  entries: NodeEntry[],
  named: NamedAddresses | null,
  pageId: string | undefined,
): ImageManifest {
  const assets = new Map<string, ImageManifestAsset>();
  const seen = new Set<string>();
  for (const entry of entries) {
    let occurrence = 0;
    visitSelection([entry], named, (node) => {
      if (readKind(node) !== "image") return;
      const index = occurrence++;
      const asset = parseAssetPath((node.tag.param as Record<string, unknown>).src);
      if (!asset || asset.pageId !== pageId) return;
      seen.add(asset.assetId);
      let item = assets.get(asset.assetId);
      if (!item && assets.size < 32) {
        item = {
          asset_id: asset.assetId,
          occurrences: [],
          occurrence_count: 0,
          status: "available",
          followup: {
            tool: "read_asset",
            arguments: {
              page_id: asset.pageId,
              asset_id: asset.assetId,
              representation: "preview",
            },
          },
        };
        assets.set(asset.assetId, item);
      }
      if (!item) return;
      item.occurrence_count++;
      if (item.occurrences.length < 16)
        item.occurrences.push({
          node_id: entry.imageIds.get(node) ?? null,
          parent_node_id: entry.nodeId,
          occurrence_index: index,
        });
    });
  }
  return {
    assets: [...assets.values()],
    total_assets: seen.size,
    truncated: seen.size > assets.size,
    hint: "Use include_images:true for native image content, or read_asset for an individual asset. Narrow with node_ids or section for images beyond this manifest.",
  };
}

/** Pure projection of one captured Automerge document. The caller binds the
 * response to its heads and enforces response/outline budgets. No bytes are
 * silently omitted here. Wrapper-only options are deliberately ignored.
 * `nodes` is present for either node projection or when node_ids names a node, a table row or a list item. `viewSummary(view_id)` is
 * the `{ title, media_type }` of one of the Page's views, or undefined.
 *
 * `outline` lists the selected nodes, or the whole Page's when nothing is
 * selected. `toc` always covers the whole Page. A read names which it wants
 * with `args.outline`; one without content that names neither gets both.
 */
export function projectReadContent(
  doc: PageDoc,
  args: unknown = {},
  {
    viewSummary,
    projection,
    live,
  }: { live?: LiveRead; viewSummary?: ViewSummary; projection?: ReadContentProjection } = {},
) {
  validateReadSelectors(args);
  const prepared = projection ?? prepareReadContent(doc);
  const named = namedAddresses(doc, args, prepared.addresses),
    { nodes, trees } = prepared,
    inScope = (entry: NodeEntry) =>
      !named ||
      named.nodes.has(entry.nodeId) ||
      named.children.has(parentKey(entry.blockId, entry.nodeIndex)),
    chosen = selectedNodes(nodes, args, inScope),
    content = args.include_content !== false,
    asNodes = args.projection !== undefined,
    outline =
      (!asNodes && args.outline === undefined) || args.outline === "nodes"
        ? chosen.nodes.map((entry) => outlineEntry(entry, doc.page_id, viewSummary))
        : undefined,
    toc =
      args.outline === "toc" || (args.outline === undefined && !content)
        ? tableOfContents(nodes)
        : undefined,
    namedCount = named
      ? named.nodes.size + [...named.children.values()].reduce((n, ids) => n + ids.length, 0)
      : 0,
    selected = named
      ? namedEntries(nodes, named, doc.page_id, viewSummary, content, args.projection, live)
      : { entries: [], found: 0 };
  if (selected.found !== namedCount)
    missing("A node in node_ids has no id in this build's reading of its block");
  const wholePage = Boolean(content && !chosen.selection && !named);
  const blocks =
    !content || asNodes
      ? []
      : chosen.selection
        ? projectedSlices(doc, chosen.nodes)
        : wholePage
          ? [...trees.keys()].map((key) => ({ ...prepared.blocks.get(key)! }))
          : [];
  const notes = new Set<string>();
  if (content)
    visitSelection(chosen.nodes, named, (node) => {
      if (readKind(node) === "footnote-ref") notes.add(String(node.tag.param));
    });
  const imageManifest = selectedImageManifest(chosen.nodes, named, doc.page_id);
  return {
    blocks,
    wholePage,
    ...(imageManifest.total_assets ? { image_manifest: imageManifest } : {}),
    ...(notes.size ? { footnotes: footnoteDefinitions(doc, notes) } : {}),
    ...(args.include_images && {
      image_asset_ids: imageManifest.assets.map((asset) => asset.asset_id),
    }),
    ...(namedCount
      ? { nodes: selected.entries }
      : asNodes
        ? {
            nodes: chosen.nodes.map((entry) =>
              namedNode(entry, doc.page_id, viewSummary, args.projection, live),
            ),
          }
        : {}),
    ...(chosen.matches && { matches: chosen.matches }),
    ...(toc && { toc }),
    ...(outline && { outline }),
    ...(chosen.selection
      ? { selection: chosen.selection }
      : named
        ? { selection: { type: "nodes", node_ids: [...args.node_ids!], complete: true } }
        : {}),
  };
}
