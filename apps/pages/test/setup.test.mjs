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

function fixture({ installed = true, cached = false } = {}) {
  const calls = [];
  const written = new Map();
  const symlinks = [];
  return {
    calls,
    written,
    symlinks,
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
          if (file === path.join(".source-cache/automerge-repo", ".git")) return cached;
          return false;
        },
        mkdirSync() {},
        cpSync() {},
        rmSync() {},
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
    },
  };
}

test("setup fetches, patches, compiles, and links pinned automerge-repo", () => {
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
  assert.deepEqual(f.symlinks, [
    [
      path.join("..", "..", "upstream/packages/automerge-repo"),
      path.join("node_modules", "@automerge", "automerge-repo"),
    ],
  ]);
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
