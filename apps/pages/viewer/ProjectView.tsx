import { Boxes } from "lucide-react";
import { pageLinkPath, pageTitleSlug, projectPath, isPlainNavigation } from "../shared/routes.ts";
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
 * Quiet non-clickable Project eyebrow above a Project's title, matching
 * Breadcrumbs' visual weight without looking like a button or self-link.
 */
export function ProjectChip() {
  return (
    <div className="breadcrumbs project-eyebrow" aria-label="Project">
      <Boxes size={14} aria-hidden="true" />
      <span>Project</span>
    </div>
  );
}

/**
 * Project › parent Pages above an open Page's title.
 */
export function Breadcrumbs({
  crumbs,
  onOpenProject,
  onOpenPage,
}: {
  crumbs?: BreadcrumbItem[] | null;
  onOpenProject: (projectId: string) => void;
  onOpenPage: PageOpenHandler;
}) {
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
