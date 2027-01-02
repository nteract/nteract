// The Pages Markdown tokenizer: markdown-it with the Pages rules (task items,
// table line breaks, color and highlight tags) and the lossy-construct rules that record
// `env.pagesLossy`. Token-level only; it builds no document tree.
import { NOTE_ID } from "./footnote-ref.ts";
import { inlineEquationMarkdown, installMathRules } from "./markdown-math.ts";
import { installCalloutRules } from "./markdown-callout.ts";
import { ICON_TAG, formatIconParam, parseIconTag } from "./icon-nodes.ts";
import {
  componentSupportsColor,
  componentSupportsWeight,
  textColorToComponentColor,
  validComponent,
} from "./component-catalog.ts";
import {
  COMPONENT_TAG,
  MENTION_COMPONENT_TAG,
  formatComponentParam,
  parseComponentParam,
  parseComponentTag,
} from "./component-nodes.ts";
import MarkdownIt from "markdown-it";
import { DEFAULT_HIGHLIGHT, normalizeHighlight, normalizeTextColor, safeUrl } from "./marks.ts";

export type LossyConstruct =
  | "table-cells"
  | "definition"
  | "wrapped-image"
  | "wrapped-math"
  | "wrapped-icon"
  | "invalid-icon"
  | "wrapped-component"
  | "invalid-component"
  | "empty-link";
export type LossyFinding = { construct: LossyConstruct; offset: number };
export type MarkdownToken = {
  type: string;
  tag: string;
  nesting: number;
  attrs: [string, unknown][] | null;
  map: [number, number] | null;
  content: string;
  markup: string;
  info: string;
  children: MarkdownToken[] | null;
  attrGet(name: string): string | null;
  attrSet(name: string, value: string | boolean): void;
};
export type ImageAltToken = {
  type: string;
  content: string;
  children?: readonly ImageAltToken[] | null;
};
export type NormalizedComponentFormatting = {
  component: string;
  markup: string;
  dropped: string[];
  mapped?: string[];
};
export type PagesTokenizerEnv = {
  commentBody?: boolean;
  defineFootnote?: (id: string, body: string) => void;
  footnoteLabels?: Map<string, string>;
  pagesTableCell?: boolean;
  pagesLossy?: LossyFinding[];
  pagesNormalizedComponents?: NormalizedComponentFormatting[];
  references?: Record<string, unknown>;
  pagesDefinitions?: Map<string, number>;
  pagesUsedDefinitions?: Set<string>;
};
export type CoreState = {
  src: string;
  env: PagesTokenizerEnv;
  tokens: MarkdownToken[];
  md: {
    inline: {
      parse(
        src: string,
        md: unknown,
        env: PagesTokenizerEnv,
        outTokens: MarkdownToken[] | null,
      ): void;
    };
  };
};
export type InlineState = {
  src: string;
  pos: number;
  posMax: number;
  pending: string;
  env: PagesTokenizerEnv;
  tokens: MarkdownToken[];
  push(type: string, tag: string, nesting: number): MarkdownToken;
};
export type BlockState = {
  src: string;
  env: PagesTokenizerEnv;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  line: number;
};
export type BlockRuleFn = (
  state: BlockState,
  startLine: number,
  endLine: number,
  silent: boolean,
) => boolean;
export type BlockRuleEntry = { name: string; fn: BlockRuleFn; alt: string[] };

// Keep bare URLs and email addresses as prose. Use a private tokenizer so table
// support does not mutate other consumers of the default Markdown parser.
export const tokenizer = new MarkdownIt("commonmark", {
  html: false,
  linkify: false,
}).enable(["table", "strikethrough"]);
installMathRules(tokenizer);
installCalloutRules(tokenizer);
// A footnote definition, from the first character of its line that isn't a
// space or a tab: `[^label]: body`.
const NOTE_DEFINITION = /^\[\^([\w-]{1,64})\]:[ \t]+(.+)$/;
/**
 * The note ids `source` can give a body to: the label of each definition
 * line whose label is a note id, which the definition keeps as the id it
 * writes. This reads each line alone. The block rule also wants the line at
 * the top level of the document, outside code and a paragraph, so the result
 * holds every id a parse of `source` defines and can hold one the parse
 * keeps as text.
 */
export const definableNoteIds = (source: string): string[] =>
  source
    .split(/\r\n?|\n/)
    .map((line) => NOTE_DEFINITION.exec(line.replace(/^[ \t]+/, ""))?.[1])
    .filter((label): label is string => label !== undefined && NOTE_ID.test(label));
// Block rules finish before Markdown-it parses inline content, so a note can
// use a descriptive label before its definition and repeat it in other nodes.
tokenizer.block.ruler.before(
  "reference",
  "pages_note_definition",
  (
    state: BlockState & { parentType: string; level: number; sCount: number[] },
    line: number,
    _end: number,
    silent: boolean,
  ) => {
    if (!state.env.defineFootnote || state.level !== 0 || state.sCount[line] >= 4) return false;
    const start = state.bMarks[line] + state.tShift[line];
    if (!state.src.startsWith("[^", start)) return false;
    const match = NOTE_DEFINITION.exec(state.src.slice(start, state.eMarks[line]));
    if (!match) return false;
    if (!silent) {
      const [, label, body] = match;
      const labels = (state.env.footnoteLabels ??= new Map());
      if (labels.has(label))
        throw Object.assign(Error("Duplicate footnote definition: " + label), {
          status: 400,
          code: "unsupported_markdown",
        });
      const id = NOTE_ID.test(label) ? label : crypto.randomUUID();
      labels.set(label, id);
      state.env.defineFootnote(id, body);
      state.line = line + 1;
    }
    return true;
  },
);
tokenizer.inline.ruler.before("link", "pages_footnote", (state: InlineState, silent: boolean) => {
  const start = state.pos;
  if (state.env.commentBody || !state.src.startsWith("[^", start)) return false;
  const match = /^\[\^([\w-]{1,64})\]/.exec(
    state.src.slice(start, Math.min(start + 67, state.posMax)),
  );
  if (!match) return false;
  const label = match[1];
  const id = state.env.footnoteLabels?.get(label) ?? (NOTE_ID.test(label) ? label : null);
  if (!id) return false;
  if (!silent) state.push("pages_footnote", "", 0).content = id;
  state.pos += match[0].length;
  return true;
});

// Only the final '<' in a run can open an autolink or tag. Accumulate the
// literal prefix as text and let the usual rules handle the last character.
tokenizer.inline.ruler.before(
  "autolink",
  "pages_literal_angles",
  (state: InlineState, silent: boolean) => {
    const start = state.pos;
    if (!state.src.startsWith("<<", start) || start + 1 >= state.posMax) return false;
    let last = start + 1;
    while (last + 1 < state.posMax && state.src[last + 1] === "<") last++;
    if (!silent) state.pending += state.src.slice(start, last);
    state.pos = last;
    return true;
  },
);
// A destination Pages can't render stays literal text, so import never writes
// a link or image that validation would then refuse.
const defaultValidateLink = tokenizer.validateLink;
tokenizer.validateLink = (url: string) => defaultValidateLink(url) && safeUrl(url);
// Recognize task syntax only at the beginning of an actual list item. Splitting
// mixed bullet/task runs retains ordinary bullets instead of inventing checkboxes
// for their neighbors. Work on tokens before inline parsing so escaped brackets,
// inline code, and prose containing "[ ]" remain literal.
tokenizer.core.ruler.before("inline", "pages_tasks", (state: CoreState) => {
  const transform = (tokens: MarkdownToken[]): MarkdownToken[] => {
    const result: MarkdownToken[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const open = tokens[i];
      if (open.type !== "bullet_list_open") {
        result.push(open);
        continue;
      }
      let end = i + 1,
        depth = 1;
      for (; end < tokens.length; end++) {
        if (tokens[end].type === "bullet_list_open") depth++;
        if (tokens[end].type === "bullet_list_close" && --depth === 0) break;
      }

      const items: { task: boolean; tokens: MarkdownToken[] }[] = [];
      for (let j = i + 1; j < end; ) {
        let itemEnd = j + 1,
          itemDepth = 1;
        for (; itemEnd < end; itemEnd++) {
          if (tokens[itemEnd].type === "list_item_open") itemDepth++;
          if (tokens[itemEnd].type === "list_item_close" && --itemDepth === 0) break;
        }
        // Anchored at the start of the item text, with one run of spaces.
        const item = tokens.slice(j, itemEnd + 1),
          inline =
            item[1]?.type === "paragraph_open" && item[2]?.type === "inline" ? item[2] : null,
          task = inline && /^\[([ xX])\](?:[ \t]+|$)/.exec(inline.content);
        if (task) {
          item[0].attrSet("checked", task[1].toLowerCase() === "x");
          inline.content = inline.content.slice(task[0].length);
        } else if (inline && !state.env.commentBody) {
          const leadIcon = LEAD_ICON_TAG.exec(inline.content);
          if (leadIcon) {
            const parsed = parseIconTag(leadIcon[1]);
            if (parsed) {
              item[0].attrSet("icon", formatIconParam(parsed));
              inline.content = inline.content.slice(leadIcon[0].length);
            }
          }
        }
        items.push({ task: !!task, tokens: transform(item) });
        j = itemEnd + 1;
      }

      let kind: boolean | null = null;

      const wrapper = (token: MarkdownToken, task: boolean): MarkdownToken => {
        const copy: MarkdownToken = Object.assign(
          Object.create(Object.getPrototypeOf(token)),
          token,
        );
        if (task) copy.type = copy.type.replace("bullet_list", "task_list");
        return copy;
      };
      for (const item of items) {
        if (kind !== item.task) {
          if (kind !== null) result.push(wrapper(tokens[end], kind));
          result.push(wrapper(open, item.task));
          kind = item.task;
        }
        result.push(...item.tokens);
      }
      if (kind !== null) result.push(wrapper(tokens[end], kind));
      i = end;
    }
    return result;
  };
  state.tokens = transform(state.tokens);
});
// A line break in a Markdown table cannot be a physical newline. Recognize
// only this fixed tag while parsing cell text, before escape/entity information
// is lost. General HTML stays literal, and code spans retain their own parser.
tokenizer.inline.ruler.before(
  "html_inline",
  "table_break",
  (state: InlineState, silent: boolean) => {
    if (!state.env.pagesTableCell) return false;
    // The second run of spaces follows a required `/`, so the two runs cannot
    // trade characters while backtracking.
    const match = /^<br\s*(?:\/\s*)?>/i.exec(state.src.slice(state.pos));
    if (!match) return false;
    if (!silent) state.push("hardbreak", "br", 0);
    state.pos += match[0].length;
    return true;
  },
);
// Allowlisted JSX inline Lucide icons: `<Icon name="..." />` or
// `<Icon name="..." color="..." />`. Valid tags emit `pages_icon`; malformed
// `<Icon ... />` tags emit `pages_invalid_icon` (rendered as literal text in
// lossy imports and refused in agent writes with exact line/column).
const LEAD_ICON_TAG = new RegExp(`^(${ICON_TAG.source.slice(1)})(?:[ \\t]+|$)`);
tokenizer.inline.ruler.before(
  "html_inline",
  "pages_icon",
  (state: InlineState, silent: boolean) => {
    if (state.env.commentBody) return false;
    if (state.src.charCodeAt(state.pos) !== 0x3c) return false;
    const match = ICON_TAG.exec(state.src.slice(state.pos));
    if (!match) return false;
    const parsed = parseIconTag(match[0]);
    if (!silent) {
      if (parsed) {
        const token = state.push("pages_icon", "span", 0);
        token.content = formatIconParam(parsed);
        token.markup = match[0];
      } else {
        const token = state.push("pages_invalid_icon", "", 0);
        token.content = match[0];
        token.markup = match[0];
      }
    }
    state.pos += match[0].length;
    return true;
  },
);
// Trusted components (component-catalog.ts), read as `<Icon />` is: a valid tag
// emits `pages_component`, and a known name with attributes its catalog entry
// refuses emits `pages_invalid_component`.
tokenizer.inline.ruler.before(
  "html_inline",
  "pages_component",
  (state: InlineState, silent: boolean) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c) return false;
    const tagRe = state.env.commentBody ? MENTION_COMPONENT_TAG : COMPONENT_TAG;
    const match = tagRe.exec(state.src.slice(state.pos));
    if (!match) return false;
    if (!silent) {
      const parsed = parseComponentTag(match[0]);
      const token = state.push(parsed ? "pages_component" : "pages_invalid_component", "", 0);
      token.content = parsed ? formatComponentParam(parsed) : match[0];
      token.markup = match[0];
    }
    state.pos += match[0].length;
    return true;
  },
);
// Only the two color tags are recognized. The balance pass turns nested
// tags of the same kind, unopened or unclosed tags back into literal text.
// Tag whitespace is ASCII only, as in CommonMark. Both patterns are
// anchored at one `<`. Every run of spaces is followed by `data-color`, `=`, a
// quote or `>`, none of which is a space, so giving back a space fails on the
// next character. One attempt reads its run of spaces a bounded number of
// times, and attempts at different `<` read different runs.
const HIGHLIGHT_OPEN =
  /^<mark(?:[ \t\r\n]+data-color[ \t\r\n]*=[ \t\r\n]*(?:"([^"<>]*)"|'([^'<>]*)'))?[ \t\r\n]*>/i;
const HIGHLIGHT_CLOSE = /^<\/mark[ \t\r\n]*>/i;
const TEXT_COLOR_OPEN =
  /^<span[ \t\r\n]+data-text-color[ \t\r\n]*=[ \t\r\n]*(?:"([^"<>]*)"|'([^'<>]*)')(?:[ \t\r\n]+data-variant[ \t\r\n]*=[ \t\r\n]*(?:"([^"<>]*)"|'([^'<>]*)'))?[ \t\r\n]*>/i;
const TEXT_COLOR_CLOSE = /^<\/span[ \t\r\n]*>/i;
const colorTags = [
  {
    name: "pages_highlight",
    tag: "mark",
    start: HIGHLIGHT_OPEN,
    end: HIGHLIGHT_CLOSE,
    normalize: normalizeHighlight,
  },
  {
    name: "pages_text_color",
    tag: "span",
    start: TEXT_COLOR_OPEN,
    end: TEXT_COLOR_CLOSE,
    normalize: normalizeTextColor,
  },
];
// The unsupported-HTML scanner and the parser accept exactly the same tags.
export function colorTag(source: string) {
  for (const { name, tag, start, end, normalize } of colorTags) {
    const close = end.exec(source);
    if (close) return { name, tag, markup: close[0], color: null };
    const open = start.exec(source);
    if (open) {
      try {
        return {
          name,
          tag,
          markup: open[0],
          color: normalize(open[1] ?? open[2] ?? DEFAULT_HIGHLIGHT, open[3] ?? open[4]),
        };
      } catch {
        return null;
      }
    }
  }
  return null;
}
tokenizer.inline.ruler.before(
  "html_inline",
  "pages_color",
  (state: InlineState, silent: boolean) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c) return false;
    const matched = colorTag(state.src.slice(state.pos));
    if (!matched) return false;
    const { name, tag, markup, color } = matched;
    if (!silent) {
      // Nesting 0 keeps these out of markdown-it's delimiter stack until balanced.
      const token = state.push(name + (color ? "_open" : "_close"), tag, 0);
      token.markup = markup;
      if (color) token.attrSet("color", color);
    }
    state.pos += markup.length;
    return true;
  },
);
for (const { name } of colorTags)
  tokenizer.inline.ruler2.push(name + "_balance", (state: InlineState) => {
    let open: MarkdownToken | null = null;

    const literal = (token: MarkdownToken) => {
      token.type = "text";
      token.tag = "";
      token.content = token.markup;
      token.attrs = null;
    };
    for (const token of state.tokens) {
      if (token.type === name + "_open") {
        if (open) literal(token);
        else open = token;
      } else if (token.type === name + "_close") {
        if (open) open = null;
        else literal(token);
      }
    }
    if (open) literal(open);
  });
// Markdown-it's ordinary inline pass, with context scoped to the current cell.
tokenizer.core.ruler.at("inline", (state: CoreState) => {
  let inCell = false;
  for (const token of state.tokens) {
    if (["td_open", "th_open"].includes(token.type)) inCell = true;
    if (["td_close", "th_close"].includes(token.type)) inCell = false;
    if (token.type === "inline")
      state.md.inline.parse(
        token.content,
        state.md,
        { ...state.env, pagesTableCell: inCell },
        token.children,
      );
  }
});
// Markdown that parses to less than its source said. Each rule records
// `{ construct, offset }` in `env.pagesLossy`, where `offset` is a source
// position for the error's line and column:
// - "table-cells": a body row with more cells than the header. The extra
//   cells are dropped.
// - "definition": a reference definition no link uses, or a second definition
//   of a label. Its destination is dropped.
// - "wrapped-image": an image inside a link, emphasis, strikethrough or
//   highlight. An image is a block marker, which can't carry a mark.
// - "empty-link": a link with no text. Its destination has nowhere to live.
// parseMarkdown keeps such source as literal text; parseAgentMarkdown
// refuses it. Positions are found with bounded reads of the source.

const lossy = (env: PagesTokenizerEnv, construct: LossyConstruct, offset: number) =>
  (env.pagesLossy ??= []).push({ construct, offset });

const lineOffset = (state: BlockState, line: number) => state.bMarks[line] + state.tShift[line];

export function splitCells(text: string): number[] {
  // Markdown-it's escapedSplit, returning each cell's start offset.
  const starts = [0];
  for (let i = 0, escaped = false; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x7c && !escaped) starts.push(i + 1);
    escaped = code === 0x5c;
  }
  return starts;
}
// Wrapped in place: `at` takes the rule's terminator list (`alt`) from its
// options, so each wrapper passes the original's.

const blockRule = (name: string): BlockRuleEntry => {
  const rules = tokenizer.block.ruler.__rules__ as BlockRuleEntry[];
  const found = rules.find((rule) => rule.name === name);
  if (!found) throw Error(`Missing markdown-it block rule: ${name}`);
  return found;
};
const { fn: tableRule, alt: tableAlt } = blockRule("table");
const { fn: referenceRule, alt: referenceAlt } = blockRule("reference");
tokenizer.block.ruler.at(
  "table",
  (state: BlockState, startLine: number, endLine: number, silent: boolean) => {
    if (!tableRule(state, startLine, endLine, silent)) return false;
    if (silent) return true;

    const cells = (line: number) => {
      const start = lineOffset(state, line);
      const raw = state.src.slice(start, state.eMarks[line]);
      const lead = raw.length - raw.trimStart().length;
      const text = raw.trim();
      const starts = splitCells(text);
      // A leading and a trailing pipe open and close no cell.
      let first = 0,
        count = starts.length;
      if (text.startsWith("|")) {
        first = 1;
        count--;
      }
      if (text.endsWith("|") && !text.endsWith("\\|") && count > 0) count--;
      return { count, at: (index: number) => start + lead + starts[first + index] };
    };
    const columns = cells(startLine).count;
    for (let line = startLine + 2; line < state.line; line++) {
      const row = cells(line);
      if (row.count > columns) lossy(state.env, "table-cells", row.at(columns) - 1);
    }
    return true;
  },
  { alt: [...tableAlt] },
);
tokenizer.block.ruler.at(
  "reference",
  (state: BlockState, startLine: number, endLine: number, silent: boolean) => {
    const offset = lineOffset(state, startLine);
    if (silent || state.src[offset] !== "[")
      return referenceRule(state, startLine, endLine, silent);

    // markdown-it normalizes the label and writes at most one entry. Observe that
    // write so a duplicate keeps its first destination, without walking past labels.
    const env = state.env;
    const references = env.references;
    let added: string | undefined;
    if (references === undefined) {
      if (!referenceRule(state, startLine, endLine, false)) return false;
      added = Object.keys(env.references ?? {})[0];
    } else {
      env.references = new Proxy(references, {
        set(target, label, value: unknown) {
          const isNew = typeof label === "string" && !Object.hasOwn(target, label);
          const written = Reflect.set(target, label, value);
          if (written && isNew) added = label;
          return written;
        },
      });
      try {
        if (!referenceRule(state, startLine, endLine, false)) return false;
      } finally {
        env.references = references;
      }
    }
    if (added === undefined) lossy(env, "definition", offset);
    else (env.pagesDefinitions ??= new Map()).set(added, offset);
    return true;
  },
  { alt: [...referenceAlt] },
);
// Record which definitions a link reads, through the object the inline rules
// look labels up in.
tokenizer.core.ruler.before("inline", "pages_reference_use", (state: CoreState) => {
  const references = state.env.references;
  if (!references) return;

  const used: Set<string> = new Set();
  state.env.pagesUsedDefinitions = used;
  state.env.references = new Proxy(references, {
    get(target, label) {
      if (typeof label === "string") {
        used.add(label);
        return target[label];
      }
      return Reflect.get(target, label);
    },
  });
});
tokenizer.core.ruler.after("inline", "pages_lossy", (state: CoreState) => {
  const env = state.env;
  for (const [label, offset] of env.pagesDefinitions ?? [])
    if (!env.pagesUsedDefinitions?.has(label)) lossy(env, "definition", offset);

  let lineStarts: number[] | undefined;

  const lineStart = (line: number) => {
    if (!lineStarts) {
      lineStarts = [0];
      for (let i = state.src.indexOf("\n"); i >= 0; i = state.src.indexOf("\n", i + 1))
        lineStarts.push(i + 1);
    }
    return line < lineStarts.length ? lineStarts[line] : state.src.length;
  };
  // Table cells have no line map; their row's map stands in.

  let map: [number, number] | undefined;
  for (const token of state.tokens) {
    if (token.map) map = token.map;
    if (token.type !== "inline" || !map) continue;
    if (
      !token.children?.some(
        (child) =>
          child.type === "image" ||
          child.type === "link_open" ||
          child.type === "pages_inline_math" ||
          child.type === "pages_icon" ||
          child.type === "pages_invalid_icon" ||
          child.type === "pages_component" ||
          child.type === "pages_invalid_component",
      )
    )
      continue;
    // Inline children have no positions: point at the nearest bracket after
    // the previous finding, within this block.
    const start = lineStart(map[0]);
    const end = lineStart(map[1]);
    let cursor = start;

    const find = (needle: string) => {
      const at = state.src.indexOf(needle, cursor);
      cursor = at >= 0 && at < end ? at + 1 : cursor;
      return at >= 0 && at < end ? at : start;
    };
    let strongDepth = 0;
    let linkDepth = 0;
    let emDepth = 0;
    let strikeDepth = 0;
    let highlightDepth = 0;
    const textColorStack: string[] = [];
    const children = token.children ?? [];
    children.forEach((child, index) => {
      // Color and highlight tokens have nesting 0, so each close is matched by name.
      if (child.type === "strong_open") strongDepth++;
      else if (child.type === "strong_close") strongDepth--;
      else if (child.type === "link_open") linkDepth++;
      else if (child.type === "link_close") linkDepth--;
      else if (child.type === "em_open") emDepth++;
      else if (child.type === "em_close") emDepth--;
      else if (child.type === "s_open") strikeDepth++;
      else if (child.type === "s_close") strikeDepth--;
      else if (child.type === "pages_highlight_open") highlightDepth++;
      else if (child.type === "pages_highlight_close") highlightDepth--;
      else if (child.type === "pages_text_color_open")
        textColorStack.push(String(child.attrGet("color") ?? ""));
      else if (child.type === "pages_text_color_close") textColorStack.pop();
      const depth =
        strongDepth + linkDepth + emDepth + strikeDepth + highlightDepth + textColorStack.length;
      if (child.type === "pages_inline_math" && depth > 0) {
        if (linkDepth > 0 || env.commentBody) {
          lossy(env, "wrapped-math", find("$"));
        } else if (env.pagesNormalizedComponents) {
          const dropped: string[] = [];
          if (strongDepth > 0) dropped.push("bold");
          if (textColorStack.length > 0) dropped.push("text color");
          if (emDepth > 0) dropped.push("italic");
          if (strikeDepth > 0) dropped.push("strikethrough");
          if (highlightDepth > 0) dropped.push("highlight");
          if (dropped.length > 0) {
            env.pagesNormalizedComponents.push({
              component: "Math",
              markup: inlineEquationMarkdown(child.content, false),
              dropped,
            });
          }
        }
      }
      if (child.type === "pages_icon" && depth > 0) lossy(env, "wrapped-icon", find("<Icon"));
      if (child.type === "pages_invalid_icon") lossy(env, "invalid-icon", find("<Icon"));
      if (child.type === "pages_component" && depth > 0) {
        const component = parseComponentParam(child.content);
        if (!component || linkDepth > 0 || env.commentBody) {
          lossy(env, "wrapped-component", find(child.markup));
        } else {
          const nextAttrs: Record<string, string> = { ...component.attrs };
          const mapped: string[] = [];
          const dropped: string[] = [];
          if (strongDepth > 0) {
            if (componentSupportsWeight(component)) {
              if (!nextAttrs.weight) {
                nextAttrs.weight = "bold";
                mapped.push('weight="bold"');
              }
            } else {
              dropped.push("bold");
            }
          }
          if (textColorStack.length > 0) {
            const storedColor = textColorStack[textColorStack.length - 1];
            const mappedColor = textColorToComponentColor(storedColor);
            if (componentSupportsColor(component) && mappedColor) {
              if (!nextAttrs.color) {
                nextAttrs.color = mappedColor;
                mapped.push(`color="${mappedColor}"`);
                if (storedColor.startsWith("light-")) dropped.push("light color variant");
              }
            } else {
              dropped.push("text color");
            }
          }
          if (emDepth > 0) dropped.push("italic");
          if (strikeDepth > 0) dropped.push("strikethrough");
          if (highlightDepth > 0) dropped.push("highlight");
          if (mapped.length > 0) {
            const updated = validComponent({ ...nextAttrs, name: component.name });
            if (updated) child.content = formatComponentParam(updated);
          }
          if (dropped.length > 0 && env.pagesNormalizedComponents) {
            env.pagesNormalizedComponents.push({
              component: component.name,
              markup: child.markup,
              dropped,
              ...(mapped.length ? { mapped } : {}),
            });
          }
        }
      }
      if (child.type === "pages_invalid_component")
        lossy(env, "invalid-component", find(child.markup));
      if (child.type === "image" && depth > 0) lossy(env, "wrapped-image", find("!["));
      if (child.type === "link_open" && children[index + 1]?.type === "link_close")
        lossy(env, "empty-link", find("[]"));
    });
  }
  env.pagesLossy?.sort((a, b) => a.offset - b.offset);
});

export const imageAlt = (tokens: readonly ImageAltToken[] | null | undefined): string =>
  (tokens ?? [])
    .map((token) =>
      token.children
        ? imageAlt(token.children)
        : ["softbreak", "hardbreak"].includes(token.type)
          ? "\n"
          : token.content,
    )
    .join("");
