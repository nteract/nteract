// @ts-check
import { useLayoutEffect, useRef, useState } from "react";
import { MessageSquarePlus } from "lucide-react";
import { animationFrameScheduler, auditTime, filter, fromEvent, merge } from "rxjs";
import { selectedMobilePassage, selectedMobileRange } from "./mobile-passage.mjs";
import { selectionToolbarPosition, visibleViewport } from "./selection-toolbar.mjs";

/**
 * @typedef {{ left: number; top: number }} ButtonPosition
 * @typedef {{ draft: unknown; quote: string }} MobilePassage
 */

// Safari owns the edit menu above or below the selection. Prefer the room
// beside the text, leaving a gap for the handles at either end.
/**
 * @param {Range} range
 * @param {HTMLElement} button
 * @returns {ButtonPosition | null}
 */
function position(range, button) {
  const bounds = range.getBoundingClientRect();
  const viewport = visibleViewport();
  const { width, height } = button.getBoundingClientRect();
  if (
    !bounds.width ||
    !bounds.height ||
    bounds.top < viewport.top ||
    bounds.bottom > viewport.bottom
  )
    return null;
  const top = Math.round((bounds.top + bounds.bottom - height) / 2);
  if (top >= viewport.top && top + height <= viewport.bottom) {
    if (bounds.right + 16 + width <= viewport.right - 12)
      return { left: Math.round(bounds.right + 16), top };
    if (bounds.left - 16 - width >= viewport.left + 12)
      return { left: Math.round(bounds.left - 16 - width), top };
  }
  return selectionToolbarPosition({ start: bounds, end: bounds, width, height, viewport });
}

/**
 * @param {{
 *   article: import("react").RefObject<HTMLElement | null>;
 *   onComment: (passage: MobilePassage) => void;
 * }} props
 */
export function SelectionCommentButton({ article, onComment }) {
  /** @type {import("react").RefObject<HTMLButtonElement | null>} */
  const button = useRef(null);
  /** @type {import("react").RefObject<MobilePassage | null>} */
  const pressed = useRef(null);
  const [place, setPlace] = useState(/** @type {ButtonPosition | null} */ (null));
  useLayoutEffect(() => {
    /** @type {Range | undefined} */
    let range;
    const update = () => {
      const next = range && button.current ? position(range, button.current) : null;
      setPlace((prev) => (prev?.left === next?.left && prev?.top === next?.top ? prev : next));
    };
    const readSelection = () => {
      range = selectedMobileRange(article.current)?.range;
      update();
    };
    readSelection();
    const selection = fromEvent(document, "selectionchange")
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(readSelection);
    const viewport = window.visualViewport;
    const events = merge(
      fromEvent(window, "scroll", { capture: true, passive: true }),
      fromEvent(window, "resize"),
      viewport ? fromEvent(viewport, "resize") : [],
      viewport ? fromEvent(viewport, "scroll") : [],
    )
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(update);
    const release = merge(
      fromEvent(window, "pointerup", { capture: true }).pipe(
        filter((event) => {
          const target = /** @type {Node | null} */ (event.target);
          return !button.current?.contains(target);
        }),
      ),
      fromEvent(window, "blur"),
    ).subscribe(() => {
      pressed.current = null;
    });
    return () => {
      selection.unsubscribe();
      events.unsubscribe();
      release.unsubscribe();
      pressed.current = null;
    };
  }, [article]);
  return (
    <button
      ref={button}
      className="selection-comment-action subtle-button"
      style={place ?? { visibility: "hidden" }}
      aria-label="Comment on selected text"
      onPointerDown={(event) => {
        pressed.current = selectedMobilePassage(article.current);
        event.preventDefault();
      }}
      onPointerCancel={() => {
        pressed.current = null;
      }}
      onClick={(event) => {
        const passage = (event.detail && pressed.current) || selectedMobilePassage(article.current);
        pressed.current = null;
        if (passage) onComment(passage);
      }}
    >
      <MessageSquarePlus size={18} aria-hidden="true" />
      Comment
    </button>
  );
}
