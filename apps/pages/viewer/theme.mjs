// @ts-check
// The same light/dark/system contract as nteract's useTheme.
// Preferences belong to this browser, never the Page.

/**
 * @typedef {"system" | "light" | "dark"} ThemeMode
 * @typedef {"light" | "dark"} ResolvedTheme
 * @typedef {{ mode: ThemeMode }} ThemePreferences
 * @typedef {{ mode: ThemeMode; resolved: ResolvedTheme }} ThemeState
 * @typedef {{
 *   matches: boolean;
 *   addEventListener: (type: "change", listener: () => void) => void;
 *   removeEventListener: (type: "change", listener: () => void) => void;
 * }} ThemeMediaQueryLike
 * @typedef {{
 *   localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null;
 *   matchMedia?: (query: string) => ThemeMediaQueryLike;
 *   document?: { documentElement?: HTMLElement | null } | null;
 *   addEventListener?: (type: "storage", listener: (event: StorageEvent) => void) => void;
 *   removeEventListener?: (type: "storage", listener: (event: StorageEvent) => void) => void;
 * }} ThemeBrowserLike
 * @typedef {{
 *   getSnapshot: () => ThemeState;
 *   subscribe: (listener: () => void) => () => void;
 *   setMode: (value: string) => void;
 * }} ThemeStore
 */

export const MODE_KEY = "nteract.pages.theme";
/** @type {readonly ThemeMode[]} */
export const THEME_MODES = ["system", "light", "dark"];

/**
 * @param {unknown} value
 * @returns {value is ThemeMode}
 */
const isThemeMode = (value) =>
  typeof value === "string" && THEME_MODES.includes(/** @type {ThemeMode} */ (value));

/**
 * @param {ThemeBrowserLike | null | undefined} browser
 * @returns {ThemePreferences}
 */
export function readThemePreferences(browser) {
  /** @param {string} key */
  function read(key) {
    try {
      return browser?.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }
  const mode = read(MODE_KEY);
  return {
    mode: isThemeMode(mode) ? mode : "system",
  };
}

/**
 * @param {ThemePreferences} preferences
 * @param {ThemeBrowserLike | null | undefined} browser
 * @returns {ThemeState}
 */
export function applyTheme(preferences, browser) {
  /** @type {ResolvedTheme} */
  const resolved =
    preferences.mode === "system"
      ? browser?.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : preferences.mode;
  const root = browser?.document?.documentElement;
  if (root) {
    root.classList.toggle("dark", resolved === "dark");
    root.classList.toggle("light", resolved === "light");
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
  }
  return { ...preferences, resolved };
}

/**
 * @param {ThemeBrowserLike | null | undefined} browser
 * @returns {ThemeStore}
 */
export function createThemeStore(browser) {
  let state = applyTheme(readThemePreferences(browser), browser);
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const media = browser?.matchMedia?.("(prefers-color-scheme: dark)");
  /** @param {ThemePreferences} preferences */
  function update(preferences) {
    const next = applyTheme(preferences, browser);
    if (next.mode === state.mode && next.resolved === state.resolved) return;
    state = next;
    for (const listener of listeners) listener();
  }
  const systemChanged = () => update(state);
  /** @param {{ key: string | null }} event */
  const storageChanged = (event) => {
    if (event.key === null || event.key === MODE_KEY) update(readThemePreferences(browser));
  };
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      if (!listeners.size) {
        media?.addEventListener("change", systemChanged);
        browser?.addEventListener?.("storage", storageChanged);
        // Catch a system/storage change between first paint and subscription.
        update(readThemePreferences(browser));
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          media?.removeEventListener("change", systemChanged);
          browser?.removeEventListener?.("storage", storageChanged);
        }
      };
    },
    setMode(value) {
      if (!isThemeMode(value)) return;
      try {
        browser?.localStorage?.setItem(MODE_KEY, value);
      } catch {
        // Embedded/private browsers can still change appearance for this visit.
      }
      update({ mode: value });
    },
  };
}

export const themeStore = createThemeStore(globalThis.window);
