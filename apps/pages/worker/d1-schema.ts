/** Versioned D1 schemas. Each schema keeps its own version table and lists
 * its migrations in order; this module imports only the session helpers, so
 * any module may migrate its own table without joining another module's import
 * graph. */
import { openSession } from "./d1-sessions.ts";

export type SchemaD1Statement = {
  bind(...values: unknown[]): SchemaD1Statement;
  first(): Promise<unknown>;
  run(): Promise<unknown>;
};
export type SchemaD1Database<S extends SchemaD1Statement = SchemaD1Statement> = {
  prepare(query: string): S;
  batch?: (statements: S[]) => Promise<unknown>;
};
export type SchemaMigration = { version: number; name: string; statements: readonly string[] };
export type MigrateSchemaOptions = {
  table: string;
  migrations: readonly SchemaMigration[];
  now?: () => string;
  /** Another schema whose tables `migrations` read. A pending migration waits
   * for it; the version check doesn't. */
  after?: Promise<unknown>;
};

/**
 * Apply `migrations` in order, recording each version in `table`. Each
 * schema keeps its own version table, so its migrations number from 1.
 *
 * A schema that is current costs one read. The first request of every isolate
 * makes this call, and D1 may be a continent away, so a replica may answer it:
 * versions only grow, so one that says the schema is current is right. One that
 * is behind, or fails, decides nothing, and the primary is asked.
 */
export async function migrateSchema<S extends SchemaD1Statement>(
  db: SchemaD1Database<S>,
  { table, migrations, now = () => new Date().toISOString(), after }: MigrateSchemaOptions,
): Promise<number> {
  if (!/^[a-z_]+$/.test(table)) throw new TypeError("Invalid schema table name");
  const current = async (from: SchemaD1Database<S> = db) => {
    const row = (await from.prepare(`SELECT max(version) AS version FROM ${table}`).first()) as
      | { version?: number | null }
      | null
      | undefined;
    return row?.version ?? 0;
  };
  const replica = openSession(db, "first-unconstrained");
  if (replica !== db) {
    const seen = await current(replica).then(Number, () => 0);
    if (seen > 0 && migrations.every((migration) => migration.version <= seen)) return seen;
  }
  let version: number;
  try {
    version = Number(await current());
  } catch {
    // A new database has no version table. Any other failure repeats here.
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${table} (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )`,
      )
      .run();
    version = Number(await current());
  }
  for (const migration of migrations) {
    if (migration.version <= version) continue;
    await after;
    try {
      if (typeof db.batch !== "function") throw new TypeError("db.batch is not a function");
      await db.batch([
        ...migration.statements.map((sql) => db.prepare(sql)),
        db
          .prepare(`INSERT INTO ${table} (version, name, applied_at) VALUES (?, ?, ?)`)
          .bind(migration.version, migration.name, now()) as S,
      ]);
    } catch (error) {
      if (Number(await current()) < migration.version) throw error;
    }
    version = migration.version;
  }
  return version;
}
