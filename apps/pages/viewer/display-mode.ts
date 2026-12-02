// How /pages lays out its Pages: a columned list or a grid of cards. Like the
// theme (theme.ts), the choice belongs to this browser, never the account.
export type DisplayMode = "list" | "grid";
export type DisplayStorageHost =
  | { localStorage?: Pick<Storage, "getItem" | "setItem"> | null }
  | null
  | undefined;

export const DISPLAY_KEY = "nteract.pages.view";

export const DISPLAY_MODES: readonly DisplayMode[] = Object.freeze(["list", "grid"]);

export const DEFAULT_DISPLAY: DisplayMode = "list";

/**
 * The stored mode, or the default when storage is blocked, empty or holds
 * a value this build doesn't know.
 */
export function readDisplayMode(browser: DisplayStorageHost): DisplayMode {
  let stored = null;
  try {
    stored = browser?.localStorage?.getItem(DISPLAY_KEY) ?? null;
  } catch {
    stored = null;
  }
  return DISPLAY_MODES.find((entry) => entry === stored) ?? DEFAULT_DISPLAY;
}

/**
 * Remember `mode` for this browser. Returns the mode to show: `mode` when
 * it is valid, even if storage refuses it, so the choice still holds for
 * this visit; otherwise null and nothing is written.
 */
export function writeDisplayMode(browser: DisplayStorageHost, mode: unknown): DisplayMode | null {
  const valid = DISPLAY_MODES.find((entry) => entry === mode);
  if (!valid) return null;
  try {
    browser?.localStorage?.setItem(DISPLAY_KEY, valid);
  } catch {
    // Embedded and private browsers can still switch for this visit.
  }
  return valid;
}
