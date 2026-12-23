// The left rail beside a Project or a Page in a Project (PageRail.tsx), and
// the same levels inside the phone's Go to sheet (PagePicker.tsx).
//
// State: `{ context, key, level, open, docked, room }`.
//   context  what the main area shows:
//              none     a Page in no Project: no rail
//              project  a Project's own content
//              page     a Page in a Project
//   key      the open document's id, or null
//   level    what the rail lists, one level at a time:
//              projects  the account's Projects
//              tree      the open Project's Pages
//              outline   the open Page's headings (context `page` only)
//   open     the person's choice to show the rail, kept per browser
//   docked   Comments or Sources is docked beside the Page
//   room     what the window has room for:
//              none    no rail (a phone, or a window under RAIL_QUERY)
//              alone   the rail, or a docked panel, not both
//              beside  the rail and a docked panel
//
// Events:
//   { type: "located", context, key }  the main area shows another document,
//                                      or its place was learned
//   { type: "back" }                   the back line: one level out
//   { type: "current" }                the marked row chosen: the open
//                                      document's own level again
//   { type: "toggle" }                 the show/hide button
//   { type: "docked", docked }         a side panel docked or left
//   { type: "room", room }             the window's room changed
//
// The back line and the marked row change `level` only. The open document
// changes when another row is chosen, which the shell reports as `located`:
// the rail then shows that document's own level. A Project's Pages line
// follows the level too (railHoldsProjectPages).

export type RailContext = "none" | "project" | "page";
export type RailLevel = "projects" | "tree" | "outline";
export type RailRoom = "none" | "alone" | "beside";
export type RailState = {
  context: RailContext;
  key: string | null;
  level: RailLevel;
  open: boolean;
  docked: boolean;
  room: RailRoom;
};
export type RailEvent =
  | { type: "located"; context: RailContext; key: string | null }
  | { type: "back" }
  | { type: "current" }
  | { type: "toggle" }
  | { type: "docked"; docked: boolean }
  | { type: "room"; room: RailRoom };
/**
 *   persist     the choice is written to this browser's storage
 *   closePanel  the docked panel closes, to give the rail its room
 */
export type RailEffect = { type: "persist"; open: boolean } | { type: "closePanel" };
export type RailResult = { state: RailState; effects: RailEffect[] };

export const RAIL_CONTEXTS = Object.freeze(["none", "project", "page"] as const);
export const RAIL_LEVELS = Object.freeze(["projects", "tree", "outline"] as const);
export const RAIL_ROOMS = Object.freeze(["none", "alone", "beside"] as const);

/** The level a document opens the rail at: a Page its outline, a Project its Pages. */
export const railHomeLevel = (context: RailContext): RailLevel =>
  context === "page" ? "outline" : "tree";

export function initialRail({
  open = true,
  docked = false,
  room = "none",
}: Partial<Pick<RailState, "open" | "docked" | "room">> = {}): RailState {
  return { context: "none", key: null, level: "tree", open, docked, room };
}

/** A docked panel has taken the rail's room. */
export const railSteppedAside = (state: RailState) =>
  state.context !== "none" && state.open && state.docked && state.room === "alone";

/** The rail is on screen. */
export const railShown = (state: RailState) =>
  state.context !== "none" && state.room !== "none" && state.open && !railSteppedAside(state);

/** The rail stands in for a Project's own Pages line: its tree level holds
 * the same list, with a filter and New Page. Wherever this is false on a
 * Project the line shows, so one of the two is always on screen. That
 * includes a rail zoomed out to the Project list. */
export const railHoldsProjectPages = (state: RailState) =>
  state.context === "project" && state.level === "tree" && railShown(state);

/** The show/hide button is on screen: wherever a rail could be. */
export const railToggleShown = (state: RailState) =>
  state.context !== "none" && state.room !== "none";

const stay = (state: RailState): RailResult => ({ state, effects: [] });
const to = (state: RailState, change: Partial<RailState>): RailResult => ({
  state: { ...state, ...change },
  effects: [],
});

/** The next state and what runs after it. Pure: returns `state` itself when
 * the event changes nothing. */
export function railTransition(state: RailState, event: RailEvent | null | undefined): RailResult {
  switch (event?.type) {
    case "located": {
      if (event.context === state.context && event.key === state.key) return stay(state);
      return to(state, {
        context: event.context,
        key: event.key,
        level: railHomeLevel(event.context),
      });
    }
    case "back":
      if (state.context === "none") return stay(state);
      if (state.level === "outline") return to(state, { level: "tree" });
      if (state.level === "tree") return to(state, { level: "projects" });
      return stay(state);
    case "current": {
      const level = railHomeLevel(state.context);
      return state.context === "none" || state.level === level ? stay(state) : to(state, { level });
    }
    case "toggle": {
      if (!railToggleShown(state)) return stay(state);
      if (railShown(state))
        return {
          state: { ...state, open: false },
          effects: [{ type: "persist", open: false }],
        };
      // The rail was asked for where a docked panel holds its room: the
      // panel gives way, and `docked` follows from the shell.
      const aside: RailEffect[] =
        state.docked && state.room === "alone" ? [{ type: "closePanel" }] : [];
      if (state.open) return { state, effects: aside };
      return {
        state: { ...state, open: true },
        effects: [{ type: "persist", open: true }, ...aside],
      };
    }
    case "docked":
      return !!event.docked === state.docked ? stay(state) : to(state, { docked: !!event.docked });
    case "room":
      return event.room === state.room || !RAIL_ROOMS.includes(event.room)
        ? stay(state)
        : to(state, { room: event.room });
    default:
      return stay(state);
  }
}

// The window's room. RAIL_QUERY is the narrowest window with a rail: under
// it the text column beside a 248px rail is too narrow to read. Under
// RAIL_BESIDE_QUERY a docked Comments or Sources panel takes the rail's room.
// page-rail.css sizes the Page from the same widths; change them together.
export const RAIL_QUERY = "(min-width: 1080px)";
export const RAIL_BESIDE_QUERY = "(min-width: 1300px)";

export const railRoom = ({
  phone,
  fits,
  beside,
}: {
  phone: boolean;
  fits: boolean;
  beside: boolean;
}): RailRoom => (phone || !fits ? "none" : beside ? "beside" : "alone");

// The choice to show the rail, per browser.
export const RAIL_STORAGE_KEY = "nteract.pages.rail";
type StorageLike = Pick<Storage, "getItem" | "setItem">;

const browserStorage = (): StorageLike | null => {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
};

/** Whether this browser keeps the rail open: yes, until it was hidden here. */
export function readRailOpen(storage: StorageLike | null = browserStorage()): boolean {
  try {
    return storage?.getItem(RAIL_STORAGE_KEY) !== "hidden";
  } catch {
    return true;
  }
}

export function writeRailOpen(open: boolean, storage: StorageLike | null = browserStorage()) {
  try {
    storage?.setItem(RAIL_STORAGE_KEY, open ? "open" : "hidden");
  } catch {
    // Blocked storage: the choice lasts as long as the tab.
  }
}
