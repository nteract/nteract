import "./shell-shared.ts";
import { matchingPages } from "./page-list.ts";
import {
  PAGES_PATH,
  PROJECTS_PATH,
  anchorFragment,
  pageLinkPath,
  pageTitleSlug,
  projectListingPath,
  projectPath,
  isPlainNavigation,
} from "../shared/routes.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Boxes, Check, ChevronLeft, FileText, Files, Plus, Search, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  goToExpandedTransition,
  goToGroupRows,
  goToResting,
  type GoToFacts,
  goToTitles,
  initialGoToExpanded,
  GO_TO_GROUP_ROWS,
  goToExpandedEffects,
  type GoToExpandedEffect,
  type GoToExpandedEvent,
  type GoToGroup,
} from "./go-to-results.ts";
import {
  goToActiveTransition,
  goToEnterAction,
  goToEnterRow,
  goToKeyMove,
  initialGoToActive,
} from "./go-to-active.ts";
import { GoToTextSearch, type GoToTextSearchOptions } from "./go-to-text-search.ts";
import type { RailEvent, RailState } from "./rail-machine.ts";
import { Store, useStore } from "./store.ts";
import {
  goToSheetEffects,
  goToSheetTransition,
  initialGoToSheet,
  type GoToSheetEffect,
  type GoToSheetEvent,
} from "./go-to-sheet.ts";

export type PickerPage = { page_id: string; title?: string | null; [key: string]: unknown };
export type PickerProject = { project_id: string; title?: string; [key: string]: unknown };
export type PagePickerProps = {
  open: boolean;
  pages: PickerPage[];
  loading?: boolean;
  /** No Page from the server is in `pages` yet: Go to's Recent waits. */
  waiting?: boolean;
  /** Over a Page in a Project, or a Project's own content: the Project's
   * Pages for Go to's empty field, from a listing of that Project. `pages`
   * is null while it loads; `own` says the open document is the Project's
   * content. */
  projectGroup?: {
    project_id: string;
    title?: string;
    own?: boolean;
    pages: readonly PickerPage[] | null;
    failed?: boolean;
  } | null;
  /** What Go to's empty field says about a Page row: when it was active and
   * where it lives (go-to-facts.ts). Without it rows end in nothing. */
  facts?: (page: PickerPage, now: number) => GoToFacts;
  currentId?: string | null;
  onClose: () => void;
  onOpen: (pageId: string, options?: { slug?: string | null; anchor?: string | null }) => unknown;
  onCreate: () => void;
  /** New Page with the title Go to's field holds. */
  onCreateNamed?: (title: string) => void;
  /** What Go to asks search_pages with, for "Text in other Pages". */
  search?: Pick<GoToTextSearchOptions, "call" | "principal"> & Partial<GoToTextSearchOptions>;
  onTrash?: () => void;
  onOpenIndex?: (kind: "pages" | "projects") => void;
  projects?: readonly PickerProject[];
  currentProjectId?: string | null;
  onOpenProject?: (projectId: string) => void;
  onCreateProject?: () => void;
  createProject?: PickerProject | null;
  onCreateInProject?: (projectId: string) => void;
  creating?: boolean;
  error?: string | null;
  /** Over an open Page this is Go to: `children` draws what belongs to that
   * Page (GoToPage.tsx), given what the search field holds. */
  goTo?: boolean;
  /** On a phone Go to is a bottom sheet, and it opens without the keyboard. */
  phone?: boolean;
  children?:
    | ((
        query: string,
        showMore: () => void,
        /** This Page's matches: how many show, and "Show all". */
        matches: {
          limit: number | null;
          expand: () => void;
          /** Where "nothing matches" goes: Go to's rows are a listbox, which
           * holds rows only. */
          status: HTMLElement | null;
        },
        /** The phone sheet's back line, drawn above the Page's outline. */
        lead: import("react").ReactNode,
      ) => import("react").ReactNode)
    | null
    | false;
  /** The rail's machine (rail-machine.ts) and the Project tree's order
   * (projects.ts), for the phone sheet's levels. They come with the editor,
   * which every open Page has loaded, so the picker's chunk and the editor's
   * share no chunk of their own. */
  rail?:
    | (Pick<
        typeof import("./rail-machine.ts"),
        "initialRail" | "railTransition" | "railHomeLevel"
      > &
        Pick<typeof import("./projects.ts"), "projectTree">)
    | null;
  /** The page actions, which the phone sheet shows in place of its search
   * when `children` calls `showMore`. `title` names the Page they act on. */
  more?: { title: string; render: () => import("react").ReactNode } | null;
};

/** What the text search's stores read as before the search exists. */
const NO_STORE = new Store<unknown>(null);

/** The id of Go to's list of rows, which its field controls. */
const GO_TO_ROWS = "go-to-rows";
/** What every row's id starts with. */
const GO_TO_ROW = "go-to-row-";

/** Go to's rows as the list its field controls; the Pages switcher's as they are. */
function Rows({ listbox, children }: { listbox: boolean; children: import("react").ReactNode }) {
  return listbox ? (
    <div className="go-to-rows" role="listbox" id={GO_TO_ROWS} aria-label="Go to">
      {children}
    </div>
  ) : (
    <>{children}</>
  );
}

/** Rows a loading group holds the place of. */
const SKELETON_ROWS = 3;

/** No facts: rows end in nothing. */
const NO_FACTS = (): GoToFacts => ({ at: null, age: "", where: "" });

/** Places for rows on their way, the height of a row, so nothing below moves
 * when they come. The shimmer is Skeleton's (`@/components/ui/skeleton`),
 * drawn here with its classes so the picker's chunk stays as it is. */
function SkeletonRows() {
  return Array.from({ length: SKELETON_ROWS }, (_, at) => (
    <div className="go-to-skeleton-row" aria-hidden="true" key={at}>
      <div className="go-to-skeleton nb-skeleton animate-skeleton-shimmer rounded-md" />
    </div>
  ));
}

/**
 * With Go to's field empty, the open Page's own rows come first, then its
 * Project's Pages (`projectGroup`, five until "Show all") with Open Project,
 * then Recent: the account's latest Pages outside that Project
 * (go-to-results.ts goToResting). Each shows from the first rows it has,
 * with placeholders until then. The full lists are the footer's All Pages
 * and All Projects.
 *
 * With text in Go to's field, the lists become three groups (go-to-results.ts):
 * Titles, the open Page's matches (`children`) and Text in other Pages
 * (go-to-text-search.ts), each three rows until "Show all", then New Page
 * with the text as its title. The footer shows only while the field is empty.
 *
 * `createProject` (`{ project_id, title }`), when the current Page is in a
 * Project this account owns or edits, makes New Page ask for the place: the
 * Project, which calls `onCreateInProject(project_id)`, or "Without a
 * project" (`onCreate`). Without it New Page calls `onCreate` at once.
 * `loading` says the Pages are still on their way: rather than none, or,
 * while rows this tab remembered show, rather than all of them.
 */
export function PagePicker({
  open,
  pages,
  loading = false,
  waiting = false,
  projectGroup = null,
  facts = NO_FACTS,
  currentId,
  onClose,
  onOpen,
  onCreate,
  onCreateNamed,
  search,
  onTrash,
  onOpenIndex,
  projects = [],
  currentProjectId,
  onOpenProject,
  onCreateProject,
  createProject,
  onCreateInProject,
  creating,
  error,
  goTo = false,
  phone = false,
  children,
  rail = null,
  more,
}: PagePickerProps) {
  const title = goTo ? "Go to" : "Pages";
  const dialog: import("react").RefObject<HTMLDialogElement | null> = useRef(null);
  // Where the press under way began, so a click that ends on the dialog can
  // tell a press outside the panel from a drag out of it.
  const pressedOn = useRef<EventTarget | null>(null);
  const [query, setQuery] = useState("");
  // The phone sheet's view (go-to-sheet.ts). Its focus effects wait for the
  // commit that draws the view they focus in.
  const [sheetState, setSheetState] = useState(initialGoToSheet);
  const sheetEffects: import("react").RefObject<GoToSheetEffect[]> = useRef([]);
  const send = (event: GoToSheetEvent) => {
    const next = goToSheetTransition(sheetState, event);
    sheetEffects.current = goToSheetEffects(sheetState, next, event);
    if (next !== sheetState) setSheetState(next);
  };
  useLayoutEffect(() => {
    for (const effect of sheetEffects.current.splice(0))
      dialog.current
        ?.querySelector<HTMLElement>(
          effect === "focusBack" ? ".picker-more-back" : ".go-to-more-button",
        )
        ?.focus({ preventScroll: true });
  }, [sheetState]);
  // The phone sheet's level, over a document in a Project: the rail's levels
  // (rail-machine.ts), one at a time, where a phone has no rail. The sheet
  // always shows, so the machine's room and choice stay as they start.
  const [levelState, setLevelState] = useState<RailState | null>(null);
  const levels = rail ? (levelState ?? rail.initialRail({ room: "beside" })) : null;
  const sendLevel = (event: RailEvent) => {
    if (rail)
      setLevelState(
        (state) => rail.railTransition(state ?? rail.initialRail({ room: "beside" }), event).state,
      );
  };
  const levelContext = !projectGroup ? "none" : projectGroup.own ? "project" : "page";
  const levelKey = projectGroup ? (currentId ?? projectGroup.project_id) : null;
  useLayoutEffect(() => {
    sendLevel({ type: "located", context: levelContext, key: levelKey });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rail, levelContext, levelKey]);
  const projectName = projectGroup?.title || "Project";
  // The level the sheet shows, or null where it has none: a wide window, or
  // a Page in no Project.
  const level =
    goTo && phone && projectGroup && levels && levels.context !== "none" ? levels.level : null;
  const atHome = !level || !rail || !levels || level === rail.railHomeLevel(levels.context);
  // A level change removes the row that was tapped. Focus it held goes to
  // the close button, which raises no keyboard.
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element?.open && !element.contains(document.activeElement))
      element.querySelector<HTMLElement>(".picker-close")?.focus({ preventScroll: true });
  }, [level]);
  // Whether New Page shows its places (below). Focus follows them in.
  const [placing, setPlacing] = useState(false);
  useLayoutEffect(() => {
    if (placing)
      dialog.current?.querySelector<HTMLElement>(".picker-create-choices button")?.focus();
  }, [placing]);
  // Before paint: closing returns focus to the opener, and whatever the
  // closing action opens next (GoToPage.tsx) takes focus after that.
  // The clock the empty field's ages are read against: the moment Go to opened.
  const [now, setNow] = useState(() => Date.now());
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      setQuery("");
      setNow(Date.now());
      setActiveRow((state) => goToActiveTransition(state, { type: "reset" }));
      setExpanded((state) => goToExpandedTransition(state, { type: "opened" }));
      setSheetState((state) => goToSheetTransition(state, { type: "opened" }));
      // The sheet opens on the open document's own level.
      sendLevel({ type: "current" });
      // Opening a dialog focuses its first control, or the one marked
      // autofocus. On the sheet that is the close button, which raises no
      // keyboard; the field comes before it in the tab order.
      element.querySelector(".picker-close")?.toggleAttribute("autofocus", phone);
      setPlacing(false);
      element.showModal();
      if (!phone) element.querySelector("input")?.focus();
    } else if (!open && element.open) {
      element.close();
      setSheetState((state) => goToSheetTransition(state, { type: "closed" }));
    }
  }, [open, phone]);

  const matches: PickerPage[] = matchingPages(pages, query);
  // With text in Go to's field: which groups show all their rows.
  const typing = goTo && query.trim() !== "";
  const [expanded, setExpanded] = useState(initialGoToExpanded);
  const shows = (group: GoToGroup) => expanded.query === query && expanded.groups.includes(group);
  // "Show all" leaves the screen when its group expands. The focus it held
  // waits for the commit that draws the rows it revealed.
  const expandedEffects: import("react").RefObject<GoToExpandedEffect[]> = useRef([]);
  const expand = (group: GoToGroup) => () => {
    const event: GoToExpandedEvent = { type: "expand", query, group };
    const next = goToExpandedTransition(expanded, event);
    expandedEffects.current = goToExpandedEffects(expanded, next, event);
    if (next !== expanded) setExpanded(next);
  };
  // The arrow keys' row (go-to-active.ts). Focus stays in the field; the
  // rows are read from the dialog, in the order they show, so the open
  // Page's own rows (GoToPage.tsx) take part.
  const [activeRow, setActiveRow] = useState(initialGoToActive);
  const rowIds = () =>
    [...(dialog.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
      // A disabled row, or one in a group that is inert while its results
      // are old, is not a row the keys can reach.
      .filter((row) => !(row as HTMLButtonElement).disabled && !row.closest("[inert]"))
      .map((row) => row.id);
  /** The pointer moved onto a row, or focus did: that row is the active one,
   * so one row at most looks chosen. */
  const activate = (target: EventTarget | null) => {
    if (!goTo) return;
    const option = (target as Element | null)?.closest?.('[role="option"]');
    if (!option || option.id === activeRow.active) return;
    const rows = rowIds();
    setActiveRow((state) => goToActiveTransition(state, { type: "activate", id: option.id, rows }));
  };
  // Where the open Page's rows put "nothing matches" (GoToPage.tsx).
  const [status, setStatus] = useState<HTMLElement | null>(null);
  /** A row of the list: what the field's arrow keys move through. */
  const row = (key: string) =>
    goTo ? ({ role: "option", id: `${GO_TO_ROW}${key}` } as const) : {};
  // After every draw: a row that left the screen is active no longer, and
  // each row says whether it is the active one.
  useLayoutEffect(() => {
    if (!goTo) return;
    const rows = rowIds();
    const next = goToActiveTransition(activeRow, { type: "rows", rows });
    if (next !== activeRow) setActiveRow(next);
    for (const option of dialog.current?.querySelectorAll('[role="option"]') ?? [])
      option.setAttribute("aria-selected", String(option.id === activeRow.active));
  });
  useLayoutEffect(() => {
    if (activeRow.active)
      document.getElementById(activeRow.active)?.scrollIntoView?.({ block: "nearest" });
  }, [activeRow.active]);
  useLayoutEffect(() => {
    for (const effect of expandedEffects.current.splice(0)) {
      const revealed = dialog.current?.querySelectorAll<HTMLElement>(
        `[data-go-to-group="${effect.group}"] a.picker-page`,
      )[effect.index];
      if (!revealed) continue;
      // From the field, Show all was the active row: the row it revealed is
      // active next, and focus stays in the field.
      if (goTo && document.activeElement === dialog.current?.querySelector("input")) {
        const rows = rowIds();
        setActiveRow((state) =>
          goToActiveTransition(state, { type: "activate", id: revealed.id, rows }),
        );
      } else revealed.focus();
    }
  }, [expanded]);
  const searches = goTo && !!search;
  // `search` is read once: its `call` is the viewer's own, and the account
  // reaches the search through `bind`.
  const textSearch = useMemo(
    () => (searches && search ? new GoToTextSearch(search) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [searches],
  );
  const principal = search?.principal;
  useEffect(() => (open ? textSearch?.connect() : undefined), [open, textSearch]);
  useEffect(() => {
    textSearch?.bind(principal);
  }, [textSearch, principal]);
  useEffect(() => {
    if (open) textSearch?.typed(query);
  }, [textSearch, query, open]);
  useStore(textSearch?.loader.store ?? NO_STORE);
  useStore(textSearch?.loader.search?.store ?? NO_STORE);

  const matchedProjects: PickerProject[] = matchingPages(projects, query);

  const indexLinks: Array<{
    kind: "pages" | "projects";
    href: string;
    label: string;
    Icon: import("lucide-react").LucideIcon;
  }> = [
    { kind: "pages", href: PAGES_PATH, label: "All Pages", Icon: Files },
    { kind: "projects", href: PROJECTS_PATH, label: "All Projects", Icon: Boxes },
  ];
  // On a wide window Go to's field covers the header's (go-to.css), so the
  // header's field looks like the one being typed in. The dialog tells the
  // stylesheet where that field is.
  const overField = goTo && !phone;
  useLayoutEffect(() => {
    if (!open || !overField) return;
    const place = () => {
      const field = document.querySelector(".app-header .document-switcher");
      const rect = field?.getBoundingClientRect();
      const style = dialog.current?.style;
      if (!rect?.width || !style) return;
      style.setProperty("--go-to-field-left", `${rect.left}px`);
      style.setProperty("--go-to-field-top", `${rect.top}px`);
      style.setProperty("--go-to-field-width", `${rect.width}px`);
      style.setProperty("--go-to-field-height", `${rect.height}px`);
    };
    place();
    window.addEventListener("resize", place);
    // The header's field also moves when the header's own content changes
    // size, with the window as it was.
    const header = document.querySelector(".app-header");
    const observer =
      header && typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    if (header) {
      observer?.observe(header);
      for (const part of header.querySelectorAll(".document-switcher, .brand, .header-actions"))
        observer?.observe(part);
    }
    return () => {
      window.removeEventListener("resize", place);
      observer?.disconnect();
    };
  }, [open, overField]);
  // Over an open Page, the ways out of it sit in a footer under the lists:
  // New Page, the indexes and Trash.
  const footer = goTo;
  // The phone sheet has no title row: its field is the first row, with the
  // close button beside it.
  const sheet = goTo && phone;
  const showingMore = sheet && !!more && sheetState.view === "more";
  const index = onOpenIndex && (
    <nav className="picker-index" aria-label="Browse">
      {indexLinks.map(({ kind, href, label, Icon }) => (
        <a
          key={kind}
          href={href}
          onClick={(event) => {
            if (!isPlainNavigation(event)) return;
            event.preventDefault();
            onClose();
            onOpenIndex(kind);
          }}
        >
          <Icon size={16} aria-hidden="true" />
          {label}
        </a>
      ))}
    </nav>
  );
  const quiet = footer ? ("ghost" as const) : undefined;
  // One New Page. When the open Page is in a Project there is a choice of
  // where it lands, and the button gives way to the two places.
  const create =
    createProject && onCreateInProject ? (
      placing ? (
        <div className="picker-create-choices" role="group" aria-label="New Page in">
          <span className="picker-create-label">New Page in</span>
          <Button
            type="button"
            variant={quiet ?? "outline"}
            className="picker-create"
            disabled={creating}
            aria-label={`New Page in ${createProject.title || "Project"}`}
            onClick={() => onCreateInProject(createProject.project_id)}
          >
            <span className="picker-create-where">{createProject.title || "Project"}</span>
          </Button>
          <Button
            type="button"
            variant={quiet ?? "outline"}
            className="picker-create"
            disabled={creating}
            aria-label="New Page without a project"
            onClick={onCreate}
          >
            <span className="picker-create-where">Without a project</span>
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          variant={quiet}
          className="picker-create"
          disabled={creating}
          aria-expanded={false}
          onClick={() => setPlacing(true)}
        >
          <Plus size={18} aria-hidden="true" /> New Page
        </Button>
      )
    ) : (
      <Button
        type="button"
        variant={quiet}
        className="picker-create"
        disabled={creating}
        onClick={onCreate}
      >
        <Plus size={18} aria-hidden="true" /> New Page
      </Button>
    );
  const trash = onTrash && (
    <Button
      type="button"
      variant="ghost"
      className="picker-trash"
      aria-label="Trash"
      title={footer ? "Trash" : undefined}
      onClick={() => {
        onClose();
        onTrash();
      }}
    >
      <Trash2 size={16} aria-hidden="true" /> <span>Trash</span>
    </Button>
  );
  const close = (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="picker-close h-9 w-9 shrink-0 text-muted-foreground hover:text-foreground max-sm:h-11 max-sm:w-11"
      aria-label={`Close ${title}`}
      onClick={onClose}
    >
      <X size={20} aria-hidden="true" />
    </Button>
  );
  /** `detail` is the short fact at the row's end; the open Page's row has
   * its check there instead. `depth` indents a sub-page in the sheet's tree,
   * where the open Page's row returns the sheet to its outline. */
  const pageLink = (page: PickerPage, detail?: string, depth?: number) => (
    <a
      className="picker-page"
      href={pageLinkPath(page)}
      key={page.page_id}
      {...row(`page-${page.page_id}`)}
      aria-current={page.page_id === currentId ? "page" : undefined}
      style={
        depth
          ? ({ "--go-to-depth": Math.min(depth, 6) } as import("react").CSSProperties)
          : undefined
      }
      onClick={(event) => {
        if (!isPlainNavigation(event)) return;
        event.preventDefault();
        if (depth !== undefined && page.page_id === currentId)
          return sendLevel({ type: "current" });
        onClose();
        void onOpen(page.page_id, { slug: pageTitleSlug(page.title) });
      }}
    >
      <FileText size={18} aria-hidden="true" />
      <span>{page.title || "Untitled"}</span>
      {page.page_id === currentId ? (
        <Check className="go-to-check" size={16} aria-hidden="true" />
      ) : (
        detail && <span className="menu-detail">{detail}</span>
      )}
    </a>
  );
  /**
   * `detail` says what the row is where Pages and Projects share a list. A
   * Project's row leads to its listing, which the shell follows once the
   * sheet has closed. Over the Project's own content its row returns the
   * sheet to that Project's Pages. `content` is the row over a Project's
   * Pages that opens the Project's own content instead.
   */
  const projectLink = (project: PickerProject, detail?: string, content = false) => (
    <a
      className="picker-page"
      href={content ? projectPath(project.project_id) : projectListingPath(project.project_id)}
      key={project.project_id}
      {...row(`project-${project.project_id}`)}
      aria-current={
        project.project_id === (currentProjectId ?? (level && projectGroup?.project_id))
          ? "page"
          : undefined
      }
      onClick={(event) => {
        if (!isPlainNavigation(event)) return;
        if (level && projectGroup?.own && project.project_id === projectGroup.project_id) {
          event.preventDefault();
          return sendLevel({ type: "current" });
        }
        onClose();
        if (!content) return;
        event.preventDefault();
        onOpenProject?.(project.project_id);
      }}
    >
      <Boxes size={18} aria-hidden="true" />
      <span>{project.title || "Untitled"}</span>
      {detail && <span className="menu-detail">{detail}</span>}
    </a>
  );
  const showAll = (group: GoToGroup, label: string) => (
    <button
      type="button"
      className="go-to-show-all"
      {...row(`show-${group}`)}
      onClick={expand(group)}
    >
      {label}
    </button>
  );
  const thisPage = (limit: number | null, lead: import("react").ReactNode = null) =>
    children &&
    children(query, () => send({ type: "more" }), { limit, expand: expand("page"), status }, lead);
  const name = query.trim();
  const titles = goToGroupRows(
    typing ? goToTitles(pages, onOpenProject ? projects : [], query) : [],
    shows("titles"),
  );
  const text = typing ? textSearch?.view(currentId, query) : undefined;
  const textRows = goToGroupRows(text?.results ?? [], shows("text"));
  const segments = textSearch?.loader.module?.snippetSegments;
  const results = (
    <>
      <Rows listbox>
        {titles.total > 0 && (
          <nav
            className="picker-list go-to-group"
            role="group"
            aria-label="Titles"
            data-go-to-group="titles"
          >
            <h3 className="picker-section" role="presentation">
              Titles <span className="go-to-count">{titles.total}</span>
            </h3>
            {titles.rows.map((row) =>
              row.kind === "page" ? pageLink(row.page) : projectLink(row.project, "Project"),
            )}
            {titles.hidden > 0 && showAll("titles", `Show all ${titles.total} titles`)}
          </nav>
        )}
        {thisPage(shows("page") ? null : GO_TO_GROUP_ROWS)}
        {textRows.total > 0 && segments && (
          <nav
            className="picker-list go-to-group"
            role="group"
            aria-label="Text in other Pages"
            aria-busy={text?.stale}
            // Rows that answer older text than the field holds stay in place,
            // dimmed, and take no click or key until the answer catches up.
            inert={text?.stale}
            data-go-to-group="text"
          >
            <h3 className="picker-section" role="presentation">
              Text in other Pages <span className="go-to-count">{textRows.total}</span>
            </h3>
            {textRows.rows.map((result) => {
              const [section] = result.sections;
              return (
                <a
                  className="picker-page go-to-match"
                  key={result.page_id}
                  {...row(`text-${result.page_id}`)}
                  href={`${pageLinkPath(result)}${anchorFragment(section.anchor)}`}
                  onClick={(event) => {
                    if (text?.stale) return event.preventDefault();
                    if (!isPlainNavigation(event)) return;
                    event.preventDefault();
                    onClose();
                    void onOpen(result.page_id, {
                      slug: pageTitleSlug(result.title),
                      anchor: section.anchor,
                    });
                  }}
                >
                  <span className="go-to-match-heading">{result.title || "Untitled"}</span>
                  <span className="go-to-match-snippet">
                    {segments(section.snippet).map((segment, at) =>
                      segment.marked ? <mark key={at}>{segment.text}</mark> : segment.text,
                    )}
                  </span>
                </a>
              );
            })}
            {textRows.hidden > 0 && showAll("text", `Show all ${textRows.total} Pages`)}
          </nav>
        )}
        {onCreateNamed && (
          <div className="go-to-group go-to-create">
            <button
              type="button"
              className="picker-page"
              {...row("create")}
              disabled={creating}
              onClick={() => onCreateNamed(name)}
            >
              <Plus size={18} aria-hidden="true" />
              <span>{`New Page “${name}”`}</span>
              <span className="menu-detail">Without a project</span>
            </button>
          </div>
        )}
      </Rows>
      <div ref={setStatus} />
      {loading && (
        <p className="muted picker-loading" role="status">
          Loading titles…
        </p>
      )}
      {error && (
        <p className="error picker-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
  const field = (
    <label className="picker-search">
      <Search size={18} aria-hidden="true" />
      <input
        aria-label={goTo ? "Search this Page and your Pages" : "Search Pages"}
        placeholder={goTo ? "Go to or search" : "Search pages"}
        value={query}
        {...(goTo && {
          role: "combobox",
          "aria-expanded": true,
          "aria-controls": GO_TO_ROWS,
          "aria-autocomplete": "list",
          "aria-activedescendant": activeRow.active ?? undefined,
        })}
        onChange={(event) => {
          const text = event.target.value;
          setQuery(text);
          setActiveRow((state) => goToActiveTransition(state, { type: "reset" }));
          setExpanded((state) => goToExpandedTransition(state, { type: "typed", query: text }));
        }}
        onKeyDown={(event) => {
          // An IME's own keys. Safari reports the Enter that commits a
          // composition as not composing, with keyCode 229.
          if (!goTo || event.nativeEvent.isComposing || event.keyCode === 229) return;
          const rows = rowIds();
          const to = goToKeyMove(event.key, event);
          if (to) {
            event.preventDefault();
            setActiveRow((state) => goToActiveTransition(state, { type: "move", to, rows }));
          } else if (event.key === "Enter") {
            // New Page “text” is an action, not a result.
            const results = typing ? rows.filter((id) => id !== `${GO_TO_ROW}create`) : [];
            const target = document.getElementById(goToEnterRow(activeRow, rows, results) ?? "");
            if (!target) return;
            const link = target.tagName === "A";
            const action = goToEnterAction(event, link);
            if (!action) return;
            event.preventDefault();
            if (action === "tab")
              window.open((target as HTMLAnchorElement).href, "_blank", "noopener");
            else target.click();
          }
        }}
        autoFocus={!phone}
      />
    </label>
  );
  // The Pages switcher's list: no Pages, or more on their way.
  const pagesStatus = !matches.length ? (
    <p className="muted" role={loading ? "status" : undefined}>
      {loading ? "Loading…" : query ? "No matching pages." : "No pages yet."}
    </p>
  ) : (
    loading && (
      <p className="muted picker-loading" role="status">
        Loading every Page…
      </p>
    )
  );
  // The empty field's groups in Go to: a few rows each, whatever the account
  // holds.
  const projectExpanded = shows("project");
  const restingRows = useMemo(
    () =>
      goTo && !typing
        ? goToResting({
            pages,
            project: projectGroup,
            currentId,
            expanded: projectExpanded,
            facts,
            now,
          })
        : null,
    [goTo, typing, pages, projectGroup, currentId, projectExpanded, facts, now],
  );
  const projectHeading = projectGroup?.own ? `Pages in ${projectName}` : `In ${projectName}`;
  const inProject = restingRows?.project;
  const projectRows = projectGroup && inProject && (
    <nav
      className="picker-list go-to-group go-to-resting"
      role="group"
      aria-label={projectHeading}
      aria-busy={projectGroup.pages === null && !projectGroup.failed}
      data-go-to-group="project"
    >
      <div className="picker-section-heading" role="presentation">
        <h3 className="picker-section" role="presentation">
          {projectHeading}
          {projectGroup.own && projectGroup.pages && (
            <span className="go-to-count">{inProject.total}</span>
          )}
        </h3>
        {!projectGroup.own && onOpenProject && (
          <a
            className="go-to-open-project"
            href={projectPath(projectGroup.project_id)}
            {...row("open-project")}
            aria-label={`Open Project ${projectName}`}
            onClick={(event) => {
              if (!isPlainNavigation(event)) return;
              event.preventDefault();
              onClose();
              onOpenProject(projectGroup.project_id);
            }}
          >
            Open Project
          </a>
        )}
      </div>
      {inProject.rows.map(({ page, detail }) => pageLink(page, detail))}
      {projectGroup.pages === null && !projectGroup.failed && <SkeletonRows />}
      {inProject.hidden > 0 && showAll("project", `Show all ${inProject.total} Pages`)}
    </nav>
  );
  const recent = restingRows?.recent ?? [];
  const recentRows = goTo && (recent.length > 0 || waiting) && (
    <nav
      className="picker-list go-to-group go-to-resting"
      role="group"
      aria-label="Recent"
      aria-busy={waiting}
      data-go-to-group="recent"
    >
      <h3 className="picker-section" role="presentation">
        Recent
      </h3>
      {recent.map(({ page, detail }) => pageLink(page, detail))}
      {!recent.length && <SkeletonRows />}
    </nav>
  );
  const backLine = level && level !== "projects" && (
    <button
      type="button"
      className="picker-page go-to-level-back"
      {...row("level-back")}
      onClick={() => sendLevel({ type: "back" })}
    >
      <ChevronLeft size={18} aria-hidden="true" />
      <span>{level === "outline" ? projectName : "All Projects"}</span>
    </button>
  );
  // The Project's Pages and sub-pages in the Project's order, the open Page
  // checked. Its row returns to the outline; another opens that Page.
  const treeRows = !typing && level === "tree" && projectGroup && (
    <nav
      className="picker-list go-to-group go-to-resting go-to-tree"
      role="group"
      aria-label={`Pages in ${projectName}`}
      aria-busy={projectGroup.pages === null && !projectGroup.failed}
      data-go-to-group="tree"
    >
      {!projectGroup.own && onOpenProject && projectLink(projectGroup, undefined, true)}
      <h3 className="picker-section" role="presentation">
        Pages
        {projectGroup.pages && <span className="go-to-count">{projectGroup.pages.length}</span>}
      </h3>
      {rail
        ?.projectTree(projectGroup.pages ?? [])
        .map(({ page, depth }) => pageLink(page, undefined, depth))}
      {projectGroup.pages === null && !projectGroup.failed && <SkeletonRows />}
    </nav>
  );
  const projectsLevel = level === "projects" && projectGroup && (
    <nav
      className="picker-list go-to-group go-to-resting"
      role="group"
      aria-label="Projects"
      data-go-to-group="projects"
    >
      <h3 className="picker-section" role="presentation">
        Projects
      </h3>
      {(projects.some((project) => project.project_id === projectGroup.project_id)
        ? projects
        : [projectGroup, ...projects]
      ).map((project) => projectLink(project))}
    </nav>
  );
  // Hundreds of rows in the Pages switcher: built only when they show.
  const resting = typing ? null : (
    <>
      {goTo && error && (
        <p className="error picker-error" role="alert">
          {error}
        </p>
      )}
      <Rows listbox={goTo}>
        {atHome ? thisPage(null, backLine) : backLine}
        {!footer && create}
        {!goTo && error && (
          <p className="error picker-error" role="alert">
            {error}
          </p>
        )}
        {level ? treeRows : projectRows}
        {projectsLevel}
        {atHome && recentRows}
        {!goTo && (
          <nav className="picker-list" aria-label="Pages" aria-busy={loading}>
            {matches.map((page) => pageLink(page))}
            {pagesStatus}
          </nav>
        )}
        {!goTo && onOpenProject && (projects.length > 0 || onCreateProject) && (
          <nav className="picker-list picker-projects" aria-label="Projects">
            <div className="picker-section-heading">
              <h3 className="picker-section">Projects</h3>
              {onCreateProject && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="picker-new-project h-8 px-2"
                  onClick={() => {
                    onClose();
                    onCreateProject();
                  }}
                >
                  <Plus size={16} aria-hidden="true" /> New Project
                </Button>
              )}
            </div>
            {matchedProjects.map((project) => projectLink(project))}
          </nav>
        )}
      </Rows>
      {projectGroup?.failed && goTo && (
        <p className="muted go-to-none" role="status">
          Couldn’t list the Pages in {projectName}.
        </p>
      )}
      {!footer && trash}
      {footer && (
        <div className="picker-footer">
          {create}
          {index}
          {trash}
        </div>
      )}
    </>
  );
  const list = (
    <>
      {!footer && index}
      {sheet ? (
        <div className="picker-field-row">
          {field}
          {close}
        </div>
      ) : (
        field
      )}
      {typing ? results : resting}
    </>
  );
  return (
    <dialog
      ref={dialog}
      className={
        phone
          ? "page-picker page-picker-sheet"
          : goTo
            ? "page-picker page-picker-go-to"
            : "page-picker"
      }
      aria-labelledby="page-picker-title"
      onClose={() => {
        // Every way of closing ends here, Escape and the system's Back
        // included, which close the dialog before `open` changes.
        setSheetState((state) => goToSheetTransition(state, { type: "closed" }));
        if (!dialog.current?.open) onClose();
        // Closing returns focus to the opener. The phone bar's Go to button
        // is gone by then: opening the sheet blurred the editor, and the bar
        // leaves with the editor's focus. So focus is still in the closed
        // sheet, or nowhere, and goes to the header's switcher, which opens
        // the same sheet.
        const active = document.activeElement;
        if (phone && (!active || active === document.body || dialog.current?.contains(active)))
          document
            .querySelector<HTMLElement>(".app-header .document-switcher")
            ?.focus({ preventScroll: true });
      }}
      // A press outside the panel closes Go to. A press that began inside,
      // such as a selection dragged out of the field, does not: its click
      // lands on the dialog too.
      onPointerDown={(event) => {
        pressedOn.current = event.target;
      }}
      onClick={(event) => {
        const began = pressedOn.current;
        pressedOn.current = null;
        if (event.target === dialog.current && (!began || began === dialog.current)) onClose();
      }}
    >
      <div
        className="picker-content"
        onPointerMove={(event) => activate(event.target)}
        onFocus={(event) => activate(event.target)}
      >
        {sheet ? (
          <h2 id="page-picker-title" className="sr-only">
            {title}
          </h2>
        ) : (
          <div className="picker-heading">
            <h2 id="page-picker-title">{title}</h2>
            {close}
          </div>
        )}
        {showingMore ? (
          <>
            <div className="picker-more-heading">
              <Button
                type="button"
                variant="ghost"
                className="picker-more-back"
                aria-label={`Back to ${title}`}
                onClick={() => send({ type: "back" })}
              >
                <ChevronLeft size={18} aria-hidden="true" /> {title}
              </Button>
              <h3>{more.title}</h3>
              {close}
            </div>
            {more.render()}
          </>
        ) : (
          list
        )}
      </div>
    </dialog>
  );
}
