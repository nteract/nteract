// The library's list: the head every list screen shares, the grouping, sort
// and display controls, and the rows as a list or a grid. Its own chunk,
// which Library.tsx loads the first time it shows the list; Home (/) never
// needs it, so none of this is on the home route's critical path.
//
// Trash (TrashView.tsx) rides in the same chunk: it draws the same head. A
// deployment's _headers file holds at most 100 rules
// (scripts/viewer-chunks.mjs HEADER_RULE_LIMIT), one per hashed file, so the
// two screens share one file rather than each taking its own.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowDownUp,
  ArrowUpRight,
  Boxes,
  CalendarDays,
  ChevronRight,
  FileText,
  HardDrive,
  LayoutGrid,
  List,
  Plus,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { LIBRARY_DEFAULTS, LIBRARY_SORTS, projectPath } from "../shared/routes.ts";
import {
  DEVICE_GROUP,
  SOMEONE,
  groupAccent,
  personAccent,
  personCount,
  personFold,
} from "./library-groups.ts";
import { relativeAge } from "./relative-time.ts";
import { initials } from "./initials.ts";
import { ProfilePicture } from "./ProfilePicture.tsx";
import { ROLE_LABELS } from "./sharing-roles.ts";
import { PageCardPreview } from "./PageCardPreview.tsx";
import { ChoiceMenu } from "./ChoiceMenu.tsx";
import { ActivityTime, follow } from "./IndexViews.tsx";
import { usePageCard } from "./use-page-card.ts";
import "./library-list.css";

export { ListHeader } from "./ListHeader.tsx";
export { TrashView } from "./TrashView.tsx";

type DisplayMode = import("./display-mode.ts").DisplayMode;
type PersonLayout = import("./library-groups.ts").PersonLayout;
type LibraryGroup = import("../shared/routes.ts").LibraryGroup;
type LibraryView = import("../shared/routes.ts").LibraryView;
type LibraryViewInput = import("../shared/routes.ts").LibraryViewInput;
type LibraryProject = import("./Library.tsx").LibraryProject;
type LibraryRow = import("./Library.tsx").LibraryRow;
type LibrarySection = import("./Library.tsx").LibrarySection;
type LibraryRowsProps = import("./Library.tsx").LibraryRowsProps;
type LibraryOpenOptions = import("./Library.tsx").LibraryOpenOptions;
type LibraryListInfo = import("./Library.tsx").LibraryListInfo;
type PageCards = import("./page-cards.ts").PageCards;
type CardShrinkOffers = import("./card-shrink-offers.ts").CardShrinkOffers;
type CardBackfillOffers = import("./card-backfill-offers.ts").CardBackfillOffers;

const EMPTY: readonly never[] = Object.freeze([]);
/** Why date groups are unavailable under the title sort. */
export const DATE_GROUP_REASON = "Sort by Last activity to group by date";

/**
 * The list's options: group by date or Project, the sort, and grid or list.
 * `chosen` is the view the controls show; `onChoose` takes a change to it.
 */
export function LibraryOptions({
  chosen,
  dateGroupAvailable,
  onChoose,
  display,
  onDisplay,
  sortOnly = false,
  byPerson = null,
}: {
  chosen: LibraryView;
  dateGroupAvailable: boolean;
  onChoose: (patch: LibraryViewInput) => void;
  display: DisplayMode;
  onDisplay: (mode: DisplayMode) => void;
  /** The view has one shape: no grouping and no display to choose. */
  sortOnly?: boolean;
  /** Shared with you: whether its Pages show by person. It has that choice
   * in place of the grouping and the sort; null on every other list. */
  byPerson?: boolean | null;
}) {
  if (byPerson !== null)
    return (
      <div className="library-options library-options-shared">
        <PersonSwitch byPerson={byPerson} onChoose={onChoose} />
        <DisplayToggle mode={display} onChange={onDisplay} />
      </div>
    );
  const sort = <SortSwitch value={chosen.sort} onChoose={(next) => onChoose({ sort: next })} />;
  if (sortOnly) return <div className="library-options">{sort}</div>;
  return (
    <div className="library-options">
      <div className="library-group-switch" role="group" aria-label="Group by">
        <button
          type="button"
          className="library-group-switch-button"
          aria-pressed={chosen.group === "date"}
          aria-disabled={!dateGroupAvailable || undefined}
          title={
            dateGroupAvailable
              ? chosen.group === "date"
                ? "Turn off date grouping"
                : "Group by date"
              : DATE_GROUP_REASON
          }
          onClick={() => {
            if (!dateGroupAvailable) return;
            onChoose({ group: chosen.group === "date" ? null : "date" });
          }}
        >
          By date
        </button>
        <button
          type="button"
          className="library-group-switch-button"
          aria-pressed={chosen.group === "project"}
          title={chosen.group === "project" ? "Turn off Project grouping" : "Group by Project"}
          onClick={() => onChoose({ group: chosen.group === "project" ? null : "project" })}
        >
          By Project
        </button>
      </div>
      {sort}
      <DisplayToggle mode={display} onChange={onDisplay} />
    </div>
  );
}

/**
 * The Project the list is filtered to: its name and description, with Add
 * Page (when `onAddPage` is given: the host allows only its owner and
 * editors), Open Project, and the way to clear the filter.
 */
export function ProjectBanner({
  project,
  creating,
  onAddPage,
  onOpenProject,
  onClear,
}: {
  project: LibraryProject;
  creating: boolean;
  onAddPage?: (projectId: string) => void;
  onOpenProject?: (projectId: string) => void;
  onClear: () => void;
}) {
  return (
    <div
      className="library-project-banner"
      data-accent={groupAccent({ key: `project:${project.project_id}` }).accent}
    >
      <div className="library-project-banner-info">
        <div className="library-project-banner-head">
          <span className="project-chit-dot" aria-hidden="true" />
          <strong className="library-project-banner-title">{project.title || "Untitled"}</strong>
        </div>
        {project.description && (
          <span className="library-project-banner-desc">{project.description}</span>
        )}
      </div>
      <div className="library-project-banner-actions">
        {onAddPage && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="library-project-add bg-card whitespace-nowrap max-sm:h-10"
            disabled={creating}
            onClick={() => onAddPage(project.project_id)}
          >
            <Plus size={15} aria-hidden="true" /> Add Page
          </Button>
        )}
        {onOpenProject && (
          <Button
            asChild
            variant="outline"
            size="sm"
            className="library-project-open bg-card whitespace-nowrap no-underline max-sm:h-10"
          >
            <a
              href={projectPath(project.project_id)}
              onClick={follow(() => onOpenProject(project.project_id))}
            >
              Open Project <ArrowUpRight size={15} aria-hidden="true" />
            </a>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="library-project-clear h-8 w-8 text-muted-foreground hover:text-foreground max-sm:h-10 max-sm:w-10"
          aria-label="Clear Project filter"
          title="Clear Project filter"
          onClick={onClear}
        >
          <X size={15} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

/** The Projects whose titles a search matches, above the Pages it lists. */
export function MatchingProjects({
  projects,
  onOpenProject,
}: {
  projects: readonly LibraryProject[];
  onOpenProject?: (projectId: string) => void;
}) {
  const headingId = useId();
  return (
    <section className="library-matching-projects" aria-labelledby={headingId}>
      <h2 className="library-text-heading" id={headingId}>
        Projects
      </h2>
      <ul className="library-matching-projects-list" aria-labelledby={headingId}>
        {projects.map((project) => {
          const title = project.title || "Untitled";
          const accent = groupAccent({ key: `project:${project.project_id}` }).accent;
          return (
            <li key={project.project_id} className="library-matching-project" data-accent={accent}>
              <Boxes className="library-matching-project-icon" size={18} aria-hidden="true" />
              <div className="library-matching-project-main">
                {onOpenProject ? (
                  <a
                    className="library-matching-project-link"
                    href={projectPath(project.project_id)}
                    onClick={follow(() => onOpenProject(project.project_id))}
                  >
                    {title}
                  </a>
                ) : (
                  <span className="library-matching-project-link">{title}</span>
                )}
                {project.description && (
                  <span className="library-matching-project-desc">{project.description}</span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The rows, as a grid of cards or a list, by the display mode. With
 * `people`, the grid is one table per person (PersonTables).
 */
export function LibraryRows({ display, ...props }: LibraryRowsProps & { display: DisplayMode }) {
  if (display !== "grid") return <PageList {...props} />;
  return props.people ? <PersonTables {...props} /> : <PageGrid {...props} />;
}

/**
 * Shared with you's arrangement: by person, or one list by date. Two
 * segments over the sort switch's thumb. By date is the plain list in the
 * default order, newest change first; By person is the default grouping.
 */
function PersonSwitch({
  byPerson,
  onChoose,
}: {
  byPerson: boolean;
  onChoose: (patch: LibraryViewInput) => void;
}) {
  return (
    <div
      className="library-group-switch library-sort-switch"
      role="group"
      aria-label="Arrange"
      data-chosen={byPerson ? 0 : 1}
    >
      <button
        type="button"
        className="library-group-switch-button"
        aria-pressed={byPerson}
        onClick={() => byPerson || onChoose({ group: LIBRARY_DEFAULTS.group })}
      >
        By person
      </button>
      <button
        type="button"
        className="library-group-switch-button"
        aria-pressed={!byPerson}
        onClick={() => byPerson && onChoose({ group: null, sort: LIBRARY_DEFAULTS.sort })}
      >
        By date
      </button>
    </div>
  );
}

/**
 * The list's order. Two orders are two segments with a thumb under the
 * chosen one, which slides when the choice changes. The thumb's two places
 * are all the styles know, so any other number of `sorts` (LIBRARY_SORTS)
 * gets the menu.
 */
export function SortSwitch({
  value,
  onChoose,
  sorts = LIBRARY_SORTS,
}: {
  value: LibraryView["sort"];
  onChoose: (sort: LibraryView["sort"]) => void;
  sorts?: readonly import("../shared/routes.ts").LibrarySortEntry[];
}) {
  if (sorts.length !== 2)
    return (
      <ChoiceMenu
        label="Sort"
        icon={ArrowDownUp}
        choices={sorts}
        value={value}
        onChoose={onChoose}
      />
    );
  return (
    <div
      className="library-group-switch library-sort-switch"
      role="group"
      aria-label="Sort"
      data-chosen={sorts.findIndex((entry) => entry.value === value)}
    >
      {sorts.map((entry) => (
        <button
          key={entry.value}
          type="button"
          className="library-group-switch-button"
          aria-pressed={entry.value === value}
          onClick={() => entry.value !== value && onChoose(entry.value)}
        >
          {entry.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Grid or list, remembered for this browser.
 */
function DisplayToggle({
  mode,
  onChange,
}: {
  mode: DisplayMode;
  onChange: (mode: DisplayMode) => void;
}) {
  return (
    <div className="index-display" role="group" aria-label="Display">
      {DISPLAY_CHOICES.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          className="icon-button index-display-button"
          aria-label={label}
          aria-pressed={mode === value}
          onClick={() => onChange(value)}
        >
          <Icon aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

const DISPLAY_CHOICES: readonly {
  value: DisplayMode;
  label: string;
  Icon: import("lucide-react").LucideIcon;
}[] = Object.freeze([
  { value: "grid", label: "Grid view", Icon: LayoutGrid },
  { value: "list", label: "List view", Icon: List },
]);

/**
 * The icon beside a group's label, by its accent (groupAccent).
 */
const GROUP_ICONS: Readonly<Record<string, import("lucide-react").LucideIcon>> = Object.freeze({
  shared: Users,
  owner: Users,
  device: HardDrive,
  items: UserRound,
  date: CalendarDays,
});

/**
 * A group's heading: a disclosure button that folds the group's rows, with
 * its label and how many of its rows have loaded, which stay when folded. A
 * Project group links to its Project beside the button. The accent (a bar,
 * a tint and the label's color) helps the eye; the label names the group.
 * An owner's group leads with their picture, or their initials ("?" for an
 * owner the host did not name), and says how many of their Pages have loaded
 * in words: "shared 3 Pages", or "3 matches" under a search.
 */
function GroupHeading({
  labelId,
  listId,
  section,
  folded,
  matches,
  onToggle,
  onOpenProject,
}: {
  labelId: string;
  listId: string;
  section: LibrarySection;
  folded: boolean;
  /** The rows are a search's matches: an owner's count says so. */
  matches: boolean;
  onToggle: (key: string) => void;
  onOpenProject: (projectId: string) => void;
}) {
  const count = section.rows.length;
  const words = personCount(count, { matches });
  const ownerCount = `${words.lead}${words.count}`;
  const { accent, recency } = groupAccent(section);
  const Icon = GROUP_ICONS[accent] ?? Boxes;
  return (
    <h2 className="library-group-heading" data-accent={accent} data-recency={recency ?? undefined}>
      <button
        type="button"
        className="library-group-toggle"
        aria-expanded={!folded}
        aria-controls={listId}
        onClick={() => onToggle(section.key)}
      >
        <ChevronRight className="library-group-chevron" size={16} aria-hidden="true" />
        {section.owner ? (
          <ProfilePicture
            imageUrl={section.owner.picture}
            className="library-owner-avatar"
            fallback={
              <span className="library-owner-avatar library-owner-initials" aria-hidden="true">
                {section.owner.name ? initials(section.owner.name) : "?"}
              </span>
            }
          />
        ) : (
          <Icon className="library-group-icon" size={14} aria-hidden="true" />
        )}
        <span className="library-group-label" id={labelId}>
          {section.label}
        </span>
        {section.owner ? (
          <span className="library-owner-count">{ownerCount}</span>
        ) : (
          <span className="library-group-count">
            <span aria-hidden="true">{count}</span>
            <span className="sr-only">
              {count} {count === 1 ? "Page" : "Pages"}
            </span>
          </span>
        )}
      </button>
      {section.href && section.projectId && (
        <a
          className="icon-button library-group-open"
          href={section.href}
          aria-label={`Open Project ${section.label}`}
          title="Open Project"
          onClick={follow(() => {
            if (section.projectId) onOpenProject(section.projectId);
          })}
        >
          <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      )}
    </h2>
  );
}

/**
 * One section per group, or one unlabeled list. Each list is named for its
 * group, or "Pages". `children(section, name, list)` draws a section's list;
 * `list` holds its `id` and whether it is `folded`, when it draws nothing
 * but the empty, hidden list its heading controls.
 */
function Sections({
  sections,
  folded,
  matches = false,
  onToggle,
  onOpenProject,
  children,
}: {
  sections: readonly LibrarySection[];
  folded: readonly string[];
  matches?: boolean;
  onToggle: (key: string) => void;
  onOpenProject: (projectId: string) => void;
  children: (
    section: LibrarySection,
    name: string,
    list: LibraryListInfo,
  ) => import("react").ReactNode;
}) {
  const prefix = useId();
  return sections.map((section, index) => {
    if (section.label === null)
      return (
        <div key={section.key}>{children(section, "Pages", { id: undefined, folded: false })}</div>
      );
    const shut = folded.includes(section.key);
    const list = { id: `${prefix}-list-${index}`, folded: shut };
    return (
      <section
        key={section.key}
        className="library-group"
        data-folded={shut}
        aria-labelledby={`${prefix}-label-${index}`}
      >
        <GroupHeading
          labelId={`${prefix}-label-${index}`}
          listId={list.id}
          section={section}
          folded={shut}
          matches={matches}
          onToggle={onToggle}
          onOpenProject={onOpenProject}
        />
        {children(section, section.label, list)}
      </section>
    );
  });
}

/**
 * Where a row comes from, in the Source column. A row only this browser
 * holds says "On this device", unless its group heading already does. With
 * `access`, the column says what the account may do with each shared Page.
 */
function Source({
  row,
  grouping,
  access,
  onOpenProject,
}: {
  row: LibraryRow;
  grouping: LibraryGroup;
  access: boolean;
  onOpenProject: (projectId: string) => void;
}) {
  if (access && row.role) return <span className="index-row-shared">{ROLE_LABELS[row.role]}</span>;
  if (row.local && grouping)
    return (
      <span className="index-row-none" aria-hidden="true">
        —
      </span>
    );
  if (row.local)
    return (
      <Badge variant="secondary" className="index-row-local font-normal whitespace-nowrap">
        {DEVICE_GROUP.label}
      </Badge>
    );
  const project = row.project;
  if (project)
    return (
      <a
        className="index-row-project"
        href={project.href}
        aria-label={`Project ${project.title}`}
        onClick={follow(() => onOpenProject(project.id))}
      >
        <Boxes size={13} aria-hidden="true" />
        <span>{project.title}</span>
      </a>
    );
  if (row.shared) return <span className="index-row-shared">Shared</span>;
  return (
    <span className="index-row-none" aria-hidden="true">
      —
    </span>
  );
}

/**
 * List mode: Name, Source and Last activity columns. The column labels are
 * visual only; each cell names itself to assistive tech. The Name link covers
 * the row; the Project label sits above it as its own target. Grouped by
 * Project, the group heading names each row's source, so the Source column
 * goes. Phones have no Source column, so with `access` a row says the
 * account's access beside its time there.
 */
function PageList({
  sections,
  grouping,
  folded,
  onToggle,
  busy,
  now,
  onOpen,
  onOpenProject,
  onWarm,
  access = false,
  matches = false,
}: LibraryRowsProps) {
  const source = grouping !== "project";
  return (
    <div
      className={`index-table library-results${source ? "" : " index-table-no-source"}`}
      aria-busy={busy}
    >
      <div className="index-columns" aria-hidden="true">
        <span className="index-column-name">Name</span>
        {source && <span className="index-column-source">{access ? "Access" : "Source"}</span>}
        <span className="index-column-updated">Last activity</span>
      </div>
      <Sections
        sections={sections}
        folded={folded}
        matches={matches}
        onToggle={onToggle}
        onOpenProject={onOpenProject}
      >
        {(section, name, list) => (
          <ul
            className="index-list index-page-list"
            aria-label={name}
            id={list.id}
            hidden={list.folded}
          >
            {(list.folded ? EMPTY : section.rows).map((row) =>
              row.held ? (
                <HeldRow key={row.id} source={source} />
              ) : (
                <li className="index-row index-page-row" key={row.id}>
                  <div className="index-cell-name">
                    <FileText className="index-row-icon" size={19} aria-hidden="true" />
                    <a
                      className="index-row-link"
                      href={row.href}
                      data-warm-page={row.shared || row.local ? undefined : row.id}
                      onPointerDown={onWarm}
                      onClick={follow(() => onOpen(row.id, { slug: row.slug }))}
                    >
                      {row.title}
                    </a>
                  </div>
                  {source && (
                    <div className="index-cell-source">
                      <Source
                        row={row}
                        grouping={grouping}
                        access={access}
                        onOpenProject={onOpenProject}
                      />
                    </div>
                  )}
                  <div className="index-cell-updated">
                    {access && row.role && (
                      <span className="index-row-access">{ROLE_LABELS[row.role]}</span>
                    )}
                    <ActivityTime value={row.activityAt} now={now} />
                  </div>
                </li>
              ),
            )}
          </ul>
        )}
      </Sections>
    </div>
  );
}

/**
 * A shared row's place from the device cache (pageRow `held`): the shape
 * of a row with nothing in it, hidden from assistive tech, until the server
 * lists the row again or drops it. It names nothing and opens nothing.
 */
function HeldRow({ source }: { source: boolean }) {
  return (
    <li className="index-row index-page-row index-row-held" aria-hidden="true">
      <div className="index-cell-name">
        <FileText className="index-row-icon" size={19} aria-hidden="true" />
        <span className="index-row-link">{" "}</span>
      </div>
      {source && <div className="index-cell-source" />}
      <div className="index-cell-updated" />
    </li>
  );
}

/** Grid mode: each card is one link to its Page, so it carries no Project
 * label (a link inside a link). */
// The grid cards whose images load eagerly at high priority. The grid is at
// most 1200px wide with 200px columns and 1rem gaps (style.css, .index-grid),
// so its widest layout has 5 columns: this is its first row. The largest
// paint is the first card image to finish, and
// scripts/library-lcp-benchmark.mjs on Fast 4G over HTTP/2 measured the same
// LCP with 5, 10 or 20 eager images (2.40, 2.38 and 2.39 s, 24 captured cards
// at 1440x900). With nothing to gain from more, the first row keeps the
// fewest images ahead of everything else on the link. Measure before raising.
function PageGrid({
  sections,
  folded,
  onToggle,
  busy,
  onOpen,
  onOpenProject,
  onWarm,
  cards,
  shrink,
  backfill,
  eager,
  now,
  access = false,
}: LibraryRowsProps) {
  const ordered = useMemo(
    () => sections.flatMap((section) => (folded.includes(section.key) ? [] : section.rows)),
    [sections, folded],
  );
  // Restored shared rows wait for list_pages. Neither observers nor
  // top-ups should race that answer with another access check.
  useEffect(
    () => cards.arrange(busy ? ordered.filter((row) => !row.shared) : ordered),
    [cards, ordered, busy],
  );
  // A held slot has no image, so it takes no place among eager cards.
  const first = useMemo(
    () =>
      new Set(
        ordered
          .filter((row) => !row.held)
          .slice(0, eager)
          .map((row) => row.id),
      ),
    [ordered, eager],
  );
  return (
    <div className="library-results" aria-busy={busy}>
      <Sections
        sections={sections}
        folded={folded}
        onToggle={onToggle}
        onOpenProject={onOpenProject}
      >
        {(section, name, list) => (
          <ul className="index-grid" aria-label={name} id={list.id} hidden={list.folded}>
            {(list.folded ? EMPTY : section.rows).map((row) => (
              <GridCard
                key={row.id}
                row={row}
                cards={cards}
                shrink={shrink}
                backfill={backfill}
                onOpen={onOpen}
                onWarm={onWarm}
                priority={first.has(row.id)}
                defer={busy && row.shared}
                now={now}
                access={access}
              />
            ))}
          </ul>
        )}
      </Sections>
    </div>
  );
}

/**
 * One grid card, with its Page's card preview (use-page-card.ts).
 */
function GridCard({
  row,
  cards,
  shrink,
  backfill,
  onOpen,
  onWarm,
  priority,
  defer,
  now,
  access,
}: {
  /** The time to read the Page's age against; null shows no age. */
  now: number | null;
  /** The card says what the account may do with a shared Page. */
  access: boolean;
  row: LibraryRow;
  cards: PageCards;
  shrink?: CardShrinkOffers | null;
  backfill?: CardBackfillOffers | null;
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
  onWarm?: () => void;
  priority: boolean;
  defer: boolean;
}) {
  const titleId = useId();
  const metaId = useId();
  const { element, card, onImageLoaded } = usePageCard<HTMLLIElement>({
    row,
    cards,
    shrink,
    backfill,
    defer,
  });
  // A held shared slot: the card's shape, no title, link or preview.
  if (row.held)
    return (
      <li className="index-card index-card-held" ref={element} aria-hidden="true">
        <div className="index-card-link">
          <PageCardPreview card={null} />
          <span className="index-card-body">
            <span className="index-card-title">{"\u00a0"}</span>
            <span className="index-card-meta">{"\u00a0"}</span>
          </span>
        </div>
      </li>
    );
  const role = access ? row.role : null;
  const placeAccent = row.project ? groupAccent({ key: `project:${row.project.id}` }).accent : null;
  return (
    <li className="index-card" ref={element}>
      <a
        className="index-card-link"
        href={row.href}
        aria-labelledby={titleId}
        aria-describedby={metaId}
        data-warm-page={row.shared || row.local ? undefined : row.id}
        onPointerDown={onWarm}
        onClick={follow(() => onOpen(row.id, { slug: row.slug }))}
      >
        <PageCardPreview card={card} priority={priority} onImageLoaded={onImageLoaded} />
        <span className="index-card-body">
          <span id={titleId} className="index-card-title" title={row.title}>
            {row.title}
          </span>
          <span id={metaId} className="index-card-meta">
            {role ? (
              <span className="index-card-access">{ROLE_LABELS[role]}</span>
            ) : row.project ? (
              <span className="index-card-place" data-accent={placeAccent ?? undefined}>
                <span className="project-chit-dot" aria-hidden="true" />
                <span className="index-card-place-name">{row.project.title}</span>
              </span>
            ) : (
              <span className="index-card-place-name">
                {row.shared ? "Shared" : row.local ? "On this device" : "Loose Pages"}
              </span>
            )}
            {now !== null && <ActivityTime value={row.activityAt} now={now} />}
          </span>
        </span>
      </a>
    </li>
  );
}

const MEDIUM_QUERY = "(max-width: 900px)";
const PHONE_QUERY = "(max-width: 640px)";

/** The layout a person's table has at this window's width (library-list.css). */
function usePersonLayout(): PersonLayout {
  const read = (): PersonLayout =>
    typeof matchMedia !== "function"
      ? "wide"
      : matchMedia(PHONE_QUERY).matches
        ? "phone"
        : matchMedia(MEDIUM_QUERY).matches
          ? "medium"
          : "wide";
  const [layout, setLayout] = useState(read);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const queries = [matchMedia(PHONE_QUERY), matchMedia(MEDIUM_QUERY)];
    const update = () => setLayout(read());
    update();
    for (const query of queries) query.addEventListener("change", update);
    return () => {
      for (const query of queries) query.removeEventListener("change", update);
    };
  }, []);
  return layout;
}

/**
 * Shared with you by person: one bordered table per person who shared Pages
 * with the account. The person leads (their picture or initials, their name,
 * how many of their Pages have loaded and when the newest changed), then
 * their Pages as cover cards, each with the account's access and the Page's
 * age. A long table shows its first Pages (personFold) and a button for the
 * rest; the cards that button reveals take the keyboard's place when it
 * goes. Which tables are open is the library's (`opened`), so a table stays
 * open through another arrangement or display and back. Held slots lead
 * under no person. `complete` is whether every row has loaded: until then a
 * person's count is a floor and the button counts what it will show.
 * `matches` is a search, whose rows say nothing of how much a person shared.
 */
function PersonTables({
  sections,
  busy,
  now,
  onOpen,
  onWarm,
  cards,
  shrink,
  backfill,
  eager,
  complete = false,
  matches = false,
  nested = false,
  opened: open = EMPTY,
  onOpenTable,
}: LibraryRowsProps) {
  const layout = usePersonLayout();
  const prefix = useId();
  const tables = useMemo(
    () =>
      sections.map((section) => ({
        section,
        fold: personFold(section.rows.length, layout, {
          expanded: !section.owner || open.includes(section.key),
          name: section.owner?.name,
          complete,
        }),
      })),
    [sections, layout, open, complete],
  );
  const ordered = useMemo(
    () => tables.flatMap(({ section, fold }) => section.rows.slice(0, fold.shown)),
    [tables],
  );
  // Restored shared rows wait for list_pages, as in the plain grid.
  useEffect(
    () => cards.arrange(busy ? ordered.filter((row) => !row.shared) : ordered),
    [cards, ordered, busy],
  );
  const first = useMemo(
    () =>
      new Set(
        ordered
          .filter((row) => !row.held)
          .slice(0, eager)
          .map((row) => row.id),
      ),
    [ordered, eager],
  );
  // The first card a table's button revealed: focus goes there once it draws.
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    const id = revealed.current;
    revealed.current = null;
    if (id) document.getElementById(id)?.focus();
  }, [open]);
  const sources = { cards, shrink, backfill, onOpen, onWarm, now };
  // Under "In titles" a person's name is a level below that heading.
  const Name = nested ? "h3" : "h2";
  return (
    <div className="library-results person-tables" aria-busy={busy}>
      {tables.map(({ section, fold }, index) => {
        const shown = section.rows.slice(0, fold.shown);
        const card = (row: LibraryRow) => (
          <PersonCard
            key={row.id}
            linkId={`${prefix}-${row.id}`}
            row={row}
            priority={first.has(row.id)}
            defer={busy && row.shared}
            {...sources}
          />
        );
        if (!section.owner)
          return (
            <ul key={section.key} className="person-grid person-held" aria-hidden="true">
              {shown.map(card)}
            </ul>
          );
        const name = section.owner.name ?? SOMEONE;
        const count = personCount(section.rows.length, { matches, floor: !complete });
        const newest = relativeAge(section.newest, now);
        const labelId = `${prefix}-person-${index}`;
        return (
          <section key={section.key} className="person-table" aria-labelledby={labelId}>
            <div className="person-head">
              <ProfilePicture
                imageUrl={section.owner.picture}
                className="person-avatar"
                fallback={
                  <span
                    className="person-avatar person-initials"
                    data-accent={personAccent(section) ?? undefined}
                    aria-hidden="true"
                  >
                    {section.owner.name ? initials(section.owner.name) : "?"}
                  </span>
                }
              />
              <Name className="person-name" id={labelId}>
                {name}
              </Name>
              <p className="person-count">
                <span className="person-count-words">{count.lead}</span>
                {count.count}
                <span className="person-count-words">{count.tail}</span>
              </p>
              {newest && <p className="person-newest">Newest change {newest}</p>}
            </div>
            <div className="person-pages">
              <ul className="person-grid" aria-label={`Pages from ${name}`}>
                {shown.map(card)}
              </ul>
              {fold.more && (
                <button
                  type="button"
                  className="person-more"
                  onClick={() => {
                    const next = section.rows[fold.shown];
                    revealed.current = next ? `${prefix}-${next.id}` : null;
                    onOpenTable?.(section.key);
                  }}
                >
                  {fold.more}
                </button>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/**
 * One Page in a person's table: its cover, its title, then what the account
 * may do with it and its age. One link. A held slot is the shape only.
 */
function PersonCard({
  row,
  linkId,
  cards,
  shrink,
  backfill,
  onOpen,
  onWarm,
  priority,
  defer,
  now,
}: {
  row: LibraryRow;
  /** The link's id, for the focus a table's button hands on. */
  linkId: string;
  cards: PageCards;
  shrink?: CardShrinkOffers | null;
  backfill?: CardBackfillOffers | null;
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
  onWarm?: () => void;
  priority: boolean;
  defer: boolean;
  now: number;
}) {
  const { element, card, onImageLoaded } = usePageCard<HTMLLIElement>({
    row,
    cards,
    shrink,
    backfill,
    defer,
  });
  if (row.held)
    return (
      <li className="person-card person-card-held" ref={element}>
        <div className="person-card-link">
          <div className="person-card-cover">
            <PageCardPreview card={null} />
          </div>
          <span className="person-card-text">
            <span className="person-card-title"> </span>
          </span>
        </div>
      </li>
    );
  return (
    <li className="person-card" ref={element}>
      <a
        id={linkId}
        className="person-card-link"
        href={row.href}
        onPointerDown={onWarm}
        onClick={follow(() => onOpen(row.id, { slug: row.slug }))}
      >
        <div className="person-card-cover" aria-hidden="true">
          <PageCardPreview card={card} priority={priority} onImageLoaded={onImageLoaded} />
        </div>
        <span className="person-card-text">
          <span className="person-card-title" title={row.title}>
            {row.title}
          </span>
          <span className="person-card-meta">
            {row.role && (
              <>
                <span>{ROLE_LABELS[row.role]}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <ActivityTime value={row.activityAt} now={now} />
          </span>
        </span>
      </a>
    </li>
  );
}
