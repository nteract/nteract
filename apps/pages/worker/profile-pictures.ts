import { httpsProfilePicture } from "@nteract/session";
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

// D1 allows at most 100 bound parameters per statement: 99 principals + 1 TTL cutoff.
const MAX_LOOKUP_BATCH = 99;
/** Cached profile pictures expire after 30 days without a fresh sign-in or grant. */
export const PROFILE_PICTURE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Kilo owns each account's profile picture. D1 caches Pages' latest observed
// HTTPS image URL from Kilo sign-in exchanges and organization member grants
// for PROFILE_PICTURE_TTL_MS so active users stay fast while stale rows expire.
export const profilePicturesReady = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, {
    table: "pages_profile_pictures_schema",
    migrations: [
      {
        version: 1,
        name: "profile_pictures",
        statements: [
          `CREATE TABLE IF NOT EXISTS pages_profile_pictures (
            principal TEXT PRIMARY KEY,
            image_url TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          )`,
          `CREATE INDEX IF NOT EXISTS pages_profile_pictures_updated_at
            ON pages_profile_pictures (updated_at)`,
        ],
      },
    ],
  }),
);

/**
 * A public HTTPS profile image URL without embedded credentials, bounded to
 * 2048 characters, or null when `value` is not one.
 */
export function validProfilePictureUrl(value: unknown): string | null {
  return httpsProfilePicture(value);
}

/**
 * Records a validated profile picture URL for `principal`, or deletes any
 * cached entry when `imageUrl` is explicitly `null`. Writes are fenced on
 * `updated_at` so an older observation cannot overwrite or clear a newer row.
 * Best-effort: D1 failures are swallowed so sign-in and member grants never
 * fail on avatar writes.
 */
export async function recordProfilePicture(
  db: PagesD1Database | undefined,
  principal: string,
  imageUrl: unknown,
  now: number = Date.now(),
): Promise<void> {
  if (!db || !principal) return;
  const valid = validProfilePictureUrl(imageUrl);
  if (!valid && imageUrl !== null) return;
  try {
    await profilePicturesReady(db);
    if (valid) {
      await db
        .prepare(
          `INSERT INTO pages_profile_pictures (principal, image_url, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(principal) DO UPDATE SET
             image_url = excluded.image_url,
             updated_at = excluded.updated_at
           WHERE excluded.updated_at >= pages_profile_pictures.updated_at`,
        )
        .bind(principal, valid, now)
        .run();
    } else {
      await db
        .prepare("DELETE FROM pages_profile_pictures WHERE principal = ? AND updated_at <= ?")
        .bind(principal, now)
        .run();
    }
  } catch {
    // Profile pictures are an optional cache and never fail sign-in or grants.
  }
}

/**
 * Looks up unexpired cached HTTPS profile picture URLs for `principals`,
 * querying at most 99 principals per D1 statement (100 bound params with the
 * TTL cutoff) and re-validating every stored URL. Best-effort: returns an
 * empty Map on missing storage or D1 read errors.
 */
export async function lookupProfilePictures(
  db: PagesD1Database | undefined,
  principals: readonly string[],
  now: number = Date.now(),
): Promise<Map<string, string>> {
  const pictures = new Map<string, string>();
  if (!db || !principals.length) return pictures;
  const unique = [...new Set(principals.filter((p) => typeof p === "string" && p.length > 0))];
  if (!unique.length) return pictures;
  const minUpdatedAt = now - PROFILE_PICTURE_TTL_MS;
  try {
    await profilePicturesReady(db);
    for (let start = 0; start < unique.length; start += MAX_LOOKUP_BATCH) {
      const group = unique.slice(start, start + MAX_LOOKUP_BATCH);
      const { results } = await db
        .prepare(
          `SELECT principal, image_url FROM pages_profile_pictures
           WHERE principal IN (${group.map(() => "?").join(",")})
             AND updated_at > ?`,
        )
        .bind(...group, minUpdatedAt)
        .all();
      for (const row of results ?? []) {
        const { principal, image_url } = row as { principal?: unknown; image_url?: unknown };
        if (typeof principal !== "string") continue;
        const url = validProfilePictureUrl(image_url);
        if (url) pictures.set(principal, url);
      }
    }
  } catch {
    // Profile pictures are optional UI decoration and never fail reads.
  }
  return pictures;
}

/**
 * Deletes up to `limit` cached profile pictures whose TTL has elapsed at `now`
 * (epoch ms). Called from the scheduled auth maintenance sweep.
 */
export async function deleteExpiredProfilePictures(
  env: PagesEnv,
  { now, limit }: { now: number; limit: number },
): Promise<number> {
  if (!Number.isSafeInteger(now) || now < 0)
    throw new Error("Invalid profile picture cleanup time");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid profile picture cleanup limit");
  const db = env.DB as PagesD1Database | undefined;
  if (!db) throw new Error("Profile picture cleanup requires database storage");
  await profilePicturesReady(db);
  const cutoff = now - PROFILE_PICTURE_TTL_MS;
  const result = await db
    .prepare(
      `DELETE FROM pages_profile_pictures WHERE principal IN
    (SELECT principal FROM pages_profile_pictures WHERE updated_at <= ? ORDER BY updated_at LIMIT ?)`,
    )
    .bind(cutoff, limit)
    .run();
  return typeof result.meta?.changes === "number" ? result.meta.changes : 0;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const hasConfirmedMemberIdentity = (member: Record<string, unknown>): boolean =>
  (typeof member.displayName === "string" && member.displayName.trim().length > 0) ||
  (typeof member.email === "string" && member.email.trim().length > 0);

/**
 * Enriches an OK Page or Project access JSON response with cached `imageUrl`
 * fields for `owner` (only when `body.owner` is already present with a
 * non-empty `principal`) and confirmed `members` (only when the ACL entry
 * carries a non-empty `displayName` or `email`). Leaves the response untouched
 * when no cached pictures exist or when storage is unavailable.
 */
export async function enrichAccessProfilePictures(
  db: PagesD1Database | undefined,
  response: Response,
): Promise<Response> {
  if (!db || !response.ok) return response;
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  if (!isRecord(body)) {
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  const owner =
    isRecord(body.owner) && typeof body.owner.principal === "string" && body.owner.principal
      ? body.owner
      : null;
  const ownerPrincipal = owner ? (owner.principal as string) : null;
  const principals: string[] = [];
  if (ownerPrincipal) principals.push(ownerPrincipal);
  if (Array.isArray(body.members)) {
    for (const member of body.members) {
      if (
        isRecord(member) &&
        typeof member.principal === "string" &&
        member.principal &&
        hasConfirmedMemberIdentity(member)
      ) {
        principals.push(member.principal);
      }
    }
  } else if (isRecord(body.members)) {
    for (const [principal, member] of Object.entries(body.members)) {
      if (principal && isRecord(member) && hasConfirmedMemberIdentity(member)) {
        principals.push(principal);
      }
    }
  }
  if (!principals.length) {
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  const pictures = await lookupProfilePictures(db, principals);
  if (!pictures.size) {
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  const enriched: Record<string, unknown> = { ...body };
  if (owner && ownerPrincipal) {
    const ownerPicture = pictures.get(ownerPrincipal);
    if (ownerPicture) {
      enriched.owner = { ...owner, imageUrl: ownerPicture };
    }
  }
  if (Array.isArray(body.members)) {
    enriched.members = body.members.map((member) => {
      if (
        !isRecord(member) ||
        typeof member.principal !== "string" ||
        !hasConfirmedMemberIdentity(member)
      )
        return member;
      const picture = pictures.get(member.principal);
      return picture ? { ...member, imageUrl: picture } : member;
    });
  } else if (isRecord(body.members)) {
    enriched.members = Object.fromEntries(
      Object.entries(body.members).map(([principal, member]) => {
        if (!isRecord(member) || !hasConfirmedMemberIdentity(member)) return [principal, member];
        const picture = pictures.get(principal);
        return picture ? [principal, { ...member, imageUrl: picture }] : [principal, member];
      }),
    );
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(enriched), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
