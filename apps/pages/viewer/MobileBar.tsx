import { useLayoutEffect, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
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
  MoreHorizontal,
  Redo2,
  Strikethrough,
  Table,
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
  onFocusChange?: (focused: boolean) => void;
  barRef: import("react").RefObject<HTMLDivElement | null>;
  editorDom?: HTMLElement | null;
};

// Overflow actions, in the order the mockup shows them.

const MORE: MobileActionEntry[] = [
  ["colors", "Text color and highlight", Baseline],
  ["undo", "Undo", Undo2],
  ["redo", "Redo", Redo2],
  ["ordered", "Numbered list", ListOrdered],
  ["task", "Task list", ListTodo],
  ["strike", "Strikethrough", Strikethrough],
  ["code", "Inline code", CodeIcon],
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

const PRIMARY_ACTIONS: MobileActionEntry[] = [
  ["bold", "Bold", Bold],
  ["italic", "Italic", Italic],
  ["bullet", "Bulleted list", List],
];
// Off inside a code block: code text carries no marks.
const MARKS = new Set(["bold", "italic", "strike", "code", "colors", "link"]);
const HINT_MS = 3000;

/**
 * The compact formatting bar for narrow touch screens. It's fixed to the
 * bottom of the visual viewport (--vv-bottom), so it rides above the iOS
 * keyboard and its accessory row. Buttons keep the editor focused, so the
 * keyboard stays up while formatting.
 *
 * Every button here acts on the editor. Comment opens the composer for the
 * selection or, with none, the caret's paragraph (see mobile-comment.ts).
 * Showing the open comments is the header's Comments button.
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
  onFocusChange,
  barRef,
  editorDom,
}: MobileBarProps) {
  const [more, setMore] = useState<"actions" | "colors" | null>(null);
  const [hint, setHint] = useState("");
  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(""), HINT_MS);
    return () => clearTimeout(timer);
  }, [hint]);

  const moreButton: import("react").RefObject<HTMLButtonElement | null> = useRef(null);

  const menu: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  useEffect(() => {
    if (!more) return;

    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!menu.current?.contains(target) && !moreButton.current?.contains(target)) setMore(null);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [more]);
  // Escape returns keyboard focus to More. Keep the bar mounted even after
  // the menu closes and the editor has reported losing focus.
  useEffect(() => {
    onFocusChange?.(!!more || !!barRef.current?.contains(document.activeElement));
  }, [more, barRef, onFocusChange]);
  // The bar belongs to one editor. When focus moves anywhere else, by pointer,
  // keyboard or code (into a Reply composer, the title), close the menu and
  // let the bar go, so no command can reach this editor from there.
  useEffect(() => {
    const away = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (barRef.current?.contains(target) || editorDom?.contains(target)) return;
      setMore(null);
      onFocusChange?.(false);
    };
    document.addEventListener("focusin", away, true);
    return () => document.removeEventListener("focusin", away, true);
  }, [barRef, editorDom, onFocusChange]);

  const keep = (event: import("react").PointerEvent) => event.preventDefault();
  // With a node selected (an image, a dataframe, a rule, an unknown block),
  // the text style, marks, lists and every More entry but undo and redo are
  // off: Insert table and Link would replace the node, the lists would wrap
  // it, and the marks don't apply to it. That includes an image inside a
  // table cell, so row and column actions are off then too, as on desktop.
  const nodeSelected = !!format?.atom || !!format?.nodeSelected;

  const inCode = (name: string) => !!format?.codeBlock && MARKS.has(name);

  const enabled = (name: string) =>
    editable &&
    !inCode(name) &&
    (name === "undo" || name === "redo"
      ? !!format?.[name]
      : !nodeSelected && (name === "link" ? !!format?.link : name !== "table" || !format?.table));

  // Keep keyboard focus inside the bar while replacing menu items. A touch
  // pick leaves focus in the editor so its software keyboard stays open.
  function switchMenu(next: "colors" | "actions") {
    if (menu.current?.contains(document.activeElement)) menu.current.focus();
    setMore(next);
  }
  useLayoutEffect(() => {
    const el = menu.current;
    if (el && document.activeElement === el) {
      const selected = el.querySelector<HTMLButtonElement>('button[aria-checked="true"]');
      (selected ?? el.querySelector("button"))?.focus();
    }
  }, [more]);
  const pick = (name: string) => {
    if (name === "colors") return switchMenu("colors");
    setMore(null);
    onRun(name);
  };
  return createPortal(
    <div
      ref={barRef}
      className="mobile-bar"
      role="toolbar"
      aria-label="Text formatting"
      onFocus={() => onFocusChange?.(true)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (event.currentTarget.contains(next)) return;
        // Back to the editor keeps the bar; the editor's own focus shows it.
        if (!editorDom?.contains(next)) setMore(null);
        onFocusChange?.(false);
      }}
    >
      {format?.image ? (
        imageAlignmentControl
      ) : (
        <select
          className="mobile-bar-style"
          aria-label="Text style"
          disabled={!editable || format?.table || nodeSelected}
          value={format?.style ?? "p"}
          onChange={(event) => onStyle(event.target.value)}
        >
          {styles.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      )}
      {PRIMARY_ACTIONS.map(([name, label, Icon]) => (
        <button
          key={name}
          type="button"
          className={`mobile-bar-button${format?.[name] ? " is-active" : ""}`}
          aria-label={label}
          aria-pressed={!!format?.[name]}
          disabled={!editable || nodeSelected || inCode(name)}
          onPointerDown={keep}
          onClick={() => onRun(name)}
        >
          <Icon size={20} aria-hidden="true" />
        </button>
      ))}
      <button
        type="button"
        className="mobile-bar-button"
        aria-label="Insert image or dataset"
        disabled={!editable}
        onPointerDown={keep}
        onClick={onImage}
      >
        <ImageIcon size={20} aria-hidden="true" />
      </button>
      <span className="mobile-bar-spacer" />
      <button
        type="button"
        className="mobile-bar-button"
        aria-label={MOBILE_COMMENT_LABELS[format?.commentScope ?? "none"]}
        disabled={!editable}
        onPointerDown={keep}
        onClick={() => {
          setMore(null);
          setHint(onComment() ? "" : MOBILE_COMMENT_HINT);
        }}
      >
        <MessageSquarePlus size={20} aria-hidden="true" />
      </button>
      <button
        ref={moreButton}
        type="button"
        className="mobile-bar-button"
        aria-label="More formatting"
        aria-haspopup="menu"
        aria-expanded={!!more}
        disabled={!editable}
        onPointerDown={keep}
        onClick={() => setMore(more ? null : "actions")}
      >
        <MoreHorizontal size={20} aria-hidden="true" />
      </button>
      {more && (
        <div
          ref={menu}
          className="mobile-bar-menu"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            if (more === "colors") switchMenu("actions");
            else {
              moreButton.current?.focus();
              setMore(null);
            }
          }}
          role="menu"
          aria-label={more === "colors" ? "Text color and highlight" : "More formatting"}
        >
          {more === "colors" ? (
            <ColorPalette
              format={format}
              onPick={(kind, value) => {
                setMore(null);
                onColor(kind, value);
              }}
            />
          ) : (
            (format?.table
              ? MORE.flatMap((entry) => (entry[0] === "table" ? TABLE_ACTIONS : [entry]))
              : MORE
            ).map(([name, label, Icon]) => (
              <button
                key={name}
                type="button"
                role="menuitem"
                aria-haspopup={name === "colors" ? "menu" : undefined}
                disabled={!enabled(name)}
                onPointerDown={keep}
                onClick={() => pick(name)}
              >
                <Icon size={18} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))
          )}
        </div>
      )}
      <p className="mobile-bar-hint" role="status">
        {hint}
      </p>
    </div>,
    document.body,
  );
}
