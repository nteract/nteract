// @ts-check
import { copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

// The checker needs Lucide's export names. Resolve them in Node when building
// either the release Worker or a local fixture so React stays out of the Worker.
export function checkerDefines() {
  const names = Object.keys(createRequire(import.meta.url)("lucide-react"));
  return { __PAGES_LUCIDE_EXPORTS__: JSON.stringify(names.join(" ")) };
}

// The WASM the Worker imports: compiled modules that ship beside index.js.
// Automerge's workerd entry imports its binary; Pages' `#sift-wasm` imports
// Sift's (worker/sift-wasm.workerd.ts). The browser copies of both are
// separate hashed assets under public/ (scripts/build.mjs).
// Each value is the directory that owns the binary, as its real path ends.
/** @type {Readonly<Record<string, string>>} */
const MODULE_SOURCES = Object.freeze({
  "automerge.wasm": "/node_modules/@automerge/automerge/",
  "sift.wasm": "/packages/sift/public/wasm/",
});

/** Every Worker module, by its file name in a build, a release and a stage. */
export const WORKER_MODULES = Object.freeze(Object.keys(MODULE_SOURCES));

/** The module a resolved `.wasm` path ships as: the one its package owns.
 * @param {string} resolved
 */
export function workerModuleName(resolved) {
  const normalized = resolved.split(path.sep).join("/");
  const name = WORKER_MODULES.find((file) => normalized.includes(MODULE_SOURCES[file]));
  if (!name) throw Error(`The Worker imports WASM no Worker module names: ${resolved}`);
  return name;
}

/** esbuild plugin: copy each `.wasm` the Worker imports to `outdir` under its
 * module name, and leave the import to the runtime as a compiled module.
 * @param {string} outdir
 * @returns {import("esbuild").Plugin}
 */
export function workerWasmPlugin(outdir) {
  return {
    name: "worker-wasm",
    setup(b) {
      b.onResolve({ filter: /\.wasm$/ }, async (args) => {
        const resolved = args.path.startsWith(".")
          ? path.resolve(args.resolveDir, args.path)
          : createRequire(path.join(args.resolveDir, "noop.js")).resolve(args.path);
        const name = workerModuleName(resolved);
        await copyFile(resolved, path.join(outdir, name));
        return { path: `./${name}`, external: true };
      });
    },
  };
}
