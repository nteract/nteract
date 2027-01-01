/**
 * DeleteTableDialog's steps (ContainerDialog.tsx runs the effects). A preview is
 * loaded on open, and its token is what a confirm sends. `requestId` drops the
 * answer of a preview that has been replaced.
 *
 * States:
 * - loading: a preview is on its way. `note` says why it is a second one.
 * - ready: the person can confirm. `nonce` is kept from a confirm that may have
 *   landed, so sending it again finds its answer.
 * - deleting: the confirm is on its way. It can't be dismissed.
 * - failed: there is no preview to confirm.
 * - deleted, dismissed: over.
 */
import type { TableDeletePreview } from "./table-client.ts";

export type DeleteTableState =
  | { name: "loading"; requestId: number; note: string }
  | {
      name: "ready";
      requestId: number;
      preview: TableDeletePreview;
      note: string;
      nonce: string | null;
    }
  | { name: "deleting"; requestId: number; preview: TableDeletePreview; nonce: string }
  | { name: "failed"; requestId: number; message: string }
  | { name: "deleted" }
  | { name: "dismissed" };
export type DeleteTableEvent =
  | { type: "previewed"; requestId: number; preview: TableDeletePreview }
  | { type: "previewFailed"; requestId: number; message: string }
  | { type: "retry" }
  | { type: "confirm"; nonce: string }
  | { type: "succeeded" }
  /** The table or its Pages changed after the preview. */
  | { type: "changed" }
  /** `unsure` when the confirm may have landed. */
  | { type: "confirmFailed"; message: string; unsure: boolean }
  | { type: "close" };
export type DeleteTableEffect =
  | { type: "loadPreview"; requestId: number }
  | { type: "confirmDelete"; token: string; nonce: string }
  | { type: "finish" }
  | { type: "dismiss" };
type Step = { state: DeleteTableState; effects: DeleteTableEffect[] };

export const CHANGED = "This table changed since you opened this. Check it again, then confirm.";

export const initialDeleteTable = (): DeleteTableState => ({
  name: "loading",
  requestId: 1,
  note: "",
});
export const openingEffects = (state: DeleteTableState): DeleteTableEffect[] =>
  state.name === "loading" ? [{ type: "loadPreview", requestId: state.requestId }] : [];

const load = (requestId: number, note = ""): Step => ({
  state: { name: "loading", requestId, note },
  effects: [{ type: "loadPreview", requestId }],
});

export function transition(state: DeleteTableState, event: DeleteTableEvent): Step {
  const stay: Step = { state, effects: [] };
  if (state.name === "deleted" || state.name === "dismissed") return stay;
  if (event.type === "close")
    return state.name === "deleting"
      ? stay
      : { state: { name: "dismissed" }, effects: [{ type: "dismiss" }] };
  switch (state.name) {
    case "loading":
      if (!("requestId" in event) || event.requestId !== state.requestId) return stay;
      return {
        state:
          event.type === "previewed"
            ? {
                name: "ready",
                requestId: state.requestId,
                preview: event.preview,
                note: state.note,
                nonce: null,
              }
            : { name: "failed", requestId: state.requestId, message: event.message },
        effects: [],
      };
    case "failed":
      return event.type === "retry" ? load(state.requestId + 1) : stay;
    case "ready": {
      if (event.type !== "confirm") return stay;
      const { requestId, preview } = state;
      const nonce = state.nonce ?? event.nonce;
      return {
        state: { name: "deleting", requestId, preview, nonce },
        effects: [{ type: "confirmDelete", token: preview.preview_token, nonce }],
      };
    }
    case "deleting":
      if (event.type === "succeeded")
        return { state: { name: "deleted" }, effects: [{ type: "finish" }] };
      if (event.type === "changed") return load(state.requestId + 1, CHANGED);
      if (event.type !== "confirmFailed") return stay;
      return {
        state: {
          name: "ready",
          requestId: state.requestId,
          preview: state.preview,
          note: event.message,
          nonce: event.unsure ? state.nonce : null,
        },
        effects: [],
      };
  }
}
