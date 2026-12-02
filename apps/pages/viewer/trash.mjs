// @ts-check
import { readLocalGrant, retireLocalPage } from "./local-catalog.mjs";

/**
 * @typedef {(operation: string, args?: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<unknown>} ToolCaller
 * @typedef {{ code?: unknown; status?: unknown }} CodedError
 * @typedef {{ state?: string; trashed?: boolean; superseded?: boolean; applied?: boolean; [key: string]: unknown }} TrashReceipt
 * @typedef {{ display_name?: string; email?: string; principal: string }} PurgeCollaborator
 * @typedef {{
 *   page_id: string;
 *   preview_token: string;
 *   comment_count?: number | null;
 *   collaborators?: PurgeCollaborator[];
 *   pending_invitations?: number;
 *   [key: string]: unknown;
 * }} PurgePreview
 */

/** Browser Trash operations. Each mutation carries a new nonce, like Page
 * deletion and creation. */
const freshNonce = () => ({ nonce: crypto.randomUUID() });

/** Leave every session of a Page that just moved to Trash through the
 * session host's drain. The reload gate then waits for their checkpoints,
 * and a failed checkpoint leaves its recovery export, as when leaving any
 * Page.
 * @template T, O, R
 * @param {{ leave: (session: T, options?: O) => Promise<R> | R }} host
 * @param {readonly (T | null | undefined | false)[]} sessions
 * @param {O} [options]
 * @returns {Promise<R[]>} */
export function closeTrashedSessions(host, sessions, options) {
  const unique = [
    ...new Set(sessions.filter(/** @returns {session is T} */ (session) => Boolean(session))),
  ];
  return Promise.all(unique.map((session) => host.leave(session, options)));
}

/** delete_page fences on the heads this tab has seen, so a peer's edit that
 * lands first refuses the move with stale_revision. The host's message is for
 * agents ("read_page again"); a person gets one they can act on.
 * @param {unknown} error
 * @returns {unknown} */
export function moveToTrashError(error) {
  const coded =
    error !== null && typeof error === "object" ? /** @type {CodedError} */ (error) : null;
  return coded?.code === "stale_revision"
    ? Object.assign(Error("Someone edited this Page while it was moving to Trash. Try again."), {
        code: coded.code,
        status: coded.status,
      })
    : error;
}

/** Whether a delete_page receipt says the Page is in this account's Trash.
 * The host answers a Page already in Trash with the same receipt as the move
 * that put it there (worker/page-lifecycle.mjs `trash`).
 * @param {TrashReceipt | null | undefined} receipt
 * @returns {boolean} */
export const inTrash = (receipt) =>
  receipt?.state === "trashed" && receipt.trashed === true && !receipt.superseded;

/** A superseded result was not applied; the Page changed since the request.
 * @template {TrashReceipt | null | undefined} T
 * @param {T} result
 * @returns {T} */
function applied(result) {
  if (result?.superseded || result?.applied === false)
    throw Error("This Page changed since you opened Trash. Refresh and try again.");
  return result;
}

/** The largest Page limit any account can have (worker/page-quota.mjs
 * MAX_PAGE_QUOTA). A paused account can move every active Page to Trash, so
 * its Trash can hold twice that. */
export const MAX_PAGE_QUOTA = 10_000;
/** A safety bound on list_pages requests for one Trash listing: four times
 * what the largest possible Trash needs at 100 Pages per request, so short
 * pages never reach it. */
export const TRASH_REQUESTS = ((2 * MAX_PAGE_QUOTA) / 100) * 4;

/** Every Page in the caller's Trash, following cursors until there are none.
 * A listing that would need more than TRASH_REQUESTS requests throws rather
 * than show part of Trash as all of it.
 * @param {ToolCaller} tool
 * @returns {Promise<Record<string, unknown>[]>} */
export async function listTrash(tool) {
  /** @type {Record<string, unknown>[]} */
  const pages = [];
  /** @type {string | undefined} */
  let cursor;
  for (let request = 0; request < TRASH_REQUESTS; request++) {
    const raw = await tool("list_pages", {
      in_trash: true,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const result =
      raw !== null && typeof raw === "object"
        ? /** @type {{ pages?: unknown; next_cursor?: unknown }} */ (raw)
        : null;
    if (Array.isArray(result?.pages))
      pages.push(.../** @type {Record<string, unknown>[]} */ (result.pages));
    const nextCursor = result?.next_cursor;
    if (typeof nextCursor !== "string") return pages;
    cursor = nextCursor;
  }
  throw Error("Trash has more Pages than this view can list.");
}

/**
 * @param {ToolCaller} tool
 * @param {string} pageId
 * @param {string} principal
 * @returns {Promise<TrashReceipt>}
 */
export async function restorePage(tool, pageId, principal) {
  const receipt = /** @type {TrashReceipt} */ (
    await tool("restore_page", {
      page_id: pageId,
      expected_principal: principal,
      ...freshNonce(),
    })
  );
  return applied(receipt);
}

/** The grant of this browser's copy of a Page (`{ grant, revision }`), read
 * before a permanent deletion so retirePurgedPage leaves a checkpoint a newer
 * grant wrote.
 * @param {import("./local-catalog.mjs").LocalIdentity | null | undefined} identity
 * @param {string} pageId
 * @returns {Promise<import("./local-catalog.mjs").LocalGrantRef | undefined>} */
export function purgeGrant(identity, pageId) {
  return readLocalGrant(identity, pageId).catch(() => undefined);
}
/** After a permanent deletion, move this browser's copy of the Page to the
 * recovery archive and mark it deleted, in one transaction. Nothing renders
 * it again; Download previous local draft still can.
 * @param {import("./local-catalog.mjs").LocalIdentity | null | undefined} identity
 * @param {string} pageId
 * @param {import("./local-catalog.mjs").LocalGrantRef} [ref]
 * @returns {Promise<import("./local-catalog.mjs").LocalCatalogRecord | { superseded: true } | null>} */
export function retirePurgedPage(identity, pageId, { grant, revision } = {}) {
  if (!identity?.principal) return Promise.resolve(null);
  return retireLocalPage(identity, pageId, { reason: "deleted", grant, revision });
}

/**
 * @param {ToolCaller} tool
 * @param {string} pageId
 * @param {string} principal
 * @returns {Promise<PurgePreview>}
 */
export async function previewPurge(tool, pageId, principal) {
  const preview = /** @type {PurgePreview} */ (
    await tool("purge_page", { page_id: pageId, action: "preview", expected_principal: principal })
  );
  return preview;
}

/**
 * @param {ToolCaller} tool
 * @param {PurgePreview} preview
 * @param {string} principal
 * @returns {Promise<TrashReceipt>}
 */
export async function confirmPurge(tool, preview, principal) {
  const receipt = /** @type {TrashReceipt} */ (
    await tool("purge_page", {
      page_id: preview.page_id,
      action: "confirm",
      preview_token: preview.preview_token,
      expected_principal: principal,
      ...freshNonce(),
    })
  );
  return applied(receipt);
}

/**
 * @param {number} count
 * @param {string} one
 * @param {string} [many]
 */
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** @param {PurgeCollaborator} collaborator */
const person = (collaborator) =>
  collaborator.display_name || collaborator.email || collaborator.principal;

/** Plain-language consequences shown before permanent deletion. Titles and
 * names are rendered as text, never as markup.
 * @param {PurgePreview | null | undefined} preview
 * @returns {string[]}
 */
export function purgeSummary(preview) {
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

/**
 * @param {string} value
 * @param {Intl.LocalesArgument} [locale]
 * @returns {string}
 */
export function trashedDate(value, locale) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}
