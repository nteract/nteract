// Purges one trashed Page for the Empty Trash dialog. It lives apart from
// trash.ts because main.tsx imports trash.ts statically; only the lazy
// TrashView chunk needs this.
import { exceptionMessage } from "./error-message.ts";
import type { LocalIdentity } from "./local-catalog.ts";
import {
  confirmPurge,
  previewPurge,
  purgeGrant,
  retirePurgedPage,
  type CodedError,
  type ToolCaller,
} from "./trash.ts";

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
  identity: LocalIdentity | null | undefined,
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
