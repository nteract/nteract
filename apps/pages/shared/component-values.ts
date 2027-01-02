import { normalizeIconColor, type IconColor } from "../model/icon-catalog.ts";

/** Keep a bound label in the surrounding sentence, even for multiline input. */
export function inlineText(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() || undefined : undefined;
}

/**
 * Parse a channel value for `<Sparkline channel="…" />`: an array of finite
 * numbers or `null` gaps with at least one finite number. Any other entry
 * rejects the whole value so non-numeric arrays never draw empty strokes.
 */
export function sparklinePoints(value: unknown): (number | null)[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: (number | null)[] = [];
  let count = 0;
  for (const item of value) {
    if (item === null) {
      out.push(null);
      continue;
    }
    if (typeof item !== "number" || !Number.isFinite(item)) return null;
    out.push(item);
    count++;
  }
  return count > 0 ? out : null;
}

/** Accessible label and clipboard/annotated summary for a sparkline series. */
export function sparklineLabel(subject: string, values: readonly (number | null)[]): string {
  const numbers = values.filter((value): value is number => value !== null);
  let low = numbers[0];
  let high = numbers[0];
  for (const n of numbers) {
    if (n < low) low = n;
    if (n > high) high = n;
  }
  const latest = numbers[numbers.length - 1];
  return `${subject}: ${numbers.length} values, ${plain(low)} to ${plain(high)}, latest ${plain(latest)}`;
}

/**
 * Parse a channel value for `<Badge channel="…" />`: either a non-empty string
 * or `{ text, color? }` where `color` is a semantic Pages icon/component color.
 */
export function badgeValue(value: unknown): { text: string; color?: IconColor } | null {
  const direct = inlineText(value);
  if (direct) return { text: direct };
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { text?: unknown; color?: unknown };
  const text = inlineText(candidate.text);
  if (!text) return null;
  const color = candidate.color != null ? normalizeIconColor(candidate.color) : null;
  return color ? { text, color } : { text };
}

// Below 1, two decimals would make 0.014 and 0.013 read the same.
const small = (value: number) => value !== 0 && Math.abs(value) < 1;
const compact = (value: number) =>
  value.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
// A number past the safe integers has lost its last digits, so it is written
// rounded instead of in digits that look exact.
export const plain = (value: number) =>
  Math.abs(value) > Number.MAX_SAFE_INTEGER
    ? compact(value)
    : value.toLocaleString(
        "en-US",
        small(value) ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 },
      );

/** A figure as text. `percent` reads a fraction: 0.71 is 71%. */
export function formatStat(value: number, format = "number"): string {
  if (format === "percent")
    return value.toLocaleString("en-US", { style: "percent", maximumFractionDigits: 1 });
  if (format === "compact") return compact(value);
  if (format === "usd")
    return value.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
      ...(small(value) && { maximumFractionDigits: 3 }),
    });
  return plain(value);
}
