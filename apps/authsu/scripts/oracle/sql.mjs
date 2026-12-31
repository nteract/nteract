// @ts-check
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diffSchemas, dumpSchemaFromMigrations } from "./schema.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(appDir, "../..");
const defaultOracleDir = process.env.AUTHSU_ORACLE_DIR || path.resolve(repoRoot, "../authsu");
const defaultRustMigrationsDir = path.join(appDir, "migrations");

/**
 * @param {string[]} argv
 * @returns {{ command: string | undefined; flags: Map<string, string> }}
 */
function parseArgs(argv) {
  const [command, ...rest] = argv;
  /** @type {Map<string, string>} */
  const flags = new Map();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      continue;
    }
    const next = rest[i + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`Flag --${arg.slice(2)} requires a value`);
    }
    flags.set(arg.slice(2), next);
    i += 1;
  }
  return { command, flags };
}

/**
 * @param {Map<string, string>} flags
 * @param {string[]} allowed
 */
function rejectUnknownFlags(flags, allowed) {
  const allowedSet = new Set(allowed);
  for (const key of flags.keys()) {
    if (!allowedSet.has(key)) {
      throw new Error(`Unknown flag: --${key}`);
    }
  }
}

/**
 * @param {string} dir
 * @param {string} label
 */
function requireDir(dir, label) {
  if (!existsSync(dir)) {
    throw new Error(`${label} not found: ${dir}`);
  }
}

function usage() {
  console.log(`Usage: pnpm run oracle:sql <command> [options]

Commands:
  dump-schema   Dump canonical SQLite schema JSON from migrations
                  --target go|rust       (default: go)
                  --oracle-dir <path>    (default: $AUTHSU_ORACLE_DIR or <repo_root>/../authsu)
                  --migrations <path>    (overrides --target path)

  diff-schema   Compare the Go oracle schema against apps/authsu/migrations
                  --oracle-dir <path>    (default: $AUTHSU_ORACLE_DIR or <repo_root>/../authsu)
                  --rust-migrations <p>  (default: apps/authsu/migrations)`);
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (!command || command === "help" || command === "--help" || command === "-h") {
    usage();
    return;
  }

  if (command === "dump-schema") {
    rejectUnknownFlags(flags, ["target", "oracle-dir", "migrations"]);
    const target = flags.get("target") ?? "go";
    const oracleDir = flags.get("oracle-dir") ?? defaultOracleDir;
    let migrationsDir = flags.get("migrations");
    if (!migrationsDir) {
      if (target === "go") {
        migrationsDir = path.join(oracleDir, "migrations");
      } else if (target === "rust") {
        migrationsDir = defaultRustMigrationsDir;
      } else {
        throw new Error(`Invalid --target: ${target} (expected "go" or "rust")`);
      }
    }
    requireDir(migrationsDir, "migrations directory");
    const schema = dumpSchemaFromMigrations(migrationsDir);
    console.log(JSON.stringify(schema, null, 2));
    return;
  }

  if (command === "diff-schema") {
    rejectUnknownFlags(flags, ["oracle-dir", "rust-migrations"]);
    const oracleDir = flags.get("oracle-dir") ?? defaultOracleDir;
    const goMigrationsDir = path.join(oracleDir, "migrations");
    const rustMigrationsDir = flags.get("rust-migrations") ?? defaultRustMigrationsDir;
    requireDir(goMigrationsDir, "Go oracle migrations directory");
    requireDir(rustMigrationsDir, "Rust migrations directory");

    const expected = dumpSchemaFromMigrations(goMigrationsDir);
    const actual = dumpSchemaFromMigrations(rustMigrationsDir);
    const diffs = diffSchemas(expected, actual);

    if (diffs.length > 0) {
      console.error(`Schema mismatch (${diffs.length} difference(s)):`);
      for (const diff of diffs) {
        console.error(`- ${diff}`);
      }
      process.exitCode = 1;
      return;
    }

    const indexCount = actual.tables.reduce((sum, table) => sum + table.indexes.length, 0);
    console.log(
      `Schemas match: ${actual.tables.length} tables, ${indexCount} indexes, ${actual.views.length} views, ${actual.triggers.length} triggers.`,
    );
    return;
  }

  throw new Error(`Unknown sql oracle command: ${command}`);
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
