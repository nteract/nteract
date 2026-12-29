// Home (/): the top level of a drive, over the rows the library has loaded
// (Library.tsx) and its Projects. One list of Projects and loose Pages,
// mixed, in the sort's order, under date headings for a dated sort. A
// Project leads to its listing; a Page opens. A Project's listing draws its
// Pages the same way. The entries come from library-home.ts; this file only
// draws them, as rows or as a grid by the display mode.
//
// A Page is the library's own row and card (IndexViews.tsx PageRow,
// GridCard). A Project is a row beside them in the list, and its cover in the
// grid, the one /projects draws (ProjectsIndex.tsx). Previews are the
// library grid's cards (use-page-card.ts): each asks for its Page's card when
// it nears the viewport. A cover with no card yet, or none to show, is a
// muted Page icon. The list draws no previews and asks for none.
import { useEffect, useId, useMemo } from "react";
import { Folder } from "lucide-react";
import { ActivityTime, GridCard, PageRow, follow } from "./IndexViews.tsx";
import { PageCardPreview } from "./PageCardPreview.tsx";
import { ROLE_LABELS } from "./sharing-roles.ts";
import { SHARED_GROUP } from "./library-groups.ts";
import { homeCardRows, pageCountLabel, projectLine } from "./library-home.ts";
import { usePageCard } from "./use-page-card.ts";
import "./library-home.css";

export type HomeRow = ReturnType<typeof import("./listing.ts").pageRow>;
export type HomeListing = import("./library-home.ts").HomeListing<HomeRow>;
export type HomeProject = import("./library-home.ts").HomeProject<HomeRow>;
type HomeEntry = import("./library-home.ts").HomeEntry<HomeRow>;
type ProjectEntry = Extract<HomeEntry, { kind: "project" }>;
type CardSources = {
  cards: import("./use-page-card.ts").PageCards;
  shrink: import("./use-page-card.ts").CardShrinkOffers;
  backfill: import("./use-page-card.ts").CardBackfillOffers;
  /** A request is replacing the rows: restored shared rows wait for it. */
  busy: boolean;
};
type OpenPage = (pageId: string, options?: { slug?: string | null }) => void;
export type LibraryHomeProps = CardSources & {
  sections: HomeListing["sections"];
  display: import("./display-mode.ts").DisplayMode;
  now: number;
  /** How many of the grid's first Page cards load their images eagerly. */
  eager: number;
  /** What the entries are, for a list with no heading of its own. */
  label?: string;
  onOpen: OpenPage;
  /** Shows a Project's listing in place. Without it the link navigates. */
  onShowProject?: (projectId: string) => void;
  onWarm?: () => void;
};

export function LibraryHome({
  sections,
  display,
  now,
  eager,
  label = "Projects and Pages",
  busy,
  cards,
  shrink,
  backfill,
  onOpen,
  onShowProject,
  onWarm,
}: LibraryHomeProps) {
  const grid = display === "grid";
  const sources = { cards, shrink, backfill, busy };
  const previews = useMemo(() => (grid ? homeCardRows(sections) : NO_ROWS), [grid, sections]);
  // Restored shared rows wait for list_pages, as in the library's grid.
  useEffect(
    () => cards.arrange(busy ? previews.filter((row) => !row.shared) : previews),
    [cards, previews, busy],
  );
  const first = useMemo(
    () =>
      new Set(
        sections
          .flatMap((section) => section.rows)
          .flatMap((entry) => (entry.kind === "page" ? [entry.id] : []))
          .slice(0, eager),
      ),
    [sections, eager],
  );
  const prefix = useId();
  return (
    <div
      className={`home library-results${grid ? "" : " index-table index-table-no-source"}`}
      aria-busy={busy}
    >
      {!grid && (
        <div className="index-columns" aria-hidden="true">
          <span className="index-column-name">Name</span>
          <span className="index-column-updated">Last activity</span>
        </div>
      )}
      {sections.map((section, index) => {
        const labelId = `${prefix}-${index}`;
        const entries = section.rows.map((entry) =>
          entry.kind === "project" ? (
            grid ? (
              <ProjectCover
                key={entry.id}
                project={entry.project}
                line={projectLine(entry)}
                now={now}
                onOpen={onShowProject}
                {...sources}
              />
            ) : (
              <ProjectRow key={entry.id} entry={entry} now={now} onOpen={onShowProject} />
            )
          ) : grid ? (
            <GridCard
              key={entry.id}
              row={entry.row}
              now={now}
              access={!!entry.row.shared}
              place={false}
              priority={first.has(entry.id)}
              defer={busy && entry.row.shared}
              onOpen={onOpen}
              onWarm={onWarm}
              cards={cards}
              shrink={shrink}
              backfill={backfill}
            />
          ) : (
            <PageRow
              key={entry.id}
              row={entry.row}
              now={now}
              onOpen={onOpen}
              onWarm={onWarm}
              access={
                entry.row.shared &&
                entry.row.role && (
                  <span className="index-row-access">{ROLE_LABELS[entry.row.role]}</span>
                )
              }
            />
          ),
        );
        return (
          <section key={section.key} aria-labelledby={section.label ? labelId : undefined}>
            {section.label && (
              <h2 className="library-text-heading" id={labelId}>
                {section.label}
              </h2>
            )}
            <ul
              className={grid ? "index-grid" : "index-list index-page-list"}
              aria-labelledby={section.label ? labelId : undefined}
              aria-label={section.label ? undefined : label}
            >
              {entries}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const NO_ROWS: readonly HomeRow[] = Object.freeze([]);

/**
 * A Project in list mode: its folder in the Project's accent, its name,
 * which links the whole row to the Project's listing, the line under it
 * (projectLine), and its last activity.
 */
function ProjectRow({
  entry,
  now,
  onOpen,
}: {
  entry: ProjectEntry;
  now: number;
  onOpen?: (projectId: string) => void;
}) {
  const { project } = entry;
  const line = projectLine(entry);
  return (
    <li className="index-row index-page-row" data-accent={project.accent}>
      <div className="index-cell-name">
        <Folder className="index-row-icon home-project-icon" size={19} aria-hidden="true" />
        <div className="index-row-body">
          <a
            className="index-row-link"
            href={project.href}
            onClick={onOpen && follow(() => onOpen(project.id))}
          >
            {project.title}
          </a>
          {(line || project.shared) && (
            <p className="index-row-detail">
              {line}
              {line && project.shared && " · "}
              {project.shared && SHARED_GROUP.label}
            </p>
          )}
        </div>
      </div>
      <div className="index-cell-updated">
        <ActivityTime value={project.activityAt} now={now} />
      </div>
    </li>
  );
}

/** One preview: the element whose place on screen asks for the card. */
function Preview({
  row,
  className,
  cards,
  shrink,
  backfill,
  busy,
}: CardSources & { row: HomeRow; className: string }) {
  const { element, card, onImageLoaded } = usePageCard<HTMLDivElement>({
    row,
    cards,
    shrink,
    backfill,
    defer: busy && row.shared,
  });
  return (
    <div className={className} ref={element} aria-hidden="true">
      <PageCardPreview card={card} onImageLoaded={onImageLoaded} />
    </div>
  );
}

/**
 * One Project's cover, in Home's grid and on /projects (ProjectsIndex.tsx):
 * a link to the Project's listing. `onOpen` shows that listing in place;
 * without it the link navigates. `line` is what reads under the name, for a
 * caller that says more than the Page count. `element` receives the list
 * item, for a caller that watches its place on screen.
 */
export function ProjectCover({
  project,
  line,
  now,
  onOpen,
  element,
  ...sources
}: CardSources & {
  project: HomeProject;
  line?: string | null;
  now: number;
  onOpen?: (projectId: string) => void;
  element?: import("react").Ref<HTMLLIElement>;
}) {
  const count = line === undefined ? pageCountLabel(project) : line;
  return (
    <li className="home-project" data-accent={project.accent} ref={element}>
      <a
        className="home-project-link"
        href={project.href}
        onClick={onOpen && follow(() => onOpen(project.id))}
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
