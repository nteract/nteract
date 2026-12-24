// Home (/): what the account was last working on, over the rows the library
// has loaded (Library.tsx) and its Projects. Jump back in, Project covers,
// one card for Loose Pages, then Also changed with the way to the full list.
// An account with no Projects gets Loose Pages as a list in the card's
// place. A section with nothing to show is left out.
// Its sections come from library-home.ts; this file only draws them.
//
// Previews are the library grid's cards (use-page-card.ts): each asks for
// its Page's card when it nears the viewport. A cover or thumbnail with no
// card yet, or none to show, is a muted Page icon.
import { type ReactNode, useEffect, useId, useMemo } from "react";
import { Folder, Plus, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { NO_PROJECT, PAGES_PATH, PROJECTS_PATH, libraryPath } from "../shared/routes.ts";
import { ActivityTime, follow } from "./IndexViews.tsx";
import { PageCardPreview } from "./PageCardPreview.tsx";
import { DEVICE_GROUP, SHARED_GROUP, groupAccent } from "./library-groups.ts";
import {
  HOME_PROJECTS,
  HOME_RECENT,
  LOOSE_PAGES,
  homePreviewRows,
  pageCountLabel,
  projectsCaption,
} from "./library-home.ts";
import { usePageCard } from "./use-page-card.ts";
import "./library-home.css";

export type HomeRow = ReturnType<typeof import("./listing.ts").pageRow>;
export type HomeSections = import("./library-home.ts").HomeSections<HomeRow>;
export type HomeProject = import("./library-home.ts").HomeProject<HomeRow>;
type CardSources = {
  cards: import("./use-page-card.ts").PageCards;
  shrink: import("./use-page-card.ts").CardShrinkOffers;
  backfill: import("./use-page-card.ts").CardBackfillOffers;
  /** A request is replacing the rows: restored shared rows wait for it. */
  busy: boolean;
};
type OpenPage = (pageId: string, options?: { slug?: string | null }) => void;
export type LibraryHomeProps = CardSources & {
  sections: HomeSections;
  now: number;
  onOpen: OpenPage;
  onOpenProject: (projectId: string) => void;
  onWarm?: () => void;
  onCreateProject?: () => void;
  onShowProjects?: () => void;
  /** Go to the full list at /pages, in `view` when one is named. */
  onShowAll?: (view?: { projectId: string }) => void;
  /** Compact-viewport list links placed beside Jump back in when the header
   * drops them below the wide breakpoint. */
  listNav?: ReactNode;
};

/** The full list of the Pages in no Project. */
const LOOSE_PATH = libraryPath(PAGES_PATH, { projectId: NO_PROJECT });

export function LibraryHome({
  sections,
  now,
  busy,
  cards,
  shrink,
  backfill,
  onOpen,
  onOpenProject,
  onWarm,
  onCreateProject,
  onShowProjects,
  onShowAll,
  listNav,
}: LibraryHomeProps) {
  const { recent, projects, projectTotal, projectsKnown, loose, also } = sections;
  const sources = { cards, shrink, backfill, busy };
  const previews = useMemo(() => homePreviewRows(sections), [sections]);
  // Restored shared rows wait for list_pages, as in the grid.
  useEffect(
    () => cards.arrange(busy ? previews.filter((row) => !row.shared) : previews),
    [cards, previews, busy],
  );
  const recentId = useId();
  const projectsId = useId();
  const looseId = useId();
  const alsoId = useId();
  const open = { onOpen, onWarm };
  const looseCount = loose?.exact ? pageCountLabel(loose) : null;
  const showLoose = onShowAll && follow(() => onShowAll({ projectId: NO_PROJECT }));
  return (
    <div className="home" aria-busy={busy}>
      {recent.length > 0 && (
        <section aria-labelledby={recentId}>
          {listNav ? (
            <div className="home-head home-recent-head">
              <h2 className="home-heading" id={recentId}>
                Jump back in
              </h2>
              <div className="home-head-end">{listNav}</div>
            </div>
          ) : (
            <h2 className="home-heading" id={recentId}>
              Jump back in
            </h2>
          )}
          <ul className="home-recent" aria-labelledby={recentId}>
            {recent.map((row) => (
              <RecentCard key={row.id} row={row} now={now} {...sources} {...open} />
            ))}
          </ul>
        </section>
      )}
      {projectsKnown && (
        <section aria-labelledby={projectsId}>
          <div className="home-head">
            <h2 className="home-heading" id={projectsId}>
              Projects
            </h2>
            {projects.length > 0 && (
              <span className="home-caption">{projectsCaption(projects.length, projectTotal)}</span>
            )}
            <span className="home-head-end">
              {projectTotal > 0 && (
                <a
                  className="home-link"
                  href={PROJECTS_PATH}
                  onClick={onShowProjects && follow(onShowProjects)}
                >
                  All {projectTotal} {projectTotal === 1 ? "Project" : "Projects"}
                </a>
              )}
              {onCreateProject && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="home-new-project bg-card"
                  onClick={onCreateProject}
                >
                  <Plus size={15} aria-hidden="true" /> New Project
                </Button>
              )}
            </span>
          </div>
          {projects.length > 0 ? (
            <ul className="home-projects" aria-labelledby={projectsId}>
              {projects.map((project) => (
                <ProjectCover
                  key={project.id}
                  project={project}
                  now={now}
                  onOpenProject={onOpenProject}
                  {...sources}
                />
              ))}
            </ul>
          ) : (
            <p className="home-none">No Projects yet. A Project keeps related Pages together.</p>
          )}
        </section>
      )}
      {loose?.main && (
        <section aria-labelledby={looseId}>
          <div className="home-head home-loose-list-head">
            <h2 className="home-heading" id={looseId}>
              {LOOSE_PAGES}
            </h2>
            <span className="home-caption">
              {looseCount ? `${looseCount} · not in a Project` : "Not in a Project"}
            </span>
            {loose.more && (
              <span className="home-head-end">
                <a className="home-link" href={LOOSE_PATH} onClick={showLoose}>
                  {loose.exact ? `All ${loose.count} Loose Pages` : "All Loose Pages"}
                </a>
              </span>
            )}
          </div>
          {loose.rows.length > 0 && (
            <ul className="home-rows" aria-labelledby={looseId}>
              {loose.rows.map((row) => (
                <li key={row.id}>
                  <a className="home-row home-row-plain" {...pageLink(row, open)}>
                    <span className="home-row-title">{row.title}</span>
                    <ActivityTime value={row.activityAt} now={now} />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {loose && !loose.main && (
        <section className="home-loose" aria-labelledby={looseId}>
          <div className="home-loose-head">
            <h2 className="home-loose-name" id={looseId}>
              <UserRound size={17} aria-hidden="true" />
              <a className="home-loose-link" href={LOOSE_PATH} onClick={showLoose}>
                {LOOSE_PAGES}
              </a>
            </h2>
            <p className="home-meta">
              {looseCount ? `${looseCount} · not in a Project` : "Not in a Project"}
            </p>
          </div>
          {loose.rows.length > 0 && (
            <ul className="home-loose-pages" aria-labelledby={looseId}>
              {loose.rows.map((row) => (
                <LoosePage key={row.id} row={row} {...sources} {...open} />
              ))}
            </ul>
          )}
          {loose.more && (
            <a className="home-link home-loose-all" href={LOOSE_PATH} onClick={showLoose}>
              See all<span className="sr-only"> {LOOSE_PAGES}</span>
            </a>
          )}
        </section>
      )}
      {(also.length > 0 || recent.length > 0) && (
        <section aria-labelledby={also.length > 0 ? alsoId : undefined}>
          <div className="home-head home-also-head">
            {also.length > 0 && (
              <h2 className="home-subheading" id={alsoId}>
                Also changed
              </h2>
            )}
            <span className="home-head-end">
              <a
                className="home-link"
                href={PAGES_PATH}
                onClick={onShowAll && follow(() => onShowAll())}
              >
                See everything that changed
              </a>
            </span>
          </div>
          {also.length > 0 && (
            <ul className="home-rows" aria-labelledby={alsoId}>
              {also.map((row) => (
                <li key={row.id}>
                  <a className="home-row" {...pageLink(row, open)}>
                    <span className="home-row-title">{row.title}</span>
                    <span className="home-row-where">
                      <Place row={row} />
                    </span>
                    <ActivityTime value={row.activityAt} now={now} />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

/** A Page link's address and handlers, as the library's rows carry them. */
const pageLink = (row: HomeRow, { onOpen, onWarm }: { onOpen: OpenPage; onWarm?: () => void }) => ({
  href: row.href,
  "data-warm-page": row.shared || row.local ? undefined : row.id,
  onPointerDown: onWarm,
  onClick: follow(() => onOpen(row.id, { slug: row.slug })),
});

/**
 * Where a Page is: its Project behind the Project's accent dot, or Loose
 * Pages, Shared with you, or On this device. The name carries the meaning;
 * the dot only helps the eye find the Project again.
 */
function Place({ row }: { row: HomeRow }) {
  if (row.local) return <span className="home-place">{DEVICE_GROUP.label}</span>;
  if (row.project)
    return (
      <span
        className="home-place"
        data-accent={groupAccent({ key: `project:${row.project.id}` }).accent}
      >
        <span className="project-chit-dot" aria-hidden="true" />
        <span className="home-place-name">{row.project.title}</span>
      </span>
    );
  return <span className="home-place">{row.shared ? SHARED_GROUP.label : LOOSE_PAGES}</span>;
}

/** One preview: the element whose place on screen asks for the card. */
function Preview({
  row,
  className,
  priority = false,
  cards,
  shrink,
  backfill,
  busy,
}: CardSources & { row: HomeRow; className: string; priority?: boolean }) {
  const { element, card, onImageLoaded } = usePageCard<HTMLDivElement>({
    row,
    cards,
    shrink,
    backfill,
    defer: busy && row.shared,
  });
  return (
    <div className={className} ref={element} aria-hidden="true">
      <PageCardPreview card={card} priority={priority} onImageLoaded={onImageLoaded} />
    </div>
  );
}

function RecentCard({
  row,
  now,
  onOpen,
  onWarm,
  ...sources
}: CardSources & { row: HomeRow; now: number; onOpen: OpenPage; onWarm?: () => void }) {
  return (
    <li className="home-card">
      <a className="home-card-link" {...pageLink(row, { onOpen, onWarm })}>
        <Preview row={row} className="home-card-preview" priority {...sources} />
        <span className="home-card-text">
          <span className="home-card-title" title={row.title}>
            {row.title}
          </span>
          <span className="home-meta">
            <Place row={row} />
            <span aria-hidden="true">·</span>
            <ActivityTime value={row.activityAt} now={now} />
          </span>
        </span>
      </a>
    </li>
  );
}

/**
 * One Project's cover, on Home and on /projects (ProjectsIndex.tsx).
 * `element` receives the list item, for a caller that watches its place on
 * screen.
 */
export function ProjectCover({
  project,
  now,
  onOpenProject,
  element,
  ...sources
}: CardSources & {
  project: HomeProject;
  now: number;
  onOpenProject: (projectId: string) => void;
  element?: import("react").Ref<HTMLLIElement>;
}) {
  const count = pageCountLabel(project);
  return (
    <li className="home-project" data-accent={project.accent} ref={element}>
      <a
        className="home-project-link"
        href={project.href}
        onClick={follow(() => onOpenProject(project.id))}
      >
        <div className="home-cover" aria-hidden="true">
          {project.previews.map((row) => (
            <Preview key={row.id} row={row} className="home-cover-page" {...sources} />
          ))}
        </div>
        <span className="home-project-text">
          <span className="home-project-name">
            <Folder className="home-project-icon" size={17} aria-hidden="true" />
            <span className="home-project-title" title={project.title}>
              {project.title}
            </span>
            <ActivityTime value={project.activityAt} now={now} />
          </span>
          {project.description && (
            <span className="home-project-description">{project.description}</span>
          )}
          {(count || project.shared) && (
            <span className="home-meta">
              {count}
              {count && project.shared && <span aria-hidden="true">·</span>}
              {project.shared && <span className="home-project-shared">{SHARED_GROUP.label}</span>}
            </span>
          )}
        </span>
      </a>
    </li>
  );
}

function LoosePage({
  row,
  onOpen,
  onWarm,
  ...sources
}: CardSources & { row: HomeRow; onOpen: OpenPage; onWarm?: () => void }) {
  return (
    <li>
      <a className="home-loose-page" {...pageLink(row, { onOpen, onWarm })}>
        <Preview row={row} className="home-thumb" {...sources} />
        <span className="home-loose-title">{row.title}</span>
      </a>
    </li>
  );
}

/**
 * Home's shape while its first rows load: the Jump back in cards and a row
 * of Project covers. When `listNav` is provided on compact viewports, it sits
 * in the same `.home-recent-head` row as the loaded screen so the links stay
 * fixed when rows arrive.
 */
export function LibraryHomeSkeleton({
  className = "",
  listNav,
}: {
  className?: string;
  listNav?: ReactNode;
}) {
  return (
    <div role="status" className={`home ${className}`}>
      <span className="sr-only">Loading…</span>
      {listNav ? (
        <div className="home-head home-recent-head">
          <Skeleton className="home-skeleton-heading" aria-hidden="true" />
          <div className="home-head-end">{listNav}</div>
        </div>
      ) : (
        <Skeleton className="home-skeleton-heading" aria-hidden="true" />
      )}
      <div aria-hidden="true">
        <div className="home-recent">
          {Array.from({ length: HOME_RECENT }, (_, index) => (
            <div key={index} className="home-card home-skeleton-card">
              <Skeleton
                className="home-card-preview"
                style={{ animationDelay: `${index * 60}ms` }}
              />
              <div className="home-card-text">
                <Skeleton style={{ height: "0.9rem", width: `${[72, 88, 64, 80, 70][index]}%` }} />
                <Skeleton style={{ height: "0.7rem", width: "5rem", marginTop: "0.55rem" }} />
              </div>
            </div>
          ))}
        </div>
        <Skeleton className="home-skeleton-heading home-skeleton-heading-next" />
        <div className="home-projects">
          {Array.from({ length: HOME_PROJECTS / 2 }, (_, index) => (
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
    </div>
  );
}
