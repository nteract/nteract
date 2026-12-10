#!/usr/bin/env node
// Runs the root Vitest suite on --pool=vmThreads (~4x faster JSDOM instantiation
// and module reuse) while running the small set of tests that require a non-VM
// realm (redefining non-configurable `window`/`window.top`, spawning a native
// Vite dev server, or cross-realm WASM `Uint8Array` checks) on --pool=forks.

import { spawnSync } from "node:child_process";

const FORKS_ONLY_TESTS = [
  "apps/notebook/src/lib/__tests__/browser-relay.test.ts",
  "apps/notebook-cloud/viewer/__tests__/browser-signals.test.ts",
  "packages/runtimed/tests/chunked-notebook-doc-persistence.test.ts",
  "src/components/outputs/__tests__/markdown-output.test.tsx",
];

const vpBin = process.platform === "win32" ? "vp.cmd" : "vp";
const spawnOpts = { stdio: "inherit", shell: process.platform === "win32" };
const extraArgs = process.argv.slice(2);

function runVp(args) {
  const res = spawnSync(vpBin, ["test", "run", ...args], spawnOpts);
  if (res.error) {
    console.error(`Failed to spawn ${vpBin}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.signal) {
    console.error(`${vpBin} killed by ${res.signal}`);
    process.exit(1);
  }
  return res.status ?? 1;
}

// If the caller explicitly named files or flags, delegate straight to `vp test run`.
if (extraArgs.length > 0) {
  process.exit(runVp(extraArgs));
}

const excludeArgs = FORKS_ONLY_TESTS.flatMap((file) => ["--exclude", file]);
const vmStatus = runVp(["--pool=vmThreads", ...excludeArgs]);
if (vmStatus !== 0) process.exit(vmStatus);

process.exit(runVp(["--pool=forks", ...FORKS_ONLY_TESTS]));
