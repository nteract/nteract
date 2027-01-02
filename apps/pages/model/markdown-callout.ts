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

interface CalloutEnv {
  commentBody?: boolean;
  /** Memoizes failed close scans per `(blkIndent, endLine)` so N unclosed openers stay O(N). */
  _calloutUnclosed?: Map<string, number>;
}

interface CalloutBlockState {
  env: CalloutEnv;
  src: string;
  line: number;
  lineMax: number;
  parentType: string;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  blkIndent: number;
  sCount: number[];
  isEmpty(line: number): boolean;
  md: {
    block: {
      tokenize(state: CalloutBlockState, startLine: number, endLine: number): void;
    };
  };
  push(type: string, tag: string, nesting: number): CalloutToken;
}

const FENCE_OPEN = /^(`{3,}|~{3,})/;
const CONTAINER_PREFIX = /^(?:[ \t]*>[ \t]?|[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)+/;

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

function matchFenceOpen(text: string): { char: string; len: number } | null {
  const candidates = [text];
  const stripped = text.replace(CONTAINER_PREFIX, "");
  if (stripped !== text) candidates.push(stripped);
  for (const candidate of candidates) {
    const fence = FENCE_OPEN.exec(candidate);
    if (!fence) continue;
    const marker = fence[1];
    // Backtick fence info strings cannot contain backticks (CommonMark).
    if (marker[0] !== "`" || !candidate.slice(marker.length).includes("`")) {
      return { char: marker[0], len: marker.length };
    }
  }
  return null;
}

function isFenceClose(text: string, fenceChar: string, fenceLen: number): boolean {
  const candidates = [text];
  const stripped = text.replace(/^(?:[ \t]*>[ \t]?)+/, "").trimStart();
  if (stripped !== text) candidates.push(stripped);
  for (const candidate of candidates) {
    let run = 0;
    while (run < candidate.length && candidate[run] === fenceChar) run++;
    if (run >= fenceLen && /^[ \t]*$/.test(candidate.slice(run))) return true;
  }
  return false;
}

export function installCalloutRules(md: MarkdownIt) {
  md.block.ruler.before(
    "fence",
    "pages_callout",
    (state: CalloutBlockState, startLine: number, endLine: number, silent: boolean) => {
      if (state.env.commentBody) return false;
      if (state.sCount[startLine] - state.blkIndent >= 4) return false;

      const start = state.bMarks[startLine] + state.tShift[startLine];
      const max = state.eMarks[startLine];
      const firstLine = state.src.slice(start, max);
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
          openStart: start,
          openEnd: start + openTag.length,
          closeStart: start + openTag.length + closeIdx,
          closeEnd: max,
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

      const cacheKey = `${state.blkIndent}:${endLine}`;
      const unclosed = (state.env._calloutUnclosed ??= new Map());
      const knownFailFrom = unclosed.get(cacheKey);
      if (knownFailFrom !== undefined && startLine >= knownFailFrom) return false;

      // Scan forward for the matching `</Callout>`, stopping at container
      // boundaries (`sCount < blkIndent`), ignoring fenced code blocks
      // (including fences on list/quote lines), and tracking nested depth.
      let depth = 1;
      let closeLine = -1;
      let fenceChar: string | null = null;
      let fenceLen = 0;
      let sawAnyClose = false;
      let stoppedAtBoundary = false;

      for (let line = startLine + 1; line < endLine; line++) {
        if (!state.isEmpty(line) && state.sCount[line] < state.blkIndent) {
          stoppedAtBoundary = true;
          break;
        }
        const text = lineContent(state, line);
        if (fenceChar) {
          if (isFenceClose(text, fenceChar, fenceLen)) {
            fenceChar = null;
            fenceLen = 0;
          }
          continue;
        }
        if (state.sCount[line] - state.blkIndent >= 4) continue;
        const fence = matchFenceOpen(text);
        if (fence) {
          fenceChar = fence.char;
          fenceLen = fence.len;
          continue;
        }
        if (CALLOUT_CLOSE_LINE.test(text)) {
          sawAnyClose = true;
          depth--;
          if (depth === 0) {
            closeLine = line;
            break;
          }
        } else if (isMultiLineCalloutOpen(text)) {
          depth++;
        }
      }

      if (closeLine < 0) {
        // When no closing tag existed anywhere down to endLine (and we weren't
        // stopped early by a list/quote dedent), no later opener in this
        // container can close either.
        if (!sawAnyClose && !fenceChar && !stoppedAtBoundary) {
          const prev = unclosed.get(cacheKey);
          if (prev === undefined || startLine < prev) unclosed.set(cacheKey, startLine);
        }
        return false;
      }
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
