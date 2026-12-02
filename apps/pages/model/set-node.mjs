// @ts-check
// set_node: change a rich-text node's type or attributes without rewriting
// its text.
//
// A node is the paragraph, heading, list item, code block or table cell whose
// block marker governs the addressed text. set_node rewrites that marker (or,
// for a column-scoped attribute, every cell marker in its table column) in
// place through updateSpans, the same path the browser editor writes. Text
// characters, marks and comment anchors keep their CRDT identity, and the
// marker keeps its own.
//
// The shape is `{ type?, attrs? }`, with type and attribute names from
// model/node-registry.mjs: the same names read_page reports. A top-level
// checked, language, heading_level or align is refused with the typed field
// that replaces it.
import * as A from "@automerge/automerge/slim";
import { markerParents, textPath, updateSpansExactly } from "./richtext-format.mjs";
import { unreadableMarker } from "./wordgard-doc.mjs";
import { newerContent, readableMarker, refuseUnreadableText } from "./richtext-spans.mjs";
import { updateSpansConfig } from "./marks.mjs";
import { locateRange, withinListItem } from "./replace-match.mjs";
import { refused } from "./edit-refusals.mjs";
import {
  ALIGNMENTS,
  markerName,
  markerType,
  SETTABLE_ATTRS,
  nodeLabel,
  nodeType,
  pluralLabel,
  retypeTargets,
  settableAttr,
} from "./node-registry.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("./block-reads.mjs").BlockReads} BlockReads
 * @typedef {import("./replace-match.mjs").OccurrenceAnchor} OccurrenceAnchor
 * @typedef {import("./replace-match.mjs").ListItemScope} ListItemScope
 * @typedef {import("./replace-match.mjs").NodeRangeScope} NodeRangeScope
 * @typedef {import("./replace-match.mjs").TextTraceEntry} TextTraceEntry
 * @typedef {Extract<A.Span, { type: "block" }>} BlockSpan
 * @typedef {boolean | number | string | null} NormalizedAttrValue
 * @typedef {{ type?: string; attrs: Record<string, NormalizedAttrValue> }} ValidatedNodeChange
 * @typedef {{
 *   type?: unknown;
 *   attrs?: unknown;
 *   match_text?: unknown;
 *   context_before?: unknown;
 *   context_after?: unknown;
 *   occurrence?: unknown;
 *   all?: unknown;
 *   [key: string]: unknown;
 *   [withinListItem]?: ListItemScope;
 * }} SetNodeInput
 */

/** Top-level fields set_node refuses, each with the typed field to use. */
export const REFUSED_FIELDS = Object.freeze({
  checked: "attrs.checked",
  language: "attrs.language",
  heading_level: 'type "heading" with attrs.level, or type "paragraph"',
  align: "attrs.align",
});
/** Agent names set_node's attrs take, from the registry. */
export const NODE_ATTRS = Object.freeze(Object.keys(SETTABLE_ATTRS));
export { ALIGNMENTS };
const MAX_LANGUAGE = 64;
const RETYPES = retypeTargets("paragraph");

/** @param {string} message */
const invalidAttr = (message) => refused("field_invalid", message, "attrs");
/** A settable attribute value, normalized for storage, or a thrown refusal.
 * @param {string} name
 * @param {unknown} value
 * @returns {NormalizedAttrValue}
 */
function attrValue(name, value) {
  const { spec } = SETTABLE_ATTRS[name];
  if (spec.type === "boolean") {
    if (typeof value !== "boolean") throw invalidAttr(`${name} takes true or false`);
    return value;
  }
  if (spec.type === "integer") {
    const min = spec.min ?? -Infinity;
    const max = spec.max ?? Infinity;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
      throw invalidAttr(`${name} takes an integer from ${spec.min} to ${spec.max}`);
    return value;
  }
  if (spec.type === "enum") {
    if (value === null && spec.nullable) return null;
    const values = spec.values ?? [];
    if (typeof value !== "string" || !values.includes(value))
      throw invalidAttr(`${name} takes ${values.join(", ")}${spec.nullable ? " or null" : ""}`);
    return value;
  }
  if (spec.type === "language") {
    if (typeof value !== "string") throw invalidAttr(`${name} must be a string`);
    const language = value.trim();
    const control = [...language].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
    if (language.length > MAX_LANGUAGE || control || language.includes("`"))
      throw invalidAttr(
        `${name} must be at most ${MAX_LANGUAGE} characters, without backticks or line breaks`,
      );
    return language;
  }
  throw invalidAttr(`set_node can't set ${name}`);
}

/** Validate set_node's change. Returns `{ type?, attrs }`, with attr values
 * normalized for storage.
 * @param {Record<string, unknown>} input
 * @returns {ValidatedNodeChange}
 */
export function nodeChange(input) {
  for (const [field, use] of Object.entries(REFUSED_FIELDS))
    if (input[field] !== undefined)
      throw refused(
        "field_unexpected",
        `set_node takes type and attrs, not a top-level ${field}; use ${use}`,
        field,
      );
  const type = input.type;
  const attrs = input.attrs ?? {};
  if (type !== undefined && (typeof type !== "string" || !RETYPES.includes(type)))
    throw refused("field_invalid", `set_node's type takes ${RETYPES.join(" or ")}`, "type");
  if (!attrs || typeof attrs !== "object" || Array.isArray(attrs))
    throw invalidAttr("set_node's attrs must be an object");
  const attrRecord = /** @type {Record<string, unknown>} */ (attrs);
  const names = Object.keys(attrRecord);
  if (type === undefined && !names.length)
    throw invalidAttr(`set_node takes type, attrs (${NODE_ATTRS.join(", ")}), or both`);
  /** @type {Record<string, NormalizedAttrValue>} */
  const values = {};
  for (const name of names) {
    if (!Object.hasOwn(SETTABLE_ATTRS, name))
      throw invalidAttr(`set_node's attrs take ${NODE_ATTRS.join(", ")}; ${name} isn't one`);
    values[name] = attrValue(name, attrRecord[name]);
  }
  return { ...(type !== undefined && { type }), attrs: values };
}

/** The spans array index of the block marker governing native offset `at`.
 * The write marks a block's unmarked text before it runs (page.mjs), so a
 * marker governs every character. Inline
 * embeds (a hard break, an image) take a position but govern nothing: text
 * after a line break still belongs to the node before it.
 * @param {readonly A.Span[]} spans
 * @param {number} at
 * @returns {number}
 */
function governingMarker(spans, at) {
  let pos = 0,
    index = -1;
  for (let i = 0; i < spans.length && pos <= at; i++) {
    const span = spans[i];
    if (span.type === "block") {
      if (!span.value.isEmbed) index = i;
      pos += 1;
    } else pos += span.value.length;
  }
  if (index < 0) throw Error("set_node found no marker for this text");
  return index;
}

/** @param {BlockSpan} span */
const spanType = (span) => markerType(span.value);
/** @param {BlockSpan} span */
const parentsOf = (span) => markerParents(span.value);

/** The spans index of the marker set_node changes for text that marker
 * `index` governs: that marker, or the container whose first paragraph it
 * opens, for a container whose marker governs that paragraph
 * (`governsFirstParagraph` in node-registry.mjs): a task is checked through
 * its text, and a list item's first paragraph isn't retyped on its own.
 * @param {readonly A.Span[]} spans
 * @param {number} index
 * @returns {number}
 */
function targetMarker(spans, index) {
  const marker = spans[index];
  if (marker.type !== "block" || spanType(marker) !== "paragraph") return index;
  const container = spans[index - 1];
  if (container?.type !== "block" || container.value.isEmbed) return index;
  const type = spanType(container);
  const own = parentsOf(container),
    parents = parentsOf(marker);
  const firstChild =
    parents.length === own.length + 1 &&
    parents.at(-1) === type &&
    own.every((parent, i) => parent === parents[i]);
  return firstChild && nodeType(type)?.governsFirstParagraph ? index - 1 : index;
}
// Table cells are the markers a column-scoped attribute (align) sets.
const COLUMN_BLOCKS = new Set(SETTABLE_ATTRS.align.blocks);
/** @param {A.Span | undefined} span */
const isCell = (span) => span?.type === "block" && COLUMN_BLOCKS.has(spanType(span) ?? "");

/** Spans indexes of every cell marker in the same table column as the cell
 * marker at `index`. Rows and cells follow their table's marker in order;
 * tables can't nest, because cells hold only inline content.
 * @param {readonly A.Span[]} spans
 * @param {number} index
 * @returns {number[]}
 */
function columnCells(spans, index) {
  /** @type {number[][][]} */
  const tables = [];
  /** @type {number[] | null} */
  let row = null;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (span.type !== "block") continue;
    const type = spanType(span);
    if (type === "table") {
      tables.push([]);
      row = null;
    } else if (type === "table-row") {
      row = [];
      tables.at(-1)?.push(row);
    } else if (isCell(span)) row?.push(i);
  }
  for (const rows of tables)
    for (const cells of rows) {
      const column = cells.indexOf(index);
      if (column >= 0) return rows.map((cells) => cells[column]).filter((i) => i !== undefined);
    }
  throw Error("set_node couldn't find this cell's table");
}

/**
 * @param {BlockSpan} span
 * @param {Record<string, A.MaterializeValue>} attrs
 * @param {A.MaterializeValue} [type]
 * @returns {BlockSpan}
 */
const withAttrs = (span, attrs, type = span.value.type) => ({
  type: "block",
  value: { ...span.value, type, attrs },
});

/** Find the index in `spans` of the block marker at Automerge offset `offset`.
 * @param {readonly A.Span[]} spans
 * @param {number} offset
 * @returns {number}
 */
function markerIndexAt(spans, offset) {
  let pos = 0;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (pos === offset && span.type === "block") return i;
    pos += span.type === "text" ? span.value.length : 1;
  }
  return -1;
}

/** Change the type or attributes of the node that holds match_text, or of a
 * list item addressed directly by its item `node_id` (e.g. toggling a task).
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {SetNodeInput} input
 * @param {TextTraceEntry[]} [trace]
 * @param {{ anchor?: OccurrenceAnchor; reads?: BlockReads }} [options]
 * @returns {{ op: "set_node"; matched: 1; cells?: number }}
 */
export function setNode(doc, id, input, trace, { anchor, reads } = {}) {
  const change = nodeChange(input);
  const path = textPath(id);
  const spans = A.spans(doc, path);
  /** @type {number} */
  let start;
  /** @type {number} */
  let end;
  /** @type {number} */
  let index;
  if (input[withinListItem] && input.match_text === undefined) {
    for (const field of ["context_before", "context_after", "occurrence", "all"]) {
      if (input[field] !== undefined)
        throw refused(
          "field_invalid",
          `set_node on a list item without match_text does not take ${field}`,
          field,
        );
    }
    const item = input[withinListItem];
    if (item.outerAt === null || item.outerAt === undefined)
      throw refused("node_type_mismatch", "This list item has no editable item marker", "node_id");
    index = markerIndexAt(spans, item.outerAt);
    if (index < 0)
      throw refused("node_type_mismatch", "This list item has no editable item marker", "node_id");
    start = item.start;
    end = item.end;
  } else {
    ({ start, end } = locateRange(doc, id, { ...input, op: "set_node" }, anchor, reads));
    refuseUnreadableText(spans, start, "set_node");
    index = targetMarker(spans, governingMarker(spans, start));
  }
  const marker = spans[index];
  if (marker.type !== "block" || !readableMarker(marker.value))
    throw newerContent(
      "match_text is in a node from a newer version of Pages that this version can't read, so set_node can't change it. Remove the node with delete_node.",
    );
  const result = { op: /** @type {const} */ ("set_node"), matched: /** @type {const} */ (1) };
  const names = Object.keys(change.attrs);
  const current = spanType(marker);
  /**
   * @param {string} label
   * @param {readonly string[]} blocks
   * @returns {never}
   */
  const refuse = (label, blocks) => {
    throw refused(
      "node_type_mismatch",
      `${label} applies to ${pluralLabel(blocks)}; match_text is in ${nodeLabel(current)}`,
      label === "type" ? "type" : "attrs",
    );
  };
  const target = change.type ?? current ?? "";
  if (target !== current && !retypeTargets(current).includes(target))
    refuse("type", retypeTargets(target));
  // A retype drops the attributes the old type registers (a heading's level)
  // and keeps the rest, including any a newer build wrote.
  const rawAttrs =
    /** @type {Record<string, A.MaterializeValue> | undefined} */ (marker.value.attrs);
  /** @type {Record<string, A.MaterializeValue>} */
  const attrs = { ...rawAttrs };
  const currentType = nodeType(current);
  if (target !== current && currentType)
    for (const stored of Object.keys(currentType.attrs)) delete attrs[stored];
  // Column-scoped attributes, by stored name, written to every cell below.
  /** @type {Record<string, NormalizedAttrValue>} */
  const column = {};
  for (const name of names) {
    const found = settableAttr(target, name);
    if (!found && target !== current)
      // A retype: name the type the node would become, not the one it is.
      throw refused(
        "node_type_mismatch",
        `type ${target} has no ${name}; ${name} applies to ${pluralLabel(SETTABLE_ATTRS[name].blocks)}`,
        "attrs",
      );
    if (!found) refuse(name, SETTABLE_ATTRS[name].blocks);
    const value = change.attrs[name];
    if (found.spec.scope === "column") {
      column[found.stored] = value;
      continue;
    }
    if (value === null) delete attrs[found.stored];
    else attrs[found.stored] = typeof value === "string" ? new A.ImmutableString(value) : value;
  }
  // A type that requires an attribute gets it from the change, or from the
  // node when it already has that type.
  const targetType = nodeType(target);
  if (targetType)
    for (const [stored, spec] of Object.entries(targetType.attrs))
      if (spec.required && attrs[stored] === undefined)
        throw invalidAttr(`${target} needs attrs.${spec.agent ?? stored}`);
  // Every marker this write touches must read as stored: a column
  // alignment reaches cells the match isn't in.
  const columnTargets = Object.keys(column).length ? columnCells(spans, index) : [];
  if (
    columnTargets.some((cell) => {
      const cellSpan = spans[cell];
      return cellSpan.type !== "block" || !readableMarker(cellSpan.value);
    })
  )
    throw newerContent(
      "This table column holds a cell from a newer version of Pages that this version can't read, so set_node can't align it. Remove the table with delete_node.",
    );
  const typeValue = target === current ? marker.value.type : new A.ImmutableString(target);
  spans[index] = withAttrs(marker, attrs, typeValue);
  const written = [index];
  if (columnTargets.length) {
    for (const cell of columnTargets) {
      const cellSpan = spans[cell];
      if (cellSpan.type !== "block") continue;
      written.push(cell);
      const rawCellAttrs =
        /** @type {Record<string, A.MaterializeValue> | undefined} */ (cellSpan.value.attrs);
      /** @type {Record<string, A.MaterializeValue>} */
      const cellAttrs = { ...rawCellAttrs };
      for (const [stored, value] of Object.entries(column))
        if (value === null) delete cellAttrs[stored];
        else cellAttrs[stored] = new A.ImmutableString(String(value));
      spans[cell] = withAttrs(cellSpan, cellAttrs);
    }
  }
  // Every reader draws a marker it can't read as a notice, so nothing
  // downstream refuses one. A marker this write leaves unreadable (a stored
  // attribute a newer build wrote that this one can't read) is refused here.
  // A type or parent that isn't a name, or parents that aren't a list, would
  // be written back as stored: refused too.
  /** @param {Record<string, A.MaterializeValue>} value */
  const unwritable = (value) =>
    unreadableMarker(value) ||
    markerType(value) === null ||
    !Array.isArray(value.parents) ||
    value.parents.some((parent) => markerName(parent) === null);
  if (
    written.some((i) => {
      const span = spans[i];
      return span.type !== "block" || unwritable(span.value);
    })
  )
    throw newerContent(
      `set_node can't write ${nodeLabel(target)} with attributes or parents this version of Pages can't read, which a newer version wrote. Remove the node with delete_node.`,
    );
  updateSpansExactly(doc, path, spans, updateSpansConfig);
  trace?.push({ type: "text", block_id: id, start, end });
  const cells = written.length - 1;
  return { ...result, ...(cells ? { cells } : {}) };
}
