import type { NotebookHost } from "@nteract/notebook-host";
import { NotebookClient } from "runtimed";
import { logger } from "@/lib/logger";

/**
 * Notebook file operations — save, open, clone.
 *
 * In-place save goes straight to the daemon via `host.transport`. Save-as,
 * open, and clone go through `NotebookHost` because they include host-shell
 * side effects such as file dialogs, recent-menu updates, and window creation.
 */

const IPYNB_FILTER = { name: "Jupyter Notebook", extensions: ["ipynb"] };

/**
 * Save the current notebook to disk.
 *
 * If the notebook already has a path, saves in place via the daemon.
 * Otherwise opens a save dialog for the user to choose a location and
 * forwards to `save_notebook_as` (still Tauri-side because save-as has
 * window/menu side effects).
 *
 * @param host - The notebook host (for dialogs and transport).
 * @param flushSync - Flush any pending debounced sync before saving so
 *   the daemon has the latest source when writing to disk.
 * @param hasPath - Whether the notebook has a saved path. Read from
 *   `runtimeState.path` by the caller; passed in so this helper doesn't
 *   need to round-trip to Tauri for the check.
 * @returns `true` if saved successfully, `false` on cancel or error.
 */
export async function saveNotebook(
  host: NotebookHost,
  flushSync: () => Promise<boolean | void>,
  hasPath: boolean,
  options: { hosted?: boolean; onError?: (message: string) => void } = {},
): Promise<boolean> {
  try {
    const flushed = await flushSync();
    if (flushed === false) {
      options.onError?.(
        "Notebook changes could not be synchronized. Check the connection and retry.",
      );
      return false;
    }

    // A daemon-mediated hosted room is already persisted by its cloud host.
    // Its daemon-local room is intentionally ephemeral, so `path == null`
    // must not be interpreted as an untitled local notebook that needs Save As.
    if (options.hosted) return true;

    if (hasPath) {
      const client = new NotebookClient({ transport: host.transport });
      const outcome = await client.saveNotebook({ formatCells: true });
      if (outcome.outcome === "blocked") {
        logger.error("[notebook-file-ops] Save blocked:", outcome.reason);
        // A newer checkpoint superseding this request is not a save failure.
        if (outcome.reason.type !== "superseded") {
          options.onError?.(
            "message" in outcome.reason
              ? outcome.reason.message
              : outcome.reason.type === "path_already_open"
                ? "This file is already open in another notebook. Choose a different path."
                : "The notebook could not be saved. Restart the application and retry.",
          );
        }
        return false;
      }
    } else {
      const defaultDir = await host.notebook.getDefaultSaveDirectory();
      const filePath = await host.dialog.saveFile({
        filters: [IPYNB_FILTER],
        defaultPath: `${defaultDir}/Untitled.ipynb`,
      });
      if (!filePath) return false;
      await host.notebook.saveAs(filePath);
    }

    return true;
  } catch (e) {
    logger.error("[notebook-file-ops] Save failed:", e);
    options.onError?.(e instanceof Error ? e.message : String(e));
    return false;
  }
}

/**
 * Open a notebook file in a new window via a file picker dialog.
 */
export async function openNotebookFile(host: NotebookHost): Promise<void> {
  try {
    const filePath = await host.dialog.openFile({
      filters: [IPYNB_FILTER],
    });
    if (!filePath) return;
    await host.notebook.openInNewWindow(filePath);
  } catch (e) {
    logger.error("[notebook-file-ops] Open failed:", e);
  }
}

/**
 * Fork the current notebook into a new ephemeral (in-memory) notebook and
 * open it in a new window. No file dialog — the daemon seeds a new room
 * from the current doc, the window attaches to it. User can Save-As to
 * persist later.
 *
 * The host shell handles the new-window attachment after the daemon creates
 * the ephemeral room.
 */
export async function cloneNotebookFile(host: NotebookHost): Promise<void> {
  try {
    await host.notebook.cloneToEphemeral();
  } catch (e) {
    logger.error("[notebook-file-ops] Clone failed:", e);
  }
}
