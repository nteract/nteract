// @ts-check
import { EMPTY_STATE_ART, emptyArtPath } from "../shared/empty-state-art.ts";
import { viewerCsp } from "../shared/viewer-csp.ts";
import { AUTH_D1, USAGE_D1 } from "./d1-databases.mjs";
import { workerShape } from "./worker-shape.mjs";
import { checkerDefines, workerWasmPlugin } from "./worker-modules.mjs";
import { mermaidSource } from "./browser-mermaid.mjs";
import { wasmUrlDefine } from "./browser-wasm.mjs";
import { siftCsvWasmPath, siftWasmPath } from "./browser-sift.mjs";
import { ensureSiftWasm } from "./sift-wasm.mjs";
import { formatsByType } from "../model/document-types.ts";
import { sourceFingerprint, writeBuildReceipt } from "./source-fingerprint.mjs";
import { OUTPUT_WORKER, releaseFilesOf } from "./stage-artifacts.mjs";
import { bootstrapSha256, bundleOutputWorker, writeFrameHtml } from "./build-output.mjs";
import {
  LIBRARY_CATALOG_DIRECTORY,
  buildLibraryCatalog,
  writeLibraryCatalog,
} from "./library-catalog.mjs";
import {
  CRITICAL_PATH_CEILING,
  VIEWER_ASSETS,
  viewerBootstrapHash,
  criticalPath,
  hashedAssetPath,
  headersFile,
  publicUrl,
  chartChunk,
  shellAssetDefine,
  stylesCovered,
  viewerAsset,
  viewerBuildOptions,
  viewerSplit,
  withHashedAssets,
  withInlineFavicon,
  executableViewPreloads,
  withModulePreloads,
  withProductName,
  withWaitingMark,
} from "./viewer-chunks.mjs";
import { build } from "esbuild";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const dist = path.join(app, "dist");
ensureSiftWasm();
const expectedFingerprint = sourceFingerprint(app, { verifyInstalled: true }).sha256;
// The Worker and viewer embed the same build id; shared/build-identity.ts
// reads it. Keep the length aligned with writeBuildReceipt's build_id.
const buildDefine = { __PAGES_BUILD__: JSON.stringify(expectedFingerprint.slice(0, 12)) };
// A failed in-place build must not leave an older receipt beside mixed outputs.
await rm(path.join(dist, "build-receipt.json"), { force: true });
await mkdir(path.join(dist, "public"), { recursive: true });
// Hashed names change with their contents; drop the previous build's files.
// public/ then serves only this build's shell, never a file under its source
// name.
await rm(path.join(dist, "public/chunks"), { recursive: true, force: true });
for (const name of await readdir(path.join(dist, "public")))
  if (viewerAsset(`public/${name}`) || VIEWER_ASSETS.includes(name))
    await rm(path.join(dist, "public", name));

// Source name → hashed dist path for each shell asset (VIEWER_ASSETS).
/** @type {Record<string, string>} */
const assets = {};
/** @param {string} name
 * @param {string | Uint8Array} bytes */
async function writeAsset(name, bytes) {
  assets[name] = hashedAssetPath(name, bytes);
  await writeFile(path.join(dist, assets[name]), bytes);
}
/** @param {{outputFiles: import("esbuild").OutputFile[]}} result */
const firstOutput = ({ outputFiles }) => outputFiles[0].contents;

// Hashed before theme.js, which preloads it on routes that open a document.
await writeAsset(
  "automerge.wasm",
  await readFile(require.resolve("@automerge/automerge/automerge.wasm")),
);
const bootstrap = new TextDecoder().decode(
  firstOutput(
    await build({
      entryPoints: [path.join(app, "viewer/theme-bootstrap.ts")],
      bundle: true,
      format: "iife",
      platform: "browser",
      target: "es2022",
      minify: true,
      outfile: path.join(dist, "public/theme.js"),
      write: false,
      define: wasmUrlDefine({ automerge: publicUrl(assets["automerge.wasm"]) }),
    }),
  ),
);
// OAuth and /connect use the same script externally under their own CSPs.
await writeAsset("theme.js", bootstrap);
const bootstrapHash = viewerBootstrapHash(bootstrap);
await writeAsset(
  "mermaid.js",
  firstOutput(
    await build({
      entryPoints: [mermaidSource(app)],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: true,
      tsconfig: path.join(app, "tsconfig.runtime.json"),
      outfile: path.join(dist, "public/mermaid.js"),
      write: false,
      define: { "process.env.NODE_ENV": '"production"' },
    }),
  ),
);
// Sift's WASM loads only when a Page shows a Parquet dataframe (viewer/sift-table.tsx).
await writeAsset("sift.wasm", await readFile(siftWasmPath(app)));
// Sift's CSV WASM loads the first time a Page reads a CSV (viewer/module-csv.ts).
await writeAsset("sift-csv.wasm", await readFile(siftCsvWasmPath(app)));

// The view library catalog, served by the Worker from
// public/catalog/<revision>/ (worker/library-catalog.ts). Only this build's
// revision stays in public/. It is built before the viewer and the Worker,
// which both carry its revision (shared/library-catalog.ts): the Worker
// records it on every view save, and the viewer loads it for a view whose
// pinned catalog this host doesn't serve.
await rm(path.join(dist, LIBRARY_CATALOG_DIRECTORY), { recursive: true, force: true });
const libraryCatalog = await buildLibraryCatalog(app);
const libraryFiles = (
  await writeLibraryCatalog(path.join(dist, LIBRARY_CATALOG_DIRECTORY), libraryCatalog)
).map((file) => `${LIBRARY_CATALOG_DIRECTORY}/${file}`);
{
  let bytes = 0;
  for (const data of libraryCatalog.files.values()) bytes += data.byteLength;
  console.log(
    `Library catalog ${libraryCatalog.revision}: ${libraryFiles.length} files, ${(bytes / 1024).toFixed(1)} KiB`,
  );
}
const catalogDefine = { __PAGES_LIBRARY_CATALOG__: JSON.stringify(libraryCatalog.revision) };

// The viewer imports the frame runtime from .output-dist and sends it to each
// output frame, so it is written before the viewer is built. The frame
// rasterizer's text is written beside it for a caller that passes
// `snapshotRasterizer` (viewer/view-output.ts).
await writeFrameHtml(app);
const viewer = await build(
  viewerBuildOptions(
    app,
    dist,
    {
      ...buildDefine,
      ...catalogDefine,
      // String constants stay in the lazy module renderer. An object define
      // would add esbuild's shared initializer to the home page.
      __PAGES_LIBRARY_CHUNKS__: JSON.stringify(JSON.stringify(libraryCatalog.staticChunks)),
    },
    Object.fromEntries(
      ["mermaid.js", "automerge.wasm", "sift.wasm", "sift-csv.wasm"].map((name) => [
        name,
        publicUrl(assets[name]),
      ]),
    ),
  ),
);
const split = viewerSplit(viewer.metafile);
const viewerChunks = [...split.chunks].sort();
const { preloads, styles } = split;
// A view's chart code loads only when a chart nears the viewport, and Vega
// itself lives only in the output-frame library catalog.
const chart = chartChunk(viewer.metafile);
/** @param {string} file */
const kib = (file) => `${(viewer.metafile.outputs[file].bytes / 1024).toFixed(1)} KiB`;
console.log(
  `Viewer: app.js ${kib("public/app.js")}, editor ${kib(chart.editor)}, chart ${chart.chunk} ${kib(chart.chunk)}`,
);
// The home route's critical path, within its recorded ceiling.
{
  const critical = criticalPath(viewer.metafile);
  let gzipped = 0;
  for (const file of critical.files)
    gzipped += gzipSync(await readFile(path.join(dist, file)), { level: 9 }).byteLength;
  console.log(
    `Viewer critical path: ${critical.files.length} files, ${(critical.bytes / 1024).toFixed(1)} KiB ` +
      `(${(gzipped / 1024).toFixed(1)} KiB gzip), ceiling ${(CRITICAL_PATH_CEILING / 1024).toFixed(1)} KiB`,
  );
}
// esbuild also writes CSS for the lazily loaded chunk. app.css already holds
// those rules, in the order the shell imports them, so nothing loads it.
const appStyles = await readFile(path.join(dist, "public/app.css"), "utf8");
const homeCssBytes = Buffer.byteLength(appStyles);
if (homeCssBytes >= 100 * 1024)
  throw new Error(`Home app.css is ${homeCssBytes} bytes; keep render-blocking CSS under 100 KiB`);
console.log(`Home app.css: ${homeCssBytes} bytes`);
for (const file of styles) {
  if (!stylesCovered(await readFile(path.join(dist, file), "utf8"), appStyles))
    throw new Error(`app.css is missing rules from ${file}; import that CSS from main.tsx`);
  await rm(path.join(dist, file));
}
// No chunk imports app.js or app.css; only index.html and the Worker's own
// pages name them. They take their hashed names once the viewer is built.
for (const name of ["app.js", "app.css"]) {
  const file = path.join(dist, "public", name);
  await writeAsset(name, await readFile(file));
  await rm(file);
}

await build({
  entryPoints: [path.join(app, "worker/index.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  conditions: ["workerd"],
  tsconfig: path.join(app, "tsconfig.runtime.json"),
  external: ["node:*"],
  outfile: path.join(dist, "index.js"),
  // The Worker's own pages (/connect, OAuth) load the hashed theme and styles.
  define: {
    ...buildDefine,
    ...catalogDefine,
    ...checkerDefines(),
    ...shellAssetDefine(Object.values(assets), bootstrapHash),
  },
  plugins: [workerWasmPlugin(dist)],
});
// The output Worker, with the same build id: the module the release package
// ships as output/worker.js and wrangler.output.toml deploys.
await mkdir(path.join(dist, "output"), { recursive: true });
await writeFile(
  path.join(dist, OUTPUT_WORKER),
  await bundleOutputWorker(app, buildDefine, { skipFrameHtml: true }),
);
for (const state of EMPTY_STATE_ART)
  await copyFile(
    path.join(app, "viewer/empty-states", state + ".webp"),
    path.join(dist, "public" + emptyArtPath(state)),
  );
await build({
  entryPoints: [path.join(app, "viewer/connect-agent.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  outfile: path.join(dist, "public/connect.js"),
});
await build({
  entryPoints: [path.join(app, "viewer/connect-agent.css")],
  bundle: true,
  minify: true,
  outfile: path.join(dist, "public/connect.css"),
});
await writeFile(
  path.join(dist, "public/index.html"),
  withProductName(
    withWaitingMark(
      withInlineFavicon(
        withHashedAssets(
          withModulePreloads(
            await readFile(path.join(app, "viewer/index.html"), "utf8"),
            preloads,
            executableViewPreloads(viewer.metafile),
          ),
          assets,
          bootstrap,
        ),
      ),
    ),
  ),
);
await writeFile(
  path.join(dist, "public/_headers"),
  headersFile(
    [
      "X-Content-Type-Options: nosniff",
      "Referrer-Policy: same-origin",
      `Content-Security-Policy: ${viewerCsp(undefined, { bootstrapSha256: bootstrapHash })}`,
    ],
    [...viewerChunks, ...Object.values(assets)],
  ),
);
// Local workerd runs dist as a Worker project with this file as its config. Its
// key order is part of the build output: scripts/build.test.mjs pins it.
const { triggers, vars, ...shape } = workerShape();
await writeFile(
  path.join(dist, "wrangler.json"),
  JSON.stringify(
    {
      name: "nteract-pages-next",
      main: "index.js",
      ...shape,
      d1_databases: [AUTH_D1, USAGE_D1],
      triggers,
      r2_buckets: [{ binding: "PAGES_ASSETS", bucket_name: "pages-images" }],
      vars,
    },
    null,
    2,
  ),
);
writeBuildReceipt(app, {
  expectedFingerprint,
  viewerChunks,
  viewerAssets: Object.values(assets),
  releaseFiles: releaseFilesOf(viewerChunks, Object.values(assets), libraryFiles),
  libraryCatalog: { revision: libraryCatalog.revision, files: libraryFiles },
  outputFiles: [OUTPUT_WORKER],
  outputFrameBootstrapSha256: bootstrapSha256(),
  documentFormats: formatsByType(),
});
console.log("Built native Pages Worker, WASM and viewer into dist.");
