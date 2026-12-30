import * as A from "@automerge/automerge/slim";
import { NOTE_ID, noteKey } from "./footnote-ref.ts";
import { parseInlineMarkdown } from "./markdown-inline.ts";
import { updateSpansConfig } from "./marks.ts";
import { nativeRead, nativeReadSpans, readMarkdown } from "./native-read.ts";
import { historicalText } from "./richtext-format.ts";
import { refused } from "./edit-refusals.ts";
import { documentFeatures, stampFeatures, stampSpans } from "./schema-features.ts";
import { orderedBlockIds } from "./order.ts";
import type { PageDoc } from "../types/pages.d.ts";

export function setFootnote(doc: PageDoc, id: unknown, markdown: unknown) {
  if (typeof id !== "string" || !NOTE_ID.test(id))
    throw refused("field_invalid", "note_id must be a lowercase UUID v4", "note_id");
  if (typeof markdown !== "string" || !markdown.trim() || markdown.length > 8192)
    throw refused(
      "field_invalid",
      "A footnote needs 1–8192 characters of inline Markdown",
      "markdown",
    );
  const runs = parseInlineMarkdown(markdown);
  if (runs.some(({ text }) => /[\r\n]/.test(text)))
    throw refused("field_invalid", "Footnotes must fit on one line", "markdown");
  const spans: A.Span[] = runs.map(({ text, marks }) => ({
    type: "text",
    value: text,
    marks,
  }));
  const key = noteKey(id);
  if (!Object.hasOwn(doc, key)) doc[key] = { richText: "" };
  A.updateSpans(doc, [key, "richText"], spans, updateSpansConfig);
  stampFeatures(doc, ["footnotes"]);
  stampSpans(doc, spans);
  return { op: "set_footnote", note_id: id };
}

export function noteBody(doc: PageDoc, id: string) {
  const value = doc[noteKey(id)];
  if (
    !value ||
    typeof value !== "object" ||
    !("richText" in value) ||
    typeof value.richText !== "string"
  )
    return null;
  return value as { richText: string };
}

export function footnoteDefinitions(doc: PageDoc, ids: Iterable<string>, historical = false) {
  return Array.from(new Set(ids), (note_id) => {
    const body = noteBody(doc, note_id);
    if (!body) return { note_id, markdown: null };
    const tree = historical ? nativeReadSpans(historicalText(doc, body).spans) : nativeRead(body);
    return { note_id, markdown: readMarkdown(tree.nodes) };
  });
}

export function referencedFootnotes(doc: PageDoc, historical = false) {
  if (!documentFeatures(doc).includes("footnotes")) return [];
  const ids = new Set<string>();
  for (const block of orderedBlockIds(doc)) {
    const spans = historical
      ? historicalText(doc, doc.blocks[block]).spans
      : A.spans(doc, ["blocks", block, "richText"]);
    for (const span of spans) {
      if (span.type === "block" && String(span.value.type) === "footnote-ref") {
        const id = String((span.value.attrs as { note_id?: unknown })?.note_id);
        if (NOTE_ID.test(id)) ids.add(id);
      }
    }
  }
  return [...ids];
}
