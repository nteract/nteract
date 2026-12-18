// The phone bar's Select button. Touch selection on iOS takes a long press
// and a menu that doesn't always come, so the bar selects for the writer:
// the word at the caret, then its sentence, then its paragraph.

export type TextRange = { from: number; to: number };

type Segment = { segment: string; index: number; isWordLike?: boolean };
type Segmenter = { segment(text: string): Iterable<Segment> };
type SegmenterMaker = (granularity: "word" | "sentence") => Segmenter;

const intl: SegmenterMaker = (granularity) => new Intl.Segmenter(undefined, { granularity });

const contains = (outer: TextRange, inner: TextRange) =>
  outer.from <= inner.from && outer.to >= inner.to;
const larger = (outer: TextRange, inner: TextRange) =>
  contains(outer, inner) && outer.to - outer.from > inner.to - inner.from;

/** The word holding `range`, or beside a caret that touches one. */
function wordAt(text: string, range: TextRange, make: SegmenterMaker): TextRange | null {
  let before: TextRange | null = null;
  for (const { segment, index, isWordLike } of make("word").segment(text)) {
    if (!isWordLike) continue;
    const word = { from: index, to: index + segment.length };
    if (contains(word, range)) return word;
    if (word.to <= range.from) before = word;
    // A caret in the space between words takes the word before it, as a
    // writer who just finished typing it expects, or else the one after.
    else if (word.from >= range.to) return range.from === range.to ? (before ?? word) : null;
  }
  return range.from === range.to ? before : null;
}

/** The sentence holding `range`, without the space that follows it. */
function sentenceAt(text: string, range: TextRange, make: SegmenterMaker): TextRange | null {
  for (const { segment, index } of make("sentence").segment(text)) {
    const sentence = { from: index, to: index + segment.trimEnd().length };
    const whole = { from: index, to: index + segment.length };
    if (contains(whole, range)) return contains(sentence, range) ? sentence : whole;
  }
  return null;
}

/**
 * The next larger thing to select in a paragraph's `text`: the word around
 * `range`, then the sentence, then all of it. Offsets count UTF-16 units from
 * the paragraph's start. Returns `range` itself when it already covers the
 * paragraph.
 */
export function selectMore(text: string, range: TextRange, make: SegmenterMaker = intl): TextRange {
  const from = Math.max(0, Math.min(range.from, range.to));
  const current = { from, to: Math.min(text.length, Math.max(range.from, range.to)) };
  const all = { from: 0, to: text.length };
  // The word beside a caret needn't hold it: the caret may sit after the
  // full stop that follows the word.
  const word = wordAt(text, current, make);
  if (word && current.from === current.to) return word;
  for (const next of [word, sentenceAt(text, current, make), all])
    if (next && larger(next, current)) return next;
  return current;
}
