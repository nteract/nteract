// @ts-check
import { markerType } from "./node-registry.mjs";
import * as A from "@automerge/automerge/slim";
import { parseAgentMarkdown } from "./markdown-import.mjs";
import { updateSpansConfig } from "./marks.mjs";
import { updateSpansExactly } from "./richtext-format.mjs";
import { pageSpans, validateRichSpans } from "./richtext-spans.mjs";
import { Leaf } from "wordgard/doc";
import { LineBreak, Paragraph, decode, encode, schema } from "./wordgard-doc.mjs";
import { stampSpans } from "./schema-features.mjs";
import { DATAFRAME_BLOCK } from "../shared/dataset-assets.mjs";
import { VIEW_BLOCK } from "../shared/views.mjs";
import {
  COMMENT_MAX_BYTES,
  COMMENT_MAX_LENGTH,
  PLAIN_FORMAT,
  commentSpansMeasure,
} from "./comment-text.mjs";

export { COMMENT_MAX_BYTES, COMMENT_MAX_LENGTH, PLAIN_FORMAT } from "./comment-text.mjs";
export {
  commentMarkdown,
  commentBodyProjection,
  commentMessageState,
  commentThreadState,
} from "./comment-read.mjs";

/**
 * @typedef {{
 *   at: number;
 *   markers: readonly { type: string; parents: readonly string[]; attrs?: Record<string, unknown> }[];
 * }} MissingMarkerEntry
 * @typedef {{ body?: unknown; body_format?: string }} CommentContentInput
 */

/** The most UTF-8 bytes of `body` source a tool write may send. The stored
 * content rule still applies to what it parses to. */
export const COMMENT_MAX_SOURCE = COMMENT_MAX_BYTES;

/** `spans` in the editor's form: what Wordgard's `encode` writes for the
 * tree they decode to, the form every Page body is in. Refuses spans the
 * editor can't hold whole, as pageSpans does.
 * @param {readonly A.Span[]} spans
 * @returns {A.Span[]}
 */
export function editorCommentSpans(spans) {
  const decoded = decode(spans);
  if (decoded.lossy || decoded.newer)
    throw Object.assign(Error("This comment has content the Pages editor can't hold"), {
      code: "markdownless_node",
    });
  return encode(decoded.doc);
}

/** Spans as stored, for comparing forms: plain data with sorted keys, marks
 * always present, and adjacent text runs with the same marks joined, the
 * way Automerge reads them back.
 * @param {readonly A.Span[]} spans
 * @returns {string}
 */
function storedForm(spans) {
  /**
   * @param {unknown} value
   * @returns {unknown}
   */
  const sorted = (value) =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, sorted(/** @type {Record<string, unknown>} */ (value)[key])]),
          )
        : value;
  /** @type {unknown[]} */
  const out = [];
  for (const span of /** @type {Array<{ type: string; value: string; marks?: Record<string, unknown> }>} */ (
    JSON.parse(JSON.stringify(spans))
  )) {
    const last = /** @type {{ type?: string; value?: string; marks?: unknown } | undefined} */ (
      out.at(-1)
    );
    const marks = span.marks ?? {};
    if (span.type !== "text") out.push(sorted(span));
    else if (last?.type === "text" && JSON.stringify(last.marks) === JSON.stringify(sorted(marks)))
      last.value += span.value;
    else out.push({ type: "text", value: span.value, marks: sorted(marks) });
  }
  return JSON.stringify(out);
}

/** Whether `spans` are in the editor's form: what `encode` writes for the
 * tree they decode to, or what a merge of such writes leaves. Admission
 * refuses anything else (comment-authority.mjs).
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
 * @param {readonly A.Span[]} spans
 * @returns {boolean}
 */
export function isEditorForm(spans) {
  try {
    const decoded = decode(spans);
    // decode draws what this build can't read as a notice instead of
    // throwing; a notice is never the editor's form.
    if (decoded.lossy || decoded.newer) return false;
    /** @type {MissingMarkerEntry[]} */
    const missing = [
      ...decoded.unmarked.map((/** @type {MissingMarkerEntry} */ { at, markers }) => ({
        at,
        markers,
      })),
      ...decoded.rebuilt.map(
        (/** @type {{ at: number; type: string; parents: string[] }} */ { at, type, parents }) => ({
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
/** @type {Record<string, Record<string, unknown>>} */
const WRITTEN_ATTRS = { "task-list-item": { checked: false } };

/** `spans` with the markers `missing` names (`[{ at, markers }]`, sorted by
 * `at`) inserted at their text offsets.
 * @param {readonly A.Span[]} spans
 * @param {readonly MissingMarkerEntry[]} unmarked
 * @returns {readonly A.Span[]}
 */
function withMarkers(spans, unmarked) {
  if (!unmarked.length) return spans;
  /** @type {A.Span[]} */
  const out = [];
  let at = 0,
    next = 0;
  const insert = () => {
    while (next < unmarked.length && unmarked[next].at === at) {
      for (const { type, parents, attrs = {} } of unmarked[next].markers)
        out.push(
          /** @type {A.Span} */ ({
            type: "block",
            value: {
              type: new A.ImmutableString(type),
              parents: parents.map((parent) => new A.ImmutableString(parent)),
              attrs,
              isEmbed: false,
            },
          }),
        );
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

/** Literal text as a comment's spans: one paragraph, each newline a hard
 * break, no marks. `*` stays a `*`.
 * @param {unknown} text
 * @returns {A.Span[]}
 */
export const plainCommentSpans = (text) =>
  encode(
    schema.doc([
      Paragraph.create(
        String(text)
          .split("\n")
          .flatMap((part, i) => [...(i ? [LineBreak] : []), ...(part ? [Leaf.text(part)] : [])]),
      ),
    ]),
  );

/** An agent's Markdown as a comment's spans, through the Page body's path
 * (pageSpans): math and HTML are refused with `unsupported_markdown`.
 * @param {string} source
 * @returns {A.Span[]}
 */
export const markdownCommentSpans = (source) => pageSpans(parseAgentMarkdown(source));

/** A comment body's Markdown as spans. A refusal also names the comment's
 * other way out: Markdown is the default, so the caller may not have chosen
 * it.
 * @param {string} source
 * @returns {A.Span[]}
 */
const commentMarkdownSpans = (source) => {
  try {
    return markdownCommentSpans(source);
  } catch (error) {
    if (
      error instanceof Error &&
      /** @type {{ code?: unknown }} */ (error).code === "unsupported_markdown"
    )
      error.message += ' To keep the whole comment as literal text, pass body_format: "plain".';
    throw error;
  }
};

const LENGTH_MESSAGE = `Comment must contain 1–${COMMENT_MAX_LENGTH} characters`;

/**
 * The one content rule for a comment message, shared by tool writes, the
 * browser and native admission (comment-authority.mjs), so none of them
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
/** @param {unknown} value */
const bytesOf = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
/** @param {A.Span | null | undefined} span */
const isLineBreak = (span) =>
  span?.type === "block" && span.value?.isEmbed === true && markerType(span.value) === "hard-break";

/** How many lines `spans` hold: one more than their hard breaks.
 * @param {readonly A.Span[]} spans
 * @returns {number}
 */
export const commentLines = (spans) => spans.filter(isLineBreak).length + 1;

/**
 * @param {unknown} spans
 * @returns {void}
 */
export function validateCommentSpans(spans) {
  if (!Array.isArray(spans)) throw Error("Rich comment content is not rich text");
  const list = /** @type {A.Span[]} */ (spans);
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
      if (markerType(span.value) === DATAFRAME_BLOCK)
        throw Error("Comments can't hold a dataframe");
      if (markerType(span.value) === VIEW_BLOCK) throw Error("Comments can't hold a view");
      const attrs = /** @type {Record<string, unknown> | undefined} */ (span.value?.attrs);
      if (markerType(span.value) === "image" && attrs?.dark_src != null)
        throw Error("Comments can't hold theme image variants; use a Page image instead");
    }
  const { length, content } = commentSpansMeasure(list);
  if (!content || length > COMMENT_MAX_LENGTH) throw Error(LENGTH_MESSAGE);
  // Embeds are checked here too: an image needs a safe URL.
  validateRichSpans(list, COMMENT_MAX_BYTES);
}

/** The format a write without `body_format` keeps: plain for a message
 * written as plain text, Markdown otherwise, including a new message.
 * @param {{ bodyFormat?: unknown } | null | undefined} message
 * @returns {"plain" | "markdown"}
 */
const currentFormat = (message) =>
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
 * @param {import("./schema-features.mjs").StampableDoc} doc
 * @param {readonly string[]} path
 * @param {CommentContentInput} input
 * @param {readonly A.Span[] | null | undefined} [nativeSpans]
 * @returns {void}
 */
export function setCommentContent(doc, path, input, nativeSpans) {
  const message = /** @type {Record<string, unknown>} */ (
    path.reduce(
      (value, key) => /** @type {Record<string, unknown>} */ (value)[key],
      /** @type {unknown} */ (doc),
    )
  );
  const format = nativeSpans ? "markdown" : (input.body_format ?? currentFormat(message));
  if (!["plain", "markdown"].includes(format)) throw Error("body_format must be plain or markdown");
  /** @type {A.Span[]} */
  let spans;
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

/** Store editor-form `spans` as the message at `path`, inside the caller's
 * change, keeping the message's identity: its id, author and timestamps,
 * and the unchanged characters of its text. A new message (no content yet)
 * gets its rich text here.
 * @param {import("./schema-features.mjs").StampableDoc} doc
 * @param {readonly string[]} path
 * @param {A.Span[]} spans
 * @param {{ plain?: boolean }} [options]
 * @returns {void}
 */
export function writeCommentSpans(doc, path, spans, { plain = false } = {}) {
  const message = /** @type {Record<string, unknown>} */ (
    path.reduce(
      (value, key) => /** @type {Record<string, unknown>} */ (value)[key],
      /** @type {unknown} */ (doc),
    )
  );
  if (message.richText === undefined) message.richText = "";
  updateSpansExactly(doc, [...path, "richText"], spans, updateSpansConfig);
  if (plain) {
    if (message.bodyFormat !== PLAIN_FORMAT) message.bodyFormat = PLAIN_FORMAT;
  } else if (message.bodyFormat !== undefined) delete message.bodyFormat;
  // Comments share the Page's mark and block registry, so they share its stamp.
  stampSpans(doc, spans);
  validateCommentSpans(A.spans(message, ["richText"]));
}
