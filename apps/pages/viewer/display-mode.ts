// How the library lays out its Pages: a columned list or a grid of cards.
// Like the theme (theme.ts), the choice belongs to this browser, never the
// account. One choice covers every screen. Until the browser holds one, Home
// and a Project's listing are lists and every other screen is a grid.
export type DisplayMode = "list" | "grid";
export type DisplayStorageHost =
  | { localStorage?: Pick<Storage, "getItem" | "setItem"> | null }
  | null
  | undefined;

export const DISPLAY_KEY = "nteract.pages.view";

export const DISPLAY_MODES: readonly DisplayMode[] = Object.freeze(["list", "grid"]);

export const DEFAULT_DISPLAY: DisplayMode = "grid";

/**
 * The stored mode, or the default when storage is blocked, empty or holds
 * a value this build doesn't know.
 */
export function readDisplayMode(browser: DisplayStorageHost): DisplayMode {
  return storedDisplayMode(browser) ?? DEFAULT_DISPLAY;
}

/** The mode this browser chose; null when it holds no valid choice. */
export function storedDisplayMode(browser: DisplayStorageHost): DisplayMode | null {
  let stored = null;
  try {
    stored = browser?.localStorage?.getItem(DISPLAY_KEY) ?? null;
  } catch {
    stored = null;
  }
  return DISPLAY_MODES.find((entry) => entry === stored) ?? null;
}

/**
 * The mode a screen shows: the browser's choice, else a list for a drive
 * screen (routes.ts isDriveLibrary) and the default for any other.
 */
export const displayModeFor = (stored: DisplayMode | null, drive: boolean): DisplayMode =>
  stored ?? (drive ? "list" : DEFAULT_DISPLAY);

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
