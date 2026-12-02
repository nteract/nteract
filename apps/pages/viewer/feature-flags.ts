// Viewer experiments that are off unless this browser opts in. A flag reads
// from the page URL first (`?glide=1`), then from this browser's localStorage
// under `pages.<name>` (`localStorage["pages.glide"] = "1"`). Flags belong to
// the browser, never the Page.

export type FeatureFlagBrowserLike = {
  location?: { search?: string } | null;
  localStorage?: { getItem(key: string): string | null } | null;
  CSS?: { supports?: (property: string, value: string) => boolean } | null;
};
export type GlideSettings = Readonly<{
  enabled: boolean;
  durationMs: number;
  easing: string;
  maxJumpPx: number;
  ghostFadeMs: number;
}>;

/**
 * The raw value of a flag, or null when neither source sets it.
 */
export function readFlag(
  name: string,
  browser: FeatureFlagBrowserLike | null | undefined = globalThis,
): string | null {
  try {
    const value = new URLSearchParams(browser?.location?.search ?? "").get(name);
    if (value !== null) return value;
  } catch {
    // A sandboxed or synthetic location has no query to read.
  }
  try {
    return browser?.localStorage?.getItem(`pages.${name}`) ?? null;
  } catch {
    // Embedded and private browsers can refuse storage.
    return null;
  }
}

const enabled = (value: string | null | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized !== undefined && ["1", "true", "on", "yes"].includes(normalized);
};

function integer(value: string | null, fallback: number, max: number): number {
  if (value === null || value.trim() === "") return fallback;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= max ? number : fallback;
}

function easing(
  value: string | null,
  fallback: string,
  browser: FeatureFlagBrowserLike | null | undefined,
): string {
  const candidate = value?.trim();
  if (!candidate || candidate.length > 120) return fallback;
  const supports = browser?.CSS?.supports;
  if (typeof supports === "function")
    return supports.call(browser?.CSS, "transition-timing-function", candidate)
      ? candidate
      : fallback;
  return /^[a-z0-9\-().,\s]+$/i.test(candidate) ? candidate : fallback;
}

/**
 * Agent caret glide: when an agent's next write batch lands somewhere new, its
 * caret glides from the old position to the new one and a faint ghost fades at
 * the old position. Off by default. Knobs, each as `?name=value` or
 * `localStorage["pages.<name>"]`:
 *
 * - `glide`          `1` turns it on.
 * - `glide.duration` glide length in ms (default 280; 0 = jump, ghost only).
 * - `glide.easing`   a CSS easing (default `cubic-bezier(.2,.7,.2,1)`).
 * - `glide.maxJump`  px; a longer move skips the glide and ghost and the caret
 *                    just appears (default 900; 0 = always glide).
 * - `glide.ghost`    ghost fade in ms (default 600; 0 = no ghost).
 *
 * `prefers-reduced-motion: reduce` turns off the glide and the ghost.
 */

export const GLIDE_DEFAULTS: GlideSettings = Object.freeze({
  enabled: false,
  durationMs: 280,
  easing: "cubic-bezier(.2,.7,.2,1)",
  maxJumpPx: 900,
  ghostFadeMs: 600,
});

export function readGlideSettings(
  browser: FeatureFlagBrowserLike | null | undefined = globalThis,
): GlideSettings {
  if (!enabled(readFlag("glide", browser))) return GLIDE_DEFAULTS;
  return Object.freeze({
    enabled: true,
    durationMs: integer(readFlag("glide.duration", browser), GLIDE_DEFAULTS.durationMs, 5000),
    easing: easing(readFlag("glide.easing", browser), GLIDE_DEFAULTS.easing, browser),
    maxJumpPx: integer(readFlag("glide.maxJump", browser), GLIDE_DEFAULTS.maxJumpPx, 100_000),
    ghostFadeMs: integer(readFlag("glide.ghost", browser), GLIDE_DEFAULTS.ghostFadeMs, 10_000),
  });
}

/**
 * Whether the page's own address asks for grid cards (`?grid=1`). Without
 * this shortcut, the library uses the preference in display-mode.mjs.
 */
export function readGridRequest(
  browser: FeatureFlagBrowserLike | null | undefined = globalThis,
): boolean {
  try {
    return enabled(new URLSearchParams(browser?.location?.search ?? "").get("grid"));
  } catch {
    return false;
  }
}

let tabGridRequest: boolean | null = null;
/**
 * Whether this tab's first address asked for the grid. Read once, like
 * glideSettings.
 */
export function gridRequested(): boolean {
  tabGridRequest ??= readGridRequest(globalThis);
  return tabGridRequest;
}

let tabGlide: GlideSettings | null = null;
/**
 * The glide settings this tab opened with. In-app navigation drops the query,
 * so the first read is kept; reload to pick up a localStorage change.
 */
export function glideSettings(): GlideSettings {
  tabGlide ??= readGlideSettings(globalThis);
  return tabGlide;
}

/**
 * Margin threads: comment cards beside their passages when the window is
 * wide enough, instead of only in the comments panel. `?margin=1` or
 * `localStorage["pages.margin"] = "1"`. Read once per tab, like glideSettings.
 */
export function readMarginRequest(
  browser: FeatureFlagBrowserLike | null | undefined = globalThis,
): boolean {
  return enabled(readFlag("margin", browser));
}

let tabMargin: boolean | null = null;

export function marginRequested(): boolean {
  tabMargin ??= readMarginRequest(globalThis);
  return tabMargin;
}
