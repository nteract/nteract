// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { diffSchemas, dumpSchemaFromMigrations, normalizeSql } from "../scripts/oracle/schema.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = path.join(appDir, "migrations");
const sqlOracleScript = path.join(appDir, "scripts/oracle/sql.mjs");

/**
 * @param {Record<string, string>} files
 * @param {(dir: string) => void} fn
 */
function withMigrations(files, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "authsu-oracle-schema-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(path.join(dir, name), content, "utf8");
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("apps/authsu/migrations applies cleanly with foreign keys enabled", () => {
  const schema = dumpSchemaFromMigrations(migrationsDir);
  const tableNames = schema.tables.map((t) => t.name);

  assert.equal(schema.tables.length, 19);
  assert.equal(schema.triggers.length, 13);
  assert.ok(tableNames.includes("oauth_grants"));
  assert.ok(tableNames.includes("oauth_access_tokens"));
  assert.ok(tableNames.includes("recovery_tokens"));
  assert.ok(tableNames.includes("sqlite_sequence"));

  for (const table of schema.tables) {
    if (table.name === "sqlite_sequence") continue;
    assert.equal(table.strict, true, `expected ${table.name} to be STRICT`);
  }

  const secretCleanupTriggers = schema.triggers
    .filter((t) => t.name.endsWith("_delete_secrets") || t.name.endsWith("_delete_access_secrets"))
    .map((t) => t.name)
    .sort();
  assert.deepEqual(secretCleanupTriggers, [
    "agents_before_delete_secrets",
    "credentials_before_delete_secrets",
    "oauth_grants_delete_access_secrets",
    "users_before_delete_secrets",
  ]);
});

test("diffSchemas ignores comments, whitespace, and ALTER TABLE column order", () => {
  withMigrations(
    {
      "0001_init.sql": `
        -- legacy comment
        CREATE TABLE items (
          id TEXT PRIMARY KEY,
          -- dropped column comment left behind
          name TEXT NOT NULL CHECK (length(name) > 0)
        );
      `,
      "0002_add.sql": `
        ALTER TABLE items ADD COLUMN note TEXT NOT NULL DEFAULT '';
      `,
    },
    (goDir) => {
      withMigrations(
        {
          "0001_flat.sql": `
            CREATE TABLE items (
              id TEXT PRIMARY KEY,
              note TEXT NOT NULL DEFAULT '',
              name TEXT NOT NULL CHECK( length(name) > 0 )
            );
          `,
        },
        (rustDir) => {
          const diffs = diffSchemas(
            dumpSchemaFromMigrations(goDir),
            dumpSchemaFromMigrations(rustDir),
          );
          assert.deepEqual(diffs, []);
        },
      );
    },
  );
});

test("diffSchemas catches CHECK, partial index, FK deferrability, WITHOUT ROWID, AUTOINCREMENT, and trigger diffs", () => {
  const baseSql = `
    CREATE TABLE parent (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      UNIQUE (id, kind)
    );
    CREATE TABLE child (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id TEXT NOT NULL,
      parent_kind TEXT NOT NULL,
      tag TEXT NOT NULL CONSTRAINT tag_nonempty CHECK (length(tag) > 0),
      FOREIGN KEY (parent_id, parent_kind) REFERENCES parent (id, kind) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TABLE pairs (
      a TEXT NOT NULL,
      b TEXT NOT NULL,
      PRIMARY KEY (a, b)
    ) WITHOUT ROWID;
    CREATE INDEX child_tag ON child (tag) WHERE tag <> 'skip';
    CREATE TRIGGER child_insert AFTER INSERT ON child BEGIN
      SELECT 1;
    END;
  `;

  const mutatedSql = `
    CREATE TABLE parent (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      UNIQUE (id, kind)
    );
    CREATE TABLE child (
      id INTEGER PRIMARY KEY,
      parent_id TEXT NOT NULL,
      parent_kind TEXT NOT NULL,
      tag TEXT NOT NULL CHECK (length(tag) > 0),
      FOREIGN KEY (parent_id, parent_kind) REFERENCES parent (id, kind)
    );
    CREATE TABLE pairs (
      a TEXT NOT NULL,
      b TEXT NOT NULL,
      PRIMARY KEY (a, b)
    );
    CREATE INDEX child_tag ON child (tag) WHERE tag <> 'other';
    CREATE TRIGGER child_insert AFTER INSERT ON child BEGIN
      SELECT 2;
    END;
  `;

  withMigrations({ "0001.sql": baseSql }, (expectedDir) => {
    withMigrations({ "0001.sql": mutatedSql }, (actualDir) => {
      const diffs = diffSchemas(
        dumpSchemaFromMigrations(expectedDir),
        dumpSchemaFromMigrations(actualDir),
      );
      const joined = diffs.join("\n");
      assert.match(joined, /autoincrement expected=true actual=false/);
      assert.match(joined, /deferrable foreign key: missing/);
      assert.match(joined, /tag_nonempty/);
      assert.match(joined, /withoutRowid expected=true actual=false/);
      assert.match(joined, /WHERE tag <> 'skip'/);
      assert.match(joined, /trigger child_insert: mismatch/);
    });
  });
});

test("diffSchemas catches column type, nullability, and default value mismatches", () => {
  withMigrations(
    {
      "0001.sql": `CREATE TABLE t (a TEXT NOT NULL DEFAULT 'x');`,
    },
    (expectedDir) => {
      withMigrations(
        {
          "0001.sql": `CREATE TABLE t (a INTEGER DEFAULT 'y');`,
        },
        (actualDir) => {
          const diffs = diffSchemas(
            dumpSchemaFromMigrations(expectedDir),
            dumpSchemaFromMigrations(actualDir),
          );
          assert.equal(diffs.length, 1);
          assert.match(diffs[0], /table t column a: mismatch/);
        },
      );
    },
  );
});

test("normalizeSql preserves punctuation and whitespace inside string literals", () => {
  const input = "CHECK ( x = '( a , b ) ;'  AND  y <> 'AUTOINCREMENT' ) ; -- comment";
  assert.equal(normalizeSql(input), "CHECK (x = '( a , b ) ;' AND y <> 'AUTOINCREMENT')");
});

test("dumpSchema does not treat AUTOINCREMENT inside a string literal as column AUTOINCREMENT", () => {
  withMigrations(
    { "0001.sql": "CREATE TABLE t (id INTEGER PRIMARY KEY, label TEXT DEFAULT 'AUTOINCREMENT');" },
    (dir) => {
      const schema = dumpSchemaFromMigrations(dir);
      assert.equal(schema.tables[0].autoincrement, false);
    },
  );
});

test("sql oracle CLI rejects unknown flags and diffs matching synthetic dirs", () => {
  const bad = spawnSync(
    process.execPath,
    [sqlOracleScript, "diff-schema", "--rust-migration", "x"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown flag: --rust-migration/);

  const goRoot = mkdtempSync(path.join(os.tmpdir(), "authsu-oracle-go-"));
  const goMigrationsDir = path.join(goRoot, "migrations");
  mkdirSync(goMigrationsDir);
  writeFileSync(
    path.join(goMigrationsDir, "0001_init.sql"),
    "CREATE TABLE items (id TEXT PRIMARY KEY);\n",
  );
  try {
    withMigrations(
      { "0001_flat.sql": "CREATE TABLE items (id TEXT PRIMARY KEY);\n" },
      (rustDir) => {
        const ok = spawnSync(
          process.execPath,
          [sqlOracleScript, "diff-schema", "--oracle-dir", goRoot, "--rust-migrations", rustDir],
          { encoding: "utf8" },
        );
        assert.equal(ok.status, 0, ok.stderr);
        assert.match(ok.stdout, /Schemas match: 1 tables, 1 indexes, 0 views, 0 triggers\./);
      },
    );
  } finally {
    rmSync(goRoot, { recursive: true, force: true });
  }
});
