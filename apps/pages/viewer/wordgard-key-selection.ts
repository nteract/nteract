// Wordgard reads the browser's selection on the next animation frame, but its
// key commands act on the editor's selection at once. A key pressed in between
// would act where the caret was: Enter after a caret move could replace a
// passage that is no longer selected. This reads the selection first.
import { Wordgard } from "wordgard/editor";

/**
 * Whether `event` may run a key command. Plain text goes through `beforeinput`,
 * which carries the browser's own range.
 */
export function mayRunCommand(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "isComposing">,
): boolean {
  if (event.isComposing || ["Shift", "Control", "Alt", "Meta"].includes(event.key)) return false;
  return [...event.key].length > 1 || event.ctrlKey || event.metaKey || event.altKey;
}

/**
 * Observers run before the keymap. A selection the editor set itself and has
 * not drawn yet wins over the browser's: flush() keeps it.
 */
export const keySelection = Wordgard.domEventObserver("keydown", (event, editor) => {
  if (!editor.compositionStarted && mayRunCommand(event)) editor.flush();
});
