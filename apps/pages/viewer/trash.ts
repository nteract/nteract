import { exceptionMessage } from "./error-message.ts";
import { readLocalGrant, retireLocalPage } from "./local-catalog.ts";

export type ToolCaller = (
  operation: string,
  args?: Record<string, unknown>,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;
export type CodedError = { code?: unknown; status?: unknown };
export type TrashReceipt = {
  state?: string;
  trashed?: boolean;
  superseded?: boolean;
  applied?: boolean;
  [key: string]: unknown;
};
export type PurgeCollaborator = { display_name?: string; email?: string; principal: string };
export type PurgePreview = {
  page_id: string;
  preview_token: string;
  comment_count?: number | null;
  collaborators?: PurgeCollaborator[];
  pending_invitations?: number;
  [key: string]: unknown;
};

/** Browser Trash operations. Each mutation carries a new nonce, like Page
 * deletion and creation. */
const freshNonce = () => ({ nonce: crypto.randomUUID() });

/**
 * Leave every session of a Page that just moved to Trash through the
 * session host's drain. The reload gate then waits for their checkpoints,
 * and a failed checkpoint leaves its recovery export, as when leaving any
 * Page.
 */
export function closeTrashedSessions<T, O, R>(
  host: { leave: (session: T, options?: O) => Promise<R> | R },
  sessions: readonly (T | null | undefined | false)[],
  options?: O,
): Promise<R[]> {
  const unique = [...new Set(sessions.filter((session): session is T => Boolean(session)))];
  return Promise.all(unique.map((session) => host.leave(session, options)));
}

/**
 * delete_page fences on the heads this tab has seen, so a peer's edit that
 * lands first refuses the move with stale_revision. The host's message is for
 * agents ("read_page again"); a person gets one they can act on.
 */
export function moveToTrashError(error: unknown): unknown {
  const coded = error !== null && typeof error === "object" ? (error as CodedError) : null;
  return coded?.code === "stale_revision"
    ? Object.assign(Error("Someone edited this Page while it was moving to Trash. Try again."), {
        code: coded.code,
        status: coded.status,
      })
    : error;
}

/**
 * Whether a delete_page receipt says the Page is in this account's Trash.
 * The host answers a Page already in Trash with the same receipt as the move
 * that put it there (worker/page-lifecycle.ts `trash`).
 */
export const inTrash = (receipt: TrashReceipt | null | undefined): boolean =>
  receipt?.state === "trashed" && receipt.trashed === true && !receipt.superseded;

/**
 * A superseded result was not applied; the Page changed since the request.
 */
function applied<T extends TrashReceipt | null | undefined>(result: T): T {
  if (result?.superseded || result?.applied === false)
    throw Error("This Page changed since you opened Trash. Refresh and try again.");
  return result;
}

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

export async function restorePage(
  tool: ToolCaller,
  pageId: string,
  principal: string,
): Promise<TrashReceipt> {
  const receipt = (await tool("restore_page", {
    page_id: pageId,
    expected_principal: principal,
    ...freshNonce(),
  })) as TrashReceipt;
  return applied(receipt);
}

/**
 * The grant of this browser's copy of a Page (`{ grant, revision }`), read
 * before a permanent deletion so retirePurgedPage leaves a checkpoint a newer
 * grant wrote.
 */
export function purgeGrant(
  identity: import("./local-catalog.ts").LocalIdentity | null | undefined,
  pageId: string,
): Promise<import("./local-catalog.ts").LocalGrantRef | undefined> {
  return readLocalGrant(identity, pageId).catch(() => undefined);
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
    | Pick<PurgePreview, "comment_count" | "collaborators" | "pending_invitations">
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
  return lines;
}

export type EmptyTrashPageOutcome =
  | { status: "deleted"; archiveFailed: boolean }
  | { status: "skipped" }
  | { status: "failed"; message: string; retryable: boolean };

/**
 * Permanently delete one trashed Page on the host (preview -> confirm, retrying
 * once if the preview token expires or invalidates in flight), then retire the
 * browser's local copy into the recovery archive.
 */
export async function purgeOneTrashedPage(
  tool: ToolCaller,
  identity: import("./local-catalog.ts").LocalIdentity | null | undefined,
  pageId: string,
  principal: string,
): Promise<EmptyTrashPageOutcome> {
  const grant = await purgeGrant(identity, pageId);
  try {
    const preview = await previewPurge(tool, pageId, principal);
    try {
      await confirmPurge(tool, preview, principal);
    } catch (cause) {
      const coded = cause !== null && typeof cause === "object" ? (cause as CodedError) : null;
      if (coded?.code !== "purge_preview_invalid") throw cause;
      const refreshed = await previewPurge(tool, pageId, principal);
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
