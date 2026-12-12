// View-local Wide / Fit state and unified toggle button for adaptive breakout
// blocks (inline Markdown tables, Sift DataFrames, Vega-Lite / iframe views,
// and Mermaid diagrams).
//
// Preferences stay local to this browser (`localStorage`) so readers can open
// or collapse any wide block without mutating shared Automerge content. Tables
// whose natural width exceeds the prose measure default to wide automatically.
import { diagramIcon } from "./diagram-icons.ts";

export const WIDE_BLOCKS_STORAGE_KEY = "nteract.pages.wide-blocks";
const MAX_ENTRIES = 200;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

let cachedStorageRef: StorageLike | null = null;
let cachedMap: Map<string, boolean> | null = null;
let storageEventHooked = false;

function hookStorageInvalidation(): void {
  if (storageEventHooked || typeof window === "undefined") return;
  if (typeof window.addEventListener !== "function") return;
  storageEventHooked = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === WIDE_BLOCKS_STORAGE_KEY) {
      cachedMap = null;
    }
  });
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Derive a stable page/project key from the current URL when no explicit pageId is passed. */
export function currentPageKey(): string {
  try {
    const path = globalThis.location?.pathname ?? "";
    const match = path.match(/\/(?:p|project)\/([^/?#]+)/);
    return match?.[1] || "local";
  } catch {
    return "local";
  }
}

function entryKey(pageId: string | null | undefined, blockKey: string): string {
  return `${pageId || currentPageKey()}\0${blockKey}`;
}

function readMap(storage: StorageLike | null): Map<string, boolean> {
  if (!storage) return new Map();
  if (storage === cachedStorageRef && cachedMap) return cachedMap;
  hookStorageInvalidation();
  const map = new Map<string, boolean>();
  try {
    const raw = storage.getItem(WIDE_BLOCKS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            Array.isArray(item) &&
            item.length === 2 &&
            typeof item[0] === "string" &&
            typeof item[1] === "boolean"
          ) {
            map.set(item[0], item[1]);
          }
        }
      }
    }
  } catch {
    // Blocked or corrupt storage falls back cleanly to defaults.
  }
  cachedStorageRef = storage;
  cachedMap = map;
  return map;
}

function writeMap(storage: StorageLike | null, map: Map<string, boolean>): void {
  if (!storage) return;
  try {
    const entries = [...map.entries()];
    const trimmed = entries.length > MAX_ENTRIES ? entries.slice(-MAX_ENTRIES) : entries;
    if (trimmed.length !== entries.length) {
      map.clear();
      for (const [k, v] of trimmed) map.set(k, v);
    }
    storage.setItem(WIDE_BLOCKS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Private browsing or quota errors are non-fatal.
  }
}

/** Resolve whether a block should open wide, honoring a stored override or default. */
export function widePreference(
  pageId: string | null | undefined,
  blockKey: string,
  defaultWide: boolean,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  const stored = readMap(storage).get(entryKey(pageId, blockKey));
  return stored === undefined ? defaultWide : stored;
}

/** Persist a reader's explicit Wide / Fit choice for a block on a Page. */
export function setWidePreference(
  pageId: string | null | undefined,
  blockKey: string,
  wide: boolean,
  storage: StorageLike | null = defaultStorage(),
): void {
  const key = entryKey(pageId, blockKey);
  const map = readMap(storage);
  // Refresh LRU order by re-inserting at the tail.
  map.delete(key);
  map.set(key, wide);
  writeMap(storage, map);
}

/** Apply or clear `data-wide="true"` on a wide-capable block root element. */
export function applyWideAttribute(target: Element | null | undefined, wide: boolean): void {
  if (!target) return;
  if (wide) target.setAttribute("data-wide", "true");
  else target.removeAttribute("data-wide");
}

const defaultUpdaters = new WeakMap<Element, (defaultWide: boolean) => void>();

/**
 * Update the inferred default wide state for a block whose Wide/Fit toggle was
 * mounted before its natural width was known (e.g. an async Sift DataFrame).
 * Readers' explicit saved preferences always take precedence.
 */
export function updateWideDefault(target: Element | null | undefined, defaultWide: boolean): void {
  if (!target) return;
  defaultUpdaters.get(target)?.(defaultWide);
}

export type WideToggleOptions = {
  /** Resolves the block root element that receives `data-wide="true"`. */
  target: () => Element | null;
  pageId?: string | null;
  blockKey: string;
  defaultWide?: boolean;
  /** Short lowercase noun for tooltips & aria-labels (e.g. "table", "chart", "diagram"). */
  noun: string;
  onChange?: (wide: boolean) => void;
  storage?: StorageLike | null;
};

/**
 * Create a tasteful `.wordgard-diagram-action` Wide / Fit toggle button shared
 * across Markdown tables, Sift DataFrames, views, and Mermaid diagrams.
 */
export function createWideToggle({
  target,
  pageId = null,
  blockKey,
  defaultWide = false,
  noun,
  onChange,
  storage = defaultStorage(),
}: WideToggleOptions): {
  button: HTMLButtonElement;
  sync: () => void;
  setDefaultWide: (nextDefault: boolean) => void;
  isWide: () => boolean;
} {
  let currentDefault = defaultWide;
  let wide = widePreference(pageId, blockKey, currentDefault, storage);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-button wordgard-diagram-action pages-wide-toggle";

  const registerUpdater = (el: Element | null) => {
    if (el) defaultUpdaters.set(el, setDefaultWide);
  };

  const paint = () => {
    const label = wide ? `Fit ${noun} to page width` : `Widen ${noun}`;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(wide));
    button.title = label;
    button.replaceChildren(diagramIcon(wide ? "fitWidth" : "expandWidth", button.ownerDocument));
    const el = target();
    registerUpdater(el);
    applyWideAttribute(el, wide);
  };

  const setDefaultWide = (nextDefault: boolean) => {
    currentDefault = nextDefault;
    const nextWide = widePreference(pageId, blockKey, currentDefault, storage);
    if (nextWide === wide && target()?.getAttribute("data-wide") === (nextWide ? "true" : null))
      return;
    wide = nextWide;
    paint();
    onChange?.(wide);
  };

  button.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    wide = !wide;
    setWidePreference(pageId, blockKey, wide, storage);
    paint();
    onChange?.(wide);
  });

  paint();
  return {
    button,
    sync: paint,
    setDefaultWide,
    isWide: () => wide,
  };
}
