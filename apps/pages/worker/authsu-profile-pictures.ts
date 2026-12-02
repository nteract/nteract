import { issuerProfilePicture } from "@nteract/session";
import { authsuIssuer, authsuPrincipalNamespace } from "./authsu-config.ts";
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";

export type D1Database = import("./catalog-index.ts").D1Database;
export type PictureEnvironment = { DB?: D1Database; PAGES_AUTHSU_URL?: string };

// Authsu owns the current picture. D1 stores Pages' last verified observation,
// including an explicit absence: the latter fences delayed older token writes.
const ready = isolateSetup((db: D1Database) =>
  migrateSchema(db, {
    table: "authsu_profile_picture_schema",
    migrations: [
      {
        version: 1,
        name: "verified_profile_pictures",
        statements: [
          `CREATE TABLE IF NOT EXISTS authsu_profile_pictures (
            issuer TEXT NOT NULL, principal TEXT NOT NULL, picture TEXT,
            issued_at INTEGER NOT NULL, requested_at_ms INTEGER NOT NULL,
            PRIMARY KEY (issuer, principal)
          ) WITHOUT ROWID`,
        ],
      },
    ],
  }),
);

/**
 * Only callers holding a freshly verified ID token may record a picture.
 * A tokenless renewal only knows its own session's older profile.
 */
export async function recordAuthsuProfilePicture(
  db: D1Database,
  issuer: string,
  principal: string,
  picture: unknown,
  issuedAt: number,
  requestedAtMs: number,
) {
  await ready(db);
  await db
    .prepare(
      `INSERT INTO authsu_profile_pictures (issuer, principal, picture, issued_at, requested_at_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (issuer, principal) DO UPDATE SET
       picture = excluded.picture, issued_at = excluded.issued_at,
       requested_at_ms = excluded.requested_at_ms
     WHERE excluded.issued_at > issued_at
        OR (excluded.issued_at = issued_at AND
            (excluded.picture IS NULL OR
             (picture IS NOT NULL AND excluded.requested_at_ms > requested_at_ms)))`,
    )
    .bind(issuer, principal, issuerProfilePicture(issuer, picture), issuedAt, requestedAtMs)
    .run();
}

/**
 * Resolve only the authors the Page host admitted and the caller is allowed to see.
 */
export async function authsuProfilePictures(
  env: PictureEnvironment,
  principals: Iterable<string>,
): Promise<Map<string, string>> {
  const pictures = new Map();
  if (!env.DB || !env.PAGES_AUTHSU_URL) return pictures;
  const issuer = authsuIssuer(env);
  if (!issuer) return pictures;
  const namespace = authsuPrincipalNamespace(env) + ":";
  const authors = [...new Set(principals)].filter((principal) => principal.startsWith(namespace));
  if (!authors.length) return pictures;
  await ready(env.DB);
  // D1 allows 100 bound parameters per statement, including the issuer.
  for (let start = 0; start < authors.length; start += 99) {
    const group = authors.slice(start, start + 99);
    const { results } = await env.DB.prepare(
      `SELECT principal, picture FROM authsu_profile_pictures WHERE issuer = ?
       AND principal IN (${group.map(() => "?").join(",")}) AND picture IS NOT NULL`,
    )
      .bind(issuer, ...group)
      .all();
    for (const row of results ?? []) {
      const { principal, picture } = row as { principal: string; picture: unknown };
      const url = issuerProfilePicture(issuer, picture);
      if (url) pictures.set(principal, url);
    }
  }
  return pictures;
}
