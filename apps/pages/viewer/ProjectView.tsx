import { Boxes } from "lucide-react";
import {
  isPlainNavigation,
  pageLinkPath,
  pageTitleSlug,
  projectListingPath,
} from "../shared/routes.ts";
import type { FocusTarget } from "../shared/routes.ts";

export type ProjectPageRow = { page_id: string; title?: string; [key: string]: unknown };
export type ProjectTreeRow = { page: ProjectPageRow; depth: number };
export type PageOpenHandler = (
  pageId: string,
  options?: { slug?: string | null; item?: FocusTarget | null },
) => unknown;
export type BreadcrumbItem =
  | { kind: "project"; project_id: string; title?: string }
  | { kind?: "page"; page_id: string; title?: string };
export type ProjectToolCaller = (
  name: "list_pages",
  args?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/**
 * The eyebrow above a Project's title, where its own content is open: the
 * way to the Project's listing, at Breadcrumbs' visual weight.
 */
export function ProjectChip({ projectId }: { projectId: string }) {
  return (
    <nav className="breadcrumbs project-eyebrow" aria-label="Project">
      <a href={projectListingPath(projectId)} title="Show this Project’s Pages">
        <Boxes size={14} aria-hidden="true" />
        <span>Project</span>
      </a>
    </nav>
  );
}

/**
 * Project › parent Pages above an open Page's title. The Project leads to
 * its listing, which the shell follows in place (app-links.ts); a parent
 * opens.
 */
export function Breadcrumbs({
  crumbs,
  onOpenPage,
}: {
  crumbs?: BreadcrumbItem[] | null;
  onOpenPage: PageOpenHandler;
}) {
  if (!crumbs?.length) return null;
  return (
    <nav className="breadcrumbs" aria-label="Breadcrumbs">
      <ol>
        {crumbs.map((crumb) =>
          crumb.kind === "project" ? (
            <li key={crumb.project_id}>
              <a href={projectListingPath(crumb.project_id)}>{crumb.title || "Untitled"}</a>
            </li>
          ) : (
            <li key={crumb.page_id}>
              <a
                href={pageLinkPath(crumb)}
                onClick={(event) => {
                  if (!isPlainNavigation(event)) return;
                  event.preventDefault();
                  void onOpenPage(crumb.page_id, { slug: pageTitleSlug(crumb.title) });
                }}
              >
                {crumb.title || "Untitled"}
              </a>
            </li>
          ),
        )}
      </ol>
    </nav>
  );
}
