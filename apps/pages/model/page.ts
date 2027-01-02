import * as A from "@automerge/automerge/slim";
import { setFootnote, referencedFootnotes, footnoteDefinitions } from "./footnotes.ts";
import { isBlankBlock, textPath, updateSpansExactly } from "./richtext-format.ts";
import { newerContent, readableMarker } from "./richtext-spans.ts";
import { readKind } from "./native-read.ts";
import {
  repairBlockMarkers,
  setRichEmpty,
  setRichMarkdown,
  setRichImage,
  setRichNode,
  projectedBlock,
  markdownSpans,
  imageSpans,
  nodeSpans,
} from "./richtext-page.ts";
import { insertInPlace, spendInPlaceRead } from "./insert-in-place.ts";
import { moveNodes } from "./move-nodes.ts";
import { replaceNodes } from "./replace-nodes.ts";
import { rangeBlocks, rangeSegments, retireEmptied } from "./node-range.ts";
import { flowAnchor, flowBlock, flowEdge } from "./flow-placement.ts";
import { nodeIds } from "./node-ids.ts";
import { imageIds, spanImageIds } from "./image-ids.ts";
import { addressIndex, nodeAddresses, resolveAddressFor } from "./addresses.ts";
import { blockReads } from "./block-reads.ts";
import { updateSpansConfig } from "./marks.ts";
import { stampFeatures, stampSpans } from "./schema-features.ts";
import { imageAssetUrl, validAssetId } from "../shared/image-assets.ts";
import { MAX_PAGE_TITLE } from "../shared/page-title.ts";
import {
  DATAFRAME_BLOCK,
  dataframeFor,
  readDataframe,
  parseAssetPath,
} from "../shared/dataset-assets.ts";
import { projectComments } from "./comments.ts";
import { COMMENTS_FEATURE } from "./comments-doc.ts";
import { orderedBlockIds, positionForInsertion } from "./order.ts";
import {
  anchorOccurrence,
  formatMatch,
  replaceMatch,
  withinNode,
  withinRow,
  withinListItem,
} from "./replace-match.ts";
import { deleteTableRows, insertTableRows } from "./table-rows.ts";
import { deleteListItems, insertListItems } from "./list-items.ts";
import { REFUSED_FIELDS, directNodeMarker, setNode } from "./set-node.ts";
import { listStartWarning } from "./list-start-warning.ts";
import { componentFormattingWarning } from "./component-formatting-warning.ts";
import { insertOperation, insertedTypes, markerType, validAlignment } from "./node-registry.ts";
import { validTableId } from "../shared/tables.ts";
import { RESERVED_VIEW_IDS, VIEW_BLOCK, VIEW_ID_PATTERN, validViewId } from "../shared/views.ts";
import { forOperation, refused } from "./edit-refusals.ts";
import type { PageDoc } from "../types/pages.d.ts";
import type { BlockReads } from "./block-reads.ts";
import type { MoveCommentsState, ResolvedTopNode } from "./move-nodes.ts";
import type { MarkBudget, OccurrenceAnchor, PassageInput } from "./replace-match.ts";
import type { EditTraceEntry } from "./agent-presence.ts";
type Doc = A.Doc<PageDoc>;
type AddressIndex = ReturnType<typeof addressIndex>;
type Address = ReturnType<typeof resolveAddressFor>;
type AddressField = "node_id" | "after_node_id" | "through_node_id";
type Targets = Partial<Record<AddressField, Address | null>>;
type Input = PassageInput & { op: string; after_node_id?: unknown };
type ImageInput = {
  alt?: string;
  title?: string | null;
  align?: string;
  asset_id?: string;
  dark_asset_id?: string | null;
};
type NodeInput = Parameters<typeof dataframeFor>[1] & { view_id?: string };
type EditContext = {
  trace?: EditTraceEntry[];
  touched: string[];
  anchor?: OccurrenceAnchor;
  budget: MarkBudget & { inPlace?: number };
  comments?: MoveCommentsState | null;
  reads: BlockReads;
  lastNodeUse: ReadonlyMap<string, number>;
  operationIndex: number;
  sourceMediaType?: SourceMediaType;
};
/** The media type of the data a binding names now, or undefined when the Page
 * holds no such source or revision. The host reads it from the sources
 * document. */
type SourceMediaType = (
  binding: import("../types/pages.d.ts").PagesSourceBinding,
) => string | undefined;
type EditOptions = {
  operation: string;
  arguments?: { operations?: unknown };
  trace?: EditTraceEntry[];
  comments?: MoveCommentsState | null;
  sourceMediaType?: SourceMediaType;
};
export { orderedBlockIds } from "./order.ts";
// A stored block holds its order and its text. Its id is its key in `blocks`.
// Its text is written in the change that adds it, and always opens with a
// node's marker: every writer below follows `block` with setRich*.
const block = (position = positionForInsertion({ blocks: {} })) => ({ position, richText: "" });
/** A new Page's root, with no blocks. initializePage adds the first one. */
export function createPageData({
  pageId,
  title = "Untitled",
}: {
  pageId: string;
  title?: unknown;
}) {
  return {
    page_id: pageId,
    title: String(title).slice(0, 1024),
    blocks: {},
  };
}
/** A new Page's first change: its first block, holding `markdown` (one empty
 * paragraph when that is empty), and the stamp that says its comments live
 * in their own document (model/comments-doc.ts). On a Page that already has
 * blocks, it rewrites the first one. `blockId` names a new block; a fixture
 * passes one to keep its history the same on every run. */
export function initializePage(doc: Doc, markdown = "", blockId: string = crypto.randomUUID()) {
  let id = orderedBlockIds(doc)[0];
  if (id === undefined) doc.blocks[(id = blockId)] = block();
  setRichMarkdown(doc, id, String(markdown));
  stampFeatures(doc, [COMMENTS_FEATURE]);
}
/** Append a new storage block holding `markdown` (an empty paragraph when
 * omitted or empty) after the Page's last block. Internal helper for the
 * viewer and test fixtures; never exposed as an agent operation. */
export function appendBlock(doc: Doc, markdown = "", blockId: string = crypto.randomUUID()) {
  doc.blocks[blockId] = block(positionForInsertion(doc));
  if (markdown === "") setRichEmpty(doc, blockId);
  else setRichMarkdown(doc, blockId, String(markdown));
  stampFeatures(doc);
  return blockId;
}
/** The Page as the viewer draws it: blocks in order without their Markdown.
 * The editor decodes each block's spans itself, so nothing here runs the
 * Markdown codec. projectPage is the agent projection; call it on demand for
 * export and Copy as Markdown. */
export function projectPageView(doc: Doc, commentsDoc?: unknown) {
  return {
    page_id: doc.page_id,
    title: doc.title,
    blocks: orderedBlockIds(doc).map((id) => ({ id, position: doc.blocks[id].position })),
    comments: projectComments(doc, commentsDoc),
  };
}
/** `commentsDoc` is the Page's comments document, when it's available. */
export function projectPage(doc: Doc, commentsDoc?: unknown) {
  return {
    page_id: doc.page_id,
    title: doc.title,
    blocks: orderedBlockIds(doc).map((id) => projectedBlock(doc, id)),
    footnotes: footnoteDefinitions(doc, referencedFootnotes(doc)),
    comments: projectComments(doc, commentsDoc),
  };
}
/** Whether `value` is a valid after_node_id: omitted (append), null
 * (prepend) or an id. Its shape and kind are checked when it resolves. */
const afterAnchor = (value: unknown) =>
  value === undefined || value === null || typeof value === "string";
export function validateImageInsertion(
  op: Record<string, unknown>,
): asserts op is Record<string, unknown> & ImageInput & { asset_id: string; alt: string } {
  if (
    !validAssetId(op.asset_id) ||
    (op.align !== undefined && op.align !== "inline" && !validAlignment(op.align)) ||
    (op.dark_asset_id !== undefined && !validAssetId(op.dark_asset_id)) ||
    (op.title !== undefined &&
      op.title !== null &&
      (typeof op.title !== "string" || op.title.length > 2048)) ||
    typeof op.alt !== "string" ||
    op.alt.length > 2048 ||
    !afterAnchor(op.after_node_id) ||
    Object.keys(op).some(
      (key) =>
        !["op", "asset_id", "dark_asset_id", "align", "alt", "title", "after_node_id"].includes(
          key,
        ),
    )
  )
    throw refused(
      "field_invalid",
      "insert_image requires an uploaded asset_id, alt text (up to 2048 characters), and optional after_node_id",
    );
}
export function validateImageChange(
  op: Record<string, unknown>,
): asserts op is Record<string, unknown> & ImageInput & { node_id: string } {
  if (
    !op ||
    Object.keys(op).some(
      (key) =>
        !["op", "node_id", "asset_id", "dark_asset_id", "align", "alt", "title"].includes(key),
    ) ||
    typeof op.node_id !== "string" ||
    !["asset_id", "dark_asset_id", "align", "alt", "title"].some((key) => Object.hasOwn(op, key)) ||
    (op.align !== undefined && op.align !== "inline" && !validAlignment(op.align)) ||
    (op.asset_id !== undefined && !validAssetId(op.asset_id)) ||
    (op.dark_asset_id !== undefined &&
      op.dark_asset_id !== null &&
      !validAssetId(op.dark_asset_id)) ||
    (op.alt !== undefined && (typeof op.alt !== "string" || op.alt.length > 2048)) ||
    (op.title !== undefined &&
      op.title !== null &&
      (typeof op.title !== "string" || op.title.length > 2048))
  )
    throw refused(
      "field_invalid",
      "set_image requires an image's node_id and asset_id, dark_asset_id (null removes), align, alt or title",
    );
}
const NODE_INSERTION_USAGE =
  'insert_node requires type ("dataframe" or "view"), attrs ({asset_id or binding, title?, media_type?} or {view_id}), and optional after_node_id';
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** The first key of `value` outside `keys`, or undefined. */
const extraKey = (value: object, keys: readonly string[]) =>
  Object.keys(value).find((key) => !keys.includes(key));
const quoted = (key: unknown) => `"${String(key).slice(0, 64)}"`;
// The attrs an agent gives each type insert_node creates, checked without a
// Page: `problem(attrs)` is why it may not store them, or null, and
// `stored(pageId, attrs)` is the node's stored attrs.
const NODE_INSERTIONS = Object.freeze({
  [DATAFRAME_BLOCK]: {
    problem: (attrs: unknown) => {
      if (!isPlainObject(attrs))
        return "a dataframe node's attrs must be {asset_id or binding, title?, media_type?}";
      const extra = extraKey(attrs, ["asset_id", "binding", "media_type", "title"]);
      if (extra !== undefined)
        return `a dataframe node's attrs take asset_id or binding, media_type and title, not ${quoted(extra)}`;
      if (attrs.binding === undefined && !validAssetId(attrs.asset_id))
        return "attrs.asset_id is 64 lowercase hex characters: the asset_id an upload returned";
      // Title and media type rules live with the node, and throw their own.
      dataframeFor("00000000-0000-4000-8000-000000000000", attrs);
      return null;
    },
    stored: (pageId: string, attrs: NodeInput) => dataframeFor(pageId, attrs),
  },
  [VIEW_BLOCK]: {
    problem: (attrs: unknown) => {
      if (!isPlainObject(attrs)) return "a view node's attrs must be {view_id}";
      const extra = extraKey(attrs, ["view_id"]);
      if (extra !== undefined) return `a view node's attrs take view_id only, not ${quoted(extra)}`;
      if (attrs.view_id === undefined)
        return "a view node needs attrs.view_id: the view_id a set_view on this Page created";
      if (!validViewId(attrs.view_id))
        return `attrs.view_id must match ${VIEW_ID_PATTERN}, not ${RESERVED_VIEW_IDS}`;
      return null;
    },
    stored: (_pageId: string, attrs: NodeInput) => ({ view_id: attrs.view_id }),
  },
});
/** Why an insert_node operation can't run, checked without a Page: its
 * shape, the node type and the attrs an agent may set. Null when it can. */
function nodeInsertionProblem(op: unknown) {
  if (!isPlainObject(op)) return NODE_INSERTION_USAGE;
  const extra = extraKey(op, ["op", "type", "attrs", "after_node_id"]);
  if (extra !== undefined) {
    if (extra === "view_id")
      return "insert_node does not take view_id at the top level; put it in attrs: { view_id } (insert_node takes type, attrs and after_node_id)";
    return `insert_node does not take ${String(extra).slice(0, 64)}; it takes type, attrs and after_node_id`;
  }
  if (op.type === undefined) return NODE_INSERTION_USAGE;
  const types = insertedTypes("insert_node");
  if (typeof op.type !== "string" || !types.includes(op.type))
    return `insert_node type must be ${types.join(" or ")}, not ${quoted(op.type)}`;
  if (!afterAnchor(op.after_node_id))
    return "after_node_id must be a top-level node's id, or null to insert first";
  if (op.attrs === undefined) return "insert_node requires attrs";
  return NODE_INSERTIONS[op.type as keyof typeof NODE_INSERTIONS].problem(op.attrs);
}
/** Check an insert_node operation without a Page: its shape, the node type and
 * the attrs an agent may set. Returns the agent's attrs. */
export function validateNodeInsertion(op: Record<string, unknown>): NodeInput {
  const problem = nodeInsertionProblem(op);
  if (problem) throw refused("field_invalid", problem);
  return op.attrs as NodeInput;
}
/** The view ids a batch's insert_node operations name, each once, in order.
 * Each operation is validated first; an invalid one throws. The host checks
 * every one is a view on the Page before the change. */
export function insertedViews(operations: readonly Input[]) {
  const views: string[] = [];
  for (const op of operations) {
    if (typeof op?.type !== "string" || !insertOperation(op?.op)?.[op.type]?.view) continue;
    const view_id = validateNodeInsertion(op).view_id!;
    if (!views.includes(view_id)) views.push(view_id);
  }
  return views;
}
/** The ids of the live tables a Page's dataframes show, each once. */
export const placedTables = (doc: PageDoc): string[] => placedIds(doc, tablesIn);
/** The ids of the views placed in a Page, in order, each once. */
export const placedViews = (doc: PageDoc): string[] => placedIds(doc, viewsIn);

function placedIds(doc: PageDoc, idsIn: (spans: readonly A.Span[]) => string[]): string[] {
  const ids = orderedBlockIds(doc).flatMap((blockId) =>
    idsIn(A.spans(doc.blocks[blockId] as A.Doc<unknown>, ["richText"])),
  );
  return [...new Set(ids)];
}
/** The attribute `name` of each `type` marker among `spans`. */
function markerAttributes(spans: readonly A.Span[], type: string, name: string): unknown[] {
  return spans.flatMap((span) => {
    if (span.type !== "block" || markerType(span.value) !== type) return [];
    const value = ((span.value.attrs ?? {}) as Record<string, unknown>)[name];
    return [A.isImmutableString(value) ? String(value) : value];
  });
}
const viewsIn = (spans: readonly A.Span[]) =>
  markerAttributes(spans, VIEW_BLOCK, "view_id").filter(validViewId);
/** The ids of the live tables that dataframes among `spans` read. */
const tablesIn = (spans: readonly A.Span[]) =>
  markerAttributes(spans, DATAFRAME_BLOCK, "binding")
    .map((binding) => String((binding as { source_id?: unknown } | undefined)?.source_id))
    .filter(validTableId);
/** The stored assets a batch's node-creating operations name, for the host
 * to check before the change (`apply` can't await). Each operation is
 * validated first; an invalid one throws. Driven by insertOperation in
 * model/node-registry.ts, so a new node type that names an asset declares
 * its asset kind there and gets the check. Image assets are listed once
 * each. */
export function insertedAssets(operations: readonly Input[], pageId: string) {
  type InsertedAsset =
    | { asset: "image"; assetId: string; mediaType?: undefined }
    | { asset: "dataset"; assetId: string; mediaType: string };
  const assets: InsertedAsset[] = [];
  const seen = new Set<string>();
  for (const op of operations) {
    const name = op?.op;
    if (name === "set_node" && isPlainObject(op.attrs) && op.attrs.asset_id !== undefined) {
      const attrs = dataframeFor(pageId, op.attrs);
      if (typeof op.attrs.asset_id !== "string") throw Error("Invalid dataset asset id");
      assets.push({ asset: "dataset", assetId: op.attrs.asset_id, mediaType: attrs.media_type });
      continue;
    }
    if (name === "set_image") {
      validateImageChange(op);
      for (const assetId of [op.asset_id, op.dark_asset_id]) {
        if (!assetId || seen.has(assetId)) continue;
        seen.add(assetId);
        assets.push({ asset: "image", assetId });
      }
      continue;
    }
    const types = insertOperation(name);
    if (!types) continue;
    // insert_image creates one type; insert_node names its type.
    const insert =
      name === "insert_node"
        ? typeof op.type === "string"
          ? types[op.type]
          : undefined
        : Object.values(types)[0];
    if (!insert) {
      validateNodeInsertion(op);
      continue;
    }
    // A view names no asset; insertedViews lists the views to check.
    if (insert.view) {
      validateNodeInsertion(op);
      continue;
    }
    if (insert.asset === "image") {
      validateImageInsertion(op);
      for (const assetId of [op.asset_id, op.dark_asset_id]) {
        if (!assetId || seen.has(assetId)) continue;
        seen.add(assetId);
        assets.push({ asset: "image", assetId });
      }
    } else if (insert.asset === "dataset") {
      const input = validateNodeInsertion(op);
      const attrs = dataframeFor(pageId, input);
      if ("binding" in attrs) continue;
      if (typeof input.asset_id !== "string") throw Error("Invalid dataset asset id");
      assets.push({
        asset: "dataset",
        assetId: input.asset_id,
        mediaType: attrs.media_type,
      });
    } else throw Error(`No asset check for ${insert.asset}`);
  }
  return assets;
}
const PASSAGE_OPS = new Set(["replace_match", "format_match", "set_node"]);
// The fields each operation takes, for the operations with no validator of
// their own. The tool schema is one flat object for every operation, so it
// can't refuse a field that belongs to another one; this does. The image and
// node operations check their fields in validateImageInsertion,
// validateImageChange and validateNodeInsertion. set_node lists the
// shorthand names it refuses so model/set-node.ts can answer with the
// attribute to use.
const LOCATOR = ["node_id", "match_text", "context_before", "context_after", "occurrence"];
const EDIT_FIELDS = new Map([
  ["set_footnote", ["note_id", "markdown"]],
  ["set_title", ["title"]],
  ["insert_markdown", ["markdown", "after_node_id"]],
  ["delete_node", ["node_id", "through_node_id"]],
  ["replace_nodes", ["node_id", "through_node_id", "markdown"]],
  ["move_nodes", ["node_id", "through_node_id", "after_node_id"]],
  ["replace_match", [...LOCATOR, "column", "replacement", "replacement_markdown"]],
  ["format_match", [...LOCATOR, "column", "all", "add", "remove"]],
  ["set_node", [...LOCATOR, "type", "attrs", "checked", "language", "heading_level", "align"]],
]);
/** The fields a refusal names as the ones `name` takes: its EDIT_FIELDS
 * entry, without the set_node shorthands it admits only to refuse later. */
const takenFields = (name: string) => {
  const fields = EDIT_FIELDS.get(name)!.filter(
    (field) => name !== "set_node" || !Object.hasOwn(REFUSED_FIELDS, field),
  );
  return fields.join(", ");
};
/** Refuse a field operation `op` doesn't take, naming the fields it does
 * take, and a Markdown operation without a Markdown string. The flat schema
 * marks no field required, so a request that leaves `markdown` out reaches
 * here. */
export function validateEditFields(op: PassageInput) {
  const fields = EDIT_FIELDS.get(op.op ?? "");
  if (!fields) return;
  const unexpected = Object.keys(op).find((field) => !["op", ...fields].includes(field));
  if (unexpected) {
    const hint =
      op.op === "set_node" && unexpected === "markdown"
        ? " (use replace_match or replace_nodes to edit text)"
        : "";
    throw refused(
      "field_unexpected",
      `${op.op} does not take ${String(unexpected).slice(0, 64)}${hint}; its fields are ${takenFields(op.op!)}`,
      unexpected,
    );
  }
  if (fields.includes("markdown") && typeof op.markdown !== "string")
    throw refused("field_invalid", `${op.op} requires a markdown string`, "markdown");
}
// The addresses each operation names, by field, and the kinds each field
// takes (model/addresses.ts). Kinds are strict: an insert's after_node_id
// takes a top-level node's id, which writes new content into that node's
// block directly after the node (model/insert-in-place.ts). Omitted writes
// after the Page's last node and null before its first, inside the edge
// block where they can go (model/flow-placement.ts).
const PLACE = ["node"] as const;
const ADDRESSES = new Map<string, readonly (readonly [AddressField, readonly Address["kind"][]])[]>(
  [
    ["insert_markdown", [["after_node_id", ["node", "table-row", "list-item"]]]],
    ["insert_image", [["after_node_id", PLACE]]],
    ["insert_node", [["after_node_id", PLACE]]],
    [
      "delete_node",
      [
        ["node_id", ["node", "table-row", "list-item"]],
        ["through_node_id", ["node", "table-row", "list-item"]],
      ],
    ],
    [
      "replace_nodes",
      [
        ["node_id", ["node"]],
        ["through_node_id", ["node"]],
      ],
    ],
    [
      "move_nodes",
      [
        ["node_id", ["node"]],
        ["through_node_id", ["node"]],
        ["after_node_id", ["node"]],
      ],
    ],
    ["set_image", [["node_id", ["image"]]]],
    ["replace_match", [["node_id", ["node", "table-row", "list-item"]]]],
    ["format_match", [["node_id", ["node", "table-row", "list-item"]]]],
    ["set_node", [["node_id", ["node", "list-item"]]]],
  ],
);
const anchorField = (field: AddressField, value: unknown) =>
  (field === "after_node_id" && (value ?? null) === null) ||
  (field === "through_node_id" && value === undefined);
/** The things `op` names, resolved in `index`'s document: `{ [field]:
 * resolved }` (resolveAddress), with an omitted or null after_node_id kept as
 * it is. Throws node_not_found or wrong_address_kind. */
function resolveOperation(index: AddressIndex, doc: Doc, op: Input): Targets {
  const resolved: Targets = {};
  for (const [field, kinds] of ADDRESSES.get(op.op) ?? [])
    resolved[field] = anchorField(field, op[field])
      ? (op[field] as null | undefined)
      : resolveAddressFor(index, doc, op[field], { op: op.op, field, kinds });
  return resolved;
}
/** A passage operation's input for the matcher, scoped to its addressed
 * node, row, or list item. */
const scoped = (op: Input, target: Address): PassageInput => {
  if (target.kind === "image") throw Error("Expected a node, row, or list-item address");
  if (target.kind === "table-row")
    return {
      ...op,
      [withinNode]: { start: target.start, end: target.end },
      [withinRow]: {
        tableIndex: target.tableIndex,
        rowIndex: target.rowIndex,
        start: target.start,
        end: target.end,
      },
    };
  if (target.kind === "list-item")
    return {
      ...op,
      [withinNode]: { start: target.start, end: target.end },
      [withinListItem]: {
        listIndex: target.listIndex,
        itemIndex: target.itemIndex,
        listKind: target.listKind,
        start: target.start,
        end: target.end,
        outerAt: target.outerAt,
      },
    };
  return { ...op, [withinNode]: { start: target.start, end: target.end } };
};
const afterKey = (anchor: Address | null | undefined) =>
  anchor && typeof anchor === "object" ? anchor.key : anchor;
/** Whether a resolved after_node_id names a top-level node, so the insert
 * writes into that node's block. */
const inPlace = (anchor: Address | null | undefined) => anchor?.kind === "node";
/** Write `spans` into `anchor`'s block directly after it, recording the
 * block as touched and the inserted text range for agent presence. */
function writeInPlace(
  doc: Doc,
  anchor: ResolvedTopNode,
  spans: A.Span[],
  op: string,
  { trace, touched, budget, reads }: Pick<EditContext, "trace" | "touched" | "budget" | "reads">,
) {
  spendInPlaceRead(budget, doc, anchor.key);
  const placed = insertInPlace(doc, anchor, spans, op, reads);
  touched.push(anchor.key);
  trace?.push({ type: "text", block_id: anchor.key, start: placed.start, end: placed.end });
  return placed;
}

/** Where an insert's `spans` go: the node `at.after_node_id` names, the
 * edge of the Page for an omitted or null one (model/flow-placement.ts),
 * or null for a new block. */
function insertAnchor(
  doc: Doc,
  op: Input,
  at: Targets,
  spans: A.Span[],
  context: Pick<EditContext, "budget" | "reads" | "lastNodeUse" | "operationIndex">,
) {
  if (inPlace(at.after_node_id)) {
    const key = at.after_node_id.key;
    const keys = orderedBlockIds(doc);
    // On an empty Page whose lone block is still blank, inserting "after" the
    // starter paragraph replaces it instead of leaving a leading blank line,
    // unless a later operation in the same batch also names a node in it.
    if (
      keys.length === 1 &&
      keys[0] === key &&
      isBlankBlock(doc.blocks[key]) &&
      (context.lastNodeUse.get(key) ?? -1) <= context.operationIndex
    ) {
      return { blank: true as const, key };
    }
    return at.after_node_id;
  }
  const edge = flowEdge(op);
  return edge ? flowAnchor(doc, spans, edge, context) : null;
}
/** Write into a blank edge block in place of its paragraphs, with
 * `write(doc, key)`, reporting its nodes as an in-place insert does. */
function writeBlank(
  doc: Doc,
  key: string,
  write: (doc: Doc, key: string) => void,
  { trace, touched }: Pick<EditContext, "trace" | "touched">,
) {
  write(doc, key);
  touched.push(key);
  trace?.push({ type: "block", block_id: key, at: 0 });
  return { nodes: nodeAddresses(doc, key) };
}

/** A new block's node addresses, as an insert reports them so the next
 * request can name its nodes without a read. */
const insertedBlock = (doc: Doc, op: string, key: string) => ({
  op,
  nodes: nodeAddresses(doc, key),
});
// A Markdown write with normalized ordered lists or component formatting says
// so in its entry; the receipt lists the warnings with the edit they came from.
const withMarkdownWarnings = <T extends object>(result: T, markdown: unknown) => {
  const warnings = [listStartWarning(markdown), componentFormattingWarning(markdown)].filter(
    (w): w is NonNullable<typeof w> => w !== null,
  );
  return warnings.length ? { ...result, warnings } : result;
};

// `trace` records where each operation landed, for agent presence, by block
// key. It never enters the result, so stored receipts and retries are
// unchanged. `touched` collects the keys of the blocks an operation wrote,
// added, moved or deleted, which the caller's address index forgets.
function applyEdit(doc: Doc, op: Input, at: Targets, context: EditContext) {
  const { trace, touched } = context;
  if (op.op === "set_footnote") return setFootnote(doc, op.note_id, op.markdown);
  if (op.op === "set_title") {
    // null clears an image's title; a Page always has a title, "" included.
    if (typeof op.title !== "string")
      throw refused(
        "field_invalid",
        'set_title takes title as a string; "" leaves the Page untitled',
        "title",
      );
    // The limit is for new titles. A title already stored longer (a browser
    // merge admits one) can be sent back unchanged, as in a batch that
    // echoes it, and writes nothing.
    if (op.title === String(doc.title ?? "")) return;
    if (op.title.length > MAX_PAGE_TITLE)
      throw refused(
        "field_invalid",
        `set_title's title is at most ${MAX_PAGE_TITLE} characters; this one has ${op.title.length}`,
        "title",
      );
    A.updateText(doc, ["title"], op.title);
    return;
  }
  if (op.op === "insert_markdown") {
    const markdown = op.markdown as string; // validateEditFields checked every Markdown input before the batch.
    if (at.after_node_id?.kind === "table-row") {
      const { nodes } = insertTableRows(doc, at.after_node_id, markdown, context);
      return {
        op: "insert_markdown",
        ...(at.after_node_id.tableId && { table: at.after_node_id.tableId }),
        nodes,
      };
    }
    if (at.after_node_id?.kind === "list-item") {
      const { nodes } = insertListItems(doc, at.after_node_id, markdown, context);
      const warning = componentFormattingWarning(markdown);
      return {
        op: "insert_markdown",
        ...(at.after_node_id.listId && { list: at.after_node_id.listId }),
        nodes,
        ...(warning && { warnings: [warning] }),
      };
    }
    const spans = markdownSpans(markdown, doc);
    const write = (draft: Doc, key: string) => {
      updateSpansExactly(draft, textPath(key), spans, updateSpansConfig);
      stampSpans(draft, spans);
    };
    const anchor = insertAnchor(doc, op, at, spans, context);
    if (anchor && "blank" in anchor) {
      const placed = writeBlank(doc, anchor.key, write, context);
      return withMarkdownWarnings({ op: "insert_markdown", ...placed }, markdown);
    }
    if (anchor) {
      const { nodes } = writeInPlace(doc, anchor, spans, op.op, context);
      return withMarkdownWarnings({ op: "insert_markdown", nodes }, markdown);
    }
    const key = crypto.randomUUID();
    doc.blocks[key] = block(positionForInsertion(doc, afterKey(at.after_node_id)));
    write(doc, key);
    touched.push(key);
    trace?.push({ type: "block", block_id: key, at: 0 });
    return withMarkdownWarnings(insertedBlock(doc, "insert_markdown", key), markdown);
  }
  if (op.op === "insert_image") {
    validateImageInsertion(op);
    const asset_url = imageAssetUrl(String(doc.page_id), op.asset_id);
    const dark_src = op.dark_asset_id ? imageAssetUrl(String(doc.page_id), op.dark_asset_id) : null;
    const image = { src: asset_url, dark_src, align: op.align, alt: op.alt, title: op.title };
    let placed;
    const spans = imageSpans(image);
    const anchor = insertAnchor(doc, op, at, spans, context);
    if (anchor && "blank" in anchor) {
      const { nodes } = writeBlank(doc, anchor.key, (d, k) => setRichImage(d, k, image), context);
      placed = { op: "insert_image", nodes, image: imageIds(doc, anchor.key)[0].id };
    } else if (anchor) {
      const { nodes, start, end } = writeInPlace(doc, anchor, spans, op.op, context);
      const key = anchor.key;
      const id = spanImageIds(doc, textPath(key), context.reads.spans(key)).find(
        (entry) => entry.at >= start && entry.at < end,
      )!.id;
      placed = { op: "insert_image", nodes, image: id };
    } else {
      const key = crypto.randomUUID();
      doc.blocks[key] = block(positionForInsertion(doc, afterKey(at.after_node_id)));
      setRichImage(doc, key, image);
      touched.push(key);
      trace?.push({ type: "block", block_id: key, at: 0 });
      placed = { ...insertedBlock(doc, "insert_image", key), image: imageIds(doc, key)[0].id };
    }
    return {
      ...placed,
      asset_id: op.asset_id,
      asset_url,
      ...(dark_src && { dark_asset_id: op.dark_asset_id, dark_src }),
      ...(op.align !== undefined && { align: op.align }),
      ...(op.title !== undefined && { title: op.title }),
      alt: op.alt,
    };
  }
  if (op.op === "insert_node") {
    const input = validateNodeInsertion(op);
    const nodeType = op.type as keyof typeof NODE_INSERTIONS;
    const attrs = NODE_INSERTIONS[nodeType].stored(String(doc.page_id), input);
    const node = { type: nodeType, attrs };
    let placed;
    const spans = nodeSpans(node);
    const anchor = insertAnchor(doc, op, at, spans, context);
    if (anchor && "blank" in anchor) {
      const { nodes } = writeBlank(doc, anchor.key, (d, k) => setRichNode(d, k, node), context);
      placed = { op: "insert_node", nodes };
    } else if (anchor) {
      const { nodes } = writeInPlace(doc, anchor, spans, op.op, context);
      placed = { op: "insert_node", nodes };
    } else {
      const key = crypto.randomUUID();
      doc.blocks[key] = block(positionForInsertion(doc, afterKey(at.after_node_id)));
      setRichNode(doc, key, node);
      touched.push(key);
      trace?.push({ type: "block", block_id: key, at: 0 });
      placed = insertedBlock(doc, "insert_node", key);
    }
    return {
      ...placed,
      type: nodeType,
      attrs: { ...input, ...attrs },
    };
  }
  const target = at.node_id;
  if (!target) throw refused("op_unknown", "Unsupported edit operation");
  const id = target.key;
  touched.push(id);
  if (op.op === "set_node" && target.kind === "node" && op.match_text === undefined) {
    const spans = A.spans(doc, textPath(id));
    let offset = 0;
    const index = spans.findIndex((span) => {
      const here = offset;
      offset += span.type === "text" ? span.value.length : 1;
      return here === target.start;
    });
    const marker = spans[index];
    if (marker?.type === "block" && String(marker.value.type) === "callout") {
      const edit = setNode(
        doc,
        id,
        {
          ...op,
          [directNodeMarker]: {
            outerAt: target.start,
            start: target.start,
            end: target.end,
          },
        },
        trace,
        context,
      );
      const { op: name, ...rest } = edit;
      return { op: name, node_id: op.node_id, ...rest };
    }
    if (marker?.type !== "block" || String(marker.value.type) !== DATAFRAME_BLOCK)
      throw refused(
        "set_node_needs_match",
        "set_node without match_text requires a dataframe or callout node's id",
        "match_text",
      );
    if (
      op.type !== undefined ||
      ["context_before", "context_after", "occurrence"].some((k) => op[k] !== undefined)
    )
      throw refused("field_unexpected", "A dataframe edit takes node_id and attrs only");
    const changes = op.attrs;
    if (
      !isPlainObject(changes) ||
      !Object.keys(changes).length ||
      extraKey(changes, ["asset_id", "binding", "media_type", "title"]) !== undefined
    )
      throw refused(
        "field_invalid",
        "A dataframe edit takes attrs: {asset_id or binding, media_type?, title?}",
        "attrs",
      );
    const previous = readDataframe(
      Object.fromEntries(
        Object.entries(marker.value.attrs as Record<string, A.MaterializeValue>).map(([k, v]) => [
          k,
          A.isImmutableString(v) ? String(v) : v,
        ]),
      ),
    );
    if (
      !previous ||
      (!("binding" in previous) && parseAssetPath(previous.src)?.pageId !== doc.page_id)
    )
      throw Error("This dataframe cannot be edited by this build");
    const reference =
      changes.binding !== undefined || changes.asset_id !== undefined
        ? { binding: changes.binding, asset_id: changes.asset_id }
        : "binding" in previous
          ? { binding: previous.binding }
          : { asset_id: previous.src.split("/").at(-1) };
    // A bound node's type is its source's. media_type alone may correct a
    // stored type to the source's, and nothing else.
    if (
      "binding" in previous &&
      changes.binding === undefined &&
      changes.asset_id === undefined &&
      changes.media_type !== undefined &&
      changes.media_type !== previous.media_type &&
      (!previous.binding || changes.media_type !== context.sourceMediaType?.(previous.binding))
    )
      throw refused(
        "field_invalid",
        `This dataframe takes its media_type from source "${previous.binding?.source_id}". Send attrs.binding without media_type to read it again.`,
        "attrs",
      );
    // An asset_id without a media_type is a Parquet asset, as the host's
    // asset check (insertedAssets) and insert_node read it.
    const media_type =
      changes.media_type ?? (changes.asset_id === undefined ? previous.media_type : undefined);
    const next = dataframeFor(String(doc.page_id), {
      ...reference,
      media_type,
      title: changes.title === undefined ? previous.title : changes.title,
    } as Parameters<typeof dataframeFor>[1]);
    const attrs = { ...(marker.value.attrs as Record<string, A.MaterializeValue>) };
    delete attrs.src;
    delete attrs.binding;
    for (const [key, value] of Object.entries(next))
      attrs[key] = typeof value === "string" ? new A.ImmutableString(value) : value;
    spans[index] = { ...marker, value: { ...marker.value, attrs } };
    updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
    stampSpans(doc, spans);
    trace?.push({ type: "block", block_id: id, at: target.start });
    return { op: "set_node", node_id: op.node_id, attrs: next };
  }
  if (op.op === "set_image") {
    validateImageChange(op);
    const spans = A.spans(doc, textPath(id));
    if (target.kind !== "image") throw Error("Expected an image address");
    const { index } = target;
    const marker = spans[index];
    if (marker.type !== "block" || !readableMarker(marker.value))
      throw newerContent(
        "This image holds values from a newer version of Pages that this version can't read, so set_image can't change it. Remove it with delete_node.",
      );
    const attrs = { ...(marker.value.attrs as Record<string, A.MaterializeValue>) };
    if (op.asset_id !== undefined)
      attrs.src = new A.ImmutableString(imageAssetUrl(String(doc.page_id), op.asset_id));
    if (op.dark_asset_id === null) delete attrs.dark_src;
    else if (op.dark_asset_id !== undefined)
      attrs.dark_src = new A.ImmutableString(imageAssetUrl(String(doc.page_id), op.dark_asset_id));
    if (op.align === "inline") delete attrs.align;
    else if (op.align !== undefined) attrs.align = new A.ImmutableString(op.align);
    for (const key of ["alt", "title"] as const)
      if (op[key] !== undefined)
        attrs[key] = op[key] === null ? null : new A.ImmutableString(op[key]);
    spans[index] = { ...marker, value: { ...marker.value, attrs } };
    updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
    stampSpans(doc, spans);
    trace?.push({ type: "block", block_id: id, at: target.at });
    return { op: "set_image", node_id: op.node_id };
  }
  if (PASSAGE_OPS.has(op.op)) {
    const input = scoped(op, target);
    const edit =
      op.op === "replace_match"
        ? replaceMatch(doc, id, input, trace, context)
        : op.op === "format_match"
          ? formatMatch(doc, id, input, trace, context)
          : setNode(doc, id, input, trace, context);
    const { op: name, ...rest } = edit;
    return { op: name, node_id: op.node_id, ...rest };
  }
  if (op.op === "delete_node") {
    const last = at.through_node_id ?? target;
    if (target.kind === "table-row" || last.kind === "table-row") {
      const { count } = deleteTableRows(doc, op, { first: target, last }, trace, context.reads);
      return {
        op: "delete_node",
        node_id: op.node_id,
        ...(op.through_node_id !== undefined && {
          through_node_id: op.through_node_id,
          deleted: count,
        }),
        type: "table-row",
      };
    }
    if (target.kind === "list-item" || last.kind === "list-item") {
      const { count } = deleteListItems(doc, op, { first: target, last }, trace, context.reads);
      return {
        op: "delete_node",
        node_id: op.node_id,
        ...(op.through_node_id !== undefined && {
          through_node_id: op.through_node_id,
          deleted: count,
        }),
        type: "list-item",
      };
    }
    if (target.kind !== "node" || last.kind !== "node")
      throw Error("Expected top-level node addresses");
    return deleteNode(doc, op, { first: target, last }, context);
  }
  if (op.op === "replace_nodes" || op.op === "move_nodes") {
    const last = at.through_node_id ?? target;
    if (target.kind !== "node" || last.kind !== "node")
      throw Error("Expected top-level node addresses");
    if (op.op === "replace_nodes") return replaceNodes(doc, op, { first: target, last }, context);
    const anchor = at.after_node_id ?? null;
    if (anchor && anchor.kind !== "node") throw Error("Expected a top-level anchor");
    return moveNodes(
      doc,
      { after_node_id: op.after_node_id as string | null | undefined },
      { first: target, last, anchor },
      context,
    );
  }
  throw refused("op_unknown", "Unsupported edit operation");
}
/** Delete the top-level nodes `first` through `last` (or `first` alone),
 * one segment for each block the run reaches (model/node-range.ts): each
 * segment goes from its first node's marker through its last node's end, so
 * the nodes' text, marks and children go with them and their neighbours keep
 * their identity. Refused when a block ends up with fewer nodes than the
 * segment took from it: a list has no marker of its own to keep it apart, so
 * two alike on either side of the deleted run would join into one. A run
 * inside one block that takes all of its nodes leaves the one empty paragraph
 * a block always has, with a marker of its own, and keeps the block:
 * removing the block's map entry would discard what a peer writes into it
 * concurrently. A run across blocks removes the blocks it empties
 * (retireEmptied). */
function deleteNode(
  doc: Doc,
  op: Input,
  { first, last }: { first: ResolvedTopNode; last: ResolvedTopNode },
  { trace, touched, reads }: Pick<EditContext, "trace" | "touched" | "reads">,
) {
  const segments = rangeSegments(doc, first, last, reads, "delete_node", (message, field) =>
    Object.assign(Error(message), { status: 400, code: "invalid_delete", editField: field }),
  );
  const across = segments.length > 1;
  const order = across ? orderedBlockIds(doc) : [];
  // Every segment's nodes are read before any is written, so a run that
  // reaches content this build can't name is refused whole.
  const trees = segments.map(({ key }) => {
    const tree = reads.tree(key);
    // A node's type comes from the readable tree, which must name the same
    // nodes as the stored markers.
    try {
      nodeIds(doc, key, tree, reads.nodeIds(key));
    } catch {
      throw Object.assign(
        Error(
          "These nodes sit beside content this version of Pages reads differently from how it's stored, so delete_node can't remove them.",
        ),
        { code: "node_not_found" },
      );
    }
    return tree;
  });
  const type = readKind(trees[0].nodes[first.index]);
  let count = 0;
  const removed = new Set<string>();
  const tables = new Set<string>();
  for (const [i, segment] of segments.entries()) {
    const { key } = segment;
    const tree = trees[i];
    const held = tablesIn(reads.spans(key));
    A.splice(doc, textPath(key), segment.start, segment.end - segment.start);
    count += segment.count;
    touched.push(key);
    if (!doc.blocks[key].richText.length) {
      if (retireEmptied(doc, key, across)) removed.add(key);
      reads.wrote(key);
      for (const id of held) tables.add(id);
      continue;
    }
    reads.wrote(key);
    if (held.length) {
      const left = tablesIn(reads.spans(key));
      for (const id of held) if (!left.includes(id)) tables.add(id);
    }
    // Removing whole top-level nodes keeps the tree valid; check it anyway,
    // so a malformed result can never be committed.
    const result = reads.tree(key);
    if (result.nodes.length < tree.nodes.length - segment.count) {
      const name = (index: number) => readKind(tree.nodes[index]);
      const subject = segment.count === 1 ? "this node" : "these nodes";
      const pronoun = segment.count === 1 ? "it" : "them";
      // Throwing aborts the whole change, the splice included.
      throw Object.assign(
        Error(
          `delete_node would join the ${name(segment.index - 1)} before ${subject} and the ${name(segment.through + 1)} after ${pronoun} into one. Delete one of them first, earlier in the same batch, or replace the spanning run with replace_nodes.`,
        ),
        { code: "nodes_would_join" },
      );
    }
  }
  // Where the run was, in a block that is still there: the node that
  // followed it, or the end of what came before.
  const tail = segments[segments.length - 1];
  const head = segments[0];
  const place = !across
    ? { block_id: head.key, at: head.start }
    : !removed.has(tail.key)
      ? { block_id: tail.key, at: 0 }
      : !removed.has(head.key)
        ? { block_id: head.key, at: head.start }
        : (() => {
            const next = order.slice(order.indexOf(tail.key) + 1).find((key) => !removed.has(key));
            if (next !== undefined) return { block_id: next, at: 0 };
            const prev = order.slice(0, order.indexOf(head.key)).at(-1);
            return prev === undefined
              ? undefined
              : { block_id: prev, at: doc.blocks[prev].richText.length };
          })();
  if (place) trace?.push({ type: "block", ...place });
  return {
    op: "delete_node",
    node_id: op.node_id,
    ...(op.through_node_id !== undefined && {
      through_node_id: op.through_node_id,
      deleted: count,
    }),
    type,
    // The live tables whose dataframes went, for the host to take off the Page
    // (worker/table-tools.ts unplaceDeletedTables).
    ...(tables.size && { table_ids: [...tables] }),
  };
}
export function applyPageOperation(doc: Doc, options: EditOptions) {
  const result = applyOperation(doc, options);
  // Every write repairs a stamp left incomplete by concurrent first stamps.
  stampFeatures(doc);
  return result;
}
/** The block key an address names, or undefined, before any refusal. */
const blockOf = (index: AddressIndex, address: unknown) =>
  typeof address === "string" ? index.find(address)?.key : undefined;
/** The keys of the blocks that `op`'s run, node_id through through_node_id,
 * reaches (model/node-range.ts), before any refusal: the block of node_id
 * alone for an operation with no run. */
function runBlocks(index: AddressIndex, doc: Doc, op: Input): (string | undefined)[] {
  const first = blockOf(index, op.node_id);
  const last = blockOf(index, op.through_node_id);
  return first === undefined || last === undefined ? [first] : rangeBlocks(doc, first, last);
}
const INSERTS = new Set(["insert_markdown", "insert_image", "insert_node"]);
/** Whether operation `name` is an insert: it writes new nodes at a node
 * boundary and changes no node already stored. */
export const isInsert = (name: unknown): boolean => INSERTS.has(name as string);
/** What insert `op`'s after_node_id names in `index`'s document
 * (resolveAddress), or the value itself when it is null or omitted: the
 * Page's start or end, which names no node. Throws node_not_found or
 * wrong_address_kind as the insert does. */
export function resolveInsertAnchor(index: AddressIndex, doc: Doc, op: Input) {
  return resolveOperation(index, doc, op).after_node_id;
}

function applyOperation(
  doc: Doc,
  { operation, arguments: args = {}, trace, comments, sourceMediaType }: EditOptions,
) {
  // Comments are written to the comments document, never the Page.
  if (operation !== "edit_page") throw Error("Unsupported Page operation");
  if (!Array.isArray(args.operations))
    throw refused(
      "batch_invalid",
      typeof args.operations === "string"
        ? "operations must be a JSON array of operation objects, not a JSON string"
        : "Provide an array of up to 100 operations",
    );
  if (args.operations.length > 100) throw refused("batch_invalid", "Provide up to 100 operations");
  if (args.operations.some((op) => !op || typeof op !== "object" || Array.isArray(op)))
    throw refused("batch_invalid", "Each operation is an object with an op");
  const operations: Input[] = args.operations;
  for (const [i, op] of operations.entries()) forOperation(i, op, () => validateEditFields(op));
  // Each block is read once and kept for the batch's later operations on it
  // (model/block-reads.ts).
  const reads = blockReads(doc);
  const index = addressIndex(doc, reads);
  // Every block the batch edits has its markers repaired first, in this
  // change: nodes stored under parents no writer wrote get the parents they
  // are drawn with, and unmarked text gets its marker, so every node an
  // operation resolves has one. Repair changes no visible text or node, so
  // the matches and ids the caller read still hold.
  // An in-place insert's anchor block is repaired the same way, so no
  // unmarked text after the anchor is taken into the new nodes.
  for (const op of operations) {
    // An insert with no anchor has its edge block repaired here even when it
    // then falls back to a new block; the repair is the same normalization
    // any edit to that block makes. A run is repaired in every block it
    // reaches, so each of its segments opens on a node marker. A move writes
    // into its anchor's block as well. A null anchor is the start of the
    // Page, in its first block.
    const keys = INSERTS.has(op.op)
      ? [blockOf(index, op.after_node_id) ?? flowBlock(doc, op)]
      : runBlocks(index, doc, op);
    if (op.op === "move_nodes")
      keys.push(
        op.after_node_id === null ? orderedBlockIds(doc)[0] : blockOf(index, op.after_node_id),
      );
    for (const each of new Set(keys)) {
      if (each === undefined) continue;
      if (repairBlockMarkers(doc, each, reads)) reads.forget(each);
      index.forget(each);
    }
  }
  // Every address names something live, of the kind its operation takes,
  // before any operation runs.
  const imageTargets = new Set();
  const starts = operations.map((op, i) =>
    forOperation(i, op, () => {
      if (op.op === "set_image") {
        validateImageChange(op);
        if (imageTargets.has(op.node_id))
          throw refused("batch_invalid", "A batch cannot set the same image twice", "node_id");
        imageTargets.add(op.node_id);
      }
      return resolveOperation(index, doc, op);
    }),
  );
  // Every occurrence names a match in the batch's starting snapshot, the one
  // the caller read. Resolve them all before any operation runs.
  const anchors = operations.map((op, i) => {
    if (!PASSAGE_OPS.has(op.op) || op.occurrence === undefined) return undefined;
    const target = starts[i].node_id!;
    return forOperation(i, op, () => anchorOccurrence(doc, target.key, scoped(op, target), reads));
  });
  // An edge insert must not write over a blank block that a later operation
  // names a node in (model/flow-placement.ts). Capture the last use before
  // the batch starts writing.
  const lastNodeUse = new Map<string, number>();
  for (const [i, op] of operations.entries()) {
    for (const holding of [...runBlocks(index, doc, op), blockOf(index, op.after_node_id)])
      if (holding !== undefined) lastNodeUse.set(holding, i);
  }
  const budget = { writes: 0 };
  const edits = [];
  for (const [i, op] of operations.entries()) {
    // Resolved again where the batch has reached: an earlier operation can
    // move the node's range, or delete what this one names.
    const touched: string[] = [];
    const edit = forOperation(i, op, () =>
      applyEdit(doc, op, i ? resolveOperation(index, doc, op) : starts[i], {
        trace,
        touched,
        anchor: anchors[i],
        budget,
        comments,
        reads,
        lastNodeUse,
        operationIndex: i,
        sourceMediaType,
      }),
    );
    // reads.settle forgets any block whose write wasn't reported as a
    // mark/splice, notifying `index` automatically.
    reads.settle(touched);
    if (edit) edits.push(edit);
  }
  return { page_id: doc.page_id, ...(edits.length ? { edits } : {}) };
}
