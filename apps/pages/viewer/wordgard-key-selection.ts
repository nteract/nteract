// Wordgard reads the browser's selection on the next animation frame, but its
// key commands act on the editor's selection at once. A key pressed in between
// would act where the caret was: Enter after a caret move could replace a
// passage that is no longer selected. This reads the selection first.
import { Wordgard } from "wordgard/editor";

// Modifiers alone, and the names virtual keyboards and IMEs give keys whose
// text arrives through `beforeinput`.
const NO_COMMAND = new Set(["Shift", "Control", "Alt", "Meta", "Unidentified", "Process", "Dead"]);

/**
 * Whether `event` may run a key command. Plain text goes through `beforeinput`,
 * which carries the browser's own range. A key inside a composition belongs to
 * the IME; on any other, Wordgard has already ended its composition.
 */
export function mayRunCommand(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "isComposing">,
): boolean {
  if (event.isComposing || NO_COMMAND.has(event.key)) return false;
  return [...event.key].length > 1 || event.ctrlKey || event.metaKey || event.altKey;
}

/**
 * Observers run before the keymap. A selection the editor set itself and has
 * not drawn yet wins over the browser's: flush() keeps it.
 */
export const keySelection = Wordgard.domEventObserver("keydown", (event, editor) => {
  if (mayRunCommand(event)) editor.flush();
});
