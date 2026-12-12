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
  /** Quantized integer percentage (all columns sum to 100). */
  widthPct: number;
  /** Readable minimum pixel floor for this column. */
  minPx: number;
  /** Natural target pixel width before fitting into a container. */
  idealPx: number;
  role: TableColumnRole;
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
/** Horizontal padding per cell (12px left + 12px right). */
const CELL_HORIZONTAL_PADDING_PX = 24;
/** Narrow viewport threshold below which a table scrolls rather than crushing cells. */
const MOBILE_FIT_FLOOR_PX = 360;
/** Maximum token width that can raise a column's unbreakable minimum floor. */
const MAX_UNBREAKABLE_TOKEN_PX = 196;
/** Maximum .wg-chit width in em units (matches wordgard.css). */
const CHIT_MAX_EM = 32;

const NARROW_CHARS = new Set("ilI1!|.,:;`'\"()[]{}tfrj ");
const WIDE_CHARS = new Set("mwMW@%#&");

/**
 * Pure deterministic single-line text width estimator in CSS px for Inter /
 * system sans at `fontSizePx` (default 15px). Used directly in Worker previews,
 * Node/JSDOM tests, and first paint before Canvas metrics run.
 */
export function estimateTextWidth(
  text: string,
  style: MeasureStyle,
  fontSizePx: number = TABLE_FONT_SIZE_PX,
): number {
  if (!text) return 0;
  if (style.mono) {
    // Inline code renders at ~0.9em monospace (~0.60em advance per glyph).
    const advance = fontSizePx * 0.9 * 0.6;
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
    else if (ch >= "A" && ch <= "Z") factor = 0.68;
    else if (ch >= "0" && ch <= "9") factor = 0.58;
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

type CellMeasurement = {
  naturalPx: number;
  minTokenPx: number;
  nonEmpty: boolean;
};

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
    return { naturalPx: 0, minTokenPx: 0, nonEmpty: false };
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
    return {
      naturalPx: chitW,
      minTokenPx: Math.min(MAX_UNBREAKABLE_TOKEN_PX, chitW),
      nonEmpty: true,
    };
  }

  let maxLinePx = 0;
  let currentLinePx = 0;
  let maxTokenPx = 0;
  let currentTokenPx = 0;
  let nonEmpty = false;
  let hasSingleHighlightOnly = true;
  let highlightCount = 0;

  const commitToken = () => {
    if (currentTokenPx > maxTokenPx) maxTokenPx = currentTokenPx;
    currentTokenPx = 0;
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
      const codePad = isCode ? 6 : 0;
      const parts = text.split(/(\s+)/);
      for (const part of parts) {
        if (!part) continue;
        const w = measure(part, style);
        currentLinePx += w;
        if (/^\s+$/.test(part)) {
          commitToken();
        } else {
          currentTokenPx += w;
        }
      }
      currentLinePx += codePad;
      if (currentTokenPx > 0) currentTokenPx += codePad;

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
        }
      }
      continue;
    }

    hasSingleHighlightOnly = false;
    if (child.type === LineBreak.type) {
      commitLine();
    } else if (child.type === InlineIcon) {
      nonEmpty = true;
      const iconW = fontSizePx + (i < count - 1 ? fontSizePx * 0.2 : 0);
      currentLinePx += iconW;
      currentTokenPx += iconW;
    } else if (child.type === InlineMath) {
      nonEmpty = true;
      const tex = String((child as Leaf).param ?? "");
      const mathW = estimateInlineMathWidth(tex, fontSizePx);
      currentLinePx += mathW;
      currentTokenPx += Math.min(MAX_UNBREAKABLE_TOKEN_PX, mathW);
    } else if (child.type === FootnoteRef) {
      nonEmpty = true;
      currentLinePx += 16;
      currentTokenPx += 16;
    } else if (child.type === PagesImage) {
      nonEmpty = true;
      currentLinePx += 120;
      currentTokenPx += 120;
    } else if (child.isPlot) {
      // Defensive recursion if an unexpected inline plot appears.
      const nested = measureCell(child, isHeader, measure, fontSizePx, resolveLinkTitle);
      if (nested.nonEmpty) nonEmpty = true;
      currentLinePx += nested.naturalPx;
      currentTokenPx += nested.minTokenPx;
    }
  }
  commitLine();

  // Status badges like `<mark>Pin PR open (cloud#14600)</mark>` read best on
  // one line when the entire cell is a short highlighted label.
  if (hasSingleHighlightOnly && highlightCount > 0 && maxLinePx <= 210) {
    maxLinePx += 8;
    maxTokenPx = Math.max(maxTokenPx, Math.min(MAX_UNBREAKABLE_TOKEN_PX, maxLinePx));
  }

  return {
    naturalPx: maxLinePx,
    minTokenPx: Math.min(MAX_UNBREAKABLE_TOKEN_PX, maxTokenPx),
    nonEmpty,
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
/**
 * Quantize floating percentages to integers that sum to 100 using the largest-
 * remainder method, respecting per-column minimum percentage floors.
 */
function quantizePercentages(raw: readonly number[], minPcts: readonly number[]): number[] {
  const n = raw.length;
  if (n === 0) return [];
  if (n === 1) return [100];

  // If per-column floors exceed 100%, scale them down proportionally so every
  // column still receives at least 1% and the floors remain feasible.
  const floorSum = minPcts.reduce((sum, v) => sum + v, 0);
  const floorsRequired =
    floorSum > 96
      ? minPcts.map((v) => Math.max(1, (v / floorSum) * 96))
      : minPcts.map((v) => Math.max(1, v));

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
      if (scaled < floorsRequired[i]) {
        clamped[i] = floorsRequired[i];
        locked[i] = true;
        changed = true;
      } else {
        clamped[i] = scaled;
      }
    }
    if (!changed) break;
  }

  const intFloors = floorsRequired.map((v) => Math.max(1, Math.floor(v)));
  const ints = clamped.map((v, i) => Math.max(intFloors[i], Math.floor(v)));
  let remainder = 100 - ints.reduce((sum, v) => sum + v, 0);
  const order = clamped
    .map((v, index) => ({ index, frac: v - ints[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (let i = 0; remainder > 0 && i < order.length; i++, remainder--) {
    ints[order[i].index] += 1;
  }
  for (let i = order.length - 1; remainder < 0 && i >= 0; i--) {
    if (ints[order[i].index] > intFloors[order[i].index]) {
      ints[order[i].index] -= 1;
      remainder += 1;
    }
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
      }
    }
  });

  const columns: TableColumnLayout[] = [];
  for (let c = 0; c < colCount; c++) {
    const widths = bodyWidths[c].slice().sort((a, b) => a - b);
    const tokens = bodyMinTokens[c].slice().sort((a, b) => a - b);
    const maxBody = widths.at(-1) ?? 0;
    const p75Body = widths.length <= 3 ? maxBody : percentile(widths, 0.75);
    const p90Token = percentile(tokens, 0.9);

    const headerNeed = headerWidths[c] + CELL_HORIZONTAL_PADDING_PX;
    const maxNeed = Math.max(headerNeed, maxBody + CELL_HORIZONTAL_PADDING_PX);
    const p75Need = Math.max(headerNeed, p75Body + CELL_HORIZONTAL_PADDING_PX);
    // Keep short single-word headers like "Priority" and "Owner" on one line,
    // and ensure unbreakable tokens like `nteract/nteract` or `(cloud#14600)`
    // stay intact at both prose width and the mobile scroll floor.
    const shortHeaderFloor =
      headerWidths[c] <= 108 ? headerNeed + 4 : headerMinTokens[c] + CELL_HORIZONTAL_PADDING_PX;
    const tokenFloor = Math.max(shortHeaderFloor, p90Token + CELL_HORIZONTAL_PADDING_PX + 4);

    let role: TableColumnRole;
    let idealPx: number;
    let minPx: number;

    if (maxNeed <= 140) {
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
      minPx = clamp(Math.max(132, tokenFloor), 124, Math.min(200, idealPx));
    } else {
      role = "prose";
      idealPx = clamp(p75Need, Math.max(240, tokenFloor), 780);
      minPx = clamp(Math.max(colCount >= 4 ? 200 : 150, tokenFloor), 150, 240);
    }

    columns.push({
      widthPct: 0,
      minPx: Math.round(minPx),
      idealPx: Math.round(idealPx),
      role,
    });
  }

  const naturalWidthPx = columns.reduce((sum, col) => sum + col.idealPx, 0);
  const rawMinWidth = columns.reduce((sum, col) => sum + col.minPx, 0);

  // When a table is narrower than the prose column, give surplus room to prose
  // and medium columns rather than inflating tight columns like Priority/Owner.
  const weights = columns.map((col) => {
    if (naturalWidthPx < proseWidthPx) {
      const surplus = proseWidthPx - naturalWidthPx;
      const flexBoost =
        col.role === "prose" ? 3 : col.role === "medium" ? 2 : col.role === "compact" ? 1 : 0.25;
      const totalBoost = columns.reduce(
        (sum, other) =>
          sum +
          (other.role === "prose"
            ? 3
            : other.role === "medium"
              ? 2
              : other.role === "compact"
                ? 1
                : 0.25),
        0,
      );
      return col.idealPx + (surplus * flexBoost) / totalBoost;
    }
    return col.role === "prose" ? col.idealPx * 1.15 : col.idealPx;
  });

  // Per-column percentage floors guarantee every column keeps at least its
  // unbreakable minPx inside the prose measure (and on mobile scroll).
  const floorBase = Math.max(proseWidthPx, rawMinWidth);
  const baseMinPct = colCount <= 10 ? 5 : 3;
  const colMinPcts = columns.map((col) => Math.max(baseMinPct, (col.minPx / floorBase) * 100));
  const quantized = quantizePercentages(weights, colMinPcts);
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
