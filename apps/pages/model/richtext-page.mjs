// @ts-check
// Page block writers and readers: a block's Markdown projection, and the
// writes that replace a block's rich text from Markdown, an image or a node.
import * as A from "@automerge/automerge/slim";
import { updateSpansConfig } from "./marks.mjs";
import { stampSpans } from "./schema-features.mjs";
import { DATAFRAME_BLOCK, dataframeAttrs } from "../shared/dataset-assets.mjs";
import { VIEW_BLOCK, readViewNode } from "../shared/views.mjs";
import {
  decode,
  schema,
  Paragraph,
  PagesImage,
  PagesDataframe,
  PagesView,
} from "./wordgard-doc.mjs";
import { parseAgentMarkdown, parseMarkdown } from "./markdown-import.mjs";
import { textPath, updateSpansExactly } from "./richtext-format.mjs";
import { pageSpans } from "./richtext-spans.mjs";
import { nativeRead, readMarkdown } from "./native-read.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("../types/pages.d.ts").PageBlock} PageBlock
 * @typedef {import("./block-reads.mjs").BlockReads} BlockReads
 * @typedef {{
 *   src: string;
 *   dark_src?: string | null;
 *   alt: string;
 *   title?: string | null;
 *   align?: string;
 * }} ImageSpansInput
 */

/** @param {A.Doc<PageDoc>} doc */
const stampable = (doc) =>
  /** @type {import("./schema-features.mjs").StampableDoc} */ (/** @type {unknown} */ (doc));

/** A block's Markdown projection. `pageId` is the Page holding the block; a
 * dataframe naming another Page's asset then reads as an unknown-node
 * notice. The read projection does not change or validate stored content.
 * @param {A.Doc<{ richText: string }>} block
 * @param {string} [pageId]
 * @returns {string}
 */
export function blockMarkdown(block, pageId) {
  return readMarkdown(nativeRead(block, pageId).nodes);
}

// Agent-written Markdown refuses math and HTML (`parseAgentMarkdown`); pass
// `literal: true` for stored source, which keeps them as text instead.
/**
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {string} source
 * @param {{ literal?: boolean }} [options]
 * @returns {void}
 */
export function setRichMarkdown(doc, id, source, { literal = false } = {}) {
  const spans = literal ? pageSpans(parseMarkdown(source)) : markdownSpans(source);
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
  stampSpans(stampable(doc), spans);
}
/** The encoded spans of agent-written Markdown.
 * @param {string} source
 * @returns {A.Span[]}
 */
export const markdownSpans = (source) => pageSpans(parseAgentMarkdown(source));
/** The encoded spans of one paragraph holding one image. Alt text is
 * content, never Markdown syntax, so the embed is built directly.
 * @param {ImageSpansInput} input
 * @returns {A.Span[]}
 */
export function imageSpans({ src, dark_src = null, alt, title = null, align = "inline" }) {
  const attrs = {
    src,
    alt,
    title,
    ...(align === "inline" ? {} : { align }),
    ...(dark_src == null ? {} : { dark_src }),
  };
  return pageSpans(schema.doc([Paragraph.create([PagesImage.of(attrs)])]));
}
/** The encoded spans of one node with no Markdown form: a dataframe or a
 * view.
 * @param {{ type: string; attrs: unknown }} input
 * @returns {A.Span[]}
 */
export function nodeSpans({ type, attrs }) {
  const view = type === VIEW_BLOCK ? readViewNode(attrs) : null;
  const node =
    type === DATAFRAME_BLOCK
      ? PagesDataframe.of(dataframeAttrs(attrs))
      : view
        ? PagesView.of(view)
        : null;
  if (!node) throw Error(`Unsupported node type: ${type}`);
  return pageSpans(schema.doc([node]));
}
/** Repair block `id`'s markers in place, inside the caller's change, so
 * the block stores what every reader draws. Two repairs, in one pass:
 *
 * - Adjusted nesting: a node marker whose parents no writer wrote (decode
 *   in model/wordgard-doc.mjs re-homed it, or dropped or skipped a parent)
 *   gets the parents it is drawn with. The tree every reader draws doesn't
 *   change. The markers keep their identity, so their node ids stay, unless
 *   Automerge can't store a marker's parents in place (updateSpansExactly):
 *   that marker is replaced, and its node id changes.
 * - Unmarked text, which a merge can leave with no marker opening it, gets
 *   the markers a writer writes. Each goes in before the text, which keeps
 *   its characters, marks and comment anchors.
 *
 * A block decode draws only in part because it holds content from a newer
 * build (`newer` and `lossy`) is left alone. A container whose own marker a
 * merge deleted (decode's `rebuilt`) is left as it is too: every reader
 * draws it from its surviving child's parents and names it by that child's
 * marker, so restoring its marker would only move its node id. Returns
 * whether it wrote. `reads`, a batch's reads (model/block-reads.mjs),
 * supplies the block's spans; the caller drops them when this writes.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {BlockReads} [reads]
 * @returns {boolean}
 */
export function repairBlockMarkers(doc, id, reads) {
  const path = textPath(id);
  let spans = reads ? reads.spans(id) : A.spans(doc, path);
  let decoded = reads ? reads.decoded(id) : decode(spans);
  if (decoded.lossy && decoded.newer) return false;
  let wrote = false;
  if (decoded.moved.length) {
    /** @type {Map<number, readonly string[]>} */
    const drawn = new Map(
      decoded.moved.map((/** @type {{ at: number; parents: readonly string[] }} */ entry) => [
        entry.at,
        entry.parents,
      ]),
    );
    let at = 0;
    /** @type {A.Span[]} */
    const repaired = spans.map((span) => {
      const parents = span.type === "block" ? drawn.get(at) : undefined;
      at += span.type === "text" ? span.value.length : 1;
      if (!parents || span.type !== "block") return span;
      return {
        ...span,
        value: {
          ...span.value,
          parents: parents.map((name) => new A.ImmutableString(name)),
        },
      };
    });
    updateSpansExactly(doc, path, repaired, updateSpansConfig);
    stampSpans(stampable(doc), repaired);
    wrote = true;
    spans = A.spans(doc, path);
    decoded = decode(spans);
    if (decoded.lossy) return wrote;
  }
  for (const { at, markers } of [...decoded.unmarked].reverse())
    markers.forEach(
      (
        /** @type {{ type: string; parents: readonly string[] }} */ marker,
        /** @type {number} */ i,
      ) =>
        A.splitBlock(doc, path, at + i, {
          type: new A.ImmutableString(marker.type),
          parents: marker.parents.map((parent) => new A.ImmutableString(parent)),
          attrs: {},
          isEmbed: false,
        }),
    );
  return wrote || decoded.unmarked.length > 0;
}
/** Write one empty paragraph, with its marker, as a block's whole content.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @returns {void}
 */
export function setRichEmpty(doc, id) {
  const spans = pageSpans(schema.doc([Paragraph.create([])]));
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
}
/**
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {ImageSpansInput} image
 * @returns {void}
 */
export function setRichImage(doc, id, image) {
  const spans = imageSpans(image);
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
  stampSpans(stampable(doc), spans);
}
/** Write one node with no Markdown form as a block's whole content.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {{ type: string; attrs: unknown }} node
 * @returns {void}
 */
export function setRichNode(doc, id, node) {
  const spans = nodeSpans(node);
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
  stampSpans(stampable(doc), spans);
}

/** A block as a response carries it. The map key is the block's id.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @returns {{ id: string; position: unknown; markdown: string }}
 */
export function projectedBlock(doc, id) {
  const block = doc.blocks[id];
  return { id, position: block.position, markdown: blockMarkdown(block, doc.page_id) };
}
