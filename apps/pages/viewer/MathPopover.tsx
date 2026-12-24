import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ActiveMathEditorState } from "./math-editor-machine.ts";
import { keepAboveSheet, usePhoneSheet } from "./phone-sheet.ts";
import { renderMathPreview } from "./wordgard-math.ts";

export type MathPopoverPosition = {
  left: number;
  top: number;
  visibility?: "hidden" | "visible";
};

export type MathPopoverProps = {
  state: ActiveMathEditorState;
  getAnchorRect: () => DOMRect | null | undefined;
  onCommit: (options: {
    allowEmptyRevert: boolean;
    forceOverwrite: boolean;
    rejectSyntaxError?: boolean;
    returnFocus: boolean;
  }) => boolean;
  onCancel: (returnFocus: boolean) => void;
  onRefocus: () => void;
};

/**
 * Floating KaTeX MathML preview pill anchored above the inline `$<input>$`
 * reveal chip, plus error/syntax feedback, Cancel and Done, and conflict
 * resolution actions. A click away commits, as Done does.
 */
export function MathPopover({
  state,
  getAnchorRect,
  onCommit,
  onCancel,
  onRefocus,
}: MathPopoverProps) {
  const element = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const [syntaxHint, setSyntaxHint] = useState<string | null>(null);
  const [position, setPosition] = useState<MathPopoverPosition>({
    left: 12,
    top: 12,
    visibility: "hidden",
  });

  const phone = usePhoneSheet();
  const isConflict = state.name === "conflict";
  const isDeletedConflict = isConflict && state.pos === null;

  useEffect(() => {
    setSyntaxHint(null);
  }, [state.session]);

  useLayoutEffect(() => {
    const target = previewRef.current;
    if (!target) return;
    if (!state.draft.trim()) {
      target.classList.add("is-empty");
      target.textContent = "Empty equation";
      setSyntaxHint(null);
      return;
    }
    target.classList.remove("is-empty");
    const err = renderMathPreview(target, state.draft, false, {
      keepLastValid: true,
      onAsyncError: (asyncErr) => setSyntaxHint(asyncErr),
    });
    setSyntaxHint(err);
  }, [state.draft, state.session]);

  useEffect(() => {
    if (!phone || !element.current) return;
    return keepAboveSheet(element.current, getAnchorRect);
  }, [phone, getAnchorRect]);

  useLayoutEffect(() => {
    const node = element.current;
    if (!node || phone) return;
    const place = () => {
      const box = element.current;
      if (!box) return;
      const viewport = window.visualViewport;
      const viewLeft = (viewport?.offsetLeft ?? 0) + 12;
      const viewTop = (viewport?.offsetTop ?? 0) + 12;
      const viewRight = viewLeft + (viewport?.width ?? window.innerWidth) - 24;
      const viewBottom = viewTop + (viewport?.height ?? window.innerHeight) - 24;
      const bounds = box.getBoundingClientRect();
      const anchor = getAnchorRect();

      if (!anchor) {
        setPosition((prev) =>
          prev.visibility === "hidden"
            ? {
                left: Math.max(viewLeft, (viewLeft + viewRight - bounds.width) / 2),
                top: Math.max(viewTop, viewTop + 48),
              }
            : prev,
        );
        return;
      }

      // Prefer floating above the inline `$...$` source so prose below stays unobstructed.
      const aboveTop = anchor.top - bounds.height - 8;
      const fitsAbove = aboveTop >= viewTop;
      const preferredTop = fitsAbove ? aboveTop : anchor.bottom + 8;
      const centeredLeft = anchor.left + (anchor.width - bounds.width) / 2;

      setPosition({
        left: Math.max(viewLeft, Math.min(centeredLeft, viewRight - bounds.width)),
        top: Math.max(viewTop, Math.min(preferredTop, viewBottom - bounds.height)),
      });
    };

    const observer = new ResizeObserver(place);
    observer.observe(node);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    place();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [getAnchorRect, phone, state.session, state.pos, state.draft]);

  useEffect(() => {
    let suppressClick: ((event: MouseEvent) => void) | null = null;
    let clearTimer: number | null = null;
    const clearSuppressor = () => {
      if (suppressClick) {
        document.removeEventListener("click", suppressClick, true);
        suppressClick = null;
      }
      if (clearTimer !== null) {
        clearTimeout(clearTimer);
        clearTimer = null;
      }
    };
    const outside = (event: PointerEvent) => {
      const eventTarget = event.target as Element | null;
      if (!eventTarget) return;
      if (element.current?.contains(eventTarget)) return;
      if (eventTarget.closest?.(".pages-equation-reveal")) return;
      // Clicking another equation lets its click handler commit and switch cleanly.
      if (eventTarget.closest?.(".pages-equation")) return;
      if (isConflict) return;
      const committed = onCommit({
        allowEmptyRevert: true,
        forceOverwrite: false,
        rejectSyntaxError: true,
        returnFocus: false,
      });
      if (!committed) {
        event.preventDefault();
        // Swallow the paired click so a rejected click-away on a toolbar button
        // doesn't trigger that button while focus returns to the equation.
        clearSuppressor();
        suppressClick = (clickEvent: MouseEvent) => {
          clickEvent.preventDefault();
          clickEvent.stopImmediatePropagation();
          clearSuppressor();
        };
        document.addEventListener("click", suppressClick, true);
        clearTimer = window.setTimeout(clearSuppressor, 400);
        onRefocus();
      }
    };
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      clearSuppressor();
    };
  }, [isConflict, onCommit, onRefocus]);

  const statusText = isConflict
    ? isDeletedConflict
      ? "Equation removed by another edit. Copy your LaTeX before closing."
      : "Equation changed while you were editing. Overwrite it or discard."
    : (state.error ?? syntaxHint);

  const statusClass =
    isConflict || state.error ? "pages-equation-status is-error" : "pages-equation-status is-hint";

  return createPortal(
    <div
      ref={element}
      className={`math-preview-pill${isConflict ? " is-conflict" : ""}${phone ? " phone-sheet" : ""}`}
      style={phone ? undefined : position}
      role={isConflict ? "dialog" : "group"}
      aria-label={isConflict ? "Equation edit conflict" : "Equation preview"}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel(true);
        }
      }}
    >
      <div ref={previewRef} className="math-preview-pill-math" />
      {isDeletedConflict && (
        <input
          type="text"
          readOnly
          className="math-preview-pill-copy"
          aria-label="Unsaved LaTeX equation"
          value={state.draft}
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
      {(statusText || isConflict) && (
        <div className="math-preview-pill-foot">
          {statusText && (
            <span className={statusClass} aria-live="polite">
              {statusText}
            </span>
          )}
          {isConflict && (
            <div className="pages-equation-card-actions">
              <button type="button" className="pages-equation-btn" onClick={() => onCancel(true)}>
                {isDeletedConflict ? "Close" : "Discard"}
              </button>
              {!isDeletedConflict && (
                <button
                  type="button"
                  className="pages-equation-btn pages-equation-btn-primary"
                  onClick={() =>
                    onCommit({
                      allowEmptyRevert: false,
                      forceOverwrite: true,
                      returnFocus: true,
                    })
                  }
                >
                  Overwrite
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {/* Done is the keyboard's Return and Cancel is Escape; a phone keyboard has no Escape. Keeping focus in
          the equation keeps the keyboard up, and the caret goes back to the text after it. Desktop names the
          keys beside the buttons. */}
      {!isConflict && (
        <div className={phone ? "phone-sheet-actions" : "math-preview-pill-actions"}>
          {!phone && (
            <span className="math-preview-pill-keys" aria-hidden="true">
              <kbd>esc</kbd> Cancel <kbd>↵</kbd> Done
            </span>
          )}
          <button
            type="button"
            className="pages-equation-btn"
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onCancel(true)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="pages-equation-btn pages-equation-btn-primary"
            onPointerDown={(event) => event.preventDefault()}
            onClick={() =>
              onCommit({ allowEmptyRevert: false, forceOverwrite: false, returnFocus: true })
            }
          >
            Done
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
