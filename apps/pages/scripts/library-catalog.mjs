// @ts-check
// The view library catalog: the libraries in shared/widget-imports.ts,
// bundled as independently split groups, and their manifest.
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
import {
  VEGA_CHART_LIBRARY,
  maplibreExports,
  standardImports,
  viewComponents,
} from "../shared/widget-imports.ts";

import { compilePagesTailwind } from "./browser-tailwind.mjs";

const defaultEntries = Object.freeze([...standardImports, VEGA_CHART_LIBRARY]);

/** The catalog's directory in a build's dist, and its URL path prefix. */
export const LIBRARY_CATALOG_DIRECTORY = "public/catalog";
/** A catalog file name: the only names a catalog directory holds. */
export const LIBRARY_FILE = /^[\w-]+\.(?:js|css|wasm|json|woff2?|ttf)$/;
/** The managed CDN keeps this stylesheet and its hashed fonts across catalog revisions.
 * @param {string} cssHash */
export const katexAssetDirectory = (cssHash) => `assets/katex/${cssHash}`;
const managedLibraryOrigin = "https://libraries.kilousercontent.com";
export const LIBRARY_MANIFEST = "manifest.json";

/** @param {string | Uint8Array} data */
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/** @param {string} id */
const nameOf = (id) => id.replace(/^@\/?/, "").replaceAll(/[./]/g, "-");

/**
 * Bundle the catalog for the app at `app`. Returns {revision, manifest, files, staticChunks}:
 * the manifest's text, every file by name including manifest.json, and the
 * direct static chunks keyed by the importing library's integrity value. The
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
  const viewRuntime = path.join(scriptsDir, "../shared/view-runtime.ts");
  // Preserve the established shared graph. New packages build on their own;
  // subpaths from Semiotic share code with one another.
  const core = new Set([
    "react",
    "react-dom",
    "react-dom/client",
    "react/jsx-runtime",
    "d3",
    "@observablehq/plot",
    "plotly.js",
    "@nteract/sift/parquet",
    VEGA_CHART_LIBRARY,
  ]);
  const groups = Map.groupBy(entries, (id) =>
    core.has(id)
      ? "core"
      : Object.hasOwn(viewComponents, id)
        ? "view-ui"
        : id.startsWith("semiotic/")
          ? "semiotic"
          : id,
  );
  if (
    groups.has("semiotic") ||
    groups.has("view-ui") ||
    groups.has("lucide-react") ||
    groups.has("@nteract/view")
  ) {
    // A focused catalog still needs one copy of the React peer entries. Only
    // the caller's requested names are exposed in the public import map.
    const peers = [
      "react",
      "react-dom",
      ...(groups.has("@nteract/view") ? ["react-dom/client"] : []),
      "react/jsx-runtime",
    ];
    groups.set("core", [...new Set([...(groups.get("core") ?? []), ...peers])]);
  }
  const files = new Map();
  if (entries.includes("katex")) {
    const style = await build({
      entryPoints: { katex: requireFromApp.resolve("katex/dist/katex.min.css") },
      bundle: true,
      minify: true,
      write: false,
      outdir: app,
      assetNames: "[name]-[hash]",
      loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
    });
    for (const asset of style.outputFiles) files.set(path.basename(asset.path), asset.contents);
    // Keep the font license with the redistributed styles and fonts.
    const license = await readFile(
      path.join(scriptsDir, "../../../scripts/licenses/katex-fonts.txt"),
      "utf8",
    );
    files.set(
      "katex.css",
      Buffer.concat([Buffer.from("/*" + license + "*/\n"), files.get("katex.css")]),
    );
  }
  const componentEntries = groups.get("view-ui") ?? [];
  const componentStyles = componentEntries.length
    ? await compilePagesTailwind(path.join(app, "shared/view-components.css"), app, {
        sourceFiles: componentEntries.map((id) =>
          path.resolve(app, "../../src", id.slice(2) + ".tsx"),
        ),
      })
    : "";
  // The viewer can start the shared chunks alongside an entry module. Keep
  // this build hint out of the manifest so saved catalog pins stay valid.
  /** @type {Record<string, string[]>} */
  const staticChunks = {};
  for (const [group, groupEntries] of groups) {
    const result = await build({
      absWorkingDir: app,
      entryPoints: groupEntries.map((id) => ({ in: `catalog:${id}`, out: nameOf(id) })),
      bundle: true,
      splitting: true,
      metafile: true,
      // Lazy chunks from dependencies can have dots in their source basename.
      chunkNames: group === "core" ? undefined : "chunk-[hash]",
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: true,
      write: false,
      outdir: path.join(app, ".output-dist/catalog-build"),
      define: { "process.env.NODE_ENV": '"production"' },
      jsx: "automatic",
      alias: {
        ...(group === "view-ui" ? { "@": path.resolve(app, "../../src") } : {}),
        react: path.join(app, "node_modules/react"),
        "react-dom": path.join(app, "node_modules/react-dom"),
      },
      plugins: [
        {
          name: "catalog-entries",
          setup(plugin) {
            if (group !== "core") {
              // Route ESM imports and CommonJS requires through the same React
              // instance that a view gets from the catalog.
              plugin.onResolve(
                { filter: /^(react|react-dom|react-dom\/client|react\/jsx-runtime)$/ },
                ({ path: id }) => ({ path: id, namespace: "shared-react" }),
              );
              plugin.onLoad({ filter: /.*/, namespace: "shared-react" }, ({ path: id }) => ({
                contents: `export * from "./${nameOf(id)}.js"; export {default} from "./${nameOf(id)}.js";`,
              }));
              plugin.onResolve({ filter: /.*/, namespace: "shared-react" }, ({ path }) => ({
                path,
                external: true,
              }));
            }
            if (group === "view-ui") {
              plugin.onResolve({ filter: /^view-component-styles$/ }, () => ({
                path: "styles",
                namespace: "view-ui",
              }));
              plugin.onLoad({ filter: /.*/, namespace: "view-ui" }, () => ({
                contents: `const style = document.createElement("style");
                  style.textContent = ${JSON.stringify(componentStyles)};
                  document.head.append(style);`,
              }));
            }
            plugin.onResolve({ filter: /^catalog:/ }, ({ path }) => ({
              path: path.slice(8),
              namespace: "catalog",
            }));
            plugin.onLoad({ filter: /.*/, namespace: "catalog" }, async ({ path: id }) => {
              let contents;
              if (Object.hasOwn(viewComponents, id)) {
                contents = `import "view-component-styles"; export * from "${id}";`;
              } else if (id === "@nteract/sift/parquet") {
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
              } else if (id === "maplibre-gl") {
                // The v5 distribution includes its classic blob worker, which runs in
                // the opaque-origin view. Install its control CSS only on import.
                const dist = path.dirname(requireFromApp.resolve(id));
                const css = await readFile(path.join(dist, "maplibre-gl.css"), "utf8");
                const license = await readFile(path.join(dist, "LICENSE.txt"), "utf8");
                contents = `/*!
${license}
*/
import api from "maplibre-gl";
const style = document.createElement("style");
style.textContent = ${JSON.stringify(css)};
document.head.append(style);
export default api;
export const {${maplibreExports.join(",")}} = api;`;
              } else if (id === "katex") {
                const integrity =
                  "sha256-" + createHash("sha256").update(files.get("katex.css")).digest("base64");
                const hostedStyle =
                  managedLibraryOrigin +
                  "/" +
                  katexAssetDirectory(sha256(files.get("katex.css"))) +
                  "/katex.css";
                contents = `
export * from "katex";
export {default} from "katex";
const link = document.createElement("link");
link.rel = "stylesheet";
link.crossOrigin = "anonymous";
link.integrity = ${JSON.stringify(integrity)};
const local = new URL("./katex.css", import.meta.url);
link.href = local.origin === ${JSON.stringify(managedLibraryOrigin)} ? ${JSON.stringify(hostedStyle)} : local.href;
document.head.append(link);`;
              } else if (id === VEGA_CHART_LIBRARY) {
                contents = `export * from ${JSON.stringify(vegaFrame)};`;
              } else if (id === "@nteract/view") {
                contents = `export * from ${JSON.stringify(viewRuntime)};`;
              } else if (id === "wavesurfer.js" || id.startsWith("wavesurfer.js/")) {
                const license = await readFile(
                  path.join(app, "node_modules/wavesurfer.js/LICENSE"),
                  "utf8",
                );
                contents = `/*!\n${license}\n*/\nexport { default } from '${id}';`;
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
              if (
                group === "semiotic" ||
                group === "lucide-react" ||
                group === "topojson-client" ||
                group === "pele" ||
                group === "katex"
              ) {
                const license = await readFile(
                  path.join(app, "node_modules", group, "LICENSE"),
                  "utf8",
                );
                contents = `/*!\n${license}\n*/\n${contents}`;
              }
              return { contents, resolveDir: app };
            });
          },
        },
      ],
    });
    for (const [filename, output] of Object.entries(result.metafile.outputs)) {
      if (!output.entryPoint?.startsWith("catalog:")) continue;
      const chunks = output.imports
        .filter((item) => item.kind === "import-statement" && !item.external)
        .map((item) => path.basename(item.path));
      if (!chunks.length) continue;
      // Catalog revisions can differ while a library is byte-identical.
      // The entry's digest covers the exact relative chunk names it imports.
      const entry = result.outputFiles.find((file) => file.path === path.resolve(app, filename));
      if (!entry) throw Error("Missing catalog entry: " + filename);
      const integrity = "sha256-" + createHash("sha256").update(entry.contents).digest("base64");
      staticChunks[integrity] = chunks;
    }
    for (const file of result.outputFiles) {
      const name = path.basename(file.path);
      if (files.has(name) && !Buffer.from(files.get(name)).equals(file.contents))
        throw Error("Conflicting catalog file: " + name);
      files.set(name, file.contents);
    }
  }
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
  return { revision: sha256(manifest), manifest, files, staticChunks };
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
