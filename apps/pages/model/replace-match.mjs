// @ts-check
import { markerType } from "./node-registry.mjs";
import * as A from "@automerge/automerge/slim";
import { diffArrays } from "diff";
import { textPath } from "./richtext-format.mjs";
import { parseInlineMarkdown } from "./markdown-inline.mjs";
import { ancestryAt, blockAddresses, nodeIndexAt } from "./node-addresses.mjs";
import {
  encodeMarkValue,
  isKnownMark,
  markExpand,
  markSpec,
  normalizeHighlight,
} from "./marks.mjs";
import { stampMarks } from "./schema-features.mjs";
import { refuseUnreadableText } from "./richtext-spans.mjs";
import { refused } from "./edit-refusals.mjs";
import { padShortRow, resolveTableCell } from "./table-rows.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("../types/pages.d.ts").PageBlock} PageBlock
 * @typedef {import("./block-reads.mjs").BlockReads} BlockReads
 * @typedef {import("./block-reads.mjs").TextRun} TextRun
 * @typedef {import("./markdown-inline.mjs").InlineRun} InlineRun
 * @typedef {{ start: number; end: number }} NodeRangeScope
 * @typedef {{ tableIndex: number; rowIndex: number; start: number; end: number }} RowScope
 * @typedef {{
 *   listIndex: number;
 *   itemIndex: number;
 *   listKind: string;
 *   start: number;
 *   end: number;
 *   outerAt: number | null;
 * }} ListItemScope
 * @typedef {{ path: ["blocks", string, "richText"]; first: A.Cursor; last: A.Cursor }} OccurrenceAnchor
 * @typedef {{ writes: number }} MarkBudget
 * @typedef {{ type: "text"; block_id: string; start: number; end: number }} TextTraceEntry
 * @typedef {{ offset: number; text: string; code: boolean }} TextSegment
 * @typedef {{ at: number; segment: TextSegment; local: number }} VisibleMatch
 * @typedef {{
 *   path: ["blocks", string, "richText"];
 *   start: number;
 *   end: number;
 *   code?: boolean;
 *   wholeCell?: boolean;
 *   padded?: boolean;
 *   resolved?: ReturnType<typeof resolveTableCell>;
 * }} VisibleRange
 * @typedef {{
 *   op?: string;
 *   node_id?: string;
 *   match_text?: unknown;
 *   context_before?: unknown;
 *   context_after?: unknown;
 *   occurrence?: unknown;
 *   all?: unknown;
 *   column?: unknown;
 *   replacement?: unknown;
 *   replacement_markdown?: unknown;
 *   add?: unknown;
 *   remove?: unknown;
 *   type?: unknown;
 *   attrs?: unknown;
 *   [withinNode]?: NodeRangeScope;
 *   [withinRow]?: RowScope;
 *   [withinListItem]?: ListItemScope;
 *   [key: string]: unknown;
 * }} PassageInput
 * @typedef {{ at: number; remove: number; insert: string }} TextSplice
 */

/** @param {A.Doc<PageDoc>} doc */
const stampable = (doc) =>
  /** @type {import("./schema-features.mjs").StampableDoc} */ (/** @type {unknown} */ (doc));

/** The longest match_text, context or replacement, in UTF-16 units. */
const MAX_TEXT_LENGTH = 262144;
/** The longest block a passage operation searches, in UTF-16 units. The
 * slower path is conflict_scope target: its guard reads the block at the
 * base revision, the current one and a dry run (model/passage-edits.mjs),
 * and views and clones the whole document. 20 target-scoped replace_match on
 * a block this long take about 2.5 s on a laptop, and 12.6 s at four times
 * the length, against 3.2 s in page scope (scripts/edit-batch-benchmark.mjs).
 * The Workers host is slower. */
export const MAX_PASSAGE_BLOCK_LENGTH = 262_144;
const MAX_MATCHES = 10000;

/**
 * @overload
 * @param {unknown} value
 * @param {string} name
 * @param {false} [optional]
 * @returns {string}
 */
/**
 * @overload
 * @param {unknown} value
 * @param {string} name
 * @param {true} optional
 * @returns {string | undefined}
 */
/**
 * @param {unknown} value
 * @param {string} name
 * @param {boolean} [optional]
 * @returns {string | undefined}
 */
export function replacementLiteral(value, name, optional = false) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_TEXT_LENGTH)
    throw refused(
      "field_invalid",
      `${name} must be a string of at most ${MAX_TEXT_LENGTH} UTF-16 units`,
      name,
    );
  if (
    [...value].some((char) => {
      const point = char.codePointAt(0);
      return point !== undefined && point >= 0xd800 && point <= 0xdfff;
    })
  )
    throw refused("field_invalid", `${name} must not contain an unpaired surrogate`, name);
  return value;
}

/** The text range `{ start, end }` of the top-level node a passage
 * operation's node_id names, resolved by the caller (model/addresses.mjs)
 * against the document the operation runs on. Matching stays inside it; a
 * match still cannot cross a paragraph or embed marker inside a list or
 * table. A symbol, so no request body can carry one. */
export const withinNode = Symbol("withinNode");

/** Table-row target metadata `{ tableIndex, rowIndex, start, end }`, set when
 * `node_id` names a `table-row` address. A symbol, so no request body can carry
 * one. */
export const withinRow = Symbol("withinRow");

/** List-item target metadata `{ listIndex, itemIndex, listKind, start, end, outerAt }`,
 * set when `node_id` names a `list-item` address. A symbol, so no request body
 * can carry one. */
export const withinListItem = Symbol("withinListItem");

/**
 * Resolve an optional `column` selector on `replace_match` / `format_match`.
 * Returns `null` when `input.column === undefined`.
 * - Without `match_text`: whole-cell mode (pads short rows when `pad: true`).
 * - With `match_text`: narrows `withinNode` to the addressed cell's content.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {BlockReads | undefined} reads
 * @param {{ pad?: boolean }} [options]
 * @returns {(
 *   | { wholeCell: true; resolved: ReturnType<typeof resolveTableCell> }
 *   | { wholeCell: false; resolved: ReturnType<typeof resolveTableCell>; scope: NodeRangeScope }
 *   | null
 * )}
 */
export function resolveColumnScope(doc, id, input, reads, { pad = false } = {}) {
  if (input.column === undefined) return null;
  const rowTarget = input[withinRow];
  if (!rowTarget) throw refused("field_invalid", "column requires a table row's node_id", "column");
  let resolved = resolveTableCell(doc, id, rowTarget, input.column, reads);
  if (input.match_text === undefined) {
    for (const field of ["context_before", "context_after", "occurrence", "all"]) {
      if (input[field] !== undefined)
        throw refused(
          "field_invalid",
          `${input.op ?? "replace_match"} with column and no match_text addresses the whole cell and does not take ${field}`,
          field,
        );
    }
    if (pad && resolved.cell === null) {
      padShortRow(doc, id, resolved.row, resolved.header, reads);
      resolved = resolveTableCell(doc, id, rowTarget, input.column, reads);
    }
    return { wholeCell: true, resolved };
  }
  const scope = resolved.cell
    ? { start: resolved.cell.contentStart, end: resolved.cell.end }
    : { start: resolved.row.end, end: resolved.row.end };
  return { wholeCell: false, resolved, scope };
}

/** The top-level node holding the visible range `[start, end)`, its text
 * range, and the containers around its first and last characters, which a
 * target-scoped edit compares across revisions. `reads`, when given, are the
 * reads of `doc` (model/block-reads.mjs).
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {number} start
 * @param {number} end
 * @param {BlockReads} [reads]
 */
export function visibleRangeAddress(doc, id, start, end, reads) {
  const addresses = reads ? reads.addresses(id) : blockAddresses(A.spans(doc, textPath(id)));
  const last = end - (/^[\udc00-\udfff]$/.test(doc.blocks[id].richText[end - 1]) ? 2 : 1);
  const nodeIndex = nodeIndexAt(addresses, start);
  if (nodeIndex !== nodeIndexAt(addresses, last))
    throw refused("match_boundary", "Match crosses top-level nodes", "match_text");
  const { start: nodeStart, end: nodeEnd } = addresses.nodes[nodeIndex];
  return {
    index: nodeIndex,
    start: nodeStart,
    end: nodeEnd,
    ancestry: [ancestryAt(addresses, start), ancestryAt(addresses, last)],
  };
}

// Mark boundaries do not interrupt visible text, but rich block/embed markers
// do. Never expose their object-replacement characters to a literal text edit.
// Each segment records whether a code block holds it: the nearest block
// marker before it, as inCodeBlock decides. `spans` are the block's stored
// spans, or its text runs (model/block-reads.mjs); marks don't matter here.
/**
 * @param {PageBlock} block
 * @param {readonly (A.Span | TextRun)[]} [spans]
 * @returns {TextSegment[]}
 */
export function textSegments(block, spans) {
  if (block.richText.length > MAX_PASSAGE_BLOCK_LENGTH)
    throw Error("Block is too large for replace_match");
  /** @type {TextSegment[]} */
  const segments = [];
  let offset = 0;
  /** @type {TextSegment | undefined} */
  let segment;
  let code = false;
  for (const span of spans ?? A.spans(block, ["richText"])) {
    if (span.type === "block") {
      code = markerType(span.value) === "code-block";
      segment = undefined;
      offset++;
    } else {
      if (!segment) {
        segment = { offset, text: "", code };
        segments.push(segment);
      }
      segment.text += span.value;
      offset += span.value.length;
    }
  }
  return segments;
}

const graphemeSegmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
/** @param {string} text */
const graphemes = (text) => Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
// Each segment's grapheme cluster starts, found once however many matches
// it holds.
/** @type {WeakMap<TextSegment, Set<number>>} */
const clusterStarts = new WeakMap();
/** Whether UTF-16 offset `at` in `segment.text` falls between grapheme clusters.
 * @param {TextSegment} segment
 * @param {number} at
 * @returns {boolean}
 */
function graphemeBoundary(segment, at) {
  if (at <= 0 || at >= segment.text.length) return true;
  let starts = clusterStarts.get(segment);
  if (!starts) {
    starts = new Set(Array.from(graphemeSegmenter.segment(segment.text), (part) => part.index));
    clusterStarts.set(segment, starts);
  }
  return starts.has(at);
}

const MAX_OCCURRENCE = 10000;
/** The optional one-based `occurrence` of a passage operation, or undefined.
 * @param {PassageInput} input
 * @returns {number | undefined}
 */
export function occurrenceOf(input) {
  if (input.occurrence === undefined) return undefined;
  if (
    typeof input.occurrence !== "number" ||
    !Number.isSafeInteger(input.occurrence) ||
    input.occurrence < 1 ||
    input.occurrence > MAX_OCCURRENCE
  )
    throw refused(
      "field_invalid",
      `occurrence must be an integer from 1 to ${MAX_OCCURRENCE}`,
      "occurrence",
    );
  if (input.all !== undefined)
    throw refused("field_invalid", "Use occurrence or all, not both", "all");
  return input.occurrence;
}

/** Block `id`'s text runs from the batch's reads (model/block-reads.mjs),
 * or its spans read now when there are none.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {BlockReads | undefined} reads
 * @returns {readonly (A.Span | TextRun)[]}
 */
const runsOf = (doc, id, reads) => (reads ? reads.runs(id) : A.spans(doc, textPath(id)));

/** Every visible occurrence of match_text in the block that its context and
 * node scope (withinNode) allow, in document order. Occurrences may overlap. Context is
 * searched between occurrences and cannot cross a paragraph or embedded-node
 * boundary.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {BlockReads | undefined} reads
 * @returns {VisibleMatch[]}
 */
function visibleMatches(doc, id, input, reads) {
  const match = replacementLiteral(input.match_text, "match_text");
  const before = replacementLiteral(input.context_before, "context_before", true);
  const after = replacementLiteral(input.context_after, "context_after", true);
  const scope = input[withinNode] ?? null;
  if (!match) throw refused("field_invalid", "match_text must not be empty", "match_text");
  /** @type {VisibleMatch[]} */
  const matches = [];
  let candidates = 0;
  for (const segment of textSegments(doc.blocks[id], reads?.runs(id))) {
    /** @type {number[]} */
    const offsets = [];
    for (let at = segment.text.indexOf(match); at >= 0; at = segment.text.indexOf(match, at + 1)) {
      if (++candidates > MAX_MATCHES)
        throw refused("match_many", "Too many matches; use a longer match_text", "match_text");
      offsets.push(at);
    }
    for (let i = 0; i < offsets.length; i++) {
      const at = offsets[i];
      if (
        scope &&
        (segment.offset + at < scope.start || segment.offset + at + match.length > scope.end)
      )
        continue;
      const gapStart = i ? offsets[i - 1] + match.length : 0;
      const gapEnd = offsets[i + 1] ?? segment.text.length;
      if (before !== undefined && !segment.text.slice(gapStart, at).includes(before)) continue;
      if (after !== undefined && !segment.text.slice(at + match.length, gapEnd).includes(after))
        continue;
      matches.push({ at: segment.offset + at, segment, local: at });
    }
  }
  return matches;
}

/** One match as a range. It must start and end between grapheme clusters: a
 * match that cuts an accented letter, an emoji sequence or a flag would
 * otherwise leave the rest of that character behind, and a comment anchored on
 * it attached to it.
 * @param {string} id
 * @param {PassageInput} input
 * @param {VisibleMatch} match
 * @returns {VisibleRange}
 */
function matchRange(id, input, { at: start, segment, local }) {
  const op = input.op ?? "replace_match";
  const length = String(input.match_text).length;
  if (!graphemeBoundary(segment, local))
    throw refused(
      "match_boundary",
      `${op} match_text starts inside a character; include the whole character`,
      "match_text",
    );
  if (!graphemeBoundary(segment, local + length))
    throw refused(
      "match_boundary",
      `${op} match_text ends inside a character; include the whole character`,
      "match_text",
    );
  return { path: textPath(id), start, end: start + length, code: segment.code };
}

/** Resolve one visible range without changing the document: the only match,
 * or the one-based `occurrence` among the matches context and node scope
 * allow.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {BlockReads} [reads]
 * @returns {VisibleRange}
 */
export function findUniqueVisibleRange(doc, id, input, reads) {
  const columnScope = resolveColumnScope(doc, id, input, reads, { pad: false });
  if (columnScope?.wholeCell) {
    const { cell, row } = columnScope.resolved;
    const path = textPath(id);
    if (!cell)
      return {
        path,
        start: row.end,
        end: row.end,
        code: false,
        wholeCell: true,
        padded: true,
        resolved: columnScope.resolved,
      };
    if (doc.blocks[id].richText.slice(cell.contentStart, cell.end).includes("\ufffc"))
      throw refused(
        "node_type_mismatch",
        "This cell holds an inline image or line break; edit its text with match_text or rewrite the table with replace_nodes.",
        "column",
      );
    return {
      path,
      start: cell.contentStart,
      end: cell.end,
      code: false,
      wholeCell: true,
      padded: false,
      resolved: columnScope.resolved,
    };
  }
  const effective = columnScope ? { ...input, [withinNode]: columnScope.scope } : input;
  const occurrence = occurrenceOf(effective);
  const op = effective.op ?? "replace_match";
  if (effective.all !== undefined) throw refused("field_invalid", `${op} does not take all`, "all");
  const matches = visibleMatches(doc, id, effective, reads);
  if (occurrence !== undefined) {
    if (occurrence > matches.length)
      throw refused(
        "match_zero",
        `${op} found ${matches.length} matches; occurrence ${occurrence} doesn't exist. Read the block again.`,
        "occurrence",
      );
    return matchRange(id, effective, matches[occurrence - 1]);
  }
  if (matches.length !== 1)
    throw refused(
      matches.length ? "match_many" : "match_zero",
      `${op} found ${matches.length} matches; exactly one is required. Use occurrence, context_before/context_after or a longer match_text.`,
      "match_text",
    );
  return matchRange(id, effective, matches[0]);
}

/** Every non-overlapping match, in document order, for an operation with
 * `all: true`. A match that starts or ends inside a character is skipped. At
 * least one match is required.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {BlockReads} [reads]
 * @returns {VisibleRange[]}
 */
export function findAllVisibleRanges(doc, id, input, reads) {
  const columnScope = resolveColumnScope(doc, id, input, reads, { pad: false });
  const effective =
    columnScope && !columnScope.wholeCell ? { ...input, [withinNode]: columnScope.scope } : input;
  if (effective.all !== true) throw refused("field_invalid", "all takes the value true", "all");
  if (effective.occurrence !== undefined)
    throw refused("field_invalid", "Use occurrence or all, not both", "occurrence");
  /** @type {VisibleRange[]} */
  const ranges = [];
  const matches = visibleMatches(doc, id, effective, reads);
  const length = String(effective.match_text).length;
  for (const match of matches) {
    const last = ranges.at(-1);
    if (last && match.at < last.end) continue;
    if (!graphemeBoundary(match.segment, match.local)) continue;
    if (!graphemeBoundary(match.segment, match.local + length)) continue;
    ranges.push(matchRange(id, effective, match));
  }
  if (!ranges.length)
    throw refused(
      "match_zero",
      `${effective.op} found 0 matches; at least one is required`,
      "match_text",
    );
  return ranges;
}

/** @param {string} text */
const lastWidth = (text) => (/^[\udc00-\udfff]$/.test(text.at(-1) ?? "") ? 2 : 1);

/** The characters an `occurrence` addresses, captured as cursors on the
 * batch's starting snapshot. Agents count occurrences from what they read, so
 * an earlier operation in the batch never shifts which match a later one
 * means.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {BlockReads} [reads]
 * @returns {OccurrenceAnchor}
 */
export function anchorOccurrence(doc, id, input, reads) {
  const { path, start, end } = findUniqueVisibleRange(doc, id, input, reads);
  return {
    path,
    first: A.getCursor(doc, path, start),
    last: A.getCursor(doc, path, end - lastWidth(String(input.match_text))),
  };
}

/** The range an operation addresses now: its anchored occurrence when it has
 * one, otherwise its unique match. An anchored match an earlier operation in
 * the batch changed is refused rather than retargeted.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {OccurrenceAnchor | undefined} anchor
 * @param {BlockReads} [reads]
 * @returns {VisibleRange}
 */
export function locateRange(doc, id, input, anchor, reads) {
  if (!anchor) return findUniqueVisibleRange(doc, id, input, reads);
  const { path } = anchor;
  const matchText = String(input.match_text);
  const start = A.getCursorPosition(doc, path, anchor.first);
  const end = A.getCursorPosition(doc, path, anchor.last) + lastWidth(matchText);
  if (
    A.getCursor(doc, path, start) !== anchor.first ||
    doc.blocks[id].richText.slice(start, end) !== matchText
  )
    throw refused(
      "batch_overlap",
      `${input.op ?? "replace_match"} occurrence ${input.occurrence} was changed by an earlier operation in this batch`,
      "occurrence",
    );
  return { path, start, end };
}

/** Bounds on the formatting one batch may write. A range written with each
 * of its marks counts once per mark. */
export const MAX_ALL_RANGES = 1000;
export const MAX_BATCH_MARK_WRITES = 2000;
/** Count `writes` against the batch, refusing before any is made.
 * @param {MarkBudget | undefined} budget
 * @param {number} writes
 * @returns {void}
 */
export function spendMarkWrites(budget, writes) {
  if (!budget) return;
  budget.writes += writes;
  if (budget.writes > MAX_BATCH_MARK_WRITES)
    throw refused(
      "mark_budget",
      `This batch writes formatting on more than ${MAX_BATCH_MARK_WRITES} ranges; split it into smaller batches.`,
    );
}

// Diff tokens are built from grapheme clusters, so a combining accent, a ZWJ
// emoji sequence or a flag pair is never split: a run of word clusters
// (letters, digits, marks, underscore), a run of whitespace, or one other
// cluster.
const WORD = /^[\p{L}\p{N}\p{M}_]/u;
const SPACE = /^\s/u;
/**
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  /** @type {string[]} */
  const tokens = [];
  /** @type {"word" | "space" | "other" | undefined} */
  let kind;
  for (const cluster of graphemes(text)) {
    const next = WORD.test(cluster) ? "word" : SPACE.test(cluster) ? "space" : "other";
    if (next !== "other" && next === kind) tokens[tokens.length - 1] += cluster;
    else tokens.push(cluster);
    kind = next;
  }
  return tokens;
}

// Myers is O((N + M) D). Past this many token edits, one diff is refused and
// the texts are split at tokens unique to both; a chunk with no such token
// that is still over budget refuses the whole edit rather than fall back to a
// coarse splice that would detach anchors on words it kept.
const MAX_TOKEN_EDITS = 2000;
const tooLarge = () =>
  Object.assign(
    Error(
      "replace_match changes too much text at once to keep comment anchors on the words it leaves alone. Split it into smaller replace_match operations, or use replace_nodes if the node has no comments to keep.",
    ),
    { status: /** @type {const} */ (400), code: /** @type {const} */ ("replace_match_too_large") },
  );

/** The longest run of `pairs` ([i, j], ascending in i) whose j also ascends.
 * @param {[number, number][]} pairs
 * @returns {[number, number][]}
 */
function increasing(pairs) {
  /** @type {number[]} */
  const tails = [];
  /** @type {number[]} */
  const links = [];
  for (let n = 0; n < pairs.length; n++) {
    let low = 0,
      high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (pairs[tails[mid]][1] < pairs[n][1]) low = mid + 1;
      else high = mid;
    }
    links[n] = low ? tails[low - 1] : -1;
    tails[low] = n;
  }
  /** @type {[number, number][]} */
  const result = [];
  for (let n = tails.at(-1) ?? -1; n >= 0; n = links[n]) result.unshift(pairs[n]);
  return result;
}

/** jsdiff change parts for `before` → `after`, each within the edit budget.
 * Over budget, the sequences are split at tokens that occur exactly once in
 * both (in a common order) and each piece is diffed on its own.
 * @param {string[]} before
 * @param {string[]} after
 * @returns {{ value: string[]; added?: boolean; removed?: boolean }[]}
 */
function diffTokens(before, after) {
  const direct = diffArrays(before, after, { maxEditLength: MAX_TOKEN_EDITS });
  if (direct) return direct;
  /** @param {readonly string[]} tokens */
  const count = (tokens) => {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    return counts;
  };
  const inBefore = count(before),
    inAfter = count(after);
  const afterIndex = new Map(after.map((token, index) => [token, index]));
  /** @type {[number, number][]} */
  const pairs = [];
  before.forEach((token, index) => {
    const matchIndex = afterIndex.get(token);
    if (inBefore.get(token) === 1 && inAfter.get(token) === 1 && matchIndex !== undefined)
      pairs.push([index, matchIndex]);
  });
  const anchors = increasing(pairs);
  if (!anchors.length) throw tooLarge();
  /** @type {{ value: string[]; added?: boolean; removed?: boolean }[]} */
  const parts = [];
  let from = 0,
    to = 0;
  /** @type {[number, number][]} */
  const stops = [...anchors, [before.length, after.length]];
  for (const [i, j] of stops) {
    if (i > from || j > to) parts.push(...diffTokens(before.slice(from, i), after.slice(to, j)));
    if (i < before.length) parts.push({ value: [before[i]] });
    from = i + 1;
    to = j + 1;
  }
  return parts;
}

/** How to turn `before` into `after`: `splices`, each `{ at, remove, insert }`
 * with `at` an offset into `before`, in ascending order, and `changed`, the
 * span of `after` holding every word that differs (null when nothing does).
 *
 * Words and whitespace the two texts share stay in place, so a comment anchor
 * on an unchanged word keeps its characters. A changed run is narrowed by its
 * common prefix and suffix, in whole grapheme clusters, so fixing a typo
 * inside a word keeps the rest of that word. A word that changes beyond that
 * is replaced whole: an anchor ending in it detaches, and one starting in it
 * shrinks to the words that remain. A character-level LCS (what
 * `A.updateText` runs) would instead keep stray letters, leaving an anchor on
 * "table" attached to the "e" of "desk".
 * @param {string} before
 * @param {string} after
 * @returns {{ splices: TextSplice[]; changed: { start: number; end: number } | null }}
 */
export function textSplices(before, after) {
  if (before === after) return { splices: [], changed: null };
  /** @type {TextSplice[]} */
  const splices = [];
  let at = 0,
    atAfter = 0,
    removed = "",
    added = "";
  /** @type {{ start: number; end: number } | null} */
  let changed = null;
  const flush = () => {
    if (removed || added) {
      const gone = graphemes(removed),
        came = graphemes(added);
      let prefix = 0;
      while (prefix < gone.length && prefix < came.length && gone[prefix] === came[prefix])
        prefix++;
      let suffix = 0;
      while (
        suffix < gone.length - prefix &&
        suffix < came.length - prefix &&
        gone[gone.length - 1 - suffix] === came[came.length - 1 - suffix]
      )
        suffix++;
      const prefixLength = gone.slice(0, prefix).join("").length;
      const suffixLength = suffix ? gone.slice(-suffix).join("").length : 0;
      const remove = removed.length - prefixLength - suffixLength;
      const insert = added.slice(prefixLength, added.length - suffixLength);
      if (remove || insert) splices.push({ at: at + prefixLength, remove, insert });
      changed = { start: changed?.start ?? atAfter, end: atAfter + added.length };
      at += removed.length;
      atAfter += added.length;
      removed = "";
      added = "";
    }
  };
  for (const part of diffTokens(tokenize(before), tokenize(after))) {
    const text = part.value.join("");
    if (part.removed) removed += text;
    else if (part.added) added += text;
    else {
      flush();
      at += text.length;
      atAfter += text.length;
    }
  }
  flush();
  return { splices, changed };
}

/** At most this many partial-mark ranges are named in a marks_dropped warning. */
const MAX_DROPPED_RANGES = 32;

/** The advisory a replace_match receipt carries when a mark covered part of
 * the match but not all of it. The replacement keeps only marks shared by the
 * whole match, so these no longer cover it; the caller decides whether to
 * reapply them with format_match. `ranges` are offsets into match_text.
 * @param {readonly A.Mark[]} partial
 * @param {number} start
 * @param {number} end
 */
function marksDroppedWarning(partial, start, end) {
  const ranges = partial
    .map((mark) => ({
      mark: mark.name,
      start: Math.max(mark.start, start) - start,
      end: Math.min(mark.end, end) - start,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end || (a.mark < b.mark ? -1 : 1));
  return {
    code: /** @type {const} */ ("marks_dropped"),
    marks: [...new Set(ranges.map((range) => range.mark))],
    ranges: ranges.slice(0, MAX_DROPPED_RANGES),
    ...(ranges.length > MAX_DROPPED_RANGES && { ranges_truncated: true }),
    suggested_action:
      "The replacement is plain where these marks covered only part of the match. If it should keep them, apply format_match over the right ranges of the new text.",
  };
}

/** Replace one visible text range, preserving every untouched CRDT character:
 * only the words that differ between the match and the replacement are
 * spliced, so comment anchors on the rest of the match survive. The result
 * reports `matched: 1`, and a `marks_dropped` warning when a mark that
 * covered part of the match without covering all of it was crossed by a
 * replacement or touched by an insertion at its boundary: the inserted
 * characters are plain there. A replaced word inside a mark run, or text
 * inserted strictly inside one, continues the run; a partial mark none of
 * whose words changed still covers every character it did; neither is
 * reported.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {TextTraceEntry[]} [trace]
 * @param {{ anchor?: OccurrenceAnchor; budget?: MarkBudget; reads?: BlockReads }} [options]
 */
export function replaceMatch(doc, id, input, trace, { anchor, budget, reads } = {}) {
  const { text: replacement, runs } = replacementOf(input);
  /** @type {["blocks", string, "richText"]} */
  let path;
  /** @type {number} */
  let start;
  /** @type {number} */
  let end;
  if (input.column !== undefined && input.match_text === undefined) {
    const scope = resolveColumnScope(doc, id, input, reads, { pad: true });
    if (!scope || !scope.resolved.cell)
      throw refused("field_invalid", "column requires a table row's node_id", "column");
    path = textPath(id);
    start = scope.resolved.cell.contentStart;
    end = scope.resolved.cell.end;
    if (doc.blocks[id].richText.slice(start, end).includes("\ufffc"))
      throw refused(
        "node_type_mismatch",
        "This cell holds an inline image or line break; edit its text with match_text or rewrite the table with replace_nodes.",
        "column",
      );
  } else {
    ({ path, start, end } = locateRange(doc, id, input, anchor, reads));
  }
  if (end > start) refuseUnreadableText(runsOf(doc, id, reads), start, "replace_match");
  if (runs && inCodeBlock(doc, path, start, reads?.runs(id)))
    throw refused(
      "code_block",
      "replacement_markdown can't format text inside a code block; code text is unformatted. Use replacement.",
      "replacement_markdown",
    );
  const overlapping = A.marks(doc, path).filter((mark) => mark.start < end && mark.end > start);
  /** @param {A.Mark} mark */
  const covers = (mark) => mark.start <= start && mark.end >= end;
  const commonMarks = overlapping.filter(covers);
  const { splices, changed } = textSplices(doc.blocks[id].richText.slice(start, end), replacement);
  /** @param {A.Mark} mark */
  const same = (mark) => (/** @type {A.Mark} */ other) =>
    other.name === mark.name && other.value === mark.value;
  // Judged before splicing, in the document's offsets at that time. A splice
  // meets a mark when the characters it replaces overlap the mark, or its
  // insertion point touches it. A mark run that encloses the splice (the
  // replaced characters all inside it, or a pure insertion strictly inside
  // it) continues through the inserted text, as under a keystroke that
  // retypes a marked word. A pure insertion at a run's boundary, or a
  // replacement crossing its edge, does not spread the mark, and a partial
  // mark met that way is reported as dropped.
  /**
   * @param {A.Mark} mark
   * @param {TextSplice} splice
   */
  const meets = (mark, { at, remove }) =>
    remove
      ? mark.start < start + at + remove && mark.end > start + at
      : mark.start <= start + at && start + at <= mark.end;
  /**
   * @param {A.Mark} mark
   * @param {TextSplice} splice
   */
  const encloses = (mark, { at, remove }) =>
    remove
      ? mark.start <= start + at && start + at + remove <= mark.end
      : mark.start < start + at && start + at < mark.end;
  const partialMarks = overlapping.filter(
    (mark) =>
      !covers(mark) &&
      splices.some(
        (splice) => splice.insert.length && meets(mark, splice) && !encloses(mark, splice),
      ),
  );
  /** @type {{ start: number; end: number; keep: A.Mark[] }[]} */
  const inserted = [];
  let shift = 0;
  for (const splice of splices) {
    const at = start + splice.at + shift;
    A.splice(doc, path, at, splice.remove, splice.insert);
    reads?.spliced(id, at, splice.remove, splice.insert);
    if (splice.insert.length)
      inserted.push({
        start: at,
        end: at + splice.insert.length,
        keep: [
          ...commonMarks,
          ...overlapping.filter((mark) => !covers(mark) && encloses(mark, splice)),
        ],
      });
    shift += splice.insert.length - splice.remove;
  }
  for (const { keep, ...range } of inserted) {
    const actual = A.marks(doc, path).filter(
      (mark) => mark.start < range.end && mark.end > range.start,
    );
    // A splice inherits marks at its insertion boundary. That can drop a
    // non-expanding link or spread a partial bold run across the insertion.
    // Reconcile only inserted characters against the marks they keep: those
    // shared by the full match, and the runs that enclose this insertion.
    // Untouched characters keep their own marks.
    for (const mark of actual)
      if (!keep.some(same(mark))) A.unmark(doc, path, { ...range, expand: "none" }, mark.name);
    for (const mark of keep)
      if (
        !actual.some(
          (current) =>
            same(mark)(current) && current.start <= range.start && current.end >= range.end,
        )
      )
        A.mark(doc, path, { ...range, expand: markExpand(mark.name) }, mark.name, mark.value);
  }
  if (inserted.length)
    stampMarks(stampable(doc), [
      ...new Set(inserted.flatMap(({ keep }) => keep.map((mark) => mark.name))),
    ]);
  if (runs) applyRuns(doc, path, start, runs, commonMarks, budget);
  // The splices above stay inside the match's text, and the rest are marks.
  reads?.marked(id);
  // The caret covers the words that changed; a replacement that changed
  // nothing shows the match it addressed.
  trace?.push({
    type: "text",
    block_id: id,
    ...(changed ? { start: start + changed.start, end: start + changed.end } : { start, end }),
  });
  // Formatting written in replacement_markdown is explicit: nothing to report.
  const warn = !runs && partialMarks.length;
  return {
    op: /** @type {const} */ ("replace_match"),
    matched: /** @type {const} */ (1),
    ...(warn ? { warnings: [marksDroppedWarning(partialMarks, start, end)] } : {}),
  };
}

/** The replacement text of a replace_match, and its formatting runs when it
 * came from replacement_markdown. Exactly one of the two is required.
 * @param {PassageInput} input
 * @returns {{ text: string; runs: InlineRun[] | null }}
 */
export function replacementOf(input) {
  const literal = input.replacement !== undefined;
  if (literal === (input.replacement_markdown !== undefined))
    throw refused(
      "field_invalid",
      "replace_match takes replacement or replacement_markdown, not both",
      "replacement",
    );
  if (literal) return { text: replacementLiteral(input.replacement, "replacement"), runs: null };
  const source = replacementLiteral(input.replacement_markdown, "replacement_markdown");
  const runs = parseInlineMarkdown(source);
  return { text: runs.map((run) => run.text).join(""), runs };
}

/** Set the formatting of the replaced text, which now starts at `start`, to
 * what replacement_markdown wrote. Marks that covered the whole match stay,
 * as for a literal replacement. Every other mark this build knows is cleared
 * from the range before the written marks are applied. Marks this build
 * doesn't know are kept: Markdown can't express them.
 * @param {A.Doc<PageDoc>} doc
 * @param {A.Prop[]} path
 * @param {number} start
 * @param {readonly InlineRun[]} runs
 * @param {readonly A.Mark[]} commonMarks
 * @param {MarkBudget | undefined} budget
 * @returns {void}
 */
function applyRuns(doc, path, start, runs, commonMarks, budget) {
  const end = start + runs.reduce((length, run) => length + run.text.length, 0);
  if (end === start) return;
  spendMarkWrites(
    budget,
    runs.reduce((count, run) => count + Object.keys(run.marks).length, 0),
  );
  const kept = new Set(commonMarks.map((mark) => mark.name));
  const clear = new Set(
    A.marks(doc, path)
      .filter((mark) => mark.start < end && mark.end > start)
      .map((mark) => mark.name)
      .filter((name) => isKnownMark(name) && !kept.has(name)),
  );
  for (const name of clear) A.unmark(doc, path, { start, end, expand: "none" }, name);
  /** @type {Set<string>} */
  const written = new Set();
  let at = start;
  for (const run of runs) {
    const next = at + run.text.length;
    for (const [name, value] of Object.entries(run.marks)) {
      A.mark(doc, path, { start: at, end: next, expand: markExpand(name) }, name, value);
      written.add(name);
    }
    at = next;
  }
  stampMarks(stampable(doc), [...written]);
}

/** Normalize format_match `add` input into stored Automerge mark values.
 * @param {unknown} add
 * @returns {Record<string, A.MarkValue>}
 */
export function formatMarks(add) {
  if (add === undefined) return {};
  if (!add || typeof add !== "object" || Array.isArray(add))
    throw refused("field_invalid", "add must map mark names to values", "add");
  return Object.fromEntries(
    Object.entries(/** @type {Record<string, unknown>} */ (add)).map(([name, value]) => {
      if (!isKnownMark(name))
        throw refused("field_invalid", `Unsupported rich mark: ${name}`, "add");
      const rule = markSpec(name).value;
      if (rule.type === "flag" && value !== true)
        throw refused("field_invalid", `${name} takes the value true`, "add");
      if (name === "highlight") return [name, normalizeHighlight(value)];
      return [name, encodeMarkValue(name, value)];
    }),
  );
}

/** Validate format_match's add and remove. Returns the stored mark values to
 * add and the mark names to remove.
 * @param {PassageInput} input
 * @returns {{ add: Record<string, A.MarkValue>; remove: string[] }}
 */
export function formatChanges(input) {
  const add = formatMarks(input.add);
  const remove = input.remove ?? [];
  if (!Array.isArray(remove) || remove.some((name) => typeof name !== "string"))
    throw refused("field_invalid", "remove must be a list of mark names", "remove");
  const removeNames = /** @type {string[]} */ (remove);
  for (const name of removeNames)
    if (!isKnownMark(name))
      throw refused("field_invalid", `Unsupported rich mark: ${name}`, "remove");
  if (!Object.keys(add).length && !removeNames.length)
    throw refused("field_invalid", "format_match requires add or remove", "add");
  if (removeNames.some((name) => Object.hasOwn(add, name)))
    throw refused("field_invalid", "A mark cannot be both added and removed", "remove");
  return { add, remove: removeNames };
}

/** Add or remove marks over one visible text range, or over every match with
 * `all: true`. Text and CRDT identity are unchanged; a mark added over an
 * existing one with a different value replaces that value in the range.
 *
 * Code text is unformatted. One addressed match inside a code block is
 * refused; with `all`, matches in code are left alone and counted in
 * `skipped_in_code`.
 * @param {A.Doc<PageDoc>} doc
 * @param {string} id
 * @param {PassageInput} input
 * @param {TextTraceEntry[]} [trace]
 * @param {{ anchor?: OccurrenceAnchor; budget?: MarkBudget; reads?: BlockReads }} [options]
 */
export function formatMatch(doc, id, input, trace, { anchor, budget, reads } = {}) {
  const { add, remove } = formatChanges(input);
  const located = { ...input, op: "format_match" };
  const path = textPath(id);
  /** @type {VisibleRange[]} */
  let ranges;
  let skipped = 0;
  if (input.all === undefined) {
    const range = locateRange(doc, id, located, anchor, reads);
    if (range.start === range.end)
      throw refused("match_zero", "format_match found an empty cell", "column");
    if (inCodeBlock(doc, path, range.start, reads?.runs(id)))
      throw refused(
        "code_block",
        "format_match can't format text inside a code block; code text is unformatted.",
        "match_text",
      );
    ranges = [range];
  } else {
    const found = findAllVisibleRanges(doc, id, located, reads);
    if (found.length > MAX_ALL_RANGES)
      throw refused(
        "match_many",
        `format_match all found ${found.length} matches; at most ${MAX_ALL_RANGES} per operation. Narrow it with a node's node_id, context or a longer match_text.`,
      );
    ranges = found.filter((range) => !range.code);
    skipped = found.length - ranges.length;
    if (!ranges.length)
      throw refused(
        "code_block",
        "format_match found matches only inside code blocks; code text is unformatted.",
        "match_text",
      );
  }
  const spans = runsOf(doc, id, reads);
  for (const range of ranges) refuseUnreadableText(spans, range.start, "format_match");
  spendMarkWrites(budget, ranges.length * (Object.keys(add).length + remove.length));
  for (const { start, end } of ranges) {
    for (const name of remove) A.unmark(doc, path, { start, end, expand: "both" }, name);
    for (const [name, value] of Object.entries(add))
      A.mark(doc, path, { start, end, expand: markExpand(name) }, name, value);
  }
  stampMarks(stampable(doc), Object.keys(add));
  reads?.marked(id);
  const last = ranges.at(-1);
  if (last) trace?.push({ type: "text", block_id: id, start: last.start, end: last.end });
  return {
    op: /** @type {const} */ ("format_match"),
    matched: ranges.length,
    ...(skipped ? { skipped_in_code: skipped } : {}),
  };
}

// Whether native position `at` sits in a code block: the nearest block marker
// before it is a code-block marker. `spans` are the text's stored spans or
// its text runs, when the caller has them.
/**
 * @param {A.Doc<PageDoc>} doc
 * @param {A.Prop[]} path
 * @param {number} at
 * @param {readonly (A.Span | TextRun)[]} [spans]
 * @returns {boolean}
 */
export function inCodeBlock(doc, path, at, spans) {
  let pos = 0,
    code = false;
  for (const span of spans ?? A.spans(doc, path)) {
    if (pos > at) break;
    if (span.type === "block") {
      code = markerType(span.value) === "code-block";
      pos += 1;
    } else pos += span.value.length;
  }
  return code;
}
