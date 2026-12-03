// Delete Project…: preview consequences (or explain why the Project isn't empty
// yet), then permanently delete on confirmation via delete_project.
import { Trash2 } from "lucide-react";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.tsx";
import * as deleteProjectMachine from "./delete-project-machine.ts";
import { isUnansweredFailure } from "./request.ts";
import { purgeSummary } from "./trash.ts";

export type ProjectDeletePreview = import("./delete-project-machine.ts").ProjectDeletePreview;
export type DeleteProjectDialogProps = {
  tool: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  projectId: string;
  title?: string;
  returnFocus?: () => HTMLElement | null | undefined;
  onClose: () => void;
  onDeleted: (projectId: string) => void;
};

function errorInfo(error: unknown) {
  const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  return {
    code: typeof rec.code === "string" ? rec.code : undefined,
    message: typeof rec.message === "string" ? rec.message : undefined,
    status: typeof rec.status === "number" ? rec.status : 0,
  };
}

export function DeleteProjectDialog({
  tool,
  projectId,
  title,
  returnFocus,
  onClose,
  onDeleted,
}: DeleteProjectDialogProps) {
  const [state, dispatch] = useContainerDialog(
    deleteProjectMachine.initialDeleteProject(projectId),
    (effect, send) => {
      if (effect.type === "loadPreview") {
        tool("delete_project", { project_id: effect.projectId, action: "preview" }).then(
          (preview) =>
            send({
              type: "previewLoaded",
              requestId: effect.requestId,
              preview: preview as ProjectDeletePreview,
            }),
          (error) => {
            const info = errorInfo(error);
            send(
              info.code === "project_not_empty"
                ? {
                    type: "previewBlocked",
                    requestId: effect.requestId,
                    message: info.message || "Project isn't empty.",
                  }
                : {
                    type: "previewFailed",
                    requestId: effect.requestId,
                    message: info.message || "Couldn't check Project.",
                  },
            );
          },
        );
      } else if (effect.type === "confirmDelete") {
        tool("delete_project", {
          project_id: effect.projectId,
          action: "confirm",
          preview_token: effect.previewToken,
          nonce: effect.nonce,
        }).then(
          () => send({ type: "succeeded" }),
          (error) => {
            const info = errorInfo(error);
            if (info.code === "project_not_empty") {
              send({ type: "confirmBlocked", message: info.message || "Project isn't empty." });
            } else if (info.code === "purge_preview_invalid") {
              send({
                type: "confirmPreviewInvalid",
                message:
                  info.message ||
                  "This Project changed since the preview. Review the latest summary before deleting.",
              });
            } else {
              send({
                type: "confirmFailed",
                message: info.message || "Couldn't delete Project.",
                keepNonce:
                  info.code === "outcome_unknown" ||
                  isUnansweredFailure(error) ||
                  info.status >= 500,
              });
            }
          },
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
      role="alertdialog"
      describedBy={
        state.name === "ready" || state.name === "deleting"
          ? "delete-project-dialog-desc"
          : undefined
      }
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
            <p id="delete-project-dialog-desc" className="dialog-lead">
              <strong>Delete “{shownTitle}” permanently?</strong> Its content document, comments,
              and sharing will be removed. This cannot be undone.
            </p>
            <ul className="dialog-impact-list">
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
                className="primary danger-action"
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
