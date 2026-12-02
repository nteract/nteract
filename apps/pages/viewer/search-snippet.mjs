// @ts-check
// A search_pages snippet as render segments: `{ text, marks }`, where marks
// are UTF-16 `[start, end]` ranges of `text` that matched, becomes a list of
// `{ text, marked }` runs in order. Pure; BodySearchSection.jsx draws each
// marked run in a <mark>.

/**
 * @typedef {{ text?: unknown; marks?: unknown }} SearchSnippetInput
 * @typedef {{ text: string; marked: boolean }} SnippetSegment
 */

/**
 * @param {unknown} mark
 * @returns {mark is [number, number]}
 */
const isMarkRange = (mark) =>
  Array.isArray(mark) &&
  mark.length === 2 &&
  Number.isInteger(mark[0]) &&
  Number.isInteger(mark[1]);

/**
 * The runs of `snippet.text`, each marked or not. Every range is clamped to
 * the text. A range that is empty after clamping, reversed, not a pair of
 * integers, or that overlaps one before it (in start order) is ignored. The
 * runs always join back to the whole text; adjacent marked runs stay apart,
 * one per range.
 * @param {SearchSnippetInput | null | undefined} snippet
 * @returns {SnippetSegment[]}
 */
export function snippetSegments(snippet) {
  const text = typeof snippet?.text === "string" ? snippet.text : "";
  if (!text) return [];
  /**
   * @param {[number, number]} range
   * @returns {[number, number]}
   */
  const clampRange = ([start, end]) => [clamp(start, text.length), clamp(end, text.length)];
  const ranges = (Array.isArray(snippet?.marks) ? snippet.marks : [])
    .filter(isMarkRange)
    .map(clampRange)
    .filter(([start, end]) => start < end)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  /** @type {SnippetSegment[]} */
  const segments = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start < at) continue;
    if (start > at) segments.push({ text: text.slice(at, start), marked: false });
    segments.push({ text: text.slice(start, end), marked: true });
    at = end;
  }
  if (at < text.length) segments.push({ text: text.slice(at), marked: false });
  return segments;
}

/**
 * @param {number} value
 * @param {number} length
 * @returns {number}
 */
const clamp = (value, length) => Math.min(Math.max(value, 0), length);
