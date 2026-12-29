/**
 * The Project API over Space storage.
 *
 * Callers see Projects: tool names, `project_id` arguments and results,
 * `kind: "project"` breadcrumbs. Storage, stored intents and receipts, and the
 * internal routes keep the Space name so a rollback build reads the same
 * records, and so an intent a rollback build left pending resumes here as it
 * is. This module is the one place the two names meet: the gateway maps each
 * call in and each result out.
 *
 * Callers that still use the old names are refused before anything runs, so
 * no nonce is consumed and a retry with the new names applies once.
 */
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { pageUrl, projectUrl } from "../shared/routes.ts";
import { HttpError } from "./auth.ts";
import { CONTENT_SELECTOR_OPERATIONS } from "./project-content.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

/**
 * Space tool name → the Project tool that runs it. The internal operation
 * keeps the Space name.
 */
const PROJECT_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  create_space: "create_project",
  list_spaces: "list_projects",
  get_space: "get_project",
  update_space: "update_project",
});
/**
 * Old tool name → the tool that does its work now. A call to the old name
 * is refused with the new one, so a client with a cached tool list learns
 * where to go. list_comment_activity's callers read the comment queue:
 * list_page_comments without a Page.
 */
export const RENAMED_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  ...PROJECT_TOOLS,
  read_page_image: "read_asset",
  import_page_image: "create_page_asset_upload",
  list_comment_activity: "list_page_comments",
});

const INTERNAL_OPERATION: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(PROJECT_TOOLS).map(([internal, api]) => [api, internal])),
);
/** Results that can carry a Project or placement. Other bodies pass through. */
const MAPPED_RESULTS = new Set([
  "get_project_access",
  "manage_project_access",
  ...Object.values(PROJECT_TOOLS),
  "delete_project",
  "create_page",
  "list_pages",
  "read_page",
  "delete_page",
  "restore_page",
  "purge_page",
  "move_page",
]);

export const renamedTool = (name: string): HttpError =>
  new HttpError(400, `\`${name}\` was renamed \`${RENAMED_TOOLS[name]}\``, "tool_renamed");

/**
 * The refusal for an operation outside `internalOperations`, listing the
 * valid ones under their API names.
 */
export function unknownOperation(name: unknown, internalOperations: Iterable<string>): HttpError {
  const valid = [...internalOperations].map((operation) => PROJECT_TOOLS[operation] ?? operation);
  const named =
    typeof name === "string" && name
      ? `Unknown operation \`${name.slice(0, 64)}\``
      : "operation is required";
  return new HttpError(400, `${named}. Valid operations: ${valid.join(", ")}`, "unknown_operation");
}

export const invalidArguments = () =>
  new HttpError(400, "arguments must be a JSON object", "invalid_arguments");

const renameKey = (
  value: Record<string, unknown>,
  from: string,
  to: string,
): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).map(([key, item]) => [key === from ? to : key, item]));

/**
 * An API call as the internal operation and arguments it runs as.
 */
export function toInternalCall(
  operation: string,
  args: unknown,
): { operation: string; args: unknown } {
  if (Object.hasOwn(RENAMED_TOOLS, operation)) throw renamedTool(operation);
  let internalArgs = args;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    if (Object.hasOwn(record, "space_id"))
      throw new HttpError(400, "`space_id` is now `project_id`", "argument_renamed");
    if (Object.hasOwn(record, "project_id") && !CONTENT_SELECTOR_OPERATIONS.has(operation))
      internalArgs = renameKey(record, "project_id", "space_id");
  }
  return { operation: INTERNAL_OPERATION[operation] ?? operation, args: internalArgs };
}

const placement = (row: unknown): unknown =>
  row && typeof row === "object" && !Array.isArray(row)
    ? renameKey(row as Record<string, unknown>, "space_id", "project_id")
    : row;
/**
 * A stored Space record or receipt as a Project. `org` is always null until a
 * host supplies tenancy.
 */
const project = (space: unknown): unknown => {
  const view = placement(space);
  if (!view || typeof view !== "object" || Array.isArray(view)) return view;
  const record = view as Record<string, unknown>;
  return { ...record, org: record.org ?? null };
};

const breadcrumb = (crumb: unknown): unknown => {
  const mapped = placement(crumb);
  if (crumb && typeof crumb === "object" && "kind" in crumb && crumb.kind === "space")
    return {
      ...(mapped && typeof mapped === "object" ? mapped : {}),
      kind: "project",
    };
  return mapped;
};

/**
 * An internal result body in the API's names.
 */
export function toProjectBody(operation: string, body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const projectResult =
    Object.hasOwn(INTERNAL_OPERATION, operation) && operation !== "list_projects";

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === "space_id") out.project_id = value;
    else if (key === "space") out.project = project(value);
    else if (key === "spaces" && Array.isArray(value)) out.projects = value.map(project);
    else if (key === "pages" && Array.isArray(value)) out.pages = value.map(placement);
    else if (key === "breadcrumbs" && Array.isArray(value)) out.breadcrumbs = value.map(breadcrumb);
    else out[key] = value;
  }
  if (projectResult && typeof out.project_id === "string") out.org = out.org ?? null;
  return out;
}

/**
 * Browser links for a successful result, the same over JSON and MCP: url for
 * a Page that still exists (a purge receipt carries `deleted`), url for a
 * Project, and url on each listed Page, search result or Project. Project content read with
 * read_page links to its Project. A Page or Project's url carries its title's
 * slug (pageUrl / projectUrl) when the result has the title, and is its bare
 * path when it doesn't: nothing reads a title just to build a link, and the id
 * alone opens the document either way.
 */
export function withBrowserLinks(body: unknown, origin: string): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;

  const out: Record<string, unknown> = { ...body };
  // A render link (render-links.ts) is its own address.
  if (out.kind === "render_link") return out;
  if (out.kind === "project" && typeof out.project_id === "string" && out.project_id)
    out.url = projectUrl(origin, {
      project_id: out.project_id,
      title: typeof out.title === "string" ? out.title : undefined,
    });
  else if (typeof out.page_id === "string" && out.page_id && !out.deleted)
    out.url = pageUrl(origin, {
      page_id: out.page_id,
      title: typeof out.title === "string" ? out.title : undefined,
    });
  else if (typeof out.project_id === "string" && out.project_id && out.document_id)
    out.url = projectUrl(origin, {
      project_id: out.project_id,
      title: typeof out.title === "string" ? out.title : undefined,
    });
  if (Array.isArray(out.pages))
    out.pages = out.pages.map((page) => ({
      ...(page && typeof page === "object" ? page : {}),
      url: pageUrl(origin, page as { page_id: string; title?: string | null }),
    }));
  if (Array.isArray(out.results))
    out.results = out.results.map((result) => ({
      ...(result && typeof result === "object" ? result : {}),
      url: pageUrl(origin, result as { page_id: string; title?: string | null }),
    }));
  if (Array.isArray(out.projects))
    out.projects = out.projects.map((entry) => {
      const record = entry as {
        project_id: string;
        title?: string | null;
        [key: string]: unknown;
      };
      return {
        ...record,
        url: projectUrl(origin, record),
      };
    });
  return out;
}

/**
 * Links from the configured origin; without a valid one, no links.
 */
function withConfiguredLinks(body: unknown, env: PagesEnv): unknown {
  try {
    return withBrowserLinks(
      body,
      pagesPublicOrigin(env as { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string }),
    );
  } catch {
    // No configured origin or an unexpected ID: the receipt stands as is.
    return body;
  }
}

/**
 * Codes for refusals the service answered without one, by HTTP status.
 */
const STATUS_CODES: Readonly<Record<number, string>> = Object.freeze({
  400: "invalid_request",
  401: "unauthenticated",
  403: "access_denied",
  404: "not_found",
  408: "request_canceled",
  409: "conflict",
  410: "gone",
  413: "request_too_large",
  415: "unsupported_media_type",
  429: "rate_limited",
});
/** Every code `refusalCode` can return. */
export const STATUS_FALLBACK_CODES = Object.freeze([
  ...Object.values(STATUS_CODES),
  "server_error",
  "request_refused",
]);

/**
 * The code for a refusal body: its own, or one from its HTTP status.
 */
export const refusalCode = (
  status: number,
  body?: Record<string, unknown> | null | undefined,
): string =>
  typeof body?.code === "string" && body.code
    ? body.code
    : (STATUS_CODES[status] ?? (status >= 500 ? "server_error" : "request_refused"));

const isJson = (response: Response) =>
  response.headers.get("content-type")?.includes("application/json") ?? false;

const withBody = (response: Response, body: unknown): Response => {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(body), { status: response.status, headers });
};

/**
 * A JSON refusal with a code, so a JSON caller can branch on it as an MCP
 * caller does. A body that already has one passes through.
 */
export async function withRefusalCode(response: Response): Promise<Response> {
  if (response.ok || !isJson(response)) return response;

  let body: unknown;
  try {
    body = JSON.parse(await response.clone().text());
  } catch {
    return response;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return response;
  const record = body as Record<string, unknown>;
  if (record.code) return response;
  return withBody(response, { ...record, code: refusalCode(response.status, record) });
}

/**
 * Run an API call through `invoke`, which speaks the internal names. With
 * `env`, successful results also carry browser links.
 */
export async function invokeProjectApi(
  invoke: (operation: string, args: unknown) => Promise<Response>,
  operation: string,
  args: unknown,
  { env }: { env?: PagesEnv } = {},
): Promise<Response> {
  const call = toInternalCall(operation, args);
  const response = await invoke(call.operation, call.args);
  const mapped = MAPPED_RESULTS.has(operation);
  const linked = Boolean(env) && response.ok;
  if ((!mapped && !linked) || !isJson(response)) return response;
  let body = JSON.parse(await response.text());
  if (mapped) body = toProjectBody(operation, body);
  if (linked && env) body = withConfiguredLinks(body, env);
  return withBody(response, body);
}
