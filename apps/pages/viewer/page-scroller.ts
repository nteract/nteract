// Where a Page scrolls. On a desktop and a tablet that's the window. On a
// phone the Page scrolls in its own box (formatting-toolbar.css, "The phone shell"),
// between a header and a formatting bar that never move: iOS pans the window
// under fixed elements while a keyboard is up, and nothing pans a box.
//
// Code that reads or sets the Page's scroll position goes through here.
// Listeners for "a scroll happened somewhere" use a capturing listener on the
// window instead, which hears both.

const PAGE = "main.workspace.document:not(.page-preview)";

/** The Page's own scroll box, or null where the window scrolls it. */
export function pageScroller(doc: Document = document): HTMLElement | null {
  const main = doc.querySelector<HTMLElement>(PAGE);
  if (!main) return null;
  const overflow = (doc.defaultView ?? window).getComputedStyle(main).overflowY;
  return overflow === "auto" || overflow === "scroll" ? main : null;
}

/** How far the Page is scrolled, in CSS pixels. */
export function pageScrollTop(doc: Document = document): number {
  return pageScroller(doc)?.scrollTop ?? (doc.defaultView ?? window).scrollY;
}

/** How far the Page can scroll at most. */
export function pageScrollRange(doc: Document = document): number {
  const box = pageScroller(doc);
  if (box) return box.scrollHeight - box.clientHeight;
  return doc.documentElement.scrollHeight - (doc.defaultView ?? window).innerHeight;
}

export function scrollPageTo(
  top: number,
  behavior: ScrollBehavior = "instant",
  doc: Document = document,
): void {
  (pageScroller(doc) ?? doc.defaultView ?? window).scrollTo({ top, left: 0, behavior });
}

export function scrollPageBy(by: number, doc: Document = document): void {
  (pageScroller(doc) ?? doc.defaultView ?? window).scrollBy(0, by);
}
