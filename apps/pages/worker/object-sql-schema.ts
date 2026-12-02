/** Versioned schemas in a SQLite Durable Object's storage. Each schema keeps
 * its own version table and lists its migrations in order; this module
 * imports nothing, so any module may migrate its own tables without joining
 * another module's import graph. It is the synchronous twin of
 * d1-schema.ts: Durable Object SQL runs in the object's own thread, so a
 * migration needs no batch and no retry check. */

export type SqlObjectStorage = {
  sql?: { exec(query: string, ...bindings: unknown[]): { one(): unknown } };
  transactionSync?: <T>(closure: () => T) => T;
};
export type ObjectSchemaMigration = {
  version: number;
  name: string;
  statements: readonly string[];
};
export type MigrateObjectSchemaOptions = {
  table: string;
  migrations: readonly ObjectSchemaMigration[];
  now?: () => string;
};

/**
 * Apply `migrations` to `storage` (a Durable Object's `ctx.storage`) in
 * order, recording each version in `table`. A migration's statements and
 * its version row commit together in one `transactionSync`, so a failing
 * statement leaves neither. Returns the version the schema is at.
 */
export function migrateObjectSchema(
  storage: SqlObjectStorage,
  { table, migrations, now = () => new Date().toISOString() }: MigrateObjectSchemaOptions,
): number {
  if (!/^[a-z_]+$/.test(table)) throw new TypeError("Invalid schema table name");
  const { sql } = storage;
  if (!sql) throw new TypeError("Durable Object storage does not expose sql");
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${table} (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`,
  );
  const row = sql.exec(`SELECT max(version) AS version FROM ${table}`).one() as {
    version?: number | null;
  };
  let version = row.version ?? 0;
  for (const migration of migrations) {
    if (migration.version <= version) continue;
    if (typeof storage.transactionSync !== "function") {
      throw new TypeError("Durable Object storage does not expose transactionSync");
    }
    storage.transactionSync(() => {
      for (const statement of migration.statements) sql.exec(statement);
      sql.exec(
        `INSERT INTO ${table} (version, name, applied_at) VALUES (?, ?, ?)`,
        migration.version,
        migration.name,
        now(),
      );
    });
    version = migration.version;
  }
  return version;
}
