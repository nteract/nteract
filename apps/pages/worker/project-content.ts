import { HttpError } from "./auth.ts";
import { requirePageIdArgument, requireSpaceIdArgument } from "./spaces.ts";
import { validPageId } from "./registration.ts";
import { readResponseJson, untilAborted } from "./tool-deadline.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type NamedDurableObjectNamespace = import("./project-access.ts").NamedDurableObjectNamespace;
export type ProjectContentEnv = PagesEnv & {
  PROJECTS: NamedDurableObjectNamespace;
  CATALOGS: NamedDurableObjectNamespace;
  PAGES: NamedDurableObjectNamespace;
};

// Placement and sharing tools have different meanings for project_id.
export const PROJECT_CONTENT_OPERATIONS = new Set([
  "read_page",
  "read_asset",
  "read_page_changes",
  "edit_page",
  "list_page_comments",
  "manage_page_comment",
  "read_page_presence",
  "report_comment_activity",
  "report_page_progress",
  "create_page_asset_upload",
  "reply_page_comment",
]);

/** Every tool whose project_id means a Project's own content. The table tools
 * resolve it themselves (table-tools.ts), since a table is not in the Page. */
export const CONTENT_SELECTOR_OPERATIONS: ReadonlySet<string> = new Set([
  ...PROJECT_CONTENT_OPERATIONS,
  "read_table",
  "edit_table",
]);

export function contentSelector(args: Record<string, unknown>): string | null {
  const hasPage = Object.hasOwn(args, "page_id");
  const hasProject = Object.hasOwn(args, "project_id");
  if (hasPage && hasProject)
    throw new HttpError(
      400,
      "Pass page_id (for a Page, including one inside a Project) or project_id (for a Project's own content), never both",
      "invalid_arguments",
    );
  if (!hasPage && !hasProject)
    throw new HttpError(400, "Pass page_id or project_id", "invalid_arguments");
  if (hasProject) return requireSpaceIdArgument(args.project_id);
  requirePageIdArgument(args.page_id);
  return null;
}

/**
 * Resolve only identity. The existing Page policy still admits every operation.
 * No caller credentials reach these host-only mapping reads or claim invitations.
 */
export async function resolveProjectContent(
  env: ProjectContentEnv,
  args: Record<string, unknown> & { project_id: string },
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const projectId = args.project_id;

  const read = async (
    binding: NamedDurableObjectNamespace,
    id: string,
    path: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const response = await untilAborted(
      binding.getByName(id).fetch(
        new Request(`https://pages.internal${path}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        { signal },
      ),
      signal,
    );
    if (!response.ok)
      throw new HttpError(
        response.status >= 500 ? 503 : 404,
        "Project content unavailable",
        response.status >= 500 ? "shared_page_unavailable" : "project_not_found",
      );
    const parsed = await readResponseJson(response, signal);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  };
  const mapping = await read(env.PROJECTS, projectId, "/internal/space/content", {
    space_id: projectId,
  });
  if (typeof mapping.owner !== "string" || !mapping.owner || !validPageId(mapping.page_id))
    throw new HttpError(404, "Project content unavailable", "project_not_found");
  await read(env.CATALOGS, mapping.owner, "/internal/location", {
    project_content: projectId,
    page_id: mapping.page_id,
  });
  await read(env.PAGES, mapping.page_id, "/internal/content-target", {
    page_id: mapping.page_id,
    owner: mapping.owner,
  });
  // Fingerprints serialize argument order. Replace the selector in place so
  // switching aliases preserves the exact physical Page request and receipt.
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) =>
      key === "project_id" ? ["page_id", mapping.page_id] : [key, value],
    ),
  );
}
