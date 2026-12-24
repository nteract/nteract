/**
 * Loading the Page editor (page-editor.ts) as a state machine.
 *
 * app.js renders the shell without the editor. It imports the editor chunk,
 * and with it the WASM runtimes, once per tab: at boot for routes that show a
 * Page, once the session names an account for Home and the list routes
 * (wasm-preload.ts editorStart), and on first use otherwise. A tab never
 * imports it twice: a chunk that failed to load usually
 * belongs to a build the server no longer serves, so only a reload can fix it.
 *
 * States:
 * - idle: nothing has asked for the editor yet.
 * - loading: the import is in flight.
 * - ready: the module is loaded. A Page open also awaits its stylesheet.
 * - failed: the module or its render stylesheet could not load. `message` is the browser's reason, kept for
 *   diagnostics; the viewer shows its own text.
 *
 * Events: `start` (boot, or the first Page open or creation), `loaded` (the
 * import resolved), `failed` (it rejected), and `stylesFailed` (the stylesheet
 * needed to render an open Page failed). A second `start` is a no-op.
 *
 * Effects: `import` runs the dynamic import. `checkBuild` asks the server for
 * its build, so a deploy that retired this tab's chunks shows the reload
 * banner as a server change.
 */
import { reject } from "../shared/machine.ts";

export type EditorLoadState =
  | { name: "idle" }
  | { name: "loading" }
  | { name: "ready" }
  | { name: "failed"; message: string };
export type EditorLoadEvent =
  | { type: "start" }
  | { type: "loaded" }
  | { type: "failed" | "stylesFailed"; message: string };
export type EditorLoadEffect = { type: "import" } | { type: "checkBuild" };

export const REJECT = Object.freeze({
  running: "The editor import is already running",
  settled: "The editor import already settled",
});

function transition(
  state: EditorLoadState,
  event: EditorLoadEvent,
): import("../shared/machine.ts").TransitionResult<EditorLoadState, EditorLoadEffect> {
  if (state.name === "idle") {
    if (event.type !== "start") throw new Error("The editor import has not started");
    return { state: { name: "loading" }, effects: [{ type: "import" }] };
  }
  if (event.type === "start")
    return reject(state, state.name === "loading" ? REJECT.running : REJECT.settled);
  if (state.name === "failed" || (state.name === "ready" && event.type !== "stylesFailed"))
    return reject(state, REJECT.settled);
  if (event.type === "loaded") return { state: { name: "ready" }, effects: [] };
  return {
    state: { name: "failed", message: event.message },
    effects: [{ type: "checkBuild" }],
  };
}

export const editorLoadMachine = {
  initial: Object.freeze<EditorLoadState>({ name: "idle" }),
  step: transition,
};
