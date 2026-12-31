// A live table's column, row and whole-table menus: a button and a native popover, which
// the browser puts in the top layer (so the table's scroller can't clip it),
// closes on Escape or a press outside, and returns focus from.
import { Check } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

export function Menu({
  label,
  icon,
  className = "live-table-menu-button",
  children,
}: {
  label: string;
  icon: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  // Below the button, right edges aligned; above it when there is no room.
  useLayoutEffect(() => {
    if (!open) return;
    const at = button.current?.getBoundingClientRect();
    const own = menu.current;
    if (!at || !own) return;
    const { offsetWidth: width, offsetHeight: height } = own;
    const below = at.bottom + 4;
    const top = below + height > innerHeight - 8 ? Math.max(8, at.top - height - 4) : below;
    own.style.top = `${top}px`;
    own.style.left = `${Math.min(Math.max(8, at.right - width), innerWidth - width - 8)}px`;
    own.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [open]);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (event.key === "Tab") menu.current?.hidePopover();
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const from = items.indexOf(document.activeElement as HTMLElement);
    items[(from + step + items.length) % items.length]?.focus();
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        popoverTarget={id}
      >
        {icon}
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        aria-label={label}
        className="live-table-menu"
        onToggle={(event) => setOpen(event.newState === "open")}
        onKeyDown={keys}
        onClick={() => menu.current?.hidePopover()}
      >
        {open && children}
      </div>
    </>
  );
}

export function MenuItem({
  onSelect,
  checked,
  children,
}: {
  onSelect: () => void;
  /** Set for one of a group of choices. */
  checked?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={checked}
      onClick={onSelect}
    >
      {children}
      {checked && <Check size={14} aria-hidden="true" />}
    </button>
  );
}
