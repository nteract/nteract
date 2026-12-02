// @ts-check
import * as A from "@automerge/automerge";
import { threadsOf } from "../model/comments.mjs";
import { domainViewRole } from "./authz.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("./access.mjs").PageAcl} PageAcl
 * @typedef {import("./authz.mjs").LinkRole} LinkRole
 * @typedef {{
 *   trashed_at: string;
 *   trashed_by: string;
 *   reason: "page";
 *   root_page_id: string;
 *   receipt: unknown;
 * }} TrashRecord
 * @typedef {{
 *   pageId?: string;
 *   acl?: PageAcl | null;
 *   trash: TrashRecord;
 *   lifecycleRevision?: number;
 * }} TrashMetadata
 * @typedef {{
 *   principal: string;
 *   role: LinkRole;
 *   display_name?: string;
 *   email?: string;
 * }} TrashCollaborator
 * @typedef {"valid" | "invalid" | "expired" | "changed"} PreviewTokenStatus
 */

/** Host-owned Trash records and permanent-deletion previews.
 *
 * A trashed Page record keeps `deleted: true` (see pageState in access.mjs).
 * `trash` records who trashed it and when. Each trash record identifies its
 * root Page. This implementation trashes and restores individual Pages.
 * `lifecycleRevision` counts trash, restore and purge transitions.
 *
 * Retention: Trash has no automatic expiry. A Page stays in Trash until its
 * owner restores it or permanently deletes it.
 */
export const PURGE_PREVIEW_TTL_MS = 10 * 60 * 1000;
const TOKEN_PREFIX = "pp1";

/**
 * @param {{ pageId: string; principal: string; now: string; receipt: unknown }} input
 * @returns {TrashRecord}
 */
export function trashRecord({ pageId, principal, now, receipt }) {
  return {
    trashed_at: now,
    trashed_by: principal,
    reason: "page",
    root_page_id: pageId,
    receipt,
  };
}

/**
 * @param {{ trash: TrashRecord }} metadata
 */
export function publicTrash(metadata) {
  const trash = metadata.trash;
  return {
    state: "trashed",
    trashed_at: trash.trashed_at,
    trashed_by: trash.trashed_by,
    trash_root_id: trash.root_page_id,
    reason: trash.reason,
  };
}

/** Members in `acl` who lose access when what it guards is permanently
 * deleted, in principal order.
 * @param {PageAcl | null | undefined} acl
 * @returns {TrashCollaborator[]}
 */
export function collaboratorsOf(acl) {
  /** @type {TrashCollaborator[]} */
  const list = [];
  for (const [principal, member] of Object.entries(acl?.members ?? {})) {
    if (
      !member ||
      (member.role !== "viewer" && member.role !== "commenter" && member.role !== "editor")
    )
      continue;
    list.push({
      principal,
      role: member.role,
      ...(typeof member.displayName === "string" && { display_name: member.displayName }),
      ...(typeof member.email === "string" && { email: member.email }),
    });
  }
  return list.sort((a, b) => a.principal.localeCompare(b.principal));
}

/** How many of `acl`'s invitations are still pending at `now`.
 * @param {PageAcl | null | undefined} acl
 * @param {number} [now]
 * @returns {number}
 */
export const pendingInvitations = (acl, now = Date.now()) =>
  Object.values(acl?.invites ?? {}).filter((invite) => invite?.expiresAt > now).length;

/** The discussion deleted with a document: `commentsDoc` is its comments
 * document. A document the host doesn't open has `doc` null, and its counts
 * are null because nothing read them.
 * @param {PageDoc | null | undefined} doc
 * @param {unknown} commentsDoc
 * @returns {{ comment_threads: number | null; comment_count: number | null }}
 */
export function discussionOf(doc, commentsDoc) {
  const threads = doc
    ? /** @type {Array<{ messages?: Record<string, { deletedAt?: unknown }> } | null | undefined>} */ (
        Object.values(threadsOf(doc, commentsDoc))
      )
    : null;
  return {
    comment_threads: threads ? threads.length : null,
    comment_count: threads
      ? threads.reduce(
          (count, thread) =>
            count +
            Object.values(thread?.messages ?? {}).filter((message) => !message?.deletedAt).length,
          0,
        )
      : null,
  };
}

/** Collaborators who lose access when the Page is permanently deleted, and
 * the discussion deleted with it: `commentsDoc` is the Page's comments
 * document. A Page whose documents the host doesn't open has `doc` null: it
 * is described from its record and `title`, the title it last projected.
 * @param {{ acl?: PageAcl | null }} metadata
 * @param {PageDoc | null | undefined} doc
 * @param {unknown} commentsDoc
 * @param {unknown} [title]
 */
export function purgeImpact(metadata, doc, commentsDoc, title) {
  const shown = doc ? doc.title : title;
  return {
    title: typeof shown === "string" ? shown : "Untitled",
    ...discussionOf(doc, commentsDoc),
    collaborators: collaboratorsOf(metadata.acl),
    pending_invitations: pendingInvitations(metadata.acl),
    domain_view: metadata.acl?.domainView
      ? {
          domain: metadata.acl.domainView.domain,
          role: domainViewRole(metadata.acl.domainView),
        }
      : null,
    organization_access: metadata.acl?.organizationAccess
      ? {
          name: metadata.acl.organizationAccess.name,
          role: metadata.acl.organizationAccess.role,
        }
      : null,
  };
}

const encoder = new TextEncoder();
/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
const base64url = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
/**
 * @param {string} value
 * @returns {Uint8Array<ArrayBuffer>}
 */
const fromBase64url = (value) =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );

/**
 * @param {PagesDurableObjectStorage} storage
 * @returns {Promise<CryptoKey>}
 */
async function previewKey(storage) {
  const stored = await storage.get("host/purge-preview-secret");
  /** @type {Uint8Array<ArrayBuffer>} */
  let secret;
  if (stored instanceof Uint8Array && stored.byteLength === 32) {
    secret = new Uint8Array(stored);
  } else {
    secret = crypto.getRandomValues(new Uint8Array(32));
    await storage.put("host/purge-preview-secret", secret);
  }
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/** Everything a preview describes. Any change to it invalidates the token.
 * `doc` is null for a Page whose documents the host doesn't open: nothing
 * can change them, so the record alone binds the preview.
 * @param {TrashMetadata} metadata
 * @param {A.Doc<PageDoc> | null | undefined} doc
 * @param {string} principal
 * @returns {Promise<string>}
 */
function previewBinding(metadata, doc, principal) {
  return bindingOf({
    page: metadata.pageId,
    principal,
    heads: doc ? [...A.getHeads(doc)].sort() : null,
    acl: metadata.acl ?? null,
    trashed_at: metadata.trash.trashed_at,
    revision: metadata.lifecycleRevision ?? 0,
  });
}

/** A digest of `facts`: the state a deletion preview describes.
 * @param {unknown} facts
 * @returns {Promise<string>}
 */
export async function bindingOf(facts) {
  const bytes = encoder.encode(JSON.stringify(facts));
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** A preview token for `binding`, signed with this object's preview secret
 * and valid for PURGE_PREVIEW_TTL_MS.
 * @param {PagesDurableObjectStorage} storage
 * @param {string} binding
 * @param {number} [now]
 * @returns {Promise<{ preview_token: string; preview_expires_at: string }>}
 */
export async function issuePreviewToken(storage, binding, now = Date.now()) {
  const payload = { binding, expires_at: now + PURGE_PREVIEW_TTL_MS };
  const body = base64url(encoder.encode(JSON.stringify(payload)));
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", await previewKey(storage), encoder.encode(body)),
  );
  return {
    preview_token: `${TOKEN_PREFIX}.${body}.${base64url(signature)}`,
    preview_expires_at: new Date(payload.expires_at).toISOString(),
  };
}

/**
 * @param {PagesDurableObjectStorage} storage
 * @param {TrashMetadata} metadata
 * @param {A.Doc<PageDoc> | null | undefined} doc
 * @param {string} principal
 * @param {number} [now]
 * @returns {Promise<{ preview_token: string; preview_expires_at: string }>}
 */
export async function issuePurgePreview(storage, metadata, doc, principal, now = Date.now()) {
  return issuePreviewToken(storage, await previewBinding(metadata, doc, principal), now);
}

/** Check a preview token against the current record and document:
 * `valid`, `invalid` (malformed or forged), `expired`, or `changed`.
 * @param {PagesDurableObjectStorage} storage
 * @param {TrashMetadata} metadata
 * @param {A.Doc<PageDoc> | null | undefined} doc
 * @param {string} principal
 * @param {unknown} token
 * @param {number} [now]
 * @returns {Promise<PreviewTokenStatus>}
 */
export async function checkPurgePreview(
  storage,
  metadata,
  doc,
  principal,
  token,
  now = Date.now(),
) {
  return checkPreviewToken(storage, await previewBinding(metadata, doc, principal), token, now);
}

/** Check a preview token against the binding of the current state: `valid`,
 * `invalid` (malformed or forged), `expired`, or `changed`.
 * @param {PagesDurableObjectStorage} storage
 * @param {string} binding
 * @param {unknown} token
 * @param {number} [now]
 * @returns {Promise<PreviewTokenStatus>}
 */
export async function checkPreviewToken(storage, binding, token, now = Date.now()) {
  const [prefix, body, signature, extra] = typeof token === "string" ? token.split(".") : [];
  if (prefix !== TOKEN_PREFIX || !body || !signature || extra !== undefined) return "invalid";
  /** @type {{ binding?: unknown; expires_at?: unknown } | null} */
  let payload;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await previewKey(storage),
      fromBase64url(signature),
      encoder.encode(body),
    );
    if (!valid) throw Error("signature");
    payload = /** @type {{ binding?: unknown; expires_at?: unknown } | null} */ (
      JSON.parse(new TextDecoder().decode(fromBase64url(body)))
    );
  } catch {
    return "invalid";
  }
  const expiresAt = payload?.expires_at;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= now)
    return "expired";
  if (payload?.binding !== binding) return "changed";
  return "valid";
}
