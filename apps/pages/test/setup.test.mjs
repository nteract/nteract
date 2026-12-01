import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { revision, setup } from "../setup.mjs";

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

const AUTOMERGE_PIN = "https://example.org/automerge-3.5.0-fixture.tgz";

function fixture({ installed = true, cached = false, wordgardLinked = true } = {}) {
  const calls = [];
  const written = new Map();
  const symlinks = [];
  const renames = [];
  return {
    calls,
    written,
    symlinks,
    renames,
    options: {
      root: "/fixture/",
      chdir() {},
      exec(file, args) {
        calls.push([file, args]);
        if (args.includes("rev-parse")) return cached ? revision : "";
        return "";
      },
      fs: {
        existsSync: (file) => {
          if (file === path.join("node_modules", "@automerge")) return installed;
          if (file === path.join("node_modules", "wordgard")) return installed;
          if (file === path.join(".source-cache/automerge-repo", ".git")) return cached;
          return false;
        },
        lstatSync: () => ({ isSymbolicLink: () => wordgardLinked }),
        realpathSync: (file) => `/store/${file}`,
        mkdirSync() {},
        cpSync() {},
        rmSync() {},
        renameSync: (from, to) => renames.push([from, to]),
        symlinkSync: (from, to) => symlinks.push([from, to]),
        writeFileSync: (file, text) => written.set(file, text),
        readFileSync: (file) =>
          file === "package.json"
            ? JSON.stringify({ dependencies: { "@automerge/automerge": AUTOMERGE_PIN } })
            : JSON.stringify({
                dependencies: {
                  "@automerge/automerge": "catalog:",
                  debug: "catalog:",
                },
              }),
      },
      patch: () => {
        calls.push(["patch-upstream"]);
        return {};
      },
      patchEditor: (dir) => {
        calls.push(["patch-wordgard", dir]);
      },
    },
  };
}

test("setup fetches, patches, compiles, and links pinned automerge-repo and wordgard", () => {
  const f = fixture();
  setup([], f.options);
  const fetch = f.calls.find(([, args]) => args?.includes("fetch"));
  assert.ok(fetch[1].includes(revision));
  assert.deepEqual(
    f.calls.filter(([file]) => file === "pnpm"),
    [["pnpm", ["run", "build:upstream"]]],
  );
  const upstream = JSON.parse(f.written.get("upstream/packages/automerge-repo/package.json"));
  assert.equal(upstream.dependencies["@automerge/automerge"], AUTOMERGE_PIN);
  assert.equal(JSON.parse(f.written.get("upstream-provenance.json")).automerge, AUTOMERGE_PIN);
  assert.deepEqual(f.renames, [
    [path.join("node_modules", ".wordgard-patched"), path.join("node_modules", "wordgard")],
  ]);
  assert.ok(
    f.calls.some(
      ([name, dir]) =>
        name === "patch-wordgard" && dir === path.join("node_modules", ".wordgard-patched"),
    ),
  );
  assert.deepEqual(f.symlinks, [
    [
      path.dirname("/store/" + path.join("node_modules", "wordgard")),
      path.join("node_modules", ".wordgard-patched", "node_modules"),
    ],
    [
      path.join("..", "..", "upstream/packages/automerge-repo"),
      path.join("node_modules", "@automerge", "automerge-repo"),
    ],
  ]);
});

test("setup skips re-patching wordgard once materialized as a local directory", () => {
  const f = fixture({ wordgardLinked: false });
  setup([], f.options);
  assert.equal(f.renames.length, 0);
  assert.ok(!f.calls.some(([name]) => name === "patch-wordgard"));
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
