import React, { lazy, useEffect, useState } from "react";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";

import type { LibraryProject } from "./Library.tsx";
import type { PagePickerProps } from "./PagePicker.tsx";
import type { tool as requestTool } from "./request.ts";

export type Project = LibraryProject & { role: string };

export type ContainerDialog =
  | { kind: "create" }
  | ({ kind: "move" } & Pick<
      React.ComponentProps<typeof import("./MoveDialog.tsx").MoveDialog>,
      "pageId" | "title" | "origin" | "currentProject"
    >)
  | { kind: "delete-project"; projectId: string; documentId: string; title: string };

export const loadAccountDialogs = () => import("./AccountDialogs.tsx");

export const lazyDialog = <P extends object>(
  pick: (module: Awaited<ReturnType<typeof loadAccountDialogs>>) => React.ComponentType<P>,
) => lazy(() => loadAccountDialogs().then((module) => ({ default: pick(module) })));

const LazyPagePicker = lazy(() =>
  import("./PagePicker.tsx").then((module) => ({ default: module.PagePicker })),
);
const LazyProjectCreator = lazyDialog((module) => module.ProjectCreator);
const LazyMoveDialog = lazyDialog((module) => module.MoveDialog);
const LazyDeleteProjectDialog = lazyDialog((module) => module.DeleteProjectDialog);

/** Extract a usable `Project` record from a `create_project` receipt when it
 * already carries `document_id`, so opening the newly created Project skips a
 * redundant `get_project` round trip. */
export function projectFromReceipt(receipt: unknown): Project | null {
  if (!receipt || typeof receipt !== "object") return null;
  const candidate = receipt as Partial<Project>;
  if (
    typeof candidate.project_id !== "string" ||
    !candidate.project_id ||
    typeof candidate.document_id !== "string" ||
    !candidate.document_id
  )
    return null;
  return {
    ...candidate,
    project_id: candidate.project_id,
    document_id: candidate.document_id,
    role: candidate.role ?? "owner",
  } as Project;
}

export type ShellDialogsProps = {
  tool: typeof requestTool;
  picker: PagePickerProps;
  dialog: ContainerDialog | null;
  returnFocus: () => HTMLElement | null | undefined;
  onCloseDialog: () => void;
  onCreated: (projectId: string, receipt?: unknown) => void;
  onMoved: (receipt: unknown) => void;
  onDeleted: (projectId: string, documentId: string) => void;
};

export function ShellDialogs({
  tool,
  picker,
  dialog,
  returnFocus,
  onCloseDialog,
  onCreated,
  onMoved,
  onDeleted,
}: ShellDialogsProps) {
  // Latch the Browse picker mounted after its first open so closing keeps
  // <dialog> connected while native `close()` restores focus to the switcher trigger.
  const [pickerMounted, setPickerMounted] = useState(false);
  useEffect(() => {
    if (picker.open) setPickerMounted(true);
  }, [picker.open]);

  return (
    <>
      {(pickerMounted || picker.open) && (
        <LazyDialogBoundary label="the page switcher" onClose={picker.onClose}>
          <LazyPagePicker {...picker} />
        </LazyDialogBoundary>
      )}
      {dialog?.kind === "create" && (
        <LazyDialogBoundary label="the New Project dialog" onClose={onCloseDialog}>
          <LazyProjectCreator
            tool={tool}
            onClose={onCloseDialog}
            onCreated={(receipt) => {
              if (
                receipt &&
                typeof receipt === "object" &&
                "project_id" in receipt &&
                typeof receipt.project_id === "string"
              )
                onCreated(receipt.project_id, receipt);
            }}
          />
        </LazyDialogBoundary>
      )}
      {dialog?.kind === "move" && (
        <LazyDialogBoundary label="the Move dialog" onClose={onCloseDialog}>
          <LazyMoveDialog
            key={dialog.pageId}
            tool={tool}
            pageId={dialog.pageId}
            title={dialog.title}
            origin={dialog.origin}
            currentProject={dialog.currentProject}
            returnFocus={returnFocus}
            projects={picker.projects ?? []}
            onClose={onCloseDialog}
            onMoved={onMoved}
          />
        </LazyDialogBoundary>
      )}
      {dialog?.kind === "delete-project" && (
        <LazyDialogBoundary label="the Delete Project dialog" onClose={onCloseDialog}>
          <LazyDeleteProjectDialog
            key={dialog.projectId}
            tool={tool}
            projectId={dialog.projectId}
            title={dialog.title}
            returnFocus={returnFocus}
            onClose={onCloseDialog}
            onDeleted={(id) => onDeleted(id, dialog.documentId)}
          />
        </LazyDialogBoundary>
      )}
    </>
  );
}
