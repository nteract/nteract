import {
  Baseline,
  Bold,
  Code as CodeIcon,
  Columns3,
  Image as ImageIcon,
  Italic,
  KeyRound,
  Link as LinkIcon,
  List,
  ListOrdered,
  ListTodo,
  Redo2,
  Rows3,
  Strikethrough,
  Table,
  Trash2,
  Undo2,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ColorState } from "./ColorPalette.tsx";

/**
 * The editor's formatting commands: one table behind the phone bar
 * (MobileBar.tsx), the desktop bar and selection bubble, and their Format and
 * Insert menus (WordgardEditor.tsx). A command's name is what the editor's
 * `run` takes. Each surface picks which groups it shows; none keeps its own
 * labels, icons or rule for when a command applies.
 */
export type FormatCommand = [name: string, label: string, Icon: LucideIcon];

/** What a surface needs to know about the selection to draw its commands. */
export type FormatState = ColorState & {
  atom?: "dataframe" | "chart" | "image" | null;
  nodeSelected?: boolean;
  codeBlock?: boolean;
  undo?: boolean;
  redo?: boolean;
  link?: boolean;
  table?: boolean;
  /** Whether the selected cell's column is its table's row key. */
  keyColumn?: boolean;
  image?: boolean;
  bold?: boolean;
  italic?: boolean;
  bullet?: boolean;
  style?: string;
  commentScope?: import("./mobile-comment.ts").MobileCommentScope;
  [key: string]: unknown;
};

/** Text styles, by the value the editor's `run` takes and their full name. */
export const TEXT_STYLES: readonly [string, string][] = [
  ["p", "Paragraph"],
  ["h1", "Heading 1"],
  ["h2", "Heading 2"],
  ["h3", "Heading 3"],
  ["code", "Code block"],
];
/** Text styles as a one-row button, and the Format button, show them. */
export const STYLE_LABELS: Record<string, string> = {
  p: "Text",
  h1: "H1",
  h2: "H2",
  h3: "H3",
  code: "Code",
};
/** A style button's name starts with the text it shows, for voice control. */
export const styleName = (value: string, label: string) =>
  STYLE_LABELS[value] && STYLE_LABELS[value] !== label ? `${STYLE_LABELS[value]}, ${label}` : label;

export const BOLD: FormatCommand = ["bold", "Bold", Bold];
export const ITALIC: FormatCommand = ["italic", "Italic", Italic];
export const LINK: FormatCommand = ["link", "Link", LinkIcon];
/** Opens the color palette; a surface draws the palette its own way. */
export const COLORS: FormatCommand = ["colors", "Text color and highlight", Baseline];
export const UNDO: FormatCommand = ["undo", "Undo", Undo2];
export const REDO: FormatCommand = ["redo", "Redo", Redo2];

export const MARK_COMMANDS: FormatCommand[] = [
  BOLD,
  ITALIC,
  ["strike", "Strikethrough", Strikethrough],
  ["code", "Inline code", CodeIcon],
];
export const LIST_COMMANDS: FormatCommand[] = [
  ["bullet", "Bulleted list", List],
  ["ordered", "Numbered list", ListOrdered],
  ["task", "Task list", ListTodo],
];
export const HISTORY_COMMANDS: FormatCommand[] = [UNDO, REDO];
/** The marks a bar keeps beside its Format menu while text is selected. */
export const SELECTION_COMMANDS: FormatCommand[] = [BOLD, ITALIC, LINK];
const INSERT_COMMANDS: FormatCommand[] = [
  ["image", "Insert image or dataset", ImageIcon],
  ["table", "Insert table", Table],
  LINK,
];
export const TABLE_ACTIONS: FormatCommand[] = [
  ["row-after", "Insert row below", Rows3],
  ["row-before", "Insert row above", Rows3],
  ["column-after", "Insert column right", Columns3],
  ["column-before", "Insert column left", Columns3],
  ["row-delete", "Delete row", Trash2],
  ["column-delete", "Delete column", Trash2],
];
const keyCommand = (format: FormatState): FormatCommand => [
  "column-key",
  format.keyColumn ? "Stop using column as row key" : "Use column as row key",
  KeyRound,
];
/** The Insert menu. Inside a table, Insert table gives way to the row and
 * column actions: a table can't nest, and a phone keyboard has no Tab to
 * append a row. */
export const insertCommands = (format: FormatState | null | undefined): FormatCommand[] =>
  INSERT_COMMANDS.flatMap((entry) =>
    entry[0] === "table" && format?.table ? [...TABLE_ACTIONS, keyCommand(format)] : [entry],
  );

/** Commands that change state on the selection and show as pressed. Link,
 * the color palette and history act once. */
export const toggles = (name: string) =>
  name !== "link" && name !== "colors" && name !== "undo" && name !== "redo";

// Off inside a code block: code text carries no marks.
const MARKS = new Set(["bold", "italic", "strike", "code", "colors", "link"]);

/**
 * Whether a command applies to the selection.
 *
 * With a node selected (an image, a dataframe, a rule, an unknown block),
 * the marks, lists and every Insert entry but the image are off: Insert table
 * and Link would replace the node, the lists would wrap it, and the marks
 * don't apply to it. That includes an image inside a table cell, so row and
 * column actions are off then too. Link needs a selection the editor can
 * link (`format.link`), and Insert table is off inside a table.
 */
export function commandEnabled(
  name: string,
  format: FormatState | null | undefined,
  editable: boolean,
): boolean {
  if (!editable) return false;
  if (format?.codeBlock && MARKS.has(name)) return false;
  if (name === "image") return true;
  if (name === "undo" || name === "redo") return !!format?.[name];
  if (format?.atom || format?.nodeSelected) return false;
  if (name === "link") return !!format?.link;
  return name !== "table" || !format?.table;
}

/** Whether a text style can be set: not on a node, and not in a table cell. */
export const styleEnabled = (format: FormatState | null | undefined, editable: boolean) =>
  editable && !format?.table && !format?.atom && !format?.nodeSelected;
