// @ts-check
// The New Project and Move to… dialogs (ProjectCreator.jsx, MoveDialog.jsx).
//
// Both are one write behind a small form, so they share a lifecycle:
//
//   editing ──submit──▶ submitting ──succeeded──▶ done
//      ▲                    │
//      └──────failed────────┘   (back to editing, with the error shown)
//
// `close` leaves from editing only: a write in flight can't be taken back, so
// the dialog stays until it answers. `done` is final; the component runs the
// `finish` effect (navigate, refresh) and unmounts.
//
// A failed write keeps its `attempt` ({ nonce }) so
// Submit again with the same form replays the same request: a create or move
// whose answer was lost lands once. Any edit drops the attempt, since a new
// payload needs a new nonce.
//
// The Move dialog also loads the possible parents of the chosen destination.
// `parents` is `{ status: "loading" | "ready" | "failed", target, rows }`.
// A `parentsLoaded` or `parentsFailed` for a destination no longer chosen is
// stale and changes nothing.
//
// State: `{ name, form, attempt, error, origin?, parents?, result? }`
//   origin (move)  { target, parent_id }: where the Page is; a form equal to
//                  it can't be submitted
//   form (create)  { title, description }
//   form (move)    { target, parent_id } where target is a Project ID, or
//                  null for Your items, and parent_id is null for the top level
//
// Events:
//   { type: "edit", form }            fields changed (merged into form)
//   { type: "submit" }                Create / Move pressed
//   { type: "succeeded", result }     the write answered
//   { type: "failed", message, attempt }
//   { type: "close" }                 Cancel, Escape, the backdrop
//   { type: "parentsLoaded", target, rows }
//   { type: "parentsFailed", target, message }
//
// Effects, run by the component after the transition, in order:
//   { type: "write", form, attempt }  run the write, replaying `attempt` if set
//   { type: "loadParents", target }   list the destination's Pages
//   { type: "finish", result }        the write landed: navigate or refresh
//   { type: "dismiss" }               close the dialog

/**
 * @typedef {"editing" | "submitting" | "done"} ContainerDialogStateName
 * @typedef {{ nonce?: string; [key: string]: unknown }} DialogAttempt
 * @typedef {{ title: string; description: string }} CreateProjectForm
 * @typedef {{ target: string | null; parent_id: string | null }} MovePageForm
 * @typedef {{
 *   status: "loading" | "ready" | "failed";
 *   target: string | null;
 *   rows: unknown[];
 *   message?: string;
 * }} MoveParentsState
 * @typedef {{
 *   kind: "create";
 *   name: ContainerDialogStateName;
 *   form: CreateProjectForm;
 *   attempt: DialogAttempt | null;
 *   error: string;
 *   origin?: undefined;
 *   parents?: undefined;
 *   result?: unknown;
 * }} CreateDialogState
 * @typedef {{
 *   kind: "move";
 *   name: ContainerDialogStateName;
 *   origin: MovePageForm;
 *   form: MovePageForm;
 *   attempt: DialogAttempt | null;
 *   error: string;
 *   parents: MoveParentsState;
 *   result?: unknown;
 * }} MoveDialogState
 * @typedef {CreateDialogState | MoveDialogState} ContainerDialogState
 * @typedef {
 *   | { type: "edit"; form: Partial<CreateProjectForm> & Partial<MovePageForm> }
 *   | { type: "submit" }
 *   | { type: "succeeded"; result: unknown }
 *   | { type: "failed"; message?: string; attempt?: DialogAttempt | null }
 *   | { type: "close" }
 *   | { type: "parentsLoaded"; target: string | null; rows: unknown[] }
 *   | { type: "parentsFailed"; target: string | null; message?: string }
 * } ContainerDialogEvent
 * @typedef {
 *   | { type: "write"; form: CreateProjectForm | MovePageForm; attempt: DialogAttempt | null }
 *   | { type: "loadParents"; target: string | null }
 *   | { type: "finish"; result: unknown }
 *   | { type: "dismiss" }
 * } ContainerDialogEffect
 */

export const STATES = Object.freeze(["editing", "submitting", "done"]);
export const EVENTS = Object.freeze([
  "edit",
  "submit",
  "succeeded",
  "failed",
  "close",
  "parentsLoaded",
  "parentsFailed",
]);

/**
 * @param {Record<string, unknown>} left
 * @param {Record<string, unknown>} right
 */
const same = (left, right) =>
  Object.keys({ ...left, ...right }).every((key) => left[key] === right[key]);

/** Whether a Move form names where the Page already is (`origin`).
 * @param {{ target?: string | null; parent_id?: string | null }} form
 * @param {MovePageForm | null | undefined} origin */
export const moveUnchanged = (form, origin) =>
  !!origin && form.target === origin.target && (form.parent_id ?? null) === origin.parent_id;

/** Whether a form can be submitted. A Move form that matches `origin`, where
 * the Page already is, can't: moving there would still write.
 * @param {"create" | "move"} kind
 * @param {Partial<CreateProjectForm> & Partial<MovePageForm>} form
 * @param {MovePageForm | null} [origin] */
export function formReady(kind, form, origin = null) {
  if (kind === "create") return typeof form.title === "string" && form.title.trim() !== "";
  if (kind === "move") return form.target !== undefined && !moveUnchanged(form, origin);
  return false;
}

/**
 * Where a Page is, from read_page's location fields, as a Move form:
 * `{ target, parent_id }`. Top-level Pages have parent_id null.
 * @param {{ project_id?: string | null; parent_id?: string | null } | null | undefined} location
 * @returns {MovePageForm}
 */
export function moveOrigin(location) {
  return { target: location?.project_id ?? null, parent_id: location?.parent_id ?? null };
}

/** The New Project dialog's first state.
 * @returns {CreateDialogState} */
export const initialCreate = () => ({
  kind: "create",
  name: "editing",
  form: { title: "", description: "" },
  attempt: null,
  error: "",
});

/** The Move dialog's first state, opened where the Page is: `origin` is
 * `{ target, parent_id }` (see moveOrigin), or just a target, a Project ID or
 * null for Your items. The form starts there, and Move stays off until it
 * changes. Its parents load first.
 * @param {Partial<MovePageForm> | string | null} [origin]
 * @returns {MoveDialogState} */
export function initialMove(origin = null) {
  /** @type {MovePageForm} */
  const start =
    origin && typeof origin === "object"
      ? { target: origin.target ?? null, parent_id: origin.parent_id ?? null }
      : { target: origin ?? null, parent_id: null };
  const { target } = start;
  return {
    kind: "move",
    name: "editing",
    origin: start,
    form: { ...start },
    attempt: null,
    error: "",
    parents: { status: "loading", target, rows: [] },
  };
}

/** The effects that start a dialog: the Move dialog loads its first parents.
 * @param {ContainerDialogState} state
 * @returns {ContainerDialogEffect[]} */
export const openingEffects = (state) =>
  state.kind === "move" ? [{ type: "loadParents", target: state.form.target }] : [];

/**
 * @param {ContainerDialogState} state
 * @returns {{ state: ContainerDialogState; effects: ContainerDialogEffect[] }}
 */
const stay = (state) => ({ state, effects: [] });

/** The next state and its effects. Pure: an event that changes nothing
 * returns the same state object and no effects.
 * @param {ContainerDialogState} state
 * @param {ContainerDialogEvent | null | undefined} event
 * @returns {{ state: ContainerDialogState; effects: ContainerDialogEffect[] }} */
export function transition(state, event) {
  switch (event?.type) {
    case "edit": {
      if (state.name !== "editing") return stay(state);
      if (state.kind === "move") {
        /** @type {MovePageForm} */
        const form = { ...state.form, ...event.form };
        if (same(form, state.form)) return stay(state);
        /** @type {ContainerDialogEffect[]} */
        const effects = [];
        let { parents } = state;
        if (form.target !== state.form.target) {
          // A new destination: its parents load, and the old parent choice
          // can't apply there. Back at the Page's own container, the form
          // returns to its own parent.
          form.parent_id =
            event.form.parent_id ??
            (state.origin && form.target === state.origin.target ? state.origin.parent_id : null);
          parents = { status: "loading", target: form.target, rows: [] };
          effects.push({ type: "loadParents", target: form.target });
        }
        return { state: { ...state, form, parents, attempt: null, error: "" }, effects };
      }
      /** @type {CreateProjectForm} */
      const form = { ...state.form, ...event.form };
      if (same(form, state.form)) return stay(state);
      return { state: { ...state, form, attempt: null, error: "" }, effects: [] };
    }
    case "submit":
      if (state.name !== "editing" || !formReady(state.kind, state.form, state.origin ?? null))
        return stay(state);
      return {
        state: { ...state, name: "submitting", error: "" },
        effects: [{ type: "write", form: state.form, attempt: state.attempt }],
      };
    case "succeeded":
      if (state.name !== "submitting") return stay(state);
      return {
        state: { ...state, name: "done", result: event.result },
        effects: [{ type: "finish", result: event.result }],
      };
    case "failed":
      if (state.name !== "submitting") return stay(state);
      return {
        state: {
          ...state,
          name: "editing",
          error: event.message || "Something went wrong. Try again.",
          attempt: event.attempt ?? null,
        },
        effects: [],
      };
    case "close":
      if (state.name !== "editing") return stay(state);
      return { state, effects: [{ type: "dismiss" }] };
    case "parentsLoaded":
    case "parentsFailed": {
      if (state.kind !== "move" || state.parents.status !== "loading") return stay(state);
      if (event.target !== state.parents.target) return stay(state);
      /** @type {MoveParentsState} */
      const parents =
        event.type === "parentsLoaded"
          ? { status: "ready", target: event.target, rows: event.rows }
          : { status: "failed", target: event.target, rows: [], message: event.message };
      return { state: { ...state, parents }, effects: [] };
    }
    default:
      return stay(state);
  }
}
