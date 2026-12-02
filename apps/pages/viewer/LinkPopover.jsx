// @ts-check
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDownRight, ExternalLink, Pencil, Unlink, X } from "lucide-react";
import { linkDestination } from "./link-destination.mjs";
import { inAppLink } from "./heading-links.mjs";
import { linkMenuOpened } from "./link-menu.mjs";
import "./link-popover.css";

/**
 * @typedef {{ left: number; top: number; visibility?: "hidden" | "visible" }} PopoverPosition
 * @typedef {{
 *   getAnchorRect: () => DOMRect | { left: number; bottom: number } | null | undefined;
 *   target: { attrs: { href: string; title?: string | null } };
 *   editable: boolean;
 *   editing: boolean;
 *   onEdit: () => void;
 *   onChange: (next: string | null) => boolean;
 *   onClose: (refocus: boolean) => void;
 * }} LinkPopoverProps
 */

/** @param {LinkPopoverProps} props */
export function LinkPopover({
  getAnchorRect,
  target,
  editable,
  editing,
  onEdit,
  onChange,
  onClose,
}) {
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const element = useRef(null);
  const [href, setHref] = useState(target.attrs.href);
  const [error, setError] = useState("");
  /** @type {PopoverPosition} */
  const initialPosition = { left: 12, top: 12, visibility: "hidden" };
  const [position, setPosition] = useState(initialPosition);
  const destination = linkDestination(target.attrs.href, location.href);
  // A link to this app opens in place (HeadingAnchors follows the click);
  // one to a heading on this Page reads as going there.
  const inApp = destination ? inAppLink(destination, location.href) : null;
  const toSection = !!inApp?.samePage && !!inApp.anchor;
  const positioned = position.visibility !== "hidden";
  // A Page-link card closes while this menu shows (page-link-card.mjs).
  useEffect(() => linkMenuOpened(), []);
  useEffect(() => {
    setHref(target.attrs.href);
    setError("");
  }, [target.attrs.href]);
  useLayoutEffect(() => {
    if (!positioned) return;
    const control = /** @type {HTMLElement | null | undefined} */ (
      element.current?.querySelector(
        editing ? "input" : ".link-popover-actions a, .link-popover-actions button",
      )
    );
    control?.focus({ preventScroll: true });
    if (editing) {
      const input = /** @type {HTMLInputElement | null | undefined} */ (control);
      input?.select();
    }
  }, [editing, positioned]);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const place = () => {
      const anchor = getAnchorRect();
      if (!element.current || !anchor) return;
      const viewport = window.visualViewport;
      const left = (viewport?.offsetLeft ?? 0) + 12;
      const top = (viewport?.offsetTop ?? 0) + 12;
      const right = left + (viewport?.width ?? innerWidth) - 24;
      const bottom = top + (viewport?.height ?? innerHeight) - 24;
      const bounds = element.current.getBoundingClientRect();
      setPosition({
        left: Math.max(left, Math.min(anchor.left, right - bounds.width)),
        top: Math.max(top, Math.min(anchor.bottom + 8, bottom - bounds.height)),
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
  }, [getAnchorRect]);
  useEffect(() => {
    /** @param {PointerEvent} event */
    const outside = (event) => {
      const eventTarget = /** @type {Node | null} */ (event.target);
      if (!element.current?.contains(eventTarget)) onClose(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [onClose]);
  /** @param {string | null} next */
  function change(next) {
    try {
      if (onChange(next)) onClose(true);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    }
  }
  return createPortal(
    <div
      ref={element}
      className="link-popover"
      style={position}
      role="dialog"
      aria-label="Link"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose(true);
        }
      }}
    >
      <div className="link-popover-header">
        <span title={target.attrs.href}>{target.attrs.href}</span>
        <button type="button" aria-label="Close link menu" onClick={() => onClose(true)}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {editing && editable ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            change(href.trim());
          }}
        >
          <label>
            Link address
            <input
              type="text"
              value={href}
              onChange={(event) => {
                setHref(event.target.value);
                setError("");
              }}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-invalid={!!error}
            />
          </label>
          {error && (
            <p className="link-error" role="alert">
              {error}
            </p>
          )}
          <div className="link-popover-actions">
            <button type="submit">Save link</button>
            <button type="button" onClick={() => onClose(true)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="link-popover-actions">
          {destination && (
            <a
              href={destination}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => {
                if (inApp) onClose(false);
              }}
            >
              {toSection ? (
                <>
                  <ArrowDownRight size={16} aria-hidden="true" /> Go to section
                </>
              ) : (
                <>
                  <ExternalLink size={16} aria-hidden="true" /> Open link
                </>
              )}
            </a>
          )}
          {editable && (
            <button type="button" onClick={onEdit}>
              <Pencil size={16} aria-hidden="true" /> Edit link
            </button>
          )}
          {editable && (
            <button type="button" onClick={() => change(null)}>
              <Unlink size={16} aria-hidden="true" /> Remove link
            </button>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
