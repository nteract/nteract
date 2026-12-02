import { unsupportedMarkdown, unsupportedMarkdownError } from "../model/markdown-scan.ts";
import { validPosition, type LocationPosition } from "../model/location.ts";
import { isMap } from "../model/view-record.ts";
import { MAX_PAGE_TITLE } from "../shared/page-title.ts";
import { normalizeAgentAssertions } from "../shared/client-provenance.ts";
import { HttpError } from "./auth.ts";
import { requireNonce } from "./mutations.ts";
import { requirePageIdArgument, requireSpaceIdArgument, validSpaceId } from "./spaces.ts";

/** Lifecycle arguments as the caller sent them. The Catalog alone sets the
 * compare-and-set controls it forwards to a Page, and only delete_project's
 * own trash, a host-to-host call, sends `base_comment_heads`. A caller's
 * trash names a `revision`, or, from a browser session only, the heads it
 * shows as `base_heads` (BROWSER_TRASH_GUARD in tool-arguments.ts). */
export const callerLifecycleArguments = ({
  expected_revision: _expected,
  replay_only: _replay,
  base_comment_heads: _commentHeads,
  ...requested
}: Record<string, unknown>) => requested;

export function validateCreateInput(
  args: unknown,
): asserts args is Record<string, unknown> & { title?: string; markdown?: string } {
  if (!isMap(args)) throw new HttpError(400, "Invalid create arguments");
  if (
    args.title !== undefined &&
    (typeof args.title !== "string" || args.title.length > MAX_PAGE_TITLE)
  )
    throw new HttpError(400, `title is a string of at most ${MAX_PAGE_TITLE} characters`);
  if (args.markdown !== undefined && typeof args.markdown !== "string")
    throw new HttpError(400, "Invalid markdown");
  // Refused before any reservation, so the agent can rewrite and retry.
  const unsupported = args.markdown && unsupportedMarkdown(args.markdown);
  if (unsupported) throw unsupportedMarkdownError(unsupported);
}

/** move_page's place among its new siblings, as the catalog's position value:
 * `position` is "first" or "last", `before` and `after` name a sibling Page,
 * and none of them means last. A caller gives at most one. */
function requestedPosition(args: Record<string, unknown>): LocationPosition {
  const named = ["position", "before", "after"].filter((key) => args[key] !== undefined);
  if (named.length > 1)
    throw new HttpError(400, "Give at most one of position, before or after", "invalid_position");
  const [key] = named;
  if (key === undefined) return "last";
  const position = key === "position" ? args.position : { [key]: args[key] };
  if ((key === "position" && typeof position !== "string") || !validPosition(position))
    throw new HttpError(
      400,
      'position is "first" or "last"; before and after take a sibling page_id',
      "invalid_position",
    );
  return position;
}

/**
 * move_page's arguments as the Catalog runs them: `{ pageId, parentId,
 * spaceId, position }`. Every refusal here is deterministic input, so it
 * consumes no key and runs no shape pass. The destination is any of:
 * - `parent_id`: under that Page, in whichever container it sits (a Project
 *   or Your items);
 * - `space_id` (the API's `project_id`, mapped by the Project API) naming a
 *   Project: its top level, a root carrying its space_id;
 * - `space_id: null`: a root in Your items.
 * Both together must agree (`placement_mismatch`). Naming neither is
 * `move_destination_required`, the one destination this tool can't place.
 * `spaceId` is undefined when no Project was named. The nonce is required:
 * a move's lost answer is reconciled by replaying its receipt.
 */
export function validateMoveInput(args: Record<string, unknown>) {
  const pageId = requirePageIdArgument(args.page_id);
  const hasParent = args.parent_id !== undefined && args.parent_id !== null;
  const hasSpace = Object.hasOwn(args, "space_id") && args.space_id !== undefined;
  if (!hasParent && !hasSpace)
    throw new HttpError(
      400,
      "Name a destination: parent_id (a Page to move under), project_id (a Project's top level), or project_id: null (Your items).",
      "move_destination_required",
    );
  if (hasParent && validSpaceId(args.parent_id))
    throw new HttpError(
      400,
      "parent_id expects a Page ID, but this is a Project ID. To move a Page to the Project's top level, pass it as project_id instead.",
      "project_id_as_page_id",
    );
  const parentId = hasParent ? requirePageIdArgument(args.parent_id, "parent_id") : null;
  const spaceId = !hasSpace
    ? undefined
    : args.space_id === null
      ? null
      : requireSpaceIdArgument(args.space_id);
  const position = requestedPosition(args);
  requireNonce(args);
  return { pageId, parentId, spaceId, position };
}

/** The `_meta.agent` assertions of an /api/tools body, in the bounds an MCP
 * request's are. Other `_meta` keys are ignored. */
export function bodyAgent(body: unknown) {
  const meta = isMap(body) ? body._meta : undefined;
  if (meta === undefined) return undefined;
  if (!isMap(meta)) throw new HttpError(400, "Invalid _meta", "invalid_arguments");
  return normalizeAgentAssertions(meta.agent);
}
