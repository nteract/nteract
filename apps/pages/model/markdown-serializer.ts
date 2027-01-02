import { FootnoteRef } from "./footnote-ref.ts";
import { dataframeLine } from "../shared/dataset-assets.ts";
// Pages Markdown from the Wordgard editor tree: the projection for reads and
// exports. DOM-free and ProseMirror-free, so the Worker and the browser share
// it.
//
// The output follows CommonMark escaping, mark nesting and block separation,
// plus the Pages rules below.
// model/markdown-serializer.test.mjs pins it byte for byte against a frozen
// corpus. A change to any rule here changes what agents read and write back.
//
import { MARK_REGISTRY, textColorAttributes } from "./marks.ts";
import { readDataframe } from "../shared/dataset-assets.ts";
import { readViewNode, viewLine } from "../shared/views.ts";
import { inlineEquation, inlineEquationMarkdown, needsMathCodeFence } from "./markdown-math.ts";
import { DisplayMath, InlineMath } from "./math-nodes.ts";
import { InlineIcon, ListItemIcon, iconMarkdown, parseIconParam } from "./icon-nodes.ts";
import {
  COMPONENT_OPEN,
  InlineComponent,
  componentMarkdown,
  parseComponentParam,
} from "./component-nodes.ts";
import { componentProblem, type PageComponent } from "./component-catalog.ts";
import { Callout, calloutAttrsOf, calloutOpenTag } from "./callout-nodes.ts";
import { escapeLiteralSyntax } from "./markdown-scan.ts";
import { dataframeLabel, unknownNodeNotice } from "./richtext-notices.ts";
import {
  Alignment,
  Aside,
  Blockquote,
  BulletList,
  Code,
  CodeBlock,
  CodeBlockLanguage,
  Emphasis,
  Heading,
  HorizontalRule,
  LineBreak,
  ListItem,
  OrderedList,
  PagesDataframe,
  PagesView,
  PagesForeignMarks,
  PagesHighlight,
  PagesTextColor,
  PagesImage,
  PagesLink,
  PagesUnknownBlock,
  PagesUnknownEmbed,
  Paragraph,
  Strikethrough,
  Strong,
  Table,
  TaskChecked,
  TaskList,
} from "./wordgard-doc.ts";

export type WordgardNode = import("wordgard/doc").Node;
export type WordgardPlot = import("wordgard/doc").Plot;
export type WordgardLeaf = import("wordgard/doc").Leaf;
export type WordgardMark = import("wordgard/doc").Mark;
export type NodeContainer = { readonly content: readonly WordgardNode[] };
export type SerialMarkName =
  | "strong"
  | "em"
  | "strike"
  | "code"
  | "link"
  | "highlight"
  | "color"
  | "foreign";
export type SerialMark = { name: SerialMarkName; value: unknown };
export type InlineItem =
  | { isText: true; kind: "text"; text: string; marks: SerialMark[] }
  | { isText: false; kind: string; marks: SerialMark[]; node: WordgardNode };
export type MarkDelimiter =
  | string
  | ((state: State, mark: SerialMark, parent: readonly InlineItem[], index: number) => string);
export type SerialMarkSpec = {
  open: MarkDelimiter;
  close: MarkDelimiter;
  mixable?: boolean;
  expelEnclosingWhitespace?: boolean;
  escape?: boolean;
};
export type BlockRenderer = (
  state: State,
  node: WordgardNode,
  parent: WordgardNode | null,
  index: number,
) => void;
export type InlineRenderer = (
  state: State,
  item: InlineItem,
  parent: readonly InlineItem[],
  index: number,
  lastNonBreak: number,
) => void;

// --- Marks -----------------------------------------------------------------

// Registry order is the Markdown nesting order: code is the innermost known
// mark. Marks this build doesn't know (PagesForeignMarks) are one mark that
// writes nothing, ranked after every known mark. It still separates text
// runs, and inside a code span it makes the code text escaped.

const MARK_RANK: Map<string, number> = new Map(
  [...MARK_REGISTRY.marks.map(({ name }) => name), "foreign"].map((name, index) => [name, index]),
);

const markName = (mark: WordgardMark): SerialMarkName | null => {
  switch (mark.type) {
    case Strong.type:
      return "strong";
    case Emphasis.type:
      return "em";
    case Strikethrough.type:
      return "strike";
    case Code.type:
      return "code";
    case PagesLink:
      return "link";
    case PagesTextColor:
      return "color";
    case PagesHighlight:
      return "highlight";
    case PagesForeignMarks:
      return "foreign";
    default:
      return null;
  }
};
/**
 * A text node's marks as the serializer reads them: `{ name, value }` in
 * registry order. Each array keeps its own objects, so a mark can be checked
 * for being a node's innermost mark by identity.
 */
function serialMarks(marks: readonly WordgardMark[]): SerialMark[] {
  const out: SerialMark[] = [];
  for (const mark of marks) {
    // A mark with no projection writes nothing: its text reads unmarked.
    const name = markName(mark);
    if (name && MARKS[name]) out.push({ name, value: mark.value });
  }
  return out.sort((a, b) => (MARK_RANK.get(a.name) ?? 0) - (MARK_RANK.get(b.name) ?? 0));
}
// Stored links read with a missing href or title as "" (an empty title is no
// title), so they compare that way.

const linkKey = (value: unknown) => {
  const link = value as { href?: string; title?: string | null } | null | undefined;
  return `${link?.href || ""}\u0000${link?.title || ""}`;
};
// Structural equality of stored values, as ProseMirror compares mark attrs.

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
  );
};

const markEq = (a: SerialMark, b: SerialMark) =>
  a === b ||
  (a.name === b.name &&
    (a.name === "link"
      ? linkKey(a.value) === linkKey(b.value)
      : a.name === "color" || a.name === "highlight" || a.name === "foreign"
        ? sameValue(a.value, b.value)
        : true));

const inSet = (mark: SerialMark, set: readonly SerialMark[]) =>
  set.some((other) => markEq(mark, other));

const backticksFor = (node: InlineItem, side: number) => {
  let len = 0;
  if (node.isText) for (const run of node.text.match(/`+/g) ?? []) len = Math.max(len, run.length);
  let result = len > 0 && side > 0 ? " `" : "`";
  result += "`".repeat(len);
  if (len > 0 && side < 0) result += " ";
  return result;
};

const isPlainURL = (link: SerialMark, parent: readonly InlineItem[], index: number) => {
  const { href, title } = link.value as { href: string; title?: string | null };
  if (title || !/^\w+:/.test(href)) return false;
  const content = parent[index];
  if (!content.isText || content.text !== href || content.marks.at(-1) !== link) return false;
  return index === parent.length - 1 || !inSet(link, parent[index + 1].marks);
};

const MARKS: Record<SerialMarkName, SerialMarkSpec> = {
  em: { open: "*", close: "*", mixable: true, expelEnclosingWhitespace: true },
  strong: { open: "**", close: "**", mixable: true, expelEnclosingWhitespace: true },
  link: {
    open(state, mark, parent, index) {
      state.inAutolink = isPlainURL(mark, parent, index);
      return state.inAutolink ? "<" : "[";
    },
    close(state, mark) {
      const { inAutolink } = state;
      state.inAutolink = undefined;
      if (inAutolink) return ">";
      const { href, title } = mark.value as { href: string; title?: string | null };
      return `](${href.replace(/[()"]/g, "\\$&")}${title ? ` "${title.replace(/"/g, '\\"')}"` : ""})`;
    },
    mixable: true,
  },
  code: {
    open: (_state, _mark, parent, index) => backticksFor(parent[index], -1),
    close: (_state, _mark, parent, index) => backticksFor(parent[index - 1], 1),
    escape: false,
  },
  strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
  // Not mixable: strong and em always open outside a highlight. Reordering
  // them inside it makes a strong run reopen after </mark> with a leading
  // space, which Markdown reads as literal asterisks.
  color: {
    open: (_state, mark) => {
      const attrs = textColorAttributes(mark.value);
      const variant = attrs["data-variant"] ? ' data-variant="light"' : "";
      return `<span data-text-color="${attrs["data-text-color"]}"${variant}>`;
    },
    close: "</span>",
  },
  highlight: { open: (_state, mark) => `<mark data-color="${mark.value}">`, close: "</mark>" },
  foreign: { open: "", close: "", mixable: true },
};
for (const { name } of MARK_REGISTRY.marks)
  if (!Object.hasOwn(MARKS, name)) throw Error(`No Markdown projection for mark ${name}`);

// --- The tree as the serializer reads it -------------------------------------

/**
 * What a node is, for the serializer. Inline content is read through
 * `inlineItems`, so text appears there, never here.
 */
function kind(node: WordgardNode): string {
  switch (node.type) {
    case DisplayMath.type:
      return "display_math";
    case Paragraph.type:
      return "paragraph";
    case Heading:
      return "heading";
    case CodeBlock.type:
      return "code_block";
    case Blockquote.type:
      return "blockquote";
    case Callout.type:
      return "callout";
    case HorizontalRule.type:
      return "horizontal_rule";
    case BulletList.type:
      return "bullet_list";
    case OrderedList:
      return "ordered_list";
    case TaskList.type:
      return "task_list";
    case ListItem.type:
      return "list_item";
    case Table.type:
      return "table";
    case PagesDataframe:
      return "dataframe";
    case PagesView:
      return "view";
    case PagesUnknownBlock:
      return "unknownBlock";
    case Aside.type:
      return "aside";
    default:
      return node.name;
  }
}
/**
 * What an inline leaf is, for the serializer. A leaf it has no renderer
 * for reads as the notice (unknownLeaf).
 */
const leafKind = (node: WordgardNode) =>
  node.type === LineBreak.type
    ? "hard_break"
    : node.type === FootnoteRef
      ? "footnote_ref"
      : node.type === InlineMath
        ? "inline_math"
        : node.type === InlineIcon
          ? "inline_icon"
          : node.type === InlineComponent
            ? "inline_component"
            : node.type === PagesImage
              ? "image"
              : node.type === PagesUnknownEmbed
                ? "unknownLeaf"
                : node.name;
/**
 * A textblock's inline content: text runs with the same projected marks
 * joined (a mark this build doesn't know projects as nothing), and leaves.
 * Escaping reads a whole run at once, so a run must not be split.
 */
function inlineItems(content: readonly WordgardNode[]): InlineItem[] {
  const items: InlineItem[] = [];
  for (const node of content) {
    if (node.isText) {
      const marks = serialMarks(node.marks);
      const last = items.at(-1);
      if (
        last?.isText &&
        last.marks.length === marks.length &&
        last.marks.every((mark, i) => markEq(mark, marks[i]))
      )
        last.text += String(node.param);
      else items.push({ isText: true, kind: "text", text: String(node.param), marks });
      continue;
    }
    items.push({ isText: false, marks: serialMarks(node.marks), node, kind: leafKind(node) });
  }
  return items;
}

const withText = (
  item: Extract<InlineItem, { isText: true }>,
  text: string,
): Extract<InlineItem, { isText: true }> => ({ ...item, text });

const textContent = (node: WordgardPlot) =>
  node.content
    .map((child) =>
      child.isText ? String(child.param) : child.type === LineBreak.type ? "\n" : "",
    )
    .join("");

const children = (node: WordgardNode) => (node.isPlot ? node.content : []);
const LIST_KINDS = new Set(["bullet_list", "ordered_list", "task_list"]);

const checked = (item: WordgardNode) =>
  item.isPlot ? TaskChecked.isInSet(item.tag.marks)?.value : undefined;

// --- Serializer state --------------------------------------------------------

// Literal text that looks like a color tag or an entity is escaped so it
// reads back as text. Each lookahead reads a bounded run.
const literalColorTag = /<(?=\/?(?:mark|span|Callout)\b)|&(?=#?[a-z0-9]{1,32};)/gi;
const cellEscapes = /<|&(?=#?[a-z0-9]{1,32};)/gi;

class State {
  private literalPrices = false;
  declare blocks;
  declare inlines;
  declare escapeExtraCharacters;
  declare tightLists;
  declare delim;
  declare chunks: string[];
  declare tail;
  declare closed: { kind: string } | null;
  declare inAutolink: boolean | undefined;
  declare atBlockStart;
  declare inTightList;

  constructor(
    blocks: Record<string, BlockRenderer>,
    inlines: Record<string, InlineRenderer>,
    escapeExtraCharacters: RegExp,
  ) {
    this.blocks = blocks;
    this.inlines = inlines;
    this.escapeExtraCharacters = escapeExtraCharacters;
    this.tightLists = false;

    this.delim = "";
    // The output as chunks, and its last two characters. Reading the end of
    // a string built by appending flattens it, which would make every check
    // linear in the output so far.

    this.chunks = [];
    this.tail = "";
    // { kind } of the last closed block, until the next write separates it.

    this.closed = null;

    this.inAutolink = undefined;
    this.atBlockStart = false;
    this.inTightList = false;
  }
  get out() {
    return this.chunks.join("");
  }

  append(text: string | undefined) {
    if (!text) return;
    this.chunks.push(text);
    this.tail = text.length >= 2 ? text.slice(-2) : (this.tail + text).slice(-2);
  }

  flushClose(size: number = 2) {
    if (!this.closed) return;
    if (!this.atBlank()) this.append("\n");
    if (size > 1) {
      const delimMin = this.delim.replace(/\s+$/, "");
      for (let i = 1; i < size; i++) this.append(`${delimMin}\n`);
    }
    this.closed = null;
  }

  wrapBlock(delim: string, firstDelim: string | null, node: WordgardNode, f: () => void) {
    const old = this.delim;
    this.write(firstDelim ?? delim);
    this.delim += delim;
    f();
    this.delim = old;
    this.closeBlock(node);
  }
  atBlank() {
    return this.tail === "" || this.tail.endsWith("\n");
  }
  ensureNewLine() {
    if (!this.atBlank()) this.append("\n");
  }

  write(content?: string) {
    this.flushClose();
    if (this.delim && this.atBlank()) this.append(this.delim);
    this.append(content);
  }

  closeBlock(node: WordgardNode) {
    this.closed = { kind: kind(node) };
  }

  text(text: string, escape: boolean = true) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      this.write();
      // Escape exclamation marks in front of links.
      if (!escape && lines[i][0] === "[" && /(^|[^\\])!$/.test(this.tail)) {
        const last = this.chunks.length - 1;
        this.chunks[last] = `${this.chunks[last].slice(0, -1)}\\!`;
        this.tail = "\\!";
      }
      this.append(escape ? this.esc(lines[i], this.atBlockStart) : lines[i]);
      if (i !== lines.length - 1) this.append("\n");
    }
  }

  esc(str: string, startOfLine: boolean = false) {
    str = str.replace(/[$`*\\~[\]_]/g, (m, i) =>
      m === "_" && i > 0 && i + 1 < str.length && /\w/.test(str[i - 1]) && /\w/.test(str[i + 1])
        ? m
        : m === "$" &&
            this.literalPrices &&
            (/^\$[\d,.]+(?:[KMBTkmbt]|[bBmM]n|mm|MM|%)?(?:[-–—]\$[\d,.]+(?:[KMBTkmbt]|[bBmM]n|mm|MM|%)?)?(?:\s|[.,!?;:)\]}]|$)/.test(
              str.slice(i),
            ) ||
              (i > 0 && /[0-9]/.test(str[i - 1]) && /^\$(?:[)\]},;:.!?]|$)/.test(str.slice(i))) ||
              ((i === 0 || /\s/.test(str[i - 1])) && /^\$(?:\s|$)/.test(str.slice(i))))
          ? m
          : `\\${m}`,
    );
    if (startOfLine)
      str = str
        .replace(/^(\+[ ]|[-*>])/, "\\$&")
        .replace(/^(\s*)(#{1,6})(\s|$)/, "$1\\$2$3")
        .replace(/^(\s*\d+)\.\s/, "$1\\. ");
    str = str.replace(/<(?=Icon(?=[ \t\r\n/]))/g, "\\<").replace(COMPONENT_OPEN, "\\<");
    return str.replace(this.escapeExtraCharacters, "\\$&");
  }

  render(node: WordgardNode, parent: WordgardNode | null, index: number) {
    (this.blocks[kind(node)] ?? unrendered)(this, node, parent, index);
  }

  renderContent(parent: WordgardPlot) {
    parent.content.forEach((node, i) => this.render(node, parent, i));
  }

  markString(mark: SerialMark, open: boolean, parent: readonly InlineItem[], index: number) {
    const value = open ? MARKS[mark.name].open : MARKS[mark.name].close;
    return typeof value === "string" ? value : value(this, mark, parent, index);
  }
  /**
   * `items` is the textblock's inlineItems.
   */
  renderInline(items: readonly InlineItem[], fromBlockStart: boolean = true) {
    const only = items.length === 1 ? items[0] : null;
    this.literalPrices =
      !!only?.isText &&
      !only.marks.length &&
      !/[\\`]/.test(only.text) &&
      !only.text.includes("$$") &&
      !Array.from(only.text.matchAll(/\$/g)).some((match) =>
        inlineEquation(only.text, match.index, only.text.length),
      );
    this.atBlockStart = fromBlockStart;

    const lastNonBreak = items.findLastIndex((item) => item.kind !== "hard_break");
    const active: SerialMark[] = [];
    let trailing = "";

    const progress = (node: InlineItem | null, index: number) => {
      let marks = node ? node.marks : [];
      // Drop marks from a hard break that is the last node inside them, so no
      // newline comes just before a closing mark.
      const next = items[index + 1];
      if (node?.kind === "hard_break")
        marks = next
          ? marks.filter(
              (mark) => inSet(mark, next.marks) && (!next.isText || /\S/.test(next.text)),
            )
          : [];
      const markSpan = (mark: SerialMark) => {
        let end = index + 1;
        while (end < items.length && inSet(mark, items[end].marks)) end++;
        return end - index;
      };
      // In CommonMark, closing `*`/`**` between punctuation and a non-space,
      // non-punctuation character is not right-flanking (e.g. `~~**Note:**text~~`
      // or `~~**注意：**文字~~`). Keep such a mark outside longer-lived siblings so
      // its closing delimiter sits next to the sibling's delimiter punctuation.
      const cannotCloseInline = (mark: SerialMark, span: number) => {
        if (mark.name !== "em" && mark.name !== "strong") return false;
        const end = index + span;
        if (end >= items.length) return false;
        const last = items[end - 1];
        const after = items[end];
        return (
          Boolean(last?.isText && last.text.length > 0 && /[\p{P}\p{S}]$/u.test(last.text)) &&
          Boolean(after?.isText && after.text.length > 0 && /^[^\s\p{P}\p{S}]/u.test(after.text))
        );
      };
      const orderMarks = (raw: SerialMark[]) => {
        let ordered = raw;
        const inner = ordered.length ? (ordered.at(-1) ?? null) : null;
        const noEsc = inner !== null && MARKS[inner.name].escape === false;
        const len = ordered.length - (noEsc ? 1 : 0);
        // Reorder mixable marks (em, strong, strike, link) so marks already in
        // `active` stay in their active order.
        outer: for (let i = 0; i < len; i++) {
          const mark = ordered[i];
          if (!MARKS[mark.name].mixable) break;
          for (let j = 0; j < active.length; j++) {
            const other = active[j];
            if (!MARKS[other.name].mixable) break;
            if (markEq(mark, other)) {
              if (i > j)
                ordered = ordered
                  .slice(0, j)
                  .concat(mark)
                  .concat(ordered.slice(j, i))
                  .concat(ordered.slice(i + 1));
              else if (j > i)
                ordered = ordered
                  .slice(0, i)
                  .concat(ordered.slice(i + 1, j))
                  .concat(mark)
                  .concat(ordered.slice(j));
              continue outer;
            }
          }
        }
        let keep = 0;
        while (keep < Math.min(active.length, len) && markEq(ordered[keep], active[keep])) ++keep;
        // Among newly opening mixable marks, open longer-lived marks outside
        // shorter-lived ones so a continuing outer mark stays open when an
        // inner mark closes (e.g. `***old* price**`, `~~**old** price~~`),
        // unless the shorter mark's closing `*`/`**` would fail right-flanking.
        let runStart = keep;
        while (runStart < len) {
          if (!MARKS[ordered[runStart].name].mixable) {
            runStart++;
            continue;
          }
          let runEnd = runStart + 1;
          while (runEnd < len && MARKS[ordered[runEnd].name].mixable) runEnd++;
          if (runEnd - runStart > 1) {
            const rank = (mark: SerialMark) => {
              const span = markSpan(mark);
              return cannotCloseInline(mark, span) ? Number.POSITIVE_INFINITY : span;
            };
            const sorted = ordered.slice(runStart, runEnd).sort((a, b) => rank(b) - rank(a));
            ordered = ordered.slice(0, runStart).concat(sorted).concat(ordered.slice(runEnd));
          }
          runStart = runEnd;
        }
        return { ordered, inner, noEsc, len, keep };
      };
      let plan = orderMarks(marks);
      const kept = active.slice(0, plan.keep);
      let leading = trailing;
      trailing = "";
      // Whitespace at a mark's edge moves outside it. Check against `kept`
      // (not `active`) so a mark that must close and reopen around a crossing
      // mark still expels leading whitespace before its reopening delimiter.
      if (
        node?.isText &&
        marks.some((mark) => MARKS[mark.name].expelEnclosingWhitespace && !inSet(mark, kept))
      ) {
        const leadExec = /^(\s*)(.*)$/m.exec(node.text);
        if (leadExec) {
          const [, lead, rest] = leadExec;
          if (lead) {
            leading += lead;
            node = rest ? withText(node, rest) : null;
            if (!node) {
              marks = kept;
              plan = orderMarks(marks);
            }
          }
        }
      }
      if (
        node?.isText &&
        marks.some(
          (mark) =>
            MARKS[mark.name].expelEnclosingWhitespace && (!next || !inSet(mark, next.marks)),
        )
      ) {
        const trailExec = /^(.*?)(\s*)$/m.exec(node.text);
        if (trailExec) {
          const [, rest, trail] = trailExec;
          if (trail) {
            trailing = trail;
            node = rest ? withText(node, rest) : null;
            if (!node) {
              marks = kept;
              plan = orderMarks(marks);
            }
          }
        }
      }
      const { ordered, inner, noEsc, len, keep } = plan;
      marks = ordered;
      while (keep < active.length) {
        const popped = active.pop();
        if (popped) this.text(this.markString(popped, false, items, index), false);
      }
      if (leading) this.text(leading);
      if (node) {
        while (active.length < len) {
          const add = marks[active.length];
          active.push(add);
          this.text(this.markString(add, true, items, index), false);
          this.atBlockStart = false;
        }
        // Code content is never escaped.
        if (noEsc && inner && node.isText)
          this.text(
            this.markString(inner, true, items, index) +
              node.text +
              this.markString(inner, false, items, index + 1),
            false,
          );
        else (this.inlines[node.kind] ?? unknownLeaf)(this, node, items, index, lastNonBreak);
        this.atBlockStart = false;
      }
      if (node?.isText && node.text.length > 0) this.atBlockStart = false;
    };
    items.forEach(progress);
    progress(null, items.length);
    this.atBlockStart = false;
  }

  renderList(node: WordgardPlot, delim: string, firstDelim: (index: number) => string) {
    if (this.closed?.kind === kind(node)) this.flushClose(3);
    else if (this.inTightList) this.flushClose(1);
    const isTight = this.tightLists;
    const prevTight = this.inTightList;
    this.inTightList = isTight;
    node.content.forEach((child, i) => {
      if (i && isTight) this.flushClose(1);
      this.wrapBlock(delim, firstDelim(i), node, () => this.render(child, node, i));
    });
    this.inTightList = prevTight;
  }
}

// --- Node rules --------------------------------------------------------------

const image = (state: State, item: InlineItem) => {
  if (item.isText) return;
  const leaf = item.node as WordgardLeaf;
  const { alt, src, title } = leaf.param as { alt?: string; src: string; title?: string | null };
  state.write(
    `![${state.esc(alt || "")}](${src.replace(/[()]/g, "\\$&")}${
      title ? ` "${title.replace(/"/g, '\\"')}"` : ""
    })`,
  );
};
// The notice names a node this build doesn't know by its stored type, and
// a node the serializer has no renderer for by its editor name, which no
// notice quotes.

const noticeName = (node: WordgardNode): string | undefined =>
  node.type === PagesUnknownBlock || node.type === PagesUnknownEmbed
    ? ((node as WordgardLeaf).param as { type?: string } | undefined)?.type
    : node.type === Aside.type
      ? "aside"
      : node.name;
// Every notice goes through `notice`, so noticeNode sees what a render
// writes as one. Set only while noticeNode renders. A stored marker this
// build can't read (PagesUnknownBlock, PagesUnknownEmbed) is left to
// markdownlessNode, which judges it by its stored name: a known type with
// unreadable values is one a Markdown rewrite recovers.

let onNotice: ((name: string | undefined) => void) | null = null;

const notice = (state: State, node: WordgardNode, name: string | undefined = noticeName(node)) => {
  if (node.type !== PagesUnknownBlock && node.type !== PagesUnknownEmbed) onNotice?.(name);
  state.write(state.esc(unknownNodeNotice(name)));
};

const unknownLeaf = (state: State, item: InlineItem) => {
  if (!item.isText) notice(state, item.node);
};
// A notice is a line of paragraph text. What follows it separates as from a
// paragraph, so a list that can't interrupt one gets its blank line.

const closeAsParagraph = (state: State) => (state.closed = { kind: "paragraph" });
/**
 * A block node with no renderer: the notice, then its content, as an
 * aside reads. A textblock's inline content reads as a paragraph.
 */
function unrendered(state: State, node: WordgardNode) {
  notice(state, node);
  closeAsParagraph(state);
  if (!node.isPlot || !node.content.length) return;
  if (node.type.spec.inlineContent) {
    state.renderInline(inlineItems(node.content));
    closeAsParagraph(state);
  } else state.renderContent(node);
}

const paragraph = (state: State, node: WordgardNode) => {
  if (!node.isPlot) return;
  state.renderInline(inlineItems(node.content));
  state.closeBlock(node);
};

// Lists have no tight attribute: the native model doesn't record blank lines
// between items. A list reads back tight unless an item holds more than one
// block besides nested lists, which Markdown can only write loose.

const looseItem = (item: WordgardNode) =>
  item.isPlot && item.content.filter((child) => !LIST_KINDS.has(kind(child))).length > 1;
// Markdown lets a list interrupt a paragraph only when its first item has
// text, and an ordered one only when it starts at 1. Directly under a
// paragraph, any other list reads as that paragraph's text (or turns it into a
// setext heading), so it needs a blank line first.

const cannotInterrupt = (list: WordgardPlot) => {
  if (kind(list) === "ordered_list" && (list.tag.param ?? 1) !== 1) return true;
  const firstItem = list.content[0];
  const first = firstItem?.isPlot ? firstItem.content[0] : undefined;
  // Block-first items serialize with an empty marker line.
  if (!first || !first.isPlot || kind(first) !== "paragraph") return true;
  return !first.content.some((child) =>
    child.isText ? String(child.param).trim() !== "" : child.type !== LineBreak.type,
  );
};

function renderList(
  state: State,
  node: WordgardPlot,
  delim: string,
  firstDelim: (index: number) => string,
) {
  // A dataframe's or view's read-back link is also a Markdown paragraph.
  if (
    state.inTightList &&
    ["paragraph", "dataframe", "view"].includes(state.closed?.kind ?? "") &&
    cannotInterrupt(node)
  )
    state.flushClose(2);
  const tight = state.tightLists;
  state.tightLists = !node.content.some(looseItem);
  try {
    state.renderList(node, delim, firstDelim);
  } finally {
    state.tightLists = tight;
  }
}

const footnoteRef: InlineRenderer = (state, item) => {
  if (!item.isText) state.write("[^" + String(item.node.tag.param) + "]");
};

const inlineMath: InlineRenderer = (state, item, items, index) => {
  if (item.isText || !item.node.isLeaf) return;
  const prev = items[index - 1];
  const next = items[index + 1];
  const adjacentDigit =
    (!!prev?.isText && /[0-9]$/.test(prev.text)) || (!!next?.isText && /^[0-9]/.test(next.text));
  state.write(inlineEquationMarkdown(String(item.node.param), adjacentDigit));
};

const inlineIcon: InlineRenderer = (state, item) => {
  if (item.isText || !item.node.isLeaf) return;
  const parsed = parseIconParam(item.node.param);
  if (parsed) state.write(iconMarkdown(parsed));
};

const inlineComponent: InlineRenderer = (state, item) => {
  if (item.isText || !item.node.isLeaf) return;
  const component = parseComponentParam(item.node.param);
  if (component) state.write(componentMarkdown(component));
};

const listItemIcon = (item: WordgardNode) => {
  if (!item.isPlot) return null;
  const mark = ListItemIcon.isInSet(item.tag.marks);
  return mark ? parseIconParam(mark.value) : null;
};

// A table cell's inline content, serialized on its own: hard breaks become
// <br>, and `<` is always escaped.

const CELL_BLOCKS: Record<string, BlockRenderer> = { paragraph };

const CELL_INLINES: Record<string, InlineRenderer> = {
  text: (state, item) => {
    if (item.isText) state.text(item.text, !state.inAutolink);
  },
  footnote_ref: footnoteRef,
  inline_math: inlineMath,
  inline_icon: inlineIcon,
  inline_component: inlineComponent,
  image,
  hard_break: (state) => state.write("<br>"),
  unknownLeaf,
};

const cellMarkdown = (cell: WordgardPlot) => {
  const state = new State(CELL_BLOCKS, CELL_INLINES, cellEscapes);
  state.renderInline(
    inlineItems(cell.type.spec.inlineContent ? cell.content : cell.content.flatMap(children)),
  );
  return state.out;
};
/**
 * A table's width: its widest row, so a ragged row is padded and a later
 * import keeps every cell.
 */
const tableWidth = (table: WordgardPlot) =>
  Math.max(...table.content.map((row) => (row.isPlot ? row.content.length : 0)));
/**
 * Each cell's inline Markdown in `row`, a line break as <br>, padded with
 * "" to `width`.
 */
const rowCells = (row: WordgardPlot, width: number) => {
  const cells = row.content.map((cell) =>
    cellMarkdown(cell as WordgardPlot).replace(/\n/g, "<br>"),
  );
  while (cells.length < width) cells.push("");
  return cells;
};
/**
 * A table row's line. Pipes (including those in code spans) are escaped so
 * Markdown table splitting keeps them.
 */
const rowLine = (cells: readonly string[]) =>
  `| ${cells.map((cell) => cell.replace(/\|/g, "\\|")).join(" | ")} |`;
/**
 * Escapes text in a cell that would read back as math or HTML, as the
 * whole-document export does; a <br> is the cell's line break and stays. A
 * literal `<` in a cell is always written `\<`, so a bare <br> is a break.
 */
const literalCell = (cell: string) => cell.split("<br>").map(escapeLiteralSyntax).join("<br>");

/**
 * Row `rowIndex` of `table` (a serializer node) read alone: `markdown`, its
 * line of the table's own Markdown, and `cells`, each cell's inline Markdown
 * in column order, without the line's pipe escaping and padded with "" to the
 * table's width. insert_markdown after a row takes the line; replace_match
 * with column takes a cell as replacement_markdown. The line is escaped as
 * one line and a cell alone, so text that reads as math across two cells is
 * escaped in the line and not in either cell.
 */
export function tableRowMarkdown(table: WordgardNode, rowIndex: number) {
  if (!table.isPlot) return { markdown: "", cells: [] };
  // The table's Markdown holds a line for each row, with the alignment line
  // after the header's.
  const markdown = nodesMarkdown([table]).split("\n")[rowIndex === 0 ? 0 : rowIndex + 1];
  const row = table.content[rowIndex] as WordgardPlot;
  const cells = rowCells(row, tableWidth(table)).map(literalCell);
  return { markdown, cells };
}

const alignmentRow = (cell: WordgardNode) => {
  const align = cell.isPlot ? Alignment.isInSet(cell.tag.marks)?.value : undefined;
  return align === "center"
    ? ":---:"
    : align === "right"
      ? "---:"
      : align === "left"
        ? ":---"
        : "---";
};

const INLINE_NODES: Record<string, InlineRenderer> = {
  // Text after a hard break starts a source line, where block syntax such as
  // `>`, `#` or a setext `=` would start a new block. Escape it as at a block
  // start.
  text(state, item, items, index) {
    if (!item.isText) return;
    if (!state.inAutolink && items[index - 1]?.kind === "hard_break") {
      state.atBlockStart = true;
      if (item.text.startsWith("=")) {
        state.text("\\=", false);
        state.atBlockStart = false;
        if (item.text.length > 1) state.text(item.text.slice(1), true);
        return;
      }
    }
    state.text(item.text, !state.inAutolink);
  },
  // A hard break with only hard breaks after it writes nothing.
  hard_break(state, _item, _items, index, lastNonBreak) {
    if (index < lastNonBreak) state.write("\\\n");
  },
  footnote_ref: footnoteRef,
  inline_math: inlineMath,
  inline_icon: inlineIcon,
  inline_component: inlineComponent,
  image,
  unknownLeaf,
};

const BLOCK_NODES: Record<string, BlockRenderer> = {
  paragraph,
  heading(state, node) {
    if (!node.isPlot) return;
    state.write(`${"#".repeat(Number(node.tag.param))} `);
    state.renderInline(inlineItems(node.content), false);
    state.closeBlock(node);
  },
  blockquote(state, node) {
    if (!node.isPlot) return;
    state.wrapBlock("> ", null, node, () => state.renderContent(node));
  },
  callout(state, node) {
    if (!node.isPlot) return;
    state.write(calloutOpenTag(calloutAttrsOf(node)));
    state.ensureNewLine();
    state.renderContent(node);
    state.flushClose(1);
    state.write("</Callout>");
    state.closeBlock(node);
  },
  display_math(state, node) {
    if (!node.isPlot) return;
    const tex = textContent(node);
    if (needsMathCodeFence(tex)) {
      let width = 3;
      for (const run of tex.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
      const fence = "`".repeat(width);
      state.text(fence + "math\n" + tex + (tex ? "\n" : "") + fence, false);
    } else state.text("$$\n" + tex + "\n$$", false);
    state.closeBlock(node);
  },
  horizontal_rule(state, node) {
    state.write("---");
    state.closeBlock(node);
  },
  // Fences: backticks longer than any backtick run in the code. An info
  // string can't hold a backtick in a backtick fence; a tilde fence can.
  code_block(state, node) {
    if (!node.isPlot) return;
    const code = textContent(node);
    const params = String(node.mark(CodeBlockLanguage) ?? "");
    let fence;
    if (params.includes("`") || params.trim() === "math") {
      const longest = Math.max(0, ...(code.match(/~{3,}/g) ?? []).map((run) => run.length));
      fence = "~".repeat(Math.max(3, longest + 1));
    } else {
      const backticks = code.match(/`{3,}/gm);
      fence = backticks ? `${backticks.sort().at(-1)}\`` : "```";
    }
    state.write(`${fence}${params}\n`);
    state.text(code, false);
    state.write("\n");
    state.write(fence);
    state.closeBlock(node);
  },
  // An item that opens with a block other than a paragraph puts its marker
  // on a line of its own: on the marker's line, a rule or a nested list's
  // marker would read as a thematic break. A task box is paragraph text, so
  // a blank line follows it; otherwise a line that can't interrupt a
  // paragraph, such as a dataframe's, would join the box's text.
  list_item(state, node, parent) {
    if (!node.isPlot) return;
    const first = node.content[0];
    if (first && kind(first) !== "paragraph") {
      // flushClose keeps quote delimiters on blank lines without trailing spaces.
      state.closeBlock(node);
      state.flushClose((parent && kind(parent) === "task_list") || listItemIcon(node) ? 2 : 1);
    }
    state.renderContent(node);
  },
  bullet_list(state, node) {
    if (!node.isPlot) return;
    renderList(state, node, "  ", (index) => {
      const icon = listItemIcon(node.content[index]);
      return icon ? `- ${iconMarkdown(icon)} ` : "- ";
    });
  },
  ordered_list(state, node) {
    if (!node.isPlot) return;
    const start = Number(node.tag.param ?? 1);
    const width = String(start + node.content.length - 1).length;
    // Numbers aren't padded; continuation lines take the widest marker's
    // indent, which stays inside every item.
    renderList(state, node, " ".repeat(width + 2), (index) => `${start + index}. `);
  },
  task_list(state, node) {
    if (!node.isPlot) return;
    // The Markdown list marker is '- '; '[x] ' belongs to the paragraph.
    // Six-space continuation would turn later paragraphs into code blocks.
    renderList(state, node, "  ", (index) => (checked(node.content[index]) ? "- [x] " : "- [ ] "));
  },
  table(state, node) {
    if (!node.isPlot) return;
    const rows = node.content as readonly WordgardPlot[];
    const width = tableWidth(node);
    const lines = rows.map((row) => rowLine(rowCells(row, width)));
    const alignment = (rows[0]?.content ?? []).map(alignmentRow);
    while (alignment.length < width) alignment.push("---");
    lines.splice(1, 0, `| ${alignment.join(" | ")} |`);
    lines.forEach((line, index) => {
      if (index) state.ensureNewLine();
      // write() supplies the surrounding quote/list delimiter for every row.
      state.write(line);
    });
    state.closeBlock(node);
  },
  // A dataframe has no Markdown form. It reads as a labeled link to its
  // asset on its own line. replace_nodes refuses any range containing one
  // (markdownless_node), so the link never silently replaces the node. Attrs
  // this build can't read read as a notice, so a read never offers their src.
  dataframe(state, node) {
    if (!node.isLeaf) return;
    const attrs = node.param as {
      title?: string | null;
      binding?: import("../types/pages.d.ts").PagesSourceBinding;
      src?: string;
    };
    if (!readDataframe(attrs)) notice(state, node, "dataframe");
    else if (attrs.binding) {
      const line = dataframeLine(attrs);
      if (line !== null) state.write(state.esc(line));
    } else state.write(`[${state.esc(dataframeLabel(attrs.title))}](${attrs.src})`);
    state.closeBlock(node);
  },
  // A view reads as bracketed text naming its view id, `[View: <view_id>]`:
  // only what the node stores, so the line stays the same when the view's
  // title changes, and no link, since a view has no address of its own.
  // replace_nodes refuses any range containing one (markdownless_node).
  view(state, node) {
    if (!node.isLeaf) return;
    const view = readViewNode(node.param);
    if (!view) notice(state, node, "view");
    else state.write(state.esc(viewLine(view.view_id)));
    state.closeBlock(node);
  },
  // A node this build doesn't know, written by a newer build. It reads as a
  // notice naming its type, so a read never hides it. replace_nodes refuses
  // any range containing one (markdownless_node).
  unknownBlock: unrendered,
  // An aside (a container any synced client can write; a paste from outside
  // Pages makes none) has no Markdown form. It reads as the notice, then its
  // content; a Markdown rewrite refuses the block (markdownlessNode).
  aside: unrendered,
};

/**
 * The name the first notice in `doc`'s Markdown names, `null` for a
 * notice with no quotable name, or undefined when the Markdown holds none.
 * It renders `doc` and watches `notice`, so it counts every notice the
 * serializer writes: a node or leaf with no renderer, an aside, a dataframe
 * it can't read. A stored marker this build can't read is left out; see
 * `notice`. markdownlessNode (model/richtext-spans.ts) refuses a Markdown
 * rewrite of a block this names, so a node type added without a renderer is
 * refused rather than rewritten into literal notice text.
 */
export function noticeNode(doc: NodeContainer): string | null | undefined {
  let found: string | null | undefined;
  const outer = onNotice;
  onNotice = (name) => {
    found ??= name ?? null;
  };
  try {
    nodesMarkdown(doc.content);
  } finally {
    onNotice = outer;
  }
  return found;
}

/**
 * Pages Markdown for top-level editor nodes.
 */
function nodesMarkdown(nodes: readonly WordgardNode[]): string {
  const state = new State(BLOCK_NODES, INLINE_NODES, literalColorTag);
  nodes.forEach((node, index) => state.render(node, null, index));
  // Markdown has no empty paragraph. The serializer writes an empty leading
  // paragraph as a blank line, which parsers ignore, so drop it rather than
  // suggest the newline is content. The pattern is anchored at the start.
  return escapeLiteralSyntax(state.out.replace(/^\n+/, ""));
}
/**
 * Pages Markdown for a Wordgard document (`decode(spans).doc`, or a doc
 * holding a slice of one's top-level nodes).
 */
export const treeMarkdown = (doc: NodeContainer): string => nodesMarkdown(doc.content);

function hasInlineComponent(node: WordgardNode): boolean {
  if (!node.isPlot) return false;
  return node.content.some(
    (child) => child.type === InlineComponent || (child.isPlot && hasInlineComponent(child)),
  );
}

/** Interleave observations at component leaves, keeping a single Markdown
 * renderer for the node's marks and escaping. Literal examples stay text.
 * Escape the authored fragments before adding the read-only comments. */
export function annotatedMarkdown(
  node: WordgardNode,
  observe: (component: PageComponent) => string,
) {
  if (!hasInlineComponent(node)) return;
  const parts: string[] = [];
  let start = 0;
  function flush(state: State) {
    // A fragment following a component starts mid-line. Keep its leading
    // spaces from being parsed as an indented code block.
    const fragment = state.chunks.slice(start).join("");
    if (!fragment) return;
    parts.push(
      start ? escapeLiteralSyntax("x" + fragment).slice(1) : escapeLiteralSyntax(fragment),
    );
    start = state.chunks.length;
  }
  const state = new State(
    {
      ...BLOCK_NODES,
      callout(s, calloutNode) {
        if (!calloutNode.isPlot) return;
        s.flushClose();
        flush(s);
        parts.push(
          (s.delim && s.atBlank() ? s.delim : "") +
            calloutOpenTag(calloutAttrsOf(calloutNode)) +
            "\n",
        );
        s.tail = "\n";
        s.renderContent(calloutNode);
        s.flushClose(1);
        flush(s);
        parts.push((s.delim && s.atBlank() ? s.delim : "") + "</Callout>");
        s.tail = ">";
        s.closeBlock(calloutNode);
      },
    },
    {
      ...INLINE_NODES,
      inline_component(s, item, ...rest) {
        const component = !item.isText && item.node.isLeaf && parseComponentParam(item.node.param);
        if (
          !component ||
          !["Stat", "Text", "Sparkline", "Badge"].includes(component.name) ||
          componentProblem(component)
        )
          return inlineComponent(s, item, ...rest);
        s.write(componentMarkdown(component));
        flush(s);
        if (component.attrs.channel) parts.push(observe(component));
      },
    },
    literalColorTag,
  );
  state.render(node, null, 0);
  if (!parts.length) return;
  flush(state);
  return parts.join("");
}

export const exportMarkdown = treeMarkdown;
