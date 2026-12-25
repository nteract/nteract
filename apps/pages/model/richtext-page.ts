// Page block writers and readers: a block's Markdown projection, and the
// writes that replace a block's rich text from Markdown, an image or a node.
import * as A from "@automerge/automerge/slim";
import { setFootnote } from "./footnotes.ts";
import { updateSpansConfig } from "./marks.ts";
import { stampSpans } from "./schema-features.ts";
import { DATAFRAME_BLOCK, dataframeAttrs } from "../shared/dataset-assets.ts";
import { VIEW_BLOCK, readViewNode } from "../shared/views.ts";
import { LIVE_TABLE_BLOCK, readLiveTableNode } from "../shared/live-tables.ts";
import {
  decode,
  schema,
  Paragraph,
  PagesImage,
  PagesDataframe,
  PagesView,
  PagesLiveTable,
} from "./wordgard-doc.ts";
import { parseAgentMarkdown, parseMarkdown } from "./markdown-import.ts";
import { textPath, updateSpansExactly } from "./richtext-format.ts";
import { pageSpans } from "./richtext-spans.ts";
import { nativeRead, readMarkdown } from "./native-read.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;

export type PageBlock = import("../types/pages.d.ts").PageBlock;

export type BlockReads = import("./block-reads.ts").BlockReads;

export type ImageSpansInput = {
  src: string;
  dark_src?: string | null;
  alt: string;
  title?: string | null;
  align?: string;
};

/**
 * A block's Markdown projection. `pageId` is the Page holding the block; a
 * dataframe naming another Page's asset then reads as an unknown-node
 * notice. The read projection does not change or validate stored content.
 */
export function blockMarkdown(block: A.Doc<{ richText: string }>, pageId?: string): string {
  return readMarkdown(nativeRead(block, pageId).nodes);
}

// Agent-written Markdown refuses math and HTML (`parseAgentMarkdown`); pass
// `literal: true` for stored source, which keeps them as text instead.

export function setRichMarkdown(
  doc: A.Doc<PageDoc>,
  id: string,
  source: string,
  { literal = false }: { literal?: boolean } = {},
): void {
  const spans = literal ? pageSpans(parseMarkdown(source)) : markdownSpans(source, doc);
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
  stampSpans(doc, spans);
}

/**
 * The encoded spans of agent-written Markdown.
 */
export const markdownSpans = (source: string, doc?: PageDoc): A.Span[] =>
  pageSpans(
    parseAgentMarkdown(
      source,
      doc ? { defineFootnote: (id, body) => setFootnote(doc, id, body) } : {},
    ),
  );

/**
 * The encoded spans of one paragraph holding one image. Alt text is
 * content, never Markdown syntax, so the embed is built directly.
 */
export function imageSpans({
  src,
  dark_src = null,
  alt,
  title = null,
  align = "inline",
}: ImageSpansInput): A.Span[] {
  const attrs = {
    src,
    alt,
    title,
    ...(align === "inline" ? {} : { align }),
    ...(dark_src == null ? {} : { dark_src }),
  };
  return pageSpans(schema.doc([Paragraph.create([PagesImage.of(attrs)])]));
}

/**
 * The encoded spans of one node with no Markdown form: a dataframe, a view
 * or a live table.
 */
export function nodeSpans({ type, attrs }: { type: string; attrs: unknown }): A.Span[] {
  const view = type === VIEW_BLOCK ? readViewNode(attrs) : null;
  const table = type === LIVE_TABLE_BLOCK ? readLiveTableNode(attrs) : null;
  const node =
    type === DATAFRAME_BLOCK
      ? PagesDataframe.of(dataframeAttrs(attrs))
      : view
        ? PagesView.of(view)
        : table
          ? PagesLiveTable.of(table)
          : null;
  if (!node) throw Error(`Unsupported node type: ${type}`);
  return pageSpans(schema.doc([node]));
}

/**
 * Repair block `id`'s markers in place, inside the caller's change, so
 * the block stores what every reader draws. Two repairs, in one pass:
 *
 * - Adjusted nesting: a node marker whose parents no writer wrote (decode
 *  in model/wordgard-doc.ts re-homed it, or dropped or skipped a parent)
 *  gets the parents it is drawn with. The tree every reader draws doesn't
 *  change. The markers keep their identity, so their node ids stay, unless
 *  Automerge can't store a marker's parents in place (updateSpansExactly):
 *  that marker is replaced, and its node id changes.
 * - Unmarked text, which a merge can leave with no marker opening it, gets
 *  the markers a writer writes. Each goes in before the text, which keeps
 *  its characters, marks and comment anchors.
 *
 * A block decode draws only in part because it holds content from a newer
 * build (`newer` and `lossy`) is left alone. A container whose own marker a
 * merge deleted (decode's `rebuilt`) is left as it is too: every reader
 * draws it from its surviving child's parents and names it by that child's
 * marker, so restoring its marker would only move its node id. Returns
 * whether it wrote. `reads`, a batch's reads (model/block-reads.ts),
 * supplies the block's spans; the caller drops them when this writes.
 */
export function repairBlockMarkers(doc: A.Doc<PageDoc>, id: string, reads?: BlockReads): boolean {
  const path = textPath(id);
  let spans = reads ? reads.spans(id) : A.spans(doc, path);
  let decoded = reads ? reads.decoded(id) : decode(spans);
  if (decoded.lossy && decoded.newer) return false;
  let wrote = false;
  if (decoded.moved.length) {
    const drawn: Map<number, readonly string[]> = new Map(
      decoded.moved.map((entry: { at: number; parents: readonly string[] }) => [
        entry.at,
        entry.parents,
      ]),
    );
    let at = 0;

    const repaired: A.Span[] = spans.map((span) => {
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
    stampSpans(doc, repaired);
    wrote = true;
    spans = A.spans(doc, path);
    decoded = decode(spans);
    if (decoded.lossy) return wrote;
  }
  for (const { at, markers } of [...decoded.unmarked].reverse())
    markers.forEach((marker: { type: string; parents: readonly string[] }, i: number) =>
      A.splitBlock(doc, path, at + i, {
        type: new A.ImmutableString(marker.type),
        parents: marker.parents.map((parent) => new A.ImmutableString(parent)),
        attrs: {},
        isEmbed: false,
      }),
    );
  return wrote || decoded.unmarked.length > 0;
}

/**
 * Write one empty paragraph, with its marker, as a block's whole content.
 */
export function setRichEmpty(doc: A.Doc<PageDoc>, id: string): void {
  const spans = pageSpans(schema.doc([Paragraph.create([])]));
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
}

export function setRichImage(doc: A.Doc<PageDoc>, id: string, image: ImageSpansInput): void {
  const spans = imageSpans(image);
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
  stampSpans(doc, spans);
}

/**
 * Write one node with no Markdown form as a block's whole content.
 */
export function setRichNode(
  doc: A.Doc<PageDoc>,
  id: string,
  node: { type: string; attrs: unknown },
): void {
  const spans = nodeSpans(node);
  updateSpansExactly(doc, textPath(id), spans, updateSpansConfig);
  stampSpans(doc, spans);
}

/**
 * A block as a response carries it. The map key is the block's id.
 */
export function projectedBlock(
  doc: A.Doc<PageDoc>,
  id: string,
): { id: string; position: unknown; markdown: string } {
  const block = doc.blocks[id];
  return { id, position: block.position, markdown: blockMarkdown(block, doc.page_id) };
}
