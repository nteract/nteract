// @ts-check
// The local Page catalog in IndexedDB: one JSON record per Page this browser
// holds for an account. Listing and retiring Pages read and write JSON only,
// so the viewer shell imports this module without loading Automerge WASM.
// local-pages.mjs owns the snapshot reads and merges, through this module's
// one store instance.
import { LocalStore } from "./local-store.mjs";
import { compareGrantGenerations, replicaGrantGeneration } from "../shared/grant-generation.mjs";

/**
 * @typedef {{ principal: string }} LocalIdentity
 * @typedef {{
 *   role?: string;
 *   canRead?: boolean;
 *   revision?: number;
 *   generation?: unknown;
 *   trashed?: boolean;
 *   [key: string]: unknown;
 * }} LocalAccessRecord
 * @typedef {{
 *   principal: string;
 *   page_id: string;
 *   document_id?: string;
 *   title?: string;
 *   created_at?: string;
 *   updated_at?: string;
 *   pending?: boolean;
 *   registered?: boolean;
 *   registration?: { nonce?: string; [key: string]: unknown };
 *   registrationSupersedes?: string;
 *   owned?: boolean;
 *   access?: LocalAccessRecord;
 *   replicaKey?: string;
 *   resetReplica?: boolean;
 *   canWrite?: boolean;
 *   grant_revision?: number;
 *   recovery_sequence?: number;
 *   snapshot?: string;
 *   comments_snapshot?: string;
 *   comments_document_id?: string;
 *   comment_saved_heads?: unknown;
 *   comment_drafts?: unknown[];
 *   localEdits?: unknown;
 *   deleted?: boolean;
 *   revoked?: boolean;
 *   retired?: "access" | "deleted";
 *   archived_at?: string;
 *   [key: string]: unknown;
 * }} LocalCatalogRecord
 * @typedef {{
 *   page_id: string;
 *   title?: string;
 *   created_at?: string;
 *   updated_at: string;
 *   pending?: boolean;
 *   registered?: boolean;
 *   owned?: boolean;
 * }} LocalPageListEntry
 * @typedef {{ grant?: string; revision?: number }} LocalGrantRef
 */

export const store = new LocalStore({ database: "pages-local-catalog-v1" });
export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
/** @param {LocalIdentity} identity */
const prefix = (identity) => `account/${encodeURIComponent(identity.principal)}/`;
/**
 * @param {LocalIdentity} identity
 * @param {string} pageId
 */
export const key = (identity, pageId) => `${prefix(identity)}${pageId}`;

/**
 * @param {LocalIdentity | null | undefined} identity
 * @param {{ pendingOnly?: boolean }} [options]
 * @returns {Promise<LocalPageListEntry[]>}
 */
export async function listLocalPages(identity, { pendingOnly = false } = {}) {
  if (!identity?.principal) return [];
  const keys = await store.list(prefix(identity));
  const pages = await Promise.all(
    keys.map(async (key) => {
      const value = await store.load(key);
      return value ? /** @type {LocalCatalogRecord} */ (JSON.parse(decoder.decode(value))) : null;
    }),
  );
  return pages
    .filter(
      /** @returns {page is LocalCatalogRecord} */
      (page) =>
        page?.principal === identity.principal &&
        !page.deleted &&
        // An access marker holds no copy; its recovery records stay unlisted.
        !page.revoked &&
        // A local replica of a trashed Page is kept for restore; Trash lists it.
        !page.access?.trashed &&
        (!pendingOnly || Boolean(page.pending)),
    )
    .map(({ page_id, title, created_at, updated_at, pending, registered, owned, access }) => {
      // An entry written before `owned` existed answers from its stored grant.
      const own = typeof owned === "boolean" ? owned : ownershipOf(access);
      return {
        page_id,
        title,
        created_at,
        updated_at: updated_at ?? "",
        pending,
        registered,
        ...(own !== undefined && { owned: own }),
      };
    })
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}
/** Roles a Page host grants to an account that isn't the Page's owner. */
const MEMBER_ROLES = new Set(["editor", "commenter", "viewer"]);
/** What a grant says about whether this account owns the Page: true for
 * `owner`, false for a member role, and undefined for `none` or no grant. A
 * refused or paused grant (`none`) says nothing about whose Page it is.
 * @param {LocalAccessRecord | null | undefined} access
 * @returns {boolean | undefined} */
export const ownershipOf = (access) =>
  access?.role === "owner"
    ? true
    : typeof access?.role === "string" && MEMBER_ROLES.has(access.role)
      ? false
      : undefined;
/** `next` with `owned`: whether this account owns the Page, as the latest
 * grant that named a role said. A write whose grant is `none` keeps what the
 * stored entry recorded. With no such grant anywhere, `owned` is absent and
 * the copy lists as any local copy does (listing.mjs deviceRows).
 * @template {Record<string, unknown>} T
 * @param {T & { access?: LocalAccessRecord; owned?: boolean }} next
 * @param {{ access?: LocalAccessRecord; owned?: boolean } | null | undefined} stored
 * @returns {Omit<T, "owned"> & { owned?: boolean }} */
export function withOwnership(next, stored) {
  const owned = [
    ownershipOf(next.access),
    stored?.owned,
    next.owned,
    ownershipOf(stored?.access),
  ].find((value) => typeof value === "boolean");
  const { owned: _, ...rest } = next;
  return owned === undefined ? rest : { ...rest, owned };
}
/** The grant of this account's stored checkpoint, `{ grant, revision }`
 * (its replica key and grant revision), or undefined.
 * @param {LocalIdentity | null | undefined} identity
 * @param {string} pageId
 * @returns {Promise<LocalGrantRef | undefined>} */
export async function readLocalGrant(identity, pageId) {
  if (!identity?.principal) return undefined;
  const value = await store.load(key(identity, pageId));
  if (!value) return undefined;
  /** @type {LocalCatalogRecord} */
  const page = JSON.parse(decoder.decode(value));
  if (page.principal !== identity.principal) return undefined;
  return { grant: page.replicaKey, revision: page.grant_revision };
}
/** Where a stored entry stands against the grant a session holds or a
 * record was read under (`grant` is its replica key, `revision` its grant
 * revision): `missing`, `deleted` or `revoked` (a retirement marker),
 * `replaced` (another grant's entry: a different replica key, or a greater
 * `grant_revision`, as when company sharing comes back on `0:reader`), or
 * `current`. A field either side lacks never makes the entry another grant's.
 * @param {LocalCatalogRecord | null | undefined} entry
 * @param {LocalGrantRef} [ref]
 * @returns {"missing" | "deleted" | "revoked" | "replaced" | "current"} */
export function entryStanding(entry, { grant, revision } = {}) {
  if (!entry) return "missing";
  if (entry.deleted) return "deleted";
  if (entry.revoked) return "revoked";
  if (
    typeof entry.replicaKey === "string" &&
    typeof grant === "string" &&
    entry.replicaKey !== grant
  )
    return "replaced";
  if (
    typeof entry.grant_revision === "number" &&
    Number.isSafeInteger(entry.grant_revision) &&
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    entry.grant_revision > revision
  )
    return "replaced";
  return "current";
}
/** The host access revision a readable grant carries, or undefined.
 * @param {LocalAccessRecord | null | undefined} access
 * @returns {number | undefined} */
export const grantRevisionOf = (access) =>
  access?.canRead && typeof access.revision === "number" && Number.isSafeInteger(access.revision)
    ? access.revision
    : undefined;
/** `next` with `grant_revision`: the highest readable grant revision any
 * writer of this entry held, or none when no writer reported one.
 * @template {Record<string, unknown>} T
 * @param {T & { grant_revision?: number }} next
 * @param {...({ grant_revision?: number; access?: LocalAccessRecord } | null | undefined)} sources
 * @returns {Omit<T, "grant_revision"> & { grant_revision?: number }} */
export function withGrantRevision(next, ...sources) {
  const revisions = sources
    .flatMap((source) => [source?.grant_revision, grantRevisionOf(source?.access)])
    .filter(
      /** @returns {value is number} */
      (value) => typeof value === "number" && Number.isSafeInteger(value),
    );
  const { grant_revision: _, ...rest } = next;
  return revisions.length ? { ...rest, grant_revision: Math.max(...revisions) } : rest;
}
/**
 * Record that the Page host moved this account's Page to Trash: the stored
 * entry's access gains `trashed: true`, so the library stops listing it
 * (listLocalPages) and Trash lists it instead. Everything else stays,
 * snapshot, `pending` and `localEdits` included, so the copy is there to
 * restore. A host-verified checkpoint written after a restore carries the
 * untrashed grant and lists the copy again (writeLocalPage).
 *
 * Call it only on the host's answer that the Page is in this account's
 * Trash, after this tab's sessions of the Page have closed, so their final
 * checkpoint lands first. `grant` and `revision` are the grant the caller
 * held (entryStanding). Nothing is written for a missing entry, another
 * account's entry, a deletion or access marker, or a newer grant's entry.
 * Resolves with the stored entry, or null when nothing was written.
 * @param {LocalIdentity | null | undefined} identity
 * @param {string} pageId
 * @param {LocalGrantRef} [ref]
 * @returns {Promise<LocalCatalogRecord | null>}
 */
export async function markLocalPageTrashed(identity, pageId, { grant, revision } = {}) {
  if (!identity?.principal) return null;
  return store.run("readwrite", (records, done, fail) => {
    const request = records.get(key(identity, pageId));
    request.onsuccess = () => {
      try {
        /** @type {LocalCatalogRecord | null} */
        const previous = request.result ? JSON.parse(decoder.decode(request.result)) : null;
        if (
          !previous ||
          previous.principal !== identity.principal ||
          previous.page_id !== pageId ||
          entryStanding(previous, { grant, revision }) !== "current"
        ) {
          done(null);
          return;
        }
        /** @type {LocalCatalogRecord} */
        const next = { ...previous, access: { ...previous.access, trashed: true } };
        records.put(encoder.encode(JSON.stringify(next)), key(identity, pageId));
        done(next);
      } catch (error) {
        fail(error);
      }
    };
    return request;
  });
}
/**
 * @param {LocalIdentity} identity
 * @param {string} pageId
 */
const recoveryKey = (identity, pageId) =>
  `recovery/${encodeURIComponent(identity.principal)}/${pageId}/${crypto.randomUUID()}`;
/** Add one recovery record for `page` inside a readwrite transaction.
 * `sequence` orders records written across tabs.
 * @param {IDBObjectStore} records
 * @param {LocalIdentity} identity
 * @param {LocalCatalogRecord} page
 * @param {number} sequence */
export function archiveSnapshot(records, identity, page, sequence) {
  records.put(
    encoder.encode(
      JSON.stringify({
        ...page,
        recovery_sequence: sequence,
        archived_at: new Date().toISOString(),
      }),
    ),
    recoveryKey(identity, page.page_id),
  );
}

/** Persist a capture once, without reading or changing the active checkpoint.
 * The caller retains this exact payload on retry, including after a lost ack.
 * An archive survives reload; it is not a receipt from the Page host.
 * @param {LocalIdentity | null | undefined} identity
 * @param {LocalCatalogRecord & {
 *   capture_id: string;
 *   heads: unknown[];
 *   comment_heads: unknown[];
 * }} copy
 * @returns {Promise<LocalCatalogRecord>} */
export async function saveRecoveryCopy(identity, copy) {
  if (!identity?.principal || copy.principal !== identity.principal)
    throw Error("Local Page account does not match");
  if (
    !copy.capture_id ||
    !copy.page_id ||
    !copy.document_id ||
    !copy.snapshot ||
    !copy.comments_document_id ||
    !copy.comments_snapshot ||
    !Array.isArray(copy.heads) ||
    !Array.isArray(copy.comment_heads)
  )
    throw Error("Recovery requires both native documents, their IDs and heads");
  const archiveKey = `recovery/${encodeURIComponent(identity.principal)}/${copy.page_id}/capture-${encodeURIComponent(copy.capture_id)}`;
  const json = JSON.stringify(copy);
  return store.run("readwrite", (records, done, fail) => {
    const request = records.get(archiveKey);
    request.onsuccess = () => {
      try {
        if (request.result && decoder.decode(request.result) !== json)
          throw Error("Recovery capture ID already names another copy");
        if (!request.result) records.put(encoder.encode(json), archiveKey);
        done(JSON.parse(json));
      } catch (error) {
        fail(error);
      }
    };
    return request;
  });
}

/**
 * Move this account's local copy of a Page into the recovery archive and leave
 * a marker in its place, so nothing renders the copy again. `reason` is
 * `access` (the host refused this account) or `deleted` (the Page is gone,
 * including a permanent deletion from Trash). `snapshot` is the live
 * replica's, which can hold edits the stored checkpoint lacks.
 * `comments_snapshot` is the live replica's comments document, which holds
 * its comments, unsent ones included, and `comments_document_id` names it.
 * The stored checkpoint carries its own pair, so every record holds both
 * documents. The live copy is archived when either document differs from the
 * stored one. `drafts` are unsent comment drafts from the UI: they ride on
 * the last record archived here, or on a record of their own.
 *
 * A deletion marker is permanent. An access marker records only identity: the
 * next checkpoint written with `regrant` (a host-verified open) replaces it,
 * and every other write archives its snapshot and fails with
 * LOCAL_PAGE_REVOKED. With nothing stored and nothing to archive, an access
 * refusal writes nothing.
 *
 * `grant` is the replica key the refused session opened under and
 * `revision` the host access revision it last held. The stored entry belongs
 * to a newer grant when its replica key names a later comparable generation, or
 * its `grant_revision` (writeLocalPage) is greater: company sharing and owner
 * access stay at generation 0 and change only the revision. Then the refusal
 * is stale for it. Different incomparable sources also keep the stored entry;
 * only a fresh host lookup may replace that grant. Only the caller's copy and drafts are archived, the
 * entry keeps its content and grant fields, and no marker is written. A field
 * either side lacks, such as a legacy entry's `grant_revision`, never makes
 * the entry newer.
 *
 * Everything lands in one transaction, the entry's advanced
 * `recovery_sequence` included, so later archives sort after these. Resolves
 * with the marker, `{ superseded: true }` for a newer grant's entry, or null.
 * @param {LocalIdentity | null | undefined} identity
 * @param {string} pageId
 * @param {{
 *   reason?: "access" | "deleted";
 *   snapshot?: string;
 *   title?: string;
 *   drafts?: unknown[];
 *   grant?: string;
 *   revision?: number;
 *   comments_snapshot?: string;
 *   comments_document_id?: string;
 * }} [options]
 * @returns {Promise<LocalCatalogRecord | { superseded: true } | null>}
 */
export async function retireLocalPage(
  identity,
  pageId,
  {
    reason,
    snapshot,
    title,
    drafts,
    grant,
    revision,
    comments_snapshot: commentsSnapshot,
    comments_document_id: commentsDocumentId,
  } = {},
) {
  if (!identity?.principal) throw Error("Local Page account does not match");
  if (reason !== "access" && reason !== "deleted") throw Error("Unknown retirement reason");
  return store.run("readwrite", (records, done, fail) => {
    const request = records.get(key(identity, pageId));
    request.onsuccess = () => {
      try {
        /** @type {LocalCatalogRecord | null} */
        const previous = request.result ? JSON.parse(decoder.decode(request.result)) : null;
        if (previous && (previous.principal !== identity.principal || previous.page_id !== pageId))
          throw Error("Local Page account does not match");
        let sequence = previous?.recovery_sequence ?? 0;
        /** @type {LocalCatalogRecord} */
        const base = previous ?? { principal: identity.principal, page_id: pageId };
        // A marker names no grant. A newer grant's entry can be its reset
        // marker, before that grant's first checkpoint.
        const order = compareGrantGenerations(
          replicaGrantGeneration(previous?.replicaKey),
          replicaGrantGeneration(grant),
        );
        const superseded =
          !!previous &&
          !previous.deleted &&
          !previous.revoked &&
          (order === 1 ||
            (order === null &&
              Boolean(previous.replicaKey) &&
              Boolean(grant) &&
              previous.replicaKey !== grant) ||
            (typeof previous.grant_revision === "number" &&
              Number.isSafeInteger(previous.grant_revision) &&
              typeof revision === "number" &&
              Number.isSafeInteger(revision) &&
              previous.grant_revision > revision));
        /** @type {LocalCatalogRecord[]} */
        const copies = [];
        if (previous?.snapshot && !superseded) copies.push({ ...previous, retired: reason });
        // The live copy's comments are its own. Without them, it keeps the
        // stored checkpoint's, unless that belongs to a newer grant.
        const {
          comments_snapshot: storedComments,
          comments_document_id: storedCommentsId,
          comment_saved_heads: _,
          ...liveBase
        } = base;
        const liveComments = commentsSnapshot
          ? {
              comments_snapshot: commentsSnapshot,
              comments_document_id: commentsDocumentId ?? storedCommentsId,
            }
          : !superseded && storedComments
            ? { comments_snapshot: storedComments, comments_document_id: storedCommentsId }
            : {};
        if (
          snapshot &&
          (snapshot !== previous?.snapshot ||
            (commentsSnapshot !== undefined && commentsSnapshot !== storedComments))
        )
          copies.push({
            ...liveBase,
            ...(title !== undefined && { title }),
            snapshot,
            ...liveComments,
            retired: reason,
          });
        if (drafts?.length) {
          if (copies.length) copies[copies.length - 1].comment_drafts = drafts;
          else
            copies.push({
              principal: identity.principal,
              page_id: pageId,
              ...(base.title !== undefined && { title: base.title }),
              comment_drafts: drafts,
              retired: reason,
            });
        }
        for (const copy of copies) archiveSnapshot(records, identity, copy, ++sequence);
        if (superseded) {
          if (copies.length)
            records.put(
              encoder.encode(JSON.stringify({ ...previous, recovery_sequence: sequence })),
              key(identity, pageId),
            );
          done({ superseded: true });
          return;
        }
        /** @type {LocalCatalogRecord | undefined} */
        let marker;
        if (previous?.deleted || reason === "deleted")
          marker = {
            principal: identity.principal,
            page_id: pageId,
            deleted: true,
            recovery_sequence: sequence,
          };
        else if (previous || copies.length)
          marker = {
            principal: identity.principal,
            page_id: pageId,
            ...(base.document_id && { document_id: base.document_id }),
            revoked: true,
            recovery_sequence: sequence,
          };
        if (marker) records.put(encoder.encode(JSON.stringify(marker)), key(identity, pageId));
        done(marker ?? null);
      } catch (error) {
        fail(error);
      }
    };
    return request;
  });
}
