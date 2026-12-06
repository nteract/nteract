// What this browser remembers about card picture backfill turns
// (card-backfill.ts), per account, so a library visit doesn't reopen a Page
// for nothing. Keyed by Page; each entry names the `card_hash` it is about,
// so an edit to the first screen (a new hash) starts the Page over.
//
// - A final outcome (`uploaded`, `empty`, `refused`) skips the Page for that
//   hash: a retry can't change it.
// - A transient one (`waiting`, `busy`, `throttled`, `failed`) counts; the
//   Page is skipped after CARD_BACKFILL_MAX_MISSES of them.
// - An aborted or stale turn is not recorded.
//
// Like the display mode (display-mode.ts), this belongs to the browser.
// Storage that refuses reads or writes records nothing; the per-visit budget
// still bounds the cost.
export type CardBackfillOutcome =
  | "uploaded"
  | "empty"
  | "refused"
  | "waiting"
  | "busy"
  | "throttled"
  | "failed"
  | "stale";
export type CardBackfillEntry = { hash: string; final: boolean; misses: number; at: number };
export type CardBackfillAccount = Record<string, CardBackfillEntry>;
export type CardBackfillStorageHost =
  | { localStorage?: Pick<Storage, "getItem" | "setItem"> | null }
  | null
  | undefined;

export const CARD_BACKFILL_KEY = "nteract.pages.card-backfill";
/** Transient misses before a Page is skipped for its hash. */
export const CARD_BACKFILL_MAX_MISSES = 2;
/** Pages remembered per account; the oldest drop first. */
export const CARD_BACKFILL_MAX_ENTRIES = 200;

export const FINAL_OUTCOMES: readonly CardBackfillOutcome[] = ["uploaded", "empty", "refused"];
export const TRANSIENT_OUTCOMES: readonly CardBackfillOutcome[] = [
  "waiting",
  "busy",
  "throttled",
  "failed",
];

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const validEntry = (value: unknown): value is CardBackfillEntry =>
  plainObject(value) &&
  typeof value.hash === "string" &&
  typeof value.final === "boolean" &&
  Number.isSafeInteger(value.misses) &&
  (value.misses as number) >= 0 &&
  typeof value.at === "number";

function readAll(browser: CardBackfillStorageHost): Record<string, CardBackfillAccount> {
  let raw = null;
  try {
    raw = browser?.localStorage?.getItem(CARD_BACKFILL_KEY) ?? null;
  } catch {
    return {};
  }
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return plainObject(parsed) ? (parsed as Record<string, CardBackfillAccount>) : {};
  } catch {
    return {};
  }
}

/** `principal`'s valid entries. */
export function readBackfillRecord(
  browser: CardBackfillStorageHost,
  principal: string,
): CardBackfillAccount {
  const account = readAll(browser)[principal];
  if (!plainObject(account)) return {};
  return Object.fromEntries(Object.entries(account).filter(([, entry]) => validEntry(entry)));
}

/** Whether `pageId` at `hash` is worth a turn for `principal`. */
export function wantsBackfill(account: CardBackfillAccount, pageId: string, hash: string): boolean {
  const entry = Object.hasOwn(account, pageId) ? account[pageId] : undefined;
  if (!entry || entry.hash !== hash) return true;
  return !entry.final && entry.misses < CARD_BACKFILL_MAX_MISSES;
}

/**
 * `account` with `outcome` recorded for `pageId` at `hash`. Outcomes that
 * aren't recorded return `account` unchanged.
 */
export function recordOutcome(
  account: CardBackfillAccount,
  pageId: string,
  hash: string,
  outcome: CardBackfillOutcome,
  now: number,
): CardBackfillAccount {
  const final = FINAL_OUTCOMES.includes(outcome);
  if (!final && !TRANSIENT_OUTCOMES.includes(outcome)) return account;
  const previous = Object.hasOwn(account, pageId) ? account[pageId] : undefined;
  const misses = final ? 0 : (previous?.hash === hash ? previous.misses : 0) + 1;
  const next = { ...account, [pageId]: { hash, final, misses, at: now } };
  const entries = Object.entries(next);
  if (entries.length <= CARD_BACKFILL_MAX_ENTRIES) return next;
  entries.sort(([, a], [, b]) => b.at - a.at);
  return Object.fromEntries(entries.slice(0, CARD_BACKFILL_MAX_ENTRIES));
}

/** Store `account` for `principal`, keeping other accounts' entries. */
export function writeBackfillRecord(
  browser: CardBackfillStorageHost,
  principal: string,
  account: CardBackfillAccount,
) {
  try {
    const all = readAll(browser);
    browser?.localStorage?.setItem(
      CARD_BACKFILL_KEY,
      JSON.stringify({ ...all, [principal]: account }),
    );
  } catch {
    // Blocked or full storage: the per-visit budget still bounds the cost.
  }
}
