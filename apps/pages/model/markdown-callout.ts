// Markdown-it block rule for `<Callout ...>...</Callout>` containers.
//
// Shared by both `tokenizer` (markdown-tokenizer.ts) and `blockTokenizer`
// (markdown-scan.ts), matching `installMathRules` (markdown-math.ts).
import type MarkdownIt from "markdown-it";
import { CALLOUT_CLOSE_LINE, CALLOUT_OPEN_PREFIX, parseCalloutOpenTag } from "./callout-catalog.ts";

interface CalloutToken {
  content: string;
  map: [number, number] | null;
  children: unknown[] | null;
  meta: Record<string, unknown> | null;
  attrSet(name: string, value: string): void;
}

interface CalloutBlockState {
  env: { commentBody?: boolean };
  src: string;
  line: number;
  lineMax: number;
  parentType: string;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  blkIndent: number;
  sCount: number[];
  md: {
    block: {
      tokenize(state: CalloutBlockState, startLine: number, endLine: number): void;
    };
  };
  push(type: string, tag: string, nesting: number): CalloutToken;
}

const FENCE_OPEN = /^(`{3,}|~{3,})/;

function lineContent(state: CalloutBlockState, line: number): string {
  return state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
}

function isMultiLineCalloutOpen(line: string): boolean {
  if (!line.startsWith("<Callout")) return false;
  const open = CALLOUT_OPEN_PREFIX.exec(line);
  if (!open) return false;
  if (!parseCalloutOpenTag(open[0])) return false;
  return /^[ \t]*$/.test(line.slice(open[0].length));
}

export function installCalloutRules(md: MarkdownIt) {
  md.block.ruler.before(
    "fence",
    "pages_callout",
    (state: CalloutBlockState, startLine: number, endLine: number, silent: boolean) => {
      if (state.env.commentBody) return false;
      if (state.sCount[startLine] - state.blkIndent >= 4) return false;

      const firstLine = lineContent(state, startLine);
      if (!firstLine.startsWith("<Callout")) return false;
      const openMatch = CALLOUT_OPEN_PREFIX.exec(firstLine);
      if (!openMatch) return false;
      const openTag = openMatch[0];
      const attrs = parseCalloutOpenTag(openTag);
      if (!attrs) return false;

      const tail = firstLine.slice(openTag.length);
      const trimmedTail = tail.trimEnd();

      // Single-line form: `<Callout tone="info">Short note</Callout>`
      if (trimmedTail.endsWith("</Callout>")) {
        const closeIdx = tail.lastIndexOf("</Callout>");
        if (!/^[ \t]*$/.test(tail.slice(closeIdx + "</Callout>".length))) return false;
        if (silent) return true;
        const inner = tail.slice(0, closeIdx).trim();
        const open = state.push("pages_callout_open", "div", 1);
        open.map = [startLine, startLine + 1];
        if (attrs.tone) open.attrSet("tone", attrs.tone);
        if (attrs.icon) open.attrSet("icon", attrs.icon);
        open.meta = {
          singleLine: true,
          openEnd: state.tShift[startLine] + openTag.length,
          closeStart: state.tShift[startLine] + openTag.length + closeIdx,
        };
        if (inner) {
          const pOpen = state.push("paragraph_open", "p", 1);
          pOpen.map = [startLine, startLine + 1];
          const inline = state.push("inline", "", 0);
          inline.content = inner;
          inline.map = [startLine, startLine + 1];
          inline.children = [];
          state.push("paragraph_close", "p", -1);
        }
        state.push("pages_callout_close", "div", -1);
        state.line = startLine + 1;
        return true;
      }

      // Multi-line form: opening tag must occupy the line alone.
      if (!/^[ \t]*$/.test(tail)) return false;

      // Scan forward for the matching `</Callout>`, ignoring fenced code blocks
      // and tracking nested `<Callout>` depth.
      let depth = 1;
      let closeLine = -1;
      let fenceChar: string | null = null;
      let fenceLen = 0;

      for (let line = startLine + 1; line < endLine; line++) {
        if (state.sCount[line] - state.blkIndent >= 4) continue;
        const text = lineContent(state, line);
        if (fenceChar) {
          let run = 0;
          while (run < text.length && text[run] === fenceChar) run++;
          if (run >= fenceLen && /^[ \t]*$/.test(text.slice(run))) {
            fenceChar = null;
            fenceLen = 0;
          }
          continue;
        }
        const fence = FENCE_OPEN.exec(text);
        if (fence) {
          const marker = fence[1];
          // Backtick fence info strings cannot contain backticks (CommonMark).
          if (marker[0] !== "`" || !text.slice(marker.length).includes("`")) {
            fenceChar = marker[0];
            fenceLen = marker.length;
            continue;
          }
        }
        if (CALLOUT_CLOSE_LINE.test(text)) {
          depth--;
          if (depth === 0) {
            closeLine = line;
            break;
          }
        } else if (isMultiLineCalloutOpen(text)) {
          depth++;
        }
      }

      if (closeLine < 0) return false;
      if (silent) return true;

      const oldParent = state.parentType;
      const oldLineMax = state.lineMax;
      state.parentType = "container";
      state.lineMax = closeLine;

      const open = state.push("pages_callout_open", "div", 1);
      open.map = [startLine, closeLine + 1];
      if (attrs.tone) open.attrSet("tone", attrs.tone);
      if (attrs.icon) open.attrSet("icon", attrs.icon);

      state.md.block.tokenize(state, startLine + 1, closeLine);

      state.push("pages_callout_close", "div", -1);

      state.parentType = oldParent;
      state.lineMax = oldLineMax;
      state.line = closeLine + 1;
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] },
  );
}
