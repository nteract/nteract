// Lazy TrashView and DeleteProjectDialog helpers (listing and permanent purge).
// Shell-path helpers live in trash-core.ts so main.tsx never pulls this module
// into the home route's critical path.
import { exceptionMessage } from "./error-message.ts";
import { retireLocalPage } from "./local-catalog.ts";
import { request } from "./request.ts";
import {
  applied,
  closeTrashedSessions,
  freshNonce,
  inTrash,
  moveToTrashError,
  purgeGrant,
  restorePage,
  type CodedError,
  type ToolCaller,
  type TrashReceipt,
} from "./trash-core.ts";

export type { CodedError, ToolCaller, TrashReceipt };
export { closeTrashedSessions, inTrash, moveToTrashError, purgeGrant, restorePage };
export type PurgeCollaborator = { display_name?: string; email?: string; principal: string };
export type PurgePreview = {
  page_id: string;
  preview_token: string;
  comment_count?: number | null;
  collaborators?: PurgeCollaborator[];
  pending_invitations?: number;
  live_tables?: PurgeTables;
  [key: string]: unknown;
};
type PurgeTable = { table_id: string; title: string };
/** What deleting a Page does to the live tables on it (worker/page-tables.ts
 * shownTables). The lists are bounded and the totals aren't. */
export type PurgeTables = {
  deleted: PurgeTable[];
  deleted_total: number;
  staying: (PurgeTable & { pages: number })[];
  staying_total: number;
  unchecked_total: number;
};

/** The largest Page limit any account can have (worker/page-quota.ts
 * MAX_PAGE_QUOTA). A paused account can move every active Page to Trash, so
 * its Trash can hold twice that. */
export const MAX_PAGE_QUOTA = 10_000;
/** A safety bound on list_pages requests for one Trash listing: four times
 * what the largest possible Trash needs at 100 Pages per request, so short
 * pages never reach it. */
export const TRASH_REQUESTS = ((2 * MAX_PAGE_QUOTA) / 100) * 4;

/**
 * Every Page in the caller's Trash, following cursors until there are none.
 * A listing that would need more than TRASH_REQUESTS requests throws rather
 * than show part of Trash as all of it.
 */
export async function listTrash(tool: ToolCaller): Promise<Record<string, unknown>[]> {
  const pages: Record<string, unknown>[] = [];

  let cursor: string | undefined;
  for (let request = 0; request < TRASH_REQUESTS; request++) {
    const raw = await tool("list_pages", {
      in_trash: true,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const result =
      raw !== null && typeof raw === "object"
        ? (raw as { pages?: unknown; next_cursor?: unknown })
        : null;
    if (Array.isArray(result?.pages)) pages.push(...(result.pages as Record<string, unknown>[]));
    const nextCursor = result?.next_cursor;
    if (typeof nextCursor !== "string") return pages;
    cursor = nextCursor;
  }
  throw Error("Trash has more Pages than this view can list.");
}

/**
 * After a permanent deletion, move this browser's copy of the Page to the
 * recovery archive and mark it deleted, in one transaction. Nothing renders
 * it again; Download previous local draft still can.
 */
export function retirePurgedPage(
  identity: import("./local-catalog.ts").LocalIdentity | null | undefined,
  pageId: string,
  { grant, revision }: import("./local-catalog.ts").LocalGrantRef = {},
): Promise<import("./local-catalog.ts").LocalCatalogRecord | { superseded: true } | null> {
  if (!identity?.principal) return Promise.resolve(null);
  return retireLocalPage(identity, pageId, { reason: "deleted", grant, revision });
}

export async function previewPurge(
  tool: ToolCaller,
  pageId: string,
  principal: string,
): Promise<PurgePreview> {
  const preview = (await tool("purge_page", {
    page_id: pageId,
    action: "preview",
    expected_principal: principal,
  })) as PurgePreview;
  return preview;
}

export async function confirmPurge(
  tool: ToolCaller,
  preview: PurgePreview,
  principal: string,
): Promise<TrashReceipt> {
  const receipt = (await tool("purge_page", {
    page_id: preview.page_id,
    action: "confirm",
    preview_token: preview.preview_token,
    expected_principal: principal,
    ...freshNonce(),
  })) as TrashReceipt;
  return applied(receipt);
}

const plural = (count: number, one: string, many: string = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const person = (collaborator: PurgeCollaborator) =>
  collaborator.display_name || collaborator.email || collaborator.principal;

/**
 * Plain-language consequences shown before permanent deletion. Titles and
 * names are rendered as text, never as markup.
 */
export function purgeSummary(
  preview:
    | Pick<PurgePreview, "comment_count" | "collaborators" | "pending_invitations" | "live_tables">
    | null
    | undefined,
): string[] {
  const collaborators = Array.isArray(preview?.collaborators) ? preview.collaborators : [];
  const lines = [
    // Null when the host doesn't open the Page's documents to count them.
    preview?.comment_count === null
      ? "Its comments will be deleted."
      : `${plural(preview?.comment_count ?? 0, "comment")} will be deleted.`,
    collaborators.length
      ? `${plural(collaborators.length, "collaborator")} will lose access: ${collaborators
          .map(person)
          .join(", ")}.`
      : "No collaborators will lose access.",
  ];
  if (preview?.pending_invitations)
    lines.push(`${plural(preview.pending_invitations, "pending invitation")} will be cancelled.`);
  return [...lines, ...tableSummary(preview?.live_tables)];
}

/** Names shown in one line of a dialog. The rest are counted. */
const NAMED = 8;
const named = (tables: PurgeTable[], total: number) => {
  const names = tables.slice(0, NAMED).map(({ title }) => `“${title || "Untitled"}”`);
  return total > names.length
    ? `${names.join(", ")} and ${total - names.length} more`
    : names.join(", ");
};

/** The live tables a permanent deletion takes, those it leaves, and how many
 * couldn't be asked. */
export function tableSummary(tables: PurgeTables | null | undefined): string[] {
  if (!tables) return [];
  const { deleted, deleted_total, staying, staying_total, unchecked_total } = tables;
  return [
    deleted_total &&
      `${plural(deleted_total, "live table")} will be deleted: ${named(deleted, deleted_total)}.`,
    staying_total &&
      `${plural(staying_total, "live table")} will stay on ${staying_total === 1 ? "its" : "their"} other Pages: ${named(staying, staying_total)}.`,
    unchecked_total &&
      `${plural(unchecked_total, "live table")} couldn't be checked, and may be deleted too.`,
  ].filter((line): line is string => !!line);
}

/** What emptying Trash does to live tables, added up over its Pages. */
export type TrashTables = {
  summary: PurgeTables | null;
  /** Pages that didn't answer. */
  uncheckedPages: number;
  /** For each Page, what the person was shown it takes with it: `tables` by id,
   * and how many couldn't be named. */
  allowed: ReadonlyMap<string, { tables: ReadonlySet<string>; unnamed: number }>;
};
export type TrashedTablesAnswer = {
  page_id: string;
  live_tables?: PurgeTables;
  unavailable?: boolean;
};
/** Pages one check names (worker/table-tools.ts TRASH_CHECK_PAGES). */
export const TRASH_CHECK_PAGES = 25;

const fetchTrashedTables = async (page_ids: string[]): Promise<TrashedTablesAnswer[]> => {
  const { pages } = (await request("/api/tables/trash", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page_ids }),
  })) as { pages: TrashedTablesAnswer[] };
  return pages;
};

/** Ask what emptying Trash would delete. A batch that fails counts its Pages as
 * unchecked, so this always answers. */
export async function checkTrashTables(
  pageIds: readonly string[],
  ask: (page_ids: string[]) => Promise<TrashedTablesAnswer[]> = fetchTrashedTables,
): Promise<TrashTables> {
  const answers: TrashedTablesAnswer[] = [];
  for (let from = 0; from < pageIds.length; from += TRASH_CHECK_PAGES) {
    const batch = pageIds.slice(from, from + TRASH_CHECK_PAGES);
    answers.push(
      ...(await ask(batch).catch(() => batch.map((page_id) => ({ page_id, unavailable: true })))),
    );
  }
  return trashTables(answers);
}

/** A table goes when a Page says it does, and when every Page it is on is among
 * these. */
export function trashTables(answers: readonly TrashedTablesAnswer[]): TrashTables {
  const seen = new Map<string, { title: string; on: number; of: number }>();
  for (const { live_tables: tables } of answers)
    for (const { table_id, title, pages } of tables?.staying ?? []) {
      const held = seen.get(table_id) ?? { title, on: 0, of: pages };
      seen.set(table_id, { ...held, on: held.on + 1 });
    }
  for (const { live_tables: tables } of answers)
    for (const { table_id, title } of tables?.deleted ?? [])
      seen.set(table_id, { title, on: 1, of: 1 });
  const goes = (id: string) => {
    const held = seen.get(id);
    return !!held && held.on >= held.of;
  };
  const deleted: PurgeTable[] = [];
  const staying: PurgeTables["staying"] = [];
  for (const [table_id, { title, of }] of seen)
    if (goes(table_id)) deleted.push({ table_id, title });
    else staying.push({ table_id, title, pages: of });
  const allowed = new Map<string, { tables: ReadonlySet<string>; unnamed: number }>();
  let unnamed = 0;
  for (const { page_id, live_tables: tables } of answers) {
    if (!tables) continue;
    const listed = [...tables.deleted, ...tables.staying].map(({ table_id }) => table_id);
    const rest =
      tables.unchecked_total + tables.deleted_total + tables.staying_total - listed.length;
    unnamed += rest;
    allowed.set(page_id, { tables: new Set(listed.filter(goes)), unnamed: rest });
  }
  return {
    summary:
      seen.size || unnamed
        ? {
            deleted,
            deleted_total: deleted.length,
            staying,
            staying_total: staying.length,
            unchecked_total: unnamed,
          }
        : null,
    uncheckedPages: answers.filter(({ unavailable }) => unavailable).length,
    allowed,
  };
}

/** Whether a Page's own preview takes a table that emptying Trash didn't name.
 * One it couldn't name may be any that it said it couldn't. */
function takesMore({ live_tables: tables }: PurgePreview, pageId: string, shown: TrashTables) {
  if (!tables) return false;
  const told = shown.allowed.get(pageId) ?? { tables: new Set<string>(), unnamed: 0 };
  const known = tables.deleted.filter(({ table_id }) => told.tables.has(table_id)).length;
  // A preview names fewer than the check does, so some of the rest were named.
  const beyond = Math.min(tables.deleted_total - tables.deleted.length, told.tables.size - known);
  return tables.deleted_total + tables.unchecked_total - known - beyond > told.unnamed;
}

export type EmptyTrashPageOutcome =
  | { status: "deleted"; archiveFailed: boolean }
  | { status: "skipped" }
  | { status: "failed"; message: string; retryable: boolean };

/**
 * Permanently delete one trashed Page on the host (preview -> confirm, retrying
 * once if the preview token expires or invalidates in flight), then retire the
 * browser's local copy into the recovery archive. `shown` is what the person
 * agreed to: a Page that would now delete a live table it didn't name is left.
 */
export async function purgeOneTrashedPage(
  tool: ToolCaller,
  identity: import("./local-catalog.ts").LocalIdentity | null | undefined,
  pageId: string,
  principal: string,
  shown?: TrashTables,
): Promise<EmptyTrashPageOutcome> {
  const grant = await purgeGrant(identity, pageId);
  const review = async () => {
    const preview = await previewPurge(tool, pageId, principal);
    if (shown && takesMore(preview, pageId, shown))
      throw Object.assign(
        Error("It would delete a live table that wasn't listed. Delete this Page on its own."),
        { code: "tables_changed", status: 409 },
      );
    return preview;
  };
  try {
    const preview = await review();
    try {
      await confirmPurge(tool, preview, principal);
    } catch (cause) {
      const coded = cause !== null && typeof cause === "object" ? (cause as CodedError) : null;
      if (coded?.code !== "purge_preview_invalid") throw cause;
      const refreshed = await review();
      await confirmPurge(tool, refreshed, principal);
    }
  } catch (cause) {
    const coded = cause !== null && typeof cause === "object" ? (cause as CodedError) : null;
    const code = coded?.code;
    const rawStatus =
      typeof coded?.status === "number"
        ? coded.status
        : coded && typeof (coded as { httpStatus?: unknown }).httpStatus === "number"
          ? (coded as { httpStatus: number }).httpStatus
          : undefined;
    if (code === "page_not_in_trash") return { status: "skipped" };
    if (code !== "page_not_found" && rawStatus !== 404) {
      const retryable =
        code !== "project_content_protected" &&
        (rawStatus === undefined ||
          rawStatus === 429 ||
          rawStatus >= 500 ||
          code === "purge_preview_invalid");
      return { status: "failed", message: exceptionMessage(cause), retryable };
    }
  }
  let archiveFailed = false;
  try {
    await retirePurgedPage(identity, pageId, grant);
  } catch {
    archiveFailed = true;
  }
  return { status: "deleted", archiveFailed };
}

export function trashedDate(value: string, locale?: Intl.LocalesArgument): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}
