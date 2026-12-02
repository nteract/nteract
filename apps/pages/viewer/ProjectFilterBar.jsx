// @ts-check
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Plus, Search, X } from "lucide-react";
import { isPlainNavigation, projectPath } from "../shared/routes.mjs";
import { groupAccent } from "./library-groups.mjs";

/**
 * @typedef {{
 *   project_id: string;
 *   title?: string | null;
 *   description?: string | null;
 *   role?: string | null;
 *   synthetic?: boolean;
 * }} ProjectSummary
 */

/** Inline chit cap before collapsing the rest into the searchable Projects menu. */
export const PROJECT_INLINE_LIMIT = 5;
/** Inline chits shown beside the "All Projects" overflow menu. */
export const PROJECT_OVERFLOW_INLINE = 4;

/** Split `projects` into inline chits and overflow count. When the active
 * filter lies past the cap, promote it into the first slot so the active
 * selection stays visible in the bar.
 * @param {readonly ProjectSummary[] | null | undefined} projects
 * @param {string | null | undefined} selectedProjectId
 * @param {{ inlineLimit?: number; overflowInline?: number }} [options]
 * @returns {{ inline: ProjectSummary[]; overflow: number }} */
export function visibleProjects(
  projects,
  selectedProjectId,
  { inlineLimit = PROJECT_INLINE_LIMIT, overflowInline = PROJECT_OVERFLOW_INLINE } = {},
) {
  const list = projects ? [...projects] : [];
  if (list.length <= inlineLimit) return { inline: list, overflow: 0 };
  const top = list.slice(0, overflowInline);
  if (selectedProjectId && !top.some((project) => project.project_id === selectedProjectId)) {
    const active = list.find((project) => project.project_id === selectedProjectId);
    if (active) {
      const inline = [active, ...top.slice(0, Math.max(0, overflowInline - 1))];
      return { inline, overflow: list.length - inline.length };
    }
  }
  return { inline: top, overflow: list.length - top.length };
}

/** @param {string} projectId */
function accentOf(projectId) {
  return groupAccent({ key: `project:${projectId}` }).accent;
}

/** Sift-style Project filter bar: inline chits up to PROJECT_INLINE_LIMIT,
 * and top chits + a searchable popover menu past that threshold.
 * @param {{
 *   projects?: readonly ProjectSummary[] | null;
 *   selectedProjectId: string | null;
 *   unknownProject?: boolean;
 *   unavailable?: string | null;
 *   onSelect: (projectId: string | null) => void;
 *   onOpenProject?: (projectId: string) => void;
 *   onCreateProject?: () => void;
 * }} props */
export function ProjectFilterBar({
  projects,
  selectedProjectId,
  unknownProject = false,
  unavailable = null,
  onSelect,
  onOpenProject,
  onCreateProject,
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const rootRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const triggerRef = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const inputRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const noteId = useId();
  const popoverId = useId();
  const disabled = Boolean(unavailable);
  const list = projects ?? [];

  const { inline, overflow } = useMemo(
    () => visibleProjects(list, selectedProjectId),
    [list, selectedProjectId],
  );

  // Keep a filter that isn't in `projects` (unknown ID or newly created) visible as a chit.
  const chits = useMemo(() => {
    if (!selectedProjectId || list.some((project) => project.project_id === selectedProjectId)) {
      return inline;
    }
    return [
      {
        project_id: selectedProjectId,
        title: unknownProject ? "Unknown Project" : "Project",
        synthetic: true,
      },
      ...inline,
    ];
  }, [inline, list, selectedProjectId, unknownProject]);

  const matches = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((project) => (project.title || "Untitled").toLowerCase().includes(needle));
  }, [list, filter]);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    /** @param {PointerEvent} event */
    const onPointerDown = (event) => {
      if (!rootRef.current?.contains(/** @type {Node | null} */ (event.target))) {
        setOpen(false);
      }
    };
    /** @param {KeyboardEvent} event */
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  /** @param {string} projectId */
  const toggleProject = (projectId) => {
    if (disabled) return;
    onSelect(selectedProjectId === projectId ? null : projectId);
  };

  /** @param {string | null} projectId */
  const pickFromMenu = (projectId) => {
    setOpen(false);
    setFilter("");
    onSelect(projectId);
    triggerRef.current?.focus();
  };

  const togglePopover = () => {
    if (disabled) return;
    if (!open) setFilter("");
    setOpen((was) => !was);
  };

  return (
    <div className="project-filter-bar" ref={rootRef} role="region" aria-label="Projects">
      {unavailable && (
        <span id={noteId} className="sr-only">
          {unavailable}
        </span>
      )}
      {chits.map((project) => {
        const title = project.title || "Untitled";
        const active = selectedProjectId === project.project_id;
        return (
          <button
            key={project.project_id}
            type="button"
            className="project-chit"
            data-accent={accentOf(project.project_id)}
            aria-pressed={active}
            aria-disabled={disabled || undefined}
            aria-describedby={unavailable ? noteId : undefined}
            title={
              unavailable ?? (active ? `Clear Project filter: ${title}` : `Filter by ${title}`)
            }
            onClick={() => toggleProject(project.project_id)}
          >
            <span className="project-chit-dot" aria-hidden="true" />
            <span className="project-chit-label">{title}</span>
          </button>
        );
      })}
      {overflow > 0 ? (
        <div className="project-popover-anchor">
          <button
            ref={triggerRef}
            type="button"
            className="project-chit project-chit-more"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            aria-disabled={disabled || undefined}
            aria-describedby={unavailable ? noteId : undefined}
            title={unavailable ?? `Browse all ${list.length} Projects`}
            onClick={togglePopover}
          >
            <span>All Projects</span>
            <span className="project-chit-count">{list.length}</span>
            <ChevronDown size={14} className="project-chit-chevron" aria-hidden="true" />
          </button>
          {open && (
            <div
              id={popoverId}
              className="project-popover"
              role="dialog"
              aria-label="Filter by Project"
            >
              <div className="project-popover-search">
                <Search size={15} aria-hidden="true" />
                <input
                  ref={inputRef}
                  type="search"
                  aria-label="Filter Projects"
                  placeholder={`Filter ${list.length} Projects…`}
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
                {filter && (
                  <button
                    type="button"
                    className="icon-button project-popover-clear"
                    aria-label="Clear Project search"
                    onClick={() => {
                      setFilter("");
                      inputRef.current?.focus();
                    }}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="project-popover-list" role="group" aria-label="Projects">
                {selectedProjectId && !filter.trim() && (
                  <button
                    type="button"
                    className="project-popover-pick project-popover-all"
                    onClick={() => pickFromMenu(null)}
                  >
                    <span>All Projects</span>
                    <span className="project-popover-hint">Clear filter</span>
                  </button>
                )}
                {matches.map((project) => {
                  const title = project.title || "Untitled";
                  const active = selectedProjectId === project.project_id;
                  const href = projectPath(project.project_id);
                  return (
                    <div
                      key={project.project_id}
                      className="project-popover-row"
                      data-accent={accentOf(project.project_id)}
                    >
                      <button
                        type="button"
                        aria-pressed={active}
                        className="project-popover-pick"
                        onClick={() => pickFromMenu(active ? null : project.project_id)}
                      >
                        <span className="project-chit-dot" aria-hidden="true" />
                        <span className="project-popover-name">{title}</span>
                        {active && (
                          <Check size={14} className="project-popover-check" aria-hidden="true" />
                        )}
                      </button>
                      {onOpenProject && (
                        <a
                          href={href}
                          className="icon-button project-popover-open"
                          aria-label={`Open Project ${title}`}
                          title="Open Project overview"
                          onClick={(event) => {
                            if (!isPlainNavigation(event)) return;
                            event.preventDefault();
                            setOpen(false);
                            onOpenProject(project.project_id);
                          }}
                        >
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
              {matches.length === 0 && (
                <p className="muted project-popover-empty">No Projects match “{filter.trim()}”.</p>
              )}
              <div className="project-popover-footer">
                {onCreateProject ? (
                  <button
                    type="button"
                    className="subtle-button project-popover-create"
                    onClick={() => {
                      setOpen(false);
                      onCreateProject();
                    }}
                  >
                    <Plus size={15} aria-hidden="true" /> New Project
                  </button>
                ) : (
                  <span />
                )}
                <span className="project-popover-summary">
                  {matches.length} of {list.length}
                </span>
              </div>
            </div>
          )}
        </div>
      ) : (
        onCreateProject && (
          <button type="button" className="project-chit project-chit-new" onClick={onCreateProject}>
            <Plus size={14} aria-hidden="true" /> New Project
          </button>
        )
      )}
    </div>
  );
}
