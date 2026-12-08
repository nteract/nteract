import { onListingReturn } from "./listing-return.ts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Boxes, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  useConnected,
  ListingFooter,
  follow,
  type IndexKind,
  type ListingViewModel,
  type ListingControl,
} from "./IndexViews.tsx";
import { Listing, listingView, projectRow, projectsRequest } from "./listing.ts";
import { useStore } from "./store.ts";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";
import { ListSkeleton } from "./ListSkeleton.tsx";

import { ProjectCreator } from "./ProjectCreator.tsx";

export type ProjectIndexRow = { id: string; href: string; title: string; description?: string };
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
  useEffect(() => onListingReturn(() => listing.refresh()), [listing]);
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
          <ProjectCreator tool={tool} onClose={() => setCreating(false)} onCreated={onCreated} />
        </LazyDialogBoundary>
      )}
    </main>
  );
}
