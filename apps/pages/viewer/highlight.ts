import { GardSelection } from "wordgard/state";
import { DEFAULT_HIGHLIGHT, normalizeHighlight, decodeMarkValue } from "../model/marks.ts";
import { PagesHighlight, PagesTextColor } from "./wordgard-model.ts";

export type GardState = import("wordgard/state").GardState;
export type CommandTarget = { state: GardState };
export type SelectionHighlight = { color: string | null; colors: string[] };

function colorCommands(type: typeof PagesHighlight, normalize: (value?: string | null) => string) {
  /**
   * The color state of the current selection: `color` when every selected
   * character has the same color, `colors` for every value present.
   */
  function selectionColor(state: GardState): SelectionHighlight {
    const { selection, doc } = state;
    if (selection instanceof GardSelection.Text && selection.empty) {
      const mark = type.isInSet(selection.marks || state.sel.head.marks());
      return { color: mark?.value ?? null, colors: mark ? [mark.value] : [] };
    }

    const colors: Set<string> = new Set();
    let text = 0,
      highlighted = 0;
    for (const range of selection.ranges)
      doc.iterate(range.from, range.to, (node) => {
        if (!node.isText) return true;
        text++;
        const mark = type.isInSet(node.tag.marks);
        if (mark) {
          highlighted++;
          colors.add(mark.value);
        }
        return true;
      });
    return {
      color: text > 0 && highlighted === text && colors.size === 1 ? [...colors][0] : null,
      colors: [...colors],
    };
  }

  /**
   * Wordgard command: replace the selected mark with one color. A collapsed selection sets the color for typing.
   */
  // Command.dispatch passes null when no value is given, so default explicitly.
  const setColor = ({ state }: CommandTarget, color?: string | null) => {
    if (state.readOnly) return false;
    const mark = type.of(normalize(color));
    const { selection } = state;
    if (selection instanceof GardSelection.Text && selection.empty) {
      const marks = mark.addToSet(selection.marks || state.sel.head.marks());
      return {
        selection: GardSelection.Text.create({
          anchor: selection.anchor,
          headSide: selection.headSide,
          goalColumn: selection.goalColumn,
          marks,
        }),
        userEvent: "mark.add",
      };
    }
    return {
      changes: selection.ranges.map((range) => ({ from: range.from, to: range.to, add: mark })),
      userEvent: "mark.add",
    };
  };

  /**
   * Wordgard command: clear every value of this mark from the selection.
   */
  const clearColor = ({ state }: CommandTarget) => {
    if (state.readOnly) return false;
    const { selection } = state;
    if (selection instanceof GardSelection.Text && selection.empty) {
      const current = selection.marks || state.sel.head.marks();
      if (!type.isInSet(current)) return false;
      return {
        selection: GardSelection.Text.create({
          anchor: selection.anchor,
          headSide: selection.headSide,
          goalColumn: selection.goalColumn,
          marks: type.removeFromSet(current),
        }),
        userEvent: "mark.remove",
      };
    }
    // Wordgard removes a valued mark only when the value matches, so remove
    // each color present in the selection.
    const { colors } = selectionColor(state);
    if (!colors.length) return false;
    return {
      changes: selection.ranges.flatMap((range) =>
        colors.map((color) => ({
          from: range.from,
          to: range.to,
          remove: type.of(color),
        })),
      ),
      userEvent: "mark.remove",
    };
  };

  return { selectionColor, setColor, clearColor };
}

export const {
  selectionColor: selectionHighlight,
  setColor: setHighlight,
  clearColor: clearHighlight,
} = colorCommands(PagesHighlight, (color) => normalizeHighlight(color ?? DEFAULT_HIGHLIGHT));
export const {
  selectionColor: selectionTextColor,
  setColor: setTextColor,
  clearColor: clearTextColor,
} = colorCommands(PagesTextColor, (value) => decodeMarkValue("color", value) as string);

/**
 * Wordgard command for the keyboard shortcut: clear a uniform highlight,
 * otherwise apply the given color.
 */
export const toggleHighlight = (target: CommandTarget, color?: string | null) =>
  selectionHighlight(target.state).color
    ? clearHighlight(target)
    : setHighlight(target, color ?? DEFAULT_HIGHLIGHT);
