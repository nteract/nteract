// Which of the phone Go to sheet's two views shows (PagePicker.tsx).
//
// State: `{ view }`.
//   list  the field, this Page's actions and headings, Pages and Projects
//   more  the page actions, in place of the list
//
// Events:
//   { type: "opened" }  the sheet opened
//   { type: "more" }    More chosen in the list
//   { type: "back" }    Back chosen in the page actions
//   { type: "closed" }  the sheet closed, by any route
//
// The sheet always opens on the list, so a closed sheet holds `list` too.

export type GoToSheetView = "list" | "more";
export type GoToSheetState = { view: GoToSheetView };
export type GoToSheetEvent =
  | { type: "opened" }
  | { type: "more" }
  | { type: "back" }
  | { type: "closed" };
export type GoToSheetEffect = "focusBack" | "focusMore";

export const GO_TO_SHEET_VIEWS = Object.freeze(["list", "more"] as const);

const LIST: GoToSheetState = Object.freeze({ view: "list" });
const MORE: GoToSheetState = Object.freeze({ view: "more" });

export const initialGoToSheet = (): GoToSheetState => LIST;

/** The next state. Pure: returns `state` itself when the event changes nothing. */
export function goToSheetTransition(
  state: GoToSheetState,
  event: GoToSheetEvent | null | undefined,
): GoToSheetState {
  switch (event?.type) {
    case "more":
      return state.view === "list" ? MORE : state;
    case "opened":
    case "back":
    case "closed":
      return state.view === "list" ? state : LIST;
    default:
      return state;
  }
}

/**
 * What runs once the new view is on screen:
 *   focusBack  focus moves to the page actions' Back button
 *   focusMore  focus returns to the list's More button
 * Opening and closing move no focus here: the dialog does that itself.
 */
export function goToSheetEffects(
  previous: GoToSheetState,
  next: GoToSheetState,
  event: GoToSheetEvent,
): GoToSheetEffect[] {
  if (previous === next) return [];
  if (event.type === "more") return ["focusBack"];
  if (event.type === "back") return ["focusMore"];
  return [];
}
