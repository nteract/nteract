// @ts-check
import * as A from "@automerge/automerge";
import { compareGrantGenerations, parseGrantGeneration } from "../shared/grant-generation.mjs";
import { mergeLocalEdits, readLocalEdits } from "./local-edits.mjs";
import {
  archiveSnapshot,
  decoder,
  encoder,
  key,
  store,
  withGrantRevision,
  withOwnership,
} from "./local-catalog.mjs";
export { listLocalPages, retireLocalPage } from "./local-catalog.mjs";

/**
 * @typedef {import("./local-catalog.mjs").LocalIdentity} LocalIdentity
 * @typedef {import("./local-catalog.mjs").LocalAccessRecord} LocalAccessRecord
 * @typedef {import("./local-catalog.mjs").LocalCatalogRecord} LocalCatalogRecord
 */

const accessChanged = () =>
  Object.assign(Error("Page access changed in another tab; your draft is kept locally"), {
    code: "LOCAL_PAGE_ACCESS_CHANGED",
    status: 409,
  });
const pageDeleted = () =>
  Object.assign(Error("Page was deleted"), { code: "LOCAL_PAGE_DELETED", status: 410 });
const accessRevoked = () =>
  Object.assign(
    Error("You no longer have access to this Page; its local copy is in the recovery archive"),
    { code: "LOCAL_PAGE_REVOKED", status: 403 },
  );

/** Whether the stored record names an actor of a replica other than
 * `replica` that the incoming write's localEdits don't. A record without
 * readable localEdits on either side gives no answer: false.
 * @param {LocalCatalogRecord} stored
 * @param {LocalCatalogRecord} page
 * @param {string | undefined} replica
 * @returns {boolean} */
function unseenReplica(stored, page, replica) {
  const previous = readLocalEdits(stored.localEdits);
  const next = readLocalEdits(page.localEdits);
  if (!previous || !next) return false;
  const seen = new Set(next.actors.map((entry) => entry.actor));
  return previous.actors.some((entry) => entry.replica !== replica && !seen.has(entry.actor));
}

// Retire the previous key's cache without importing its potentially unaccepted
// edits into a new signer. Retired snapshots remain separate recovery records.
/**
 * @param {LocalIdentity | null | undefined} identity
 * @param {LocalCatalogRecord} page
 * @param {LocalAccessRecord & { revision: number }} access
 * @param {string} replicaKey
 * @returns {Promise<LocalCatalogRecord>}
 */
export async function prepareLocalPageReload(identity, page, access, replicaKey) {
  if (!identity?.principal || identity.principal !== page.principal)
    throw Error("Local Page account does not match");
  return store.run("readwrite", (records, done, fail) => {
    const request = records.get(key(identity, page.page_id));
    request.onsuccess = () => {
      try {
        /** @type {LocalCatalogRecord} */
        const previous = request.result ? JSON.parse(decoder.decode(request.result)) : page;
        if (previous.deleted) throw pageDeleted();
        if (previous.revoked) throw accessRevoked();
        // Host-verified replacement is a compare-and-swap on the observed
        // source. Project and direct generations have no shared numeric clock.
        if (
          previous.replicaKey &&
          previous.replicaKey !== page.replicaKey &&
          previous.replicaKey !== replicaKey
        )
          throw accessChanged();
        const before = parseGrantGeneration(previous.access?.generation);
        const after = parseGrantGeneration(access.generation);
        const order = compareGrantGenerations(previous.access?.generation, access.generation);
        if (
          order === 1 ||
          (order === null && before?.source === "project" && after?.project === before.project)
        )
          throw accessChanged();
        if ((previous.access?.revision ?? 0) > access.revision) throw accessChanged();
        let sequence = previous.recovery_sequence ?? 0;
        if (previous.snapshot) archiveSnapshot(records, identity, previous, ++sequence);
        if (page.snapshot && page.snapshot !== previous.snapshot)
          archiveSnapshot(records, identity, page, ++sequence);
        const next = /** @type {LocalCatalogRecord} */ (
          withOwnership(
            withGrantRevision(
              {
                ...previous,
                recovery_sequence: sequence,
                access,
                replicaKey,
                resetReplica: true,
                pending: false,
                canWrite: false,
                snapshot: undefined,
              },
              previous,
              { access },
            ),
            previous,
          )
        );
        records.put(encoder.encode(JSON.stringify(next)), key(identity, page.page_id));
        done(next);
      } catch (error) {
        fail(error);
      }
    };
    return request;
  });
}
/**
 * @param {LocalIdentity | null | undefined} identity
 * @param {string} pageId
 * @returns {Promise<LocalCatalogRecord[]>}
 */
export async function listLocalRecoveries(identity, pageId) {
  if (!identity?.principal) return [];
  const keys = await store.list(`recovery/${encodeURIComponent(identity.principal)}/${pageId}/`);
  const records = await Promise.all(
    keys.map(async (key) =>
      /** @type {LocalCatalogRecord} */ (
        JSON.parse(decoder.decode(/** @type {Uint8Array} */ (await store.load(key))))
      ),
    ),
  );
  // The transaction-owned sequence orders same-millisecond archives across tabs.
  return records.sort(
    (a, b) =>
      (a.recovery_sequence ?? 0) - (b.recovery_sequence ?? 0) ||
      (a.archived_at ?? a.updated_at ?? "").localeCompare(b.archived_at ?? b.updated_at ?? ""),
  );
}

/**
 * @param {Uint8Array} value
 * @returns {string}
 */
export function encodeSnapshot(value) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}
/**
 * @param {string} value
 * @returns {Uint8Array}
 */
export function decodeSnapshot(value) {
  return Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
}
/** The stored checkpoint, or null. A deletion or access marker
 * (retireLocalPage) reads as null unless `markers` asks for it.
 * @param {LocalIdentity | null | undefined} identity
 * @param {string} pageId
 * @param {{ markers?: boolean }} [options]
 * @returns {Promise<LocalCatalogRecord | null>} */
export async function readLocalPage(identity, pageId, { markers = false } = {}) {
  if (!identity?.principal) return null;
  const value = await store.load(key(identity, pageId));
  if (!value) return null;
  /** @type {LocalCatalogRecord} */
  const page = JSON.parse(decoder.decode(value));
  if (page.principal !== identity.principal || page.page_id !== pageId)
    throw Error("Local Page account does not match");
  return (page.deleted || page.revoked) && !markers ? null : page;
}
/** Write a checkpoint, merging it into the stored one. `replica` is the
 * writing session's replica; it decides that replica's localEdits entries
 * (local-edits.mjs). `regrant` says the host has just verified this account's
 * access, so the checkpoint may replace an access marker. `replace` says the
 * stored copy had no checkpoint this build can read and was discarded: the
 * host's copy replaces it without a merge. A marker still wins. `covers` is
 * an earlier snapshot string whose history `page.snapshot` holds; when the
 * stored snapshot is exactly that string, the merge check loads neither.
 * @param {LocalIdentity | null | undefined} identity
 * @param {LocalCatalogRecord} page
 * @param {{ replica?: string; regrant?: boolean; replace?: boolean; covers?: string }} [options]
 * @returns {Promise<LocalCatalogRecord>} */
export async function writeLocalPage(
  identity,
  page,
  { replica, regrant = false, replace = false, covers } = {},
) {
  if (!identity?.principal || page.principal !== identity.principal)
    throw Error("Local Page account does not match");
  // Cache checkpoints are shared by independent tab replicas. Merge inside one
  // IndexedDB transaction so a slower tab cannot overwrite another draft's
  // unsynced history. Per-tab replica databases remain the live storage owners.
  const result = await store.run(
    "readwrite",
    /**
     * @param {IDBObjectStore} records
     * @param {(value: LocalCatalogRecord | { accessChanged: true } | { revoked: true }) => void} done
     * @param {(cause: unknown) => void} fail
     */
    (records, done, fail) => {
      const request = records.get(key(identity, page.page_id));
      request.onsuccess = () => {
        try {
          /** @type {LocalCatalogRecord} */
          let next = { ...page };
          /** @type {LocalCatalogRecord | undefined} */
          const stored = request.result ? JSON.parse(decoder.decode(request.result)) : undefined;
          if (stored) {
            const previous = stored;
            // A deletion occupies this same key permanently. IndexedDB serializes
            // these read/write transactions across tabs, so an older checkpoint
            // can neither replace the marker nor recreate a forgotten Page.
            if (previous.deleted) throw pageDeleted();
            if (previous.revoked) {
              // Only a host-verified open replaces an access marker. Any other
              // writer is a tab that hasn't seen the refusal yet: keep its
              // copy beside the others, then report the refusal.
              if (regrant) {
                const next = /** @type {LocalCatalogRecord} */ (
                  withOwnership(
                    withGrantRevision(
                      { ...page, recovery_sequence: previous.recovery_sequence ?? 0 },
                      page,
                    ),
                    previous,
                  )
                );
                delete next.registrationSupersedes;
                records.put(encoder.encode(JSON.stringify(next)), key(identity, page.page_id));
                done(next);
                return;
              }
              const sequence = (previous.recovery_sequence ?? 0) + 1;
              if (page.snapshot) {
                archiveSnapshot(records, identity, { ...page, retired: "access" }, sequence);
                records.put(
                  encoder.encode(JSON.stringify({ ...previous, recovery_sequence: sequence })),
                  key(identity, page.page_id),
                );
              }
              done({ revoked: true });
              return;
            }
            if (replace) {
              const next = /** @type {LocalCatalogRecord} */ (
                withOwnership(
                  withGrantRevision(
                    { ...page, recovery_sequence: previous.recovery_sequence ?? 0 },
                    page,
                  ),
                  previous,
                )
              );
              delete next.registrationSupersedes;
              records.put(encoder.encode(JSON.stringify(next)), key(identity, page.page_id));
              done(next);
              return;
            }
            if (previous.document_id !== page.document_id)
              throw Error("Local Page document identity does not match");
            // A delayed writer from a retired grant must not merge its old history
            // back into the current grant's checkpoint. Commit a recovery copy,
            // then report the mismatch after the transaction has completed.
            if (previous.replicaKey && previous.replicaKey !== page.replicaKey) {
              const sequence = (previous.recovery_sequence ?? 0) + 1;
              archiveSnapshot(records, identity, page, sequence);
              records.put(
                encoder.encode(JSON.stringify({ ...previous, recovery_sequence: sequence })),
                key(identity, page.page_id),
              );
              done({ accessChanged: true });
              return;
            }
            next = {
              ...page,
              registered: previous.registered || page.registered,
              // Independent tabs may choose different nonces concurrently. The
              // first stored registration wins; every tab sends that exact body.
              ...(previous.registration?.nonce &&
                (previous.registered ||
                  page.registrationSupersedes !== previous.registration.nonce) && {
                  registration: previous.registration,
                }),
              recovery_sequence: previous.recovery_sequence ?? 0,
            };
            if (
              (previous.access?.revision ?? -1) > (page.access?.revision ?? -1) ||
              ((previous.access?.revision ?? -1) === (page.access?.revision ?? -1) &&
                previous.access?.role === "none")
            )
              next = { ...next, access: previous.access, canWrite: false };
            let diverged = false;
            if (
              !previous.resetReplica &&
              previous.snapshot !== page.snapshot &&
              // The writer vouches that its snapshot holds the stored one's
              // history: nothing to merge, and nothing to load.
              !(covers !== undefined && previous.snapshot === covers)
            ) {
              /** @type {A.Doc<{ title?: string }>} */
              const incoming = A.load(decodeSnapshot(/** @type {string} */ (page.snapshot)));
              /** @type {A.Doc<{ title?: string }>} */
              const existing = A.load(decodeSnapshot(/** @type {string} */ (previous.snapshot)));
              if (!A.hasHeads(incoming, A.getHeads(existing))) {
                diverged = true;
                const merged = A.merge(incoming, existing);
                next = {
                  ...next,
                  snapshot: encodeSnapshot(A.save(merged)),
                  title: merged.title,
                  pending: true,
                };
              }
            }
            // The comments document merges the same way, independently: a
            // slower tab's checkpoint never drops another tab's comments.
            if (
              !previous.resetReplica &&
              previous.comments_snapshot &&
              previous.comments_snapshot !== page.comments_snapshot &&
              previous.comments_document_id ===
                (page.comments_document_id ?? previous.comments_document_id)
            ) {
              const existing = A.load(decodeSnapshot(previous.comments_snapshot));
              const incoming = page.comments_snapshot
                ? A.load(decodeSnapshot(page.comments_snapshot))
                : undefined;
              if (!incoming || !A.hasHeads(incoming, A.getHeads(existing))) {
                const merged = incoming ? A.merge(incoming, existing) : existing;
                next = {
                  ...next,
                  comments_snapshot: encodeSnapshot(A.save(merged)),
                  comments_document_id: previous.comments_document_id,
                  comment_saved_heads: page.comment_saved_heads ?? previous.comment_saved_heads,
                  pending: true,
                };
              }
            }
            // Which edits are this browser's own survives every checkpoint
            // write, including a slower tab's (local-edits.mjs).
            const mergeOptions = { diverged, replica };
            const localEdits = mergeLocalEdits(previous.localEdits, page.localEdits, mergeOptions);
            if (localEdits) next = { ...next, localEdits };
            // A writer clears the pending flag only for edits it knew of. One
            // that never saw another replica's actor can't vouch that its
            // edits were acknowledged; that replica's own writes, or a later
            // write by this one, decide it.
            if (previous.pending && !next.pending && unseenReplica(previous, page, replica))
              next = { ...next, pending: true };
          }
          // Which host grant the checkpoint belongs to: the highest readable
          // access revision its writers held. A refused writer never raises it.
          next = /** @type {LocalCatalogRecord} */ (
            withOwnership(withGrantRevision(next, stored, page), stored)
          );
          // The compare-and-swap authority is only for this checkpoint write;
          // stale tabs must explicitly reconcile before replacing another token.
          delete next.registrationSupersedes;
          records.put(encoder.encode(JSON.stringify(next)), key(identity, page.page_id));
          done(next);
        } catch (error) {
          fail(error);
        }
      };
      return request;
    },
  );
  if (result && "accessChanged" in result && result.accessChanged) throw accessChanged();
  if (result && "revoked" in result && result.revoked) throw accessRevoked();
  return /** @type {LocalCatalogRecord} */ (result);
}
