// Callout block vocabulary and Markdown tag parsing.
//
// Plain data with no React or Wordgard import, so the node registry, Worker,
// MCP schema, Markdown tokenizer/scanner, and browser editor share one contract.
import { normalizeIconName } from "./icon-catalog.ts";

export const CALLOUT_TONES = Object.freeze([
  "neutral",
  "info",
  "success",
  "warning",
  "destructive",
  "accent",
] as const);

export type CalloutTone = (typeof CALLOUT_TONES)[number];

export type CalloutAttrs = {
  tone?: CalloutTone;
  icon?: string;
};

/** Default curated Lucide icon for each Callout tone when `icon` is omitted. */
export const CALLOUT_DEFAULT_ICON: Readonly<Record<CalloutTone, string>> = Object.freeze({
  neutral: "info",
  info: "info",
  success: "circle-check",
  warning: "triangle-alert",
  destructive: "circle-alert",
  accent: "sparkles",
});

/** Normalize a Callout tone string, or return null if invalid. */
export function normalizeCalloutTone(raw: unknown): CalloutTone | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return (CALLOUT_TONES as readonly string[]).includes(trimmed) ? (trimmed as CalloutTone) : null;
}

/**
 * Normalize a Callout icon attribute: a curated Lucide kebab-case name from
 * `icon-catalog.ts`, or `"none"` to explicitly omit the icon. Returns null if invalid.
 */
export function normalizeCalloutIcon(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none") return "none";
  return normalizeIconName(trimmed);
}

/**
 * Validate and normalize Callout attributes (`{ tone?, icon? }`).
 * Canonical output omits default `tone: "neutral"` and absent/null fields.
 * Rejects unknown keys, invalid tones, and unknown icon names.
 */
export function validCalloutAttrs(raw: unknown): CalloutAttrs | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "tone" && key !== "icon") return null;
  }
  const out: CalloutAttrs = {};
  if (record.tone !== undefined && record.tone !== null) {
    const tone = normalizeCalloutTone(record.tone);
    if (!tone) return null;
    if (tone !== "neutral") out.tone = tone;
  }
  if (record.icon !== undefined && record.icon !== null) {
    const icon = normalizeCalloutIcon(record.icon);
    if (!icon) return null;
    out.icon = icon;
  }
  return out;
}

/** Resolve the icon name to render for a Callout, or null when `icon="none"`. */
export function resolvedCalloutIcon(tone: CalloutTone, icon?: string | null): string | null {
  if (icon === "none") return null;
  if (icon) return icon;
  return CALLOUT_DEFAULT_ICON[tone];
}

/** Opening Markdown tag for a Callout container (`<Callout>` or `<Callout tone="…" icon="…">`). */
export function calloutOpenTag(attrs: CalloutAttrs = {}): string {
  const parts: string[] = [];
  if (attrs.tone && attrs.tone !== "neutral") parts.push(`tone="${attrs.tone}"`);
  if (attrs.icon) parts.push(`icon="${attrs.icon}"`);
  return parts.length ? `<Callout ${parts.join(" ")}>` : "<Callout>";
}

const CALLOUT_ATTR = /^[ \t]+([a-zA-Z_][a-zA-Z0-9_-]*)=("([^"\r\n]*)"|'([^'\r\n]*)')/;

/**
 * Parse an opening `<Callout ...>` tag string (must start with `<Callout` and
 * end with `>`, never self-closing `/>`). Returns canonical `CalloutAttrs`, or
 * null if malformed or carrying invalid/duplicate/unknown attributes.
 */
export function parseCalloutOpenTag(tag: string): CalloutAttrs | null {
  if (!tag.startsWith("<Callout") || !tag.endsWith(">") || tag.endsWith("/>")) return null;
  let rest = tag.slice(8, -1);
  if (rest.length > 0 && rest[0] !== " " && rest[0] !== "\t") return null;
  let tone: string | undefined;
  let icon: string | undefined;
  while (rest.length > 0) {
    if (/^[ \t]+$/.test(rest)) break;
    const match = CALLOUT_ATTR.exec(rest);
    if (!match) return null;
    const attr = match[1];
    const value = match[3] ?? match[4] ?? "";
    if (attr === "tone") {
      if (tone !== undefined) return null;
      tone = value;
    } else if (attr === "icon") {
      if (icon !== undefined) return null;
      icon = value;
    } else {
      return null;
    }
    rest = rest.slice(match[0].length);
  }
  return validCalloutAttrs({
    ...(tone !== undefined ? { tone } : {}),
    ...(icon !== undefined ? { icon } : {}),
  });
}

/** Matches an opening `<Callout>` or `<Callout ...>` tag at the start of a trimmed line. */
export const CALLOUT_OPEN_PREFIX = /^<Callout(?=[ \t>])[^>\r\n]*>/;
/** Matches a standalone closing `</Callout>` line (after trimming leading indent). */
export const CALLOUT_CLOSE_LINE = /^<\/Callout>[ \t]*$/;
