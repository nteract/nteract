// The Pages Markdown tokenizer: markdown-it with the Pages rules (task items,
// table line breaks, highlight tags) and the lossy-construct rules that record
// `env.pagesLossy`. Token-level only; it builds no document tree.
import { NOTE_ID } from "./footnote-ref.ts";
import { installMathRules } from "./markdown-math.ts";
import { normalizeIconColor, normalizeIconName } from "./icon-catalog.ts";
import { formatIconParam } from "./icon-nodes.ts";
import MarkdownIt from "markdown-it";
import { DEFAULT_HIGHLIGHT, normalizeHighlight, safeUrl } from "./marks.ts";

export type LossyConstruct =
  | "table-cells"
  | "definition"
  | "wrapped-image"
  | "wrapped-math"
  | "wrapped-icon"
  | "invalid-icon"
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
export type PagesTokenizerEnv = {
  commentBody?: boolean;
  defineFootnote?: (id: string, body: string) => void;
  footnoteLabels?: Map<string, string>;
  pagesTableCell?: boolean;
  pagesLossy?: LossyFinding[];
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
          const leadIcon =
            /^:icon\[([^[\]\r\n]{1,64})\](?:\{color=([^{}\r\n]{1,32})\})?(?:[ \t]+|$)/.exec(
              inline.content,
            );
          if (leadIcon) {
            const name = normalizeIconName(leadIcon[1]);
            const rawColor = leadIcon[2];
            const color = rawColor !== undefined ? normalizeIconColor(rawColor) : null;
            if (name && (rawColor === undefined || color !== null)) {
              item[0].attrSet("icon", formatIconParam(color ? { name, color } : { name }));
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
// Inline Lucide icons: `:icon[name]` or `:icon[name]{color=warning}`.
// Valid names and semantic colors emit `pages_icon`; unknown names or colors
// emit `pages_invalid_icon` (rendered as literal text in lossy imports and
// refused in agent writes with exact line/column via `pages_lossy`).
export const ICON_SYNTAX = /^:icon\[([^[\]\r\n]{1,64})\](?:\{color=([^{}\r\n]{1,32})\})?/;
tokenizer.inline.ruler.before("link", "pages_icon", (state: InlineState, silent: boolean) => {
  if (state.env.commentBody) return false;
  if (state.src.charCodeAt(state.pos) !== 0x3a) return false;
  const match = ICON_SYNTAX.exec(state.src.slice(state.pos));
  if (!match) return false;
  const name = normalizeIconName(match[1]);
  const rawColor = match[2];
  const color = rawColor !== undefined ? normalizeIconColor(rawColor) : null;
  if (!silent) {
    if (name && (rawColor === undefined || color !== null)) {
      const token = state.push("pages_icon", "span", 0);
      token.content = formatIconParam(color ? { name, color } : { name });
      token.markup = match[0];
    } else {
      const token = state.push("pages_invalid_icon", "", 0);
      token.content = match[0];
      token.markup = match[0];
    }
  }
  state.pos += match[0].length;
  return true;
});
// Highlights have no Markdown syntax. Pages reads and writes exactly
// `<mark data-color="…">` and `</mark>`; other HTML stays literal text. The
// tokenizer emits every tag it recognizes, and the balance pass below turns
// nested, unopened or unclosed tags back into their source text.
// Tag whitespace is ASCII only, as in CommonMark. Both patterns are
// anchored at one `<`. Every run of spaces is followed by `data-color`, `=`, a
// quote or `>`, none of which is a space, so giving back a space fails on the
// next character. One attempt reads its run of spaces a bounded number of
// times, and attempts at different `<` read different runs.
export const HIGHLIGHT_OPEN =
  /^<mark(?:[ \t\r\n]+data-color[ \t\r\n]*=[ \t\r\n]*(?:"([^"<>]*)"|'([^'<>]*)'))?[ \t\r\n]*>/i;
export const HIGHLIGHT_CLOSE = /^<\/mark[ \t\r\n]*>/i;
tokenizer.inline.ruler.before(
  "html_inline",
  "pages_highlight",
  (state: InlineState, silent: boolean) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c) return false;
    const rest = state.src.slice(state.pos);
    const close = HIGHLIGHT_CLOSE.exec(rest);
    const open = close ? null : HIGHLIGHT_OPEN.exec(rest);
    const match = close ?? open;
    if (!match) return false;

    let color: string | undefined;
    if (open) {
      try {
        color = normalizeHighlight(open[1] ?? open[2] ?? DEFAULT_HIGHLIGHT);
      } catch {
        return false;
      }
    }
    if (!silent) {
      // Nesting 0: markdown-it's delimiter stack must not see these tags, since
      // the balance pass may turn either one back into text.
      const token = state.push(open ? "pages_highlight_open" : "pages_highlight_close", "mark", 0);
      token.markup = match[0];
      if (open && color !== undefined) token.attrSet("color", color);
    }
    state.pos += match[0].length;
    return true;
  },
);
tokenizer.inline.ruler2.push("pages_highlight_balance", (state: InlineState) => {
  let open: MarkdownToken | null = null;

  const literal = (token: MarkdownToken) => {
    token.type = "text";
    token.tag = "";
    token.content = token.markup;
    token.attrs = null;
  };
  for (const token of state.tokens) {
    if (token.type === "pages_highlight_open") {
      if (open) literal(token);
      else open = token;
    } else if (token.type === "pages_highlight_close") {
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
  const marks = new Set(["link_open", "strong_open", "em_open", "s_open", "pages_highlight_open"]);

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
          child.type === "pages_invalid_icon",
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
    let depth = 0;
    const children = token.children ?? [];
    children.forEach((child, index) => {
      // Highlight tokens have nesting 0, so each close is matched by name.
      if (marks.has(child.type)) depth++;
      else if (marks.has(child.type.replace(/_close$/, "_open"))) depth--;
      if (child.type === "pages_inline_math" && depth > 0) lossy(env, "wrapped-math", find("$"));
      if (child.type === "pages_icon" && depth > 0) lossy(env, "wrapped-icon", find(":icon["));
      if (child.type === "pages_invalid_icon") lossy(env, "invalid-icon", find(":icon["));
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
