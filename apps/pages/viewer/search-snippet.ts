// A search_pages snippet as render segments: `{ text, marks }`, where marks
// are UTF-16 `[start, end]` ranges of `text` that matched, becomes a list of
// `{ text, marked }` runs in order. Pure; BodySearchSection.tsx draws each
// marked run in a <mark>.

export type SearchSnippetInput = { text?: unknown; marks?: unknown };
export type SnippetSegment = { text: string; marked: boolean };

const isMarkRange = (mark: unknown): mark is [number, number] =>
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
 */
export function snippetSegments(snippet: SearchSnippetInput | null | undefined): SnippetSegment[] {
  const text = typeof snippet?.text === "string" ? snippet.text : "";
  if (!text) return [];

  const clampRange = ([start, end]: [number, number]): [number, number] => [
    clamp(start, text.length),
    clamp(end, text.length),
  ];
  const ranges = (Array.isArray(snippet?.marks) ? snippet.marks : [])
    .filter(isMarkRange)
    .map(clampRange)
    .filter(([start, end]) => start < end)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const segments: SnippetSegment[] = [];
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

const clamp = (value: number, length: number): number => Math.min(Math.max(value, 0), length);
