import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, FileText, Files, Plus, Search, Table2 } from "lucide-react";
import { isPlainNavigation, pageLinkPath, pageTitleSlug, tablePath } from "../shared/routes.ts";
import { projectTables, tablePlace, tableTitle } from "./project-tables.ts";
import { projectTree } from "./projects.ts";
import type { PageOpenHandler, ProjectPageRow, ProjectTreeRow } from "./ProjectView.tsx";

const QUICK_PAGE_LIMIT = 2;

/**
 * Quiet under-title disclosure line and indented tree popover for a Project's
 * Pages and the live tables on them, matching SubPages on a regular Page.
 */
export function ProjectPages({
  title,
  pages,
  onOpen,
  onOpenTable,
  onCreate,
  creating = false,
}: {
  title?: string;
  pages: ProjectPageRow[] | null;
  onOpen: PageOpenHandler;
  /** Opens a live table on its own page. */
  onOpenTable: (tableId: string) => void;
  onCreate?: () => void;
  creating?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const popoverId = useId();
  const containerRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    filterRef.current?.focus({ preventScroll: true });
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const label = `Pages in ${title || "Project"}`;

  if (pages === null) {
    return (
      <nav
        className="sub-pages-line project-pages"
        aria-label={label}
        aria-busy="true"
        ref={containerRef}
      >
        <span className="sub-pages-skeleton" aria-hidden="true" />
      </nav>
    );
  }

  const rows: ProjectTreeRow[] = projectTree(pages);

  if (rows.length === 0) {
    if (!onCreate) return null;
    return (
      <nav className="sub-pages-line project-pages" aria-label={label} ref={containerRef}>
        <button
          type="button"
          className="sub-pages-trigger project-pages-add"
          disabled={creating}
          onClick={() => onCreate()}
        >
          <Plus size={13} aria-hidden="true" />
          <span>New Page</span>
        </button>
      </nav>
    );
  }

  const inOrder = rows.map(({ page }) => page);
  const allTables = projectTables(inOrder);
  const tables = projectTables(inOrder, query);
  const pageCount = `${rows.length} ${rows.length === 1 ? "Page" : "Pages"}`;
  const countLabel = allTables.length
    ? `${pageCount}, ${allTables.length} ${allTables.length === 1 ? "table" : "tables"}`
    : pageCount;
  const topLevel = rows.filter((row) => row.depth === 0);
  const quickRows = (topLevel.length > 0 ? topLevel : rows).slice(0, QUICK_PAGE_LIMIT);
  const overflowCount = rows.length - quickRows.length;
  const trimmed = query.trim().toLowerCase();
  const filtered = trimmed
    ? rows.filter(({ page }) => (page.title || "Untitled").toLowerCase().includes(trimmed))
    : rows;

  return (
    <nav className="sub-pages-line project-pages" aria-label={label} ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className="sub-pages-trigger"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen((was) => !was)}
      >
        <Files size={13} aria-hidden="true" />
        <span>{countLabel}</span>
        <ChevronDown size={13} className="sub-pages-chevron" aria-hidden="true" />
      </button>
      {quickRows.length > 0 && (
        <span className="sub-pages-quick">
          {quickRows.map(({ page }) => (
            <a
              key={page.page_id}
              className="sub-pages-chip"
              href={pageLinkPath(page)}
              onClick={(event) => {
                if (!isPlainNavigation(event)) return;
                event.preventDefault();
                setOpen(false);
                void onOpen(page.page_id, { slug: pageTitleSlug(page.title) });
              }}
            >
              {page.title || "Untitled"}
            </a>
          ))}
          {overflowCount > 0 && (
            <button type="button" className="sub-pages-more" onClick={() => setOpen(true)}>
              +{overflowCount} more
            </button>
          )}
        </span>
      )}
      {open && (
        <div
          id={popoverId}
          className="sub-pages-popover"
          role="region"
          aria-label={`Pages list in ${title || "Project"}`}
        >
          {rows.length + allTables.length > 5 && (
            <label className="sub-pages-filter">
              <Search size={13} aria-hidden="true" />
              <input
                ref={filterRef}
                type="search"
                aria-label={allTables.length ? "Filter pages and tables" : "Filter pages"}
                placeholder={allTables.length ? "Filter pages and tables…" : "Filter pages…"}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          )}
          {filtered.length > 0 || tables.length > 0 ? (
            <ul className="sub-pages-list">
              {filtered.map(({ page, depth }) => {
                const indent = trimmed ? 0 : Math.min(depth, 4);
                return (
                  <li key={page.page_id}>
                    <a
                      className={
                        indent > 0 ? "sub-pages-item sub-pages-item-nested" : "sub-pages-item"
                      }
                      style={
                        indent > 0 ? ({ "--tree-depth": indent } as React.CSSProperties) : undefined
                      }
                      href={pageLinkPath(page)}
                      onClick={(event) => {
                        if (!isPlainNavigation(event)) return;
                        event.preventDefault();
                        setOpen(false);
                        void onOpen(page.page_id, { slug: pageTitleSlug(page.title) });
                      }}
                    >
                      <FileText size={14} aria-hidden="true" />
                      <span>{page.title || "Untitled"}</span>
                    </a>
                  </li>
                );
              })}
              {tables.map(({ table, pages: on }, at) => (
                <li key={table.table_id}>
                  {at === 0 && <h3 className="sub-pages-heading">Tables</h3>}
                  <a
                    className="sub-pages-item"
                    href={tablePath(table.table_id)}
                    onClick={(event) => {
                      if (!isPlainNavigation(event)) return;
                      event.preventDefault();
                      setOpen(false);
                      onOpenTable(table.table_id);
                    }}
                  >
                    <Table2 size={14} aria-hidden="true" />
                    <span>{tableTitle(table)}</span>
                    <small>{tablePlace(on)}</small>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="sub-pages-empty">
              {allTables.length ? "No matching pages or tables." : "No matching pages."}
            </p>
          )}
          {onCreate && (
            <div className="sub-pages-footer">
              <button
                type="button"
                className="sub-pages-create"
                disabled={creating}
                onClick={() => {
                  setOpen(false);
                  onCreate();
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>New Page</span>
              </button>
            </div>
          )}
        </div>
      )}
    </nav>
  );
}
