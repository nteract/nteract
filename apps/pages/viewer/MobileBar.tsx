import { useLayoutEffect, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ALargeSmall,
  Bold,
  Code as CodeIcon,
  Baseline,
  Image as ImageIcon,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  ListTodo,
  MessageSquarePlus,
  Plus,
  Redo2,
  Strikethrough,
  Table,
  TextSearch,
  TextSelect,
  Rows3,
  Columns3,
  Trash2,
  Undo2,
} from "lucide-react";
import { MOBILE_COMMENT_HINT, MOBILE_COMMENT_LABELS } from "./mobile-comment.ts";

import { ColorPalette, type ColorState, type PickColor } from "./ColorPalette.tsx";

export type MobileActionEntry = [string, string, import("lucide-react").LucideIcon];
export type MobileFormatState = ColorState & {
  atom?: import("./WordgardEditor.tsx").EditorFormatSnapshot["atom"];
  nodeSelected?: boolean;
  codeBlock?: boolean;
  undo?: boolean;
  redo?: boolean;
  link?: boolean;
  table?: boolean;
  image?: boolean;
  bold?: boolean;
  italic?: boolean;
  bullet?: boolean;
  style?: string;
  commentScope?: import("./mobile-comment.ts").MobileCommentScope;
  [key: string]: unknown;
};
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

const MARK_ACTIONS: MobileActionEntry[] = [
  ["bold", "Bold", Bold],
  ["italic", "Italic", Italic],
  ["strike", "Strikethrough", Strikethrough],
  ["code", "Inline code", CodeIcon],
  ["colors", "Text color and highlight", Baseline],
];
const LIST_ACTIONS: MobileActionEntry[] = [
  ["bullet", "Bulleted list", List],
  ["ordered", "Numbered list", ListOrdered],
  ["task", "Task list", ListTodo],
];
const HISTORY_ACTIONS: MobileActionEntry[] = [
  ["undo", "Undo", Undo2],
  ["redo", "Redo", Redo2],
];
const INSERT_ACTIONS: MobileActionEntry[] = [
  ["image", "Insert image or dataset", ImageIcon],
  ["table", "Insert table", Table],
  ["link", "Link", LinkIcon],
];
// Inside a table, Insert table gives way to row and column actions: a phone
// keyboard has no Tab to append a row, and the desktop Table menu isn't shown.

export const TABLE_ACTIONS: MobileActionEntry[] = [
  ["row-after", "Insert row below", Rows3],
  ["row-before", "Insert row above", Rows3],
  ["column-after", "Insert column right", Columns3],
  ["column-before", "Insert column left", Columns3],
  ["row-delete", "Delete row", Trash2],
  ["column-delete", "Delete column", Trash2],
];

/** The bar's buttons while text is selected, between which Comment stays put. */
const SELECTION_ACTIONS: MobileActionEntry[] = [
  ["bold", "Bold", Bold],
  ["italic", "Italic", Italic],
  ["link", "Link", LinkIcon],
];
/** Text styles as the format menu's one-row buttons show them. */
const STYLE_LABELS: Record<string, string> = {
  p: "Text",
  h1: "H1",
  h2: "H2",
  h3: "H3",
  code: "Code",
};
/** A style button's name starts with the text it shows, for voice control. */
const styleName = (value: string, label: string) =>
  STYLE_LABELS[value] && STYLE_LABELS[value] !== label ? `${STYLE_LABELS[value]}, ${label}` : label;
// Off inside a code block: code text carries no marks.
const MARKS = new Set(["bold", "italic", "strike", "code", "colors", "link"]);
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
  // With a node selected (an image, a dataframe, a rule, an unknown block),
  // the text style, marks, lists and every Insert entry but the image are off:
  // Insert table and Link would replace the node, the lists would wrap it, and
  // the marks don't apply to it. That includes an image inside a table cell,
  // so row and column actions are off then too, as on desktop.
  const nodeSelected = !!format?.atom || !!format?.nodeSelected;
  const textSelected = format?.commentScope === "selection" && !nodeSelected;

  const enabled = (name: string) => {
    if (!editable || (format?.codeBlock && MARKS.has(name))) return false;
    if (name === "image") return true;
    // Select works on a paragraph's text, so it needs some.
    if (name === "select") return !nodeSelected && format?.commentScope !== "none";
    if (name === "undo" || name === "redo") return !!format?.[name];
    if (nodeSelected) return false;
    return name === "link" ? !!format?.link : name !== "table" || !format?.table;
  };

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

  const barButton = ([name, label, Icon]: MobileActionEntry, toggles = false) => (
    <button
      key={name}
      type="button"
      className={`mobile-bar-button${toggles && format?.[name] ? " is-active" : ""}`}
      aria-label={label}
      aria-pressed={toggles ? !!format?.[name] : undefined}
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
  const formatItem = ([name, label, Icon]: MobileActionEntry) => {
    const toggles = name !== "colors" && name !== "undo" && name !== "redo";
    return (
      <button
        key={name}
        type="button"
        role={toggles ? "menuitemcheckbox" : "menuitem"}
        data-name={name}
        className={toggles && format?.[name] ? "is-active" : undefined}
        aria-label={label}
        aria-checked={toggles ? !!format?.[name] : undefined}
        aria-haspopup={name === "colors" ? "menu" : undefined}
        disabled={!enabled(name)}
        onPointerDown={keep}
        onClick={() => pick(name)}
      >
        <Icon size={20} aria-hidden="true" />
      </button>
    );
  };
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
      {format?.expandedTable ? null : textSelected ? (
        <>
          {barButton(["select", "Select more", TextSelect])}
          {SELECTION_ACTIONS.map((entry) => barButton(entry, entry[0] !== "link"))}
          {menuButton("colors", "Text color and highlight", Baseline)}
        </>
      ) : (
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
          {barButton(["undo", "Undo", Undo2])}
          {barButton(["select", "Select word", TextSelect])}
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
            <>
              <div className="mobile-bar-row" role="group" aria-label="Text style">
                {styles.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="menuitemradio"
                    className={(format?.style ?? "p") === value ? "is-active" : undefined}
                    aria-label={styleName(value, label)}
                    aria-checked={(format?.style ?? "p") === value}
                    disabled={!editable || !!format?.table || nodeSelected}
                    onPointerDown={keep}
                    onClick={() => {
                      setMenu(null);
                      onStyle(value);
                    }}
                  >
                    {STYLE_LABELS[value] ?? label}
                  </button>
                ))}
              </div>
              <div className="mobile-bar-row" role="group" aria-label="Format">
                {MARK_ACTIONS.map(formatItem)}
              </div>
              <div className="mobile-bar-row" role="group" aria-label="Lists and history">
                {LIST_ACTIONS.map(formatItem)}
                {HISTORY_ACTIONS.map(formatItem)}
              </div>
            </>
          )}
          {menu === "insert" &&
            INSERT_ACTIONS.flatMap((entry) =>
              entry[0] === "table" && format?.table ? TABLE_ACTIONS : [entry],
            ).map(([name, label, Icon]) => (
              <button
                key={name}
                type="button"
                role="menuitem"
                disabled={!enabled(name)}
                onPointerDown={keep}
                onClick={() => pick(name)}
              >
                <Icon size={18} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
        </div>
      )}
      <p className="mobile-bar-hint" role="status">
        {hint}
      </p>
    </div>,
    document.body,
  );
}
