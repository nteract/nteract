/**
 * Split one GFM table row line into raw cell strings, respecting escaped pipes
 * (`\|`) and backtick code spans (`` `a | b` ``). Returns `null` when the line
 * is not a valid GFM table row (missing pipes or a header separator line).
 */
export function splitGfmRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  // Strip one optional leading and trailing unescaped pipe.
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|") && !isEscaped(inner, inner.length - 1)) inner = inner.slice(0, -1);
  if (!inner.length) return null;

  // An unmatched backtick run is text. Index potential closing runs once so
  // looking for a match never rescans the rest of a long row.
  const lastRun = new Map<number, number>();
  for (const run of inner.matchAll(/`+/g)) lastRun.set(run[0].length, run.index);

  const cells: string[] = [];
  let current = "";
  let inCode = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") {
      if (i + 1 < inner.length && inner[i + 1] === "|") {
        // The table layer consumes the pipe escape before inline parsing.
        current += "|";
        i++;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "`") {
      // Outside code, a backslash escapes one backtick, even when another
      // backtick follows it. Inside code, a backslash is literal.
      if (inCode === 0 && isEscaped(inner, i)) {
        current += ch;
        continue;
      }
      let ticks = 1;
      while (i + ticks < inner.length && inner[i + ticks] === "`") ticks++;
      const run = "`".repeat(ticks);
      if (inCode === 0 && (lastRun.get(ticks) ?? -1) > i) inCode = ticks;
      else if (inCode === ticks) inCode = 0;
      current += run;
      i += ticks - 1;
      continue;
    }
    if (ch === "|" && inCode === 0) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  // Reject GFM alignment separator rows (e.g. | --- | :---: | ---: |).
  if (cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  return cells;
}

function isEscaped(text: string, index: number) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}
