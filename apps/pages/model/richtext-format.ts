// The rich-text block format and span helpers that need no codec. The browser
// imports these without loading markdown-it or ProseMirror.
import * as A from "@automerge/automerge/slim";
import { markerName, markerType } from "./node-registry.ts";

export { safeUrl } from "./marks.ts";

export const textPath = (id: string): ["blocks", string, "richText"] => ["blocks", id, "richText"];

/** Path reads resolve the last map key against the live handle, even on a
 * view. Resolve the text object and its contents at the same saved heads. */
export function historicalText(view: A.Doc<unknown>, owner: object) {
  const backend = A.getBackend(view);
  const heads = A.getHeads(view);
  const id = A.getObjectId(owner);
  const text = id && backend.getWithType(id, "richText", heads);
  if (!text || text[0] !== "text") throw Error("Historical rich text unavailable");
  const objectId = text[1];
  return {
    objectId,
    spans: backend.spans(objectId, heads),
    cursorAt: (at: number) => backend.getCursor(objectId, at, heads),
  };
}

/** Soft ceiling (UTF-16 units) for appending into an existing edge block.
 * Past this size, unanchored appends (agent and browser) start a new storage
 * block so per-block Automerge span reads, editor writes, and passage guards
 * stay bounded without touching existing nodes or comment anchors. */
export const MAX_FLOW_BLOCK_LENGTH = 16_384;

/** What a stored type or parent that isn't a name reads as where a reader
 * needs a name: one this build doesn't know, which no registry name or
 * quotable notice matches. */
export const UNREADABLE_NAME = "(unreadable name)";

/**
 * A stored marker's parents as names: its list, or none when a peer
 * stored anything else there. A parent that isn't a name reads as
 * UNREADABLE_NAME. Every reader of stored spans reads parents through
 * this.
 */
export const markerParents = (value: unknown): string[] => {
  const parents =
    value && typeof value === "object" ? (value as { parents?: unknown }).parents : undefined;
  return Array.isArray(parents)
    ? parents.map((parent) => markerName(parent) ?? UNREADABLE_NAME)
    : [];
};

// A stored name that isn't one keys as its own JSON, so it never equals a name.

const nameKey = (raw: unknown) => markerName(raw) ?? { raw };
// Structured attrs (source bindings) have no meaningful map key order.
// Comparing their incidental insertion order would replace an unchanged marker.

const attrKey = (value: unknown): unknown =>
  A.isImmutableString(value)
    ? String(value)
    : Array.isArray(value)
      ? value.map(attrKey)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, attrKey((value as Record<string, unknown>)[key])]),
          )
        : value;

const markerKey = (value: Record<string, unknown>): string =>
  JSON.stringify([
    nameKey(value.type),
    Array.isArray(value.parents) ? value.parents.map(nameKey) : [value.parents ?? null],
    Object.entries((value.attrs ?? {}) as Record<string, unknown>)
      .map(([key, item]) => [key, attrKey(item)] as [string, unknown])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    !!value.isEmbed,
  ]);

/**
 * Stored markers that differ from the supplied spans at the same offset.
 */
function misstored(
  stored: readonly A.Span[],
  spans: readonly A.Span[],
): [number, Record<string, A.MaterializeValue>][] {
  const wanted: Map<number, Record<string, A.MaterializeValue>> = new Map();
  let at = 0;
  for (const span of spans) {
    if (span.type === "block") wanted.set(at, span.value);
    at += span.type === "text" ? span.value.length : 1;
  }

  const wrong: [number, Record<string, A.MaterializeValue>][] = [];
  at = 0;
  for (const span of stored) {
    if (span.type === "block") {
      const value = wanted.get(at);
      if (value && markerKey(value) !== markerKey(span.value)) wrong.push([at, value]);
    }
    at += span.type === "text" ? span.value.length : 1;
  }
  return wrong;
}

/**
 * Inside a change: store `spans` as the text at `path`, as `A.updateSpans`
 * does, giving every marker exactly the value `spans` gives it. Automerge
 * 3.5's updateSpans diffs a marker's `parents` list in place, and when a
 * rewrite changes the parents of several markers it can store a list other
 * than the one given (a table row's parents become `["table", "table"]`).
 * A second updateSpans, now over markers of the right types, edits those
 * lists in place, which keeps every marker and so its cursor (its node id).
 * A marker still wrong after that is replaced with `A.updateBlock`, which
 * deletes the marker and inserts a new one: its node id changes. Return
 * the stored spans so callers can check their projections without rereading.
 */
export function updateSpansExactly(
  doc: A.Doc<unknown>,
  path: A.Prop[],
  spans: A.Span[],
  config?: A.UpdateSpansConfig,
): A.Span[] {
  A.updateSpans(doc, path, spans, config);
  const first = A.spans(doc, path);
  if (!misstored(first, spans).length) return first;
  A.updateSpans(doc, path, spans, config);
  const second = A.spans(doc, path);
  const wrong = misstored(second, spans);
  for (const [at, value] of wrong)
    A.updateBlock(doc, path, at, value as Record<string, A.AutomergeValue>);
  return wrong.length ? A.spans(doc, path) : second;
}
// Code text is unformatted: ProseMirror's code_block allows no marks and a
// Markdown fence can't express them. Marks a writer left on code text are not
// read, so one stray mark can't make the whole Page unreadable.

export function codeTextUnmarked(spans: readonly A.Span[]): A.Span[] {
  let code = false;
  return spans.map((span) => {
    if (span.type === "block") code = markerType(span.value) === "code-block";
    return code && span.type === "text" && Object.keys(span.marks ?? {}).length
      ? { ...span, marks: {} }
      : span;
  });
}
// For a whitespace-only run, code, link, highlight and text color all wrap
// the whitespace in Markdown delimiters or HTML tags.
// Strong, em and strike expel it: when one of them opens on that run, the run
// is written as plain whitespace and none of its marks open. A mark this build
// doesn't know is written as plain text. A new mark in marks.json belongs in
// one of these lists (model/blank-block.test.mjs checks each mark).
const WHITESPACE_VISIBLE_MARKS = ["code", "link", "highlight", "color"];
const WHITESPACE_EXPELLING_MARKS = ["strong", "em", "strike"];

const hasMark = (marks: Record<string, unknown> | undefined, names: readonly string[]) =>
  names.some((name) => marks?.[name] != null);

const inlineParents = (parents: readonly string[] = []) =>
  parents.length === 0 || (parents.length === 1 && parents[0] === "paragraph");
/**
 * Whether a block holds nothing a reader would see: the same answer as
 * `!blockMarkdown(block).trim()`, read from the stored content without the
 * Markdown codec. A rich block is blank when it holds only top-level
 * paragraphs with whitespace text and trailing hard breaks. Any other marker
 * (heading, list item, quote, code block, table, rule) or embed (image,
 * dataframe, a node this build doesn't know) has a Markdown form, and so does
 * a hard break followed by text in its paragraph (`\` at the line end).
 */
export function isBlankBlock(block: A.Doc<{ richText: string }>): boolean {
  let breakPending = false;
  for (const span of A.spans(block, ["richText"])) {
    if (span.type === "text") {
      if (breakPending || span.value.trim()) return false;
      // In a blank block no mark is open before this run: only text, an
      // image or a hard break followed by text could have opened one.
      if (
        hasMark(span.marks, WHITESPACE_VISIBLE_MARKS) &&
        !hasMark(span.marks, WHITESPACE_EXPELLING_MARKS)
      )
        return false;
      continue;
    }
    if (span.type !== "block") return false;
    const type = markerType(span.value),
      parents = markerParents(span.value),
      isEmbed = span.value?.isEmbed;
    if (isEmbed && type === "hard-break" && inlineParents(parents)) breakPending = true;
    else if (!isEmbed && type === "paragraph" && !parents.length) breakPending = false;
    else return false;
  }
  return true;
}

export function richSize(block: A.Doc<{ richText: string }>): number {
  return new TextEncoder().encode(JSON.stringify(A.spans(block, ["richText"]))).length;
}
