import { exceptionMessage } from "./error-message.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDownRight, ExternalLink, Pencil, Unlink, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { linkDestination } from "./link-destination.ts";
import { inAppLink } from "./heading-links.ts";
import { linkMenuOpened } from "./link-menu.ts";
import { PageLinkSummary } from "./PageLinkCard.tsx";
import { keepAboveSheet, usePhoneSheet } from "./phone-sheet.ts";
import "./link-popover.css";

export type PopoverPosition = { left: number; top: number; visibility?: "hidden" | "visible" };
export type LinkPopoverProps = {
  getAnchorRect: () => DOMRect | { left: number; bottom: number } | null | undefined;
  target: { attrs: { href: string; title?: string | null } };
  editable: boolean;
  editing: boolean;
  onEdit: () => void;
  onChange: (next: string | null) => boolean;
  onClose: (refocus: boolean) => void;
};

export function LinkPopover({
  getAnchorRect,
  target,
  editable,
  editing,
  onEdit,
  onChange,
  onClose,
}: LinkPopoverProps) {
  const element: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const [href, setHref] = useState(target.attrs.href);
  const [error, setError] = useState("");

  const initialPosition: PopoverPosition = { left: 12, top: 12, visibility: "hidden" };
  const [position, setPosition] = useState(initialPosition);
  const destination = linkDestination(target.attrs.href, location.href);
  // A link to this app opens in place (HeadingAnchors follows the click);
  // one to a heading on this Page reads as going there.
  const inApp = destination ? inAppLink(destination, location.href) : null;
  const toSection = !!inApp?.samePage && !!inApp.anchor;
  const phone = usePhoneSheet();
  const positioned = phone || position.visibility !== "hidden";
  const anchorRect = useRef(getAnchorRect);
  anchorRect.current = getAnchorRect;
  // A Page-link card closes while this menu shows (page-link-card.ts).
  useEffect(() => linkMenuOpened(), []);
  useEffect(() => {
    setHref(target.attrs.href);
    setError("");
  }, [target.attrs.href]);
  useLayoutEffect(() => {
    if (!positioned) return;
    const control = element.current?.querySelector(
      editing ? "input" : ".link-popover-actions a, .link-popover-actions button",
    ) as HTMLElement | null | undefined;
    control?.focus({ preventScroll: true });
    if (editing) {
      const input = control as HTMLInputElement | null | undefined;
      input?.select();
    }
  }, [editing, positioned]);
  useEffect(() => {
    if (!phone || !element.current) return;
    return keepAboveSheet(element.current, () => {
      const rect = anchorRect.current();
      return rect && { top: "top" in rect ? rect.top : rect.bottom, bottom: rect.bottom };
    });
  }, [phone]);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node || phone) return;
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
  }, [getAnchorRect, phone]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const eventTarget = event.target as Node | null;
      if (!element.current?.contains(eventTarget)) onClose(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [onClose]);

  function change(next: string | null) {
    try {
      if (onChange(next)) onClose(true);
    } catch (problem) {
      setError(exceptionMessage(problem));
    }
  }
  const address = <span title={target.attrs.href}>{target.attrs.href}</span>;
  return createPortal(
    <div
      ref={element}
      className={phone ? "link-popover phone-sheet" : "link-popover"}
      style={phone ? undefined : position}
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
        {phone && !editing ? (
          <PageLinkSummary href={target.attrs.href}>{address}</PageLinkSummary>
        ) : (
          address
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label="Close link menu"
          onClick={() => onClose(true)}
        >
          <X size={16} aria-hidden="true" />
        </Button>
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
            <Input
              type="text"
              className="text-base sm:text-sm"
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
            <Button type="submit" size="sm">
              Save link
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => onClose(true)}>
              Cancel
            </Button>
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
