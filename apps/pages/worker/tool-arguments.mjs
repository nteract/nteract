// @ts-check
/**
 * The argument names each public operation takes, checked at the public
 * boundary, /mcp, /api/tools and the REST routes (rest-api.mjs), once the credential may make the call and
 * before anything runs. An argument whose name isn't one of them is refused with 400
 * `invalid_arguments`, naming it, so a misspelled or retired guard never
 * turns into a write without its guard. Arguments the hosts add after the
 * boundary (host-to-host calls) are not checked here.
 *
 * An MCP tool takes the properties of its input schema (mcp.mjs). /api/tools
 * takes the same, plus API_ARGUMENTS for the operations the viewer and
 * scripts call there. The REST routes take the same schema, plus REST_ARGUMENTS
 * for the operations only they call. An operation with none takes no arguments.
 */
import { CLEAR, QUEUE_ARGUMENTS, QUEUE_OPERATION, SEARCH_TOOL, tools } from "../mcp.mjs";
import { SETTABLE_ATTRS } from "../model/node-registry.mjs";
import { HttpError } from "./auth.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesCompactIdentity} PagesCompactIdentity
 * @typedef {"mcp" | "http-tools" | "http-rest"} ToolTransport
 */

// SEARCH_TOOL is listed only where search is on; its operation
// takes the same arguments wherever it is called. list_page_comments'
// queue arguments belong to the inbox read its page-less form runs as.
/** @type {Map<string, string[]>} */
const SCHEMA_ARGUMENTS = new Map([
  ...[...tools, SEARCH_TOOL].map(
    /** @returns {[string, string[]]} */
    (tool) => [
      tool.name,
      Object.keys(tool.inputSchema.properties ?? {}).filter(
        (name) => tool.name !== "list_page_comments" || !QUEUE_ARGUMENTS.includes(name),
      ),
    ],
  ),
  // The comment inbox read (comment-inbox-read.mjs). list_page_comments
  // without a Page runs it with view "agents" (mcp.mjs); the viewer calls
  // it over /api/tools with any view.
  [QUEUE_OPERATION, ["view", ...QUEUE_ARGUMENTS]],
  // Internal operations fronted by consolidated MCP tools (get_access,
  // manage_access, list_projects, manage_project) and still called directly
  // over /api/tools and REST routes.
  ["get_page_access", ["page_id"]],
  [
    "manage_page_access",
    [
      "page_id",
      "action",
      "email",
      "principal",
      "role",
      "invite_id",
      "domain",
      "organization_id",
      "expected_revision",
      "nonce",
    ],
  ],
  ["get_project_access", ["project_id"]],
  [
    "manage_project_access",
    [
      "project_id",
      "action",
      "email",
      "invite_id",
      "principal",
      "role",
      "organization_id",
      "expected_revision",
      "nonce",
    ],
  ],
  ["create_project", ["title", "description", "nonce"]],
  ["get_project", ["project_id"]],
  ["list_projects", ["cursor", "limit"]],
  ["update_project", ["project_id", "title", "description", "expected_revision", "nonce"]],
]);

/**
 * delete_page's browser guard. A browser holds Automerge heads, never a
 * revision handle, so a browser session (cookie-authenticated, credential
 * kind "oidc") names the heads of the document it shows as `base_heads`,
 * and a Page a peer edited since refuses the Trash with `stale_revision`.
 * Any other credential that sends `base_heads` is refused with
 * `invalid_arguments`; an agent names a `revision`.
 */
export const BROWSER_TRASH_GUARD = "base_heads";
/**
 * @param {Partial<PagesCompactIdentity> | null | undefined} identity
 * @returns {boolean}
 */
const browserSession = (identity) => identity?.credentialKind === "oidc";

/** /api/tools arguments beyond the MCP schema, by operation.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const API_ARGUMENTS = Object.freeze({
  // The library grid's cards. No MCP tool describes it.
  page_cards: ["page_ids"],
  // The comment inbox's read marks (comment-inbox-read.mjs). No MCP tool
  // describes the operation. A mark names the account whose rows it read;
  // another signed-in account is refused before anything is written.
  mark_comment_inbox_read: ["page_id", "marks", "through", "view", "expected_principal"],
  // A reply by thread_id; manage_page_comment's reply action takes the same.
  reply_page_comment: [
    "page_id",
    "project_id",
    "thread_id",
    "body",
    "body_format",
    "revision",
    "nonce",
  ],
  // The browser names the account that opened the Page; another signed-in
  // account is refused before anything changes.
  delete_page: ["expected_principal", BROWSER_TRASH_GUARD],
  restore_page: ["expected_principal"],
  purge_page: ["expected_principal"],
  // The share dialog's organization member picker (grant_organization_member,
  // organization-members.mjs). The MCP tool doesn't offer it yet.
  manage_project_access: ["member_id"],
  // Presence and explicit progress leases are served over /api/tools rather
  // than the MCP tool catalog.
  read_page_presence: ["page_id", "project_id"],
  report_page_progress: [
    "page_id",
    "project_id",
    "progress_id",
    "lease_token",
    "message",
    "targets",
    "revision",
    "clear",
  ],
});

/** Arguments of the operations only the REST routes call.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const REST_ARGUMENTS = Object.freeze({
  put_page_tag: ["page_id", "tag"],
  delete_page_tag: ["page_id", "tag"],
});

/** The argument names `operation` takes over `transport` ("mcp",
 * "http-tools" or "http-rest") from `identity`. `GET /api/pages` takes
 * `list_pages`' schema, like MCP.
 * @param {string} operation
 * @param {ToolTransport | string} transport
 * @param {Partial<PagesCompactIdentity> | null | undefined} [identity]
 * @returns {Set<string>}
 */
export function allowedArguments(operation, transport, identity) {
  const names = new Set(SCHEMA_ARGUMENTS.get(operation) ?? []);
  if (transport === "http-tools")
    for (const name of API_ARGUMENTS[operation] ?? []) names.add(name);
  if (transport === "http-rest")
    for (const name of REST_ARGUMENTS[operation] ?? []) names.add(name);
  if (operation === "delete_page" && !browserSession(identity)) names.delete(BROWSER_TRASH_GUARD);
  return names;
}

/** set_node attrs whose schema is a clearable enum (mcp.mjs CLEAR). */
const CLEARABLE_ATTRS = Object.entries(SETTABLE_ATTRS)
  .filter(([, { spec }]) => spec.type === "enum" && spec.nullable)
  .map(([name]) => name);
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
/**
 * @param {unknown} value
 * @returns {unknown}
 */
const cleared = (value) => (value === CLEAR ? null : value);
/**
 * @param {unknown} operation
 * @returns {unknown}
 */
function clearedOperation(operation) {
  if (!isRecord(operation) || !isRecord(operation.attrs)) return operation;
  const attrs = { ...operation.attrs };
  for (const name of CLEARABLE_ATTRS)
    if (Object.hasOwn(attrs, name)) attrs[name] = cleared(attrs[name]);
  return { ...operation, attrs };
}

/**
 * `args` as the hosts take them: a clearable enum's CLEAR becomes null, the
 * value the hosts store for "cleared". The schemas advertise CLEAR in place
 * of null (see mcp.mjs CLEAR); null is accepted as well. Any other argument
 * is returned as sent.
 * @template T
 * @param {string} operation
 * @param {T} args
 * @returns {T}
 */
export function hostArguments(operation, args) {
  if (!isRecord(args)) return args;
  if (
    (operation === "manage_page_access" || operation === "manage_project_access") &&
    args.role === CLEAR
  )
    return /** @type {T} */ ({ ...args, role: null });
  if (operation === "edit_page" && Array.isArray(args.operations))
    return /** @type {T} */ ({ ...args, operations: args.operations.map(clearedOperation) });
  return args;
}

/** Refuse a public call that names an argument its operation doesn't take.
 * @param {{ transport: ToolTransport | string; operation: string; args: unknown }} call
 * @param {Partial<PagesCompactIdentity> | null | undefined} [identity]
 * @returns {void}
 */
export function checkArguments({ transport, operation, args }, identity) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const allowed = allowedArguments(operation, transport, identity);
  for (const name of Object.keys(args))
    if (!allowed.has(name))
      throw new HttpError(
        400,
        `${operation} has no argument \`${name.slice(0, 64)}\``,
        "invalid_arguments",
      );
}
