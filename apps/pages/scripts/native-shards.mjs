#!/usr/bin/env node
// Duration-weighted sharding for the native Pages test suite (`pnpm test`).
// Usage:
//   node scripts/native-shards.mjs --shard 1/4
//   node scripts/native-shards.mjs --list --shard 1/4

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseShardSpec, partitionSuites } from "./e2e-shards.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const NATIVE_TEST_DIRS = ["worker", "model", "shared", "viewer", "sync", "test", "scripts"];

// Measured CI durations (seconds) for the heaviest native test files.
// Every other file defaults to 1s so LPT packs both heavy files and file count evenly.
export const HEAVY_WEIGHTS = Object.freeze({
  "viewer/main-startup.test.mjs": 80,
  "model/concurrent-edits.test.mjs": 75,
  "worker/listing-source.test.mjs": 65,
  "model/node-addresses.test.mjs": 60,
  "worker/page-lifecycle.test.mjs": 51,
  "model/block-reads.test.mjs": 47,
  "worker/receipt-capacity.test.mjs": 44,
  "worker/catalog-index.test.mjs": 22,
  "viewer/view-embed.test.mjs": 22,
  "model/merge-readers.test.mjs": 22,
  "model/markdown-serializer.test.mjs": 20,
  "model/page-surfaces.test.mjs": 19,
  "model/native-read.test.mjs": 19,
  "model/comment-read.test.mjs": 15,
  "model/structural-roundtrip.test.mjs": 12,
  "model/blank-block.test.mjs": 10,
  "worker/active-nodes.property.test.mjs": 10,
  "model/replace-match.test.mjs": 9,
  "worker/auth-events.test.mjs": 8,
  "test/check-view.test.mjs": 8,
  "worker/comments-scale.test.mjs": 7,
  "worker/host-writers.test.mjs": 7,
  "viewer/remote-change-cost.test.mjs": 7,
  "viewer/wordgard-binding-parity.test.mjs": 6,
  "sync/missing-dependencies.test.mjs": 5,
  "test/output-frame-bootstrap.test.mjs": 5,
});

/**
 * @param {string} [root]
 * @returns {Array<{ name: string, weight: number }>}
 */
export function discoverNativeTests(root = appDir) {
  /** @type {Array<{ name: string, weight: number }>} */
  const entries = [];
  for (const dir of NATIVE_TEST_DIRS) {
    const files = readdirSync(path.join(root, dir))
      .filter((name) => name.endsWith(".test.mjs"))
      .sort();
    for (const file of files) {
      const rel = `${dir}/${file}`;
      const weight = Object.prototype.hasOwnProperty.call(HEAVY_WEIGHTS, rel)
        ? HEAVY_WEIGHTS[/** @type {keyof typeof HEAVY_WEIGHTS} */ (rel)]
        : 1;
      entries.push({ name: rel, weight });
    }
  }
  return entries;
}

/**
 * @param {{ index: number, total: number }} shard
 * @param {string} [root]
 * @returns {string[]}
 */
export function selectNativeShard(shard, root = appDir) {
  return partitionSuites(discoverNativeTests(root), shard).map((entry) => entry.name);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const args = process.argv.slice(2);
  // PAGES_NATIVE_SHARD allows selecting a shard via env for local runs; --shard wins.
  let shardRaw = process.env.PAGES_NATIVE_SHARD?.trim() || null;
  let listOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--shard") shardRaw = args[++i] ?? "";
    else if (arg.startsWith("--shard=")) shardRaw = arg.slice("--shard=".length);
    else if (arg === "--list") listOnly = true;
    else throw new Error(`Unknown argument "${arg}". Expected --shard <index>/<total> or --list.`);
  }
  const shard = shardRaw !== null ? parseShardSpec(shardRaw) : { index: 1, total: 1 };
  const files = selectNativeShard(shard);
  if (!files.length)
    throw new Error(`No test files selected for shard ${shard.index}/${shard.total}.`);

  if (listOnly) {
    for (const file of files) console.log(file);
    process.exit(0);
  }

  const build = spawnSync(process.execPath, ["scripts/build-output.mjs"], {
    cwd: appDir,
    stdio: "inherit",
  });
  if (build.error) {
    console.error(`Failed to spawn build-output.mjs: ${build.error.message}`);
    process.exit(1);
  }
  if (build.status !== 0) {
    if (build.signal) console.error(`build-output.mjs killed by ${build.signal}`);
    process.exit(build.status ?? 1);
  }

  const tsxBin = path.join(
    appDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsx.cmd" : "tsx",
  );
  const run = spawnSync(tsxBin, ["--tsconfig", "tsconfig.runtime.json", "--test", ...files], {
    cwd: appDir,
    stdio: "inherit",
  });
  if (run.error) {
    console.error(`Failed to spawn tsx: ${run.error.message}`);
    process.exit(1);
  }
  if (run.signal) console.error(`tsx killed by ${run.signal}`);
  process.exit(run.status ?? 1);
}
