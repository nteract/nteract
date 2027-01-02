import { markerType } from "./node-registry.ts";
import * as A from "@automerge/automerge/slim";
import { componentProblem, isMentionComponent, validComponent } from "./component-catalog.ts";
import {
  scanMarkdown,
  normalizeSource,
  locate,
  unsupportedMarkdownError,
} from "./markdown-scan.ts";
import { parseAgentMarkdown } from "./markdown-import.ts";
import { updateSpansConfig } from "./marks.ts";
import { updateSpansExactly } from "./richtext-format.ts";
import { pageSpans, validateRichSpans } from "./richtext-spans.ts";
import { Leaf } from "wordgard/doc";
import { LineBreak, Paragraph, decode, encode, schema } from "./wordgard-doc.ts";
import { stampSpans } from "./schema-features.ts";
import { DATAFRAME_BLOCK } from "../shared/dataset-assets.ts";
import { VIEW_BLOCK } from "../shared/views.ts";
import {
  COMMENT_MAX_BYTES,
  COMMENT_MAX_LENGTH,
  PLAIN_FORMAT,
  commentSpansMeasure,
} from "./comment-text.ts";

export { COMMENT_MAX_BYTES, COMMENT_MAX_LENGTH, PLAIN_FORMAT } from "./comment-text.ts";
export {
  commentMarkdown,
  commentBodyProjection,
  commentMessageState,
  commentThreadState,
} from "./comment-read.ts";

export type MissingMarkerEntry = {
  at: number;
  markers: readonly { type: string; parents: readonly string[]; attrs?: Record<string, unknown> }[];
};
export type CommentContentInput = { body?: unknown; body_format?: string };

/** The most UTF-8 bytes of `body` source a tool write may send. The stored
 * content rule still applies to what it parses to. */
export const COMMENT_MAX_SOURCE = COMMENT_MAX_BYTES;

/**
 * `spans` in the editor's form: what Wordgard's `encode` writes for the
 * tree they decode to, the form every Page body is in. Refuses spans the
 * editor can't hold whole, as pageSpans does.
 */
export function editorCommentSpans(spans: readonly A.Span[]): A.Span[] {
  const decoded = decode(spans);
  if (decoded.lossy || decoded.newer)
    throw Object.assign(Error("This comment has content the Pages editor can't hold"), {
      code: "markdownless_node",
    });
  return encode(decoded.doc);
}

/**
 * Spans as stored, for comparing forms: plain data with sorted keys, marks
 * always present, and adjacent text runs with the same marks joined, the
 * way Automerge reads them back.
 */
function storedForm(spans: readonly A.Span[]): string {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
          )
        : value;

  const out: unknown[] = [];
  for (const span of JSON.parse(JSON.stringify(spans)) as Array<{
    type: string;
    value: string;
    marks?: Record<string, unknown>;
  }>) {
    const last = out.at(-1) as { type?: string; value?: string; marks?: unknown } | undefined;
    const marks = span.marks ?? {};
    if (span.type !== "text") out.push(sorted(span));
    else if (last?.type === "text" && JSON.stringify(last.marks) === JSON.stringify(sorted(marks)))
      last.value += span.value;
    else out.push({ type: "text", value: span.value, marks: sorted(marks) });
  }
  return JSON.stringify(out);
}

/**
 * Whether `spans` are in the editor's form: what `encode` writes for the
 * tree they decode to, or what a merge of such writes leaves. Admission
 * refuses anything else (comment-authority.ts).
 *
 * decode reads more than the editor writes, and quietly normalizes what it
 * reads: a newline stored as text in prose (which the agent reader keeps as
 * text and people see as a line break), marks on code text, attrs a marker
 * doesn't use, a link with no title, the forms an earlier build wrote. So
 * "decode reads it without loss" would let a client store a message that
 * people and agents read differently, or that carries data no reader shows
 * and the next edit drops. The check compares the spans with the editor's
 * own encoding of what they read as.
 *
 * A merge of two valid edits can leave two shapes no single writer does,
 * and both are in the form: unmarked text (a peer typed into a node another
 * deleted), and a container whose marker is gone while a node a peer added
 * inside it survives (decode's `rebuilt`). The comparison counts the
 * markers a writer would store for those as present.
 */
export function isEditorForm(spans: readonly A.Span[]): boolean {
  try {
    const decoded = decode(spans);
    // decode draws what this build can't read as a notice instead of
    // throwing; a notice is never the editor's form.
    if (decoded.lossy || decoded.newer) return false;

    const missing: MissingMarkerEntry[] = [
      ...decoded.unmarked.map(({ at, markers }: MissingMarkerEntry) => ({
        at,
        markers,
      })),
      ...decoded.rebuilt.map(
        ({ at, type, parents }: { at: number; type: string; parents: string[] }) => ({
          at,
          markers: [{ type, parents, attrs: WRITTEN_ATTRS[type] ?? {} }],
        }),
      ),
    ].sort((a, b) => a.at - b.at);
    return storedForm(withMarkers(spans, missing)) === storedForm(encode(decoded.doc));
  } catch {
    return false;
  }
}

// The attrs encode writes for a container that has none of its own.

const WRITTEN_ATTRS: Record<string, Record<string, unknown>> = {
  "task-list-item": { checked: false },
};

/**
 * `spans` with the markers `missing` names (`[{ at, markers }]`, sorted by
 * `at`) inserted at their text offsets.
 */
function withMarkers(
  spans: readonly A.Span[],
  unmarked: readonly MissingMarkerEntry[],
): readonly A.Span[] {
  if (!unmarked.length) return spans;

  const out: A.Span[] = [];
  let at = 0,
    next = 0;
  const insert = () => {
    while (next < unmarked.length && unmarked[next].at === at) {
      for (const { type, parents, attrs = {} } of unmarked[next].markers)
        out.push({
          type: "block",
          value: {
            type: new A.ImmutableString(type),
            parents: parents.map((parent) => new A.ImmutableString(parent)),
            attrs,
            isEmbed: false,
          },
        } as A.Span);
      next++;
    }
  };
  for (const span of spans) {
    if (span.type !== "text") {
      insert();
      out.push(span);
      at++;
      continue;
    }
    let value = span.value;
    while (next < unmarked.length && unmarked[next].at < at + value.length) {
      const cut = unmarked[next].at - at;
      if (cut > 0) out.push({ ...span, value: value.slice(0, cut) });
      value = value.slice(cut);
      at += cut;
      insert();
    }
    insert();
    if (value) out.push({ ...span, value });
    at += value.length;
  }
  insert();
  return out;
}

/**
 * Literal text as a comment's spans: one paragraph, each newline a hard
 * break, no marks. `*` stays a `*`.
 */
export const plainCommentSpans = (text: unknown): A.Span[] =>
  encode(
    schema.doc([
      Paragraph.create(
        String(text)
          .split("\n")
          .flatMap((part, i) => [...(i ? [LineBreak] : []), ...(part ? [Leaf.text(part)] : [])]),
      ),
    ]),
  );

/**
 * An agent's Markdown as a comment's spans, through the Page body's path
 * (pageSpans): math and HTML are refused with `unsupported_markdown`.
 */
export const markdownCommentSpans = (source: string): A.Span[] => {
  const text = normalizeSource(source);
  const first = scanMarkdown(text, undefined, true).found[0];
  if (first) throw unsupportedMarkdownError(locate(text, first));
  return pageSpans(parseAgentMarkdown(source, { commentBody: true }));
};

/**
 * A comment body's Markdown as spans. A refusal also names the comment's
 * other way out: Markdown is the default, so the caller may not have chosen
 * it.
 */
const commentMarkdownSpans = (source: string): A.Span[] => {
  try {
    return markdownCommentSpans(source);
  } catch (error) {
    if (error instanceof Error && (error as { code?: unknown }).code === "unsupported_markdown")
      error.message += ' To keep the whole comment as literal text, pass body_format: "plain".';
    throw error;
  }
};

const LENGTH_MESSAGE = `Comment must contain 1–${COMMENT_MAX_LENGTH} characters`;

/**
 * The one content rule for a comment message, shared by tool writes, the
 * browser and native admission (comment-authority.ts), so none of them
 * accepts what another refuses.
 *
 * A message is its spans. They need non-whitespace text or at least one
 * valid embed (an image), so an image-only comment is content. They hold at
 * most 16000 text characters; block markers don't count, so the span form
 * never changes a message's length. They fit in 64 KiB and pass the Page's
 * rich-text validation.
 *
 * Throws an Error naming the problem.
 */

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

const isLineBreak = (span: A.Span | null | undefined) =>
  span?.type === "block" && span.value?.isEmbed === true && markerType(span.value) === "hard-break";

/**
 * How many lines `spans` hold: one more than their hard breaks.
 */
export const commentLines = (spans: readonly A.Span[]): number =>
  spans.filter(isLineBreak).length + 1;

export function validateCommentSpans(spans: unknown): void {
  if (!Array.isArray(spans)) throw Error("Rich comment content is not rich text");
  const list = spans as A.Span[];
  if (bytesOf(list) > COMMENT_MAX_BYTES) {
    // Each line break is a block marker of its own (about 90 bytes stored),
    // so many short lines can pass the length limit and still overflow.
    if (bytesOf(list.filter((span) => !isLineBreak(span))) <= COMMENT_MAX_BYTES)
      throw Object.assign(
        Error(
          `This comment has too many lines for one comment: ${commentLines(list)} lines take more than 64 KiB, because each line break is stored as its own marker. Split it into replies.`,
        ),
        { code: "comment_too_many_lines" },
      );
    throw Error("Rich comment exceeds 64 KiB content limit");
  }
  for (const span of list)
    if (span?.type === "block") {
      if (["inline-math", "display-math"].includes(markerType(span.value) ?? ""))
        throw Error("Comments hold equations as text or code");
      if (markerType(span.value) === DATAFRAME_BLOCK)
        throw Error("Comments can't hold a dataframe");
      if (markerType(span.value) === VIEW_BLOCK) throw Error("Comments can't hold a view");
      if (markerType(span.value) === "callout") throw Error("Comments can't hold a callout");
      const attrs = span.value?.attrs as Record<string, unknown> | undefined;
      if (markerType(span.value) === "component") {
        const flat =
          attrs && typeof attrs === "object"
            ? Object.fromEntries(
                Object.entries(attrs).map(([k, v]) => [
                  k,
                  A.isImmutableString(v) || A.isRawString(v) ? v.toString() : v,
                ]),
              )
            : null;
        const component = validComponent(flat);
        if (!component || !isMentionComponent(component.name))
          throw Error("Comments can hold <User /> and <Agent /> mentions, not data components");
        // Raw sync can store an attribute the Markdown path would refuse.
        const problem = componentProblem(component);
        if (problem) throw Error(problem);
      }
      if (markerType(span.value) === "image" && attrs?.dark_src != null)
        throw Error("Comments can't hold theme image variants; use a Page image instead");
    }
  const { length, content } = commentSpansMeasure(list);
  if (!content || length > COMMENT_MAX_LENGTH) throw Error(LENGTH_MESSAGE);
  // Embeds are checked here too: an image needs a safe URL.
  validateRichSpans(list, COMMENT_MAX_BYTES);
}

/**
 * The format a write without `body_format` keeps: plain for a message
 * written as plain text, Markdown otherwise, including a new message.
 */
const currentFormat = (
  message: { bodyFormat?: unknown } | null | undefined,
): "plain" | "markdown" =>
  String(message?.bodyFormat ?? "") === PLAIN_FORMAT ? PLAIN_FORMAT : "markdown";

/**
 * Write a message's content at `path`, inside the caller's change. Every
 * message is stored as rich text in the editor's form, the same spans a
 * Page body holds:
 *
 * - `nativeSpans` (the browser composer's draft) are stored as they are, in
 *   the editor's form.
 * - Otherwise `input.body` is parsed per `input.body_format`: `markdown`
 *   through the Page body's Markdown path, `plain` as literal text. Without
 *   a format, an edit keeps the message's current one, and a new message is
 *   Markdown.
 *
 * A plain write records `bodyFormat: "plain"` so reads return the text
 * literally; a rich write removes it. No Markdown copy (`body`) is kept.
 */
export function setCommentContent(
  doc: import("./schema-features.ts").StampableDoc,
  path: readonly string[],
  input: CommentContentInput,
  nativeSpans?: readonly A.Span[] | null | undefined,
): void {
  const message = path.reduce(
    (value, key) => (value as Record<string, unknown>)[key],
    doc as unknown,
  ) as Record<string, unknown>;
  const format = nativeSpans ? "markdown" : (input.body_format ?? currentFormat(message));
  if (!["plain", "markdown"].includes(format)) throw Error("body_format must be plain or markdown");

  let spans: A.Span[];
  if (nativeSpans) spans = editorCommentSpans(nativeSpans);
  else {
    const body = input.body;
    if (typeof body !== "string" || !body.trim()) throw Error(LENGTH_MESSAGE);
    if (new TextEncoder().encode(body).length > COMMENT_MAX_SOURCE)
      throw Error("Comment source exceeds 64 KiB (65,536 bytes of UTF-8)");
    spans = format === "markdown" ? commentMarkdownSpans(body) : plainCommentSpans(body);
  }
  // Check before writing, so a refused comment leaves nothing behind.
  validateCommentSpans(spans);
  writeCommentSpans(doc, path, spans, { plain: format === PLAIN_FORMAT });
}

/**
 * Store editor-form `spans` as the message at `path`, inside the caller's
 * change, keeping the message's identity: its id, author and timestamps,
 * and the unchanged characters of its text. A new message (no content yet)
 * gets its rich text here.
 */
export function writeCommentSpans(
  doc: import("./schema-features.ts").StampableDoc,
  path: readonly string[],
  spans: A.Span[],
  { plain = false }: { plain?: boolean } = {},
): void {
  const message = path.reduce(
    (value, key) => (value as Record<string, unknown>)[key],
    doc as unknown,
  ) as Record<string, unknown>;
  if (message.richText === undefined) message.richText = "";
  updateSpansExactly(doc, [...path, "richText"], spans, updateSpansConfig);
  if (plain) {
    if (message.bodyFormat !== PLAIN_FORMAT) message.bodyFormat = PLAIN_FORMAT;
  } else if (message.bodyFormat !== undefined) delete message.bodyFormat;
  // Comments share the Page's mark and block registry, so they share its stamp.
  stampSpans(doc, spans);
  validateCommentSpans(A.spans(message, ["richText"]));
}
