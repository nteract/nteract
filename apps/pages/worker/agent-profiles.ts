// User-registered agent profiles and custom R2 avatars.
//
// Normative in D1 (`pages_agent_profiles`, keyed by `(principal, slug)`): no
// Durable Object backs this table, and no reconcile pass may clear or rewrite
// its rows. Avatar image bytes live in `PAGES_ASSETS` (R2) under
// `agent-avatars/<avatar_id>` where `<avatar_id>` is an opaque random ID
// (`av_<22 base64url chars>`), so replacing or deleting an avatar rotates the
// URL and removes the previous R2 object (cached responses expire within 24h).

import {
  AGENT_AVATAR_MAX_BYTES,
  AGENT_AVATAR_MAX_DIMENSION,
  AGENT_DISPLAY_NAME_MAX,
  AGENT_PROFILE_LIMIT,
  agentAvatarPath,
  isAgentAvatarId,
  normalizeAgentSlug,
} from "../shared/agent-avatars.ts";
import { base64 } from "../shared/base64.ts";
import { normalizeAgentIcon } from "../shared/client-provenance.ts";
import { ImageValidationError, inspectImage } from "../shared/inspect-image.ts";
import { isMap } from "../model/view-record.ts";
import {
  lookupAgentAvatars,
  lookupAgentProfile,
  readyAgentProfiles,
  type ResolvedAgentProfile,
  type StoredAgentProfile,
} from "./agent-profiles-store.ts";
import { authenticate, HttpError, json, type AuthenticatedPagesIdentity } from "./auth.ts";
import { BodyTooLargeError, readBoundedBytes, readBoundedText } from "./http-safety.ts";

export { lookupAgentAvatars, lookupAgentProfile };
export type { ResolvedAgentProfile, StoredAgentProfile };

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesR2Bucket = import("../types/pages.d.ts").PagesR2Bucket;
export type AgentProfilesEnv = PagesEnv & {
  DB?: PagesD1Database;
  PAGES_ASSETS?: PagesR2Bucket;
};

const ALLOWED_AVATAR_TYPES = new Set(["image/png", "image/webp"]);
const SAFE_PNG_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "sRGB", "cHRM"]);
const SAFE_WEBP_CHUNKS = new Set(["VP8 ", "VP8L", "ALPH", "VP8X"]);
const MAX_JSON_BYTES = 4096;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_BIDI = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

export type PublicAgentProfile = {
  slug: string;
  display_name: string;
  icon: string | null;
  avatar_url: string | null;
  updated_at: string;
};

function r2Key(avatarId: string): string {
  return `agent-avatars/${avatarId}`;
}

function newAvatarId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `av_${base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

function toPublicProfile(row: StoredAgentProfile): PublicAgentProfile {
  return {
    slug: row.slug,
    display_name: row.display_name,
    icon: row.icon ?? null,
    avatar_url:
      row.avatar_id && isAgentAvatarId(row.avatar_id) ? agentAvatarPath(row.avatar_id) : null,
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

function ascii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

/**
 * Strip EXIF, XMP, ICC, and text metadata chunks from a validated PNG or WebP
 * avatar before storing it in R2 so unauthenticated reads never leak GPS/EXIF.
 */
export function stripAvatarMetadata(bytes: Uint8Array, mimeType: string): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mimeType === "image/png") {
    const parts: Uint8Array[] = [bytes.subarray(0, 8)];
    let offset = 8;
    let total = 8;
    while (offset + 12 <= bytes.byteLength) {
      const length = view.getUint32(offset, false);
      const chunkEnd = offset + 12 + length;
      if (chunkEnd > bytes.byteLength) break;
      const type = ascii4(bytes, offset + 4);
      if (SAFE_PNG_CHUNKS.has(type)) {
        parts.push(bytes.subarray(offset, chunkEnd));
        total += chunkEnd - offset;
      }
      offset = chunkEnd;
      if (type === "IEND") break;
    }
    if (total === bytes.byteLength) return bytes;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of parts) {
      out.set(part, pos);
      pos += part.byteLength;
    }
    return out;
  }
  if (mimeType === "image/webp") {
    if (bytes.byteLength < 12) return bytes;
    const chunks: Uint8Array[] = [];
    let offset = 12;
    let payloadSize = 4; // "WEBP"
    let modified = false;
    while (offset + 8 <= bytes.byteLength) {
      const tag = ascii4(bytes, offset);
      const size = view.getUint32(offset + 4, true);
      const padded = size + (size & 1);
      const chunkEnd = offset + 8 + padded;
      if (chunkEnd > bytes.byteLength) break;
      if (SAFE_WEBP_CHUNKS.has(tag)) {
        const chunk = bytes.slice(offset, chunkEnd);
        if (tag === "VP8X" && chunk.byteLength >= 9) {
          // Clear ICCP (0x20), EXIF (0x08), and XMP (0x04) feature flags.
          const cleaned = chunk[8]! & ~0x2c;
          if (cleaned !== chunk[8]) {
            chunk[8] = cleaned;
            modified = true;
          }
        }
        chunks.push(chunk);
        payloadSize += chunk.byteLength;
      } else {
        modified = true;
      }
      offset = chunkEnd;
    }
    if (!modified) return bytes;
    const out = new Uint8Array(8 + payloadSize);
    out.set(bytes.subarray(0, 12), 0);
    new DataView(out.buffer).setUint32(4, payloadSize, true);
    let pos = 12;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    return out;
  }
  return bytes;
}

function normalizeDisplayName(value: unknown): string {
  if (typeof value !== "string" || CONTROL_OR_BIDI.test(value))
    throw new HttpError(
      400,
      `display_name must be a non-empty string (at most ${AGENT_DISPLAY_NAME_MAX} bytes) with no control characters`,
      "invalid_arguments",
    );
  const trimmed = value.trim();
  if (!trimmed || new TextEncoder().encode(trimmed).byteLength > AGENT_DISPLAY_NAME_MAX)
    throw new HttpError(
      400,
      `display_name must be a non-empty string (at most ${AGENT_DISPLAY_NAME_MAX} bytes)`,
      "invalid_arguments",
    );
  return trimmed;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readBoundedText(request.body, MAX_JSON_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError)
      throw new HttpError(413, "Request body is too large", "body_too_large");
    throw error;
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON body", "invalid_arguments");
  }
  if (!isMap(parsed)) throw new HttpError(400, "JSON body must be an object", "invalid_arguments");
  return parsed;
}

async function deleteAvatarObject(bucket: PagesR2Bucket | undefined, avatarId: string | null) {
  if (!bucket || !avatarId || !isAgentAvatarId(avatarId)) return;
  try {
    await bucket.delete(r2Key(avatarId));
  } catch {
    // Best-effort cleanup of replaced or orphaned R2 objects.
  }
}

/**
 * Account-level agent profile management is available to the account holder
 * (browser cookie, API key, Kilo token, or user-held OAuth token with write
 * scope) and refused for host-verified `authsu` actors.
 */
function requireManageableAccount(identity: AuthenticatedPagesIdentity, write: boolean): void {
  if (identity.actor?.id)
    throw new HttpError(403, "Verified actors cannot manage account agent profiles", "forbidden");
  if (write && !identity.canWrite)
    throw new HttpError(403, "Write access is required to manage agent profiles", "forbidden");
}

function requireSlugParam(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Invalid agent slug", "invalid_agent_slug");
  }
  const slug = normalizeAgentSlug(decoded);
  if (!slug)
    throw new HttpError(
      400,
      "Agent slug must be 1-64 lowercase letters, digits, or internal hyphens",
      "invalid_agent_slug",
    );
  return slug;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, "");
  const target = normalize(etag);
  return trimmed.split(",").some((part) => normalize(part) === target);
}

/**
 * Serve a registered agent avatar from R2 without authentication.
 * `Cross-Origin-Resource-Policy: same-origin` blocks external hotlinking,
 * while 24h caching keeps loads fast across Pages and collaborators.
 */
export async function handleAgentAvatarRead(
  request: Request,
  env: AgentProfilesEnv,
  rawId: string,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    throw new HttpError(405, "Use GET or HEAD");
  if (!isAgentAvatarId(rawId) || !env.PAGES_ASSETS)
    throw new HttpError(404, "Agent avatar not found", "avatar_not_found");
  const key = r2Key(rawId);
  const isHead = request.method === "HEAD";
  const object =
    isHead && env.PAGES_ASSETS.head
      ? await env.PAGES_ASSETS.head(key)
      : await env.PAGES_ASSETS.get(key);
  if (!object) throw new HttpError(404, "Agent avatar not found", "avatar_not_found");
  const contentType = object.httpMetadata?.contentType;
  if (!contentType || !ALLOWED_AVATAR_TYPES.has(contentType)) {
    await object.body?.cancel?.();
    throw new HttpError(404, "Agent avatar not found", "avatar_not_found");
  }
  const etag = object.etag ? `"${object.etag.replaceAll('"', "")}"` : `"${rawId}"`;
  const headers = new Headers({
    "Content-Type": contentType,
    ETag: etag,
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    await object.body?.cancel?.();
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(object.size));
  if (isHead) {
    await object.body?.cancel?.();
    return new Response(null, { status: 200, headers });
  }
  return new Response(object.body, { status: 200, headers });
}

/**
 * Authenticated REST routes for managing an account's registered agent profiles:
 * - `GET /api/agents`
 * - `PUT /api/agents/:slug`
 * - `DELETE /api/agents/:slug`
 * - `PUT /api/agents/:slug/avatar`
 * - `DELETE /api/agents/:slug/avatar`
 */
export async function handleAgentProfileRoutes(
  request: Request,
  env: AgentProfilesEnv,
  pathname: string,
  now: number = Date.now(),
): Promise<Response | null> {
  if (pathname === "/api/agents") {
    if (request.method !== "GET") throw new HttpError(405, "Use GET");
    const identity = await authenticate(request, env);
    requireManageableAccount(identity, false);
    if (!env.DB) throw new HttpError(503, "Agent profile storage is unavailable");
    await readyAgentProfiles(env.DB);
    const { results } = await env.DB.prepare(
      `SELECT principal, slug, display_name, icon, avatar_id, avatar_mime, updated_at
       FROM pages_agent_profiles
       WHERE principal = ?
       ORDER BY slug ASC`,
    )
      .bind(identity.principal)
      .all<StoredAgentProfile>();
    return json({ agents: (results ?? []).map(toPublicProfile) });
  }

  const avatarMatch = pathname.match(/^\/api\/agents\/([^/]+)\/avatar$/);
  if (avatarMatch) {
    if (request.method !== "PUT" && request.method !== "DELETE")
      throw new HttpError(405, "Use PUT or DELETE");
    const identity = await authenticate(request, env);
    requireManageableAccount(identity, true);
    if (!env.DB) throw new HttpError(503, "Agent profile storage is unavailable");
    const slug = requireSlugParam(avatarMatch[1]!);
    await readyAgentProfiles(env.DB);
    const existing = await env.DB.prepare(
      `SELECT principal, slug, display_name, icon, avatar_id, avatar_mime, updated_at
       FROM pages_agent_profiles
       WHERE principal = ? AND slug = ?`,
    )
      .bind(identity.principal, slug)
      .first<StoredAgentProfile>();
    if (!existing)
      throw new HttpError(
        404,
        `Agent profile "${slug}" not found. Create it with PUT /api/agents/${slug} first.`,
        "agent_not_found",
      );

    if (request.method === "DELETE") {
      const updated = await env.DB.prepare(
        `UPDATE pages_agent_profiles
         SET avatar_id = NULL, avatar_mime = NULL, updated_at = ?
         WHERE principal = ? AND slug = ? AND avatar_id IS ?
         RETURNING principal, slug, display_name, icon, avatar_id, avatar_mime, updated_at`,
      )
        .bind(now, identity.principal, slug, existing.avatar_id)
        .first<StoredAgentProfile>();
      if (!updated)
        throw new HttpError(
          409,
          `Agent profile "${slug}" avatar changed concurrently; retry`,
          "avatar_conflict",
        );
      await deleteAvatarObject(env.PAGES_ASSETS, existing.avatar_id);
      return json({ agent: toPublicProfile(updated) });
    }

    if (!env.PAGES_ASSETS) throw new HttpError(503, "Avatar storage is unavailable");
    const declared = request.headers.get("content-length");
    if (declared && Number(declared) > AGENT_AVATAR_MAX_BYTES)
      throw new HttpError(
        413,
        `Agent avatars must be at most ${AGENT_AVATAR_MAX_BYTES} bytes`,
        "avatar_too_large",
      );
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBytes(request.body, AGENT_AVATAR_MAX_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError)
        throw new HttpError(
          413,
          `Agent avatars must be at most ${AGENT_AVATAR_MAX_BYTES} bytes`,
          "avatar_too_large",
        );
      throw error;
    }
    if (!bytes.byteLength)
      throw new HttpError(400, "Upload a static PNG or WebP image", "invalid_avatar");

    let inspected;
    try {
      inspected = inspectImage(bytes);
    } catch (error) {
      if (error instanceof ImageValidationError)
        throw new HttpError(error.status, error.message, "invalid_avatar");
      throw error;
    }
    if (!ALLOWED_AVATAR_TYPES.has(inspected.mime_type))
      throw new HttpError(415, "Agent avatars must be static PNG or WebP images", "invalid_avatar");
    if (
      inspected.width > AGENT_AVATAR_MAX_DIMENSION ||
      inspected.height > AGENT_AVATAR_MAX_DIMENSION
    )
      throw new HttpError(
        415,
        `Agent avatars must be at most ${AGENT_AVATAR_MAX_DIMENSION}x${AGENT_AVATAR_MAX_DIMENSION} pixels`,
        "invalid_avatar",
      );

    const cleanedBytes = stripAvatarMetadata(bytes, inspected.mime_type);
    const verified = inspectImage(cleanedBytes);
    if (
      verified.mime_type !== inspected.mime_type ||
      verified.width > AGENT_AVATAR_MAX_DIMENSION ||
      verified.height > AGENT_AVATAR_MAX_DIMENSION
    )
      throw new HttpError(415, "Agent avatars must be static PNG or WebP images", "invalid_avatar");
    const avatarId = newAvatarId();
    await env.PAGES_ASSETS.put(r2Key(avatarId), cleanedBytes, {
      httpMetadata: {
        contentType: inspected.mime_type,
        cacheControl: "public, max-age=86400",
      },
      customMetadata: {
        principal: identity.principal,
        slug,
        width: String(inspected.width),
        height: String(inspected.height),
      },
    });
    let updated: StoredAgentProfile | null;
    try {
      updated = await env.DB.prepare(
        `UPDATE pages_agent_profiles
         SET avatar_id = ?, avatar_mime = ?, updated_at = ?
         WHERE principal = ? AND slug = ? AND avatar_id IS ?
         RETURNING principal, slug, display_name, icon, avatar_id, avatar_mime, updated_at`,
      )
        .bind(avatarId, inspected.mime_type, now, identity.principal, slug, existing.avatar_id)
        .first<StoredAgentProfile>();
    } catch (error) {
      await deleteAvatarObject(env.PAGES_ASSETS, avatarId);
      throw error;
    }
    if (!updated) {
      await deleteAvatarObject(env.PAGES_ASSETS, avatarId);
      throw new HttpError(
        409,
        `Agent profile "${slug}" avatar changed concurrently; retry`,
        "avatar_conflict",
      );
    }
    if (existing.avatar_id && existing.avatar_id !== avatarId)
      await deleteAvatarObject(env.PAGES_ASSETS, existing.avatar_id);
    return json({ agent: toPublicProfile(updated) });
  }

  const profileMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
  if (profileMatch) {
    if (request.method !== "PUT" && request.method !== "DELETE")
      throw new HttpError(405, "Use PUT or DELETE");
    const identity = await authenticate(request, env);
    requireManageableAccount(identity, true);
    if (!env.DB) throw new HttpError(503, "Agent profile storage is unavailable");
    const slug = requireSlugParam(profileMatch[1]!);
    await readyAgentProfiles(env.DB);

    if (request.method === "DELETE") {
      const deleted = await env.DB.prepare(
        `DELETE FROM pages_agent_profiles
         WHERE principal = ? AND slug = ?
         RETURNING avatar_id`,
      )
        .bind(identity.principal, slug)
        .first<{ avatar_id: string | null }>();
      if (!deleted)
        throw new HttpError(404, `Agent profile "${slug}" not found`, "agent_not_found");
      await deleteAvatarObject(env.PAGES_ASSETS, deleted.avatar_id);
      return json({ deleted: true, slug });
    }

    const body = await readJsonObject(request);
    const allowedKeys = new Set(["display_name", "icon"]);
    if (Object.keys(body).some((key) => !allowedKeys.has(key)))
      throw new HttpError(
        400,
        "Only display_name and icon may be set on an agent profile",
        "invalid_arguments",
      );

    const existing = await env.DB.prepare(
      `SELECT principal, slug, display_name, icon, avatar_id, avatar_mime, updated_at
       FROM pages_agent_profiles
       WHERE principal = ? AND slug = ?`,
    )
      .bind(identity.principal, slug)
      .first<StoredAgentProfile>();

    const displayName =
      body.display_name !== undefined
        ? normalizeDisplayName(body.display_name)
        : (existing?.display_name ?? slug);

    let icon: string | null = existing?.icon ?? null;
    if (Object.hasOwn(body, "icon")) {
      if (body.icon === null || body.icon === "") {
        icon = null;
      } else {
        const normalized = normalizeAgentIcon(body.icon);
        if (!normalized)
          throw new HttpError(
            400,
            "icon must be a curated Lucide icon name (see /llms/rich-content.txt) or null",
            "invalid_agent_icon",
          );
        icon = normalized;
      }
    }

    const saved = await env.DB.prepare(
      `INSERT INTO pages_agent_profiles (principal, slug, display_name, icon, avatar_id, avatar_mime, updated_at)
       SELECT ?, ?, ?, ?, NULL, NULL, ?
       WHERE EXISTS (SELECT 1 FROM pages_agent_profiles WHERE principal = ? AND slug = ?)
          OR (SELECT COUNT(*) FROM pages_agent_profiles WHERE principal = ?) < ?
       ON CONFLICT(principal, slug) DO UPDATE SET
         display_name = excluded.display_name,
         icon = excluded.icon,
         updated_at = excluded.updated_at
       RETURNING principal, slug, display_name, icon, avatar_id, avatar_mime, updated_at`,
    )
      .bind(
        identity.principal,
        slug,
        displayName,
        icon,
        now,
        identity.principal,
        slug,
        identity.principal,
        AGENT_PROFILE_LIMIT,
      )
      .first<StoredAgentProfile>();
    if (!saved)
      throw new HttpError(
        409,
        `Accounts can register at most ${AGENT_PROFILE_LIMIT} agent profiles`,
        "agent_profile_limit",
      );
    return json({ agent: toPublicProfile(saved) }, existing ? 200 : 201);
  }

  return null;
}
