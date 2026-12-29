// /projects: every Project of the account as the cover Home's grid draws
// (LibraryHome.tsx ProjectCover), last active first, with its description.
// A cover leads to its Project's listing.
//
// The order comes from list_projects and one unfiltered list_pages request:
// a Project's last activity is its newest Page's among the account's most
// recently active Pages, or the Project record's own time. Each cover then
// asks for its own Pages when it nears the viewport (project-covers.ts),
// which fills its previews, its count and its age. An answer never moves a
// cover: the order is settled before the grid shows.
import { onListingReturn } from "./listing-return.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useConnected,
  ListingFooter,
  ListHeader,
  type IndexKind,
  type ListingViewModel,
  type ListingControl,
} from "./IndexViews.tsx";
import {
  Listing,
  listingView,
  pageRow,
  pagesRequest,
  projectsRequest,
  type ListingPageItem,
  type ListingProjectItem,
  type ListingToolResult,
} from "./listing.ts";
import { useStore } from "./store.ts";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";
import { ProjectCover, type HomeProject, type HomeRow } from "./LibraryHome.tsx";
import { CardBackfillOffers } from "./card-backfill-offers.ts";
import { CardShrinkOffers } from "./card-shrink-offers.ts";
import { Clock } from "./clock.ts";
import { projectCovers } from "./library-home.ts";
import { PageCards } from "./page-cards.ts";
import { COVER_PAGES, ProjectCovers, answeredCover } from "./project-covers.ts";

import { ProjectCreator } from "./ProjectCreator.tsx";

/** Cover placeholders while the first Projects load. */
const SKELETON_COVERS = 4;

function CoverSkeleton() {
  return (
    <div role="status">
      <span className="sr-only">Loading…</span>
      <div className="home-projects" aria-hidden="true">
        {Array.from({ length: SKELETON_COVERS }, (_, index) => (
          <div key={index} className="home-project home-skeleton-card">
            <Skeleton
              className="home-skeleton-cover"
              style={{ animationDelay: `${index * 60}ms` }}
            />
            <div className="home-project-text">
              <Skeleton style={{ height: "0.9rem", width: `${[52, 66, 44, 58][index]}%` }} />
              <Skeleton style={{ height: "0.7rem", width: "6rem", marginTop: "0.5rem" }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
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
  if (view.loading) return <CoverSkeleton />;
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

/** A cover that asks for its Project's Pages when it nears the viewport. */
function IndexCover({
  project,
  covers,
  ...rest
}: Omit<React.ComponentProps<typeof ProjectCover>, "element"> & {
  covers: ProjectCovers<HomeRow>;
}) {
  const element = useRef<HTMLLIElement>(null);
  useEffect(() => covers.observe(element.current, project.id), [covers, project.id]);
  return <ProjectCover project={project} element={element} {...rest} />;
}

/**
 * `requestProjects()`, when given, answers the first page: the shell's
 * shared list_projects request (project-list.ts). `principal` is the account
 * the index lists for: an answer that names another is dropped.
 */
export function ProjectsIndex({
  tool,
  principal = null,
  requestProjects,
  onNavigate,
  onOpenProject,
  onProjectCreated = onOpenProject,
  onError,
  onRetry,
}: {
  tool: (
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  principal?: string | null;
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
      idOf: (project: ListingProjectItem) => project.project_id,
    });
  });
  // The account's most recently active Pages, for the order only. A failure
  // says nothing: the order falls back to each Project record's own time.
  const recent = useConnected(
    () =>
      new Listing({
        fetch: pagesRequest(tool),
        report: () => {},
        idOf: (page: ListingPageItem) => page.page_id,
      }),
  );
  const covers = useConnected(
    () =>
      new ProjectCovers<HomeRow>({
        fetch: async (projectId, signal) => {
          const result = (await tool(
            "list_pages",
            { project_id: projectId, limit: COVER_PAGES },
            { signal },
          )) as ListingToolResult;
          if (principal && typeof result.principal === "string" && result.principal !== principal)
            throw new Error("Answer for another account");
          return {
            rows: (result.pages ?? []).map((page) => pageRow(page)),
            more: typeof result.next_cursor === "string" && result.next_cursor !== "",
          };
        },
      }),
  );
  const cards = useConnected(
    () => new PageCards({ tool: tool as import("./page-cards.ts").PageCardsTool, principal }),
  );
  const shrink = useConnected(() => new CardShrinkOffers());
  const backfill = useConnected(() => new CardBackfillOffers({ principal }));
  const clock = useConnected(() => new Clock());
  const now = useStore(clock.store);
  useEffect(() => {
    void listing.load();
    void recent.load();
  }, [listing, recent]);
  useEffect(
    () =>
      onListingReturn(() => {
        listing.refresh();
        recent.refresh();
      }),
    [listing, recent],
  );
  const snapshot = useStore(listing.store);
  const view = listingView(snapshot);
  const recentSnapshot = useStore(recent.store);
  // The grid waits for the order: a cover never moves once it shows.
  const ordering = listingView(recentSnapshot).loading;
  const answers = useStore(covers.store);

  const ordered = useMemo(() => {
    const descriptions = new Map(
      snapshot.items.map((project) => [project.project_id, (project.description ?? "").trim()]),
    );
    return projectCovers(
      recentSnapshot.items.map((page) => pageRow(page)),
      snapshot.items,
    ).map(
      (cover): HomeProject => ({ ...cover, description: descriptions.get(cover.id) || undefined }),
    );
  }, [snapshot.items, recentSnapshot.items]);
  const shown = useMemo(
    () => ordered.map((cover) => answeredCover(cover, answers.get(cover.id))),
    [ordered, answers],
  );
  useEffect(() => cards.arrange(shown.flatMap((cover) => cover.previews)), [cards, shown]);

  const onCreated = useCallback(
    (receipt: unknown) => {
      setCreating(false);
      const created = receipt as { project_id: string };
      onProjectCreated(created.project_id, receipt);
    },
    [onProjectCreated],
  );
  const loading = view.loading || (ordering && !view.failed && !view.empty);
  const complete =
    (snapshot.state.name === "ready" || snapshot.state.name === "rechecking") &&
    snapshot.state.cursor === null;
  const projectCount =
    !loading && complete && snapshot.items.length > 0
      ? `${snapshot.items.length} ${snapshot.items.length === 1 ? "Project" : "Projects"}`
      : null;

  return (
    <main className="page-library index-view projects-view">
      <ListHeader
        title="Projects"
        note={projectCount}
        showHome={Boolean(onNavigate)}
        onHome={onNavigate ? () => onNavigate("pages") : undefined}
      >
        <Button type="button" onClick={() => setCreating(true)}>
          <Plus size={18} aria-hidden="true" /> New Project
        </Button>
      </ListHeader>
      <ListingStatus
        view={{ ...view, loading }}
        listing={listing}
        onRetry={onRetry}
        empty="No Projects yet. Create one with New Project, or ask an agent to."
      />
      {!view.failed && !loading && shown.length > 0 && (
        <div className="home">
          <ul className="home-projects" aria-label="Projects">
            {shown.map((project) => (
              <IndexCover
                key={project.id}
                project={project}
                covers={covers}
                now={now}
                cards={cards}
                shrink={shrink}
                backfill={backfill}
                busy={false}
              />
            ))}
          </ul>
        </div>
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
