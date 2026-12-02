// @ts-check
// Explicit state machine for DeleteProjectDialog (ContainerDialog.jsx).
// Preview runs on open, distinguishing an empty Project ready for confirmation
// from a non-empty Project (`project_not_empty`) or a transient error. A write
// in flight (`deleting`) cannot be dismissed so its outcome stays visible.

/**
 * @typedef {{
 *   project_id: string;
 *   title?: string;
 *   preview_token: string;
 *   collaborators?: Array<{ principal: string; display_name?: string; email?: string; role?: string }>;
 *   pending_invitations?: number;
 *   comment_count?: number | null;
 * }} ProjectDeletePreview
 *
 * @typedef {
 *   | { name: "loading"; projectId: string }
 *   | { name: "blocked"; projectId: string; message: string }
 *   | { name: "failed"; projectId: string; message: string }
 *   | { name: "ready"; projectId: string; preview: ProjectDeletePreview; error: string; nonce: string | null }
 *   | { name: "deleting"; projectId: string; preview: ProjectDeletePreview; nonce: string }
 *   | { name: "deleted"; projectId: string }
 *   | { name: "dismissed"; projectId: string }
 * } DeleteProjectState
 *
 * @typedef {
 *   | { type: "previewLoaded"; preview: ProjectDeletePreview }
 *   | { type: "previewBlocked"; message: string }
 *   | { type: "previewFailed"; message: string }
 *   | { type: "retry" }
 *   | { type: "confirm"; nonce: string }
 *   | { type: "succeeded" }
 *   | { type: "confirmBlocked"; message: string }
 *   | { type: "confirmFailed"; message: string; keepNonce?: boolean }
 *   | { type: "close" }
 * } DeleteProjectEvent
 *
 * @typedef {
 *   | { type: "loadPreview"; projectId: string }
 *   | { type: "confirmDelete"; projectId: string; previewToken: string; nonce: string }
 *   | { type: "finish"; projectId: string }
 *   | { type: "dismiss" }
 * } DeleteProjectEffect
 */

/**
 * @param {string} projectId
 * @returns {DeleteProjectState}
 */
export function initialDeleteProject(projectId) {
  return { name: "loading", projectId };
}

/**
 * @param {DeleteProjectState} state
 * @returns {DeleteProjectEffect[]}
 */
export function openingEffects(state) {
  return state.name === "loading" ? [{ type: "loadPreview", projectId: state.projectId }] : [];
}

/**
 * @param {DeleteProjectState} state
 * @param {DeleteProjectEvent} event
 * @returns {{ state: DeleteProjectState; effects: DeleteProjectEffect[] }}
 */
export function transition(state, event) {
  if (state.name === "deleted" || state.name === "dismissed") {
    return { state, effects: [] };
  }
  if (event.type === "close") {
    if (state.name === "deleting") return { state, effects: [] };
    return {
      state: { name: "dismissed", projectId: state.projectId },
      effects: [{ type: "dismiss" }],
    };
  }
  if (state.name === "loading") {
    if (event.type === "previewLoaded") {
      return {
        state: {
          name: "ready",
          projectId: state.projectId,
          preview: event.preview,
          error: "",
          nonce: null,
        },
        effects: [],
      };
    }
    if (event.type === "previewBlocked") {
      return {
        state: { name: "blocked", projectId: state.projectId, message: event.message },
        effects: [],
      };
    }
    if (event.type === "previewFailed") {
      return {
        state: { name: "failed", projectId: state.projectId, message: event.message },
        effects: [],
      };
    }
    return { state, effects: [] };
  }
  if (state.name === "blocked" || state.name === "failed") {
    if (event.type === "retry") {
      return {
        state: { name: "loading", projectId: state.projectId },
        effects: [{ type: "loadPreview", projectId: state.projectId }],
      };
    }
    return { state, effects: [] };
  }
  if (state.name === "ready") {
    if (event.type === "confirm") {
      const nonce = state.nonce ?? event.nonce;
      return {
        state: {
          name: "deleting",
          projectId: state.projectId,
          preview: state.preview,
          nonce,
        },
        effects: [
          {
            type: "confirmDelete",
            projectId: state.projectId,
            previewToken: state.preview.preview_token,
            nonce,
          },
        ],
      };
    }
    if (event.type === "retry") {
      return {
        state: { name: "loading", projectId: state.projectId },
        effects: [{ type: "loadPreview", projectId: state.projectId }],
      };
    }
    return { state, effects: [] };
  }
  if (state.name === "deleting") {
    if (event.type === "succeeded") {
      return {
        state: { name: "deleted", projectId: state.projectId },
        effects: [{ type: "finish", projectId: state.projectId }],
      };
    }
    if (event.type === "confirmBlocked") {
      return {
        state: { name: "blocked", projectId: state.projectId, message: event.message },
        effects: [],
      };
    }
    if (event.type === "confirmFailed") {
      return {
        state: {
          name: "ready",
          projectId: state.projectId,
          preview: state.preview,
          error: event.message,
          nonce: event.keepNonce ? state.nonce : null,
        },
        effects: [],
      };
    }
    return { state, effects: [] };
  }
  return { state, effects: [] };
}
