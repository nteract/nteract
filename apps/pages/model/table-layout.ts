// Content-driven column sizing for inline Wordgard tables.
//
// Runs identically in the Worker (model/page-preview.ts), Node tests, and the
// browser (viewer/wordgard-tables.ts): a pure character-width estimator runs
// everywhere with zero DOM dependency, and the browser can pass a Canvas 2D
// TextMeasurer (viewer/table-metrics.ts) to refine widths with live font
// metrics.
import type { Leaf, Node } from "wordgard/doc";
import { LineBreak } from "wordgard/types";
import { FootnoteRef } from "./footnote-ref.ts";
import { InlineIcon } from "./icon-nodes.ts";
import { isMentionComponent } from "./component-catalog.ts";
import { InlineComponent, parseComponentParam } from "./component-nodes.ts";
import { InlineMath } from "./math-nodes.ts";
import { Code, Emphasis, PagesHighlight, PagesImage, PagesLink, Strong } from "./wordgard-doc.ts";

export type MeasureStyle = {
  weight: 400 | 600 | 700;
  italic: boolean;
  mono: boolean;
};

export type TextMeasurer = (text: string, style: MeasureStyle) => number;

export type TableColumnRole = "tight" | "compact" | "medium" | "prose";

export type TableColumnLayout = {
  /** Integer column width percentage; columns across a table always sum to 100. */
  widthPct: number;
  /** Minimum readable column width in CSS px (unbreakable token + padding). */
  minPx: number;
  /** Desired unwrapped width in CSS px, clamped by column role. */
  idealPx: number;
  role: TableColumnRole;
  /**
   * Default text alignment when a cell has no explicit Markdown alignment.
   * Scalar numeric columns right-align except first-column bare-integer
   * index/categorical columns (e.g. 1, 2, 3, 4 or years), which stay left.
   */
  defaultAlign?: "right";
};

export type TableLayout = {
  columns: TableColumnLayout[];
  /** Quantized horizontal scroll floor in CSS px (0 when the table fits narrow viewports). */
  minWidthPx: number;
  /** Sum of natural column ideal widths in CSS px. */
  naturalWidthPx: number;
  /** True when the table's natural width benefits from expanding past the prose measure. */
  prefersWide: boolean;
};

export type TableLayoutOptions = {
  measure?: TextMeasurer;
  /** Optional title resolver for bare internal Page/Project links (.wg-chit). */
  resolveLinkTitle?: (href: string) => string | null;
  /** Base table font size in CSS px (matches wordgard-prose.css). */
  fontSizePx?: number;
  /** Prose reading measure in CSS px (matches --prose-max-width). */
  proseWidthPx?: number;
};

/** Default table body font size in CSS px (integer px avoids Firefox Canvas rounding). */
export const TABLE_FONT_SIZE_PX = 15;
/** Default prose column measure in CSS px (1056px document - 96px insets). */
export const TABLE_PROSE_WIDTH_PX = 960;
/** Maximum pixel width for a pinned first column when a table scrolls horizontally. */
export const STICKY_FIRST_COL_MAX_PX = 160;
/** Maximum fraction of the visible scroll viewport a pinned first column may occupy. */
export const STICKY_FIRST_COL_MAX_RATIO = 0.35;
/** Minimum unobstructed scroll viewport (px) that must remain beside a pinned first column. */
export const STICKY_FIRST_COL_MIN_REMAINING_PX = 220;
/** Narrower desktop fit width protected for numeric/currency columns (split window / comments). */
const NUMERIC_FIT_FLOOR_PX = 840;
/** Horizontal padding per cell (12px left + 12px right). */
const CELL_HORIZONTAL_PADDING_PX = 24;
/** Extra horizontal breathing room for numeric/currency columns (subpixel / font variance). */
const NUMERIC_CELL_BUFFER_PX = 8;
/** Narrow viewport threshold below which a table scrolls rather than crushing cells. */
const MOBILE_FIT_FLOOR_PX = 360;
/** Maximum token width that can raise a column's unbreakable minimum floor. */
const MAX_UNBREAKABLE_TOKEN_PX = 196;
/** Maximum .wg-chit width in em units (matches wordgard.css). */
const CHIT_MAX_EM = 32;

// Tables render with `font-variant-numeric: tabular-nums`, so "1" uses the same
// tabular digit advance as "0"–"9" rather than a narrow proportional advance.
const NARROW_CHARS = new Set("ilI!|.,:;`'\"()[]{}tfrj ");
const WIDE_CHARS = new Set("mwMW@%#&");
const CURRENCY_CHARS = new Set("$€£¥₹₩¢");

const PLACEHOLDER_CELL_RE = /^(?:—|–|-|--|n\/a|na|tbd|none|\.{2,3})$/i;
const BARE_INTEGER_CELL_RE = /^\d+$/;
const NUMERIC_CELL_RE =
  /^[+−–-]?\s*(?:(?:(?:US|CA|AU|NZ|HK|SG)?[$€£¥₹₩¢]|(?:USD|EUR|GBP|JPY|CAD|AUD|CHF)\s+)[+−–-]?\s*)?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?|\.\d+)(?:\s?(?:%|pp|bps|x|×|[kKmMbBtT]|bn|mn|ms|s|px|em|rem|KB|MB|GB|TB|KiB|MiB|GiB))?$/;

/**
 * Whether a horizontally scrollable table's first column is compact enough to
 * pin as a sticky index without blocking the scrolled columns.
 */
export function shouldPinFirstColumn(firstColWidth: number, viewportWidth: number): boolean {
  if (!(firstColWidth > 0) || !(viewportWidth > 0)) return false;
  if (firstColWidth > STICKY_FIRST_COL_MAX_PX) return false;
  if (firstColWidth > viewportWidth * STICKY_FIRST_COL_MAX_RATIO) return false;
  return viewportWidth - firstColWidth >= STICKY_FIRST_COL_MIN_REMAINING_PX;
}

/**
 * Pure deterministic single-line text width estimator in CSS px for Inter /
 * system sans at `fontSizePx` (default 15px) with `tabular-nums` digits.
 * Used directly in Worker previews, Node/JSDOM tests, and first paint before
 * Canvas metrics run.
 */
export function estimateTextWidth(
  text: string,
  style: MeasureStyle,
  fontSizePx: number = TABLE_FONT_SIZE_PX,
): number {
  if (!text) return 0;
  if (style.mono) {
    // Inline code in tables inherits table font-size (~0.60em advance per glyph).
    const advance = fontSizePx * 0.6;
    let total = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      total += cp > 0x2e7f ? fontSizePx * 0.95 : advance;
    }
    return total;
  }
  const weightScale = style.weight >= 700 ? 1.07 : style.weight >= 600 ? 1.04 : 1;
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    let factor: number;
    if (cp > 0x2e7f) factor = 1.0;
    else if (NARROW_CHARS.has(ch)) factor = 0.31;
    else if (WIDE_CHARS.has(ch)) factor = 0.82;
    else if (CURRENCY_CHARS.has(ch)) factor = 0.64;
    else if (ch === "−" || ch === "–" || ch === "+") factor = 0.6;
    else if (ch >= "A" && ch <= "Z") factor = 0.68;
    else if (ch >= "0" && ch <= "9") factor = 0.63;
    else factor = 0.53;
    total += factor * fontSizePx * weightScale;
  }
  return total;
}

/** Rough single-line width estimate for an inline TeX equation in CSS px. */
function estimateInlineMathWidth(tex: string, fontSizePx: number): number {
  const cleaned = tex
    .replace(/\\(?:left|right|big|Big|bigl|bigr|displaystyle|textstyle)\b/g, "")
    .replace(/\\frac\s*\{([^}]*)\}\s*\{([^}]*)\}/g, (_, num: string, den: string) =>
      num.length >= den.length ? num : den,
    )
    .replace(/\\[a-zA-Z]+/g, "Ω")
    .replace(/[{}\s]+/g, "");
  return Math.max(fontSizePx * 1.2, Math.min(260, cleaned.length * fontSizePx * 0.58)) + 2;
}

type CellValueKind = "integer" | "numeric" | "placeholder" | "other";

type CellMeasurement = {
  naturalPx: number;
  minTokenPx: number;
  /** Widest token segment with no natural CSS break opportunity (whitespace, `-`, `–`, `—`, `/`). */
  hardTokenPx: number;
  nonEmpty: boolean;
  valueKind: CellValueKind;
};

function classifyCellValue(text: string, hasNonTextInline: boolean): CellValueKind {
  if (hasNonTextInline) return "other";
  const trimmed = text.trim();
  if (!trimmed) return "other";
  if (PLACEHOLDER_CELL_RE.test(trimmed)) return "placeholder";
  if (BARE_INTEGER_CELL_RE.test(trimmed)) return "integer";
  const unwrapped =
    trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1).trim() : trimmed;
  return NUMERIC_CELL_RE.test(unwrapped) ? "numeric" : "other";
}

function isBareInternalLink(cellNodes: readonly Node[]): { href: string } | null {
  if (cellNodes.length !== 1) return null;
  const only = cellNodes[0];
  if (!only.isText) return null;
  const link = only.mark(PagesLink) as { href?: unknown } | undefined;
  if (!link || typeof link.href !== "string") return null;
  const text = String((only as Leaf).param ?? "").trim();
  if (!text || text !== link.href.trim()) return null;
  if (!/\/(?:p|project)\/[^/?#]+/.test(link.href)) return null;
  return { href: link.href };
}

function isInternalPageLink(href: string): boolean {
  return /\/(?:p|project)\/[^/?#]+/.test(href);
}

function hasMark(node: Node, type: unknown): boolean {
  return node.marks.some((mark) => mark.type === type);
}

/** Measure a single table cell's natural single-line width and longest unbreakable token. */
function measureCell(
  cell: Node,
  isHeader: boolean,
  measure: TextMeasurer,
  fontSizePx: number,
  resolveLinkTitle?: (href: string) => string | null,
): CellMeasurement {
  if (!cell.isPlot || cell.content.length === 0) {
    return { naturalPx: 0, minTokenPx: 0, hardTokenPx: 0, nonEmpty: false, valueKind: "other" };
  }

  // Bare Page/Project links render as single-line .wg-chit pills capped at 32em.
  const bare = isBareInternalLink(cell.content);
  if (bare) {
    const title = resolveLinkTitle?.(bare.href) ?? bare.href.split("/").at(-1) ?? bare.href;
    const textW = measure(title, {
      weight: isHeader ? 600 : 400,
      italic: false,
      mono: false,
    });
    const chitW = Math.min(CHIT_MAX_EM * fontSizePx, textW + fontSizePx * 1.95);
    const tokenW = Math.min(MAX_UNBREAKABLE_TOKEN_PX, chitW);
    return {
      naturalPx: chitW,
      minTokenPx: tokenW,
      hardTokenPx: tokenW,
      nonEmpty: true,
      valueKind: "other",
    };
  }

  let maxLinePx = 0;
  let currentLinePx = 0;
  let maxTokenPx = 0;
  let currentTokenPx = 0;
  let maxHardTokenPx = 0;
  let currentHardTokenPx = 0;
  let nonEmpty = false;
  let hasSingleHighlightOnly = true;
  let highlightCount = 0;
  let plainText = "";
  let hasNonTextInline = false;

  const commitHardToken = () => {
    if (currentHardTokenPx > maxHardTokenPx) maxHardTokenPx = currentHardTokenPx;
    currentHardTokenPx = 0;
  };
  const commitToken = () => {
    if (currentTokenPx > maxTokenPx) maxTokenPx = currentTokenPx;
    currentTokenPx = 0;
    commitHardToken();
  };
  const commitLine = () => {
    commitToken();
    if (currentLinePx > maxLinePx) maxLinePx = currentLinePx;
    currentLinePx = 0;
  };

  const count = cell.content.length;
  for (let i = 0; i < count; i++) {
    const child = cell.content[i];
    if (child.isText) {
      const text = String((child as Leaf).param ?? "");
      plainText += text;
      if (text.trim().length > 0) nonEmpty = true;
      const isStrong = hasMark(child, Strong.type);
      const isItalic = hasMark(child, Emphasis.type);
      const isCode = hasMark(child, Code.type);
      const isHighlight = hasMark(child, PagesHighlight);
      const link = child.mark(PagesLink) as { href?: unknown } | undefined;

      if (text.trim().length > 0) {
        if (isHighlight) highlightCount++;
        else hasSingleHighlightOnly = false;
      }

      const style: MeasureStyle = {
        weight: isStrong ? 700 : isHeader ? 600 : 400,
        italic: isItalic,
        mono: isCode,
      };
      const parts = text.split(/(\s+)/);
      for (const part of parts) {
        if (!part) continue;
        const w = measure(part, style);
        currentLinePx += w;
        if (/^\s+$/.test(part)) {
          commitToken();
        } else {
          currentTokenPx += w;
          const segments = part.split(/(?<=[-–—/])/);
          for (const seg of segments) {
            if (!seg) continue;
            currentHardTokenPx += measure(seg, style);
            if (/[-–—/]$/.test(seg)) commitHardToken();
          }
        }
      }

      // Internal non-bare links render a trailing 1.01em glyph via ::after on
      // the last run of the link.
      if (link && typeof link.href === "string" && isInternalPageLink(link.href)) {
        const next = cell.content[i + 1];
        const nextLink = next?.isText
          ? (next.mark(PagesLink) as { href?: unknown } | undefined)
          : undefined;
        if (nextLink?.href !== link.href) {
          const glyph = fontSizePx * 1.01;
          currentLinePx += glyph;
          currentTokenPx += glyph;
          currentHardTokenPx += glyph;
        }
      }
      continue;
    }

    hasSingleHighlightOnly = false;
    if (child.type === LineBreak.type) {
      hasNonTextInline = true;
      commitLine();
    } else if (child.type === InlineIcon) {
      hasNonTextInline = true;
      nonEmpty = true;
      const iconW = fontSizePx + (i < count - 1 ? fontSizePx * 0.2 : 0);
      currentLinePx += iconW;
      currentTokenPx += iconW;
      currentHardTokenPx += iconW;
    } else if (child.type === InlineComponent) {
      // A sparkline's drawn width (wordgard.css); a figure is a short number.
      hasNonTextInline = true;
      nonEmpty = true;
      const parsed = parseComponentParam((child as Leaf).param);
      const name = parsed?.name;
      const badgeWidth =
        name === "Badge" && parsed?.attrs.text
          ? Math.min(12, Math.max(3.5, parsed.attrs.text.length * 0.58 + 1.4))
          : 5.5;
      const componentW =
        fontSizePx *
        (name === "Sparkline"
          ? 5.2
          : name === "Badge"
            ? badgeWidth
            : name && isMentionComponent(name)
              ? 7
              : 3);
      currentLinePx += componentW;
      currentTokenPx += componentW;
      currentHardTokenPx += componentW;
    } else if (child.type === InlineMath) {
      hasNonTextInline = true;
      nonEmpty = true;
      const tex = String((child as Leaf).param ?? "");
      const mathW = estimateInlineMathWidth(tex, fontSizePx);
      currentLinePx += mathW;
      const boundedMath = Math.min(MAX_UNBREAKABLE_TOKEN_PX, mathW);
      currentTokenPx += boundedMath;
      currentHardTokenPx += boundedMath;
    } else if (child.type === FootnoteRef) {
      nonEmpty = true;
      currentLinePx += 16;
      currentTokenPx += 16;
      currentHardTokenPx += 16;
    } else if (child.type === PagesImage) {
      hasNonTextInline = true;
      nonEmpty = true;
      currentLinePx += 120;
      currentTokenPx += 120;
      currentHardTokenPx += 120;
    } else if (child.isPlot) {
      // Defensive recursion if an unexpected inline plot appears.
      hasNonTextInline = true;
      const nested = measureCell(child, isHeader, measure, fontSizePx, resolveLinkTitle);
      if (nested.nonEmpty) nonEmpty = true;
      currentLinePx += nested.naturalPx;
      currentTokenPx += nested.minTokenPx;
      currentHardTokenPx += nested.hardTokenPx;
    }
  }
  commitLine();

  // Short status badges like `<mark>Merged (3 PRs)</mark>` read best on one
  // line when the entire cell is a compact highlighted label; longer multi-word
  // highlight pills still wrap cleanly between words.
  if (hasSingleHighlightOnly && highlightCount > 0 && maxLinePx <= 148) {
    maxLinePx += 8;
    const bounded = Math.min(MAX_UNBREAKABLE_TOKEN_PX, maxLinePx);
    maxTokenPx = Math.max(maxTokenPx, bounded);
    maxHardTokenPx = Math.max(maxHardTokenPx, bounded);
  }

  return {
    naturalPx: maxLinePx,
    minTokenPx: Math.min(MAX_UNBREAKABLE_TOKEN_PX, maxTokenPx),
    hardTokenPx: Math.min(MAX_UNBREAKABLE_TOKEN_PX, maxHardTokenPx),
    nonEmpty,
    valueKind: classifyCellValue(plainText, hasNonTextInline),
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

/** Upper-tail percentile: keeps the exact max on small tables (n <= 10 at p = 0.9) while dropping single outliers on larger tables. */
function upperPercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(sorted.length - 1, Math.ceil((sorted.length - 1) * p));
  return sorted[idx];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
/**
 * Quantize floating percentages to integers that sum to 100 using the largest-
 * remainder method, respecting per-column minimum percentage floors. Columns
 * flagged in `strictCeil` round their floor up with `Math.ceil` (when feasible
 * within 100%) so unbreakable numeric/currency and short-column tokens never
 * lose pixels to integer truncation.
 */
function quantizePercentages(
  raw: readonly number[],
  minPcts: readonly number[],
  strictCeil: readonly boolean[],
): number[] {
  const n = raw.length;
  if (n === 0) return [];
  if (n === 1) return [100];

  // If per-column floors exceed 100%, scale them down proportionally so every
  // column still receives at least 1% and the floors remain feasible.
  const floorSum = minPcts.reduce((sum, v) => sum + v, 0);
  const floorsRequired =
    floorSum > 100
      ? minPcts.map((v) => Math.max(1, (v / floorSum) * 100))
      : minPcts.map((v) => Math.max(1, v));

  // Round strictCeil floors up when feasible; if rounding all of them up
  // pushes the sum past 100, drop ceils with the smallest fractional parts
  // first instead of discarding every column's ceil.
  const intFloors = floorsRequired.map((v, i) =>
    Math.max(1, strictCeil[i] ? Math.ceil(v) : Math.floor(v)),
  );
  let floorExcess = intFloors.reduce((sum, v) => sum + v, 0) - 100;
  if (floorExcess > 0) {
    const ceiled = floorsRequired
      .map((v, i) => ({ i, frac: v - Math.floor(v), raised: intFloors[i] > Math.floor(v) }))
      .filter((entry) => entry.raised)
      .sort((a, b) => a.frac - b.frac || b.i - a.i);
    for (const entry of ceiled) {
      if (floorExcess <= 0) break;
      intFloors[entry.i] -= 1;
      floorExcess -= 1;
    }
    for (let i = n - 1; floorExcess > 0 && i >= 0; i--) {
      while (floorExcess > 0 && intFloors[i] > 1) {
        intFloors[i] -= 1;
        floorExcess -= 1;
      }
    }
  }

  const total = raw.reduce((sum, v) => sum + v, 0);
  const normalized = total > 0 ? raw.map((v) => (v / total) * 100) : raw.map(() => 100 / n);

  const clamped = normalized.slice();
  const locked = Array.from({ length: n }, () => false);
  for (;;) {
    let lockedSum = 0;
    let freeSum = 0;
    let changed = false;
    for (let i = 0; i < n; i++) {
      if (locked[i]) lockedSum += clamped[i];
      else freeSum += clamped[i];
    }
    const freeBudget = Math.max(0, 100 - lockedSum);
    for (let i = 0; i < n; i++) {
      if (locked[i]) continue;
      const scaled = freeSum > 0 ? (clamped[i] / freeSum) * freeBudget : freeBudget / n;
      if (scaled < intFloors[i]) {
        clamped[i] = intFloors[i];
        locked[i] = true;
        changed = true;
      } else {
        clamped[i] = scaled;
      }
    }
    if (!changed) break;
  }

  const ints = clamped.map((v, i) => Math.max(intFloors[i], Math.floor(v)));
  let remainder = 100 - ints.reduce((sum, v) => sum + v, 0);
  const order = clamped
    .map((v, index) => ({ index, frac: v - ints[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (let i = 0; remainder > 0 && i < order.length; i++, remainder--) {
    ints[order[i].index] += 1;
  }
  while (remainder < 0) {
    let shrunk = false;
    for (let i = order.length - 1; remainder < 0 && i >= 0; i--) {
      if (ints[order[i].index] > intFloors[order[i].index]) {
        ints[order[i].index] -= 1;
        remainder += 1;
        shrunk = true;
      }
    }
    if (!shrunk) break;
  }
  return ints;
}

/**
 * Compute proportional column layout, scroll floor, and breakout affinity for
 * a Wordgard `Table` node.
 */
export function computeTableLayout(table: Node, options: TableLayoutOptions = {}): TableLayout {
  const fontSizePx = options.fontSizePx ?? TABLE_FONT_SIZE_PX;
  const proseWidthPx = options.proseWidthPx ?? TABLE_PROSE_WIDTH_PX;
  const measure: TextMeasurer =
    options.measure ?? ((text, style) => estimateTextWidth(text, style, fontSizePx));

  if (!table.isPlot || table.content.length === 0) {
    return { columns: [], minWidthPx: 0, naturalWidthPx: 0, prefersWide: false };
  }

  let colCount = 0;
  const rows: Node[] = [];
  for (const row of table.content) {
    if (!row.isPlot) continue;
    rows.push(row);
    if (row.content.length > colCount) colCount = row.content.length;
  }
  if (colCount === 0) {
    return { columns: [], minWidthPx: 0, naturalWidthPx: 0, prefersWide: false };
  }
  if (colCount === 1) {
    return {
      columns: [{ widthPct: 100, minPx: 120, idealPx: proseWidthPx, role: "prose" }],
      minWidthPx: 0,
      naturalWidthPx: proseWidthPx,
      prefersWide: false,
    };
  }

  const headerWidths = Array.from({ length: colCount }, () => 0);
  const headerMinTokens = Array.from({ length: colCount }, () => 0);
  const bodyWidths: number[][] = Array.from({ length: colCount }, () => []);
  const bodyMinTokens: number[][] = Array.from({ length: colCount }, () => []);
  const bodyHardTokens: number[][] = Array.from({ length: colCount }, () => []);
  const numericCounts = Array.from({ length: colCount }, () => 0);
  const bareIntegerCounts = Array.from({ length: colCount }, () => 0);
  const placeholderCounts = Array.from({ length: colCount }, () => 0);

  rows.forEach((row, rowIndex) => {
    const isHeader = rowIndex === 0;
    const cells = row.isPlot ? row.content : [];
    for (let c = 0; c < cells.length; c++) {
      const measured = measureCell(
        cells[c],
        isHeader,
        measure,
        fontSizePx,
        options.resolveLinkTitle,
      );
      if (isHeader) {
        headerWidths[c] = measured.naturalPx;
        headerMinTokens[c] = measured.minTokenPx;
      } else if (measured.nonEmpty) {
        bodyWidths[c].push(measured.naturalPx);
        bodyMinTokens[c].push(measured.minTokenPx);
        bodyHardTokens[c].push(measured.hardTokenPx);
        if (measured.valueKind === "integer") {
          numericCounts[c]++;
          bareIntegerCounts[c]++;
        } else if (measured.valueKind === "numeric") {
          numericCounts[c]++;
        } else if (measured.valueKind === "placeholder") {
          placeholderCounts[c]++;
        }
      }
    }
  });

  const columns: TableColumnLayout[] = [];
  const isNumericColumn: boolean[] = [];
  const hasHardTokenFloor: boolean[] = [];
  for (let c = 0; c < colCount; c++) {
    const widths = bodyWidths[c].slice().sort((a, b) => a - b);
    const tokens = bodyMinTokens[c].slice().sort((a, b) => a - b);
    const hardTokens = bodyHardTokens[c].slice().sort((a, b) => a - b);
    const maxBody = widths.at(-1) ?? 0;
    const meanBody = widths.length > 0 ? widths.reduce((sum, w) => sum + w, 0) / widths.length : 0;
    const p75Body = widths.length <= 3 ? maxBody : percentile(widths, 0.75);
    const p90Token = upperPercentile(tokens, 0.9);
    const p90HardToken = upperPercentile(hardTokens, 0.9);

    const headerNeed = headerWidths[c] + CELL_HORIZONTAL_PADDING_PX;
    const maxNeed = Math.max(headerNeed, maxBody + CELL_HORIZONTAL_PADDING_PX);
    const p75Need = Math.max(headerNeed, p75Body + CELL_HORIZONTAL_PADDING_PX);
    const meanNeed = Math.max(headerNeed, meanBody + CELL_HORIZONTAL_PADDING_PX);
    // Keep short single-word headers like "Priority" and "Owner" on one line,
    // and ensure unbreakable tokens like `nteract/nteract` or `(cloud#14600)`
    // stay intact at both prose width and the mobile scroll floor.
    const shortHeaderFloor =
      headerWidths[c] <= 108 ? headerNeed + 4 : headerMinTokens[c] + CELL_HORIZONTAL_PADDING_PX;
    const tokenFloor = Math.max(shortHeaderFloor, p90Token + CELL_HORIZONTAL_PADDING_PX + 4);
    const hardTokenFloor = Math.max(
      shortHeaderFloor,
      p90HardToken + CELL_HORIZONTAL_PADDING_PX + 4,
    );

    // Predominantly scalar numeric/currency columns (allowing dash/N/A
    // placeholders) always preserve their widest value on one line while
    // allowing adjacent prose columns (and long multi-word headers) to wrap.
    const isNumeric =
      widths.length > 0 &&
      numericCounts[c] >= 1 &&
      (numericCounts[c] + placeholderCounts[c]) / widths.length >= 0.75 &&
      maxBody <= 220;
    isNumericColumn.push(isNumeric);
    // A first column of solo unsigned integers (1, 2, 3, 4; IDs; years) acts
    // as a row label/index rather than a right-aligned quantity, so it stays
    // left-aligned unless the author explicitly aligns it in Markdown.
    const isFirstColBareInteger = c === 0 && bareIntegerCounts[c] === numericCounts[c];
    const defaultAlign = isNumeric && !isFirstColBareInteger ? ("right" as const) : undefined;

    let role: TableColumnRole;
    let idealPx: number;
    let minPx: number;
    let tokenDrivenFloor = false;

    if (isNumeric) {
      const numericFloor = Math.min(
        MAX_UNBREAKABLE_TOKEN_PX + CELL_HORIZONTAL_PADDING_PX,
        maxBody + CELL_HORIZONTAL_PADDING_PX + NUMERIC_CELL_BUFFER_PX,
      );
      const effectiveHeader =
        headerNeed <= 160
          ? headerNeed + 6
          : Math.min(200, Math.max(shortHeaderFloor, headerNeed * 0.62));
      minPx = clamp(Math.max(shortHeaderFloor, tokenFloor, numericFloor), 68, 220);
      idealPx = clamp(Math.max(effectiveHeader, numericFloor + 8), minPx, 220);
      role = idealPx <= 148 ? "tight" : "compact";
    } else if (maxNeed <= 140) {
      role = "tight";
      idealPx = clamp(maxNeed + 6, 68, 148);
      minPx = clamp(Math.max(shortHeaderFloor, tokenFloor), 64, idealPx);
    } else if (p75Need <= 220) {
      role = "compact";
      idealPx = clamp(p75Need + 8, Math.max(96, tokenFloor), 240);
      minPx = clamp(tokenFloor, 88, Math.min(196, idealPx));
    } else if (p75Need <= 340) {
      role = "medium";
      idealPx = clamp(p75Need, Math.max(148, tokenFloor), 310);
      minPx = clamp(Math.max(116, tokenFloor), 116, Math.min(200, idealPx));
    } else {
      role = "prose";
      // Blend typical (p75) and sustained (mean) demand; keep moderate prose
      // linear up to 560px and scale sublinearly above it (sqrt minimizes
      // wrapped row height) instead of clipping all long columns to one cap.
      const proseDemand = p75Need * 0.6 + meanNeed * 0.4;
      const scaledProse =
        proseDemand <= 560 ? proseDemand : 560 + 20 * Math.sqrt(proseDemand - 560);
      idealPx = clamp(scaledProse, Math.max(240, hardTokenFloor), 1400);
      // Prose columns break cleanly after hyphens/slashes, so only truly
      // unbreakable tokens (like underscores/CamelCase identifiers) raise
      // their floor and never starve adjacent columns.
      const proseSoftMin = colCount <= 4 ? 150 : 128;
      tokenDrivenFloor = hardTokenFloor > proseSoftMin;
      minPx = clamp(Math.max(proseSoftMin, hardTokenFloor), 128, 224);
    }
    hasHardTokenFloor.push(tokenDrivenFloor);

    columns.push({
      widthPct: 0,
      minPx: Math.round(minPx),
      idealPx: Math.round(idealPx),
      role,
      ...(defaultAlign && { defaultAlign }),
    });
  }

  const naturalWidthPx = columns.reduce((sum, col) => sum + col.idealPx, 0);
  const rawMinWidth = columns.reduce((sum, col) => sum + col.minPx, 0);

  const roleBoost = (col: TableColumnLayout, index: number) =>
    isNumericColumn[index]
      ? 0.25
      : col.role === "prose"
        ? 3
        : col.role === "medium"
          ? 2
          : col.role === "compact"
            ? 1
            : 0.25;
  const totalBoost =
    naturalWidthPx < proseWidthPx
      ? columns.reduce((sum, col, index) => sum + roleBoost(col, index), 0)
      : 0;

  // When a table is narrower than the prose column, give surplus room to prose
  // and medium columns rather than inflating tight/numeric columns.
  const weights = columns.map((col, index) => {
    if (naturalWidthPx < proseWidthPx) {
      const surplus = proseWidthPx - naturalWidthPx;
      return col.idealPx + (surplus * roleBoost(col, index)) / totalBoost;
    }
    return col.role === "prose" ? col.idealPx * 1.15 : col.idealPx;
  });

  // Per-column percentage floors guarantee every column keeps at least its
  // unbreakable minPx inside the prose measure (and numeric columns keep theirs
  // even when desktop fit width narrows slightly for split panes or comments).
  const floorBase = Math.max(proseWidthPx, rawMinWidth);
  const numericFloorBase = Math.max(rawMinWidth, Math.min(proseWidthPx, NUMERIC_FIT_FLOOR_PX));
  const baseMinPct = colCount <= 10 ? 5 : 3;
  const colMinPcts = columns.map((col, index) =>
    Math.max(
      baseMinPct,
      (col.minPx / (isNumericColumn[index] ? numericFloorBase : floorBase)) * 100,
    ),
  );
  const strictCeil = columns.map(
    (col, index) =>
      isNumericColumn[index] ||
      hasHardTokenFloor[index] ||
      col.role === "tight" ||
      col.role === "compact" ||
      col.role === "medium",
  );
  const quantized = quantizePercentages(weights, colMinPcts, strictCeil);
  for (let c = 0; c < colCount; c++) {
    columns[c].widthPct = quantized[c];
  }

  // Ensure the mobile horizontal scroll floor gives every column >= minPx while
  // letting up-to-6-column tables fit inside the prose measure (e.g. when the
  // Comments rail is docked or the user toggles Fit) without triggering h-scroll.
  const pctSafeMinWidth = columns.reduce(
    (max, col) => Math.max(max, Math.ceil((col.minPx * 100) / col.widthPct)),
    rawMinWidth,
  );
  const maxScrollFloor = colCount <= 6 ? proseWidthPx : Math.min(1280, colCount * 160);
  const effectiveMinWidth = Math.min(maxScrollFloor, pctSafeMinWidth);
  // Quantize scroll floor to 16px steps (floor at maxScrollFloor so prose fits).
  const minWidthPx =
    effectiveMinWidth <= MOBILE_FIT_FLOOR_PX
      ? 0
      : Math.min(maxScrollFloor, Math.ceil(effectiveMinWidth / 16) * 16);
  const prefersWide = colCount >= 4 && naturalWidthPx > proseWidthPx;

  return {
    columns,
    minWidthPx,
    naturalWidthPx: Math.round(naturalWidthPx),
    prefersWide,
  };
}
