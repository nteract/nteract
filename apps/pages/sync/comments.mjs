// @ts-check
import { REJECTION, admitCommentChanges } from "../model/comment-authority.mjs";
import { Refusal } from "./host.mjs";

/** @typedef {import("./host.mjs").HostConnection} HostConnection */
/** @typedef {import("./host.mjs").HostDocument} HostDocument */
/** @typedef {import("./host.mjs").HostAutomergeDoc} HostAutomergeDoc */
/** @typedef {import("./host.mjs").ActorPrincipalLookup} ActorPrincipalLookup */

/** @type {readonly string[]} */
const NON_BLOCKING = [
  REJECTION.MISSING_DEPENDENCIES,
  REJECTION.INVALID_PRINCIPAL,
  REJECTION.MALFORMED_CHANGE,
  REJECTION.OUTDATED_FORM,
];

/** Codes that mean the principal authored a change the comment rules forbid. @type {Set<string>} */
export const BLOCKING = new Set(
  Object.values(REJECTION).filter((code) => !NON_BLOCKING.includes(code)),
);

/**
 * Admission for a comments document, with SyncHost's `admit` signature: the
 * comment rules (model/comment-authority.mjs), run on the changes a sync
 * message would add, before anything is stored. The caller routes only
 * comments documents here; the worker's comments type module does
 * (worker/document-modules.mjs). A blocking refusal is fatal; the host's
 * `refused` hook records the block. `isBlocked` says whether a principal's
 * comment writes are already blocked.
 * @param {{ isBlocked?: (conn: HostConnection) => boolean }} [options]
 * @returns {(
 *   conn: HostConnection,
 *   _doc: HostDocument,
 *   live: HostAutomergeDoc,
 *   fresh: Uint8Array[],
 *   _preview: HostAutomergeDoc,
 *   actorPrincipal: ActorPrincipalLookup,
 * ) => HostAutomergeDoc}
 */
export function commentAdmission({ isBlocked = () => false } = {}) {
  return (conn, _doc, live, fresh, _preview, actorPrincipal) => {
    if (isBlocked(conn))
      throw new Refusal("comments_blocked", "Comment writes are blocked for this account", {
        fatal: true,
      });
    const result = admitCommentChanges(live, fresh, conn.principal ?? "", {
      role: conn.role,
      actorPrincipal,
      ...(conn.features && { features: conn.features }),
    });
    if (!result.ok)
      throw new Refusal(result.reason.code, result.reason.message, {
        fatal: BLOCKING.has(result.reason.code),
      });
    return /** @type {HostAutomergeDoc} */ (result.next);
  };
}
