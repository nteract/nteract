import { EmptyStateArt } from "./EmptyStateArt.tsx";
import { exceptionMessage } from "./error-message.ts";
import { useEffect, useRef, useState } from "react";
import { FileText, Plus, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { pageLinkPath, pageTitleSlug, isPlainNavigation } from "../shared/routes.ts";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.tsx";
import { purgeOneTrashedPage } from "./empty-trash.ts";
import * as emptyTrashMachine from "./empty-trash-machine.ts";
import type { EmptyTrashPage } from "./empty-trash-machine.ts";
import { ListSkeleton } from "./ListSkeleton.tsx";
import { LIBRARY_TABS } from "./Library.tsx";
import { ProjectFilterBar } from "./ProjectFilterBar.tsx";
import {
  confirmPurge,
  listTrash,
  previewPurge,
  purgeSummary,
  purgeGrant,
  restorePage,
  retirePurgedPage,
  trashedDate,
} from "./trash.ts";

export type TrashedPage = {
  page_id: string;
  title?: string;
  trashed_at?: string | null;
  [key: string]: unknown;
};
export type TrashPurgePreview = import("./trash.ts").PurgePreview & { title?: string };
export type TrashViewProps = {
  tool: import("./trash.ts").ToolCaller;
  principal: string;
  identity: Parameters<typeof purgeGrant>[0];
  projects?: readonly { project_id: string; title?: string; description?: string }[];
  creating?: boolean;
  onOpen: (pageId: string, options?: { slug?: string | null }) => unknown;
  onRestored: (pageId: string) => Promise<void> | void;
  onPurged: (pageId: string) => Promise<void> | void;
  onEmptied?: (result: {
    deletedIds: readonly string[];
    partial?: boolean;
  }) => Promise<void> | void;
  onBack: () => void;
  onSelectTab?: (access: import("../shared/routes.ts").LibraryAccess) => void;
  onSelectProject?: (projectId: string) => void;
  onOpenProject?: (projectId: string) => void;
  onCreate?: () => void;
  onCreateProject?: () => void;
};

/**
 * Owner-only Trash. Opening a trashed Page shows a read-only preview.
 * `identity` is the signed-in account whose local copies a purge archives.
 */
export function TrashView({
  tool,
  principal,
  identity,
  projects,
  creating = false,
  onOpen,
  onRestored,
  onPurged,
  onEmptied,
  onBack,
  onSelectTab,
  onSelectProject,
  onOpenProject,
  onCreate,
  onCreateProject,
}: TrashViewProps) {
  const [pages, setPages] = useState(null as TrashedPage[] | null);
  const [error, setError] = useState("");
  const [purgeError, setPurgeError] = useState("");
  const [stalePreview, setStalePreview] = useState(false);
  const [busy, setBusy] = useState(null as string | null);
  const [preview, setPreview] = useState(null as TrashPurgePreview | null);
  const [emptyPages, setEmptyPages] = useState(null as EmptyTrashPage[] | null);
  const returnFocus = useRef(null as HTMLElement | null);
  const emptyReturnFocus = useRef(null as HTMLElement | null);
  const emptyReportedIds = useRef(new Set<string>());
  const headingRef = useRef(null as HTMLHeadingElement | null);
  const generation = useRef(0);
  const load = async () => {
    const revision = ++generation.current;
    try {
      const listed = await listTrash(tool);
      if (revision === generation.current) setPages(listed as TrashedPage[]);
    } catch (cause) {
      if (revision === generation.current) setError(exceptionMessage(cause));
    }
  };
  useEffect(() => {
    setPreview(null);
    setEmptyPages(null);
    void load();
    return () => {
      generation.current++;
    };
  }, [principal]);

  async function run(pageId: string, action: () => Promise<void>) {
    setBusy(pageId);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(exceptionMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  const restore = (page: TrashedPage) =>
    run(page.page_id, async () => {
      await restorePage(tool, page.page_id, principal);
      setPreview(null);
      await onRestored(page.page_id);
      await load();
    });

  const review = (page: TrashedPage, trigger?: HTMLElement | null) => {
    returnFocus.current = trigger ?? null;
    setPurgeError("");
    setStalePreview(false);
    return run(page.page_id, async () => {
      setPreview(await previewPurge(tool, page.page_id, principal));
    });
  };
  const closePreview = () => {
    if (preview && busy === preview.page_id) return;
    setPurgeError("");
    setStalePreview(false);
    setPreview(null);
  };
  const purge = () => {
    if (!preview || stalePreview || busy === preview.page_id) return;
    const currentPreview = preview;
    const pageId = currentPreview.page_id;
    setBusy(pageId);
    setPurgeError("");
    setError("");
    return (async () => {
      let confirmed = false;
      try {
        const grant = await purgeGrant(identity, pageId);
        await confirmPurge(tool, currentPreview, principal);
        confirmed = true;
        // The trashed row will be removed by load(); hand focus to the Trash
        // heading so closing the dialog does not leave focus on a removed row.
        returnFocus.current = null;
        setPreview(null);
        // The host's copy is gone; this browser's copy moves to the recovery
        // archive. A failed archive is reported after the listing refreshes.
        let kept: unknown;
        try {
          await retirePurgedPage(identity, pageId, grant);
        } catch (cause) {
          kept = cause;
        }
        await onPurged(pageId);
        await load();
        if (kept)
          setError(
            `The Page was deleted, but this browser couldn't move its copy to the recovery archive: ${exceptionMessage(kept)}`,
          );
      } catch (cause) {
        if (confirmed) {
          setError(exceptionMessage(cause));
        } else if (
          cause &&
          typeof cause === "object" &&
          (cause as { code?: unknown }).code === "purge_preview_invalid"
        ) {
          try {
            setPreview(await previewPurge(tool, pageId, principal));
            setStalePreview(false);
            setPurgeError(
              "This Page changed since you opened this dialog. Review the updated summary and confirm again.",
            );
          } catch (refreshCause) {
            setStalePreview(true);
            setPurgeError(exceptionMessage(refreshCause));
          }
        } else {
          setPurgeError(exceptionMessage(cause));
        }
      } finally {
        setBusy(null);
      }
    })();
  };
  const openEmptyTrash = (trigger: HTMLElement) => {
    if (!pages?.length) return;
    emptyReturnFocus.current = trigger;
    emptyReportedIds.current = new Set();
    setError("");
    setEmptyPages(
      pages.map((page) => ({ page_id: page.page_id, title: page.title || "Untitled" })),
    );
  };
  const emptyTrashButton =
    pages && pages.length > 0 ? (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="text-destructive hover:bg-destructive/10 hover:text-destructive max-sm:min-h-10"
        disabled={busy !== null || emptyPages !== null}
        onClick={(event) => openEmptyTrash(event.currentTarget)}
      >
        <Trash2 size={15} aria-hidden="true" /> Empty Trash
      </Button>
    ) : null;
  return (
    <main className="page-library index-view library-view trash-view">
      {onSelectTab ? (
        <>
          <h1 ref={headingRef} tabIndex={-1} className="sr-only">
            Trash
          </h1>
          <div className="library-workspace-bar">
            <ProjectFilterBar
              projects={projects}
              selectedProjectId={null}
              onSelect={(projectId: string | null) => {
                if (projectId) onSelectProject?.(projectId);
                else onSelectTab(null);
              }}
              onOpenProject={onOpenProject}
              onCreateProject={onCreateProject}
            />
            {onCreate && (
              <div className="library-actions">
                <Button
                  type="button"
                  className="library-create-button"
                  onClick={onCreate}
                  disabled={creating}
                >
                  <Plus size={18} aria-hidden="true" />
                  <span className="library-create-label">New Page</span>
                </Button>
              </div>
            )}
          </div>
          <div className="library-controls">
            <div className="library-tabs">
              <div className="library-tabs-primary" role="group" aria-label="Show">
                {LIBRARY_TABS.map(({ access, label }) => (
                  <button
                    key={label}
                    type="button"
                    className="library-tab"
                    onClick={() => onSelectTab(access)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="library-tabs-sep" aria-hidden="true" />
              <span className="library-tab library-tab-trash" aria-current="page">
                <Trash2 size={15} aria-hidden="true" /> Trash
              </span>
            </div>
            {emptyTrashButton && <div className="library-options">{emptyTrashButton}</div>}
          </div>
        </>
      ) : (
        <div className="library-heading">
          <h1 ref={headingRef} tabIndex={-1}>
            Trash
          </h1>
          <div className="library-actions">
            {emptyTrashButton}
            <Button type="button" variant="outline" size="sm" onClick={onBack}>
              Back to pages
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {pages === null && !error && <ListSkeleton variant="list" count={3} />}
      {pages?.length === 0 && !error && (
        <p className="muted illustrated-empty" role="status">
          <EmptyStateArt state="trash" />
          Trash is empty.
        </p>
      )}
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
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy === page.page_id || emptyPages !== null}
              onClick={() => restore(page)}
            >
              <RotateCcw size={16} aria-hidden="true" /> Restore
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy === page.page_id || emptyPages !== null}
              onClick={(event) => review(page, event.currentTarget)}
            >
              <Trash2 size={16} aria-hidden="true" /> Delete permanently
            </Button>
          </li>
        ))}
      </ul>
      {preview && (
        <ContainerDialog
          title={`Delete “${preview.title || "Untitled"}”`}
          className="purge-confirmation max-w-[460px]"
          role="alertdialog"
          description={
            <>
              Delete <strong>“{preview.title || "Untitled"}”</strong> permanently? This cannot be
              undone.
            </>
          }
          busy={busy === preview.page_id}
          returnFocus={() =>
            returnFocus.current?.isConnected ? returnFocus.current : headingRef.current
          }
          dispatch={({ type }) => {
            if (type === "close") closePreview();
          }}
        >
          <div className="container-form">
            {!stalePreview && (
              <ul className="dialog-impact-list">
                {purgeSummary(preview).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            {purgeError && (
              <p role="alert" className="error">
                {purgeError}
              </p>
            )}
            <div className="container-actions">
              <Button
                type="button"
                variant="outline"
                disabled={busy === preview.page_id}
                onClick={closePreview}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={stalePreview || busy === preview.page_id}
                onClick={purge}
              >
                <Trash2 size={16} aria-hidden="true" />{" "}
                {busy === preview.page_id ? "Deleting…" : "Delete permanently"}
              </Button>
            </div>
          </div>
        </ContainerDialog>
      )}
      {emptyPages && (
        <EmptyTrashDialog
          pages={emptyPages}
          tool={tool}
          principal={principal}
          identity={identity}
          returnFocus={() =>
            emptyReturnFocus.current?.isConnected ? emptyReturnFocus.current : headingRef.current
          }
          onSyncPartial={async (deletedIds) => {
            try {
              if (onEmptied) {
                await onEmptied({ deletedIds, partial: true });
              } else {
                for (const id of deletedIds) {
                  if (emptyReportedIds.current.has(id)) continue;
                  emptyReportedIds.current.add(id);
                  await onPurged(id);
                }
              }
            } catch (cause) {
              setError(exceptionMessage(cause));
            } finally {
              await load();
            }
          }}
          onFinish={async ({ deletedIds, archiveFailures }) => {
            emptyReturnFocus.current = null;
            setEmptyPages(null);
            if (archiveFailures > 0) setError(archiveFailureMessage(archiveFailures));
            try {
              if (onEmptied) {
                await onEmptied({ deletedIds });
              } else {
                for (const id of deletedIds) {
                  if (emptyReportedIds.current.has(id)) continue;
                  emptyReportedIds.current.add(id);
                  await onPurged(id);
                }
              }
            } catch (cause) {
              setError(exceptionMessage(cause));
            } finally {
              await load();
            }
          }}
          onDismiss={({ archiveFailures, skippedCount }) => {
            setEmptyPages(null);
            if (archiveFailures > 0) setError(archiveFailureMessage(archiveFailures));
            if (skippedCount > 0) void load();
          }}
        />
      )}
    </main>
  );
}

const archiveFailureMessage = (count: number) =>
  count === 1
    ? "Deleted Pages were removed, but this browser couldn't move 1 copy to the recovery archive."
    : `Deleted Pages were removed, but this browser couldn't move ${count} copies to the recovery archive.`;

type EmptyTrashDialogProps = {
  pages: readonly EmptyTrashPage[];
  tool: import("./trash.ts").ToolCaller;
  principal: string;
  identity: Parameters<typeof purgeGrant>[0];
  returnFocus: () => HTMLElement | null | undefined;
  onSyncPartial: (deletedIds: readonly string[]) => Promise<void> | void;
  onFinish: (result: {
    deletedIds: readonly string[];
    archiveFailures: number;
  }) => Promise<void> | void;
  onDismiss: (result: { archiveFailures: number; skippedCount: number }) => void;
};

function EmptyTrashDialog({
  pages,
  tool,
  principal,
  identity,
  returnFocus,
  onSyncPartial,
  onFinish,
  onDismiss,
}: EmptyTrashDialogProps) {
  const [state, dispatch] = useContainerDialog(
    emptyTrashMachine.initialEmptyTrash(pages),
    (effect, send) => {
      if (effect.type === "purgePage") {
        void purgeOneTrashedPage(tool, identity, effect.pageId, principal).then(
          (outcome) => {
            if (outcome.status === "deleted") {
              send({
                type: "pageSucceeded",
                pageId: effect.pageId,
                archiveFailed: outcome.archiveFailed,
              });
            } else if (outcome.status === "skipped") {
              send({ type: "pageSkipped", pageId: effect.pageId });
            } else {
              send({
                type: "pageFailed",
                pageId: effect.pageId,
                message: outcome.message,
                retryable: outcome.retryable,
              });
            }
          },
          (cause) => {
            send({
              type: "pageFailed",
              pageId: effect.pageId,
              message: exceptionMessage(cause),
              retryable: true,
            });
          },
        );
      } else if (effect.type === "syncPartial") {
        void onSyncPartial(effect.deletedIds);
      } else if (effect.type === "finish") {
        void onFinish({
          deletedIds: effect.deletedIds,
          archiveFailures: effect.archiveFailures,
        });
      } else if (effect.type === "dismiss") {
        onDismiss(
          state.name === "partial"
            ? { archiveFailures: state.archiveFailures, skippedCount: state.skippedCount }
            : { archiveFailures: 0, skippedCount: 0 },
        );
      }
    },
    emptyTrashMachine,
  );

  if (state.name === "completed" || state.name === "dismissed") return null;

  const busy = state.name === "emptying";
  const count = state.name === "confirming" ? state.pages.length : state.total;
  const pageWord = state.name === "partial" && state.total === 1 ? "Page" : "Pages";
  const description =
    state.name === "partial" ? (
      state.deletedIds.length > 0 ? (
        <>
          Deleted <strong>{state.deletedIds.length}</strong> of <strong>{state.total}</strong>{" "}
          {pageWord}. {state.failed.length} couldn&apos;t be deleted.
        </>
      ) : (
        <>
          Couldn&apos;t delete {state.failed.length} {state.failed.length === 1 ? "Page" : "Pages"}.
        </>
      )
    ) : (
      <>
        Permanently delete <strong>{count === 1 ? "1 Page" : `all ${count} Pages`}</strong> in
        Trash? This cannot be undone.
      </>
    );

  return (
    <ContainerDialog
      title="Empty Trash"
      className="empty-trash-confirmation max-w-[460px]"
      role="alertdialog"
      description={description}
      busy={busy}
      returnFocus={returnFocus}
      dispatch={dispatch}
    >
      <div className="container-form">
        {state.name === "emptying" && (
          <p role="status" className="muted">
            Deleting{" "}
            {Math.min(
              state.total,
              state.deletedIds.length + state.failed.length + state.skippedCount + 1,
            )}{" "}
            of {state.total}…
          </p>
        )}
        {state.name === "partial" && (
          <ul role="alert" className="dialog-impact-list">
            {state.failed.slice(0, 5).map((item) => (
              <li key={item.page_id}>
                {item.title}: {item.message}
              </li>
            ))}
            {state.failed.length > 5 && <li>and {state.failed.length - 5} more.</li>}
          </ul>
        )}
        <div className="container-actions">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => dispatch({ type: "close" })}
          >
            {state.name === "partial" ? "Close" : "Cancel"}
          </Button>
          {state.name === "partial" ? (
            state.failed.some((item) => item.retryable) && (
              <Button
                type="button"
                variant="destructive"
                onClick={() => dispatch({ type: "retryFailed" })}
              >
                <Trash2 size={16} aria-hidden="true" /> Retry failed
              </Button>
            )
          ) : (
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => dispatch({ type: "confirm" })}
            >
              <Trash2 size={16} aria-hidden="true" /> {busy ? "Emptying…" : "Empty Trash"}
            </Button>
          )}
        </div>
      </div>
    </ContainerDialog>
  );
}
