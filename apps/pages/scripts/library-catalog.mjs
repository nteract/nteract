// @ts-check
// The view library catalog: the libraries in shared/widget-imports.ts,
// bundled as ES modules that share one split graph, and their manifest.
//
// manifest.json is {imports: id → file name, files: file name → sha256 of its
// bytes}. The catalog's revision is the sha256 of the manifest's text, so the
// revision names every byte. pnpm run build writes the catalog under
// dist/public/catalog/<revision>/, the Pages Worker serves it from there
// (worker/library-catalog.ts), and a view's catalog_revision pins one.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VEGA_CHART_LIBRARY, standardImports } from "../shared/widget-imports.ts";

const defaultEntries = Object.freeze([...standardImports, VEGA_CHART_LIBRARY]);

/** The catalog's directory in a build's dist, and its URL path prefix. */
export const LIBRARY_CATALOG_DIRECTORY = "public/catalog";
/** A catalog file name: the only names a catalog directory holds. */
export const LIBRARY_FILE = /^[\w-]+\.(?:js|css|wasm|json)$/;
export const LIBRARY_MANIFEST = "manifest.json";

/** @param {string | Uint8Array} data */
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/** @param {string} id */
const nameOf = (id) => id.replace(/^@/, "").replaceAll(/[./]/g, "-");

/**
 * Bundle the catalog for the app at `app`. Returns {revision, manifest, files}:
 * the manifest's text and every file by name, manifest.json included. The
 * same sources give the same bytes, so the same revision.
 * @param {string} app
 */
export async function buildLibraryCatalog(app, { entries = defaultEntries } = {}) {
  const requireFromApp = createRequire(path.join(app, "package.json"));
  const siftWasm = await readFile(requireFromApp.resolve("@nteract/sift/sift.wasm"));
  const siftWasmIntegrity = "sha256-" + createHash("sha256").update(siftWasm).digest("base64");
  const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
  const verifiedWasm = path.join(scriptsDir, "../shared/verified-wasm.ts");
  const vegaFrame = path.join(scriptsDir, "../viewer/vega-frame.ts");
  const result = await build({
    absWorkingDir: app,
    entryPoints: entries.map((id) => ({ in: `catalog:${id}`, out: nameOf(id) })),
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
    outdir: path.join(app, ".output-dist/catalog-build"),
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      react: path.join(app, "node_modules/react"),
      "react-dom": path.join(app, "node_modules/react-dom"),
    },
    plugins: [
      {
        name: "catalog-entries",
        setup(plugin) {
          plugin.onResolve({ filter: /^catalog:/ }, ({ path }) => ({
            path: path.slice(8),
            namespace: "catalog",
          }));
          plugin.onLoad({ filter: /.*/, namespace: "catalog" }, async ({ path: id }) => {
            let contents;
            if (id === "@nteract/sift/parquet") {
              // The wasm loads from the library origin, outside import map
              // integrity, so the entry checks it against the hash it
              // carries before Sift sees it (shared/verified-wasm.ts).
              contents = [
                "import {setWasmUrl, loadTableFile as load} from '@nteract/sift';",
                `import {verifiedWasmUrl} from ${JSON.stringify(verifiedWasm)};`,
                "let ready;",
                "export async function loadTableFile(...args) {",
                `  ready ??= verifiedWasmUrl(new URL('./sift.wasm', import.meta.url).href, ${JSON.stringify(siftWasmIntegrity)}).then(setWasmUrl, (error) => { ready = undefined; throw error; });`,
                "  await ready;",
                "  return load(...args);",
                "}",
              ].join("\n");
            } else if (id === VEGA_CHART_LIBRARY) {
              contents = `export * from ${JSON.stringify(vegaFrame)};`;
            } else if (id === "plotly.js") {
              const license = await readFile(
                requireFromApp.resolve("plotly.js-dist-min/LICENSE"),
                "utf8",
              );
              contents = `/*!
${license}
*/
export { default } from "plotly.js-dist-min";`;
            } else if (id.startsWith("react")) {
              // Publish CJS React entry points as real named ESM exports. All
              // importers resolve the same React module within the split graph.
              const names = Object.keys(requireFromApp(id)).filter((name) =>
                /^[a-zA-Z_$][\w$]*$/.test(name),
              );
              contents = `import api from '${id}'; export default api; export const {${names.join(",")}} = api;`;
            } else {
              contents = `export * from '${id}';`;
            }
            return { contents, resolveDir: app };
          });
        },
      },
    ],
  });
  const files = new Map(result.outputFiles.map((f) => [path.basename(f.path), f.contents]));
  files.set("sift.wasm", siftWasm);
  for (const name of files.keys())
    if (!LIBRARY_FILE.test(name) || name === LIBRARY_MANIFEST)
      throw new Error(`The library catalog cannot hold a file named ${name}`);
  const manifest =
    JSON.stringify(
      {
        imports: Object.fromEntries(entries.map((id) => [id, nameOf(id) + ".js"])),
        files: Object.fromEntries(
          [...files]
            .map(([name, data]) => [name, sha256(data)])
            .sort(([a], [b]) => a.localeCompare(b, "en")),
        ),
      },
      null,
      2,
    ) + "\n";
  files.set(LIBRARY_MANIFEST, new TextEncoder().encode(manifest));
  return { revision: sha256(manifest), manifest, files };
}

/** Write `catalog` into `directory`/<revision>/. Returns each file's path
 * relative to `directory`, sorted.
 * @param {string} directory
 * @param {Pick<Awaited<ReturnType<typeof buildLibraryCatalog>>, "revision" | "files">} catalog
 */
export async function writeLibraryCatalog(directory, { revision, files }) {
  const into = path.join(directory, revision);
  await mkdir(into, { recursive: true });
  for (const [name, data] of files) await writeFile(path.join(into, name), data);
  return [...files.keys()].map((name) => `${revision}/${name}`).sort();
}
