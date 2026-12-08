// Shell-path Trash helpers statically imported by main.tsx. Keep TrashView-only
// listing and purge machinery in lazy trash.ts so it stays out of the home
// route's critical path.
import { readLocalGrant } from "./local-catalog.ts";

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

/** Browser Trash operations. Each mutation carries a new nonce, like Page
 * deletion and creation. */
export const freshNonce = () => ({ nonce: crypto.randomUUID() });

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
export function applied<T extends TrashReceipt | null | undefined>(result: T): T {
  if (result?.superseded || result?.applied === false)
    throw Error("This Page changed since you opened Trash. Refresh and try again.");
  return result;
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
