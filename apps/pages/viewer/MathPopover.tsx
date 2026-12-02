import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ActiveMathEditorState } from "./math-editor-machine.ts";

export type MathPopoverPosition = {
  left: number;
  top: number;
  visibility?: "hidden" | "visible";
};

export type MathPopoverProps = {
  state: ActiveMathEditorState;
  getAnchorRect: () => DOMRect | null | undefined;
  onDraftChange: (draft: string, onAsyncError?: (error: string | null) => void) => string | null;
  onCommit: (options: {
    allowEmptyRevert: boolean;
    forceOverwrite: boolean;
    rejectSyntaxError?: boolean;
    returnFocus: boolean;
  }) => boolean;
  onDelete: () => void;
  onCancel: (returnFocus: boolean) => void;
};

export function MathPopover({
  state,
  getAnchorRect,
  onDraftChange,
  onCommit,
  onDelete,
  onCancel,
}: MathPopoverProps) {
  const element = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const [syntaxHint, setSyntaxHint] = useState<string | null>(null);
  const [position, setPosition] = useState<MathPopoverPosition>({
    left: 12,
    top: 12,
    visibility: "hidden",
  });

  const positioned = position.visibility !== "hidden";
  const isConflict = state.name === "conflict";
  const isMultiline = state.display;

  useEffect(() => {
    setSyntaxHint(null);
  }, [state.session]);

  useLayoutEffect(() => {
    if (!positioned) return;
    const control = inputRef.current;
    if (!control) return;
    control.focus({ preventScroll: true });
    const offset = state.entrySide === "start" ? 0 : control.value.length;
    control.setSelectionRange(offset, offset);
  }, [positioned, state.session, state.entrySide]);

  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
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

      const belowTop = anchor.bottom + 8;
      const fitsBelow = belowTop + bounds.height <= viewBottom;
      const preferredTop = fitsBelow ? belowTop : anchor.top - bounds.height - 8;

      setPosition({
        left: Math.max(viewLeft, Math.min(anchor.left, viewRight - bounds.width)),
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
  }, [getAnchorRect, state.session, state.pos]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const eventTarget = event.target as Element | null;
      if (!eventTarget || element.current?.contains(eventTarget)) return;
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
        inputRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [isConflict, onCommit]);

  const handleChange = (nextDraft: string) => {
    const err = onDraftChange(nextDraft, (asyncErr) => setSyntaxHint(asyncErr));
    setSyntaxHint(err);
  };

  const handleKeyDown = (event: import("react").KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel(true);
      return;
    }
    if (event.key === "Enter" && (!isMultiline || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      onCommit({
        allowEmptyRevert: false,
        forceOverwrite: false,
        returnFocus: true,
      });
      return;
    }
    if (event.key === "Backspace" && state.draft === "" && !isConflict) {
      event.preventDefault();
      event.stopPropagation();
      onDelete();
    }
  };

  const statusText = isConflict
    ? state.pos === null
      ? "Equation removed by another edit. Copy your LaTeX before closing."
      : "Equation changed while you were editing. Overwrite it or discard."
    : (state.error ?? syntaxHint ?? (isMultiline ? "⌘↵ Done · Esc Cancel" : "↵ Done · Esc Cancel"));

  const statusClass =
    isConflict || state.error
      ? "pages-equation-status is-error"
      : syntaxHint
        ? "pages-equation-status is-hint"
        : "pages-equation-status";

  return createPortal(
    <div
      ref={element}
      className={`math-popover${isConflict ? " is-conflict" : ""}`}
      style={position}
      role="dialog"
      aria-label="Edit equation"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel(true);
        }
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        {isMultiline ? (
          <textarea
            ref={(el) => {
              inputRef.current = el;
            }}
            className="math-popover-input"
            aria-label="LaTeX equation"
            rows={Math.max(2, Math.min(state.draft.split("\n").length, 8))}
            value={state.draft}
            onChange={(event) => handleChange(event.target.value)}
            onKeyDown={handleKeyDown}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        ) : (
          <input
            ref={(el) => {
              inputRef.current = el;
            }}
            type="text"
            className="math-popover-input"
            aria-label="LaTeX equation"
            placeholder="e^{i\pi} + 1 = 0"
            value={state.draft}
            onChange={(event) => handleChange(event.target.value)}
            onKeyDown={handleKeyDown}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        )}
        <div className="math-popover-footer">
          <span className={statusClass} aria-live="polite">
            {statusText}
          </span>
          <div className="pages-equation-card-actions">
            <button type="button" className="pages-equation-btn" onClick={() => onCancel(true)}>
              {isConflict ? (state.pos === null ? "Close" : "Discard") : "Cancel"}
            </button>
            {(!isConflict || state.pos !== null) && (
              <button
                type="button"
                className="pages-equation-btn pages-equation-btn-primary"
                onClick={() =>
                  onCommit({
                    allowEmptyRevert: false,
                    forceOverwrite: isConflict,
                    returnFocus: true,
                  })
                }
              >
                {isConflict ? "Overwrite" : "Done"}
              </button>
            )}
          </div>
        </div>
      </form>
    </div>,
    document.body,
  );
}
