import { FootnoteRef } from "./footnote-ref.ts";
// Markdown-it tokens become the same Wordgard tree the editor writes.
import { InlineMath, DisplayMath, mathTextChildren } from "./math-nodes.ts";
import { InlineIcon, ListItemIcon } from "./icon-nodes.ts";
import { InlineComponent } from "./component-nodes.ts";
import { Callout, calloutTag, validCalloutAttrs } from "./callout-nodes.ts";
import { Leaf, Mark } from "wordgard/doc";
import {
  schema,
  Paragraph,
  Heading,
  CodeBlock,
  CodeBlockLanguage,
  Blockquote,
  BulletList,
  OrderedList,
  ListItem,
  TaskList,
  TaskChecked,
  Table,
  TableRow,
  Cell,
  HeaderCell,
  Alignment,
  HorizontalRule,
  LineBreak,
  Strong,
  Emphasis,
  Strikethrough,
  Code,
  PagesLink,
  PagesHighlight,
  PagesTextColor,
  PagesImage,
} from "./wordgard-doc.ts";
import { normalizeSource } from "./markdown-scan.ts";
import { imageAlt } from "./markdown-tokenizer.ts";

export type WordgardNode = import("wordgard/doc").Node;
export type ParseToken = {
  type: string;
  tag?: string;
  nesting?: number;
  info?: string;
  content: string;
  children: readonly ParseToken[] | null;
  attrGet(name: "title"): string | null;
  attrGet(name: string): string | boolean | null;
};
export type PlotDoc = import("wordgard/doc").Plot.Doc;
export type PlotTag = import("wordgard/doc").Plot.Tag<unknown>;
export type ParseFrame = { tag?: PlotTag; children: WordgardNode[] };

const INLINE_MARK_TYPES: Readonly<Record<string, Mark.Type<unknown>>> = {
  strong: Strong.type,
  em: Emphasis.type,
  s: Strikethrough.type,
  link: PagesLink,
  pages_highlight: PagesHighlight,
  pages_text_color: PagesTextColor,
};

const BLOCK_TAGS: Readonly<Record<string, PlotTag>> = {
  paragraph: Paragraph,
  blockquote: Blockquote,
  bullet_list: BulletList,
  task_list: TaskList,
  table: Table,
  tr: TableRow,
  th: HeaderCell,
  td: Cell,
};

function urlAttribute(token: ParseToken, name: "href" | "src"): string {
  const value = token.attrGet(name);
  if (typeof value !== "string")
    throw Error(name === "href" ? "Invalid Pages link" : "Invalid Pages image");
  return value;
}

export function parseTokens(tokens: readonly ParseToken[]): PlotDoc {
  const stack: ParseFrame[] = [{ children: [] }];
  let marks = Mark.none;
  const markStacks = new Map<string, Mark[]>();

  const append = (node: WordgardNode) => {
    const top = stack.at(-1);
    if (top) top.children.push(node);
  };

  const text = (value: string, set: Mark.Set = marks) => {
    value.split("\n").forEach((part, index) => {
      if (index) append(LineBreak);
      if (part) append(Leaf.text(part, set));
    });
  };

  const walk = (list: readonly ParseToken[]) => {
    for (const token of list) {
      const type = token.type;
      if (type === "inline") {
        markStacks.clear();
        marks = Mark.none;
        walk(token.children ?? []);
        markStacks.clear();
        marks = Mark.none;
        continue;
      }
      if (["thead_open", "thead_close", "tbody_open", "tbody_close"].includes(type)) continue;
      if (type === "text") {
        text(token.content);
        continue;
      }
      if (type === "softbreak") {
        text(" ");
        continue;
      }
      if (type === "hardbreak") {
        append(LineBreak);
        continue;
      }
      if (type === "code_inline") {
        text(token.content, Code.addToSet(marks));
        continue;
      }
      if (type === "pages_footnote") {
        append(FootnoteRef.of(token.content));
        continue;
      }
      if (type === "pages_inline_math") {
        append(InlineMath.of(token.content));
        continue;
      }
      if (type === "pages_icon") {
        append(InlineIcon.of(token.content));
        continue;
      }
      if (type === "pages_component") {
        append(InlineComponent.of(token.content));
        continue;
      }
      if (type === "pages_invalid_icon" || type === "pages_invalid_component") {
        text(token.content);
        continue;
      }
      if (type === "pages_display_math") {
        append(DisplayMath.create(mathTextChildren(token.content)));
        continue;
      }
      if (type === "image") {
        append(
          PagesImage.of({
            src: urlAttribute(token, "src"),
            title: token.attrGet("title") || null,
            alt: imageAlt(token.children),
          }),
        );
        continue;
      }
      if (type === "hr") {
        append(HorizontalRule);
        continue;
      }
      if (type === "fence" || type === "code_block") {
        const language = type === "fence" ? token.info || "" : "";
        const tag = language ? CodeBlock.withMarks([CodeBlockLanguage.of(language)]) : CodeBlock;
        append(
          tag.create(
            token.content
              .replace(/\n$/, "")
              .split("\n")
              .flatMap((line, i) => [
                ...(i ? [LineBreak] : []),
                ...(line ? [Leaf.text(line)] : []),
              ]),
          ),
        );
        continue;
      }
      const name = type.replace(/_(open|close)$/, "");
      const markType = Object.hasOwn(INLINE_MARK_TYPES, name) ? INLINE_MARK_TYPES[name] : undefined;
      if (markType) {
        if (type.endsWith("_close")) {
          const markStack = markStacks.get(name);
          markStack?.pop();
          const outer = markStack?.at(-1);
          marks = outer ? outer.addToSet(marks) : markType.removeFromSet(marks);
        } else {
          const mark =
            name === "link"
              ? PagesLink.of({
                  href: urlAttribute(token, "href"),
                  title: token.attrGet("title") || null,
                })
              : name === "pages_text_color"
                ? PagesTextColor.of(String(token.attrGet("color") ?? ""))
                : name === "pages_highlight"
                  ? PagesHighlight.of(String(token.attrGet("color") ?? ""))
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
        continue;
      }
      if (token.nesting === -1) {
        const frame = stack.pop();
        if (!frame || !frame.tag) throw Error(`Unmatched closing Pages token: ${type}`);
        // A block-first list's Markdown label creates a placeholder paragraph.
        // The list-item marker itself already owns that opening boundary.
        if (
          frame.tag.type === ListItem.type &&
          frame.children.length > 1 &&
          frame.children[0].isPlot &&
          frame.children[0].type === Paragraph.type &&
          !frame.children[0].content.length
        )
          frame.children.shift();
        if (
          (frame.tag.type === ListItem.type ||
            frame.tag.type === Blockquote.type ||
            frame.tag.type === Callout.type) &&
          !frame.children.length
        )
          frame.children.push(Paragraph.create([]));
        append(frame.tag.create(frame.children));
        continue;
      }
      const style = token.attrGet("style");
      const align = /^text-align:(left|center|right)$/.exec(
        typeof style === "string" ? style : "",
      )?.[1];

      let tag: PlotTag | undefined = Object.hasOwn(BLOCK_TAGS, name) ? BLOCK_TAGS[name] : undefined;
      if (name === "heading") tag = Heading.of(Number((token.tag ?? "h1").slice(1)));
      if (name === "ordered_list") tag = OrderedList.of(1);
      if (name === "pages_callout") {
        const attrs = validCalloutAttrs({
          tone: token.attrGet("tone") ?? undefined,
          icon: token.attrGet("icon") ?? undefined,
        });
        tag = calloutTag(attrs ?? {});
      }
      if (name === "list_item") {
        const checked = token.attrGet("checked");
        const icon = token.attrGet("icon");
        tag =
          checked != null
            ? ListItem.withMarks([TaskChecked.of(checked as boolean)])
            : typeof icon === "string"
              ? ListItem.withMarks([ListItemIcon.of(icon)])
              : ListItem;
      }
      if (
        (name === "th" || name === "td") &&
        (align === "left" || align === "center" || align === "right") &&
        tag
      )
        tag = tag.withMarks([Alignment.of(align)]);
      if (!tag) throw Error(`Unsupported Pages token: ${type}`);
      stack.push({ tag, children: [] });
    }
  };
  walk(tokens);
  const nodes = stack[0].children;
  return schema.doc(nodes.length ? nodes : [Paragraph.create([])]);
}

export function literalDoc(source: string): PlotDoc {
  const paragraphs = normalizeSource(source)
    .split(/\n[ \t]*\n/)
    .filter((part) => part.trim())
    .map((part) =>
      Paragraph.create(
        part
          .replace(/^\n+|\n+$/g, "")
          .split("\n")
          .flatMap((line, index) => [
            ...(index ? [LineBreak] : []),
            ...(line ? [Leaf.text(line)] : []),
          ]),
      ),
    );
  return schema.doc(paragraphs.length ? paragraphs : [Paragraph.create([])]);
}
