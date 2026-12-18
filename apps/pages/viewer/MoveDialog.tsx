import * as dialogMachine from "./container-dialog-machine.ts";
import { exceptionMessage } from "./error-message.ts";
// Move to…: pick Your items or one of your Projects, optionally a parent Page
// there, then move_page. Native <select>s keep it usable on phones.
import { Button } from "@/components/ui/button";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.tsx";
import { formReady, initialMove } from "./container-dialog-machine.ts";
import {
  loadParentChoices,
  moveDestinations,
  moveOriginPlace,
  movePage,
} from "./container-actions.ts";

export type ProjectSummary = { project_id: string; title?: string };
export type ParentChoiceRow = { page_id: string; title: string; depth: number };
export type MoveDialogProps = {
  tool: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  pageId: string;
  title?: string;
  origin?: import("./container-dialog-machine.ts").MovePageForm | null;
  currentProject?: ProjectSummary | null;
  projects: readonly ProjectSummary[];
  returnFocus?: () => HTMLElement | null | undefined;
  onClose: () => void;
  onMoved: (result: unknown) => void;
};

const YOUR_ITEMS = "your-items";

/**
 * `origin` is where the Page is (`{ target, parent_id }`, see moveOrigin);
 * the form starts there and Move stays off until it changes. `currentProject`
 * (`{ project_id, title }`) names the Page's Project in case `projects`
 * doesn't list it yet.
 */
export function MoveDialog({
  tool,
  pageId,
  title,
  origin,
  currentProject,
  projects,
  returnFocus,
  onClose,
  onMoved,
}: MoveDialogProps) {
  const [state, dispatch] = useContainerDialog<
    dialogMachine.MoveDialogState,
    dialogMachine.ContainerDialogEvent,
    dialogMachine.ContainerDialogEffect<dialogMachine.MoveDialogState["form"]>
  >(
    initialMove(origin ?? null),
    (effect, send) => {
      if (effect.type === "loadParents")
        loadParentChoices(tool, effect.target, pageId).then(
          (rows) => send({ type: "parentsLoaded", target: effect.target, rows }),
          (error) =>
            send({
              type: "parentsFailed",
              target: effect.target,
              message: exceptionMessage(error),
            }),
        );
      else if (effect.type === "write")
        movePage(tool, pageId, effect.form, effect.attempt).then(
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
      else if (effect.type === "finish") onMoved(effect.result);
      else if (effect.type === "dismiss") onClose();
    },
    dialogMachine,
  );
  const submitting = state.name !== "editing";
  const destinations = moveDestinations(projects, currentProject);
  const { parents } = state;
  const parentRows = parents.rows as ParentChoiceRow[];
  // Where the Page is now. The menu's row says only "Move to…".
  const now = moveOriginPlace(
    state.origin,
    destinations,
    parents.target === state.origin.target ? parentRows : [],
  );
  return (
    <ContainerDialog
      title={`Move “${title || "Untitled"}”`}
      className="move-dialog"
      dispatch={dispatch}
      busy={state.name === "submitting"}
      returnFocus={returnFocus}
    >
      <form
        className="container-form"
        onSubmit={(event) => {
          event.preventDefault();
          dispatch({ type: "submit" });
        }}
      >
        <p className="muted container-note move-now">
          Now in <b>{now.place}</b>
          {now.parent && (
            <>
              , under <b>{now.parent}</b>
            </>
          )}
          .
        </p>
        <label className="container-field">
          <span>Move to</span>
          <select
            value={state.form.target ?? YOUR_ITEMS}
            disabled={submitting}
            onChange={(event) =>
              dispatch({
                type: "edit",
                form: { target: event.target.value === YOUR_ITEMS ? null : event.target.value },
              })
            }
          >
            {destinations.map((destination) => (
              <option
                key={destination.target ?? YOUR_ITEMS}
                value={destination.target ?? YOUR_ITEMS}
              >
                {destination.title}
              </option>
            ))}
          </select>
        </label>
        <label className="container-field">
          <span>
            Under <span className="muted">(optional)</span>
          </span>
          <select
            value={state.form.parent_id ?? ""}
            disabled={submitting || parents.status !== "ready"}
            onChange={(event) =>
              dispatch({ type: "edit", form: { parent_id: event.target.value || null } })
            }
          >
            <option value="">Top level</option>
            {state.form.parent_id &&
              !parentRows.some((row) => row.page_id === state.form.parent_id) && (
                // The Page's own parent, until its list loads.
                <option value={state.form.parent_id}>Current parent</option>
              )}
            {parentRows.map((row) => (
              <option key={row.page_id} value={row.page_id}>
                {`${"\u00a0\u00a0".repeat(row.depth)}${row.title}`}
              </option>
            ))}
          </select>
        </label>
        {parents.status === "loading" && (
          <p className="muted" role="status">
            Loading Pages…
          </p>
        )}
        {parents.status === "failed" && (
          <p className="muted" role="status">
            Couldn't list Pages there; the Page can still move to the top level.
          </p>
        )}
        <p className="muted container-note">
          {state.form.parent_id
            ? "Sub-pages move with it. Inherited sharing follows the new parent and Project."
            : state.form.target
              ? "Sub-pages move with it. Inherited sharing follows the new Project."
              : "Sub-pages move with it. Moving to Your items ends access inherited from any previous parent or Project; direct Page grants stay."}
        </p>
        {state.error && (
          <p className="error picker-error" role="alert">
            {state.error}
          </p>
        )}
        <div className="container-actions">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => dispatch({ type: "close" })}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={submitting || !formReady("move", state.form, state.origin)}
          >
            {submitting ? "Moving…" : "Move"}
          </Button>
        </div>
      </form>
    </ContainerDialog>
  );
}
