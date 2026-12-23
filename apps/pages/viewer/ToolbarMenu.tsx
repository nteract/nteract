import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type MenuPosition = { left: number; top: number };
export type ToolbarMenuProps = {
  /** The trigger's accessible name, and the menu's unless `menuLabel` is set. */
  label: string;
  menuLabel?: string;
  title?: string;
  className: string;
  menuClassName: string;
  disabled?: boolean;
  /** Extra attributes for the trigger, such as its data-* state and style. */
  buttonProps?: import("react").ButtonHTMLAttributes<HTMLButtonElement> &
    Record<`data-${string}`, string | undefined>;
  trigger: import("react").ReactNode;
  /**
   * Move focus between the menu's enabled buttons with the arrow keys, Home
   * and End. Up and Down step between `[role="group"]` rows when the menu has
   * them, keeping the column. Leave it off for a body that handles its own
   * arrows (ColorPalette.tsx).
   */
  arrows?: boolean;
  children: (close: (focusTrigger?: boolean) => void) => import("react").ReactNode;
};

/**
 * A toolbar button that opens a menu under it. The press keeps the editor's
 * focus and selection, so a pick applies to what was selected. The menu is a
 * portal, placed under the button or over it when there's no room below, and
 * closes on a pick, Escape, Tab, a press outside, or when focus leaves it.
 */
export function ToolbarMenu({
  label,
  menuLabel = label,
  title = label,
  className,
  menuClassName,
  disabled = false,
  buttonProps,
  trigger,
  arrows = false,
  children,
}: ToolbarMenuProps) {
  const button: import("react").RefObject<HTMLButtonElement | null> = useRef(null);
  const menu: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState(null as MenuPosition | null);
  const close = (focus = false) => {
    setOpen(false);
    if (focus) button.current?.focus();
  };
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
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
  // Focus moves in the commit that shows the menu. A frame later, a key
  // pressed in between would reach the editor, and the menu would then take
  // focus back from wherever the person had moved it.
  useLayoutEffect(() => {
    if (!visible) return;
    const target = (menu.current?.querySelector('[aria-checked="true"]:not(:disabled)') ??
      menu.current?.querySelector("button:not(:disabled)")) as HTMLElement | null | undefined;
    target?.focus();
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
    if (
      !arrows ||
      !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
    )
      return;
    event.preventDefault();
    // The portal is a React child of the toolbar, which also handles arrows.
    event.stopPropagation();
    const enabled = (root: ParentNode) => [
      ...root.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    ];
    const items = enabled(event.currentTarget);
    const index = items.findIndex((item) => item === document.activeElement);
    if (!items.length) return;
    const step = (list: HTMLButtonElement[], from: number, by: number) =>
      list[(from + by + list.length) % list.length];
    if (event.key === "Home") return items[0].focus();
    if (event.key === "End") return items[items.length - 1].focus();
    const rows = [...event.currentTarget.querySelectorAll('[role="group"]')]
      .map(enabled)
      .filter((row) => row.length > 0);
    const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
    const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
    if (index < 0) return items[0].focus();
    if (!rows.length || !vertical) {
      // A plain list has no columns: Left and Right do nothing there.
      if (!rows.length && !vertical) return;
      return step(items, index, forward ? 1 : -1).focus();
    }
    const row = rows.findIndex((entry) => entry.includes(items[index]));
    // A button outside every row has no column to keep.
    if (row < 0) return step(items, index, forward ? 1 : -1).focus();
    const column = rows[row].indexOf(items[index]);
    const next = rows[(row + (forward ? 1 : -1) + rows.length) % rows.length];
    next[Math.min(column, next.length - 1)].focus();
  }
  return (
    <>
      <button
        {...buttonProps}
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            className={menuClassName}
            style={position ?? { visibility: "hidden" }}
            role="menu"
            aria-label={menuLabel}
            onKeyDown={keys}
            onBlur={(event) => {
              if (
                !event.currentTarget.contains(event.relatedTarget) &&
                event.relatedTarget !== button.current
              )
                close();
            }}
          >
            {children(close)}
          </div>,
          button.current?.closest("dialog") ?? document.body,
        )}
    </>
  );
}
