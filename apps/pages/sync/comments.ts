import { REJECTION, admitCommentChanges } from "../model/comment-authority.ts";
import { Refusal } from "./host.ts";

export type HostConnection = import("./host.ts").HostConnection;
export type HostDocument = import("./host.ts").HostDocument;
export type HostAutomergeDoc = import("./host.ts").HostAutomergeDoc;
export type ActorPrincipalLookup = import("./host.ts").ActorPrincipalLookup;

const NON_BLOCKING: readonly string[] = [
  REJECTION.MISSING_DEPENDENCIES,
  REJECTION.INVALID_PRINCIPAL,
  REJECTION.MALFORMED_CHANGE,
  REJECTION.OUTDATED_FORM,
  REJECTION.UNSUPPORTED_FEATURE,
  REJECTION.MERGE_CONFLICT,
];

/**
 * Codes that mean the principal authored a change the comment rules forbid.
 */
export const BLOCKING: Set<string> = new Set(
  Object.values(REJECTION).filter((code) => !NON_BLOCKING.includes(code)),
);

/**
 * Admission for a comments document, with SyncHost's `admit` signature: the
 * comment rules (model/comment-authority.ts), run on the changes a sync
 * message would add, before anything is stored. The caller routes only
 * comments documents here; the worker's comments type module does
 * (worker/document-modules.ts). A blocking refusal is fatal; the host's
 * `refused` hook records the block. `isBlocked` says whether a principal's
 * comment writes are already blocked.
 */
export function commentAdmission({
  isBlocked = () => false,
}: { isBlocked?: (conn: HostConnection) => boolean } = {}): (
  conn: HostConnection,
  _doc: HostDocument,
  live: HostAutomergeDoc,
  fresh: Uint8Array[],
  _preview: HostAutomergeDoc,
  actorPrincipal: ActorPrincipalLookup,
) => HostAutomergeDoc {
  return (conn, _doc, live, fresh, _preview, actorPrincipal) => {
    if (isBlocked(conn))
      throw new Refusal("comments_blocked", "Comment writes are blocked for this account", {
        fatal: true,
      });
    // Use the host's own BUILD_FEATURES (default), never client-declared
    // `conn.features`: a client cannot authorize itself to stamp an unknown
    // feature onto the comments document.
    const result = admitCommentChanges(live, fresh, conn.principal ?? "", {
      ...(conn.role !== undefined && { role: conn.role }),
      actorPrincipal,
    });
    if (!result.ok)
      throw new Refusal(result.reason.code, result.reason.message, {
        fatal: BLOCKING.has(result.reason.code),
      });
    return result.next as HostAutomergeDoc;
  };
}
