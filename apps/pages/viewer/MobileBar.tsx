import { useLayoutEffect, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ALargeSmall, MessageSquarePlus, Plus, TextSearch } from "lucide-react";
import { MOBILE_COMMENT_HINT, MOBILE_COMMENT_LABELS } from "./mobile-comment.ts";

import { ColorPalette, type PickColor } from "./ColorPalette.tsx";
import { FormatGrid } from "./FormatGrid.tsx";
import {
  COLORS,
  REDO,
  LIST_COMMANDS,
  MARK_COMMANDS,
  SELECTION_COMMANDS,
  UNDO,
  commandEnabled,
  insertCommands,
  toggles,
  type FormatCommand,
  type FormatState,
} from "./format-commands.ts";

export type MobileFormatState = FormatState;
export type MobileBarProps = {
  format?: MobileFormatState | null;
  editable: boolean;
  styles: ReadonlyArray<[string, string]>;
  onColor: PickColor;
  onRun: (name: string) => void;
  onStyle: (style: string) => void;
  onImage: () => void;
  imageAlignmentControl?: import("react").ReactNode;
  onComment: () => boolean;
  /** A pointer went down on the bar. */
  onPress?: () => void;
  /** Leave the editor for the Go to sheet. */
  onGoTo?: () => void;
  onFocusChange?: (focused: boolean) => void;
  barRef: import("react").RefObject<HTMLDivElement | null>;
  editorDom?: HTMLElement | null;
};

export type MobileMenu = "format" | "insert" | "colors";

// The format menu is two rows (FormatGrid.tsx): the text styles, then one of
// these. While typing, the marks and color; the lists are in Insert. With text
// selected the bar itself holds Bold, Italic and color and has no Insert, so
// the row holds the other marks and the lists.
const TYPING_ROWS = [{ label: "Format", commands: [...MARK_COMMANDS, COLORS] }];
const SELECTION_ROWS = [
  {
    label: "Format and lists",
    commands: [
      ...MARK_COMMANDS.filter((command) => !SELECTION_COMMANDS.includes(command)),
      ...LIST_COMMANDS,
    ],
  },
];
const isList = (name?: string) => LIST_COMMANDS.some((entry) => entry[0] === name);
const HINT_MS = 3000;

/**
 * The compact bar for narrow touch screens. It's fixed to the bottom of the
 * visual viewport (--vv-bottom), so it rides above the iOS keyboard and its
 * accessory row. Buttons keep the editor focused, so the keyboard stays up
 * while formatting. Go to is the way out of the Page from here, within a
 * thumb's reach; it's the one button that leaves the editor. A maximized table has no Go to: leaving the table closes it, and
 * its own header holds the way out.
 *
 * With text selected, the buttons that act on a selection take the place of Go
 * to, Insert and Undo. Comment keeps its place in both: it opens the composer
 * for the selection or, with none, the caret's paragraph (mobile-comment.ts).
 */
export function MobileBar({
  format,
  editable,
  styles,
  onColor,
  onRun,
  onStyle,
  onImage,
  imageAlignmentControl,
  onComment,
  onPress,
  onGoTo,
  onFocusChange,
  barRef,
  editorDom,
}: MobileBarProps) {
  const [menu, setMenu] = useState<MobileMenu | null>(null);
  const [hint, setHint] = useState("");
  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(""), HINT_MS);
    return () => clearTimeout(timer);
  }, [hint]);

  // The button that opened the menu: Escape returns focus to it. Colors opened
  // from the format menu goes back there first.
  const opener: import("react").RefObject<HTMLButtonElement | null> = useRef(null);
  const formatButton: import("react").RefObject<HTMLButtonElement | null> = useRef(null);
  const fromFormat = useRef(false);

  const surface: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  useEffect(() => {
    if (!menu) return;

    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      const trigger = target?.closest?.('[aria-haspopup="menu"]');
      if (!surface.current?.contains(target) && !(trigger && barRef.current?.contains(trigger)))
        setMenu(null);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [menu, barRef]);
  // Escape returns keyboard focus to the menu's button. Keep the bar mounted
  // even after the menu closes and the editor has reported losing focus.
  useEffect(() => {
    onFocusChange?.(!!menu || !!barRef.current?.contains(document.activeElement));
  }, [menu, barRef, onFocusChange]);
  // The bar belongs to one editor. When focus moves anywhere else, by pointer,
  // keyboard or code (into a Reply composer, the title), close the menu and
  // let the bar go, so no command can reach this editor from there.
  useEffect(() => {
    const away = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (barRef.current?.contains(target) || editorDom?.contains(target)) return;
      setMenu(null);
      onFocusChange?.(false);
    };
    document.addEventListener("focusin", away, true);
    return () => document.removeEventListener("focusin", away, true);
  }, [barRef, editorDom, onFocusChange]);

  const keep = (event: import("react").PointerEvent) => event.preventDefault();
  // With a node selected, the buttons that act on a selection don't show:
  // none of them applies to it (commandEnabled in format-commands.ts).
  const nodeSelected = !!format?.atom || !!format?.nodeSelected;
  const textSelected = format?.commentScope === "selection" && !nodeSelected;

  const enabled = (name: string) => commandEnabled(name, format, editable);

  const open = (next: MobileMenu) => (event: import("react").MouseEvent<HTMLButtonElement>) => {
    opener.current = event.currentTarget;
    fromFormat.current = false;
    setMenu(menu === next ? null : next);
  };
  // Keep keyboard focus inside the bar while replacing menu items. A touch
  // pick leaves focus in the editor so its software keyboard stays open.
  function switchMenu(next: "colors" | "format") {
    if (surface.current?.contains(document.activeElement)) surface.current.focus();
    fromFormat.current = next === "colors";
    setMenu(next);
  }
  useLayoutEffect(() => {
    const el = surface.current;
    if (el && document.activeElement === el) {
      const back = menu === "format" && el.querySelector<HTMLButtonElement>('[data-name="colors"]');
      const selected = el.querySelector<HTMLButtonElement>('button[aria-checked="true"]');
      (back || selected || el.querySelector("button"))?.focus();
    }
  }, [menu]);
  // Insert belongs to the caret's buttons and the selection's colors to the
  // selection's, so a menu doesn't outlive the button that opened it.
  useEffect(() => setMenu(null), [textSelected]);
  const pick = (name: string) => {
    if (name === "colors") return switchMenu("colors");
    setMenu(null);
    if (name === "image") onImage();
    else onRun(name);
  };

  const barButton = ([name, label, Icon]: FormatCommand) => (
    <button
      key={name}
      type="button"
      className={`mobile-bar-button${toggles(name) && format?.[name] ? " is-active" : ""}`}
      aria-label={label}
      aria-pressed={toggles(name) ? !!format?.[name] : undefined}
      disabled={!enabled(name)}
      onPointerDown={keep}
      onClick={() => {
        setMenu(null);
        onRun(name);
      }}
    >
      <Icon size={20} aria-hidden="true" />
    </button>
  );
  const menuButton = (
    name: MobileMenu,
    label: string,
    Icon: import("lucide-react").LucideIcon,
    ref?: import("react").RefObject<HTMLButtonElement | null>,
  ) => (
    <button
      key={name}
      ref={ref}
      type="button"
      className="mobile-bar-button"
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={menu === name}
      disabled={!editable || (name === "colors" && !enabled("colors"))}
      onPointerDown={keep}
      onClick={open(name)}
    >
      <Icon size={20} aria-hidden="true" />
    </button>
  );
  const menuLabel = {
    format: "More formatting",
    insert: "Insert",
    colors: "Text color and highlight",
  };
  return createPortal(
    <div
      ref={barRef}
      className="mobile-bar"
      role="toolbar"
      aria-label="Text formatting"
      // iOS takes focus from the editor on the mouse events it sends after a
      // touch, whatever pointerdown did. Refuse those too, and tell the editor
      // a press began while it still has focus, in case focus goes anyway.
      onPointerDownCapture={() => onPress?.()}
      onMouseDown={(event) => {
        if (!(event.target as Element).closest("select, input")) event.preventDefault();
      }}
      onFocus={() => onFocusChange?.(true)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (event.currentTarget.contains(next)) return;
        // Back to the editor keeps the bar; the editor's own focus shows it.
        if (!editorDom?.contains(next)) setMenu(null);
        onFocusChange?.(false);
      }}
    >
      {textSelected ? (
        <>
          {SELECTION_COMMANDS.map(barButton)}
          {menuButton("colors", COLORS[1], COLORS[2])}
        </>
      ) : format?.expandedTable ? null : (
        <button
          type="button"
          className="mobile-bar-button"
          aria-label="Go to"
          aria-haspopup="dialog"
          onPointerDown={keep}
          onClick={() => {
            setMenu(null);
            onGoTo?.();
          }}
        >
          <TextSearch size={20} aria-hidden="true" />
        </button>
      )}
      {format?.image && imageAlignmentControl}
      {menuButton("format", "More formatting", ALargeSmall, formatButton)}
      {!textSelected && (
        <>
          {menuButton("insert", "Insert", Plus)}
          {barButton(UNDO)}
          {barButton(REDO)}
        </>
      )}
      <span className="mobile-bar-spacer" />
      <button
        type="button"
        className="mobile-bar-button mobile-bar-comment"
        aria-label={MOBILE_COMMENT_LABELS[format?.commentScope ?? "none"]}
        disabled={!editable}
        onPointerDown={keep}
        onClick={() => {
          setMenu(null);
          setHint(onComment() ? "" : MOBILE_COMMENT_HINT);
        }}
      >
        <MessageSquarePlus size={20} aria-hidden="true" />
        <span>Comment</span>
      </button>
      {menu && (
        <div
          ref={surface}
          className={`mobile-bar-menu${menu === "format" ? " mobile-bar-format" : ""}${menu === "insert" ? " mobile-bar-insert" : ""}`}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            if (menu === "colors" && fromFormat.current) switchMenu("format");
            else {
              // The opener leaves with the selection buttons when a selection
              // collapses; the format button is in both sets.
              (opener.current?.isConnected ? opener : formatButton).current?.focus();
              setMenu(null);
            }
          }}
          role="menu"
          aria-label={menuLabel[menu]}
        >
          {menu === "colors" && (
            <ColorPalette
              format={format}
              onPick={(kind, value) => {
                setMenu(null);
                onColor(kind, value);
              }}
            />
          )}
          {menu === "format" && (
            <FormatGrid
              format={format}
              editable={editable}
              styles={styles}
              rows={textSelected ? SELECTION_ROWS : TYPING_ROWS}
              onStyle={(value) => {
                setMenu(null);
                onStyle(value);
              }}
              onPick={pick}
            />
          )}
          {menu === "insert" &&
            [...insertCommands(format), ...LIST_COMMANDS].map(([name, label, Icon], index, all) => {
              const list = isList(name);
              return (
                <button
                  key={name}
                  type="button"
                  role={list ? "menuitemcheckbox" : "menuitem"}
                  className={
                    [
                      list && format?.[name] && "is-active",
                      list && index > 0 && !isList(all[index - 1][0]) && "starts-group",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  aria-checked={list ? !!format?.[name] : undefined}
                  disabled={!enabled(name)}
                  onPointerDown={keep}
                  onClick={() => pick(name)}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
        </div>
      )}
      <p className="mobile-bar-hint" role="status">
        {hint}
      </p>
    </div>,
    document.body,
  );
}
