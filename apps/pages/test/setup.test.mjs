import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setup } from "../setup.mjs";

test("symlinked CLI executes setup validation instead of silently succeeding", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pages-setup-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const link = path.join(directory, "setup.mjs");
  symlinkSync(fileURLToPath(new URL("../setup.mjs", import.meta.url)), link);
  const result = spawnSync(process.execPath, [link, "--unknown"], {
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: setup.mjs/);
});

function fixture({ installed = true, wordgardLinked = true, realpath } = {}) {
  const calls = [];
  const symlinks = [];
  const renames = [];
  return {
    calls,
    symlinks,
    renames,
    options: {
      root: "/fixture/",
      chdir() {},
      fs: {
        existsSync: (file) => file === path.join("node_modules", "wordgard") && installed,
        lstatSync: () => ({ isSymbolicLink: () => wordgardLinked }),
        realpathSync: (file) => realpath ?? `/store/${file}`,
        cpSync() {},
        rmSync() {},
        renameSync: (from, to) => renames.push([from, to]),
        symlinkSync: (from, to) => symlinks.push([from, to]),
      },
      patchEditor: (dir) => {
        calls.push(["patch-wordgard", dir]);
      },
    },
  };
}

test("setup materializes and patches wordgard without touching pnpm's store", () => {
  const f = fixture();
  setup([], f.options);
  assert.deepEqual(f.renames, [
    [path.join("node_modules", ".wordgard-patched"), path.join("node_modules", "wordgard")],
  ]);
  assert.deepEqual(f.symlinks, [
    [
      path.dirname("/store/" + path.join("node_modules", "wordgard")),
      path.join("node_modules", ".wordgard-patched", "node_modules"),
    ],
  ]);
  assert.deepEqual(f.calls, [["patch-wordgard", path.join("node_modules", ".wordgard-patched")]]);
});

test("setup links sibling node_modules one level above a scoped wordgard package", () => {
  const scopedNodeModules = path.join(
    "/store",
    ".pnpm",
    "@nerd-bible+wordgard@0.7.0-1122-gf631d2e",
    "node_modules",
  );
  const f = fixture({
    realpath: path.join(scopedNodeModules, "@nerd-bible", "wordgard"),
  });
  setup([], f.options);
  assert.deepEqual(f.renames, [
    [path.join("node_modules", ".wordgard-patched"), path.join("node_modules", "wordgard")],
  ]);
  assert.deepEqual(f.symlinks, [
    [scopedNodeModules, path.join("node_modules", ".wordgard-patched", "node_modules")],
  ]);
  assert.deepEqual(f.calls, [["patch-wordgard", path.join("node_modules", ".wordgard-patched")]]);
});

test("setup skips re-patching wordgard once materialized as a local directory", () => {
  const f = fixture({ wordgardLinked: false });
  setup([], f.options);
  assert.equal(f.renames.length, 0);
  assert.equal(f.calls.length, 0);
});

test("setup refuses unknown arguments and missing workspace install", () => {
  for (const args of [["--unknown"], ["--acquire-only"]]) {
    const f = fixture();
    assert.throws(() => setup(args, f.options), /Usage/);
    assert.equal(f.calls.length, 0);
  }
  const missing = fixture({ installed: false });
  assert.throws(() => setup([], missing.options), /pnpm install/);
  assert.equal(missing.calls.length, 0);
});
