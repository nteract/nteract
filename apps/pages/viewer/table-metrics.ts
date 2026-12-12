// Browser Canvas 2D text measurement for Wordgard inline table auto-fit.
//
// Carries over Sift's font-measurement safeguards without pulling in off-DOM
// line-break tables:
// - Prefers named families (e.g. Inter) over bare `system-ui` (macOS Canvas
//   measures `system-ui` differently from DOM paint).
// - Uses integer CSS pixel sizes so Firefox Canvas doesn't round inconsistently.
// - Guards Canvas font assignment against invalid/unresolved CSS strings and
//   returns null in Node, Worker, or JSDOM environments without Canvas 2D.
// - Invalidates its cache when webfonts finish loading (`document.fonts`
//   `loadingdone`), notifying subscribed editors to re-fit column widths.
import { TABLE_FONT_SIZE_PX, type MeasureStyle, type TextMeasurer } from "../model/table-layout.ts";

const FALLBACK_SANS = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const FALLBACK_MONO = '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const CACHE_LIMIT = 4096;

type Canvas2DLike = {
  font: string;
  measureText(text: string): { width: number };
};

let cachedContext: Canvas2DLike | null | undefined;
let cachedMeasurers = new Map<number, TextMeasurer | null>();
let resolvedSans: string | null = null;
let resolvedMono: string | null = null;
const widthCache = new Map<string, number>();
const fontListeners = new Set<() => void>();
let fontsHooked = false;

function isJsdomEnvironment(): boolean {
  const ua =
    (typeof window !== "undefined" ? window.navigator?.userAgent : "") ||
    (typeof navigator !== "undefined" ? navigator.userAgent : "");
  return /\bjsdom\b/i.test(ua);
}

function getCanvasContext(): Canvas2DLike | null {
  if (cachedContext !== undefined) return cachedContext;
  if (isJsdomEnvironment()) {
    cachedContext = null;
    return null;
  }
  try {
    if (typeof OffscreenCanvas === "function") {
      const ctx = new OffscreenCanvas(1, 1).getContext("2d");
      if (ctx && typeof ctx.measureText === "function") {
        cachedContext = ctx as unknown as Canvas2DLike;
        return cachedContext;
      }
    }
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext?.("2d");
      if (ctx && typeof ctx.measureText === "function") {
        cachedContext = ctx as unknown as Canvas2DLike;
        return cachedContext;
      }
    }
  } catch {
    // JSDOM and headless environments without Canvas fall back to Tier 0.
  }
  cachedContext = null;
  return null;
}

/** Reject unresolved custom properties, empty strings, or JSDOM placeholders. */
export function sanitizeFontFamily(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("var(") || /user agent/i.test(trimmed)) return fallback;
  // macOS Canvas measures bare `system-ui` inconsistently with DOM paint; if
  // `system-ui` is listed first, keep named families ahead of it.
  const parts = trimmed
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return fallback;
  const named = parts.filter((p) => !/^system-ui$/i.test(p));
  if (named.length === 0) return fallback;
  return parts[0].toLowerCase() === "system-ui" ? [...named, "system-ui"].join(", ") : trimmed;
}

function readFonts(): { sans: string; mono: string } {
  if (resolvedSans && resolvedMono) return { sans: resolvedSans, mono: resolvedMono };
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return { sans: FALLBACK_SANS, mono: FALLBACK_MONO };
  }
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = document.body ? getComputedStyle(document.body) : rootStyle;
  const sansRaw =
    rootStyle.getPropertyValue("--font-sans").trim() || bodyStyle.fontFamily || FALLBACK_SANS;
  const monoRaw = rootStyle.getPropertyValue("--font-mono").trim() || FALLBACK_MONO;
  resolvedSans = sanitizeFontFamily(sansRaw, FALLBACK_SANS);
  resolvedMono = sanitizeFontFamily(monoRaw, FALLBACK_MONO);
  return { sans: resolvedSans, mono: resolvedMono };
}

function fontString(style: MeasureStyle, fontSizePx: number): string {
  const { sans, mono } = readFonts();
  const size = Math.max(10, Math.round(style.mono ? fontSizePx * 0.9 : fontSizePx));
  const prefix = style.italic ? "italic " : "";
  const weight = style.weight;
  const family = style.mono ? mono : sans;
  return `${prefix}${weight} ${size}px ${family}`;
}

function hookDocumentFonts(): void {
  if (fontsHooked) return;
  if (typeof document === "undefined") return;
  const fonts = document.fonts;
  if (!fonts || typeof fonts.addEventListener !== "function") return;
  fontsHooked = true;
  fonts.addEventListener("loadingdone", () => {
    clearTableMetricsCache();
    for (const listener of fontListeners) listener();
  });
}

/** Clear cached glyph widths and re-probe document fonts on next measurement. */
export function clearTableMetricsCache(): void {
  widthCache.clear();
  cachedMeasurers.clear();
  resolvedSans = null;
  resolvedMono = null;
}

/**
 * Subscribe to webfont completion (`document.fonts` `loadingdone`) so mounted
 * Wordgard editors can recompute `<colgroup>` widths once Inter or a custom
 * deployment font arrives. Returns an unsubscribe function.
 */
export function onTableFontsLoaded(listener: () => void): () => void {
  hookDocumentFonts();
  fontListeners.add(listener);
  return () => {
    fontListeners.delete(listener);
  };
}

/**
 * Returns a browser Canvas 2D `TextMeasurer` when Canvas measurement is
 * available, or `null` in Node/Worker/JSDOM so callers fall back to Tier 0.
 */
export function browserTableMeasurer(fontSizePx: number = TABLE_FONT_SIZE_PX): TextMeasurer | null {
  if (cachedMeasurers.has(fontSizePx)) return cachedMeasurers.get(fontSizePx) ?? null;
  const ctx = getCanvasContext();
  if (!ctx) {
    cachedMeasurers.set(fontSizePx, null);
    return null;
  }
  // Probe a simple assignment once per font size to guard against exotic runtime RangeErrors.
  try {
    ctx.font = fontString({ weight: 400, italic: false, mono: false }, fontSizePx);
    const probe = ctx.measureText("M").width;
    if (!Number.isFinite(probe) || probe <= 0) {
      cachedMeasurers.set(fontSizePx, null);
      return null;
    }
  } catch {
    cachedMeasurers.set(fontSizePx, null);
    return null;
  }
  hookDocumentFonts();
  const measurer: TextMeasurer = (text: string, style: MeasureStyle): number => {
    if (!text) return 0;
    // Tables render with `font-variant-numeric: tabular-nums`, which Canvas 2D
    // `ctx.font` cannot set. Measuring digits as "0" matches tabular figure
    // advances so numbers containing narrow digits like "1" do not wrap.
    const sample = !style.mono && /[0-9]/.test(text) ? text.replace(/[0-9]/g, "0") : text;
    const font = fontString(style, fontSizePx);
    const key = `${font}\0${sample}`;
    const hit = widthCache.get(key);
    if (hit !== undefined) return hit;
    try {
      ctx.font = font;
      const width = ctx.measureText(sample).width;
      if (Number.isFinite(width) && width >= 0) {
        if (widthCache.size >= CACHE_LIMIT) widthCache.clear();
        widthCache.set(key, width);
        return width;
      }
    } catch {
      // Fall through to safe approximation if a runtime rejects a font string.
    }
    return text.length * fontSizePx * 0.55;
  };
  cachedMeasurers.set(fontSizePx, measurer);
  return measurer;
}
