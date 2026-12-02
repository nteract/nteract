// @ts-check
import { useEffect, useState } from "react";
import { ListingFooter, useConnected } from "./IndexViews.jsx";
import { Listing, listingView, PAGES_PER_REQUEST } from "./listing.mjs";
import { useStore } from "./store.mjs";
import { Boxes, FileText, Plus } from "lucide-react";
import { pageLinkPath, pageTitleSlug, projectPath, isPlainNavigation } from "../shared/routes.mjs";
import { projectTree } from "./projects.mjs";

/**
 * @typedef {{ page_id: string; title?: string; [key: string]: unknown }} ProjectPageRow
 * @typedef {{ page: ProjectPageRow; depth: number }} ProjectTreeRow
 * @typedef {(pageId: string, options?: { slug?: string | null }) => unknown} PageOpenHandler
 * @typedef {
 *   | { kind: "project"; project_id: string; title?: string }
 *   | { kind?: "page"; page_id: string; title?: string }
 * } BreadcrumbItem
 * @typedef {(name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>} ProjectToolCaller
 */

/** @param {{ rows: ProjectTreeRow[]; onOpen: PageOpenHandler }} props */
function PageRows({ rows, onOpen }) {
  return rows.map(({ page, depth }) => (
    <li
      className="page-row"
      key={page.page_id}
      style={{ paddingInlineStart: `${0.5 + depth * 1.25}rem` }}
    >
      <a
        className="page-card"
        href={pageLinkPath(page)}
        onClick={(event) => {
          if (!isPlainNavigation(event)) return;
          event.preventDefault();
          void onOpen(page.page_id, { slug: pageTitleSlug(page.title) });
        }}
      >
        <FileText size={19} aria-hidden="true" />
        <span className="page-card-title">{page.title || "Untitled"}</span>
      </a>
    </li>
  ));
}

/** Under a Project's content: its Pages and an
 * inline "+ New Page" row that adds one at the top level. For the Project's
 * owner and editors; the caller decides. `pages` are the Project's listed Pages.
 * @param {{
 *   title?: string;
 *   pages: ProjectPageRow[];
 *   onOpen: PageOpenHandler;
 *   onCreate?: () => void;
 *   creating?: boolean;
 * }} props */
export function ProjectPages({ title, pages, onOpen, onCreate, creating = false }) {
  /** @type {ProjectTreeRow[]} */
  const rows = projectTree(pages);
  return (
    <section className="project-pages" aria-label={`Pages in ${title || "Project"}`}>
      <h2 className="project-pages-heading">Pages</h2>
      <ul className="page-list page-cards">
        <PageRows rows={rows} onOpen={onOpen} />
        {onCreate && (
          <li className="page-row project-new-page">
            <button
              type="button"
              className="page-card subtle-button"
              onClick={() => onCreate()}
              disabled={creating}
            >
              <Plus size={19} aria-hidden="true" />
              <span className="page-card-title">New Page</span>
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

/** Above a Project's content, in place of the breadcrumb that repeats the
 * title: "Project · N Pages", opening the Project view. A null `count`
 * (still loading) shows "Project".
 * @param {{
 *   projectId: string;
 *   count?: number | null;
 *   onOpenProject: (projectId: string) => void;
 * }} props */
export function ProjectChip({ projectId, count, onOpenProject }) {
  return (
    <nav className="breadcrumbs project-chip-nav" aria-label="Project">
      <a
        className="project-chip"
        href={projectPath(projectId)}
        onClick={(event) => {
          if (!isPlainNavigation(event)) return;
          event.preventDefault();
          onOpenProject(projectId);
        }}
      >
        <Boxes size={14} aria-hidden="true" />
        {count === null || count === undefined
          ? "Project"
          : `Project · ${count} ${count === 1 ? "Page" : "Pages"}`}
      </a>
    </nav>
  );
}

/** Project › parent Pages above an open Page's title.
 * @param {{
 *   crumbs?: BreadcrumbItem[] | null;
 *   onOpenProject: (projectId: string) => void;
 *   onOpenPage: PageOpenHandler;
 * }} props */
export function Breadcrumbs({ crumbs, onOpenProject, onOpenPage }) {
  if (!crumbs?.length) return null;
  return (
    <nav className="breadcrumbs" aria-label="Breadcrumbs">
      <ol>
        {crumbs.map((crumb) => (
          <li key={crumb.kind === "project" ? crumb.project_id : crumb.page_id}>
            <a
              href={crumb.kind === "project" ? projectPath(crumb.project_id) : pageLinkPath(crumb)}
              onClick={(event) => {
                if (!isPlainNavigation(event)) return;
                event.preventDefault();
                if (crumb.kind === "project") onOpenProject(crumb.project_id);
                else void onOpenPage(crumb.page_id, { slug: pageTitleSlug(crumb.title) });
              }}
            >
              {crumb.title || "Untitled"}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** Fetch the current host-authorized children only while navigation is expanded.
 * @param {{
 *   pageId: string;
 *   principal: string;
 *   call: ProjectToolCaller;
 *   onOpen: PageOpenHandler;
 *   onOtherAccount: () => void;
 * }} props */
export function SubPages({ pageId, principal, call, onOpen, onOtherAccount }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="sub-page-nav" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>Sub-pages</summary>
      {expanded && (
        <SubPageLinks
          pageId={pageId}
          principal={principal}
          call={call}
          onOpen={onOpen}
          onOtherAccount={onOtherAccount}
        />
      )}
    </details>
  );
}

const accountChanged = "Your account changed. Checking your sign-in…";

/**
 * @param {{
 *   pageId: string;
 *   principal: string;
 *   call: ProjectToolCaller;
 *   onOpen: PageOpenHandler;
 *   onOtherAccount: () => void;
 * }} props
 */
function SubPageLinks({ pageId, principal, call, onOpen, onOtherAccount }) {
  const listing = useConnected(
    () =>
      new Listing({
        fetch: async (/** @type {{ cursor?: string | null }} */ { cursor }) => {
          const result = await call("list_pages", {
            parent_id: pageId,
            limit: PAGES_PER_REQUEST,
            ...(cursor ? { cursor } : {}),
          });
          if (result.principal !== principal) throw new Error(accountChanged);
          return { items: result.pages, cursor: result.next_cursor ?? null };
        },
        report: (/** @type {string} */ message = "") => {
          if (message === accountChanged) onOtherAccount();
        },
        idOf: (/** @type {ProjectPageRow} */ page) => page.page_id,
      }),
  );
  useEffect(() => {
    listing.load();
  }, [listing]);
  const snapshot = useStore(listing.store);
  const view = listingView(snapshot);
  const items = /** @type {readonly ProjectPageRow[]} */ (
    /** @type {readonly unknown[]} */ (snapshot.items)
  );
  return (
    <nav aria-label="Sub-pages">
      {view.loading && <p role="status">Loading sub-pages…</p>}
      {view.empty && !view.canLoadMore && <p>No sub-pages you can open.</p>}
      {(view.failed || view.stalled) && <p role="alert">{snapshot.state.message}</p>}
      {view.failed && <button onClick={() => listing.load()}>Retry loading sub-pages</button>}
      {!view.failed &&
        (!view.stalled || snapshot.state.message !== accountChanged) &&
        items.length > 0 && (
          <ul className="page-list page-cards">
            <PageRows rows={items.map((page) => ({ page, depth: 0 }))} onOpen={onOpen} />
          </ul>
        )}
      <ListingFooter view={view} listing={listing} label="sub-pages" onRetry={(retry) => retry()} />
    </nav>
  );
}
