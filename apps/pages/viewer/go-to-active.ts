// Which row of Go to the arrow keys are on (PagePicker.tsx).
//
// Focus stays in the field. The active row is the one Enter opens, and the
// one the field names to a screen reader (aria-activedescendant).
//
// State: `{ active }`: the active row's id, or null when no row is active.
//
// Events carry `rows`, the ids of the rows on screen in order, across every
// group, "Show all" and New Page included:
//   { type: "move", to, rows }     an arrow key, Page Up or Page Down
//   { type: "activate", id, rows } a row became the active one by other means:
//                                  the pointer moved onto it, focus moved
//                                  onto it, or Show all revealed it
//   { type: "rows", rows }         the rows on screen changed
//   { type: "reset" }              the field's text changed, or Go to opened
//                                  or closed

export type GoToActive = { active: string | null };
export type GoToMove = "next" | "previous" | "first" | "last";
export type GoToActiveEvent =
  | { type: "move"; to: GoToMove; rows: readonly string[] }
  | { type: "activate"; id: string; rows: readonly string[] }
  | { type: "rows"; rows: readonly string[] }
  | { type: "reset" };

export const GO_TO_MOVES = Object.freeze(["next", "previous", "first", "last"] as const);

const NONE: GoToActive = Object.freeze({ active: null });

export const initialGoToActive = (): GoToActive => NONE;

const at = (state: GoToActive, id: string | null | undefined): GoToActive =>
  id == null
    ? state.active === null
      ? state
      : NONE
    : state.active === id
      ? state
      : { active: id };

/** The next state. Pure: returns `state` itself when the event changes nothing. */
export function goToActiveTransition(
  state: GoToActive,
  event: GoToActiveEvent | null | undefined,
): GoToActive {
  switch (event?.type) {
    case "move": {
      const { rows, to } = event;
      if (!rows.length) return at(state, null);
      const index = state.active === null ? -1 : rows.indexOf(state.active);
      // With no active row, down starts at the first row and up at the last.
      // The ends hold: down on the last row stays there.
      if (to === "first") return at(state, rows[0]);
      if (to === "last") return at(state, rows.at(-1));
      if (to === "next") return at(state, rows[Math.min(index + 1, rows.length - 1)]);
      return at(state, rows[index === -1 ? rows.length - 1 : Math.max(index - 1, 0)]);
    }
    case "activate":
      return event.rows.includes(event.id) ? at(state, event.id) : state;
    case "rows":
      return state.active !== null && !event.rows.includes(state.active) ? NONE : state;
    case "reset":
      return at(state, null);
    default:
      return state;
  }
}

/**
 * The row Enter opens: the active row, or with none active the first of
 * `results`, the rows that answer the field's text. An action row, such as
 * New Page “text”, is not a result: Enter reaches it only as the active row,
 * so mistyped text and Enter create nothing. An empty field has no results.
 */
export function goToEnterRow(
  state: GoToActive,
  rows: readonly string[],
  results: readonly string[],
): string | null {
  if (state.active !== null && rows.includes(state.active)) return state.active;
  return results.find((id) => rows.includes(id)) ?? null;
}

/** The keys held with a key press. */
export type GoToKeyModifiers = {
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
};

const held = (event: GoToKeyModifiers) =>
  !!(event.shiftKey || event.metaKey || event.ctrlKey || event.altKey);

/**
 * What Enter does with the row it opens. Plain Enter opens it in place. With
 * ⌘ or Ctrl alone a link opens in a new tab, as a click with that key would.
 * Any other held key, or ⌘ or Ctrl on a row that is not a link, does nothing.
 */
export function goToEnterAction(event: GoToKeyModifiers, link: boolean): "open" | "tab" | null {
  if (!held(event)) return "open";
  return link && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
    ? "tab"
    : null;
}

/**
 * The move a key makes in the field, or null for a key that is the field's
 * own. With Shift, ⌘, Ctrl or Alt held the key is the field's: it selects
 * text or moves the caret.
 */
export function goToKeyMove(key: string, event: GoToKeyModifiers = {}): GoToMove | null {
  if (held(event)) return null;
  if (key === "ArrowDown") return "next";
  if (key === "ArrowUp") return "previous";
  if (key === "PageDown") return "last";
  if (key === "PageUp") return "first";
  return null;
}
