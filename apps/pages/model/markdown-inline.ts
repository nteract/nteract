// Native inline replacement parsing. Block tokens still decide whether the
// source is one paragraph; no full document constructor lives on this path.
import { Leaf, Mark } from "wordgard/doc";
import {
  Paragraph,
  Strong,
  Emphasis,
  Strikethrough,
  Code,
  PagesLink,
  PagesHighlight,
  PagesTextColor,
  toMarks,
} from "./wordgard-doc.ts";
import { imageAlt } from "./markdown-tokenizer.ts";
import { agentTokens, lostSpansContent, refuseLoss } from "./markdown-import-policy.ts";

export type Span = import("@automerge/automerge/slim").Span;
export type MarkSet = import("@automerge/automerge/slim").MarkSet;
export type InlineRun = { text: string; marks: MarkSet };

const inlineOnly = () =>
  Object.assign(
    Error(
      'replacement_markdown must be inline Markdown on one line: text, **bold**, *italic*, ~~strike~~, `code`, [links](url), <span data-text-color="green">color</span> and <mark data-color="…">highlights</mark>. Escape a leading #, >, -, *, +, 1. or ``` with a backslash.',
    ),
    {
      status: 400,
      code: "invalid_edit_selector",
      editReason: "inline_markdown",
      editField: "replacement_markdown",
    },
  );

const markTypes: Map<string, Mark.Type<unknown>> = new Map<string, Mark.Type<unknown>>([
  ["strong", Strong.type],
  ["em", Emphasis.type],
  ["s", Strikethrough.type],
  ["link", PagesLink],
  ["pages_highlight", PagesHighlight],
  ["pages_text_color", PagesTextColor],
]);

export function parseInlineMarkdown(source: string): InlineRun[] {
  if (/[\r\n]/.test(source)) throw inlineOnly();
  const leadMatch = /^[ \t]*/.exec(source);
  const lead = leadMatch ? leadMatch[0] : "";
  const trailMatch = /[ \t]*$/.exec(source.slice(lead.length));
  const trail = trailMatch ? trailMatch[0] : "";
  const middle = source.slice(lead.length, source.length - trail.length);

  const runs: InlineRun[] = lead ? [{ text: lead, marks: {} }] : [];
  if (middle) {
    const { text, tokens } = agentTokens(middle);

    const spans: Span[] = [];
    let embedded = false;
    // Preserve loss-refusal precedence even when the block shape will be refused.
    for (const block of tokens) {
      if (["fence", "code_block"].includes(block.type))
        spans.push({ type: "text", value: block.content });
      if (block.type !== "inline") continue;
      let marks = Mark.none;

      const leaves: Leaf[] = [];
      const flush = () => {
        for (const node of Paragraph.create(leaves).content)
          if (node.isText)
            spans.push({
              type: "text",
              value: String(node.param),
              marks: toMarks(node.marks) as MarkSet,
            });
        leaves.length = 0;
      };
      const markStacks = new Map<string, Mark[]>();
      for (const token of block.children ?? []) {
        const name = token.type.replace(/_(open|close)$/, "");
        const type = markTypes.get(name);
        if (type) {
          if (token.type.endsWith("_close")) {
            const markStack = markStacks.get(name);
            markStack?.pop();
            const outer = markStack?.at(-1);
            marks = outer ? outer.addToSet(marks) : type.removeFromSet(marks);
          } else {
            const mark =
              name === "link"
                ? PagesLink.of({
                    href: token.attrGet("href")!,
                    title: token.attrGet("title") || null,
                  })
                : name === "pages_text_color"
                  ? PagesTextColor.of(token.attrGet("color")!)
                  : name === "pages_highlight"
                    ? PagesHighlight.of(token.attrGet("color")!)
                    : name === "strong"
                      ? Strong
                      : name === "em"
                        ? Emphasis
                        : Strikethrough;
            const markStack = markStacks.get(name) ?? [];
            markStack.push(mark);
            markStacks.set(name, markStack);
            marks = mark.addToSet(marks);
          }
        } else if (token.type === "text" || token.type === "code_inline") {
          if (token.content)
            leaves.push(
              Leaf.text(token.content, token.type === "code_inline" ? Code.addToSet(marks) : marks),
            );
        } else if (token.type === "softbreak") leaves.push(Leaf.text(" ", marks));
        else if (token.type === "image") {
          flush();
          embedded = true;
          spans.push({
            type: "block",
            value: {
              type: "image",
              attrs: { src: token.attrGet("src"), alt: imageAlt(token.children) },
            },
          });
        } else if (
          token.type === "pages_inline_math" ||
          token.type === "pages_icon" ||
          token.type === "pages_component" ||
          token.type === "hardbreak"
        ) {
          flush();
          embedded = true;
        } else throw inlineOnly();
      }
      flush();
    }
    const lost = lostSpansContent(tokens, spans);
    if (lost) refuseLoss(text, lost);
    if (
      tokens.length !== 3 ||
      tokens[0].type !== "paragraph_open" ||
      tokens[1].type !== "inline" ||
      tokens[2].type !== "paragraph_close" ||
      embedded
    )
      throw inlineOnly();
    for (const span of spans)
      if (span.type === "text") runs.push({ text: span.value, marks: { ...span.marks } });
  }
  if (trail) runs.push({ text: trail, marks: {} });
  return runs;
}
