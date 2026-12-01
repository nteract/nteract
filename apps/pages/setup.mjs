import { execFileSync } from "node:child_process";
import * as nodeFs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { patchUpstream } from "./patch-upstream.mjs";
import { patchWordgard } from "./patch-wordgard.mjs";

export const revision = "afec0444191a5a662e065f24193bef58ab07122a";
const repoUrl = "https://github.com/automerge/automerge-repo.git";
const cache = ".source-cache/automerge-repo";
const target = "upstream/packages/automerge-repo";
const linkedRepo = path.join("node_modules", "@automerge", "automerge-repo");
const installedWordgard = path.join("node_modules", "wordgard");
const stagingWordgard = path.join("node_modules", ".wordgard-patched");
const usage = "Usage: setup.mjs";

const defaultRun = (file, args, options = {}) =>
  execFileSync(file, args, { stdio: "inherit", ...options });

const defaultOut = (file, args, options = {}) =>
  execFileSync(file, args, { encoding: "utf8", ...options }).trim();

export function setup(
  args = [],
  {
    root = fileURLToPath(new URL("./", import.meta.url)),
    chdir = process.chdir,
    exec = defaultRun,
    out = defaultOut,
    fs = nodeFs,
    patch = patchUpstream,
    patchEditor = patchWordgard,
  } = {},
) {
  if (args.length > 0) throw new Error(usage);
  const run = (file, argv, options = {}) => exec(file, argv, options);
  const readOut = (file, argv, options = {}) =>
    exec === defaultRun ? out(file, argv, options) : String(exec(file, argv, options) ?? "").trim();

  chdir(root);
  const {
    existsSync,
    lstatSync,
    mkdirSync,
    cpSync,
    readFileSync,
    realpathSync,
    renameSync,
    writeFileSync,
    rmSync,
    symlinkSync,
  } = fs;

  if (!existsSync(path.join("node_modules", "@automerge"))) {
    throw new Error(
      "Workspace dependencies are not installed. Run `pnpm install` from the repository root first.",
    );
  }

  const cached = existsSync(path.join(cache, ".git"));
  if (!cached) {
    mkdirSync(".source-cache", { recursive: true });
    run("git", ["init", "-q", cache]);
    run("git", ["-C", cache, "remote", "add", "origin", repoUrl]);
  }
  const hasRevision = () => {
    try {
      return (
        readOut("git", ["-C", cache, "rev-parse", "--verify", `${revision}^{commit}`], {
          stdio: ["ignore", "pipe", "ignore"],
        }) === revision
      );
    } catch {
      return false;
    }
  };
  if (!hasRevision()) {
    run("git", ["-C", cache, "fetch", "--depth", "1", "origin", revision]);
  }
  run("git", ["-C", cache, "checkout", "-q", "--force", revision]);

  mkdirSync("upstream/packages", { recursive: true });
  rmSync(target, { recursive: true, force: true });
  cpSync(path.join(cache, "packages/automerge-repo"), target, { recursive: true });
  for (const name of ["tsconfig.base.json", "tsconfig.lib.json", "LICENSE"]) {
    cpSync(path.join(cache, name), path.join("upstream", name));
  }

  const automergePin = JSON.parse(readFileSync("package.json", "utf8")).dependencies?.[
    "@automerge/automerge"
  ];
  if (typeof automergePin !== "string" || !automergePin) {
    throw new Error("apps/pages/package.json must declare @automerge/automerge");
  }
  const pkgPath = path.join(target, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.dependencies = Object.fromEntries(
    Object.entries(pkg.dependencies).map(([k, v]) => [
      k,
      k === "@automerge/automerge"
        ? automergePin
        : v === "catalog:"
          ? { debug: "4.4.3", eventemitter3: "5.0.4", uuid: "14.0.1", "cbor-x": "1.6.4" }[k] || v
          : v,
    ]),
  );
  delete pkg.devDependencies;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

  const patches = patch("upstream");
  writeFileSync(
    "upstream-provenance.json",
    JSON.stringify(
      {
        upstream: repoUrl,
        revision,
        package: "packages/automerge-repo",
        automerge: automergePin,
        patches,
      },
      null,
      2,
    ) + "\n",
  );

  // Materialize a local writable copy of wordgard before patching so pnpm's
  // hardlinked content-addressed store is never mutated, and link its .pnpm
  // sibling node_modules so wordgard's own transitive dependencies resolve.
  if (existsSync(installedWordgard) && lstatSync(installedWordgard).isSymbolicLink()) {
    const resolvedWordgard = realpathSync(installedWordgard);
    rmSync(stagingWordgard, { recursive: true, force: true });
    cpSync(resolvedWordgard, stagingWordgard, { recursive: true });
    symlinkSync(path.dirname(resolvedWordgard), path.join(stagingWordgard, "node_modules"), "dir");
    patchEditor(stagingWordgard);
    rmSync(installedWordgard, { recursive: true, force: true });
    renameSync(stagingWordgard, installedWordgard);
  }

  // Build upstream/packages/automerge-repo and link it into node_modules so
  // plain Node, tsx, tsc, esbuild, and vitest all resolve it natively without
  // making the gitignored upstream checkout a pnpm workspace member.
  run("pnpm", ["run", "build:upstream"]);
  rmSync(linkedRepo, { recursive: true, force: true });
  symlinkSync(path.join("..", "..", target), linkedRepo, "dir");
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
