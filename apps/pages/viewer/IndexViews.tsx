// /projects and the pieces the Pages library (Library.tsx) shares with it.
// Both screens render from the shell chunk; nothing here imports the editor.
// Each runs one Listing (listing.ts); its rows and request state live in
// that store, and React keeps only local UI state.
import { lazy, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Boxes, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isPlainNavigation } from "../shared/routes.ts";
import { Listing, listingView, projectRow, projectsRequest } from "./listing.ts";
import { useStore } from "./store.ts";
import { timeCell } from "./relative-time.ts";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";
import { ListSkeleton } from "./ListSkeleton.tsx";

const LazyProjectCreator = lazy(() =>
  import("./AccountDialogs.tsx").then((module) => ({ default: module.ProjectCreator })),
);

export type IndexKind = "pages" | "projects";
export type LibraryRequest = import("../shared/routes.ts").LibraryRequest;
export type ListingViewModel = {
  loading?: boolean;
  loadingMore?: boolean;
  stalled?: boolean;
  failed?: boolean;
  empty?: boolean;
  canLoadMore?: boolean;
  params?: LibraryRequest;
};
export type ListingControl = { load: (params?: LibraryRequest) => unknown; more: () => unknown };
export type ProjectIndexRow = { id: string; href: string; title: string; description?: string };
/**
 * Plain clicks on an in-app link run `action`; modified clicks keep the
 * browser's own behavior (new tab, copy link).
 */
export const follow =
  (action: () => void): ((event: import("react").MouseEvent<HTMLAnchorElement>) => void) =>
  (event) => {
    if (!isPlainNavigation(event)) return;
    event.preventDefault();
    action();
  };

/**
 * A Last activity time, for a library row or a body-search result: the
 * compact label on screen, and the relative and full local time for screen
 * readers ("Last active 2 days ago, …").
 */
export function ActivityTime({
  value,
  now,
}: {
  value: string | number | null | undefined;
  now: number;
}) {
  const cell = timeCell(value, now);
  const content = (
    <>
      <span aria-hidden="true">{cell.label}</span>
      <span className="sr-only">{cell.spoken}</span>
    </>
  );
  return cell.dateTime ? (
    <time className="index-time" dateTime={cell.dateTime}>
      {content}
    </time>
  ) : (
    <span className="index-time">{content}</span>
  );
}

/**
 * A Listing or Clock made once per mount, connected while mounted.
 */
export function useConnected<T extends { connect: () => (() => void) | void }>(create: () => T): T {
  const [connectable] = useState(create);
  useEffect(() => connectable.connect(), [connectable]);
  return connectable;
}

/**
 * What shows under the rows: Load more, its progress, or its retry.
 */
export function ListingFooter({
  view,
  listing,
  label,
  onRetry,
}: {
  view: ListingViewModel;
  listing: ListingControl;
  label: string;
  onRetry: (retry: () => void) => void;
}) {
  if (view.loadingMore)
    return (
      <Button type="button" variant="outline" size="sm" className="index-more" disabled>
        Loading…
      </Button>
    );
  if (view.stalled)
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="index-more"
        onClick={() => onRetry(() => listing.more())}
      >
        Try again
      </Button>
    );
  if (view.canLoadMore)
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="index-more"
        onClick={() => listing.more()}
      >
        Load more {label}
      </Button>
    );
  return null;
}

/**
 * Loading, failure and empty states for /projects.
 */
function ListingStatus({
  view,
  empty,
  onRetry,
  listing,
}: {
  view: ListingViewModel;
  empty: string;
  onRetry: (retry: () => void) => void;
  listing: ListingControl;
}) {
  if (view.loading) return <ListSkeleton variant="list" count={4} />;
  if (view.failed)
    return (
      <p className="index-status">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onRetry(() => listing.load(view.params))}
        >
          Try again
        </Button>
      </p>
    );
  if (view.empty) return <p className="muted index-status">{empty}</p>;
  return null;
}

/**
 * `requestProjects()`, when given, answers the first page: the shell's
 * shared list_projects request (project-list.ts).
 */
export function ProjectsIndex({
  tool,
  requestProjects,
  onNavigate,
  onOpenProject,
  onProjectCreated = onOpenProject,
  onError,
  onRetry,
}: {
  tool: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  requestProjects?: () => Promise<unknown>;
  onNavigate: (kind: IndexKind) => void;
  onOpenProject: (projectId: string) => void;
  onProjectCreated?: (projectId: string, receipt?: unknown) => void;
  onError: (message: string) => void;
  onRetry: (retry: () => void) => void;
}) {
  const [creating, setCreating] = useState(false);
  const listing = useConnected(() => {
    const requestOptions: { limit?: number; first?: () => Promise<unknown> } = {
      first: requestProjects,
    };
    return new Listing({
      fetch: projectsRequest(tool, requestOptions),
      report: (message: string = "") => onError(message),
      idOf: (project: { project_id: string }) => project.project_id,
    });
  });
  useEffect(() => void listing.load(), [listing]);
  const snapshot = useStore(listing.store);
  const view = listingView(snapshot);

  const rows: ProjectIndexRow[] = useMemo(() => snapshot.items.map(projectRow), [snapshot.items]);

  const onCreated = useCallback(
    (receipt: unknown) => {
      setCreating(false);
      const created = receipt as { project_id: string };
      onProjectCreated(created.project_id, receipt);
    },
    [onProjectCreated],
  );

  return (
    <main className="page-library index-view projects-view">
      {onNavigate && (
        <a href="/" className="index-back-link" onClick={follow(() => onNavigate("pages"))}>
          <ArrowLeft size={15} aria-hidden="true" /> Pages
        </a>
      )}
      <div className="library-heading">
        <h1>Projects</h1>
        <Button type="button" onClick={() => setCreating(true)}>
          <Plus size={18} aria-hidden="true" /> New Project
        </Button>
      </div>
      <ListingStatus
        view={view}
        listing={listing}
        onRetry={onRetry}
        empty="No Projects yet. Create one with New Project, or ask an agent to."
      />
      {!view.failed && rows.length > 0 && (
        <ul className="index-list" aria-label="Projects">
          {rows.map((row) => (
            <li className="index-row" key={row.id}>
              <Boxes className="index-row-icon" size={19} aria-hidden="true" />
              <div className="index-row-body">
                <a
                  className="index-row-link"
                  href={row.href}
                  onClick={follow(() => onOpenProject(row.id))}
                >
                  {row.title}
                </a>
                {row.description && <p className="index-row-detail">{row.description}</p>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <ListingFooter view={view} listing={listing} label="Projects" onRetry={onRetry} />
      {creating && (
        <LazyDialogBoundary label="the New Project dialog" onClose={() => setCreating(false)}>
          <LazyProjectCreator
            tool={tool}
            onClose={() => setCreating(false)}
            onCreated={onCreated}
          />
        </LazyDialogBoundary>
      )}
    </main>
  );
}
