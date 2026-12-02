// Delete Project…: preview consequences (or explain why the Project isn't empty
// yet), then permanently delete on confirmation via delete_project.
import { Trash2 } from "lucide-react";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.jsx";
import * as deleteProjectMachine from "./delete-project-machine.mjs";
import { purgeSummary } from "./trash.mjs";

export function DeleteProjectDialog({ tool, projectId, title, returnFocus, onClose, onDeleted }) {
  const [state, dispatch] = useContainerDialog(
    deleteProjectMachine.initialDeleteProject(projectId),
    (effect, send) => {
      if (effect.type === "loadPreview") {
        tool("delete_project", { project_id: effect.projectId, action: "preview" }).then(
          (preview) => send({ type: "previewLoaded", preview }),
          (error) =>
            send(
              error?.code === "project_not_empty"
                ? { type: "previewBlocked", message: error.message }
                : { type: "previewFailed", message: error?.message || "Couldn't check Project." },
            ),
        );
      } else if (effect.type === "confirmDelete") {
        tool("delete_project", {
          project_id: effect.projectId,
          action: "confirm",
          preview_token: effect.previewToken,
          nonce: effect.nonce,
        }).then(
          () => send({ type: "succeeded" }),
          (error) =>
            send(
              error?.code === "project_not_empty"
                ? { type: "confirmBlocked", message: error.message }
                : {
                    type: "confirmFailed",
                    message: error?.message || "Couldn't delete Project.",
                    keepNonce: error?.code === "outcome_unknown",
                  },
            ),
        );
      } else if (effect.type === "finish") {
        onDeleted(effect.projectId);
      } else if (effect.type === "dismiss") {
        onClose();
      }
    },
    deleteProjectMachine,
  );

  const shownTitle =
    (state.name === "ready" || state.name === "deleting" ? state.preview.title : null) ||
    title ||
    "Untitled";
  const busy = state.name === "deleting";

  return (
    <ContainerDialog
      id="delete-project-dialog-title"
      title={`Delete “${shownTitle}”`}
      className="delete-project-dialog"
      dispatch={dispatch}
      busy={busy}
      returnFocus={returnFocus}
    >
      <div className="container-form">
        {state.name === "loading" && <p role="status">Checking Project…</p>}
        {state.name === "blocked" && (
          <>
            <p role="alert">{state.message}</p>
            <div className="container-actions">
              <button
                type="button"
                className="subtle-button"
                onClick={() => dispatch({ type: "close" })}
              >
                Close
              </button>
              <button
                type="button"
                className="subtle-button"
                onClick={() => dispatch({ type: "retry" })}
              >
                Check again
              </button>
            </div>
          </>
        )}
        {state.name === "failed" && (
          <>
            <p role="alert" className="error">
              {state.message}
            </p>
            <div className="container-actions">
              <button
                type="button"
                className="subtle-button"
                onClick={() => dispatch({ type: "close" })}
              >
                Close
              </button>
              <button
                type="button"
                className="subtle-button"
                onClick={() => dispatch({ type: "retry" })}
              >
                Retry
              </button>
            </div>
          </>
        )}
        {(state.name === "ready" || state.name === "deleting") && (
          <>
            <p>
              <strong>Delete “{shownTitle}” permanently?</strong> Its content document, comments,
              and sharing will be removed. This cannot be undone.
            </p>
            <ul>
              {purgeSummary(state.preview).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            {state.name === "ready" && state.error && (
              <p role="alert" className="error">
                {state.error}
              </p>
            )}
            <div className="container-actions">
              <button
                type="button"
                className="subtle-button"
                disabled={busy}
                onClick={() => dispatch({ type: "close" })}
              >
                Cancel
              </button>
              <button
                type="button"
                className="subtle-button danger"
                disabled={busy}
                onClick={() => dispatch({ type: "confirm", nonce: crypto.randomUUID() })}
              >
                <Trash2 size={16} aria-hidden="true" /> {busy ? "Deleting…" : "Delete permanently"}
              </button>
            </div>
          </>
        )}
      </div>
    </ContainerDialog>
  );
}
