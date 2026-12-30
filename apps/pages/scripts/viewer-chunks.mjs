// @ts-check
import { viewerCsp } from "../shared/viewer-csp.ts";
// The viewer bundle is app.js plus content-hashed chunks under public/chunks.
// app.js renders the shell; the Page editor and the WASM runtimes it waits for
// load from a chunk (viewer/editor-loader.ts). These checks run on the build's
// metafile, with output paths relative to dist.
//
// Every file the viewer loads by a build-specific name carries a content hash,
// so it is served immutable and a return visit revalidates only index.html.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { browserIconsPlugin } from "./browser-icons.mjs";
import { browserLazyStylesPlugin } from "./browser-lazy-styles.mjs";
import { browserMermaidPlugin } from "./browser-mermaid.mjs";
import { SIFT_CSV_WASM_URL, SIFT_WASM_URL, browserSiftPlugin } from "./browser-sift.mjs";
import { browserTailwindPlugin } from "./browser-tailwind.mjs";
import { BROWSER_WASM_URLS, browserWasmPlugin, wasmUrlDefine } from "./browser-wasm.mjs";
import { BRAND_MARK_HTML, FAVICON_LINK, WAITING_MARK_HTML } from "../shared/brand-mark.ts";
import { PRODUCT_NAME } from "../shared/product.ts";

export const VIEWER_ENTRY = "public/app.js";
// esbuild's [hash] is eight base32 characters. Staging and the tunnel ingress
// route admit exactly this shape.
export const VIEWER_CHUNK = /^public\/chunks\/[A-Z2-7]{8}\.js$/;
const VIEWER_CHUNK_STYLE = /^public\/chunks\/[A-Z2-7]{8}\.css$/;
// browser-wasm.mjs loads both runtimes through modules in these namespaces.
const WASM_RUNTIME_INPUT = /^wasm-(?:ready|entry):/;

// The shell's own files ship as public/<name>-<hash>.<ext>. The hash is the
// first 40 bits of the file's sha256 in base32, the same eight-character shape
// as a chunk name, so staging can check each name against the bytes it
// certifies. Sources (viewer/index.html, the Worker's own pages, the WASM and
// Mermaid plugins) use these names; the build swaps in the hashed ones.
export const VIEWER_ASSETS = Object.freeze([
  "app.js",
  "app.css",
  "theme.js",
  "mermaid.js",
  "automerge.wasm",
  "sift.wasm",
  "sift-csv.wasm",
]);
// Staging and the tunnel ingress route admit exactly these shapes.
const VIEWER_ASSET =
  /^public\/(app|theme|mermaid|automerge|sift|sift-csv)-([A-Z2-7]{8})\.(js|css|wasm)$/;
export const IMMUTABLE = "public, max-age=31536000, immutable";
/** The viewer's Content-Security-Policy. No 'unsafe-eval': only WebAssembly
 * compiles at runtime, so Vega charts run with its expression interpreter
 * (viewer/vega-chart.ts). scripts/chart-smoke.mjs serves its fixture with it. */
export const VIEWER_CSP = viewerCsp();

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** Eight base32 characters from the first five bytes of a sha256 digest.
 * @param {string} digest
 */
export function digestHash(digest) {
  const bytes = Buffer.from(digest, "hex");
  if (bytes.length !== 32) throw new Error("Expected a sha256 digest");
  let bits = 0n;
  for (const byte of bytes.subarray(0, 5)) bits = (bits << 8n) | BigInt(byte);
  let name = "";
  for (let shift = 35n; shift >= 0n; shift -= 5n) name += BASE32[Number((bits >> shift) & 31n)];
  return name;
}
/** @param {string | Uint8Array} bytes */
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The dist path a shell asset ships under, e.g. public/app-ABCDEFGH.js.
 * @param {string} name
 * @param {string | Uint8Array} bytes
 */
export function hashedAssetPath(name, bytes) {
  if (!VIEWER_ASSETS.includes(name)) throw new Error(`Unknown viewer asset ${name}`);
  const dot = name.lastIndexOf(".");
  return `public/${name.slice(0, dot)}-${digestHash(sha256(bytes))}${name.slice(dot)}`;
}

/** For a hashed shell asset path, its source name and hash; otherwise null.
 * @param {string} file
 */
export function viewerAsset(file) {
  const match = VIEWER_ASSET.exec(file);
  const name = match && `${match[1]}.${match[3]}`;
  return name && VIEWER_ASSETS.includes(name) ? { name, hash: match[2] } : null;
}

/** The URL a dist path under public/ is served at.
 * @param {string} file
 */
export const publicUrl = (file) => {
  if (!file.startsWith("public/")) throw new Error(`Not a public file: ${file}`);
  return "/" + file.slice("public/".length);
};

/** esbuild options for the viewer: app.js renders the shell, and the editor
 * with the WASM runtimes loads from public/chunks through a dynamic import.
 * `urls` maps the WASM, Mermaid and Sift source names to the URLs to load.
 * @param {string} app
 * @param {string} dist
 * @param {Record<string, string>} [define]
 * @param {Record<string, string>} [urls]
 * @returns {import("esbuild").BuildOptions & { metafile: true }}
 */
export function viewerBuildOptions(app, dist, define = {}, urls = {}) {
  const require = createRequire(path.join(app, "package.json"));
  const wasm = { automerge: urls["automerge.wasm"] ?? BROWSER_WASM_URLS.automerge };
  return {
    entryPoints: { app: path.join(app, "viewer/main.tsx") },
    alias: {
      // cbor-x's default decoder probes new Function at startup,
      // which reports a violation under the viewer's script-src policy.
      "cbor-x": require.resolve("cbor-x/index-no-eval"),
      // Resolve shared UI imports from this workspace so the shell and
      // components use a single React instance.
      ...Object.fromEntries(
        ["react", "react-dom", "lucide-react"].map((name) => [
          name,
          path.dirname(require.resolve(`${name}/package.json`)),
        ]),
      ),
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    tsconfig: path.join(app, "tsconfig.runtime.json"),
    splitting: true,
    outdir: path.join(dist, "public"),
    chunkNames: "chunks/[hash]",
    // Metafile paths are relative to dist, e.g. public/chunks/ABCDEFGH.js.
    absWorkingDir: dist,
    metafile: true,
    define: { "process.env.NODE_ENV": '"production"', ...wasmUrlDefine(wasm), ...define },
    plugins: [
      browserIconsPlugin(app),
      browserLazyStylesPlugin(app),
      browserTailwindPlugin(app),
      browserMermaidPlugin(app, urls["mermaid.js"]),
      browserSiftPlugin(
        app,
        urls["sift.wasm"] ?? SIFT_WASM_URL,
        urls["sift-csv.wasm"] ?? SIFT_CSV_WASM_URL,
      ),
      browserWasmPlugin(app, wasm),
      sharedShellImports(app),
    ],
  };
}

export const SHELL_UTILITIES = [
  "shared/machine.ts",
  "shared/agent-avatars.ts",
  "shared/render-report-limits.ts",
  "viewer/card-raster.ts",
  "viewer/figure-preview.ts",
  "viewer/format-gate.ts",
  "viewer/no-access.ts",
  "viewer/page-list.ts",
  "viewer/theme.ts",
  "viewer/thumbnail.ts",
  "viewer/trash-core.ts",
];

/** esbuild splits by the set of entry points that use each module. Give lazy
 * viewer entries the same already-loaded Home imports so small shared modules
 * travel together. Keep React components and build identity out: changes to
 * this group invalidate the chunks importing it across releases.
 * @param {string} app
 * @returns {import("esbuild").Plugin}
 */
function sharedShellImports(app) {
  const viewer = path.resolve(app, "viewer");
  const shared = SHELL_UTILITIES.map((file) => `import "../${file}";\n`).join("");
  // Select by file, not by the first importer esbuild happens to resolve.
  const entries = new Set([
    "AccountDialogs.tsx",
    "PagePicker.tsx",
    "StateScreens.tsx",
    "Inbox.tsx",
    "NextWaiting.tsx",
    "GetStarted.tsx",
    "LibraryList.tsx",
    "DialogSurface.tsx",
    "page-editor.ts",
    "body-search-chunk.ts",
    "card-shell.ts",
    "card-passes.ts",
    "diagram-math.ts",
    "sift-table.tsx",
    "module-view.ts",
    "view-chart.ts",
    "module-csv.ts",
  ]);
  return {
    name: "pages-shared-shell-imports",
    setup(build) {
      build.onLoad({ filter: /[/\\]viewer[/\\][^/\\]+\.tsx?$/ }, ({ path: file }) => {
        if (path.dirname(file) !== viewer || !entries.has(path.basename(file))) return;
        return {
          // Leave source locations and leading directives intact.
          contents: readFileSync(file, "utf8") + "\n" + shared,
          loader: file.endsWith(".tsx") ? "tsx" : "ts",
        };
      });
    },
  };
}

/** The outputs the browser loads before app.js runs: app.js and every chunk
 * it reaches through static imports.
 * @param {import("esbuild").Metafile} metafile
 */
export function staticOutputs(metafile, entry = VIEWER_ENTRY) {
  /** @type {Set<string>} */
  const reached = new Set();
  /** @param {string} output */
  const visit = (output) => {
    if (reached.has(output)) return;
    const meta = metafile.outputs[output];
    if (!meta) throw new Error(`The viewer build has no output ${output}`);
    reached.add(output);
    for (const item of meta.imports)
      if (item.kind === "import-statement" && !item.external) visit(item.path);
  };
  visit(entry);
  return [...reached];
}

/**
 * Check a viewer build and name its files.
 *
 * - app.js must not reach a WASM runtime through static imports, so the shell
 *   renders before the runtimes download and compile.
 * - Every other script is a hashed chunk under public/chunks.
 *
 * Returns `chunks` (every JS chunk, to stage and serve), `preloads` (the
 * chunks app.js imports statically, for index.html) and `styles` (chunk CSS
 * files; app.css already carries their rules).
 * @param {import("esbuild").Metafile} metafile
 */
export function viewerSplit(metafile) {
  const outputs = Object.keys(metafile.outputs).filter((file) => !file.endsWith(".map"));
  const shell = staticOutputs(metafile);
  const runtime = shell.flatMap((output) =>
    Object.keys(metafile.outputs[output].inputs).filter((input) => WASM_RUNTIME_INPUT.test(input)),
  );
  if (runtime.length)
    throw new Error(
      `app.js must not import the WASM runtimes statically; load them through page-editor.ts (${runtime.join(", ")})`,
    );
  const chunks = [],
    styles = [];
  for (const output of outputs) {
    if (output === VIEWER_ENTRY || output === "public/app.css") continue;
    if (VIEWER_CHUNK.test(output)) chunks.push(output);
    else if (VIEWER_CHUNK_STYLE.test(output)) styles.push(output);
    else throw new Error(`Unexpected viewer output ${output}`);
  }
  if (!chunks.length) throw new Error("The viewer build must split the editor into a chunk");
  return {
    chunks: chunks.sort(),
    preloads: shell.filter((output) => output !== VIEWER_ENTRY).sort(),
    styles: styles.sort(),
  };
}

const EDITOR_ENTRY_INPUT = /(?:^|\/)viewer\/page-editor\.ts$/;
const BODY_SEARCH_ENTRY_INPUT = /(?:^|\/)viewer\/body-search-chunk\.ts$/;
/**
 * The ceiling on the home route's critical path: app.js plus every chunk it
 * imports statically, in raw (uncompressed) bytes. The library at / can't
 * draw until all of it has downloaded and run. The shell holds React, RxJS,
 * routing, the Pages mark, header omni search, Home (LibraryHome.tsx), the
 * library's device cache, Inbox count and read-mark sender, profile pictures,
 * and boot preview. The editor, body search, the library's list
 * (LibraryList.tsx: the Project filter bar, the sort, grouping and display
 * controls, and the rows), Inbox, NextWaiting, GetStarted, TrashView,
 * AccountDialogs, PagePicker, and off-happy-path StateScreens all load
 * dynamically. Raise the ceiling only in a change that says why.
 */
// The first grid response can carry images. The decoder, cancellation and
// account-scoped reuse checks (including the IndexedDB lookup that prevents
// retransmission on reload) must be ready before the first listing.
// 600 KiB (~19 KiB above the current 581 KiB baseline) leaves modest headroom
// for pre-launch UI polish without letting the editor or WASM leak in.
export const CRITICAL_PATH_CEILING = 614_400;

/**
 * The home route's critical path, checked: the files (app.js and its static
 * chunks) and their raw size. Throws when the path holds the Page editor's
 * entry or a WASM runtime, which load only when the editor starts
 * (viewer/editor-loader.ts), the library's body-search chunk, which loads
 * on its first listed query (viewer/body-search-loader.ts), or when it
 * grows past `ceiling`.
 * @param {import("esbuild").Metafile} metafile
 */
export function criticalPath(metafile, ceiling = CRITICAL_PATH_CEILING) {
  const files = staticOutputs(metafile);
  for (const file of files)
    for (const input of Object.keys(metafile.outputs[file].inputs)) {
      if (EDITOR_ENTRY_INPUT.test(input))
        throw new Error(`app.js must load page-editor.ts lazily; ${file} holds it statically`);
      if (BODY_SEARCH_ENTRY_INPUT.test(input))
        throw new Error(
          `app.js must load body-search-chunk.ts lazily; ${file} holds it statically`,
        );
      if (WASM_RUNTIME_INPUT.test(input) || input.endsWith(".wasm"))
        throw new Error(`app.js must not reach a WASM runtime statically; ${file} holds ${input}`);
    }
  const bytes = files.reduce((sum, file) => sum + metafile.outputs[file].bytes, 0);
  if (bytes > ceiling)
    throw new Error(
      `The home route's critical path (app.js and the chunks it imports statically) is ` +
        `${bytes} bytes, past its ceiling of ${ceiling}. Move the new code behind the editor ` +
        `start (a dynamic import), or raise CRITICAL_PATH_CEILING in scripts/viewer-chunks.mjs ` +
        `on purpose and say why in the change.`,
    );
  return { files, bytes };
}

const CHART_INPUT = "../viewer/view-chart.ts";
const EDITOR_INPUT = "../viewer/WordgardEditor.tsx";
const VEGA_INPUT = /node_modules\/vega[^/]*\//;

/**
 * The chart chunk a view embed loads (viewer/view-chart.ts) and its size in
 * bytes. Neither app.js nor the editor chunk loads view-chart statically, and
 * no viewer output bundles Vega (Vega runs in the output frame via the library
 * catalog).
 * @param {import("esbuild").Metafile} metafile
 */
export function chartChunk(metafile) {
  /** @param {string} input */
  const holding = (input) =>
    Object.keys(metafile.outputs).filter(
      (file) => !file.endsWith(".map") && Object.hasOwn(metafile.outputs[file].inputs, input),
    );
  const [chart, ...others] = holding(CHART_INPUT);
  if (!chart || others.length) throw new Error("view-chart.ts must build into one chunk");
  const [editor] = holding(EDITOR_INPUT);
  if (!editor) throw new Error("The viewer build has no editor chunk");
  for (const entry of [VIEWER_ENTRY, editor])
    for (const output of staticOutputs(metafile, entry)) {
      if (output === chart) throw new Error(`${entry} must load the chart chunk lazily`);
    }
  for (const [output, info] of Object.entries(metafile.outputs)) {
    if (output.endsWith(".map")) continue;
    const vega = Object.keys(info.inputs).find((input) => VEGA_INPUT.test(input));
    if (vega)
      throw new Error(`${output} holds ${vega}; Vega belongs in the output-frame library catalog`);
  }
  return { chunk: chart, bytes: metafile.outputs[chart].bytes, editor };
}

/** True when every rule of a chunk's CSS appears in app.css.
 * @param {string} chunkCss
 * @param {string} appCss
 */
export const stylesCovered = (chunkCss, appCss) =>
  chunkCss
    .split("}")
    .filter((part) => part.trim())
    .every((part) => appCss.includes(part + "}"));

/** The executable renderer, the frame runtime and their static imports.
 * Exclude the editor and shell graphs and all dynamic descendants. These
 * links stay inert until a visible saved picture or a live view needs them.
 * @param {import("esbuild").Metafile} metafile
 */
export function executableViewPreloads(metafile) {
  /** @param {RegExp} pattern */
  const entry = (pattern) =>
    Object.keys(metafile.outputs).find((file) =>
      pattern.test(metafile.outputs[file].entryPoint ?? ""),
    );
  const renderer = entry(/(?:^|\/)viewer\/module-view\.ts$/);
  const editor = entry(EDITOR_ENTRY_INPUT);
  if (!renderer || !editor) return { preload: [], prefetch: [] };
  const runtime = entry(/(?:^|\/)\.output-dist\/frame-runtime\.mjs$/);
  const loaded = new Set([...staticOutputs(metafile), ...staticOutputs(metafile, editor)]);
  const required = new Set(staticOutputs(metafile, renderer));
  if (runtime) for (const file of staticOutputs(metafile, runtime)) required.add(file);
  // Live imports already fetch the two entrypoints. Only their static
  // dependencies need modulepreload. Speculation may warm all three.
  const prefetch = [...required].filter((file) => !loaded.has(file));
  const preload = prefetch.filter((file) => file !== renderer && file !== runtime);
  return { preload, prefetch };
}

const STYLESHEET = '    <link rel="stylesheet" href="/app.css" />\n';

/** index.html with a modulepreload for each chunk app.js imports statically,
 * so they download beside app.js instead of after it. The editor chunk is not
 * preloaded: app.js requests it at boot, and fetching it beside app.js
 * delayed the shell on fast links while gaining little on slow ones.
 * @param {string} html
 * @param {string[]} preloads
 * @param {{preload: string[], prefetch: string[]}} [views] Inert renderer links.
 */
export function withModulePreloads(html, preloads, views) {
  if (html.split(STYLESHEET).length !== 2)
    throw new Error("index.html must link /app.css exactly once");
  if (html.includes('rel="modulepreload"'))
    throw new Error("index.html source must not list chunk preloads");
  /** @param {string[]} files @param {boolean} [speculative] */
  const links = (files, speculative = false) =>
    files
      .map((file) => {
        if (!VIEWER_CHUNK.test(file)) throw new Error(`Unexpected viewer preload ${file}`);
        const attrs = speculative
          ? 'rel="prefetch" as="script" crossorigin="anonymous"'
          : 'rel="modulepreload"';
        return `    <link ${attrs} href="/${file.slice("public/".length)}" />\n`;
      })
      .join("");
  let hints = links(preloads);
  if (views?.preload.length)
    hints += `    <template id="executable-view-preloads">\n${links(views.preload)}    </template>\n`;
  if (views?.prefetch.length)
    hints += `    <template id="executable-view-prefetch">\n${links(views.prefetch, true)}    </template>\n`;
  return html.replace(STYLESHEET, STYLESHEET + hints);
}

// The attributes in viewer/index.html that name a shell asset. The WASM isn't
// one: theme.js preloads it only where the editor starts at boot
// (viewer/wasm-preload.ts).
const HTML_REFERENCES = Object.freeze({
  "app.css": 'href="/app.css"',
  "app.js": 'src="/app.js"',
});

/** index.html with the synchronous bootstrap inline and hashed app URLs.
 * `assets` maps source names to dist paths. Each reference must appear in the
 * source exactly once.
 * @param {string} html
 * @param {Record<string, string>} assets
 * @param {string} bootstrap
 */
export function withHashedAssets(html, assets, bootstrap) {
  for (const [name, attribute] of Object.entries(HTML_REFERENCES)) {
    const file = assets[name];
    if (viewerAsset(file ?? "")?.name !== name)
      throw new Error(`Expected a hashed ${name}, got ${file}`);
    const parts = html.split(attribute);
    if (parts.length !== 2) throw new Error(`index.html must reference /${name} exactly once`);
    html = parts.join(attribute.replace(`/${name}`, publicUrl(file)));
  }
  // The HTML parser must see exactly the bytes authorized by script-src.
  if (!bootstrap || /<\/script|<!--|\r/i.test(bootstrap))
    throw new Error("Viewer bootstrap is not safe to inline");
  const parts = html.split("<!-- viewer-bootstrap -->");
  if (parts.length !== 2) throw new Error("Expected one viewer-bootstrap placeholder");
  return parts.join(`<script>${bootstrap}</script>`);
}

const FAVICON_PLACEHOLDER = '<link rel="icon" href="/favicon.png" />';

/** index.html with its tab icon placeholder replaced by the inlined Pages mark
 * (shared/brand-mark.ts). The source must hold the placeholder exactly once.
 * No public route serves /favicon.png; this swap is what gives the page an icon.
 * @param {string} html
 */
export function withInlineFavicon(html, links = FAVICON_LINK) {
  if (!links.startsWith('<link rel="icon"')) throw new Error("Expected tab icon links");
  const parts = html.split(FAVICON_PLACEHOLDER);
  if (parts.length !== 2) throw new Error("index.html must reference /favicon.png exactly once");
  return parts.join(links);
}

/** index.html with PRODUCT_NAME as its tab title, and the Pages mark and
 * PRODUCT_NAME as its header brand, so the static shell matches the app.
 * @param {string} html
 */
export function withProductName(html, name = PRODUCT_NAME) {
  const brand = `class="brand">${BRAND_MARK_HTML}${name}</a>`;
  const named = html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${name}</title>`)
    .replace(/class="brand">[^<]*<\/a>/, () => brand);
  if (!named.includes(`<title>${name}</title>`) || !named.includes(brand))
    throw new Error("index.html must have one <title> and one brand link");
  return named;
}

/** index.html with the mark its waiting screen shows, as SessionGate.tsx draws
 * it (shared/brand-mark.ts). The source must hold the empty emblem exactly once.
 * @param {string} html
 */
export function withWaitingMark(html) {
  const emblem = '<div class="session-gate-emblem" aria-hidden="true">';
  const parts = html.split(`${emblem}</div>`);
  if (parts.length !== 2) throw new Error("index.html must have one empty session-gate-emblem");
  return parts.join(`${emblem}${WAITING_MARK_HTML}</div>`);
}

/** Rules a _headers file may hold. Cloudflare static assets and celld both
 * refuse a file with more, so each hashed viewer file spends one of them. */
export const HEADER_RULE_LIMIT = 100;

/** The _headers file: `security` headers on every response, and immutable
 * caching on exactly the hashed files this build ships. Exact paths only: a
 * wildcard rule would also apply to the single-page fallback a retired name
 * receives, and cache the app's HTML under that name for a year.
 * @param {string[]} security
 * @param {string[]} hashed
 */
export function headersFile(security, hashed) {
  if (hashed.length + 1 > HEADER_RULE_LIMIT)
    throw new Error(
      `_headers needs ${hashed.length + 1} rules; the limit is ${HEADER_RULE_LIMIT}. Merge lazy chunks.`,
    );
  const rules = [...hashed].sort().map((file) => {
    if (!VIEWER_CHUNK.test(file) && !viewerAsset(file))
      throw new Error(`Not a hashed viewer file: ${file}`);
    return `${publicUrl(file)}\n  Cache-Control: ${IMMUTABLE}\n`;
  });
  return "/*\n" + security.map((header) => `  ${header}\n`).join("") + rules.join("");
}

/** @param {string} script */
export const viewerBootstrapHash = (script) => createHash("sha256").update(script).digest("base64");

/** esbuild defines naming the hashed theme script and stylesheet, for the
 * Worker's own HTML pages (shared/shell-assets.ts). `files` lists the hashed
 * dist paths, e.g. the keys of the receipt's viewer_assets.
 * @param {Iterable<string>} files
 * @param {string} bootstrapHash
 */
export function shellAssetDefine(files, bootstrapHash) {
  /** @param {string} name */
  const url = (name) => {
    const matches = [...files].filter((file) => viewerAsset(file)?.name === name);
    if (matches.length !== 1) throw new Error(`Expected one hashed ${name}`);
    return JSON.stringify(publicUrl(matches[0]));
  };
  return {
    __PAGES_THEME_SCRIPT__: url("theme.js"),
    __PAGES_STYLESHEET__: url("app.css"),
    __PAGES_BOOTSTRAP_SHA256__: JSON.stringify(bootstrapHash),
  };
}

/** shellAssetDefine for the files in a built `public` directory, for local
 * harnesses that bundle their own fixture Worker beside a dist. A build from
 * before hashed shell assets gets no defines and keeps the source names.
 * @param {string} publicDirectory
 */
export function publicShellAssetDefine(publicDirectory) {
  const files = readdirSync(publicDirectory).map((name) => `public/${name}`);
  if (!files.some((file) => viewerAsset(file))) return {};
  const theme = files.find((file) => viewerAsset(file)?.name === "theme.js");
  if (!theme) throw new Error("Missing viewer bootstrap");
  const script = readFileSync(path.join(publicDirectory, path.basename(theme)), "utf8");
  return shellAssetDefine(files, viewerBootstrapHash(script));
}
