// @ts-check
/** Versioned D1 schemas. Each schema keeps its own version table and lists
 * its migrations in order; this module imports nothing, so any module may
 * migrate its own table without joining another module's import graph. */

/**
 * @typedef {{
 *   bind(...values: unknown[]): SchemaD1Statement;
 *   first(): Promise<unknown>;
 *   run(): Promise<unknown>;
 * }} SchemaD1Statement
 */
/**
 * @template {SchemaD1Statement} [S=SchemaD1Statement]
 * @typedef {{
 *   prepare(query: string): S;
 *   batch?: (statements: S[]) => Promise<unknown>;
 * }} SchemaD1Database
 */
/**
 * @typedef {{ version: number; name: string; statements: readonly string[] }} SchemaMigration
 * @typedef {{ table: string; migrations: readonly SchemaMigration[]; now?: () => string }} MigrateSchemaOptions
 */

/** Apply `migrations` in order, recording each version in `table`. Each
 * schema keeps its own version table, so its migrations number from 1.
 * @template {SchemaD1Statement} S
 * @param {SchemaD1Database<S>} db
 * @param {MigrateSchemaOptions} options
 * @returns {Promise<number>}
 */
export async function migrateSchema(
  db,
  { table, migrations, now = () => new Date().toISOString() },
) {
  if (!/^[a-z_]+$/.test(table)) throw new TypeError("Invalid schema table name");
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ${table} (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )`,
    )
    .run();
  const current = async () => {
    const row = /** @type {{ version?: number | null } | null | undefined} */ (
      await db.prepare(`SELECT max(version) AS version FROM ${table}`).first()
    );
    return row?.version ?? 0;
  };
  let version = Number(await current());
  for (const migration of migrations) {
    if (migration.version <= version) continue;
    try {
      if (typeof db.batch !== "function") throw new TypeError("db.batch is not a function");
      await db.batch([
        ...migration.statements.map((sql) => db.prepare(sql)),
        /** @type {S} */ (
          db
            .prepare(`INSERT INTO ${table} (version, name, applied_at) VALUES (?, ?, ?)`)
            .bind(migration.version, migration.name, now())
        ),
      ]);
    } catch (error) {
      if (Number(await current()) < migration.version) throw error;
    }
    version = migration.version;
  }
  return version;
}
