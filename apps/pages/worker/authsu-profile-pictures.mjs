// @ts-check
import { issuerProfilePicture } from "@nteract/session";
import { authsuIssuer, authsuPrincipalNamespace } from "./authsu-config.mjs";
import { migrateSchema } from "./d1-schema.mjs";
import { isolateSetup } from "./isolate-setup.mjs";

/** @typedef {import("./catalog-index.mjs").D1Database} D1Database */
/** @typedef {{ DB?: D1Database, PAGES_AUTHSU_URL?: string }} PictureEnvironment */

// Authsu owns the current picture. D1 stores Pages' last verified observation,
// including an explicit absence: the latter fences delayed older token writes.
const ready = isolateSetup((/** @type {D1Database} */ db) =>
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

/** Only callers holding a freshly verified ID token may record a picture.
 * A tokenless renewal only knows its own session's older profile.
 * @param {D1Database} db
 * @param {string} issuer
 * @param {string} principal
 * @param {unknown} picture
 * @param {number} issuedAt
 * @param {number} requestedAtMs
 */
export async function recordAuthsuProfilePicture(
  db,
  issuer,
  principal,
  picture,
  issuedAt,
  requestedAtMs,
) {
  await ready(db);
  await db
    .prepare(
      `INSERT INTO authsu_profile_pictures (issuer, principal, picture, issued_at, requested_at_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (issuer, principal) DO UPDATE SET
       picture = excluded.picture, issued_at = excluded.issued_at,
       requested_at_ms = excluded.requested_at_ms
     WHERE (excluded.issued_at, excluded.requested_at_ms) > (issued_at, requested_at_ms)
        OR ((excluded.issued_at, excluded.requested_at_ms) = (issued_at, requested_at_ms)
            AND excluded.picture IS NULL)`,
    )
    .bind(issuer, principal, issuerProfilePicture(issuer, picture), issuedAt, requestedAtMs)
    .run();
}

/** Resolve only the authors the Page host admitted and the caller is allowed to see.
 * @param {PictureEnvironment} env
 * @param {Iterable<string>} principals
 * @returns {Promise<Map<string,string>>}
 */
export async function authsuProfilePictures(env, principals) {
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
      const { principal, picture } = /** @type {{principal: string, picture: unknown}} */ (row);
      const url = issuerProfilePicture(issuer, picture);
      if (url) pictures.set(principal, url);
    }
  }
  return pictures;
}
