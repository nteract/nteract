// @ts-check
// Page block writers and readers: a block's Markdown projection, and the
// writes that replace a block's rich text from Markdown, an image or a node.
import { markerType } from "./node-registry.mjs";
import * as A from "@automerge/automerge/slim";
import { updateSpansConfig } from "./marks.mjs";
import { stampSpans } from "./schema-features.mjs";
import { imageAttrs } from "./image-attrs.mjs";
import {
  DATAFRAME_BLOCK,
  dataframeAttrs,
  dataframeLine,
  parseAssetPath,
  readDataframe,
} from "../shared/dataset-assets.mjs";
import { VIEW_BLOCK, readViewNode, viewLine } from "../shared/views.mjs";
import {
  decode,
  schema,
  Paragraph,
  PagesImage,
  PagesDataframe,
  PagesView,
  PagesLink,
} from "./wordgard-doc.mjs";
import { parseAgentMarkdown, parseMarkdown } from "./markdown-import.mjs";
import { markerParents, textPath, updateSpansExactly } from "./richtext-format.mjs";
import { pageSpans, richDoc } from "./richtext-spans.mjs";
import { nativeRead, readMarkdown, readKind } from "./native-read.mjs";
import { dataframeLabel, unknownNodeNotice } from "./richtext-notices.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("../types/pages.d.ts").PageBlock} PageBlock
 * @typedef {import("../types/pages.d.ts").PagesSourceBinding} PagesSourceBinding
 * @typedef {import("./block-reads.mjs").BlockReads} BlockReads
 * @typedef {import("wordgard/doc").Node} WordgardNode
 * @typedef {import("wordgard/doc").Leaf} WordgardLeaf
 * @typedef {{ text: string; href: string | null }} KeptNodeLine
 * @typedef {{
 *   type: unknown;
 *   name: string;
 *   one: string;
 *   line(param: unknown): KeptNodeLine | null;
 *   looksLike(line: KeptNodeLine): boolean;
 *   insert: string;
 * }} KeptNodeKind
 * @typedef {{
 *   node: WordgardLeaf;
 *   path: string;
 *   instance: string;
 *   kind: KeptNodeKind;
 *   occurrence: number | null;
 * }} KeptNodeEntry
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

// Rich writers stamp the schema features their spans need in the same change.
/**
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {A.Span[]} spans
 * @returns {void}
 */
function writeMarkdownSpans(doc, id, spans) {
  // Compare stored values, not their Markdown or tolerant read projection.
  // Keep marker/attribute representation and every hidden field significant.
  /**
   * @param {unknown} value
   * @returns {unknown}
   */
  const key = (value) => {
    if (A.isImmutableString(value)) return ["immutable", String(value)];
    if (Array.isArray(value)) return ["array", value.map(key)];
    if (value && typeof value === "object") {
      const record = /** @type {Record<string, unknown>} */ (value);
      return [
        "object",
        Object.keys(record)
          .sort()
          .map((name) => [name, key(record[name])]),
      ];
    }
    return [typeof value, value];
  };
  /** @param {readonly A.Span[]} input */
  const runs = (input) => {
    /** @type {A.Span[]} */
    const out = [];
    for (const span of input) {
      if (span.type !== "text") {
        out.push(span);
        continue;
      }
      const last = out.at(-1),
        marks = span.marks ?? {};
      if (last?.type === "text" && JSON.stringify(key(last.marks)) === JSON.stringify(key(marks)))
        last.value += span.value;
      else if (span.value) out.push({ type: "text", value: span.value, marks });
    }
    return JSON.stringify(key(out));
  };
  const path = textPath(id);
  // A rewrite that restores the stored runs writes nothing, not even the
  // schema stamp. Only exact restored runs qualify: markers and their attrs
  // compare as stored.
  if (runs(A.spans(doc, path)) === runs(spans)) return;
  updateSpansExactly(doc, path, spans, updateSpansConfig);
  stampSpans(stampable(doc), spans);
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

// The nodes with no Markdown form that a rewrite keeps, each read back as a
// line of its own: `line(param)` is that line's `{ text, href }`, a link
// (a dataframe's) or plain text with `href` null (a view's), or null for
// attrs this build can't read; `looksLike(line)` is true for a line
// that reads as one of them; the rest name it in a refusal.
/** @type {readonly KeptNodeKind[]} */
const KEPT_NODES = Object.freeze([
  {
    type: PagesDataframe,
    name: DATAFRAME_BLOCK,
    one: "a dataframe",
    line: (param) => {
      if (!readDataframe(param)) return null;
      const attrs =
        /** @type {{ title?: string | null; binding?: PagesSourceBinding; src?: string }} */ (
          param
        );
      if (attrs.binding) {
        const text = dataframeLine(attrs);
        return text === null ? null : { text, href: null };
      }
      return { text: dataframeLabel(attrs.title), href: attrs.src ?? null };
    },
    looksLike: (line) => /^Dataframe(: .*)?$/.test(line.text) && parseAssetPath(line.href) !== null,
    insert: "insert_node with its asset_id or binding",
  },
  {
    type: PagesView,
    name: VIEW_BLOCK,
    one: "a view",
    line: (param) => {
      const view = readViewNode(param);
      return view ? { text: viewLine(view.view_id), href: null } : null;
    },
    // Its line is text, which a person may also write: one that brings no
    // stored view back is prose, never refused.
    looksLike: () => false,
    insert: "insert_node with its view_id",
  },
]);
/** @param {WordgardNode} node */
const keptKind = (node) => KEPT_NODES.find((kind) => kind.type === node.type);
/** @param {string} text */
const capital = (text) => text[0].toUpperCase() + text.slice(1);

/**
 * Rewrite a block from agent Markdown, keeping its dataframes and views.
 * Applies only when the block holds one; otherwise this is a plain Markdown
 * rewrite, and a line that looks like one stays a link.
 *
 * Each such node must appear in `source` as its read-back line, unchanged,
 * in the same place in the block's structure: at the top level, or inside
 * the same kind of quote or list item it's stored in. That line becomes the
 * original node again, unknown attrs included. A dataframe's line (a link)
 * may move among its siblings. A view's line is text a paragraph can also
 * hold, so a view takes the line that is the same count of that text in the
 * whole block, and only in its own container: the same quote or list item,
 * told apart from others of its kind by order. Views with different ids may
 * be reordered among the paragraphs of one container by reordering their
 * lines; a view never changes container. A paragraph whose text names no
 * stored view is prose. Throws `markdownless_node`, rather than dropping,
 * inventing or moving a node across containers, when a line:
 *
 * - moves into or out of a quote, list or table, or sits in a heading;
 * - for a view, stands in another quote or list item, including when one of
 *   its kind is added, removed or moved before the view's;
 * - is missing or edited;
 * - outnumbers the block's dataframes with that line;
 * - reads like a dataframe the block doesn't hold;
 * - for a view, has an identical line added or removed anywhere in the
 *   block, which makes the rewrite ambiguous.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {string} source
 * @returns {void}
 */
export function setRichMarkdownKeepingNodes(doc, id, source) {
  const block = doc.blocks[id];
  const images = A.spans(block, ["richText"]).filter(
    /** @returns {s is Extract<A.Span, { type: "block" }>} */
    (s) => s.type === "block" && String(s.value.type) === "image",
  );
  /** @returns {never} */
  const refuseImage = () => {
    throw Object.assign(
      Error(
        "This block holds image attributes Markdown cannot reproduce. Keep each image unchanged in an unambiguous container, or use targeted edits instead.",
      ),
      { code: "markdownless_node" },
    );
  };
  if (images.some((s) => !imageAttrs(s.value.attrs))) refuseImage();
  const opaqueImages = images.filter((s) => {
    const attrs = /** @type {Record<string, unknown>} */ (s.value.attrs ?? {});
    return Object.keys(attrs).some((k) => !["src", "alt", "title"].includes(k));
  });
  /**
   * @param {A.Span[]} spans
   * @returns {A.Span[]}
   */
  const keepImages = (spans) => {
    /** @param {Extract<A.Span, { type: "block" }>} s */
    const key = (s) => {
      const attrs = /** @type {Record<string, unknown>} */ (s.value.attrs ?? {});
      return JSON.stringify([
        markerParents(s.value),
        ...["src", "alt", "title"].map((k) => String(attrs[k] ?? "")),
      ]);
    };
    for (const original of opaqueImages) {
      const identity = key(original);
      const candidates = spans.filter(
        /** @returns {s is Extract<A.Span, { type: "block" }>} */
        (s) => s.type === "block" && String(s.value.type) === "image" && key(s) === identity,
      );
      // Even identical duplicates have no stable correspondence in Markdown.
      // Do not guess which hidden attrs belong to which occurrence.
      if (images.filter((s) => key(s) === identity).length !== 1 || candidates.length !== 1)
        refuseImage();
      candidates[0].value.attrs = original.value.attrs;
    }
    return spans;
  };
  // The line a textblock holds when its whole text is one link, or one run
  // of unformatted text (href null): the shapes of a kept node's read-back
  // line. Table cells hold their text directly.
  /**
   * @param {WordgardNode} node
   * @returns {KeptNodeLine | null}
   */
  const lineLink = (node) => {
    const only =
      node.isPlot && node.type.spec.inlineContent && node.content.length === 1
        ? node.content[0]
        : null;
    if (!only?.isText) return null;
    const link = /** @type {{ href: string } | undefined} */ (only.mark(PagesLink));
    const text = String(only.param);
    if (link) return { href: link.href, text };
    return only.marks.length ? null : { href: null, text };
  };
  // A container's place: its kind and its ordinal among same-kind siblings,
  // under its parent's place. Two quotes, or two list items, never share
  // one; a paragraph added beside a container leaves its place unchanged.
  /**
   * @param {WordgardNode} node
   * @param {string} parent
   * @returns {(string | null)[]}
   */
  const containers = (node, parent) => {
    /** @type {Map<string | undefined, number>} */
    const ordinals = new Map();
    const content = node.isPlot ? node.content : [];
    return content.map((child) => {
      if (!child.isPlot || child.type.spec.inlineContent) return null;
      const kind = readKind(child);
      const n = ordinals.get(kind) ?? 0;
      ordinals.set(kind, n + 1);
      return `${parent}/${kind}#${n}`;
    });
  };
  // A view's line is text a textblock can also hold. `occurrence` is how
  // many textblocks and kept nodes reading that same text come before the
  // view in the whole block, in reading order, and `instance` is its
  // container's place.
  /** @type {Map<string, number>} */
  const storedTexts = new Map();
  /**
   * @param {Map<string, number>} counts
   * @param {string} text
   */
  const countText = (counts, text) => {
    const n = counts.get(text) ?? 0;
    counts.set(text, n + 1);
    return n;
  };
  // Each kept node with its container path: the node types from the block's
  // root down to it, "" at the top level.
  /** @type {KeptNodeEntry[]} */
  const existing = [];
  /**
   * @param {WordgardNode} node
   * @param {string} path
   * @param {string} instance
   */
  function collect(node, path, instance) {
    const places = containers(node, instance);
    const content = node.isPlot ? node.content : [];
    content.forEach((child, index) => {
      const kind = keptKind(child);
      if (kind && child.isLeaf) {
        const own = kind.line(child.param);
        const occurrence = own?.href === null ? countText(storedTexts, own.text) : null;
        existing.push({ node: child, path, instance, kind, occurrence });
      } else if (child.isPlot && child.type.spec.inlineContent) {
        const line = lineLink(child);
        if (line?.href === null) countText(storedTexts, line.text);
      } else if (places[index])
        collect(
          child,
          path ? `${path}/${readKind(child)}` : String(readKind(child)),
          places[index],
        );
    });
  }
  collect(richDoc(block), "", "");
  // Every stored one counts, readable or not: one whose attrs this build
  // can't read never matches a line, so the rewrite is refused rather than
  // dropping it.
  for (const kind of KEPT_NODES) {
    const storedCount = A.spans(block, ["richText"]).filter(
      (span) => span.type === "block" && markerType(span.value) === kind.name,
    ).length;
    if (existing.filter((entry) => entry.kind === kind).length !== storedCount)
      throw Object.assign(Error(`A stored ${kind.name} cannot be restored losslessly`), {
        code: "markdownless_node",
      });
  }
  const tree = parseAgentMarkdown(source);
  // Kept nodes not yet brought back. A view is found by its text and
  // occurrence, a dataframe by its container path and line, first stored
  // first: one lookup per line, so a rewrite is linear in its lines.
  const pending = new Set(existing);
  /** @param {KeptNodeLine} line */
  const lineKey = (line) => `${line.href ?? ""}\n${line.text}`;
  /** @type {Map<string, KeptNodeEntry>} */
  const nodesByText = new Map();
  /** @type {Map<string, KeptNodeEntry[]>} */
  const framesByLine = new Map();
  /** @type {Map<string, KeptNodeEntry[]>} */
  const entriesByLine = new Map();
  for (const entry of existing) {
    const own = entry.kind.line(entry.node.param);
    if (!own) continue;
    const key = lineKey(own);
    entriesByLine.set(key, [...(entriesByLine.get(key) ?? []), entry]);
    if (entry.occurrence !== null) nodesByText.set(`${entry.occurrence}\n${own.text}`, entry);
    else {
      const frameKey = `${entry.path}\n${key}`;
      framesByLine.set(frameKey, [...(framesByLine.get(frameKey) ?? []), entry]);
    }
  }
  /**
   * @param {string} path
   * @param {KeptNodeLine} line
   */
  const takeFrame = (path, line) => {
    const queue = framesByLine.get(`${path}\n${lineKey(line)}`) ?? [];
    const entry = queue.find((candidate) => pending.has(candidate));
    if (entry) pending.delete(entry);
    return entry;
  };
  /**
   * @param {string} message
   * @returns {never}
   */
  const refuse = (message) => {
    throw Object.assign(Error(message), { code: "markdownless_node" });
  };
  // Look-alike lines the walk found, `problem → kind`; the most specific
  // problem is reported.
  /** @type {Map<"duplicate" | "moved" | "foreign", KeptNodeKind>} */
  const problems = new Map();
  // Text lines the walk has read, by text, and the kept nodes whose line
  // stood at their count but not in their own container.
  /** @type {Map<string, number>} */
  const sourceTexts = new Map();
  /** @type {Set<KeptNodeEntry>} */
  const textElsewhere = new Set();
  // Views whose line stood at their count and container kinds, but in
  // another quote or list item than the one they're stored in.
  /** @type {Set<KeptNodeEntry>} */
  const shifted = new Set();
  /**
   * @param {WordgardNode} node
   * @param {string} path
   * @param {string} instance
   * @returns {WordgardNode}
   */
  const restore = (node, path, instance) => {
    const line = node.isPlot && node.type.spec.inlineContent ? lineLink(node) : null;
    // A text line brings a view back only as the same count of that text in
    // the block and in the view's own container instance, as a paragraph.
    // A line reading as no stored view's is prose.
    if (line?.href === null) {
      const n = countText(sourceTexts, line.text);
      const entry = nodesByText.get(`${n}\n${line.text}`);
      if (!entry || !pending.has(entry)) return node;
      if (node.type !== Paragraph.type || entry.path !== path) {
        textElsewhere.add(entry);
        return node;
      }
      if (entry.instance !== instance) {
        shifted.add(entry);
        return node;
      }
      pending.delete(entry);
      return entry.node;
    }
    if (line) {
      const same = entriesByLine.get(lineKey(line)) ?? [];
      const matches = same.filter((entry) => entry.path === path);
      if (matches.some((entry) => !entry.node.eq(matches[0].node)))
        refuse(
          `Duplicate ${matches[0].kind.name} lines carry different hidden attributes. Use targeted edits instead of guessing their correspondence.`,
        );
      // Only a paragraph can stand where a kept node was: a heading, code
      // block or table cell can't hold one.
      const original = node.type === Paragraph.type ? takeFrame(path, line) : null;
      if (original) return original.node;
      // A line that reads as a kept node's line is kept as a plain link
      // that would read exactly like the node, so it's refused unless it
      // brings a node back.
      const lookalike = KEPT_NODES.find((kind) => kind.looksLike(line));
      if (same.some((entry) => entry.path === path && node.type === Paragraph.type))
        problems.set("duplicate", same[0].kind);
      else if (same.length) problems.set("moved", same[0].kind);
      else if (lookalike) problems.set("foreign", lookalike);
      return node;
    }
    if (!node.isPlot || node.type.spec.inlineContent) return node;
    const inner = node === tree ? "" : path ? `${path}/${readKind(node)}` : String(readKind(node));
    const places = containers(node, instance);
    // A container passes down its own place; any other child sits in this one.
    const children = node.content.map((child, index) =>
      restore(child, inner, places[index] ?? instance),
    );
    return node === tree ? schema.doc(children) : node.tag.create(children);
  };
  // Without stored kept nodes, lines that look like them are ordinary links.
  const kept = existing.length ? restore(tree, "", "") : tree;
  // A view's text added or removed anywhere in the block leaves no way to
  // tell which line is the view's: refused, never guessed. A view left with
  // no line at all is refused below with what it needs.
  /** @param {KeptNodeEntry} entry */
  const textOf = (entry) => entry.kind.line(entry.node.param)?.text ?? "";
  const ambiguous = existing.find(
    (entry) =>
      entry.occurrence !== null &&
      (!pending.has(entry) || textElsewhere.has(entry) || shifted.has(entry)) &&
      (sourceTexts.get(textOf(entry)) ?? 0) !== storedTexts.get(textOf(entry)),
  );
  if (ambiguous)
    refuse(
      `This block's Markdown has ${sourceTexts.get(textOf(ambiguous)) ?? 0} lines reading ${textOf(ambiguous)}, where the block stores ${storedTexts.get(textOf(ambiguous))}, its ${ambiguous.kind.name}'s line included, so the ${ambiguous.kind.name}'s line is unclear. Keep those lines as read_page shows them; change the text around them, or use replace_match for that text.`,
    );
  const unmatched = existing.filter((entry) => pending.has(entry));
  /** @param {KeptNodeEntry} entry */
  const container = (entry) =>
    /quote/.test(entry.path.split("/").at(-1) ?? "") ? "quote" : "list item";
  const moved = unmatched.find((entry) => shifted.has(entry));
  if (moved && !unmatched.some((entry) => textElsewhere.has(entry))) {
    const movedView = moved.kind.name === VIEW_BLOCK ? readViewNode(moved.node.param) : null;
    const movedParams = /** @type {{ binding?: PagesSourceBinding }} */ (moved.node.param);
    const movedId = movedView ? movedView.view_id : movedParams.binding?.source_id;
    refuse(
      `The ${container(moved)} holding ${moved.kind.name} ${movedId} changed position: a ${container(moved)} was added, removed or moved before it, or the ${moved.kind.name}'s line went into another ${container(moved)}. A Markdown rewrite can't follow a ${moved.kind.name} through that. Make the structural change with insert_node, move_nodes and delete_node by node_id, or change only text outside the ${moved.kind.name}'s ${container(moved)} with replace_match or insert_markdown.`,
    );
  }
  const movedText = unmatched.find((entry) => textElsewhere.has(entry));
  if (movedText) problems.set("moved", movedText.kind);
  const movedProblem = problems.get("moved");
  if (movedProblem)
    refuse(
      `${capital(movedProblem.one)}'s line can't go inside a quote, list or table, into a heading, or out of the quote or list item it's stored in. Keep it where read_page shows it; it may move among its neighbours.`,
    );
  if (unmatched.length) {
    /** @param {KeptNodeEntry} entry */
    const line = (entry) => {
      const own = entry.kind.line(entry.node.param);
      if (!own) return unknownNodeNotice(entry.kind.name);
      return own.href === null ? own.text : `[${own.text}](${own.href})`;
    };
    const lines = [...new Set(unmatched.map(line))];
    const counted = lines.map((text) => {
      const total = existing.filter((entry) => line(entry) === text).length;
      return total > 1 ? `${text} (the block holds ${total}; keep one line for each)` : text;
    });
    const kinds = [...new Set(unmatched.map((entry) => entry.kind))];
    const noun = kinds.length === 1 ? kinds[0].name : "node";
    throw Object.assign(
      Error(
        `This block holds ${unmatched.length === 1 ? (kinds[0].one ?? `a ${noun}`) : `${unmatched.length} ${noun}s`} with no line in your Markdown. A ${noun} has no Markdown form; keep its line unchanged to keep it: ${counted.join(", ")}. To remove one, use edit_page delete_node with its node_id from read_page's outline.`,
      ),
      { code: "markdownless_node" },
    );
  }
  const duplicateProblem = problems.get("duplicate");
  if (duplicateProblem)
    refuse(
      `${capital(duplicateProblem.one)}'s line appears more times than the block has ${duplicateProblem.name}s with that line. Each ${duplicateProblem.name} keeps exactly one line; to copy one, use ${duplicateProblem.insert}.`,
    );
  const foreignProblem = problems.get("foreign");
  if (foreignProblem)
    refuse(
      `This line reads as ${foreignProblem.one} this block doesn't hold. Markdown can't create or move ${foreignProblem.one}; use ${foreignProblem.insert}.`,
    );
  const spans = keepImages(pageSpans(kept));
  writeMarkdownSpans(doc, id, spans);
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
