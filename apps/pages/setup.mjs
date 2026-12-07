// @ts-check
import * as nodeFs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { patchWordgard } from "./patch-wordgard.mjs";

const installedWordgard = path.join("node_modules", "wordgard");
const stagingWordgard = path.join("node_modules", ".wordgard-patched");
const usage = "Usage: setup.mjs";

/** @param {string[]} [args] */
export function setup(
  args = [],
  {
    root = fileURLToPath(new URL("./", import.meta.url)),
    chdir = process.chdir,
    fs = nodeFs,
    patchEditor = patchWordgard,
  } = {},
) {
  if (args.length > 0) throw new Error(usage);

  chdir(root);
  const { existsSync, lstatSync, cpSync, realpathSync, renameSync, rmSync, symlinkSync } = fs;

  if (!existsSync(installedWordgard)) {
    throw new Error(
      "Workspace dependencies are not installed. Run `pnpm install` from the repository root first.",
    );
  }

  // Materialize a local writable copy of wordgard before patching so pnpm's
  // hardlinked content-addressed store is never mutated, and link its .pnpm
  // sibling node_modules so wordgard's own transitive dependencies resolve.
  // For a scoped package (…/node_modules/@scope/pkg), the parent directory is
  // the scope directory and dependencies sit one level higher.
  if (lstatSync(installedWordgard).isSymbolicLink()) {
    const resolvedWordgard = realpathSync(installedWordgard);
    const parentDir = path.dirname(resolvedWordgard);
    const depsDir = path.basename(parentDir).startsWith("@") ? path.dirname(parentDir) : parentDir;
    rmSync(stagingWordgard, { recursive: true, force: true });
    cpSync(resolvedWordgard, stagingWordgard, { recursive: true });
    symlinkSync(depsDir, path.join(stagingWordgard, "node_modules"), "dir");
    patchEditor(stagingWordgard);
    rmSync(installedWordgard, { recursive: true, force: true });
    renameSync(stagingWordgard, installedWordgard);
  }
}

const invokedAs = () => {
  if (!process.argv[1]) return false;
  try {
    return (
      nodeFs.realpathSync(process.argv[1]) === nodeFs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
};

if (invokedAs()) {
  try {
    setup(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
