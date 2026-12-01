// @ts-check
// Heading anchors: the readable fragment (`#getting-lean-automerge`) that
// names a heading on a Page. Anchors are computed from the document whenever
// it is read; nothing stores them, so every Page has them without a schema
// feature or a migration, and a renamed heading gets a new anchor.
//
// The browser (to scroll to a heading and copy its link) and read_page's
// outline (so agents can write `[text](#anchor)`) both read
// pageHeadingAnchors, so the two can't disagree about which heading an
// anchor names. A heading's text here is its visible text: characters, image
// alt text and line breaks as spaces, like the outline's `heading` field.
import { markerType } from "./node-registry.mjs";
import * as A from "@automerge/automerge/slim";
import { orderedBlockIds } from "./order.mjs";

/**
 * @typedef {{ level: number; text: string }} SpanHeading
 * @typedef {{
 *   blockId: string;
 *   index: number;
 *   level: number;
 *   text: string;
 *   anchor: string;
 * }} HeadingAnchor
 * @typedef {{ blocks?: Record<string, import("./order.mjs").OrderedBlock> }} HeadingDoc
 */

/** The longest slug, in code points, before de-duplication suffixes. */
export const ANCHOR_SLUG_MAX = 100;

/** The anchor a heading with no letters or digits gets, before suffixes. */
export const EMPTY_HEADING_ANCHOR = "section";

/**
 * GitHub-style slug of a heading's visible text: lowercase, punctuation and
 * symbols dropped, each run of whitespace one hyphen. Letters and digits of
 * every script stay, so "Café ✨ 東京" is `café-東京`. The result may be
 * empty; createAnchorSlugger gives such a heading a name.
 * @param {unknown} text
 * @returns {string}
 */
export function headingSlug(text) {
  const words = String(text ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, "")
    .trim()
    .replace(/\s+/gu, "-");
  const points = [...words];
  if (points.length <= ANCHOR_SLUG_MAX) return words;
  return points.slice(0, ANCHOR_SLUG_MAX).join("").replace(/-+$/u, "");
}

/**
 * A function that names headings in document order: the first heading with a
 * slug gets it bare, later ones get `-1`, `-2`, … the way GitHub numbers
 * repeated headings. A suffix never collides with another heading's bare
 * slug (a heading literally titled "Notes 1" after two "Notes" gets
 * `notes-1-1`).
 * @returns {(text: unknown) => string}
 */
export function createAnchorSlugger() {
  /** @type {Map<string, number>} */
  const counts = new Map();
  return (text) => {
    const base = headingSlug(text) || EMPTY_HEADING_ANCHOR;
    let anchor = base;
    while (counts.has(anchor)) {
      const next = (counts.get(base) ?? 0) + 1;
      counts.set(base, next);
      anchor = `${base}-${next}`;
    }
    counts.set(anchor, 0);
    return anchor;
  };
}

/** The headings in one block's rich spans, in order, as `{ level, text }`.
 * Every heading marker counts, including one nested in a quote or list
 * item, so ordinals match the headings the editor draws.
 * @param {readonly A.Span[] | null | undefined} spans
 * @returns {SpanHeading[]}
 */
export function headingsInSpans(spans) {
  /** @type {SpanHeading[]} */
  const headings = [];
  /** @type {SpanHeading | null} */
  let current = null;
  for (const span of spans ?? []) {
    if (span?.type === "text") {
      if (current) current.text += String(span.value ?? "");
      continue;
    }
    if (span?.type !== "block") continue;
    const value = /** @type {Record<string, unknown>} */ (span.value ?? {});
    const attrs = /** @type {Record<string, unknown> | undefined} */ (value.attrs);
    if (value.isEmbed) {
      if (!current) continue;
      if (value.type === "hard-break") current.text += " ";
      else if (value.type === "image") current.text += String(attrs?.alt ?? "");
      continue;
    }
    current = null;
    if (markerType(value) === "heading") {
      current = { level: Number(attrs?.level) || 1, text: "" };
      headings.push(current);
    }
  }
  return headings;
}

/** @type {WeakMap<object, readonly HeadingAnchor[]>} */
const anchorsByDoc = new WeakMap();
// A block's headings, per block object. A change gives new objects only
// along the paths it touched, so the blocks it left keep theirs and aren't
// read again.
/** @type {WeakMap<object, SpanHeading[]>} */
const headingsByBlock = new WeakMap();
/**
 * @param {import("./order.mjs").OrderedBlock} block
 * @returns {SpanHeading[]}
 */
function blockHeadings(block) {
  let headings = headingsByBlock.get(block);
  if (!headings) {
    headings = headingsInSpans(A.spans(/** @type {A.Doc<unknown>} */ (block), ["richText"]));
    try {
      headingsByBlock.set(block, headings);
    } catch {
      // A block that can't be a WeakMap key is read uncached.
    }
  }
  return headings;
}

/**
 * Every heading on the Page in document order, as `{ blockId, index, level,
 * text, anchor }`. `index` is the heading's ordinal among its block's
 * headings. A block in a stored form this build doesn't read adds none.
 * Cached per document version.
 * @param {HeadingDoc | null | undefined} doc
 * @returns {readonly HeadingAnchor[]}
 */
export function pageHeadingAnchors(doc) {
  if (!doc?.blocks) return [];
  const cached = anchorsByDoc.get(doc);
  if (cached) return cached;
  const name = createAnchorSlugger();
  /** @type {HeadingAnchor[]} */
  const anchors = [];
  for (const blockId of orderedBlockIds(doc)) {
    const block = doc.blocks[blockId];
    blockHeadings(block).forEach(({ level, text }, index) =>
      anchors.push({ blockId, index, level, text, anchor: name(text) }),
    );
  }
  const frozen = Object.freeze(anchors.map((entry) => Object.freeze(entry)));
  try {
    anchorsByDoc.set(doc, frozen);
  } catch {
    // A document that can't be a WeakMap key is read uncached.
  }
  return frozen;
}

/** The anchors grouped by block: blockId → [anchor, …] in block order.
 * @param {HeadingDoc | null | undefined} doc
 * @returns {Map<string, string[]>}
 */
export function headingAnchorsByBlock(doc) {
  /** @type {Map<string, string[]>} */
  const byBlock = new Map();
  for (const entry of pageHeadingAnchors(doc)) {
    let list = byBlock.get(entry.blockId);
    if (!list) {
      list = [];
      byBlock.set(entry.blockId, list);
    }
    list.push(entry.anchor);
  }
  return byBlock;
}
