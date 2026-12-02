// @ts-check
// How /pages lays out its Pages: a columned list or a grid of cards. Like the
// theme (theme.mjs), the choice belongs to this browser, never the account.
/**
 * @typedef {"list" | "grid"} DisplayMode
 * @typedef {{ localStorage?: Pick<Storage, "getItem" | "setItem"> | null } | null | undefined} DisplayStorageHost
 */

export const DISPLAY_KEY = "nteract.pages.view";
/** @type {readonly DisplayMode[]} */
export const DISPLAY_MODES = Object.freeze(["list", "grid"]);
/** @type {DisplayMode} */
export const DEFAULT_DISPLAY = "list";

/** The stored mode, or the default when storage is blocked, empty or holds
 * a value this build doesn't know.
 * @param {DisplayStorageHost} browser
 * @returns {DisplayMode}
 */
export function readDisplayMode(browser) {
  let stored = null;
  try {
    stored = browser?.localStorage?.getItem(DISPLAY_KEY) ?? null;
  } catch {
    stored = null;
  }
  return DISPLAY_MODES.find((entry) => entry === stored) ?? DEFAULT_DISPLAY;
}

/** Remember `mode` for this browser. Returns the mode to show: `mode` when
 * it is valid, even if storage refuses it, so the choice still holds for
 * this visit; otherwise null and nothing is written.
 * @param {DisplayStorageHost} browser
 * @param {unknown} mode
 * @returns {DisplayMode | null}
 */
export function writeDisplayMode(browser, mode) {
  const valid = DISPLAY_MODES.find((entry) => entry === mode);
  if (!valid) return null;
  try {
    browser?.localStorage?.setItem(DISPLAY_KEY, valid);
  } catch {
    // Embedded and private browsers can still switch for this visit.
  }
  return valid;
}
