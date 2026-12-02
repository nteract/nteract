// @ts-check
// Which library groups are folded. Like the display mode (display-mode.mjs),
// fold state belongs to this browser, never the account's data; it is kept
// per account and per grouping, by group key (library-groups.mjs). A Project
// group's key holds its Project ID, so renaming a Project keeps it folded.
//
// The functions over a fold list are pure; readFolds and writeFolds are the
// only storage edge. One localStorage entry holds every account's folds,
// bounded twice: at most MAX_FOLD_ACCOUNTS accounts (the least recently
// written goes first) and MAX_FOLDS keys per account and grouping (the oldest
// fold goes first). A fold list is ordered oldest first.

/**
 * @typedef {"project" | "date"} FoldKind
 * @typedef {Readonly<Record<FoldKind, readonly string[]>>} FoldsByKind
 * @typedef {[string, Record<string, unknown>]} FoldAccountEntry
 * @typedef {{
 *   localStorage?: {
 *     getItem(key: string): string | null;
 *     setItem(key: string, value: string): void;
 *     removeItem(key: string): void;
 *   } | null;
 * }} FoldsBrowserLike
 */

export const FOLDS_KEY = "nteract.pages.folds";
/** The groupings whose groups fold: LIBRARY_GROUPS without null.
 * @type {readonly FoldKind[]} */
export const FOLD_KINDS = Object.freeze(["project", "date"]);
export const MAX_FOLD_ACCOUNTS = 4;
export const MAX_FOLDS = 100;
/** Group keys are short (`project:prj_<uuid>` is 44); longer is not ours. */
export const MAX_FOLD_KEY_LENGTH = 128;
const VERSION = 1;

/** @type {FoldsByKind} */
export const NO_FOLDS = Object.freeze({
  project: Object.freeze([]),
  date: Object.freeze([]),
});

/**
 * @param {unknown} key
 * @returns {key is string}
 */
const validKey = (key) =>
  typeof key === "string" && key.length > 0 && key.length <= MAX_FOLD_KEY_LENGTH;

/**
 * @param {unknown} kind
 * @returns {kind is FoldKind}
 */
const isFoldKind = (kind) =>
  typeof kind === "string" && FOLD_KINDS.includes(/** @type {FoldKind} */ (kind));

/** `keys` as a fold list: valid keys, each once (its latest place), at most
 * MAX_FOLDS of the newest.
 * @param {unknown} keys
 * @returns {readonly string[]} */
export function boundFolds(keys) {
  if (!Array.isArray(keys)) return Object.freeze([]);
  /** @type {Map<string, number>} */
  const latest = new Map();
  keys.forEach((key, index) => {
    if (!validKey(key)) return;
    latest.delete(key);
    latest.set(key, index);
  });
  return Object.freeze([...latest.keys()].slice(-MAX_FOLDS));
}

/** `folds` with `key` folded when it was open, or opened when folded. A new
 * fold is the newest.
 * @param {readonly string[]} folds
 * @param {unknown} key
 * @returns {readonly string[]} */
export function toggleFold(folds, key) {
  if (!validKey(key)) return boundFolds(folds);
  return folds.includes(key)
    ? Object.freeze(folds.filter((entry) => entry !== key))
    : boundFolds([...folds, key]);
}

/** `folds` with every group in `shown` folded too.
 * @param {readonly string[]} folds
 * @param {readonly string[]} shown
 * @returns {readonly string[]} */
export const foldAll = (folds, shown) => boundFolds([...folds, ...shown]);

/** Nothing folded in this grouping, shown or not: Unfold all means every
 * group, including ones the library hasn't loaded yet.
 * @returns {readonly string[]} */
export const unfoldAll = () => Object.freeze([]);

/** Whether every group in `shown` is folded.
 * @param {readonly string[]} folds
 * @param {readonly string[]} shown
 * @returns {boolean} */
export const allFolded = (folds, shown) =>
  shown.length > 0 && shown.every((key) => folds.includes(key));

/** Whether any group in `shown` is folded.
 * @param {readonly string[]} folds
 * @param {readonly string[]} shown
 * @returns {boolean} */
export const anyFolded = (folds, shown) => shown.some((key) => folds.includes(key));

/**
 * @param {unknown} entry
 * @returns {entry is FoldAccountEntry}
 */
const isFoldAccountEntry = (entry) =>
  Array.isArray(entry) && validKey(entry[0]) && entry[1] !== null && typeof entry[1] === "object";

/** The stored accounts, oldest written first, or none when storage is blocked,
 * empty or holds something this build doesn't read.
 * @param {FoldsBrowserLike | null | undefined} browser
 * @returns {FoldAccountEntry[]} */
function readStore(browser) {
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

/** `account`'s folds for every grouping. An unknown account (null) has none
 * stored: its folds last as long as the screen.
 * @param {FoldsBrowserLike | null | undefined} browser
 * @param {unknown} account
 * @returns {FoldsByKind} */
export function readFolds(browser, account) {
  if (!validKey(account)) return NO_FOLDS;
  const entry = readStore(browser).find(([name]) => name === account)?.[1] ?? {};
  return Object.freeze(
    /** @type {FoldsByKind} */ (
      Object.fromEntries(FOLD_KINDS.map((kind) => [kind, boundFolds(entry[kind])]))
    ),
  );
}

/** Remember `keys` as `account`'s folds under the `kind` grouping. Returns
 * the bounded list to show, even when storage refuses it, so the folds still
 * hold for this visit; null for a grouping that doesn't fold.
 * @param {FoldsBrowserLike | null | undefined} browser
 * @param {unknown} account
 * @param {unknown} kind
 * @param {unknown} keys
 * @returns {readonly string[] | null} */
export function writeFolds(browser, account, kind, keys) {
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
  /** @type {FoldAccountEntry[]} */
  const next = Object.keys(entry).length ? [...others, [account, entry]] : others;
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
