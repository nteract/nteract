// Keeps a phone's keyboard up while focus moves to a field that isn't on the
// page yet. iOS raises a keyboard only for focus taken during a tap, and
// drops it when the focused element goes away. A field mounted by the tap's
// own handler gets its focus a frame later, which is too late: the keyboard
// closes, and the writer has to tap the field to get it back.
import { isEditable, MOBILE_EDITOR_QUERY } from "./visual-viewport.ts";

/**
 * Call during the tap. If a keyboard is up, a stand-in field takes focus now
 * and holds the keyboard. Focus the real field, then call the returned
 * function to remove the stand-in. Does nothing off phones. With no keyboard
 * up it does nothing either, unless `open` asks it to raise one: for a tap
 * that means "type here" on something that isn't a field.
 */
export function holdKeyboard(doc: Document = document, { open = false } = {}): () => void {
  const win = doc.defaultView;
  if (
    !win?.matchMedia?.(MOBILE_EDITOR_QUERY).matches ||
    !(open || isEditable(doc.activeElement as never))
  )
    return () => {};
  const field = doc.createElement("input");
  // It holds focus, so it can't be hidden from assistive technology; it says
  // what it is for the moment it lives.
  field.setAttribute("aria-label", "Opening the keyboard");
  field.setAttribute("autocomplete", "off");
  field.tabIndex = -1;
  // In the visible area, so iOS has nothing to scroll to; 16px, so it doesn't
  // zoom in.
  field.style.cssText =
    "position:fixed;top:var(--vv-top,0px);left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px;pointer-events:none";
  doc.body.append(field);
  field.focus({ preventScroll: true });
  return () => field.remove();
}
