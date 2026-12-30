import * as A from "@automerge/automerge";
import { threadsOf } from "../model/comments.ts";
import { domainViewRole, signedInLinkRole } from "./authz.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type PageAcl = import("./access.ts").PageAcl;
export type LinkRole = import("./authz.ts").LinkRole;
export type TrashRecord = {
  trashed_at: string;
  trashed_by: string;
  reason: "page";
  root_page_id: string;
  receipt: unknown;
};
export type TrashMetadata = {
  pageId?: string;
  acl?: PageAcl | null;
  trash: TrashRecord;
  lifecycleRevision?: number;
};
export type TrashCollaborator = {
  principal: string;
  role: LinkRole;
  display_name?: string;
  email?: string;
};
export type PreviewTokenStatus = "valid" | "invalid" | "expired" | "changed";

/** Host-owned Trash records and permanent-deletion previews.
 *
 * A trashed Page record keeps `deleted: true` (see pageState in access.ts).
 * `trash` records who trashed it and when. Each trash record identifies its
 * root Page. This implementation trashes and restores individual Pages.
 * `lifecycleRevision` counts trash, restore and purge transitions.
 *
 * Retention: Trash has no automatic expiry. A Page stays in Trash until its
 * owner restores it or permanently deletes it.
 */
export const PURGE_PREVIEW_TTL_MS = 10 * 60 * 1000;
const TOKEN_PREFIX = "pp1";

export function trashRecord<Receipt>({
  pageId,
  principal,
  now,
  receipt,
}: {
  pageId: string;
  principal: string;
  now: string;
  receipt: Receipt;
}): TrashRecord & { receipt: Receipt } {
  return {
    trashed_at: now,
    trashed_by: principal,
    reason: "page",
    root_page_id: pageId,
    receipt,
  };
}

export function publicTrash(metadata: { trash: TrashRecord }) {
  const trash = metadata.trash;
  return {
    state: "trashed",
    trashed_at: trash.trashed_at,
    trashed_by: trash.trashed_by,
    trash_root_id: trash.root_page_id,
    reason: trash.reason,
  };
}

/**
 * Members in `acl` who lose access when what it guards is permanently
 * deleted, in principal order.
 */
export function collaboratorsOf(acl: PageAcl | null | undefined): TrashCollaborator[] {
  const list: TrashCollaborator[] = [];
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

/**
 * How many of `acl`'s invitations are still pending at `now`.
 */
export const pendingInvitations = (
  acl: PageAcl | null | undefined,
  now: number = Date.now(),
): number => Object.values(acl?.invites ?? {}).filter((invite) => invite?.expiresAt > now).length;

/**
 * The discussion deleted with a document: `commentsDoc` is its comments
 * document. A document the host doesn't open has `doc` null, and its counts
 * are null because nothing read them.
 */
export function discussionOf(
  doc: PageDoc | A.Doc<Record<string, unknown>> | null | undefined,
  commentsDoc: unknown,
): { comment_threads: number | null; comment_count: number | null } {
  const threads = doc
    ? (Object.values(threadsOf(doc, commentsDoc)) as Array<
        { messages?: Record<string, { deletedAt?: unknown }> } | null | undefined
      >)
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

/**
 * Collaborators who lose access when the Page is permanently deleted, and
 * the discussion deleted with it: `commentsDoc` is the Page's comments
 * document. A Page whose documents the host doesn't open has `doc` null: it
 * is described from its record and `title`, the title it last projected.
 */
export function purgeImpact(
  metadata: { acl?: PageAcl | null },
  doc: PageDoc | A.Doc<Record<string, unknown>> | null | undefined,
  commentsDoc: unknown,
  title?: unknown,
) {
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
    signed_in_link: metadata.acl?.signedInLink
      ? { role: signedInLinkRole(metadata.acl.signedInLink) }
      : null,
  };
}

const encoder = new TextEncoder();

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const fromBase64url = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );

/** Where an object keeps the secret its previews are signed with. */
export type PreviewSecrets = {
  get(key: string): Promise<unknown>;
  put(key: string, value: Uint8Array): Promise<unknown>;
};

async function previewKey(storage: PreviewSecrets): Promise<CryptoKey> {
  const stored = await storage.get("host/purge-preview-secret");

  let secret: Uint8Array<ArrayBuffer>;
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

/**
 * Everything a preview describes. Any change to it invalidates the token.
 * `doc` is null for a Page whose documents the host doesn't open: nothing
 * can change them, so the record alone binds the preview. `tables` is the live
 * tables it names as deleted (page-tables.ts tablesBinding).
 */
function previewBinding(
  metadata: TrashMetadata,
  doc: A.Doc<unknown> | null | undefined,
  principal: string,
  tables: string | undefined,
): Promise<string> {
  return bindingOf({
    page: metadata.pageId,
    principal,
    heads: doc ? [...A.getHeads(doc)].sort() : null,
    acl: metadata.acl ?? null,
    trashed_at: metadata.trash.trashed_at,
    revision: metadata.lifecycleRevision ?? 0,
    ...(tables !== undefined && { tables }),
  });
}

/**
 * A digest of `facts`: the state a deletion preview describes.
 */
export async function bindingOf(facts: unknown): Promise<string> {
  const bytes = encoder.encode(JSON.stringify(facts));
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/**
 * A preview token for `binding`, signed with this object's preview secret
 * and valid for PURGE_PREVIEW_TTL_MS.
 */
export async function issuePreviewToken(
  storage: PreviewSecrets,
  binding: string,
  now: number = Date.now(),
): Promise<{ preview_token: string; preview_expires_at: string }> {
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

export async function issuePurgePreview(
  storage: PagesDurableObjectStorage,
  metadata: TrashMetadata,
  doc: A.Doc<unknown> | null | undefined,
  principal: string,
  tables?: string,
  now: number = Date.now(),
): Promise<{ preview_token: string; preview_expires_at: string }> {
  return issuePreviewToken(storage, await previewBinding(metadata, doc, principal, tables), now);
}

/**
 * Check a preview token against the current record and document:
 * `valid`, `invalid` (malformed or forged), `expired`, or `changed`.
 */
export async function checkPurgePreview(
  storage: PagesDurableObjectStorage,
  metadata: TrashMetadata,
  doc: A.Doc<unknown> | null | undefined,
  principal: string,
  token: unknown,
  tables?: string,
  now: number = Date.now(),
): Promise<PreviewTokenStatus> {
  return checkPreviewToken(
    storage,
    await previewBinding(metadata, doc, principal, tables),
    token,
    now,
  );
}

/**
 * Check a preview token against the binding of the current state: `valid`,
 * `invalid` (malformed or forged), `expired`, or `changed`.
 */
export async function checkPreviewToken(
  storage: PreviewSecrets,
  binding: string,
  token: unknown,
  now: number = Date.now(),
): Promise<PreviewTokenStatus> {
  const [prefix, body, signature, extra] = typeof token === "string" ? token.split(".") : [];
  if (prefix !== TOKEN_PREFIX || !body || !signature || extra !== undefined) return "invalid";

  let payload: { binding?: unknown; expires_at?: unknown } | null;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await previewKey(storage),
      fromBase64url(signature),
      encoder.encode(body),
    );
    if (!valid) throw Error("signature");
    payload = JSON.parse(new TextDecoder().decode(fromBase64url(body))) as {
      binding?: unknown;
      expires_at?: unknown;
    } | null;
  } catch {
    return "invalid";
  }
  const expiresAt = payload?.expires_at;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= now)
    return "expired";
  if (payload?.binding !== binding) return "changed";
  return "valid";
}
