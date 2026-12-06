// Browser history and URL-focus lifecycle for maximized overlays (views,
// charts, images, diagrams).
//
// - Clicking Maximize pushes a history entry (with `?view=` or `?image=` when
//   the item has a stable ID, or a state-only entry for inline diagrams) so
//   Browser Back closes the overlay cleanly.
// - Closing via UI (Close button, Escape, light-dismiss) pops that synthetic
//   entry with `history.back()`.
// - Landing directly on a deeplink (`?view=<id>` or `?image=<id>`) auto-opens
//   once without pushing; closing clears the query param via `replaceState` so
//   it never kicks the reader off the Page.
// - Unmounting (`close({ unmounting: true })`) only removes listeners and never
//   mutates history.

import { EXPANDED_STATE_KEY, focusUrl, readFocusParam, focusDocumentId } from "../shared/routes.ts";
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
  addEventListener(type: "popstate", listener: () => void): void;
  removeEventListener(type: "popstate", listener: () => void): void;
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
 * Whether the current URL names `target` (`?view=`, `?image=`, or
 * `?execution=`).
 */
export function matchesCurrentFocus(
  target: FocusTarget | null | undefined,
  win: WindowLike | null = globalThis.window ?? null,
): boolean {
  if (!target || !canUseHistory(win)) return false;
  return sameFocus(readFocusParam(win.location.href), target);
}

/** Follow Forward within the same document while an embed is still mounted. */
export function watchFocusHistory(node: Element | Text, revisit: () => void) {
  const win = node.ownerDocument.defaultView;
  if (!canUseHistory(win)) return () => {};
  const owner = focusDocumentId(win.location.href);
  const onPop = () =>
    queueMicrotask(() => {
      if (node.isConnected && owner && focusDocumentId(win.location.href) === owner) revisit();
    });
  win.addEventListener("popstate", onPop);
  return () => win.removeEventListener("popstate", onPop);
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
  let closedByPop = false;
  const pushed = !fromUrl;
  const ownsEntry = pushed || isExpandedState(win.history.state);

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

  const onPopState = () => {
    if (ended) return;
    const stillMatches = pushed
      ? isExpandedState(win.history.state) &&
        (!focus || sameFocus(readFocusParam(win.location.href), focus))
      : !!focus && sameFocus(readFocusParam(win.location.href), focus);
    if (stillMatches) return;
    closedByPop = true;
    ended = true;
    win.removeEventListener("popstate", onPopState);
    onClose();
  };

  win.addEventListener("popstate", onPopState);

  return {
    close({ unmounting = false } = {}) {
      if (ended) return;
      ended = true;
      win.removeEventListener("popstate", onPopState);
      if (unmounting || closedByPop) return;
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
