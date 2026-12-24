import { invitationMatches } from "./sharing.ts";
import { HttpError } from "./auth.ts";
import { migrateSchema } from "./d1-schema.ts";
import { readReplica, timeQuery } from "./d1-sessions.ts";
import { isolateSetup } from "./isolate-setup.ts";
import type { WaitUntilContext } from "./request-hold.ts";
import { NO_TIMING } from "./server-timing.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type StoredInvite = import("./access.ts").StoredInvite;
export type SharingIdentity = import("./sharing.ts").SharingIdentity;
export type ProjectInvitationsEnv = PagesEnv & { DB?: PagesD1Database };
export type ProjectInviteRecord = {
  space_id: string;
  acl?: { invites?: Record<string, StoredInvite> } | null;
};
export type ProjectInvitationRow = {
  project_id: string;
  invite_id: string;
  email: string;
  namespace: string;
  expires_at: number;
};

// Candidate index only: a row never authorizes a Project. Keep exact-email
// proof verification in the established invitation matcher, including OIDC's
// opaque binding. No email/principal directory is created or exposed.

// `IF NOT EXISTS`: databases older than the version table already hold both.
const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "project_invitations",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_project_invitations (
        project_id TEXT NOT NULL, invite_id TEXT NOT NULL, email TEXT NOT NULL,
        namespace TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, invite_id))`,
      `CREATE INDEX IF NOT EXISTS pages_project_invitation_namespace
        ON pages_project_invitations(namespace, expires_at)`,
    ]),
  }),
]);
// Once per isolate: every list_projects reads this table.
const ready = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, { table: "pages_project_invitations_schema", migrations: MIGRATIONS }),
);

/** Check the invitations schema now, so this isolate's next listing needn't. */
export const invitationsReady = (db: PagesD1Database, ctx?: WaitUntilContext): Promise<void> =>
  ready(db, ctx);

async function database(env: ProjectInvitationsEnv): Promise<PagesD1Database> {
  if (!env.DB) throw new HttpError(503, "Project invitation discovery unavailable");
  await ready(env.DB);
  return env.DB;
}

export async function indexProjectInvitations(
  env: ProjectInvitationsEnv,
  record: ProjectInviteRecord,
): Promise<void> {
  const db = await database(env);
  await db
    .prepare("DELETE FROM pages_project_invitations WHERE expires_at <= ?")
    .bind(Date.now())
    .run();
  for (const invite of Object.values(record.acl?.invites ?? {})) {
    await db
      .prepare(
        `INSERT INTO pages_project_invitations
      (project_id, invite_id, email, namespace, expires_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, invite_id) DO UPDATE SET email=excluded.email,
      namespace=excluded.namespace, expires_at=excluded.expires_at`,
      )
      .bind(record.space_id, invite.id, invite.email, invite.namespace, invite.expiresAt)
      .run();
  }
}

/**
 * Deletes this Project's index rows whose invitation is no longer in
 * `record.acl.invites`: revoked, accepted or replaced. Rows for invitations
 * still pending stay. Idempotent, so a retry or replay can repeat it.
 */
export async function pruneProjectInvitations(
  env: ProjectInvitationsEnv,
  record: ProjectInviteRecord,
): Promise<number> {
  const db = await database(env);
  const live = Object.keys(record.acl?.invites ?? {});
  const result = await db
    .prepare(
      `DELETE FROM pages_project_invitations WHERE project_id = ?
      AND invite_id NOT IN (SELECT value FROM json_each(?))`,
    )
    .bind(record.space_id, JSON.stringify(live))
    .run();
  return typeof result.meta?.changes === "number" ? result.meta.changes : 0;
}

/**
 * Deletes at most `limit` expired index rows. `now` is in milliseconds, like expires_at.
 */
export async function deleteExpiredProjectInvitations(
  env: ProjectInvitationsEnv,
  { now, limit }: { now: number; limit: number },
): Promise<number> {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid invitation cleanup time");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid invitation cleanup limit");
  const db = await database(env);
  const result = await db
    .prepare(
      `DELETE FROM pages_project_invitations WHERE rowid IN
      (SELECT rowid FROM pages_project_invitations WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    )
    .bind(now, limit)
    .run();
  return typeof result.meta?.changes === "number" ? result.meta.changes : 0;
}

/**
 * Projects whose invitations `identity` may hold. A replica may answer: these
 * are candidates, and the Project host checks and claims the invitation itself.
 * A new one can be missing until the replica has it, and the next listing finds
 * it.
 */
export async function invitedProjects(
  env: ProjectInvitationsEnv,
  identity: SharingIdentity,
  timing = NO_TIMING,
): Promise<string[]> {
  if (!identity.namespace || (!identity.verifiedEmail && !identity.emailProof)) return [];
  const db = await database(env);
  return readReplica(db, (from) => findInvitations(from, env, identity, timing));
}

async function findInvitations(
  db: PagesD1Database,
  env: ProjectInvitationsEnv,
  identity: SharingIdentity,
  timing: typeof NO_TIMING,
): Promise<string[]> {
  const found: Set<string> = new Set();
  let after = "";
  for (;;) {
    const rows: ProjectInvitationRow[] =
      ((
        await timeQuery(timing, () =>
          db
            .prepare(
              `SELECT project_id, invite_id, email, namespace, expires_at
      FROM pages_project_invitations WHERE namespace = ? AND expires_at > ?
      AND (project_id || ':' || invite_id) > ?
      ORDER BY project_id || ':' || invite_id LIMIT 100`,
            )
            .bind(identity.namespace, Date.now(), after)
            .all(),
        )
      ).results as ProjectInvitationRow[] | undefined) ?? [];
    for (const row of rows) {
      if (
        await invitationMatches(
          identity,
          { email: row.email, namespace: row.namespace, expiresAt: row.expires_at },
          env,
          Date.now(),
        )
      )
        found.add(row.project_id);
    }
    if (rows.length < 100) return [...found];
    const last = rows.at(-1);
    if (!last) return [...found];
    after = `${last.project_id}:${last.invite_id}`;
  }
}
