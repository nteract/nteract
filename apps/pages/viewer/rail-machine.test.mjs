import assert from "node:assert/strict";
import test from "node:test";
import {
  RAIL_CONTEXTS,
  RAIL_LEVELS,
  RAIL_ROOMS,
  RAIL_STORAGE_KEY,
  initialRail,
  railHomeLevel,
  railRoom,
  railHoldsProjectPages,
  railShown,
  railSteppedAside,
  railToggleShown,
  railTransition,
  readRailOpen,
  writeRailOpen,
} from "./rail-machine.ts";

// Every state the machine can hold: 3 contexts x 3 levels x open x docked x
// 3 rooms. A Project's content and a Page in no Project never hold `outline`
// in use, but the transition takes them all the same.
const STATES = [];
for (const context of RAIL_CONTEXTS)
  for (const level of RAIL_LEVELS)
    for (const open of [true, false])
      for (const docked of [true, false])
        for (const room of RAIL_ROOMS)
          STATES.push({
            context,
            key: context === "none" ? null : "doc-1",
            level,
            open,
            docked,
            room,
          });

const EVENTS = {
  locatedSame: (state) => ({ type: "located", context: state.context, key: state.key }),
  locatedPage: () => ({ type: "located", context: "page", key: "doc-2" }),
  locatedProject: () => ({ type: "located", context: "project", key: "prj-2" }),
  locatedNone: () => ({ type: "located", context: "none", key: "doc-3" }),
  back: () => ({ type: "back" }),
  current: () => ({ type: "current" }),
  toggle: () => ({ type: "toggle" }),
  dock: () => ({ type: "docked", docked: true }),
  undock: () => ({ type: "docked", docked: false }),
  roomNone: () => ({ type: "room", room: "none" }),
  roomAlone: () => ({ type: "room", room: "alone" }),
  roomBeside: () => ({ type: "room", room: "beside" }),
  unknown: () => ({ type: "unknown" }),
};

const shown = (state) =>
  state.context !== "none" &&
  state.room !== "none" &&
  state.open &&
  !(state.docked && state.room === "alone");

/** What each event does to each state, written apart from the transition. */
function expected(state, name) {
  const same = { state, effects: [] };
  const change = (fields, effects = []) => ({ state: { ...state, ...fields }, effects });
  switch (name) {
    case "locatedSame":
      return same;
    case "locatedPage":
      return change({ context: "page", key: "doc-2", level: "outline" });
    case "locatedProject":
      return change({ context: "project", key: "prj-2", level: "tree" });
    case "locatedNone":
      return change({ context: "none", key: "doc-3", level: "tree" });
    case "back":
      if (state.context === "none" || state.level === "projects") return same;
      return change({ level: state.level === "outline" ? "tree" : "projects" });
    case "current": {
      if (state.context === "none") return same;
      const home = state.context === "page" ? "outline" : "tree";
      return state.level === home ? same : change({ level: home });
    }
    case "toggle": {
      if (state.context === "none" || state.room === "none") return same;
      if (shown(state)) return change({ open: false }, [{ type: "persist", open: false }]);
      const aside = state.docked && state.room === "alone" ? [{ type: "closePanel" }] : [];
      if (state.open) return { state, effects: aside };
      return change({ open: true }, [{ type: "persist", open: true }, ...aside]);
    }
    case "dock":
      return state.docked ? same : change({ docked: true });
    case "undock":
      return state.docked ? change({ docked: false }) : same;
    case "roomNone":
      return state.room === "none" ? same : change({ room: "none" });
    case "roomAlone":
      return state.room === "alone" ? same : change({ room: "alone" });
    case "roomBeside":
      return state.room === "beside" ? same : change({ room: "beside" });
    default:
      return same;
  }
}

test("every state takes every event", () => {
  assert.equal(STATES.length, 108);
  for (const state of STATES)
    for (const [name, event] of Object.entries(EVENTS)) {
      const frozen = Object.freeze({ ...state });
      const result = railTransition(frozen, event(frozen));
      const want = expected(frozen, name);
      const label = `${JSON.stringify(state)} + ${name}`;
      assert.deepEqual(result.state, want.state, label);
      assert.deepEqual(result.effects, want.effects, `${label} effects`);
      // An event that changes nothing keeps the state object.
      if (want.state === frozen) assert.equal(result.state, frozen, `${label} keeps the state`);
    }
});

test("a null event changes nothing", () => {
  const state = initialRail();
  assert.equal(railTransition(state, null).state, state);
  assert.equal(railTransition(state, undefined).state, state);
});

test("a room the machine does not know changes nothing", () => {
  const state = initialRail({ room: "alone" });
  assert.equal(railTransition(state, { type: "room", room: "wide" }).state, state);
});

test("the rail starts open, with no document and no room", () => {
  assert.deepEqual(initialRail(), {
    context: "none",
    key: null,
    level: "tree",
    open: true,
    docked: false,
    room: "none",
  });
  assert.equal(initialRail({ open: false, room: "beside" }).open, false);
});

test("a Page opens on its outline and a Project on its Pages", () => {
  assert.equal(railHomeLevel("page"), "outline");
  assert.equal(railHomeLevel("project"), "tree");
  assert.equal(railHomeLevel("none"), "tree");
});

test("what shows follows the choice, the docked panel and the room", () => {
  for (const state of STATES) {
    const label = JSON.stringify(state);
    assert.equal(railShown(state), shown(state), label);
    assert.equal(
      railToggleShown(state),
      state.context !== "none" && state.room !== "none",
      `${label} toggle`,
    );
    assert.equal(
      railSteppedAside(state),
      state.context !== "none" && state.open && state.docked && state.room === "alone",
      `${label} aside`,
    );
    // The button is there wherever the rail is.
    if (railShown(state)) assert.equal(railToggleShown(state), true, label);
  }
});

test("a Project shows its Pages in the rail or in its Pages line, never neither", () => {
  for (const state of STATES) {
    const label = JSON.stringify(state);
    const holds = railHoldsProjectPages(state);
    // Only a Project has the line, and only a rail showing its Pages
    // replaces it.
    assert.equal(
      holds,
      state.context === "project" && state.level === "tree" && shown(state),
      label,
    );
    if (state.context !== "project") continue;
    const line = !holds;
    // The Pages are on screen once: in the rail's tree, or in the line.
    assert.notEqual(line, railShown(state) && state.level === "tree", `${label} exactly one`);
    // Hidden, stepped aside for a docked panel, no room, or zoomed out to
    // the Project list: the line shows.
    if (!state.open || railSteppedAside(state) || state.room === "none" || state.level !== "tree")
      assert.equal(line, true, `${label} line`);
  }
});

const run = (state, ...events) =>
  events.reduce((current, event) => railTransition(current, event).state, state);

test("the back line zooms out a level at a time and never past the Projects", () => {
  let state = run(initialRail({ room: "beside" }), {
    type: "located",
    context: "page",
    key: "page-1",
  });
  assert.equal(state.level, "outline");
  state = run(state, { type: "back" });
  assert.equal(state.level, "tree");
  state = run(state, { type: "back" });
  assert.equal(state.level, "projects");
  assert.equal(run(state, { type: "back" }), state);
  // The main area's document never changed.
  assert.equal(state.key, "page-1");
  assert.equal(state.context, "page");
});

test("another Page returns the rail to the outline", () => {
  const out = run(
    initialRail({ room: "beside" }),
    { type: "located", context: "page", key: "page-1" },
    { type: "back" },
  );
  assert.equal(out.level, "tree");
  assert.equal(run(out, { type: "located", context: "page", key: "page-2" }).level, "outline");
  // Learning the same Page's place again leaves the rail where it is.
  assert.equal(run(out, { type: "located", context: "page", key: "page-1" }), out);
});

test("the marked row returns to the open document's own level", () => {
  const page = run(
    initialRail({ room: "beside" }),
    { type: "located", context: "page", key: "page-1" },
    { type: "back" },
    { type: "back" },
  );
  assert.equal(run(page, { type: "current" }).level, "outline");
  const project = run(
    initialRail({ room: "beside" }),
    { type: "located", context: "project", key: "prj-1" },
    { type: "back" },
  );
  assert.equal(project.level, "projects");
  assert.equal(run(project, { type: "current" }).level, "tree");
});

test("a docked panel takes the rail's room in a window with room for one", () => {
  const open = run(
    initialRail({ room: "alone" }),
    { type: "located", context: "page", key: "page-1" },
    { type: "back" },
  );
  assert.equal(railShown(open), true);
  const docked = run(open, { type: "docked", docked: true });
  assert.equal(railShown(docked), false);
  assert.equal(railSteppedAside(docked), true);
  // The choice and the level wait for the panel to close.
  assert.equal(docked.open, true);
  const back = run(docked, { type: "docked", docked: false });
  assert.equal(railShown(back), true);
  assert.equal(back.level, "tree");
  // A wider window shows both.
  assert.equal(railShown(run(docked, { type: "room", room: "beside" })), true);
});

test("asking for the rail beside a docked panel closes the panel", () => {
  const docked = run(
    initialRail({ room: "alone" }),
    { type: "located", context: "page", key: "page-1" },
    { type: "docked", docked: true },
  );
  const asked = railTransition(docked, { type: "toggle" });
  assert.equal(asked.state, docked);
  assert.deepEqual(asked.effects, [{ type: "closePanel" }]);
  const hidden = { ...docked, open: false };
  assert.deepEqual(railTransition(hidden, { type: "toggle" }), {
    state: { ...hidden, open: true },
    effects: [{ type: "persist", open: true }, { type: "closePanel" }],
  });
});

test("hiding and showing keeps the level", () => {
  const out = run(
    initialRail({ room: "beside" }),
    { type: "located", context: "page", key: "page-1" },
    { type: "back" },
  );
  const hidden = railTransition(out, { type: "toggle" });
  assert.equal(railShown(hidden.state), false);
  assert.deepEqual(hidden.effects, [{ type: "persist", open: false }]);
  const again = railTransition(hidden.state, { type: "toggle" });
  assert.equal(railShown(again.state), true);
  assert.equal(again.state.level, "tree");
  assert.deepEqual(again.effects, [{ type: "persist", open: true }]);
});

test("the window's room", () => {
  assert.equal(railRoom({ phone: true, fits: true, beside: true }), "none");
  assert.equal(railRoom({ phone: false, fits: false, beside: false }), "none");
  assert.equal(railRoom({ phone: false, fits: true, beside: false }), "alone");
  assert.equal(railRoom({ phone: false, fits: true, beside: true }), "beside");
});

test("the choice is kept per browser", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
  assert.equal(readRailOpen(storage), true);
  writeRailOpen(false, storage);
  assert.equal(values.get(RAIL_STORAGE_KEY), "hidden");
  assert.equal(readRailOpen(storage), false);
  writeRailOpen(true, storage);
  assert.equal(readRailOpen(storage), true);
});

test("blocked storage leaves the rail open", () => {
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  assert.equal(readRailOpen(blocked), true);
  assert.doesNotThrow(() => writeRailOpen(false, blocked));
  assert.equal(readRailOpen(null), true);
});
