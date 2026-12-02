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
  for (let i = body; i < limit; i++) {
    if (source[i] === "\n" || source[i] === "`") break;
    if (source[i] === "\\" && i + 1 < limit && source[i + 1] !== "\n") {
      i++;
      continue;
    }
    if (source[i] === "$") {
      if (/\s/u.test(source[i - 1]) || /[0-9]/.test(source[i + 1] ?? "")) return null;
      const tex = source.slice(body, i);
      if (/^\d[\d,.]*(?:\s+[(a-zA-Z]|[-–—]$|[()!?;:]$)/.test(tex)) return null;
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
          token.info.trim() === "math" &&
          token.content.trim()
        ) {
          token.type = "pages_display_math";
          token.content = token.content.replace(/\n$/, "");
        }
      }
    },
  );
  md.block.ruler.before(
    "fence",
    "pages_display_math",
    (state: BlockState, start: number, end: number, silent: boolean) => {
      if (state.env.commentBody && !state.env.scanEquations) return false;
      const line = (n: number) =>
        state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]).trimEnd();
      const first = line(start);
      if (!first.startsWith("$$") || state.sCount[start] - state.blkIndent >= 4) return false;
      let last = start;
      let tex = first.slice(2);
      if (tex.endsWith("$$")) {
        tex = tex.slice(0, -2);
        if (tex.includes("$$") || first.startsWith("$$$")) return false;
      } else {
        if (tex) return false;
        for (
          last++;
          last < end && line(last) && line(last) !== "$$" && state.sCount[last] >= state.blkIndent;
          last++
        ) {}
        if (last >= end || line(last) !== "$$" || state.sCount[last] < state.blkIndent)
          return false;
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
}
