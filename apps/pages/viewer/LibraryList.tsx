// The library's list: the head every list screen shares, the grouping, sort
// and display controls, and the rows as a list or a grid. Its own chunk,
// which Library.tsx loads the first time it shows the list; Home (/) never
// needs it, so none of this is on the home route's critical path.
//
// Trash (TrashView.tsx) rides in the same chunk: a deployment's _headers file
// holds at most 100 rules (scripts/viewer-chunks.mjs HEADER_RULE_LIMIT), one
// per hashed file, so the two screens share one chunk rather than each taking
// its own.
import { Fragment, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import {
  ArrowDownUp,
  ArrowUpRight,
  Boxes,
  FileText,
  Folder,
  HardDrive,
  Pencil,
  Table2,
  UserRound,
  Users,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  LIBRARY_DEFAULTS,
  LIBRARY_SORTS,
  projectListingPath,
  projectPath,
  tableLinkPath,
} from "../shared/routes.ts";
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
import { previewNodes } from "./PagePreview.tsx";
import {
  emptyIntro,
  introBlocks,
  start as introStart,
  transition as introTransition,
} from "./project-intro-machine.ts";
import { ChoiceMenu } from "./ChoiceMenu.tsx";
import {
  ActivityTime,
  DisplayToggle,
  GridCard,
  ListHeader,
  PageRow,
  SortSegments,
  follow,
} from "./IndexViews.tsx";
import { usePageCard } from "./use-page-card.ts";
import "./library-list.css";

export { ListHeader };
export { TrashView } from "./TrashView.tsx";

type DisplayMode = import("./display-mode.ts").DisplayMode;
type PreviewOptions = import("./PagePreview.tsx").PreviewOptions;
type ProjectIntro = import("./project-intro.ts").ProjectIntro;
type ReadProjectIntro = (projectId: string, signal: AbortSignal) => Promise<ProjectIntro>;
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

type IntroStep = import("./project-intro-machine.ts").ProjectIntroStep<ProjectIntro>;
type IntroEvent = import("./project-intro-machine.ts").ProjectIntroEvent<ProjectIntro>;

function introStep(current: IntroStep, event: IntroEvent): IntroStep {
  const next = introTransition(current.state, event);
  // A step that changes nothing keeps its object, so no effect runs twice.
  return next.state === current.state && !next.effects.length ? current : next;
}

/**
 * The intro's state for `projectId` and what changes it. It runs the
 * machine's effects through `read`: one read at a time, dropped when the
 * machine cancels it, the banner shows another Project, or the banner goes.
 */
function useProjectIntro(projectId: string, read: ReadProjectIntro) {
  const [{ state, effects }, send] = useReducer(introStep, undefined, introStart<ProjectIntro>);
  const reading = useRef<AbortController | null>(null);
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    for (const effect of effects) {
      reading.current?.abort();
      reading.current = null;
      if (effect.type !== "load") continue;
      const controller = new AbortController();
      const { request } = effect;
      reading.current = controller;
      reader.current(effect.projectId, controller.signal).then(
        (intro) => send({ type: "loaded", request, intro }),
        (refusal: { retry?: unknown } | null) =>
          send({ type: "refused", request, retry: refusal?.retry !== false }),
      );
    }
  }, [effects]);
  // The banner stays mounted from one Project's listing to the next.
  useEffect(() => () => send({ type: "leave" }), [projectId]);
  useEffect(() => () => reading.current?.abort(), []);
  return { state, send };
}

const INTRO_LINE_WIDTHS_PCT = [92, 100, 84, 62];

/**
 * A Project's content as its intro: the preview's blocks through
 * PagePreview.tsx's allowlist, starting after the description when the
 * content opens with it (introBlocks). A preview cut short says where the
 * rest is. Content that shows nothing, and was not cut short, says there is
 * no intro yet.
 */
function ProjectIntroDoc({
  intro,
  description,
  projectId,
}: {
  intro: ProjectIntro;
  description: string;
  projectId: string;
}) {
  const cut = intro.truncated === true;
  const empty = emptyIntro(intro.blocks);
  if (empty && !cut)
    return <p className="library-project-doc-note">This Project has no intro yet.</p>;
  return (
    <>
      {!empty && (
        <div className="wordgard-document">
          <div className="preview-content">
            {introBlocks(intro.blocks, description).map((block) => (
              <Fragment key={block.id}>
                {previewNodes(block.content, block.id, {
                  pictures: intro.view_snapshots as PreviewOptions["pictures"],
                  snapshotPageId: intro.snapshotPageId as string | undefined,
                  currentProjectId: projectId,
                })}
              </Fragment>
            ))}
          </div>
        </div>
      )}
      {cut && (
        <p className="library-project-doc-note">The rest is in the Project’s own document.</p>
      )}
    </>
  );
}

/**
 * A Project's listing head: the way back to Home, the Project's name behind
 * its folder in the Project's accent, `note` beside it, and `children`, the
 * listing's actions (ListHeader). Under it, the Project's intro: its
 * description, cut to a few lines, and a button that folds the Project's own
 * content open in place, read-only (project-intro-machine.ts); content that
 * opens with the description starts after it there. Beside the
 * button a link leads to that content as a document: "Edit" for an owner or
 * editor (list_projects' `role`), "Open" for anyone else. list_projects
 * carries no excerpt of the content and doesn't say whether it is empty, so a
 * Project with no description shows the button alone until it is open.
 * `readIntro` reads the content for the library's account (project-intro.ts
 * readProjectIntro) and rejects with whether asking again can help; the
 * library passes it, so this chunk shares no module with the head script's
 * discovery.
 */
export function ProjectBanner({
  project,
  readIntro,
  note = null,
  onHome,
  headingRef,
  children,
}: {
  project: LibraryProject;
  readIntro: ReadProjectIntro;
  note?: string | null;
  onHome?: () => void;
  headingRef?: import("react").Ref<HTMLHeadingElement>;
  children?: import("react").ReactNode;
}) {
  const title = project.title || "Untitled";
  const description = (project.description ?? "").trim();
  const regionId = useId();
  const { state, send } = useProjectIntro(project.project_id, readIntro);
  const foldButton = useRef<HTMLButtonElement>(null);
  const shown = state.name !== "folded" && state.projectId === project.project_id;
  // The Project grant applies throughout this listing. Individual Pages
  // may grant more access, so never infer a Page role from this label.
  const role =
    project.role === "viewer" || project.role === "commenter" || project.role === "editor"
      ? `Project ${project.role}`
      : null;
  const canEdit = project.role === "owner" || project.role === "editor";
  const Mark = canEdit ? Pencil : ArrowUpRight;
  return (
    <div
      className="library-project-banner"
      data-accent={groupAccent({ key: `project:${project.project_id}` }).accent}
    >
      <ListHeader
        title={
          <>
            <Folder className="library-project-banner-icon" aria-hidden="true" />
            {title}
          </>
        }
        note={role ? [note, role].filter(Boolean).join(" · ") : note}
        onHome={onHome}
        headingRef={headingRef}
      >
        {children}
      </ListHeader>
      <div className="library-project-intro">
        {description && (
          <p className="library-project-banner-desc" data-open={shown || undefined}>
            {description}
          </p>
        )}
        <div className="library-project-intro-actions">
          <button
            type="button"
            className="library-project-about"
            ref={foldButton}
            aria-expanded={shown}
            aria-controls={regionId}
            onClick={() =>
              send(shown ? { type: "fold" } : { type: "open", projectId: project.project_id })
            }
          >
            {shown ? "Show less" : description ? "Read more" : "About this Project"}
            {description && !shown && <span className="sr-only"> about {title}</span>}
          </button>
          {(description || shown) && (
            <a className="library-project-edit" href={projectPath(project.project_id)}>
              <Mark size={14} aria-hidden="true" />
              {canEdit ? "Edit" : "Open"}
              <span className="sr-only"> {title}</span>
            </a>
          )}
        </div>
        <div className="library-project-doc" id={regionId} hidden={!shown}>
          {!shown ? null : state.name === "loading" ? (
            <div role="status">
              <span className="sr-only">Loading…</span>
              {INTRO_LINE_WIDTHS_PCT.map((width, index) => (
                <Skeleton
                  key={width}
                  className="library-project-doc-line"
                  style={{ width: `${width}%`, animationDelay: `${index * 60}ms` }}
                />
              ))}
            </div>
          ) : state.name === "failed" ? (
            <p className="library-project-doc-note" role="status">
              {state.retry ? "The intro didn’t load. " : "This Project’s intro isn’t available."}
              {state.retry && (
                <button
                  type="button"
                  className="library-project-about"
                  onClick={() => {
                    // This button goes with the failure; the fold button stays.
                    foldButton.current?.focus();
                    send({ type: "retry" });
                  }}
                >
                  Try again
                </button>
              )}
            </p>
          ) : (
            <ProjectIntroDoc
              intro={state.intro}
              description={description}
              projectId={project.project_id}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/** The Projects whose titles a search matches, above the Pages it lists.
 * Each leads to its Project's listing. */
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
                    href={projectListingPath(project.project_id)}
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

const FIRST_TABLES = 8;

/**
 * The live tables on the Pages listed so far, over a Project's Pages. Each
 * opens over the window on its own Page. The first few show, so a Project with
 * many keeps its Pages in sight.
 */
export function ProjectTables({
  rows,
  onOpen,
}: {
  rows: readonly LibraryRow[];
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
}) {
  const headingId = useId();
  const [all, setAll] = useState(false);
  const tables = rows.flatMap((row) => (row.tables ?? []).map((table) => ({ row, table })));
  if (!tables.length) return null;
  const more = all ? 0 : tables.length - FIRST_TABLES;
  return (
    <section className="library-project-tables" aria-labelledby={headingId}>
      <h2 className="library-text-heading" id={headingId}>
        Tables
      </h2>
      <ul>
        {(more > 0 ? tables.slice(0, FIRST_TABLES) : tables).map(({ row, table }) => (
          <li key={`${row.id} ${table.table_id}`}>
            <a
              href={tableLinkPath({ page_id: row.id, title: row.title }, table.table_id)}
              title={`${table.title}, in ${row.title}`}
              onClick={follow(() =>
                onOpen(row.id, { slug: row.slug, item: { kind: "table", id: table.table_id } }),
              )}
            >
              <Table2 size={15} aria-hidden="true" />
              <span>{table.title}</span>
            </a>
          </li>
        ))}
        {more > 0 && (
          <li>
            <button type="button" onClick={() => setAll(true)}>
              {more} more {more === 1 ? "table" : "tables"}
            </button>
          </li>
        )}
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
 * The list's order: two orders are two segments (IndexViews.tsx
 * SortSegments), and any other number of `sorts` (LIBRARY_SORTS) gets the
 * menu.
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
  return <SortSegments value={value} onChoose={onChoose} sorts={sorts} />;
}

/**
 * The icon beside a group's label, by its accent (groupAccent). A date
 * group has none, and an owner's group leads with the owner.
 */
const GROUP_ICONS: Readonly<Record<string, import("lucide-react").LucideIcon>> = Object.freeze({
  shared: Users,
  device: HardDrive,
  items: UserRound,
});

/**
 * A group's heading: a plain row over a hairline, with the group's label and
 * how many of its rows have loaded. The row is a button that folds the
 * group's rows: at its end it says "Show" when folded, and "Hide" under the
 * pointer, with the keyboard's focus, or always on a touch screen. A date group is its label alone, as
 * on Home. A Project group leads with its icon in the Project's accent and
 * links to its Project's listing beside the button. An owner's group leads
 * with their picture, or their initials on their own color (personAccent,
 * "?" on the neutral one for an owner the host did not name), and says how
 * many of their Pages have loaded in words: "shared 3 Pages", or "3 matches"
 * under a search.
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
  const { accent } = groupAccent(section);
  const Icon = accent === "date" ? null : (GROUP_ICONS[accent] ?? Boxes);
  return (
    <h2 className="library-group-heading" data-accent={accent}>
      <button
        type="button"
        className="library-group-toggle"
        aria-expanded={!folded}
        aria-controls={listId}
        onClick={() => onToggle(section.key)}
      >
        {section.owner ? (
          <ProfilePicture
            imageUrl={section.owner.picture}
            className="library-owner-avatar"
            fallback={
              <span
                className="library-owner-avatar library-owner-initials"
                data-accent={personAccent(section) ?? undefined}
                aria-hidden="true"
              >
                {section.owner.name ? initials(section.owner.name) : "?"}
              </span>
            }
          />
        ) : (
          Icon && <Icon className="library-group-icon" size={14} aria-hidden="true" />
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
        <span className="library-group-show" aria-hidden="true">
          {folded ? "Show" : "Hide"}
        </span>
      </button>
      {section.href && section.projectId && (
        <a
          className="icon-button library-group-open"
          href={section.href}
          aria-label={`Show Project ${section.label}`}
          title="Show Project"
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
                <PageRow
                  key={row.id}
                  row={row}
                  now={now}
                  onOpen={onOpen}
                  onWarm={onWarm}
                  source={
                    source ? (
                      <Source
                        row={row}
                        grouping={grouping}
                        access={access}
                        onOpenProject={onOpenProject}
                      />
                    ) : undefined
                  }
                  access={
                    access &&
                    row.role && <span className="index-row-access">{ROLE_LABELS[row.role]}</span>
                  }
                />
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
