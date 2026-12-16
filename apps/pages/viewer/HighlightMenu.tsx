import { useLayoutEffect, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Baseline } from "lucide-react";
import { ColorPalette, type ColorState, type PickColor } from "./ColorPalette.tsx";
export type MenuPosition = { left: number; top: number };
export type CustomStyle = import("react").CSSProperties & Record<string, string | undefined>;
export type HighlightMenuProps = {
  format?: ColorState | null;
  editable: boolean;
  onPick: PickColor;
};

export function HighlightMenu({ format, editable, onPick }: HighlightMenuProps) {
  const current = format?.highlight;
  const button: import("react").RefObject<HTMLButtonElement | null> = useRef(null);

  const menu: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState(null as MenuPosition | null);
  const close = (focus = false) => {
    setOpen(false);
    if (focus) button.current?.focus();
  };
  useEffect(() => {
    if (!editable) setOpen(false);
  }, [editable]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = button.current?.getBoundingClientRect();
      const size = menu.current?.getBoundingClientRect();
      if (rect && size)
        setPosition({
          left: Math.max(8, Math.min(rect.left, innerWidth - size.width - 8)),
          top: Math.max(
            8,
            rect.bottom + 6 + size.height <= innerHeight - 8
              ? rect.bottom + 6
              : rect.top - size.height - 6,
          ),
        });
    };
    place();

    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) close();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
    };
  }, [open]);
  const visible = open && position !== null;
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      const target = (menu.current?.querySelector('[aria-checked="true"]') ??
        menu.current?.querySelector("button")) as HTMLElement | null | undefined;
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  function keys(event: import("react").KeyboardEvent<HTMLDivElement>) {
    // Tab proceeds from the toolbar trigger, not the end of the portal.
    if (event.key === "Tab") return close(true);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key))
      return;
    event.preventDefault();
    // The portal is a React child of the toolbar, which also handles arrows.
    event.stopPropagation();
    const items = menu.current ? [...menu.current.querySelectorAll("button:not(:disabled)")] : [];
    const index = document.activeElement ? items.indexOf(document.activeElement) : -1;
    const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
    if (vertical) {
      const rows = menu.current?.querySelectorAll('[role="group"]');
      if (!rows || rows.length !== 2) return;
      const row = rows[0].contains(document.activeElement) ? 0 : 1;
      const column = [...rows[row].querySelectorAll("button")].findIndex(
        (button) => button === document.activeElement,
      );
      const other = rows[1 - row].querySelectorAll("button");
      other[Math.min(column, other.length - 1)]?.focus();
      return;
    }
    const forward = event.key === "ArrowRight";
    const next = items[
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (index + (forward ? 1 : -1) + items.length) % items.length
    ] as HTMLElement | undefined;
    next?.focus();
  }
  const swatch = current && !current.startsWith("#") ? current : null;

  const customStyle: CustomStyle | undefined = current?.startsWith("#")
    ? { "--pages-highlight-custom": current }
    : undefined;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={`toolbar-button highlight-button${current || format?.textColor ? " is-active" : ""}`}
        aria-label="Text color and highlight"
        title="Text color and highlight (⌘⇧H to toggle highlight)"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!editable}
        data-highlight={swatch ?? (current ? "custom" : undefined)}
        style={customStyle}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        <Baseline data-text-color={format?.textColor ?? undefined} size={18} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            className="pages-highlight-menu"
            style={position ?? { visibility: "hidden" }}
            role="menu"
            aria-label="Text color and highlight"
            onKeyDown={keys}
            onBlur={(event) => {
              if (
                !event.currentTarget.contains(event.relatedTarget) &&
                event.relatedTarget !== button.current
              )
                close();
            }}
          >
            <ColorPalette
              format={format}
              onPick={(kind, value) => {
                close();
                onPick(kind, value);
              }}
            />
          </div>,
          button.current?.closest("dialog") ?? document.body,
        )}
    </>
  );
}
