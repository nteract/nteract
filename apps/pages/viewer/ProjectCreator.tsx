import * as dialogMachine from "./container-dialog-machine.ts";
import { exceptionMessage } from "./error-message.ts";
// New Project: a title and an optional description, then create_project.
// On success the caller opens the new Project.
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.tsx";
import { formReady, initialCreate } from "./container-dialog-machine.ts";
import { createProject } from "./container-actions.ts";

export type ToolCaller = (name: string, args?: Record<string, unknown>) => Promise<unknown>;
export type ProjectCreatorProps = {
  tool: ToolCaller;
  onClose: () => void;
  onCreated: (result: unknown) => void;
};

export function ProjectCreator({ tool, onClose, onCreated }: ProjectCreatorProps) {
  const [state, dispatch] = useContainerDialog<
    dialogMachine.CreateDialogState,
    dialogMachine.ContainerDialogEvent,
    dialogMachine.ContainerDialogEffect<dialogMachine.CreateDialogState["form"]>
  >(
    initialCreate(),
    (effect, send) => {
      if (effect.type === "write")
        createProject(tool, effect.form, effect.attempt).then(
          (result) => send({ type: "succeeded", result }),
          (error) =>
            send({
              type: "failed",
              message: exceptionMessage(error),
              attempt:
                error && typeof error === "object" && "attempt" in error
                  ? (error.attempt as import("./container-dialog-machine.ts").DialogAttempt | null)
                  : null,
            }),
        );
      else if (effect.type === "finish") onCreated(effect.result);
      else if (effect.type === "dismiss") onClose();
    },
    dialogMachine,
  );
  const submitting = state.name !== "editing";
  return (
    <ContainerDialog id="project-creator-title" title="New Project" dispatch={dispatch}>
      <form
        className="container-form"
        onSubmit={(event) => {
          event.preventDefault();
          dispatch({ type: "submit" });
        }}
      >
        <label className="container-field">
          <span>Title</span>
          <input
            value={state.form.title}
            maxLength={200}
            required
            disabled={submitting}
            onChange={(event) => dispatch({ type: "edit", form: { title: event.target.value } })}
          />
        </label>
        <label className="container-field">
          <span>
            Description <span className="muted">(optional)</span>
          </span>
          <textarea
            rows={3}
            maxLength={2000}
            value={state.form.description}
            disabled={submitting}
            onChange={(event) =>
              dispatch({ type: "edit", form: { description: event.target.value } })
            }
          />
        </label>
        {state.error && (
          <p className="error picker-error" role="alert">
            {state.error}
          </p>
        )}
        <div className="container-actions">
          <button
            type="button"
            className="subtle-button"
            disabled={submitting}
            onClick={() => dispatch({ type: "close" })}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={submitting || !formReady("create", state.form)}
          >
            {submitting ? "Creating…" : "Create Project"}
          </button>
        </div>
      </form>
    </ContainerDialog>
  );
}
