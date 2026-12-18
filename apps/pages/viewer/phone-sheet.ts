// The phone's bottom sheet for what opens from the text: a link's menu, an
// equation's preview, a footnote. On a wide screen each is placed beside its
// text; on a phone phone-sheet.css places it on the bottom of the visual
// viewport, above the keyboard when one is up, so it never covers the line it
// belongs to or runs off the screen.
import { useEffect, useState } from "react";
import { Observable, animationFrameScheduler, auditTime, fromEvent, merge } from "rxjs";
import { scrollPageBy } from "./page-scroller.ts";
import { MOBILE_EDITOR_QUERY } from "./visual-viewport.ts";

/** Space kept between the sheet and the text it belongs to. */
const GAP = 12;

/** Whether the screen is one that gets sheets, kept current. */
export function usePhoneSheet(): boolean {
  const [phone, setPhone] = useState(() => matchMedia(MOBILE_EDITOR_QUERY).matches);
  useEffect(() => {
    const query = matchMedia(MOBILE_EDITOR_QUERY);
    const change = () => setPhone(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return phone;
}

/**
 * How far to scroll so `anchor` sits between `top` and the sheet. Text taller
 * than that space keeps its first line in view. Zero when it already fits.
 */
export function sheetScroll({
  anchor,
  sheetTop,
  top,
}: {
  anchor: { top: number; bottom: number };
  sheetTop: number;
  top: number;
}): number {
  const above = anchor.top - GAP - top;
  if (above < 0) return Math.floor(above);
  const below = anchor.bottom + GAP - sheetTop;
  return below > 0 ? Math.ceil(Math.min(below, above)) : 0;
}

/**
 * Emits when the sheet opens, changes size, or the keyboard moves it: the
 * times its text can end up behind it. Not when the Page scrolls, which is
 * the reader's doing.
 */
function sheetMoves(sheet: Element): Observable<unknown> {
  const resized = new Observable<void>((subscriber) => {
    const observer = new ResizeObserver(() => subscriber.next());
    observer.observe(sheet);
    return () => observer.disconnect();
  });
  const viewport = window.visualViewport;
  // The visual viewport's own scroll is iOS panning it over the keyboard.
  const moved = viewport
    ? merge(resized, fromEvent(viewport, "resize"), fromEvent(viewport, "scroll"))
    : resized;
  return moved.pipe(
    // visual-viewport.ts publishes the sheet's new place in a frame of its own.
    auditTime(50),
    auditTime(0, animationFrameScheduler),
  );
}

/** Keep the text at `anchorRect` visible above `sheet` while it's open. */
export function keepAboveSheet(
  sheet: Element,
  anchorRect: () => { top: number; bottom: number } | null | undefined,
): () => void {
  const subscription = sheetMoves(sheet).subscribe(() => {
    const anchor = anchorRect();
    if (!anchor) return;
    // A maximized table scrolls inside itself, under its own header.
    const table = document.querySelector(".pages-table-block[data-table-expanded]");
    const scroller = table?.querySelector(":scope > .pages-table-scroll");
    const covers = scroller
      ? [scroller.getBoundingClientRect().top]
      : [".app-header", ".status-stack"].map(
          (selector) => document.querySelector(selector)?.getBoundingClientRect().bottom ?? 0,
        );
    const top = Math.max(window.visualViewport?.offsetTop ?? 0, ...covers);
    const by = sheetScroll({ anchor, sheetTop: sheet.getBoundingClientRect().top, top });
    if (!by) return;
    if (scroller) scroller.scrollBy(0, by);
    else scrollPageBy(by);
  });
  return () => subscription.unsubscribe();
}
