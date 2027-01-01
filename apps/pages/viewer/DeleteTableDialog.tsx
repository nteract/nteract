// Delete table…, on a table's own page: say what goes, then delete it for good.
// The host decides who may (worker/table-host.ts).
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.tsx";
import * as machine from "./delete-table-machine.ts";
import { exceptionMessage } from "./error-message.ts";
import { isUnansweredFailure } from "./request.ts";
import { confirmTableDelete, previewTableDelete } from "./table-client.ts";

const count = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

export function DeleteTableDialog({
  tableId,
  title,
  returnFocus,
  onClose,
}: {
  tableId: string;
  title: string;
  returnFocus: () => HTMLElement | null | undefined;
  onClose: () => void;
}) {
  const [state, dispatch] = useContainerDialog(
    machine.initialDeleteTable(),
    (effect: machine.DeleteTableEffect, send: (event: machine.DeleteTableEvent) => void) => {
      if (effect.type === "loadPreview") {
        const { requestId } = effect;
        previewTableDelete(tableId).then(
          (preview) => send({ type: "previewed", requestId, preview }),
          (error) => send({ type: "previewFailed", requestId, message: exceptionMessage(error) }),
        );
      } else if (effect.type === "confirmDelete") {
        confirmTableDelete(tableId, effect.token, effect.nonce).then(
          () => send({ type: "succeeded" }),
          (error) => {
            const { code, status = 0 } = error as { code?: unknown; status?: number };
            // Someone or something else deleted it first.
            if (code === "table_deleted") send({ type: "succeeded" });
            else if (code === "purge_preview_invalid") send({ type: "changed" });
            else
              send({
                type: "confirmFailed",
                message: exceptionMessage(error),
                unsure: isUnansweredFailure(error) || status >= 500,
              });
          },
        );
      } else onClose();
    },
    machine,
  );
  if (state.name === "deleted" || state.name === "dismissed") return null;
  const busy = state.name === "deleting";
  const preview = "preview" in state ? state.preview : null;
  const shown = (preview ? preview.title : title) || "Untitled";
  return (
    <ContainerDialog
      title={`Delete “${shown}”`}
      className="delete-table-dialog max-w-[460px]"
      role="alertdialog"
      description={
        <>
          Delete the table <strong>“{shown}”</strong> permanently? This cannot be undone.
        </>
      }
      busy={busy}
      returnFocus={returnFocus}
      dispatch={dispatch}
    >
      <div className="container-form">
        {state.name === "loading" && <p role="status">Checking the table…</p>}
        {preview && (
          <ul className="dialog-impact-list">
            <li>
              {count(preview.row_count, "row")} and the table&apos;s whole history will be deleted.
            </li>
            <li>
              It will disappear from {count(preview.page_count, "Page")}, for everyone who can open{" "}
              {preview.page_count === 1 ? "it" : "them"}.
            </li>
          </ul>
        )}
        {state.name === "failed" && (
          <p role="alert" className="error">
            {state.message}
          </p>
        )}
        {state.name === "ready" && state.note && (
          <p role="alert" className="error">
            {state.note}
          </p>
        )}
        <div className="container-actions">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => dispatch({ type: "close" })}
          >
            Cancel
          </Button>
          {state.name === "failed" ? (
            <Button type="button" variant="outline" onClick={() => dispatch({ type: "retry" })}>
              Try again
            </Button>
          ) : (
            <Button
              type="button"
              variant="destructive"
              disabled={state.name !== "ready"}
              onClick={() => dispatch({ type: "confirm", nonce: crypto.randomUUID() })}
            >
              <Trash2 size={16} aria-hidden="true" /> {busy ? "Deleting…" : "Delete permanently"}
            </Button>
          )}
        </div>
      </div>
    </ContainerDialog>
  );
}
