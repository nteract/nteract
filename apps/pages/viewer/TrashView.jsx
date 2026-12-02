// @ts-check
import { useEffect, useRef, useState } from "react";
import { FileText, RotateCcw, Trash2 } from "lucide-react";
import { pageLinkPath, pageTitleSlug, isPlainNavigation } from "../shared/routes.mjs";
import {
  confirmPurge,
  listTrash,
  previewPurge,
  purgeSummary,
  purgeGrant,
  restorePage,
  retirePurgedPage,
  trashedDate,
} from "./trash.mjs";

/**
 * @typedef {{
 *   page_id: string;
 *   title?: string;
 *   trashed_at?: string | null;
 *   [key: string]: unknown;
 * }} TrashedPage
 * @typedef {import("./trash.mjs").PurgePreview & { title?: string }} TrashPurgePreview
 * @typedef {{
 *   tool: import("./trash.mjs").ToolCaller;
 *   principal: string;
 *   identity: Parameters<typeof purgeGrant>[0];
 *   onOpen: (pageId: string, options?: { slug?: string | null }) => unknown;
 *   onRestored: (pageId: string) => Promise<void> | void;
 *   onPurged: (pageId: string) => Promise<void> | void;
 *   onBack: () => void;
 * }} TrashViewProps
 */

/** @param {unknown} cause */
const errorMessage = (cause) => (cause instanceof Error ? cause.message : String(cause));

/** Owner-only Trash. Opening a trashed Page shows a read-only preview.
 * `identity` is the signed-in account whose local copies a purge archives.
 * @param {TrashViewProps} props */
export function TrashView({ tool, principal, identity, onOpen, onRestored, onPurged, onBack }) {
  const [pages, setPages] = useState(/** @type {TrashedPage[] | null} */ (null));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(/** @type {string | null} */ (null));
  const [preview, setPreview] = useState(/** @type {TrashPurgePreview | null} */ (null));
  const generation = useRef(0);
  const load = async () => {
    const revision = ++generation.current;
    try {
      const listed = await listTrash(tool);
      if (revision === generation.current) setPages(/** @type {TrashedPage[]} */ (listed));
    } catch (cause) {
      if (revision === generation.current) setError(errorMessage(cause));
    }
  };
  useEffect(() => {
    void load();
    return () => {
      generation.current++;
    };
  }, [principal]);
  /**
   * @param {string} pageId
   * @param {() => Promise<void>} action
   */
  async function run(pageId, action) {
    setBusy(pageId);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }
  /** @param {TrashedPage} page */
  const restore = (page) =>
    run(page.page_id, async () => {
      await restorePage(tool, page.page_id, principal);
      setPreview(null);
      await onRestored(page.page_id);
      await load();
    });
  /** @param {TrashedPage} page */
  const review = (page) =>
    run(page.page_id, async () => {
      setPreview(await previewPurge(tool, page.page_id, principal));
    });
  const purge = () => {
    if (!preview) return;
    const currentPreview = preview;
    return run(currentPreview.page_id, async () => {
      const pageId = currentPreview.page_id;
      const grant = await purgeGrant(identity, pageId);
      await confirmPurge(tool, currentPreview, principal);
      setPreview(null);
      // The host's copy is gone; this browser's copy moves to the recovery
      // archive. A failed archive is reported after the listing refreshes.
      /** @type {unknown} */
      let kept;
      try {
        await retirePurgedPage(identity, pageId, grant);
      } catch (cause) {
        kept = cause;
      }
      await onPurged(pageId);
      await load();
      if (kept)
        throw Error(
          `The Page was deleted, but this browser couldn't move its copy to the recovery archive: ${errorMessage(kept)}`,
        );
    });
  };
  return (
    <main className="page-library trash-view">
      <div className="library-heading">
        <h1>Trash</h1>
        <button className="subtle-button" onClick={onBack}>
          Back to pages
        </button>
      </div>
      <p className="muted">
        Pages in Trash are hidden from collaborators. Restore a Page to bring it back with its
        comments and sharing. Pages stay here until you restore or delete them.
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {pages === null && !error && <p role="status">Loading…</p>}
      {pages?.length === 0 && <p className="muted">Trash is empty.</p>}
      <ul className="page-list page-cards" aria-label="Pages in Trash">
        {(pages ?? []).map((page) => (
          <li className="page-row trash-row" key={page.page_id}>
            <a
              className="page-card"
              href={pageLinkPath(page)}
              onClick={(event) => {
                if (isPlainNavigation(event)) {
                  event.preventDefault();
                  void onOpen(page.page_id, { slug: pageTitleSlug(page.title) });
                }
              }}
            >
              <FileText size={19} aria-hidden="true" />
              <span className="page-card-title">{page.title || "Untitled"}</span>
              <span className="page-card-meta">Trashed {trashedDate(page.trashed_at ?? "")}</span>
            </a>
            <button
              className="subtle-button"
              disabled={busy === page.page_id}
              onClick={() => restore(page)}
            >
              <RotateCcw size={16} aria-hidden="true" /> Restore
            </button>
            <button
              className="subtle-button danger"
              disabled={busy === page.page_id}
              onClick={() => review(page)}
            >
              <Trash2 size={16} aria-hidden="true" /> Delete permanently
            </button>
            {preview && preview.page_id === page.page_id && (
              <div className="access-notice purge-confirmation" role="alertdialog">
                <p>
                  <strong>Delete “{preview.title || "Untitled"}” permanently?</strong> This cannot
                  be undone.
                </p>
                <ul>
                  {purgeSummary(preview).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                <button className="danger" disabled={busy === page.page_id} onClick={purge}>
                  Delete permanently
                </button>
                <button onClick={() => setPreview(null)}>Cancel</button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </main>
  );
}
