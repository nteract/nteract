import * as A from "@automerge/automerge";
import { compareGrantGenerations, parseGrantGeneration } from "../shared/grant-generation.ts";
import { mergeLocalEdits, readLocalEdits } from "./local-edits.ts";
import {
  archiveSnapshot,
  decoder,
  encoder,
  key,
  store,
  withGrantRevision,
  withOwnership,
} from "./local-catalog.ts";
export { listLocalPages, retireLocalPage } from "./local-catalog.ts";

export type LocalIdentity = import("./local-catalog.ts").LocalIdentity;
export type LocalAccessRecord = import("./local-catalog.ts").LocalAccessRecord;
export type LocalCatalogRecord = import("./local-catalog.ts").LocalCatalogRecord;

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

/**
 * Whether the stored record names an actor of a replica other than
 * `replica` that the incoming write's localEdits don't. A record without
 * readable localEdits on either side gives no answer: false.
 */
function unseenReplica(
  stored: LocalCatalogRecord,
  page: LocalCatalogRecord,
  replica: string | undefined,
): boolean {
  const previous = readLocalEdits(stored.localEdits);
  const next = readLocalEdits(page.localEdits);
  if (!previous || !next) return false;
  const seen = new Set(next.actors.map((entry) => entry.actor));
  return previous.actors.some((entry) => entry.replica !== replica && !seen.has(entry.actor));
}

// Retire the previous key's cache without importing its potentially unaccepted
// edits into a new signer. Retired snapshots remain separate recovery records.

export async function prepareLocalPageReload(
  identity: LocalIdentity | null | undefined,
  page: LocalCatalogRecord,
  access: LocalAccessRecord & { revision: number },
  replicaKey: string,
): Promise<LocalCatalogRecord> {
  if (!identity?.principal || identity.principal !== page.principal)
    throw Error("Local Page account does not match");
  return store.run("readwrite", (records, done, fail) => {
    const request = records.get(key(identity, page.page_id));
    request.onsuccess = () => {
      try {
        const previous: LocalCatalogRecord = request.result
          ? JSON.parse(decoder.decode(request.result))
          : page;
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
          (order === null && before?.source === "project" && after?.project === before.project) ||
          (order === null && before?.source === "ancestor" && after?.ancestor === before.ancestor)
        )
          throw accessChanged();
        if ((previous.access?.revision ?? 0) > access.revision) throw accessChanged();
        let sequence = previous.recovery_sequence ?? 0;
        if (previous.snapshot) archiveSnapshot(records, identity, previous, ++sequence);
        if (page.snapshot && page.snapshot !== previous.snapshot)
          archiveSnapshot(records, identity, page, ++sequence);
        const next = withOwnership(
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
        ) as LocalCatalogRecord;
        records.put(encoder.encode(JSON.stringify(next)), key(identity, page.page_id));
        done(next);
      } catch (error) {
        fail(error);
      }
    };
    return request;
  });
}

export async function listLocalRecoveries(
  identity: LocalIdentity | null | undefined,
  pageId: string,
): Promise<LocalCatalogRecord[]> {
  if (!identity?.principal) return [];
  const keys = await store.list(`recovery/${encodeURIComponent(identity.principal)}/${pageId}/`);
  const records = await Promise.all(
    keys.map(
      async (key) =>
        JSON.parse(decoder.decode((await store.load(key)) as Uint8Array)) as LocalCatalogRecord,
    ),
  );
  // The transaction-owned sequence orders same-millisecond archives across tabs.
  return records.sort(
    (a, b) =>
      (a.recovery_sequence ?? 0) - (b.recovery_sequence ?? 0) ||
      (a.archived_at ?? a.updated_at ?? "").localeCompare(b.archived_at ?? b.updated_at ?? ""),
  );
}

export function encodeSnapshot(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodeSnapshot(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
}
/**
 * The stored checkpoint, or null. A deletion or access marker
 * (retireLocalPage) reads as null unless `markers` asks for it.
 */
export async function readLocalPage(
  identity: LocalIdentity | null | undefined,
  pageId: string,
  { markers = false }: { markers?: boolean } = {},
): Promise<LocalCatalogRecord | null> {
  if (!identity?.principal) return null;
  const value = await store.load(key(identity, pageId));
  if (!value) return null;

  const page: LocalCatalogRecord = JSON.parse(decoder.decode(value));
  if (page.principal !== identity.principal || page.page_id !== pageId)
    throw Error("Local Page account does not match");
  return (page.deleted || page.revoked) && !markers ? null : page;
}
/**
 * Write a checkpoint, merging it into the stored one. `replica` is the
 * writing session's replica; it decides that replica's localEdits entries
 * (local-edits.ts). `regrant` says the host has just verified this account's
 * access, so the checkpoint may replace an access marker. `replace` says the
 * stored copy had no checkpoint this build can read and was discarded: the
 * host's copy replaces it without a merge. A marker still wins. `covers` is
 * an earlier snapshot string whose history `page.snapshot` holds; when the
 * stored snapshot is exactly that string, the merge check loads neither.
 */
export async function writeLocalPage(
  identity: LocalIdentity | null | undefined,
  page: LocalCatalogRecord,
  {
    replica,
    regrant = false,
    replace = false,
    covers,
  }: { replica?: string; regrant?: boolean; replace?: boolean; covers?: string } = {},
): Promise<LocalCatalogRecord> {
  if (!identity?.principal || page.principal !== identity.principal)
    throw Error("Local Page account does not match");
  // Cache checkpoints are shared by independent tab replicas. Merge inside one
  // IndexedDB transaction so a slower tab cannot overwrite another draft's
  // unsynced history. Per-tab replica databases remain the live storage owners.
  const result = await store.run(
    "readwrite",

    (
      records: IDBObjectStore,
      done: (value: LocalCatalogRecord | { accessChanged: true } | { revoked: true }) => void,
      fail: (cause: unknown) => void,
    ) => {
      const request = records.get(key(identity, page.page_id));
      request.onsuccess = () => {
        try {
          let next: LocalCatalogRecord = { ...page };

          const stored: LocalCatalogRecord | undefined = request.result
            ? JSON.parse(decoder.decode(request.result))
            : undefined;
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
                const next = withOwnership(
                  withGrantRevision(
                    { ...page, recovery_sequence: previous.recovery_sequence ?? 0 },
                    page,
                  ),
                  previous,
                ) as LocalCatalogRecord;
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
              const next = withOwnership(
                withGrantRevision(
                  { ...page, recovery_sequence: previous.recovery_sequence ?? 0 },
                  page,
                ),
                previous,
              ) as LocalCatalogRecord;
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
              const incoming: A.Doc<{ title?: string }> = A.load(
                decodeSnapshot(page.snapshot as string),
              );

              const existing: A.Doc<{ title?: string }> = A.load(
                decodeSnapshot(previous.snapshot as string),
              );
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
            // write, including a slower tab's (local-edits.ts).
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
          next = withOwnership(withGrantRevision(next, stored, page), stored) as LocalCatalogRecord;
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
  return result as LocalCatalogRecord;
}
