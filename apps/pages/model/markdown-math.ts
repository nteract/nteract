import type MarkdownIt from "markdown-it";
type Token = { content: string; map: number[] | null };
interface InlineState {
  env: { commentBody?: boolean };
  src: string;
  pos: number;
  posMax: number;
  push(type: string, tag: string, nesting: number): Token;
}
interface BlockState {
  env: { commentBody?: boolean; scanEquations?: boolean };
  src: string;
  line: number;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  blkIndent: number;
  sCount: number[];
  getLines(start: number, end: number, indent: number, keepLastLF: boolean): string;
  push(type: string, tag: string, nesting: number): Token;
}

// Currency prose that can sit between two `$` signs on one line (e.g.
// `**$1.516B** buildout AV (2025$)`, `$10M–$20M`, `$1.5B's worth`, `($10) and ($x$)`).
// Digits and trailing punctuation classes are disjoint so matching stays linear.
const CURRENCY_SPAN =
  /^\d(?:[,.]?\d)*(?:[KMBTkmbt]|[bBmM]n|mm|MM|%)?(?:['’]s)?(?:[*_~)\]},;:./'’"”]+)?(?:\s+(?:[\p{L}([]|\*\*|~~)|[-–—]$|[()!?;:]$)/u;
const MARKDOWN_BOLD_BOUNDARY = /(?:^|[^\s\\])\*\*(?=\s|\p{P}|$)|(?<=^|\s)\*\*(?=[^\s*])/u;

function isCurrencyOrProseSpan(tex: string): boolean {
  return CURRENCY_SPAN.test(tex) || MARKDOWN_BOLD_BOUNDARY.test(tex);
}

// The explicit GFM code-span form makes otherwise ambiguous TeX (such as
// a literal dollar in a label, or math immediately before a digit) writable.
export function inlineEquation(source: string, start: number, limit: number) {
  if (source[start] !== "$" || start + 1 >= limit) return null;
  let body = start + 1;
  if (source[body] === "`") {
    while (body < limit && source[body] === "`") body++;
    const width = body - start - 1;
    for (let pos = body; pos < limit; ) {
      if (source[pos] === "\n") break;
      if (source[pos] !== "`") {
        pos++;
        continue;
      }
      const run = pos;
      while (pos < limit && source[pos] === "`") pos++;
      if (pos - run === width && pos < limit && source[pos] === "$") {
        let tex = source.slice(body, run);
        if (tex.startsWith(" ") && tex.endsWith(" ")) tex = tex.slice(1, -1);
        return tex.trim() ? { tex, end: pos } : null;
      }
      if (pos - run === width && source[run - 1] === "$") break;
    }
    return null;
  }
  if (/[\s$]/u.test(source[body])) return null;
  // A trailing currency marker on a number (e.g. "(2025$)" or "2025$,")
  // never opens an inline math span.
  if (start > 0 && /[0-9]/.test(source[start - 1]) && /[)\]},;:.!?]/.test(source[body]))
    return null;
  for (let i = body; i < limit; i++) {
    if (source[i] === "\n" || source[i] === "`") break;
    if (source[i] === "\\" && i + 1 < limit && source[i + 1] !== "\n") {
      i++;
      continue;
    }
    if (source[i] === "$") {
      if (/\s/u.test(source[i - 1]) || /[0-9]/.test(source[i + 1] ?? "")) return null;
      const tex = source.slice(body, i);
      if (isCurrencyOrProseSpan(tex)) return null;
      return { tex, end: i };
    }
  }
  return null;
}

export function inlineEquationMarkdown(tex: string, beforeDigit: boolean): string {
  const simple = "$" + tex + "$";
  if (!beforeDigit && inlineEquation(simple, 0, simple.length)?.end === simple.length - 1)
    return simple;
  let width = 1;
  for (const run of tex.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  const fence = "`".repeat(width);
  return "$" + fence + " " + tex + " " + fence + "$";
}

const BARE_TEX_OPEN = /^\\begin\{([A-Za-z][A-Za-z0-9*]*)\}/;
const CODE_FENCE_OPEN = /^`{3,}[^`]*$|^~{3,}/;

export function needsMathCodeFence(tex: string): boolean {
  return (
    !tex.trim() ||
    tex.split("\n").some((line) => {
      const trimmed = line.trim();
      return /^\${2,}$/.test(trimmed) || CODE_FENCE_OPEN.test(trimmed);
    })
  );
}

function blockLine(state: BlockState, n: number): string {
  return state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
}

export function installMathRules(md: MarkdownIt) {
  md.inline.ruler.before("escape", "pages_inline_math", (state: InlineState, silent: boolean) => {
    if (state.env.commentBody) return false;
    const start = state.pos;
    if (state.src[start] !== "$") return false;
    // A double dollar in prose is literal. Consume the whole run so the
    // inline rule never opens on its second character.
    if (state.src[start + 1] === "$") {
      let end = start + 2;
      while (end < state.posMax && state.src[end] === "$") end++;
      if (!silent) state.push("text", "", 0).content = state.src.slice(start, end);
      state.pos = end;
      return true;
    }
    const equation = inlineEquation(state.src, start, state.posMax);
    if (!equation) return false;
    if (!silent) state.push("pages_inline_math", "", 0).content = equation.tex;
    state.pos = equation.end + 1;
    return true;
  });
  md.core.ruler.after(
    "block",
    "pages_math_fences",
    (state: {
      env: { commentBody?: boolean };
      tokens: (Token & { type: string; info: string; markup: string })[];
    }) => {
      if (state.env.commentBody) return;
      for (const token of state.tokens) {
        if (
          token.type === "fence" &&
          token.markup.startsWith("`") &&
          token.info.trim().toLowerCase() === "math"
        ) {
          const tex = token.content.replace(/\n$/, "");
          if (tex === "" || (!tex.includes("\0") && !tex.includes("\r"))) {
            token.type = "pages_display_math";
            token.content = tex;
          }
        }
      }
    },
  );
  md.block.ruler.before(
    "fence",
    "pages_display_math",
    (state: BlockState, start: number, end: number, silent: boolean) => {
      if (state.env.commentBody && !state.env.scanEquations) return false;
      const startPos = state.bMarks[start] + state.tShift[start];
      if (
        state.sCount[start] - state.blkIndent >= 4 ||
        startPos + 1 >= state.eMarks[start] ||
        state.src.charCodeAt(startPos) !== 0x24 ||
        state.src.charCodeAt(startPos + 1) !== 0x24
      )
        return false;
      const first = blockLine(state, start).trimEnd();
      let last = start;
      let tex = first.slice(2);
      if (tex.endsWith("$$")) {
        tex = tex.slice(0, -2);
        if (tex.includes("$$") || first.startsWith("$$$")) return false;
      } else {
        if (tex) return false;
        // markdown-it adjusts line offsets as it enters quotes and list items.
        // Look for the next delimiter in this block's current view of the source.
        for (last = start + 1; last < end; last++) {
          const inner = blockLine(state, last).trimEnd();
          if (!inner) continue;
          if (state.sCount[last] < state.blkIndent || CODE_FENCE_OPEN.test(inner)) return false;
          if (inner === "$$") break;
        }
        if (last === end || last === start + 1) return false;
        tex = state.getLines(start + 1, last, state.blkIndent, false);
      }
      if (!tex.trim()) return false;
      if (silent) return true;
      const token = state.push("pages_display_math", "", 0);
      token.map = [start, last + 1];
      token.content = tex;
      state.line = last + 1;
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] },
  );

  // Jupyter / nteract parity: standalone `\begin{Env}...\end{Env}` blocks and
  // fenced `\[\n...\n\]` blocks import as display math blocks, allowing blank
  // lines inside them (matching `pages_display_math`). Unclosed openers never
  // swallow the rest of the document, and single-line `\[...\]` stays
  // CommonMark escaped brackets (e.g. `\[view: daily\]`).
  md.block.ruler.before(
    "paragraph",
    "pages_jupyter_display_math",
    (state: BlockState, start: number, end: number, silent: boolean) => {
      if (state.env.commentBody || state.sCount[start] - state.blkIndent >= 4) return false;
      const startPos = state.bMarks[start] + state.tShift[start];
      if (startPos >= state.eMarks[start]) return false;
      const firstCode = state.src.charCodeAt(startPos);
      if (firstCode !== 0x5c && firstCode > 0x20 && firstCode < 0x80) return false;
      const firstTrimmed = blockLine(state, start).trim();
      const envMatch = BARE_TEX_OPEN.exec(firstTrimmed);
      const isBracket = !envMatch && firstTrimmed === "\\[";
      if (!envMatch && !isBracket) return false;

      const env = state.env as { jupyterNoCloser?: Map<string, { from: number; limit: number }> };
      const cacheKey = `${isBracket ? "\\[" : envMatch![1]}:${state.blkIndent}:${end}`;
      const failed = env.jupyterNoCloser?.get(cacheKey);
      if (failed && start >= failed.from && start < failed.limit) return false;
      const rememberFailure = (limit: number) => {
        (env.jupyterNoCloser ??= new Map()).set(cacheKey, { from: start, limit });
      };

      let last = start;
      let tex: string | null = null;

      if (isBracket) {
        let found = -1;
        for (let i = start + 1; i < end; i++) {
          const trimmed = blockLine(state, i).trim();
          if (!trimmed) continue;
          if (state.sCount[i] < state.blkIndent || CODE_FENCE_OPEN.test(trimmed)) {
            rememberFailure(i);
            return false;
          }
          if (trimmed === "\\]") {
            if (
              i + 1 < end &&
              blockLine(state, i + 1).trim() &&
              state.sCount[i + 1] >= state.blkIndent
            )
              return false;
            found = i;
            break;
          }
        }
        if (found === -1) {
          rememberFailure(end);
          return false;
        }
        const inner = state.getLines(start + 1, found, state.blkIndent, false);
        if (!inner.trim()) return false;
        tex = inner;
        last = found + 1;
      } else {
        const envName = envMatch![1];
        const opening = `\\begin{${envName}}`;
        const closing = `\\end{${envName}}`;
        const countOccurrences = (text: string, needle: string) => {
          let count = 0;
          for (
            let at = text.indexOf(needle);
            at !== -1;
            at = text.indexOf(needle, at + needle.length)
          )
            count++;
          return count;
        };
        let depth =
          countOccurrences(firstTrimmed, opening) - countOccurrences(firstTrimmed, closing);
        if (
          depth === 0 &&
          firstTrimmed.endsWith(closing) &&
          firstTrimmed.length > opening.length + closing.length
        ) {
          // Reject mixed prose continuing on the next line without a blank break.
          if (
            start + 1 < end &&
            blockLine(state, start + 1).trim() &&
            state.sCount[start + 1] >= state.blkIndent
          )
            return false;
          tex = firstTrimmed;
          last = start + 1;
        } else {
          if (depth <= 0) return false;
          let found = -1;
          for (let i = start + 1; i < end; i++) {
            const trimmed = blockLine(state, i).trim();
            if (!trimmed) continue;
            if (state.sCount[i] < state.blkIndent || CODE_FENCE_OPEN.test(trimmed)) {
              rememberFailure(i);
              return false;
            }
            depth += countOccurrences(trimmed, opening) - countOccurrences(trimmed, closing);
            if (depth <= 0) {
              if (!trimmed.endsWith(closing)) return false;
              // Mixed prose immediately following `\end{...}` keeps the block a paragraph.
              if (
                i + 1 < end &&
                blockLine(state, i + 1).trim() &&
                state.sCount[i + 1] >= state.blkIndent
              )
                return false;
              found = i;
              break;
            }
          }
          if (found === -1) {
            rememberFailure(end);
            return false;
          }
          const raw = state.getLines(start, found + 1, state.blkIndent, false).trim();
          if (raw.length <= opening.length + closing.length) return false;
          tex = raw;
          last = found + 1;
        }
      }

      if (!tex) return false;
      if (silent) return true;
      const token = state.push("pages_display_math", "", 0);
      token.map = [start, last];
      token.content = tex;
      state.line = last;
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] },
  );
}
