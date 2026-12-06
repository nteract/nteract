// Which library groups are folded. Like the display mode (display-mode.ts),
// fold state belongs to this browser, never the account's data; it is kept
// per account and per grouping, by group key (library-groups.ts). A Project
// group's key holds its Project ID, so renaming a Project keeps it folded.
//
// The functions over a fold list are pure; readFolds and writeFolds are the
// only storage edge. One localStorage entry holds every account's folds,
// bounded twice: at most MAX_FOLD_ACCOUNTS accounts (the least recently
// written goes first) and MAX_FOLDS keys per account and grouping (the oldest
// fold goes first). A fold list is ordered oldest first.

export type FoldKind = "project" | "date";
export type FoldsByKind = Readonly<Record<FoldKind, readonly string[]>>;
export type FoldAccountEntry = [string, Record<string, unknown>];
export type FoldsBrowserLike = {
  localStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  } | null;
};

export const FOLDS_KEY = "nteract.pages.folds";
/**
 * The groupings whose groups fold: LIBRARY_GROUPS without null.
 */
export const FOLD_KINDS: readonly FoldKind[] = Object.freeze(["project", "date"]);
export const MAX_FOLD_ACCOUNTS = 4;
export const MAX_FOLDS = 100;
/** Group keys are short (`project:prj_<uuid>` is 44); longer is not ours. */
export const MAX_FOLD_KEY_LENGTH = 128;
const VERSION = 1;

export const NO_FOLDS: FoldsByKind = Object.freeze({
  project: Object.freeze([]),
  date: Object.freeze([]),
});

const validKey = (key: unknown): key is string =>
  typeof key === "string" && key.length > 0 && key.length <= MAX_FOLD_KEY_LENGTH;

const isFoldKind = (kind: unknown): kind is FoldKind =>
  typeof kind === "string" && FOLD_KINDS.includes(kind as FoldKind);

/**
 * `keys` as a fold list: valid keys, each once (its latest place), at most
 * MAX_FOLDS of the newest.
 */
export function boundFolds(keys: unknown): readonly string[] {
  if (!Array.isArray(keys)) return Object.freeze([]);

  const latest: Map<string, number> = new Map();
  keys.forEach((key, index) => {
    if (!validKey(key)) return;
    latest.delete(key);
    latest.set(key, index);
  });
  return Object.freeze([...latest.keys()].slice(-MAX_FOLDS));
}

/**
 * `folds` with `key` folded when it was open, or opened when folded. A new
 * fold is the newest.
 */
export function toggleFold(folds: readonly string[], key: unknown): readonly string[] {
  if (!validKey(key)) return boundFolds(folds);
  return folds.includes(key)
    ? Object.freeze(folds.filter((entry) => entry !== key))
    : boundFolds([...folds, key]);
}

/**
 * `folds` with every group in `shown` folded too.
 */
export const foldAll = (folds: readonly string[], shown: readonly string[]): readonly string[] =>
  boundFolds([...folds, ...shown]);

/**
 * Nothing folded in this grouping, shown or not: Unfold all means every
 * group, including ones the library hasn't loaded yet.
 */
export const unfoldAll = (): readonly string[] => Object.freeze([]);

/**
 * Whether every group in `shown` is folded.
 */
export const allFolded = (folds: readonly string[], shown: readonly string[]): boolean =>
  shown.length > 0 && shown.every((key) => folds.includes(key));

/**
 * Whether any group in `shown` is folded.
 */
export const anyFolded = (folds: readonly string[], shown: readonly string[]): boolean =>
  shown.some((key) => folds.includes(key));

const isFoldAccountEntry = (entry: unknown): entry is FoldAccountEntry =>
  Array.isArray(entry) && validKey(entry[0]) && entry[1] !== null && typeof entry[1] === "object";

/**
 * The stored accounts, oldest written first, or none when storage is blocked,
 * empty or holds something this build doesn't read.
 */
function readStore(browser: FoldsBrowserLike | null | undefined): FoldAccountEntry[] {
  let raw = null;
  try {
    raw = browser?.localStorage?.getItem(FOLDS_KEY) ?? null;
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const stored = JSON.parse(raw);
    if (stored?.v !== VERSION || !Array.isArray(stored.accounts)) return [];
    return stored.accounts.filter(isFoldAccountEntry).slice(-MAX_FOLD_ACCOUNTS);
  } catch {
    return [];
  }
}

/**
 * `account`'s folds for every grouping. An unknown account (null) has none
 * stored: its folds last as long as the screen.
 */
export function readFolds(
  browser: FoldsBrowserLike | null | undefined,
  account: unknown,
): FoldsByKind {
  if (!validKey(account)) return NO_FOLDS;
  const entry = readStore(browser).find(([name]) => name === account)?.[1] ?? {};
  return Object.freeze(
    Object.fromEntries(FOLD_KINDS.map((kind) => [kind, boundFolds(entry[kind])])) as FoldsByKind,
  );
}

/**
 * Remember `keys` as `account`'s folds under the `kind` grouping. Returns
 * the bounded list to show, even when storage refuses it, so the folds still
 * hold for this visit; null for a grouping that doesn't fold.
 */
export function writeFolds(
  browser: FoldsBrowserLike | null | undefined,
  account: unknown,
  kind: unknown,
  keys: unknown,
): readonly string[] | null {
  if (!isFoldKind(kind)) return null;
  const folds = boundFolds(keys);
  if (!validKey(account)) return folds;
  const accounts = readStore(browser);
  const previous = accounts.find(([name]) => name === account)?.[1] ?? {};
  const entry = Object.fromEntries(
    FOLD_KINDS.map((name) => [name, name === kind ? folds : boundFolds(previous[name])]).filter(
      ([, list]) => list.length > 0,
    ),
  );
  const others = accounts.filter(([name]) => name !== account);

  const next: FoldAccountEntry[] = Object.keys(entry).length
    ? [...others, [account, entry]]
    : others;
  try {
    if (next.length === 0) browser?.localStorage?.removeItem(FOLDS_KEY);
    else
      browser?.localStorage?.setItem(
        FOLDS_KEY,
        JSON.stringify({ v: VERSION, accounts: next.slice(-MAX_FOLD_ACCOUNTS) }),
      );
  } catch {
    // Embedded and private browsers can still fold for this visit.
  }
  return folds;
}
