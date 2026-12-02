// Render-time display LaTeX preparation for KaTeX `output: "mathml"`.
//
// KaTeX emits top-level `\\` / `\newline` as `<mspace linebreak="newline">`,
// which MathML Core ignores. Wrapping equations that contain a top-level line
// break in `\begin{gathered}...\end{gathered}` produces an `<mtable>` that
// renders across lines in every browser without mutating stored LaTeX.

/** Permissive strict mode matching nteract desktop/cloud (`src/lib/katex-options.ts`). */
export const KATEX_STRICT = "ignore" as const;

const CONTROL_WORD = /\\[A-Za-z@]+/y;

function indexAfterNewline(tex: string, from: number): number {
  const nl = tex.indexOf("\n", from);
  return nl === -1 ? tex.length : nl + 1;
}

function skipBraceGroup(tex: string, start: number): { end: number; matched: boolean } {
  let i = start;
  while (i < tex.length && (tex[i] === " " || tex[i] === "\t")) i++;
  if (tex[i] !== "{") return { end: start, matched: false };
  const close = tex.indexOf("}", i + 1);
  if (close === -1) return { end: start, matched: false };
  return { end: close + 1, matched: true };
}

function scanTopLevelBreaks(tex: string): {
  hasBreak: boolean;
  starOffsets: number[];
} {
  let depth = 0;
  let env = 0;
  let hasBreak = false;
  const starOffsets: number[] = [];

  for (let i = 0; i < tex.length; ) {
    const ch = tex[i];
    if (ch === "%") {
      i = indexAfterNewline(tex, i + 1);
      continue;
    }
    if (ch === "\\") {
      if (tex[i + 1] === "\\") {
        if (depth === 0 && env === 0) {
          hasBreak = true;
          if (tex[i + 2] === "*") {
            starOffsets.push(i + 2);
            i += 3;
            continue;
          }
        }
        i += 2;
        continue;
      }
      CONTROL_WORD.lastIndex = i;
      const wordMatch = CONTROL_WORD.exec(tex);
      if (wordMatch) {
        const word = wordMatch[0];
        const afterWord = i + word.length;
        if (word === "\\verb") {
          let j = afterWord;
          if (tex[j] === "*") j++;
          const delim = tex[j];
          if (!delim || delim === "\n") {
            i = j;
            continue;
          }
          const eol = tex.indexOf("\n", j + 1);
          const limit = eol === -1 ? tex.length : eol;
          const close = tex.indexOf(delim, j + 1);
          i = close !== -1 && close < limit ? close + 1 : indexAfterNewline(tex, j + 1);
          continue;
        }
        if (word === "\\begin") {
          const group = skipBraceGroup(tex, afterWord);
          if (group.matched) env++;
          i = group.end;
          continue;
        }
        if (word === "\\end") {
          const group = skipBraceGroup(tex, afterWord);
          if (group.matched) env = Math.max(0, env - 1);
          i = group.end;
          continue;
        }
        if (word === "\\newline" && depth === 0 && env === 0) {
          hasBreak = true;
        }
        i = afterWord;
        continue;
      }
      // Control symbol (\{, \}, \%, \$, \&, etc.)
      i += Math.min(2, tex.length - i);
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    i++;
  }

  return { hasBreak, starOffsets };
}

/**
 * Prepare a display LaTeX string for KaTeX MathML rendering.
 *
 * When the source contains a top-level `\\`, `\\*`, or `\newline` outside
 * braces, environments, `%` comments, and `\verb`, wraps it in a `gathered`
 * environment (normalizing top-level `\\*` to `\\` because KaTeX renders the
 * `*` as a stray asterisk). Returns `tex` unchanged otherwise.
 */
export function prepareDisplayTex(tex: string): string {
  const { hasBreak, starOffsets } = scanTopLevelBreaks(tex);
  if (!hasBreak) return tex;

  let body = tex;
  if (starOffsets.length) {
    let out = "";
    let cursor = 0;
    for (const offset of starOffsets) {
      out += tex.slice(cursor, offset);
      cursor = offset + 1;
    }
    out += tex.slice(cursor);
    body = out;
  }

  return `\\begin{gathered}\n${body}\n\\end{gathered}`;
}
