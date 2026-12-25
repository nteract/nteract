/** Case-insensitive literal search over visible text, shared by read_page's
 * `search` and the presence markers its hits leave. */

const fold = (text: string) => text.toLowerCase().replaceAll("ς", "σ");

/** `text` folded for matching. `range` maps a match in the folded text back to
 * UTF-16 offsets in `text`: lowercasing can lengthen a string ("İ"). Both
 * lowercase sigmas fold together, because which one a capital becomes depends
 * on its neighbors, so a term and the text around it could disagree. */
function folded(text: string) {
  const whole = fold(text);
  if (whole.length === text.length)
    return { text: whole, range: (at: number, length: number) => [at, at + length] as const };
  const starts: number[] = [],
    ends: number[] = [];
  let out = "",
    offset = 0;
  for (const char of text) {
    const lower = fold(char);
    for (let i = 0; i < lower.length; i++) {
      starts.push(offset);
      ends.push(offset + char.length);
    }
    out += lower;
    offset += char.length;
  }
  return {
    text: out,
    range: (at: number, length: number) => [starts[at], ends[at + length - 1]] as const,
  };
}

/** Every occurrence of each nonempty term in `text`, term by term, as
 * `[start, end]` UTF-16 offsets. Occurrences of one term can overlap. */
export function* literalMatches(text: string, terms: readonly string[]) {
  const haystack = folded(text);
  for (const term of terms) {
    const needle = fold(term);
    for (
      let at = haystack.text.indexOf(needle);
      at >= 0;
      at = haystack.text.indexOf(needle, at + 1)
    )
      yield haystack.range(at, needle.length);
  }
}

/** The earliest occurrence in `text` of any term, or null. */
export function firstLiteralMatch(text: string, terms: readonly string[]) {
  const haystack = folded(text);
  let first: readonly [number, number] | null = null;
  for (const term of terms) {
    const needle = fold(term),
      at = haystack.text.indexOf(needle);
    if (at < 0) continue;
    const range = haystack.range(at, needle.length);
    if (!first || range[0] < first[0]) first = range;
  }
  return first;
}
