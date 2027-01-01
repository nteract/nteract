/** Keep a bound label in the surrounding sentence, even for multiline input. */
export function inlineText(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() || undefined : undefined;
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
