// Find text in the open Page: each text block that holds the query, with the
// heading it sits under and a snippet around the first match. Projected on
// read from the Automerge document, as model/page-outline.ts is; nothing is
// stored and nothing leaves the browser.
import * as A from "@automerge/automerge/slim";
import { markerType } from "./node-registry.ts";
import { orderedBlockIds } from "./order.ts";
import { pageOutline, type PageOutlineDoc, type PageOutlineItem } from "./page-outline.ts";

export type PageTextMatch = Readonly<{
  id: string;
  /** The heading the text sits under, or null before the first heading. */
  heading: Readonly<{ text: string; anchor: string }> | null;
  /** `marks` are UTF-16 `[start, end]` ranges of `text` (search-snippet.ts). */
  snippet: Readonly<{ text: string; marks: [number, number][] }>;
}>;

/** A shorter query matches too much of a Page to be worth listing. */
export const PAGE_TEXT_QUERY_MIN = 2;
export const PAGE_TEXT_MATCH_LIMIT = 8;
const BEFORE = 32;
const AFTER = 72;

/**
 * The snippet around the first `needle` in `text`: up to BEFORE characters
 * ahead of it, from a word's start, and AFTER behind it. Every match inside
 * the snippet is marked. `lower` is `text` lowercased at the same length.
 */
function snippetAround(text: string, lower: string, needle: string, first: number) {
  let start = Math.max(0, first - BEFORE);
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space < first) start = space + 1;
  }
  const end = Math.min(text.length, first + needle.length + AFTER);
  const lead = start > 0 ? "…" : "";
  const marks: [number, number][] = [];
  for (let at = first; at >= 0 && at + needle.length <= end; ) {
    marks.push([at - start + lead.length, at - start + lead.length + needle.length]);
    at = lower.indexOf(needle, at + needle.length);
  }
  return {
    text: lead + text.slice(start, end).trimEnd() + (end < text.length ? "…" : ""),
    marks,
  };
}

/**
 * The Page's text blocks that hold `query`, in document order, at most
 * `limit`. Case is ignored. A heading matches on its own text and names
 * itself as the place to go.
 */
export function pageTextMatches(
  doc: PageOutlineDoc | null | undefined,
  query: string,
  limit = PAGE_TEXT_MATCH_LIMIT,
): PageTextMatch[] {
  const needle = query.trim().toLowerCase();
  if (!doc?.blocks || needle.length < PAGE_TEXT_QUERY_MIN) return [];
  const headings = new Map<string, PageOutlineItem>(
    pageOutline(doc).map((item) => [item.id, item]),
  );
  const matches: PageTextMatch[] = [];
  let heading: PageOutlineItem | null = null;
  for (const blockId of orderedBlockIds(doc)) {
    let ordinal = 0;
    let line = 0;
    let text = "";
    const flush = () => {
      const lower = text.toLowerCase();
      // Lowercasing changes the length of a few characters; the marks would
      // then name the wrong text.
      const first = lower.length === text.length ? lower.indexOf(needle) : -1;
      if (first >= 0 && matches.length < limit)
        matches.push(
          Object.freeze({
            id: `${blockId}:${line}`,
            heading: heading && { text: heading.text, anchor: heading.anchor },
            snippet: snippetAround(text, lower, needle, first),
          }),
        );
      text = "";
      line++;
    };
    for (const span of A.spans(doc.blocks[blockId] as A.Doc<unknown>, ["richText"])) {
      if (span.type === "text") {
        text += String(span.value ?? "");
        continue;
      }
      if (span.type !== "block") continue;
      const value = (span.value ?? {}) as Record<string, unknown>;
      if (value.isEmbed) {
        // A line break or an inline image, equation or chip parts two words.
        text += " ";
        continue;
      }
      flush();
      if (markerType(value) === "heading")
        heading = headings.get(`h:${blockId}:${ordinal++}`) ?? heading;
    }
    flush();
    if (matches.length >= limit) break;
  }
  return matches;
}
