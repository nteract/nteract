// The same light/dark/system contract as nteract's useTheme.
// Preferences belong to this browser, never the Page.

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type ThemePreferences = { mode: ThemeMode };
export type ThemeState = { mode: ThemeMode; resolved: ResolvedTheme };
export type ThemeMediaQueryLike = {
  matches: boolean;
  addEventListener: (type: "change", listener: () => void) => void;
  removeEventListener: (type: "change", listener: () => void) => void;
};
export type ThemeBrowserLike = {
  localStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  } | null;
  matchMedia?: (query: string) => ThemeMediaQueryLike;
  document?: { documentElement?: HTMLElement | null } | null;
  addEventListener?: (type: "storage", listener: (event: StorageEvent) => void) => void;
  removeEventListener?: (type: "storage", listener: (event: StorageEvent) => void) => void;
};
export type ThemeStore = {
  getSnapshot: () => ThemeState;
  subscribe: (listener: () => void) => () => void;
  setMode: (value: string) => void;
};

export const MODE_KEY = "nteract.pages.theme";

export const THEME_MODES: readonly ThemeMode[] = ["system", "light", "dark"];

const isThemeMode = (value: unknown): value is ThemeMode =>
  typeof value === "string" && THEME_MODES.includes(value as ThemeMode);

export function readThemePreferences(
  browser: ThemeBrowserLike | null | undefined,
): ThemePreferences {
  function read(key: string) {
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

export function applyTheme(
  preferences: ThemePreferences,
  browser: ThemeBrowserLike | null | undefined,
): ThemeState {
  const resolved: ResolvedTheme =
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

export function createThemeStore(browser: ThemeBrowserLike | null | undefined): ThemeStore {
  let state = applyTheme(readThemePreferences(browser), browser);

  const listeners: Set<() => void> = new Set();
  const media = browser?.matchMedia?.("(prefers-color-scheme: dark)");

  function update(preferences: ThemePreferences) {
    const next = applyTheme(preferences, browser);
    if (next.mode === state.mode && next.resolved === state.resolved) return;
    state = next;
    for (const listener of listeners) listener();
  }
  const systemChanged = () => update(state);

  const storageChanged = (event: { key: string | null }) => {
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
