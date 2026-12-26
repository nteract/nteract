// The left rail beside a Project or a Page in a Project. It lists one level
// at a time (rail-machine.ts): the Page's outline, the Project's Pages, or
// the account's Projects. Its back line changes the level and never the open
// document; a row opens what it names. On a Project, the Pages line under the
// title shows wherever the rail is not on the Project's tree. The show/hide
// button keeps its corner of the window whether the rail shows or not.
import { useLayoutEffect, useRef, useState } from "react";
import {
  Boxes,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import "./page-rail.css";
import {
  isPlainNavigation,
  pageLinkPath,
  pageTitleSlug,
  projectPath,
  tableLinkPath,
} from "../shared/routes.ts";
import { projectTables, tableTitle } from "./projects.ts";
import type { ProjectPageRow } from "./ProjectView.tsx";
import { groupAccent } from "./library-groups.ts";
import {
  railShown,
  railToggleShown,
  railTransition,
  type RailEvent,
  type RailLevel,
  type RailState,
} from "./rail-machine.ts";
import { railTreeRows, type RailTreePage } from "./rail-tree.ts";

export type RailProject = { project_id: string; title?: string | null };
export type PageRailProps = {
  state: RailState;
  dispatch: (event: RailEvent) => void;
  /** The Project the open document is in. */
  project: RailProject | null;
  /** The open Page, when the open document is not the Project's own content. */
  pageId: string | null;
  /** The Project's Pages: null while they load. */
  tree: { pages: readonly RailTreePage[] | null; failed?: boolean };
  projects: readonly RailProject[];
  /** The Page's outline, drawn as the rail's outline level. */
  outline: import("react").ReactNode;
  onOpenPage: (
    pageId: string,
    options?: {
      slug?: string | null;
      item?: import("../shared/routes.ts").FocusTarget | null;
    },
  ) => unknown;
  onOpenProject: (projectId: string) => void;
  onHome: () => void;
  onTrash?: () => void;
  onNewProject?: () => void;
  /** New Page in the Project, for an account that may add one. */
  onCreate?: () => void;
  creating?: boolean;
};

// The rail's own icons, drawn here: the shell's icon chunk is on the home
// route's critical path (scripts/viewer-chunks.mjs), and the rail is not.
function RailIcon({ size = 16, children }: { size?: number; children: import("react").ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}
const HomeIcon = () => (
  <RailIcon>
    <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
    <path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </RailIcon>
);
const NewProjectIcon = () => (
  <RailIcon>
    <path d="M12 10v6" />
    <path d="M9 13h6" />
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  </RailIcon>
);
/** The rail's panel, with a chevron pointing the way the button moves it. */
const PanelIcon = ({ open }: { open: boolean }) => (
  <RailIcon>
    <rect width="18" height="18" x="3" y="3" rx="2" />
    <path d="M9 3v18" />
    <path d={open ? "m16 15-3-3 3-3" : "m14 9 3 3-3 3"} />
  </RailIcon>
);

const TableIcon = () => (
  <RailIcon size={15}>
    <path d="M12 3v18" />
    <rect width="18" height="18" x="3" y="3" rx="2" />
    <path d="M3 9h18" />
    <path d="M3 15h18" />
  </RailIcon>
);

const RAIL_ID = "page-rail";
/** What each level lists, as the show/hide button names it. */
const LEVEL_NAMES: Record<RailLevel, string> = {
  outline: "outline",
  tree: "Pages",
  projects: "Projects",
};
const accentOf = (projectId: string) => groupAccent({ key: `project:${projectId}` }).accent;
const titled = (title: string | null | undefined) => title || "Untitled";

/** Places for rows on their way, each the height of a row. */
function SkeletonRows() {
  return Array.from({ length: 5 }, (_, at) => (
    <li className="page-rail-item page-rail-skeleton-row" aria-hidden="true" key={at}>
      <div className="page-rail-skeleton nb-skeleton animate-skeleton-shimmer rounded-md" />
    </li>
  ));
}

function Filter({
  label,
  placeholder,
  value,
  onChange,
  action,
}: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  action?: React.ReactNode;
}) {
  return (
    <div className="page-rail-bar">
      <label className="page-rail-filter">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label={label}
          placeholder={placeholder ?? `${label}…`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {action}
    </div>
  );
}

/** The Project's Pages and sub-pages, the open Page marked. */
function TreeLevel({
  state,
  dispatch,
  project,
  pageId,
  tree,
  onOpenPage,
  onOpenProject,
  onCreate,
  creating,
}: Pick<
  PageRailProps,
  | "state"
  | "dispatch"
  | "pageId"
  | "tree"
  | "onOpenPage"
  | "onOpenProject"
  | "onCreate"
  | "creating"
> & { project: RailProject }) {
  const [query, setQuery] = useState("");
  // Each parent the person opened or folded here. The rest follow the open
  // Page (rail-tree.ts).
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const own = state.context === "project";
  const name = project.title || "Project";
  const { rows, total } = tree.pages
    ? railTreeRows(tree.pages, { folds, currentId: pageId, query })
    : { rows: [], total: 0 };
  const pages = (tree.pages ?? []) as readonly ProjectPageRow[];
  const tables = projectTables(pages, query);
  const listsTables = projectTables(pages).length > 0;
  return (
    <>
      <div className="page-rail-lead">
        <button
          type="button"
          className="page-rail-back"
          data-rail-first
          title="Show all Projects"
          onClick={() => dispatch({ type: "back" })}
        >
          <ChevronLeft size={13} aria-hidden="true" />
          <span>All Projects</span>
        </button>
        <a
          className="page-rail-item page-rail-project"
          data-accent={accentOf(project.project_id)}
          href={projectPath(project.project_id)}
          aria-current={own ? "page" : undefined}
          onClick={(event) => {
            if (!isPlainNavigation(event)) return;
            event.preventDefault();
            if (own) dispatch({ type: "current" });
            else onOpenProject(project.project_id);
          }}
        >
          <Boxes size={16} aria-hidden="true" />
          <span className="page-rail-name">{name}</span>
        </a>
      </div>
      <Filter
        label={listsTables ? "Filter Pages and tables" : "Filter Pages"}
        placeholder={
          tree.pages
            ? `Filter ${total} ${total === 1 ? "Page" : "Pages"}${listsTables ? " and tables" : ""}…`
            : "Filter Pages…"
        }
        value={query}
        onChange={setQuery}
        action={
          onCreate && (
            <button
              type="button"
              className="page-rail-add"
              aria-label={`New Page in ${name}`}
              title="New Page"
              disabled={creating}
              onClick={onCreate}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
          )
        }
      />
      <ul
        className="page-rail-list"
        aria-label={`Pages in ${name}`}
        aria-busy={!tree.pages && !tree.failed}
      >
        {rows.map(({ page, depth, parent, open }) => {
          const current = page.page_id === pageId;
          const title = titled(page.title);
          return (
            <li
              key={page.page_id}
              className={current ? "page-rail-item current" : "page-rail-item"}
              style={{ "--rail-depth": Math.min(depth, 6) } as import("react").CSSProperties}
            >
              {parent ? (
                <button
                  type="button"
                  className="page-rail-twist"
                  aria-expanded={open}
                  aria-label={`${open ? "Hide" : "Show"} the Pages in ${title}`}
                  onClick={() => setFolds((was) => new Map(was).set(page.page_id, !open))}
                >
                  {open ? (
                    <ChevronDown size={13} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} aria-hidden="true" />
                  )}
                </button>
              ) : (
                <span className="page-rail-twist" aria-hidden="true" />
              )}
              <a
                className="page-rail-link"
                href={pageLinkPath(page)}
                title={title}
                aria-current={current ? "page" : undefined}
                onClick={(event) => {
                  if (!isPlainNavigation(event)) return;
                  event.preventDefault();
                  if (current) dispatch({ type: "current" });
                  else void onOpenPage(page.page_id, { slug: pageTitleSlug(page.title) });
                }}
              >
                <FileText size={15} aria-hidden="true" />
                <span className="page-rail-name">{title}</span>
              </a>
            </li>
          );
        })}
        {!tree.pages && !tree.failed && <SkeletonRows />}
        {tables.length > 0 && (
          <li className="page-rail-group">
            <h3 id="page-rail-tables">Tables</h3>
            <ul aria-labelledby="page-rail-tables">
              {tables.map(({ page, table }) => (
                <li className="page-rail-item" key={`${page.page_id} ${table.table_id}`}>
                  <span className="page-rail-twist" aria-hidden="true" />
                  <a
                    className="page-rail-link"
                    href={tableLinkPath(page, table.table_id)}
                    title={`${tableTitle(table)}, in ${titled(page.title)}`}
                    onClick={(event) => {
                      if (!isPlainNavigation(event)) return;
                      event.preventDefault();
                      void onOpenPage(page.page_id, {
                        slug: pageTitleSlug(page.title),
                        item: { kind: "table", id: table.table_id },
                      });
                    }}
                  >
                    <TableIcon />
                    <span className="page-rail-name">{tableTitle(table)}</span>
                  </a>
                </li>
              ))}
            </ul>
          </li>
        )}
      </ul>
      {tree.failed ? (
        <p className="page-rail-empty" role="status">
          Couldn’t list the Pages in {name}.
        </p>
      ) : (
        tree.pages &&
        rows.length === 0 &&
        tables.length === 0 && (
          <p className="page-rail-empty" role="status">
            {query.trim() ? "No matching Pages or tables." : "No Pages yet."}
          </p>
        )
      )}
    </>
  );
}

/** The account's Projects, the open one marked, with the way home on top. */
function ProjectsLevel({
  dispatch,
  project,
  state,
  projects,
  onOpenProject,
  onHome,
  onTrash,
  onNewProject,
}: Pick<
  PageRailProps,
  "state" | "dispatch" | "projects" | "onOpenProject" | "onHome" | "onTrash" | "onNewProject"
> & { project: RailProject }) {
  const [query, setQuery] = useState("");
  // The open Project shows even before list_projects names it.
  const listed = projects.some((item) => item.project_id === project.project_id)
    ? projects
    : [project, ...projects];
  const text = query.trim().toLowerCase();
  const rows = text
    ? listed.filter((item) => titled(item.title).toLowerCase().includes(text))
    : listed;
  return (
    <>
      <div className="page-rail-home">
        <a
          className="page-rail-item"
          data-rail-first
          href="/"
          onClick={(event) => {
            if (!isPlainNavigation(event)) return;
            event.preventDefault();
            onHome();
          }}
        >
          <HomeIcon />
          <span className="page-rail-name">Home</span>
        </a>
      </div>
      <Filter
        label="Filter Projects"
        placeholder={`Filter ${listed.length} ${listed.length === 1 ? "Project" : "Projects"}…`}
        value={query}
        onChange={setQuery}
      />
      <ul className="page-rail-list" aria-label="Projects">
        {rows.map((item) => {
          const current = item.project_id === project.project_id;
          return (
            <li key={item.project_id}>
              <a
                className={
                  current
                    ? "page-rail-item page-rail-project-row current"
                    : "page-rail-item page-rail-project-row"
                }
                data-accent={accentOf(item.project_id)}
                href={projectPath(item.project_id)}
                title={titled(item.title)}
                aria-current={current ? "true" : undefined}
                onClick={(event) => {
                  if (!isPlainNavigation(event)) return;
                  event.preventDefault();
                  // The open Project's own content is on screen already.
                  if (current && state.context === "project") dispatch({ type: "current" });
                  else onOpenProject(item.project_id);
                }}
              >
                <Boxes size={16} aria-hidden="true" />
                <span className="page-rail-name">{titled(item.title)}</span>
              </a>
            </li>
          );
        })}
      </ul>
      {rows.length === 0 && (
        <p className="page-rail-empty" role="status">
          No matching Projects.
        </p>
      )}
      {(onNewProject || onTrash) && (
        <div className="page-rail-footer">
          {onNewProject && (
            <button type="button" className="page-rail-item" onClick={onNewProject}>
              <NewProjectIcon />
              <span className="page-rail-name">New Project</span>
            </button>
          )}
          {onTrash && (
            <button type="button" className="page-rail-item" onClick={onTrash}>
              <Trash2 size={16} aria-hidden="true" />
              <span className="page-rail-name">Trash</span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function PageRail(props: PageRailProps) {
  const { state, dispatch, project, outline } = props;
  const rail = useRef<HTMLElement | null>(null);
  const toggle = useRef<HTMLButtonElement | null>(null);
  // The back line leaves the screen when the level changes. Focus it held
  // goes to the new level's first control, after the commit that draws it.
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    rail.current?.querySelector<HTMLElement>("[data-rail-first]")?.focus({ preventScroll: true });
  }, [state.level]);
  const shown = !!project && railShown(state);
  const toggleShown = !!project && railToggleShown(state);
  // The rail leaves the screen when it is hidden, steps aside or loses its
  // room, and the toggle leaves with it where there is no room. Focus either
  // held goes to the toggle, or to the header's Go to field where the toggle
  // goes too. Read here, before the commit removes them; the effect of the
  // render that commits uses it.
  const active = document.activeElement;
  const leaving =
    (!shown && !!rail.current?.contains(active)) ||
    (!toggleShown && !!toggle.current && toggle.current === active);
  useLayoutEffect(() => {
    if (!leaving) return;
    (
      toggle.current ?? document.querySelector<HTMLElement>(".app-header .document-switcher")
    )?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, toggleShown]);
  if (!project || !toggleShown) return null;
  const send = (event: RailEvent) => {
    // Only an event that changes the level moves focus; one that leaves the
    // level as it is must not leave a claim for a later change.
    if (event.type === "back" || event.type === "current")
      refocus.current =
        railTransition(state, event).state.level !== state.level &&
        !!rail.current?.contains(document.activeElement);
    dispatch(event);
  };
  const name = project.title || "Project";
  const lists = LEVEL_NAMES[state.level];
  return (
    <>
      {shown && (
        <aside
          ref={rail}
          id={RAIL_ID}
          className="page-rail"
          data-level={state.level}
          data-accent={accentOf(project.project_id)}
          aria-label={
            state.level === "projects" ? "Projects" : state.level === "tree" ? name : "Outline"
          }
        >
          {state.level === "outline" ? (
            <>
              <div className="page-rail-lead">
                <button
                  type="button"
                  className="page-rail-back"
                  data-rail-first
                  title={`Show the Pages in ${name}`}
                  onClick={() => send({ type: "back" })}
                >
                  <ChevronLeft size={13} aria-hidden="true" />
                  <span>{name}</span>
                </button>
              </div>
              {outline}
            </>
          ) : state.level === "tree" ? (
            <TreeLevel key={project.project_id} {...props} dispatch={send} project={project} />
          ) : (
            <ProjectsLevel {...props} dispatch={send} project={project} />
          )}
        </aside>
      )}
      <button
        type="button"
        ref={toggle}
        className="page-rail-toggle"
        aria-label={`${shown ? "Hide" : "Show"} ${lists}`}
        title={`${shown ? "Hide" : "Show"} ${lists}`}
        aria-expanded={shown}
        aria-controls={shown ? RAIL_ID : undefined}
        onClick={() => dispatch({ type: "toggle" })}
      >
        <PanelIcon open={shown} />
      </button>
    </>
  );
}
