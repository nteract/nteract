// @ts-check
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerCrateDir = path.join(appDir, "crates/worker");
const pkgDir = path.join(appDir, "target/pkg");
const distDir = path.join(appDir, "dist");
const wasmFileName = "authsu_worker_bg.wasm";

if (process.env.PREBUILT !== "1") {
  execFileSync(
    "wasm-pack",
    [
      "build",
      workerCrateDir,
      "--target",
      "web",
      "--release",
      "--out-dir",
      pkgDir,
      "--out-name",
      "authsu_worker",
    ],
    { cwd: appDir, stdio: "inherit" },
  );
  // wasm-pack writes a .gitignore containing "*" into out-dir; drop it so
  // tooling inspecting target/pkg does not hit surprises.
  await rm(path.join(pkgDir, ".gitignore"), { force: true });
}

await mkdir(distDir, { recursive: true });
// Preserve workerd's local persistent state (dist/.cloudflare) across rebuilds.
for (const entry of await readdir(distDir)) {
  if (entry === ".cloudflare") {
    continue;
  }
  await rm(path.join(distDir, entry), { recursive: true, force: true });
}

/** @type {import("esbuild").Plugin} */
const copyWasmPlugin = {
  name: "copy-authsu-wasm",
  setup(b) {
    b.onResolve({ filter: /\.wasm$/ }, async (args) => {
      const resolved = path.resolve(args.resolveDir, args.path);
      const base = path.basename(resolved);
      if (base !== wasmFileName) {
        throw new Error(`Unexpected WASM module import: ${resolved}`);
      }
      await copyFile(resolved, path.join(distDir, wasmFileName));
      return { path: `./${wasmFileName}`, external: true };
    });
  },
};

await build({
  entryPoints: [path.join(appDir, "worker/index.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  conditions: ["workerd"],
  external: ["node:*"],
  outfile: path.join(distDir, "index.js"),
  plugins: [copyWasmPlugin],
});

await writeFile(
  path.join(distDir, "wrangler.json"),
  JSON.stringify(
    {
      name: "authsu",
      main: "index.js",
      no_bundle: true,
      compatibility_date: "2026-10-18",
      d1_databases: [
        {
          binding: "DB",
          database_name: "authsu",
          database_id: "authsu-local",
          migrations_dir: "../migrations",
        },
      ],
      queues: {
        producers: [
          {
            queue: "authsu-sync",
            binding: "SYNC_QUEUE",
          },
        ],
      },
      triggers: {
        crons: ["*/10 * * * *"],
      },
      vars: {
        API_ORIGIN: "http://localhost:8787",
        UI_ORIGIN: "http://localhost:3000",
      },
    },
    null,
    2,
  ),
);

console.log("Built authsu Rust/WASM Worker into dist/.");
