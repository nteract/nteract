// @ts-check
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const quintDir = path.join(appDir, "quint");
const maxSteps = String(process.env.QUINT_MAX_STEPS ?? "50");
const maxSamples = String(process.env.QUINT_MAX_SAMPLES ?? "10000");

/**
 * Recursively collect all `.qnt` files under `dir`, sorted deterministically.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function findQuintFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await findQuintFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".qnt")) {
      files.push(full);
    }
  }
  return files.sort();
}

/**
 * Extract top-level `module <name> {` declarations from a Quint source file.
 * @param {string} filePath
 * @returns {Promise<string[]>}
 */
async function findModules(filePath) {
  const src = await readFile(filePath, "utf8");
  const modules = [];
  for (const match of src.matchAll(/^module\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)) {
    modules.push(match[1]);
  }
  if (modules.length === 0) {
    throw new Error(`No top-level Quint module found in ${path.relative(appDir, filePath)}`);
  }
  return modules;
}

/**
 * @param {string[]} args
 */
function runQuint(args) {
  console.log(`=== quint ${args.join(" ")} ===`);
  execFileSync("quint", args, { cwd: appDir, stdio: "inherit" });
}

const files = await findQuintFiles(quintDir);
if (files.length === 0) {
  throw new Error(`No .qnt files found under ${path.relative(appDir, quintDir)}`);
}

const relFiles = files.map((f) => path.relative(appDir, f));
const specFiles = relFiles.filter((f) => !f.endsWith("_test.qnt"));
const testFiles = relFiles.filter((f) => f.endsWith("_test.qnt"));

// 1. Typecheck every .qnt file
for (const file of relFiles) {
  runQuint(["typecheck", file]);
}

// 2. Simulate every spec (uses the last top-level module so parameterized specs
//    that end with a concrete `*Instance` module work automatically)
for (const file of specFiles) {
  const modules = await findModules(path.join(appDir, file));
  const mainModule = modules[modules.length - 1];
  runQuint([
    "run",
    file,
    "--main",
    mainModule,
    "--max-steps",
    maxSteps,
    "--max-samples",
    maxSamples,
    "--verbosity",
    "1",
  ]);
}

// 3. Run every test module in every *_test.qnt file
for (const file of testFiles) {
  const modules = await findModules(path.join(appDir, file));
  for (const mod of modules) {
    runQuint(["test", file, "--main", mod]);
  }
}
