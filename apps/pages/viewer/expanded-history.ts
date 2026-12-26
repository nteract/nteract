// Browser history and URL-focus lifecycle for maximized overlays (views,
// charts, images, diagrams, live tables).
//
// - Clicking Maximize pushes a history entry (with `?view=`, `?image=` or
//   `?table=` when the item has a stable ID, or a state-only entry for inline diagrams) so
//   Browser Back closes the overlay cleanly.
// - Closing via UI (Close button, Escape, light-dismiss) pops that synthetic
//   entry with `history.back()`.
// - Landing directly on a deeplink (such as `?view=<id>`) auto-opens
//   once without pushing; closing clears the query param via `replaceState` so
//   it never kicks the reader off the Page.
// - A link followed while an overlay is open adds an entry of its own. An
//   overlay the link names stays open and closes from the new entry; any other
//   closes and leaves history alone.
// - Unmounting (`close({ unmounting: true })`) only removes listeners and never
//   mutates history.

import {
  EXPANDED_STATE_KEY,
  FOCUS_LINK_EVENT,
  focusUrl,
  readFocusParam,
  focusDocumentId,
} from "../shared/routes.ts";
import type { FocusTarget } from "../shared/routes.ts";

export { EXPANDED_STATE_KEY };

export type ExpandedHistoryHandle = {
  close: (options?: { unmounting?: boolean }) => void;
};

type WindowLike = {
  readonly history?: {
    readonly state: unknown;
    pushState(data: unknown, unused: string, url?: string | URL | null): void;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
    back(): void;
  };
  readonly location?: { readonly href: string };
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

const pendingBack = new WeakMap<WindowLike, () => void>();

const isExpandedState = (state: unknown): boolean =>
  !!state &&
  typeof state === "object" &&
  (state as Record<string, unknown>)[EXPANDED_STATE_KEY] === true;

const baseState = (state: unknown): Record<string, unknown> => {
  if (!state || typeof state !== "object" || Array.isArray(state)) return {};
  const copy = { ...(state as Record<string, unknown>) };
  delete copy[EXPANDED_STATE_KEY];
  return copy;
};

const sameFocus = (a: FocusTarget | null, b: FocusTarget | null): boolean =>
  !!a && !!b && a.kind === b.kind && a.id === b.id;

function canUseHistory(win: WindowLike | null | undefined): win is Required<WindowLike> {
  if (!win?.history || !win?.location?.href) return false;
  try {
    const url = new URL(win.location.href);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Whether the current URL names `target` (such as `?view=`).
 */
export function matchesCurrentFocus(
  target: FocusTarget | null | undefined,
  win: WindowLike | null = globalThis.window ?? null,
): boolean {
  if (!target || !canUseHistory(win)) return false;
  return sameFocus(readFocusParam(win.location.href), target);
}

/** Follow Forward, or a link to the embed, within the same document while the
 * embed is still mounted. */
export function watchFocusHistory(node: Element | Text, revisit: () => void) {
  const win = node.ownerDocument.defaultView;
  if (!canUseHistory(win)) return () => {};
  const owner = focusDocumentId(win.location.href);
  // A microtask later, so an overlay this replaces has closed.
  const onMove = () =>
    queueMicrotask(() => {
      if (node.isConnected && owner && focusDocumentId(win.location.href) === owner) revisit();
    });
  win.addEventListener("popstate", onMove);
  win.addEventListener(FOCUS_LINK_EVENT, onMove);
  return () => {
    win.removeEventListener("popstate", onMove);
    win.removeEventListener(FOCUS_LINK_EVENT, onMove);
  };
}

/**
 * Attach one open overlay to browser history.
 */
export function openExpandedHistory({
  focus = null,
  fromUrl = false,
  onClose,
  win = globalThis.window ?? null,
}: {
  focus?: FocusTarget | null;
  fromUrl?: boolean;
  onClose: () => void;
  win?: WindowLike | null;
}): ExpandedHistoryHandle {
  if (!canUseHistory(win)) return { close() {} };

  pendingBack.delete(win);
  let ended = false;
  let closedByMove = false;
  // Whether the overlay lives only on the entry it pushed. One a link names
  // lives on every entry that names it.
  let pushed = !fromUrl;
  // Whether the current entry is an overlay's own, which closing goes back from.
  let ownsEntry = pushed || isExpandedState(win.history.state);

  if (pushed) {
    const nextUrl = focusUrl(win.location.href, focus);
    const nextState = { ...baseState(win.history.state), [EXPANDED_STATE_KEY]: true };
    try {
      // Replacing an already-expanded entry avoids stacking duplicate Back hops.
      if (isExpandedState(win.history.state)) win.history.replaceState(nextState, "", nextUrl);
      else win.history.pushState(nextState, "", nextUrl);
    } catch {
      return { close() {} };
    }
  }

  const named = () => !!focus && sameFocus(readFocusParam(win.location.href), focus);
  const stop = () => {
    win.removeEventListener("popstate", onPopState);
    win.removeEventListener(FOCUS_LINK_EVENT, onFocusLink);
  };
  const leave = () => {
    closedByMove = true;
    ended = true;
    stop();
    onClose();
  };
  const onPopState = () => {
    if (ended) return;
    const stillMatches = pushed
      ? isExpandedState(win.history.state) && (!focus || named())
      : named();
    if (!stillMatches) return leave();
    ownsEntry = isExpandedState(win.history.state);
  };
  const onFocusLink = () => {
    if (ended) return;
    if (!named()) return leave();
    pushed = false;
    ownsEntry = isExpandedState(win.history.state);
  };

  win.addEventListener("popstate", onPopState);
  win.addEventListener(FOCUS_LINK_EVENT, onFocusLink);

  return {
    close({ unmounting = false } = {}) {
      if (ended) return;
      ended = true;
      stop();
      if (unmounting || closedByMove) return;
      try {
        if (ownsEntry) {
          if (isExpandedState(win.history.state)) {
            // A synchronous close and reopen reuses this same entry. Give the
            // new overlay a chance to cancel Back before traversal starts.
            const href = win.location.href;
            const back = () => {
              if (pendingBack.get(win) !== back) return;
              pendingBack.delete(win);
              if (win.location.href === href && isExpandedState(win.history.state))
                win.history.back();
            };
            pendingBack.set(win, back);
            queueMicrotask(back);
          }
        } else if (focus && sameFocus(readFocusParam(win.location.href), focus)) {
          win.history.replaceState(
            baseState(win.history.state),
            "",
            focusUrl(win.location.href, null),
          );
        }
      } catch {
        // Synthetic test windows or opaque origins may refuse history writes.
      }
    },
  };
}
