/** Share of the Page limit at which the account menu starts warning. */
export const QUOTA_NEAR_SHARE = 0.9;

const amount = (value: number): string => value.toLocaleString("en-US");

/**
 * How many of the caller's Pages are in Trash, from list_pages' `quota`
 * (`trash_count`). A missing or malformed count is 0.
 */
export function trashCount(quota: unknown): number {
  if (!quota || typeof quota !== "object" || !("trash_count" in quota)) return 0;
  const { trash_count: count } = quota;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/**
 * How much of the Page limit an account uses. `near` starts at
 * QUOTA_NEAR_SHARE of the limit, `full` is at or past it, and `off` is a
 * limit of 0, which turns creating Pages off.
 */
export type QuotaUsage = { count: number; limit: number; level: "ok" | "near" | "full" | "off" };

/**
 * list_pages' `quota` (`{ limit, count }`, the caller's own active Pages) as
 * the account menu shows it, or null when it is missing or malformed.
 */
export function quotaUsage(quota: unknown): QuotaUsage | null {
  if (!quota || typeof quota !== "object" || !("limit" in quota) || !("count" in quota))
    return null;
  const { limit, count } = quota;
  if (
    typeof limit !== "number" ||
    typeof count !== "number" ||
    !Number.isSafeInteger(limit) ||
    !Number.isSafeInteger(count) ||
    limit < 0 ||
    count < 0
  )
    return null;
  const level =
    limit === 0
      ? "off"
      : count >= limit
        ? "full"
        : count >= limit * QUOTA_NEAR_SHARE
          ? "near"
          : "ok";
  return { count, limit, level };
}

/** "818" and "of 900 Pages", for a label that weights the count. */
export const usageParts = ({ count, limit }: QuotaUsage): [used: string, allowed: string] => [
  amount(count),
  `of ${amount(limit)} ${limit === 1 ? "Page" : "Pages"}`,
];

/** "818 of 900 Pages". */
export const usageLabel = (usage: QuotaUsage): string => usageParts(usage).join(" ");

/** What the library's banner says once no new Page can be made, or null. */
export function quotaBanner(usage: QuotaUsage | null): string | null {
  if (usage?.level === "off") return "Creating Pages is turned off for this account.";
  if (usage?.level === "full")
    return `You're using ${usageLabel(usage)}, the limit for this alpha release. Move Pages to Trash to make room for new ones.`;
  return null;
}
