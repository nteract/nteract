// What a Page connection answer and its sync socket must satisfy, shared by
// the Page session (session.ts) and the Page reader (page-reader.ts).
import { parseGrantGeneration } from "../shared/grant-generation.ts";
import { BUILD_FORMATS } from "../model/document-types.ts";

export type LocalAccessRecord = import("./local-catalog.ts").LocalAccessRecord;

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** The `access` of a `/api/connect` answer, or a throw when it is malformed. */
export function connectionAccess(access: unknown): LocalAccessRecord & { revision: number } {
  if (!plainObject(access)) throw Error("Invalid Page connection");
  if (
    [
      access.canRead,
      access.canWrite,
      access.canComment,
      access.canManageAccess,
      access.trashed,
    ].some((flag) => flag !== undefined && typeof flag !== "boolean")
  )
    throw Error("Invalid Page capabilities");
  if (
    typeof access.role !== "string" ||
    !["owner", "editor", "commenter", "viewer", "none"].includes(access.role) ||
    !parseGrantGeneration(access.generation) ||
    typeof access.revision !== "number" ||
    !Number.isSafeInteger(access.revision) ||
    access.revision < 0
  )
    throw Error("Invalid Page access response");
  return access as LocalAccessRecord & { revision: number };
}

/** Resolves when `socket` opens; rejects if it closes or errors first, or
 * with `signal`'s reason as soon as `signal` aborts. */
export function socketOpened(socket: WebSocket, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    if (socket.readyState === 1) return resolve();
    const settle = (outcome: () => void) => {
      socket.removeEventListener("open", opened);
      socket.removeEventListener("close", fail);
      socket.removeEventListener("error", fail);
      signal?.removeEventListener("abort", abort);
      outcome();
    };
    const opened = () => settle(resolve);
    const fail = () =>
      settle(() =>
        reject(
          Object.assign(Error("The sync connection closed."), {
            code: "NETWORK_ERROR",
          }),
        ),
      );
    const abort = () => settle(() => reject(signal?.reason));
    socket.addEventListener("open", opened);
    socket.addEventListener("close", fail);
    socket.addEventListener("error", fail);
    signal?.addEventListener("abort", abort);
  });
}

/** `features` is this build's schema features. The host refuses edits from a
 * tab whose build lacks an id the Page is stamped with; no parameter means the
 * baseline, as for builds from before the stamp. `formats` is the document
 * formats this build reads: the host refuses a socket whose client does not
 * read the formats it writes. `path` names a socket route of its own, such
 * as a render page's `/render/<page_id>/sync`, whose path names the Page:
 * the address then has no `page` parameter. */
export function pageSyncAddress(
  pageId: string,
  href: string,
  activityEpoch?: string | null,
  features: readonly string[] = [],
  path?: string,
) {
  const address = path
    ? new URL(path, href)
    : new URL(`/api/sync?page=${encodeURIComponent(pageId)}`, href);
  address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
  // Plain Automerge sync (sync/wire.ts), the only sync the host speaks.
  address.searchParams.set("sync", "automerge");
  address.searchParams.set("formats", BUILD_FORMATS);
  address.searchParams.set("view_state", "1");
  if (activityEpoch) address.searchParams.set("activity_epoch", activityEpoch);
  if (features.length) address.searchParams.set("schema_features", [...features].sort().join(","));
  return address;
}
