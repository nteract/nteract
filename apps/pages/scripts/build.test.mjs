import { SHELL_ICON_FILES } from "./browser-icons.mjs";
import { EMPTY_STATE_ART } from "../shared/empty-state-art.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";
import { releaseFilesOf } from "./stage-artifacts.mjs";
import { USAGE_D1 } from "./d1-databases.mjs";
import { AUTH_CRON, USAGE_CRON } from "../shared/schedule.ts";
import { browserMermaidPlugin } from "./browser-mermaid.mjs";
import {
  CRITICAL_PATH_CEILING,
  SHELL_UTILITIES,
  IMMUTABLE,
  VIEWER_ASSETS,
  VIEWER_CHUNK,
  criticalPath,
  digestHash,
  executableViewPreloads,
  hashedAssetPath,
  headersFile,
  HEADER_RULE_LIMIT,
  shellAssetDefine,
  stylesCovered,
  viewerAsset,
  viewerBuildOptions,
  viewerSplit,
  withHashedAssets,
  withInlineFavicon,
  withModulePreloads,
  withProductName,
  withWaitingMark,
} from "./viewer-chunks.mjs";
import {
  BRAND_MARK_DARK_SVG,
  BRAND_MARK_HTML,
  WAITING_MARK_HTML,
  BRAND_MARK_SVG,
  FAVICON_HREF,
  FAVICON_LINK,
  TAB_ICON_HREF,
} from "../shared/brand-mark.ts";
import { PRODUCT_NAME } from "../shared/product.ts";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
async function bundle(options = {}) {
  const result = await build({
    stdin: {
      contents:
        'import {Encoder, decode} from "cbor-x"; export function roundTrip(value) {return decode(new Encoder({tagUint8Array:false,useRecords:false}).encode(value));}',
      resolveDir: app,
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    globalName: "CborProbe",
    target: "es2022",
    ...options,
  });
  return result.outputFiles[0].text;
}
test("the viewer round-trips CBOR without attempting dynamic code generation", async () => {
  const { alias } = viewerBuildOptions(app, path.join(app, "dist"));
  let attempts = 0;
  const context = vm.createContext({
    TextEncoder,
    TextDecoder,
    Function: function () {
      attempts++;
      throw new EvalError("Blocked by the viewer CSP");
    },
  });
  vm.runInContext(await bundle({ alias }), context);
  const decoded = vm.runInContext(
    'CborProbe.roundTrip({ name: "Page", bytes: new Uint8Array([0, 255]) })',
    context,
  );
  assert.equal(decoded.name, "Page");
  assert.deepEqual([...decoded.bytes], [0, 255]);
  assert.equal(attempts, 0);
});

for (const fails of [true, false])
  test(
    fails
      ? "failed rebuild removes the previous receipt before replacing any artifacts"
      : "build.mjs emits PAGES_USAGE and its UTC crons into the local release config",
    () => {
      const fixture = mkdtempSync(path.join(tmpdir(), "pages-build-failure-"));
      const write = (relative, contents) => {
        const file = path.join(fixture, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, contents);
      };
      try {
        // Execute the actual build entry point; only bundling and receipts are
        // stubbed. The fixture never supplies deployment bindings or triggers.
        write(
          "shared/empty-state-art.ts",
          readFileSync(new URL("../shared/empty-state-art.ts", import.meta.url)),
        );
        for (const state of EMPTY_STATE_ART)
          write("viewer/empty-states/" + state + ".webp", "fixture image");
        write("node_modules/lucide-react/index.js", "exports.Bookmark = {};");
        write("scripts/build.mjs", readFileSync(new URL("./build.mjs", import.meta.url), "utf8"));
        write(
          "scripts/browser-mermaid.mjs",
          readFileSync(new URL("./browser-mermaid.mjs", import.meta.url), "utf8"),
        );
        for (const name of [
          "browser-icons.mjs",
          "browser-lazy-styles.mjs",
          "browser-tailwind.mjs",
          "browser-wasm.mjs",
          "browser-sift.mjs",
          "viewer-chunks.mjs",
          "stage-artifacts.mjs",
          "worker-shape.mjs",
          "worker-modules.mjs",
          "d1-databases.mjs",
        ])
          write(`scripts/${name}`, readFileSync(new URL(`./${name}`, import.meta.url), "utf8"));
        write(
          "model/document-types.ts",
          readFileSync(new URL("../model/document-types.ts", import.meta.url), "utf8"),
        );
        // The output frame's build is stubbed; the Worker's bytes land in dist.
        write(
          "scripts/build-output.mjs",
          [
            "export const bundleOutputWorker = async (app, define) => new TextEncoder().encode('fixture output worker ' + define.__PAGES_BUILD__);",
            "export const writeFrameHtml = async () => {};",
            "export const bootstrapSha256 = () => 'fixture-bootstrap-sha256';",
          ].join("\n"),
        );
        // The library catalog's build is stubbed; its files land in public/.
        write(
          "scripts/library-catalog.mjs",
          [
            "import {mkdirSync, writeFileSync} from 'node:fs';",
            "export const LIBRARY_CATALOG_DIRECTORY = 'public/catalog';",
            `export const buildLibraryCatalog = async () => ({revision: '${"c".repeat(64)}', files: new Map([['shout.js', new TextEncoder().encode('export {}')], ['manifest.json', new TextEncoder().encode('{}')]])});`,
            "export const writeLibraryCatalog = async (directory, {revision, files}) => { mkdirSync(directory + '/' + revision, {recursive: true}); for (const [name, data] of files) writeFileSync(directory + '/' + revision + '/' + name, data); return [...files.keys()].map((name) => revision + '/' + name).sort(); };",
          ].join("\n"),
        );
        for (const name of [
          "output-view.ts",
          "output-frame-paths.ts",
          "viewer-csp.ts",
          "brand-mark.ts",
          "product.ts",
          "schedule.ts",
        ])
          write(
            `shared/${name}`,
            readFileSync(new URL(`../shared/${name}`, import.meta.url), "utf8"),
          );
        write(
          "scripts/source-fingerprint.mjs",
          `import {writeFileSync} from 'node:fs'; export const sourceFingerprint = () => ({sha256:'source-B'}); export const writeBuildReceipt = (app, options) => {${fails ? "throw new Error('failed build must not certify outputs');" : "writeFileSync(app + '/dist/receipt-options.json', JSON.stringify(options));"}};`,
        );
        write(
          "node_modules/esbuild/package.json",
          JSON.stringify({ name: "esbuild", type: "module", exports: "./index.js" }),
        );
        write(
          "node_modules/esbuild/index.js",
          fails
            ? "import {writeFileSync} from 'node:fs'; export async function build(options) { writeFileSync(options.outfile,'partial source-B bundle'); throw new Error('injected bundler failure'); }"
            : `
        import {writeFileSync, mkdirSync} from 'node:fs';
        import path from 'node:path';
        export async function build(options) {
          if (options.write === false) return {outputFiles: [{contents: new TextEncoder().encode('fixture bundle')}]};
          if (options.outdir) {
            mkdirSync(path.join(options.outdir, 'chunks'), {recursive: true});
            for (const file of ['app.css', 'chunks/ABCDEFGH.js', 'chunks/CHARTAAA.js']) writeFileSync(path.join(options.outdir, file), 'fixture bundle');
            writeFileSync(path.join(options.outdir, 'app.js'), 'fixture viewer ' + (options.define?.__PAGES_LIBRARY_CATALOG__ ?? ''));
            return {metafile: {outputs: {
              'public/app.js': {inputs: {}, imports: [], bytes: 14},
              'public/app.css': {inputs: {}, imports: [], bytes: 14},
              'public/chunks/ABCDEFGH.js': {inputs: {'../viewer/WordgardEditor.tsx': {}}, imports: [], bytes: 14},
              'public/chunks/CHARTAAA.js': {inputs: {'../viewer/view-chart.ts': {}}, imports: [], bytes: 14}
            }}};
          }
          writeFileSync(options.outfile, 'fixture worker ' + options.define?.__PAGES_LIBRARY_CATALOG__ + ' ' + options.define?.__PAGES_BOOTSTRAP_SHA256__);
        }
      `,
        );
        for (const [name, exported, binary] of [
          ["automerge", "automerge.wasm", "automerge.wasm"],
        ]) {
          write(
            `node_modules/@automerge/${name}/package.json`,
            JSON.stringify({
              name: `@automerge/${name}`,
              exports: { [`./${exported}`]: `./${binary}` },
            }),
          );
          write(`node_modules/@automerge/${name}/${binary}`, "source-B wasm");
        }
        if (!fails) {
          write("node_modules/cbor-x/index-no-eval.js", "/* fixture codec */");
          for (const name of ["react", "react-dom", "lucide-react"])
            write(`node_modules/${name}/package.json`, JSON.stringify({ name }));
          write(
            "node_modules/@nteract/sift/package.json",
            JSON.stringify({ name: "@nteract/sift", exports: { "./sift.wasm": "./sift.wasm" } }),
          );
          write("node_modules/@nteract/sift/sift.wasm", "fixture wasm");
          write(
            "node_modules/@nteract/sift-csv/package.json",
            JSON.stringify({
              name: "@nteract/sift-csv",
              exports: { "./wasm": "./lib/wasm/sift_csv_wasm_bg.wasm" },
            }),
          );
          write(
            "node_modules/@nteract/sift-csv/lib/wasm/sift_csv_wasm_bg.wasm",
            "fixture csv wasm",
          );
          write(
            "viewer/index.html",
            readFileSync(new URL("../viewer/index.html", import.meta.url), "utf8"),
          );
          write("viewer/connect-agent.ts", "export {};");
          write("viewer/connect-agent.css", "");
        }
        write("dist/build-receipt.json", JSON.stringify({ fingerprint: { sha256: "source-A" } }));
        write("dist/index.js", "source-A bundle");
        let failure;
        try {
          execFileSync(process.execPath, [path.join(fixture, "scripts/build.mjs")], {
            stdio: "pipe",
          });
        } catch (error) {
          failure = error;
        }
        if (!fails) {
          assert.equal(failure?.stderr?.toString(), undefined);
          const config = JSON.parse(readFileSync(path.join(fixture, "dist/wrangler.json"), "utf8"));
          assert.deepEqual(
            config.d1_databases.filter((db) => db.binding === "PAGES_USAGE"),
            [USAGE_D1],
          );
          assert.deepEqual(config.triggers, { crons: [USAGE_CRON, AUTH_CRON] });
          // The key order is part of the build output, so a reordered key
          // is a change to the file a deployment reads.
          assert.deepEqual(Object.keys(config), [
            "name",
            "main",
            "no_bundle",
            "compatibility_date",
            "assets",
            "durable_objects",
            "migrations",
            "d1_databases",
            "triggers",
            "r2_buckets",
            "vars",
          ]);
          assert.equal(USAGE_CRON, "5 0 * * *");
          assert.equal(AUTH_CRON, "35 * * * *");
          // The receipt certifies every staged file but itself: the allowlist
          // plus the viewer's hashed files. The stubbed bundler skips the
          // Worker's WASM copy; every public file must exist.
          const options = JSON.parse(
            readFileSync(path.join(fixture, "dist/receipt-options.json"), "utf8"),
          );
          // The library catalog's files are release files too, and the
          // receipt records its revision.
          const catalog = `public/catalog/${"c".repeat(64)}`;
          assert.deepEqual(options.libraryCatalog, {
            revision: "c".repeat(64),
            files: [`${catalog}/manifest.json`, `${catalog}/shout.js`],
          });
          assert.deepEqual(
            options.releaseFiles,
            releaseFilesOf(
              options.viewerChunks,
              options.viewerAssets,
              options.libraryCatalog.files,
            ),
          );
          assert.ok(existsSync(path.join(fixture, "dist", catalog, "shout.js")));
          const html = readFileSync(path.join(fixture, "dist/public/index.html"), "utf8");
          const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
          assert.equal(inline, "fixture bundle");
          const digest = createHash("sha256").update(inline).digest("base64");
          const headers = readFileSync(path.join(fixture, "dist/public/_headers"), "utf8");
          assert.equal(
            headers.match(/script-src [^;]+/)[0],
            `script-src 'self' 'wasm-unsafe-eval' 'sha256-${digest}'`,
          );
          // The Worker bundle carries both the catalog revision and the same CSP hash.
          assert.equal(
            readFileSync(path.join(fixture, "dist/index.js"), "utf8"),
            `fixture worker "${"c".repeat(64)}" "${digest}"`,
          );
          // So does the viewer bundle, so every shell knows its host's
          // catalog whether or not the Worker rewrites its HTML.
          const appJs = options.viewerAssets.find((file) => /^public\/app-[^.]+\.js$/.test(file));
          assert.equal(
            readFileSync(path.join(fixture, "dist", appJs), "utf8"),
            `fixture viewer "${"c".repeat(64)}"`,
          );
          assert.deepEqual(options.documentFormats, {
            "pages.page": [3],
            "pages.comments": [2],
            "pages.sources": [1],
            "pages.view": [1],
            "pages.state": [1],
          });
          // The receipt records the bootstrap an installer must find served.
          assert.equal(options.outputFrameBootstrapSha256, "fixture-bootstrap-sha256");
          assert.ok(options.releaseFiles.includes("index.js"));
          assert.ok(options.releaseFiles.includes("public/chunks/ABCDEFGH.js"));
          assert.ok(!options.releaseFiles.includes("build-receipt.json"));
          // The output Worker is certified apart from the release files, with
          // the same build id the Worker and viewer carry.
          assert.deepEqual(options.outputFiles, ["output/worker.js"]);
          assert.ok(!options.releaseFiles.includes("output/worker.js"));
          assert.equal(
            readFileSync(path.join(fixture, "dist/output/worker.js"), "utf8"),
            'fixture output worker "source-B"',
          );
          for (const file of options.releaseFiles.filter((name) => name.startsWith("public/")))
            assert.ok(existsSync(path.join(fixture, "dist", file)), file);
          return;
        }
        assert.ok(failure);
        assert.match(failure.stderr.toString(), /injected bundler failure/);
        // The first bundle (the theme script) wrote partial output and failed.
        assert.equal(
          readFileSync(path.join(fixture, "dist/public/theme.js"), "utf8"),
          "partial source-B bundle",
        );
        assert.equal(existsSync(path.join(fixture, "dist/build-receipt.json")), false);
        // Returning the checkout to source A cannot make this directory deployable:
        // prepare requires a receipt, and the failing build removed it.
        assert.throws(() => readFileSync(path.join(fixture, "dist/build-receipt.json")), {
          code: "ENOENT",
        });
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

test("browser bundles keep Mermaid as a separate dynamic local module", async () => {
  const result = await build({
    stdin: {
      contents: 'export const loadDiagram = () => import("@nteract/mermaid-renderer");',
      resolveDir: app,
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    metafile: true,
    plugins: [browserMermaidPlugin(app)],
  });
  assert.match(result.outputFiles[0].text, /import\("\/mermaid\.js"\)/);
  assert.deepEqual(Object.keys(result.metafile.inputs), ["<stdin>"]);
  assert.deepEqual(result.metafile.outputs["stdin.js"].imports, [
    { path: "/mermaid.js", kind: "dynamic-import", external: true },
  ]);
});

test("an eager Mermaid source import fails the browser build instead of growing startup code", async () => {
  await assert.rejects(
    build({
      stdin: {
        contents:
          'import {mountMermaid} from "@nteract/mermaid-renderer"; console.log(mountMermaid);',
        resolveDir: app,
      },
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      logLevel: "silent",
      plugins: [browserMermaidPlugin(app)],
    }),
    /Mermaid renderer must remain a dynamic import/,
  );
});

test("the blocking theme asset applies preferences without loading the editor", async () => {
  const result = await build({
    entryPoints: [path.join(app, "viewer/theme-bootstrap.ts")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    target: "es2022",
    minify: true,
    metafile: true,
  });
  const output = result.outputFiles[0].text;
  assert.ok(Buffer.byteLength(output) < 8192, "first paint must not wait for the editor bundle");
  assert.deepEqual(
    Object.keys(result.metafile.inputs)
      .map((file) => path.basename(file))
      .sort(),
    [
      "early-session.ts",
      "routes.ts",
      "startup-reload.ts",
      "theme-bootstrap.ts",
      "theme.ts",
      "wasm-preload.ts",
    ],
  );
  const classes = new Set();
  const root = {
    classList: { toggle: (name, enabled) => (enabled ? classes.add(name) : classes.delete(name)) },
    dataset: {},
    style: {},
  };
  const fetches = [];
  const listen = () => {};
  const window = {
    document: { documentElement: root, addEventListener: listen },
    addEventListener: listen,
    localStorage: { getItem: (key) => (key === "nteract.pages.theme" ? "dark" : null) },
    location: { href: "https://pages.example/" },
    fetch: (url, init) => {
      fetches.push([url, Object.keys(init)]);
      return new Promise(() => {});
    },
  };
  vm.runInNewContext(output, {
    window,
    document: window.document,
    URL,
    AbortController,
    performance,
  });
  // The viewer's first session refresh takes this request (early-session.ts).
  assert.deepEqual(fetches, [["/api/auth/session", ["signal"]]]);
  assert.ok(window.__pagesEarlySession);
  // On a Page route the head script also starts that Page's discovery.
  fetches.length = 0;
  const pageId = "5f0c4a5e-6c1e-4b0e-9a8f-0d0d4c5e6f70";
  vm.runInNewContext(output, {
    window: { ...window, location: { href: `https://pages.example/p/${pageId}` } },
    document: window.document,
    URL,
    AbortController,
    performance,
  });
  assert.deepEqual(fetches, [
    ["/api/auth/session", ["signal"]],
    [`/api/connect?page=${pageId}&sync=automerge&preview=1`, ["signal"]],
  ]);
  assert.equal(root.dataset.theme, "dark");
  assert.equal(root.dataset.colorTheme, undefined);
  assert.equal(root.style.colorScheme, "dark");
  assert.deepEqual([...classes], ["dark"]);
});

test("Pages checks and executes the same workspace package sources", () => {
  const workspacePaths = (name) => {
    const config = JSON.parse(readFileSync(path.join(app, name), "utf8"));
    return Object.fromEntries(
      Object.entries(config.compilerOptions.paths).filter(([specifier]) =>
        specifier.startsWith("@nteract/"),
      ),
    );
  };
  assert.deepEqual(workspacePaths("tsconfig.runtime.json"), workspacePaths("tsconfig.json"));
});

test("shared renderer resolves ESM imports through fixture paths without a root install", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pages-renderer-dependencies-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = path.join(root, "apps/pages");
  const source = path.join(root, "src/shared-renderer.mjs");
  mkdirSync(fixture, { recursive: true });
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(
    source,
    'import purify from "dompurify"; import {mount} from "pele"; export const renderer = [purify,mount];',
  );
  const { paths } = JSON.parse(
    readFileSync(path.join(app, "tsconfig.runtime.json"), "utf8"),
  ).compilerOptions;
  writeFileSync(
    path.join(fixture, "tsconfig.runtime.json"),
    JSON.stringify({
      compilerOptions: { paths: { dompurify: paths.dompurify, pele: paths.pele } },
    }),
  );
  for (const [name, relative, contents] of [
    ["dompurify", "dist/purify.es.mjs", 'export default "browser purifier";'],
    ["pele", "dist/pele.js", 'export const mount = "browser renderer";'],
  ]) {
    const directory = path.join(root, "apps/pages/node_modules", name);
    mkdirSync(path.join(directory, "dist"), { recursive: true });
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name, type: "module" }));
    writeFileSync(path.join(directory, relative), contents);
  }
  const result = await build({
    entryPoints: [source],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    metafile: true,
    tsconfig: path.join(fixture, "tsconfig.runtime.json"),
  });
  assert.match(result.outputFiles[0].text, /browser purifier/);
  assert.match(result.outputFiles[0].text, /browser renderer/);
  const files = Object.keys(result.metafile.inputs);
  assert.ok(
    files.some((file) => file.endsWith("apps/pages/node_modules/dompurify/dist/purify.es.mjs")),
  );
  assert.ok(files.some((file) => file.endsWith("apps/pages/node_modules/pele/dist/pele.js")));
});

test("app.js renders the shell without a static path to the WASM runtimes", async (t) => {
  // Metafile paths are relative to the real dist path; tmpdir() can be a symlink.
  const dist = realpathSync(mkdtempSync(path.join(tmpdir(), "pages-viewer-split-")));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  const options = viewerBuildOptions(app, dist);
  const result = await build({
    ...options,
    // The build writes .output-dist first. Another test may be writing it
    // now, so the split check leaves the generated frame text out.
    external: [...(options.external ?? []), "../.output-dist/*"],
    write: false,
    logLevel: "silent",
  });
  const { chunks, preloads, styles } = viewerSplit(result.metafile);
  const { outputs } = result.metafile;
  // Inputs relative to the app; plugin namespaces such as wasm-ready: stay as is.
  const local = (input) =>
    /^[\w-]+:/.test(input) ? input : path.relative(app, path.resolve(dist, input));
  const inputsOf = (files) => files.flatMap((file) => Object.keys(outputs[file].inputs).map(local));
  const shell = inputsOf(["public/app.js", ...preloads]);
  for (const editorOnly of [
    "wasm-ready:pages-wasm-ready",
    "viewer/session.ts",
    "viewer/session-machine.ts",
    "viewer/reconnect-machine.ts",
    "viewer/local-pages.ts",
    "viewer/WordgardEditor.tsx",
    "viewer/MarginThreads.tsx",
    "viewer/SourcesLine.tsx",
    "viewer/comment-composer.ts",
    "viewer/CommentRichText.tsx",
    "viewer/comment-thread-mark.ts",
  ])
    assert.equal(shell.includes(editorOnly), false, editorOnly);
  for (const input of shell) {
    if (input.endsWith(".css")) continue;
    assert.doesNotMatch(
      input,
      /wordgard|@automerge\/automerge|@codemirror/i,
      `the home shell statically pulls in ${input}`,
    );
  }
  for (const shellInput of ["viewer/main.tsx", "viewer/local-catalog.ts"])
    assert.ok(shell.includes(shellInput), shellInput);
  // Every shell file that draws icons takes them from the shell's own index
  // (browser-icons.mjs), so the editor's icons stay off the critical path.
  const importsOf = (input) => {
    const [, info] = Object.entries(result.metafile.inputs).find(([file]) => local(file) === input);
    return info.imports.map((item) => local(item.path));
  };
  const shellSources = shell.filter((input) => !/node_modules|^[\w-]+:/.test(input));
  const iconFiles = shellSources.filter((input) =>
    importsOf(input).some((file) => /lucide-react|^pages-shell-icons:/.test(file)),
  );
  assert.deepEqual(iconFiles.sort(), [...SHELL_ICON_FILES].sort());
  for (const input of iconFiles)
    assert.ok(importsOf(input).includes("pages-shell-icons:shell"), input);
  assert.equal(
    shell.some((input) => input.endsWith("/icons/table-properties.mjs")),
    false,
  );
  // shell-shared.ts groups modules the shell already uses; it adds none.
  for (const module of importsOf("viewer/shell-shared.ts"))
    assert.ok(
      shellSources.some(
        (input) => input !== "viewer/shell-shared.ts" && importsOf(input).includes(module),
      ),
      `${module} is in the shell only through shell-shared.ts`,
    );
  // Room for the hashed shell assets, the /* rule and a few more chunks. This
  // build leaves out the two generated frame chunks.
  assert.ok(chunks.length + 2 + VIEWER_ASSETS.length + 1 <= HEADER_RULE_LIMIT - 5);
  const [editor] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/page-editor.ts",
  );
  assert.ok(editor, "page-editor.ts is its own chunk");
  // The editor loads the WASM runtimes statically: in its own chunk, or in
  // one it shares with the Page reader (page-reader.ts).
  const editorLoads = (file, seen = new Set()) => {
    if (seen.has(file)) return seen;
    seen.add(file);
    for (const item of outputs[file].imports)
      if (item.kind === "import-statement") editorLoads(item.path, seen);
    return seen;
  };
  assert.ok(inputsOf([...editorLoads(editor)]).includes("wasm-ready:pages-wasm-ready"));
  const renderer = chunks.find(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/module-view.ts",
  );
  assert.ok(renderer);
  const { prefetch: deferred, preload } = executableViewPreloads(result.metafile);
  const alreadyLoaded = new Set([...preloads, ...editorLoads(editor)]);
  assert.deepEqual(
    deferred,
    [...editorLoads(renderer)].filter((file) => !alreadyLoaded.has(file)),
  );
  assert.ok(inputsOf(deferred).some((input) => input.endsWith("output-frame/src/host.ts")));
  // The real build includes both generated chunks. Only the frame runtime
  // is needed to show a live figure. Leave snapshot capture lazy.
  const runtime = "public/chunks/RUNTIME2.js";
  const generated = {
    outputs: {
      ...outputs,
      [runtime]: { entryPoint: "../.output-dist/frame-runtime.mjs", imports: [] },
      "public/chunks/RASTER22.js": {
        entryPoint: "../.output-dist/frame-rasterizer.mjs",
        imports: [],
      },
    },
  };
  assert.deepEqual(
    preload,
    deferred.filter((file) => file !== renderer),
  );
  assert.deepEqual(executableViewPreloads(generated), {
    preload,
    prefetch: [...deferred, runtime],
  });
  const editorStyles = chunks.find(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/wordgard.css",
  );
  assert.ok(editorStyles, "the live editor styles load separately from the Home warm-up");
  // The library's idle card passes load as one chunk, on the first large
  // image (card-shrink.ts) or rich card without a picture (card-backfill.ts).
  // The shell holds only their offer tests and the backfill record.
  const [cardPasses] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/card-passes.ts",
  );
  assert.ok(cardPasses, "card-passes.ts is its own chunk");
  for (const passOnly of ["viewer/card-shrink.ts", "viewer/card-backfill.ts"]) {
    assert.equal(shell.includes(passOnly), false, passOnly);
    assert.ok(inputsOf([cardPasses]).includes(passOnly), passOnly);
  }
  assert.ok(shell.includes("viewer/card-backfill-offers.ts"));
  // The backfill's Page reader shares the editor's runtime and loads with it.
  assert.equal(shell.includes("viewer/page-reader.ts"), false);
  assert.ok(inputsOf([...editorLoads(editor)]).includes("viewer/page-reader.ts"));
  // The render page rides the editor chunk; the shell holds only its route.
  assert.equal(shell.includes("viewer/render-page.ts"), false);
  assert.ok(inputsOf([...editorLoads(editor)]).includes("viewer/render-page.ts"));
  assert.ok(shell.includes("viewer/render-route.ts"));
  // The shell writes a failed report with the report's id and bounds alone;
  // the report's reader and writer load with the render page or the worker.
  assert.equal(shell.includes("shared/render-report.ts"), false);
  assert.ok(shell.includes("shared/render-report-limits.ts"));
  // Body search loads on the library's first listed query.
  const [bodySearch] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/body-search-chunk.ts",
  );
  assert.ok(bodySearch, "body-search-chunk.ts is its own chunk");
  for (const textOnly of [
    "viewer/body-search.ts",
    "viewer/body-search-machine.ts",
    "viewer/BodySearchSection.tsx",
    "viewer/search-snippet.ts",
  ]) {
    assert.equal(shell.includes(textOnly), false, textOnly);
    assert.ok(inputsOf([bodySearch]).includes(textOnly), textOnly);
  }
  // The comment inbox screen loads when /inbox shows.
  const [inbox] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/Inbox.tsx",
  );
  assert.ok(inbox, "Inbox.tsx is its own chunk");
  for (const inboxOnly of ["viewer/Inbox.tsx", "viewer/comment-inbox-machine.ts"])
    assert.equal(shell.includes(inboxOnly), false, inboxOnly);
  // /inbox is an index route: what it loads leaves the editor out.
  const staticClosure = (file, seen = new Set()) => {
    if (seen.has(file)) return seen;
    seen.add(file);
    for (const item of outputs[file].imports)
      if (item.kind === "import-statement") staticClosure(item.path, seen);
    return seen;
  };
  assert.equal(staticClosure(editor).has(editorStyles), false);
  const inboxLoads = [...staticClosure(inbox)];
  assert.equal(inboxLoads.includes(editor), false, "the inbox chunk doesn't load the editor");
  for (const input of inputsOf(inboxLoads))
    assert.doesNotMatch(input, /wordgard|CommentRichText/, `the inbox chunk loads ${input}`);
  // The Comments panel's Next waiting thread control loads when the panel
  // shows a thread while threads wait, and brings nothing of the editor.
  const [nextWaiting] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/NextWaiting.tsx",
  );
  assert.ok(nextWaiting, "NextWaiting.tsx is its own chunk");
  for (const nextOnly of [
    "viewer/NextWaiting.tsx",
    "viewer/comment-inbox-next.ts",
    "viewer/comment-inbox-next-machine.ts",
  ]) {
    assert.equal(shell.includes(nextOnly), false, nextOnly);
    assert.ok(inputsOf([nextWaiting]).includes(nextOnly), nextOnly);
  }
  const nextLoads = [...staticClosure(nextWaiting)];
  assert.equal(nextLoads.includes(editor), false, "the next-thread chunk doesn't load the editor");
  assert.ok(
    outputs[editor].imports.some(
      (item) => item.kind === "dynamic-import" && item.path === nextWaiting,
    ),
    "the editor chunk loads NextWaiting lazily",
  );
  for (const input of inputsOf(nextLoads))
    assert.doesNotMatch(input, /wordgard|CommentRichText/, `the next-thread chunk loads ${input}`);
  const getStarted = chunks.find(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/GetStarted.tsx",
  );
  assert.ok(getStarted, "the Get started screen loads only for an empty library");
  assert.equal(shell.includes("viewer/GetStarted.tsx"), false);
  // The shared shadcn/Radix modal shell loads only when a ContainerDialog opens.
  const [dialogSurface] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/DialogSurface.tsx",
  );
  assert.ok(dialogSurface, "DialogSurface.tsx is its own chunk");
  assert.equal(shell.includes("viewer/DialogSurface.tsx"), false);
  const dialogLoads = [...staticClosure(dialogSurface)];
  assert.equal(dialogLoads.includes(editor), false, "the dialog chunk doesn't load the editor");
  // The full list, its controls and Trash share one chunk. Home (/) shows
  // none of them, so the shell holds none of them.
  const [libraryList] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/LibraryList.tsx",
  );
  assert.ok(libraryList, "LibraryList.tsx loads only for a list, a search or /trash");
  for (const module of ["viewer/LibraryList.tsx", "viewer/TrashView.tsx", "viewer/ChoiceMenu.tsx"])
    assert.equal(shell.includes(module), false, `${module} stays out of the shell`);
  assert.ok(shell.includes("viewer/LibraryHome.tsx"), "Home renders from the shell");
  assert.equal(
    [...staticClosure(libraryList)].includes(editor),
    false,
    "the list chunk doesn't load the editor",
  );
  const [accountDialogs] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/AccountDialogs.tsx",
  );
  assert.ok(accountDialogs, "AccountDialogs.tsx loads only when a modal opens");
  assert.equal(shell.includes("viewer/AccountDialogs.tsx"), false);
  assert.equal(
    [...staticClosure(accountDialogs)].includes(editor),
    false,
    "the account dialogs chunk doesn't load the editor",
  );
  assert.equal(
    shell.includes("viewer/PageLinkCard.tsx"),
    false,
    "PageLinkCard loads behind page-editor.ts, not in app.js",
  );
  const [pagePicker] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/PagePicker.tsx",
  );
  assert.ok(pagePicker, "PagePicker.tsx loads only when the switcher opens");
  assert.equal(shell.includes("viewer/PagePicker.tsx"), false);
  assert.equal(
    [...staticClosure(pagePicker)].includes(editor),
    false,
    "the picker chunk doesn't load the editor",
  );
  const [stateScreens] = chunks.filter(
    (file) => local(outputs[file].entryPoint ?? "") === "viewer/StateScreens.tsx",
  );
  assert.ok(stateScreens, "StateScreens.tsx loads only for refusal/stopped screens");
  assert.equal(shell.includes("viewer/StateScreens.tsx"), false);
  assert.equal(
    [...staticClosure(stateScreens)].includes(editor),
    false,
    "the state-screens chunk doesn't load the editor",
  );
  assert.equal(
    shell.includes("viewer/ProjectCreator.tsx"),
    false,
    "ProjectCreator loads behind AccountDialogs.tsx, not in app.js",
  );
  assert.equal(
    shell.includes("viewer/ContainerDialog.tsx"),
    false,
    "ContainerDialog leaves app.js once every modal consumer is lazy",
  );
  // The lazy chunks app.js and its static chunks import.
  assert.deepEqual(
    [
      ...new Set(
        ["public/app.js", ...preloads].flatMap((file) =>
          outputs[file].imports
            .filter((item) => item.kind === "dynamic-import")
            .map((item) => item.path),
        ),
      ),
    ].sort(),
    [
      editor,
      editorStyles,
      cardPasses,
      bodySearch,
      inbox,
      getStarted,
      libraryList,
      accountDialogs,
      pagePicker,
      stateScreens,
    ].sort(),
  );
  assert.ok(chunks.every((file) => VIEWER_CHUNK.test(file)));
  // The home route's critical path is app.js and its static chunks, within
  // the recorded ceiling, without the editor.
  const critical = criticalPath(result.metafile);
  assert.deepEqual(critical.files.sort(), ["public/app.js", ...preloads].sort());
  assert.ok(critical.files.length <= 27, `Home requires ${critical.files.length} script requests`);
  // A slow response for one of these small helpers can delay the whole shell.
  const utilities = preloads.find((file) => inputsOf([file]).includes("shared/machine.ts"));
  assert.ok(utilities);
  const grouped = inputsOf([utilities]);
  for (const file of SHELL_UTILITIES) assert.ok(grouped.includes(file), file);
  assert.ok(!grouped.includes("shared/build-identity.ts"));
  assert.ok(!grouped.includes("viewer/IndexViews.tsx"));
  assert.equal(critical.files.includes(editor), false);
  assert.ok(critical.bytes <= CRITICAL_PATH_CEILING);
  // Lazy stylesheets self-inject via browser-lazy-styles.mjs instead of inflating app.css.
  const css = (file) => result.outputFiles.find((output) => output.path === path.join(dist, file));
  for (const file of styles) assert.ok(stylesCovered(css(file).text, css("public/app.css").text));
  assert.match(css("public/app.css").text, /\.account-avatar\{/);
  const appCssInputs = Object.keys(outputs["public/app.css"].inputs).map(local);
  for (const lazyStyle of [
    "viewer/comments.css",
    "viewer/formatting-toolbar.css",
    "viewer/link-popover.css",
    "viewer/page-link-card.css",
    "viewer/pane-header.css",
    "viewer/published-preview.css",
    "viewer/save-status.css",
    "viewer/sharing-panel.css",
    "viewer/sources-panel.css",
    "viewer/get-started.css",
    "viewer/wordgard.css",
  ]) {
    assert.equal(appCssInputs.includes(lazyStyle), false, `app.css must not bundle ${lazyStyle}`);
  }
});

test("the viewer split check refuses a shell that waits for WASM or an unexpected output", () => {
  const output = (inputs, imports = []) => ({ inputs, imports, bytes: 1 });
  const split = (outputs) => viewerSplit({ inputs: {}, outputs });
  const lazy = { path: "public/chunks/EDITOR23.js", kind: "dynamic-import" };
  assert.deepEqual(
    split({
      "public/app.js": output({ "../viewer/main.tsx": {} }, [
        { path: "public/chunks/SHARED23.js", kind: "import-statement" },
        lazy,
      ]),
      "public/chunks/SHARED23.js": output({ "../viewer/store.ts": {} }),
      "public/chunks/EDITOR23.js": output({ "wasm-ready:pages-wasm-ready": {} }, [
        { path: "public/chunks/SHARED23.js", kind: "import-statement" },
      ]),
      "public/chunks/EDITOR23.css": output({}),
      "public/app.css": output({}),
    }),
    {
      chunks: ["public/chunks/EDITOR23.js", "public/chunks/SHARED23.js"],
      preloads: ["public/chunks/SHARED23.js"],
      styles: ["public/chunks/EDITOR23.css"],
    },
  );
  assert.throws(
    () =>
      split({
        "public/app.js": output({}, [
          { path: "public/chunks/SHARED23.js", kind: "import-statement" },
        ]),
        "public/chunks/SHARED23.js": output({ "wasm-entry:@automerge/automerge": {} }),
      }),
    /must not import the WASM runtimes statically/,
  );
  assert.throws(
    () =>
      split({
        "public/app.js": output({}, [lazy]),
        "public/chunks/EDITOR23.js": output({}),
        "public/editor.js": output({}),
      }),
    /Unexpected viewer output public[/]editor[.]js/,
  );
  assert.throws(
    () => split({ "public/app.js": output({}), "public/app.css": output({}) }),
    /must split the editor/,
  );
});

test("the critical path check refuses the editor, body search, a WASM runtime, or growth past the ceiling", () => {
  const output = (inputs, imports = [], bytes = 100) => ({ inputs, imports, bytes });
  const statically = (file) => ({ path: file, kind: "import-statement" });
  const lazy = { path: "public/chunks/EDITOR23.js", kind: "dynamic-import" };
  const metafile = (shared) => ({
    inputs: {},
    outputs: {
      "public/app.js": output({ "../viewer/main.tsx": {} }, [
        statically("public/chunks/SHARED23.js"),
        lazy,
      ]),
      "public/chunks/SHARED23.js": output(shared, [], 250),
      "public/chunks/EDITOR23.js": output({ "../viewer/page-editor.ts": {} }, [], 10_000),
    },
  });
  const plain = metafile({ "../viewer/store.ts": {} });
  assert.deepEqual(criticalPath(plain, 350), {
    files: ["public/app.js", "public/chunks/SHARED23.js"],
    bytes: 350,
  });
  assert.throws(
    () => criticalPath(plain, 349),
    /critical path .* is 350 bytes, past its ceiling of 349.*raise CRITICAL_PATH_CEILING .* on purpose/,
  );
  assert.throws(
    () => criticalPath(metafile({ "../../worktree/apps/pages/viewer/page-editor.ts": {} }), 1e9),
    /must load page-editor[.]ts lazily/,
  );
  assert.throws(
    () => criticalPath(metafile({ "viewer/body-search-chunk.ts": {} }), 1e9),
    /must load body-search-chunk[.]ts lazily/,
  );
  for (const runtime of ["wasm-ready:pages-wasm-ready", "../node_modules/x/runtime.wasm"])
    assert.throws(
      () => criticalPath(metafile({ [runtime]: {} }), 1e9),
      /must not reach a WASM runtime statically/,
      runtime,
    );
});

test("index.html preloads exactly the chunks app.js imports", () => {
  const source = readFileSync(path.join(app, "viewer/index.html"), "utf8");
  const html = withModulePreloads(source, ["public/chunks/SHARED23.js"]);
  const stylesheet = '<link rel="stylesheet" href="/app.css" />';
  const preload = '<link rel="modulepreload" href="/chunks/SHARED23.js" />';
  assert.equal(html.split(preload).length, 2);
  assert.ok(html.indexOf(stylesheet) < html.indexOf(preload));
  assert.ok(html.indexOf(preload) < html.indexOf("</head>"));
  assert.equal(html.includes('rel="preload"'), false, "the shell preloads no WASM");
  assert.equal(withModulePreloads(source, []), source);
  assert.throws(() => withModulePreloads(html, []), /must not list chunk preloads/);
  assert.throws(() => withModulePreloads(source, ["public/app.js"]), /Unexpected viewer preload/);
  assert.throws(() => withModulePreloads("<html></html>", []), /exactly once/);
  assert.equal(stylesCovered(".a{color:red}", ".b{x:y}.a{color:red}"), true);
  assert.equal(stylesCovered(".a{color:red}.c{x:z}", ".b{x:y}.a{color:red}"), false);
});

test("each shell asset ships under a name derived from its sha256", () => {
  // RFC 4648 base32 of the digest's first five bytes.
  assert.equal(digestHash("cb9b79c6ba" + "0".repeat(54)), "ZONXTRV2");
  assert.equal(digestHash("00".repeat(32)), "AAAAAAAA");
  assert.equal(digestHash("ff".repeat(32)), "77777777");
  assert.throws(() => digestHash("ab"), /sha256/);
  const bytes = Buffer.from("console.log('shell')");
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(hashedAssetPath("app.js", bytes), `public/app-${digestHash(digest)}.js`);
  assert.equal(
    hashedAssetPath("automerge.wasm", bytes),
    `public/automerge-${digestHash(digest)}.wasm`,
  );
  assert.notEqual(hashedAssetPath("app.js", bytes), hashedAssetPath("app.js", "changed"));
  assert.throws(() => hashedAssetPath("connect.js", bytes), /Unknown viewer asset/);
  for (const name of VIEWER_ASSETS)
    assert.deepEqual(viewerAsset(hashedAssetPath(name, bytes)), { name, hash: digestHash(digest) });
  for (const file of [
    "public/app.js",
    "public/app-abcdefgh.js",
    "public/app-ABCDEFGH.wasm",
    "public/theme-ABCDEFGH.css",
    "public/connect-ABCDEFGH.js",
    "public/chunks/app-ABCDEFGH.js",
    "public/app-ABCDEFGHI.js",
  ])
    assert.equal(viewerAsset(file), null, file);
});

test("index.html inlines the exact bootstrap before styles and hashes the app URLs", () => {
  const source = readFileSync(path.join(app, "viewer/index.html"), "utf8");
  const assets = Object.fromEntries(
    VIEWER_ASSETS.map((name) => [name, hashedAssetPath(name, name)]),
  );
  const url = (name) => "/" + assets[name].slice("public/".length);
  const script = 'window.example = "$&";\n';
  const html = withHashedAssets(
    withModulePreloads(source, ["public/chunks/SHARED23.js"]),
    assets,
    script,
  );
  for (const [name, attribute] of [
    ["app.css", "href"],
    ["app.js", "src"],
  ]) {
    assert.equal(html.split(`${attribute}="${url(name)}"`).length, 2, name);
    assert.equal(html.includes(`"/${name}"`), false, name);
  }
  assert.equal(html.includes('src="/theme'), false);
  assert.equal(html.split(`<script>${script}</script>`).length, 2);
  assert.ok(html.indexOf(script) < html.indexOf(url("app.css")));
  assert.ok(html.indexOf(script) < html.indexOf("</head>"));
  // Mermaid loads from the editor chunk, never from index.html.
  assert.equal(html.includes("mermaid"), false);
  assert.ok(html.includes('<link rel="modulepreload" href="/chunks/SHARED23.js" />'));
  assert.throws(
    () => withHashedAssets(source, { ...assets, "app.js": "public/app.js" }, script),
    /Expected a hashed app[.]js/,
  );
  assert.throws(
    () => withHashedAssets(source, { ...assets, "app.css": assets["theme.js"] }, script),
    /Expected a hashed app[.]css/,
  );
  assert.throws(
    () => withHashedAssets(source + "<!-- viewer-bootstrap -->", assets, script),
    /one viewer-bootstrap/,
  );
  for (const unsafe of ["", "</ScRiPt>", "<!--", "\r\n"])
    assert.throws(() => withHashedAssets(source, assets, unsafe), /not safe to inline/);
});

test("the inlined tab icon is a complete 32x32 PNG", () => {
  const prefix = "data:image/png;base64,";
  assert.ok(FAVICON_HREF.startsWith(prefix));
  const base64 = FAVICON_HREF.slice(prefix.length);
  const png = Buffer.from(base64, "base64");
  assert.equal(png.toString("base64"), base64, "canonical base64");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // Walk every chunk and check its CRC, so a truncated or edited string fails.
  const chunks = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const typeAndData = png.subarray(at + 4, at + 8 + length);
    assert.equal(png.readUInt32BE(at + 8 + length), crc32(typeAndData), `chunk at ${at}`);
    chunks.push({
      type: typeAndData.subarray(0, 4).toString("latin1"),
      data: typeAndData.subarray(4),
    });
    at += 12 + length;
  }
  assert.equal(chunks[0].type, "IHDR");
  assert.equal(chunks[0].data.readUInt32BE(0), 32, "width");
  assert.equal(chunks[0].data.readUInt32BE(4), 32, "height");
  assert.ok(chunks.some(({ type }) => type === "IDAT"));
  assert.equal(chunks.at(-1).type, "IEND");
});

test("the inlined Pages marks match the files in brand/", () => {
  assert.equal(BRAND_MARK_SVG, readFileSync(path.join(app, "brand/pages-logo.svg"), "utf8"));
  assert.equal(
    BRAND_MARK_DARK_SVG,
    readFileSync(path.join(app, "brand/pages-logo-dark.svg"), "utf8"),
  );
  // The tab icon puts both bodies in one document, so their ids must differ.
  const ids = (svg) => [...svg.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
  assert.deepEqual(
    ids(BRAND_MARK_SVG).filter((id) => ids(BRAND_MARK_DARK_SVG).includes(id)),
    [],
  );
  const tabIcon = decodeURIComponent(TAB_ICON_HREF.slice("data:image/svg+xml,".length));
  assert.ok(tabIcon.includes("@media (prefers-color-scheme:dark)"));
  assert.equal(tabIcon.includes("<title>"), false);
});

test("index.html inlines the Pages mark as its tab icon", () => {
  const source = readFileSync(path.join(app, "viewer/index.html"), "utf8");
  const html = withInlineFavicon(source);
  assert.equal(html.split(FAVICON_LINK).length, 2);
  assert.ok(FAVICON_LINK.includes(`type="image/png" sizes="32x32" href="${FAVICON_HREF}"`));
  assert.ok(FAVICON_LINK.includes(`type="image/svg+xml" sizes="any" href="${TAB_ICON_HREF}"`));
  assert.equal(html.includes("/favicon.png"), false);
  assert.throws(() => withInlineFavicon(html), /reference [/]favicon[.]png exactly once/);
  assert.throws(() => withInlineFavicon(source, "/favicon.ico"), /tab icon links/);
});

test("index.html names the product in its tab title and header brand", () => {
  const source = readFileSync(path.join(app, "viewer/index.html"), "utf8");
  for (const name of [PRODUCT_NAME, "Renamed Product"]) {
    const html = withProductName(source, name);
    assert.ok(html.includes(`<title>${name}</title>`), name);
    assert.ok(html.includes(`class="brand">${BRAND_MARK_HTML}${name}</a>`), name);
  }
  const built = withProductName(source);
  assert.ok(built.includes("<title>Pages</title>"));
  assert.ok(built.includes(`class="brand">${BRAND_MARK_HTML}Pages</a>`));
  assert.throws(() => withProductName("<p>no shell</p>"), /one <title> and one brand link/);
});

test("index.html shows the waiting mark", () => {
  const html = withWaitingMark(readFileSync(path.join(app, "viewer/index.html"), "utf8"));
  assert.equal(html.split(WAITING_MARK_HTML).length, 2);
  assert.throws(() => withWaitingMark(html), /one empty session-gate-emblem/);
});

test("_headers caches exactly the hashed files as immutable", () => {
  assert.equal(IMMUTABLE, "public, max-age=31536000, immutable");
  const assets = VIEWER_ASSETS.map((name) => hashedAssetPath(name, name));
  const headers = headersFile(
    ["X-Content-Type-Options: nosniff"],
    ["public/chunks/ABCDEFGH.js", ...assets],
  );
  const [all, ...rules] = headers.split(/\n(?=\/)/);
  assert.equal(all, "/*\n  X-Content-Type-Options: nosniff");
  assert.deepEqual(
    rules.map((rule) => rule.trim()),
    ["/chunks/ABCDEFGH.js", ...assets.map((file) => file.slice("public".length))]
      .sort()
      .map((url) => `${url}\n  Cache-Control: ${IMMUTABLE}`),
  );
  // No wildcard: the single-page fallback for a retired name must stay
  // revalidated, not cached for a year.
  assert.equal(headers.includes("*\n  Cache-Control"), false);
  for (const file of [
    "public/index.html",
    "public/connect.js",
    "public/connect.css",
    "public/app.js",
    "public/chunks/x.js",
  ])
    assert.throws(() => headersFile([], [file]), /Not a hashed viewer file/, file);
  const letter = (n) => String.fromCharCode(65 + n);
  const chunk = (n) => `public/chunks/AAAAAA${letter(Math.floor(n / 26))}${letter(n % 26)}.js`;
  const full = Array.from({ length: HEADER_RULE_LIMIT - 1 }, (_, n) => chunk(n));
  assert.equal(headersFile([], full).match(/^\//gm).length, HEADER_RULE_LIMIT);
  assert.throws(
    () => headersFile([], [...full, chunk(HEADER_RULE_LIMIT)]),
    /_headers needs 101 rules/,
  );
});

test("the Worker's own pages load the hashed theme and stylesheet", async () => {
  const files = VIEWER_ASSETS.map((name) => hashedAssetPath(name, name));
  const digest = createHash("sha256").update("theme.js").digest("base64");
  const define = shellAssetDefine(["public/index.html", ...files], digest);
  const theme = files.find((file) => file.startsWith("public/theme-"));
  const styles = files.find((file) => file.startsWith("public/app-") && file.endsWith(".css"));
  assert.deepEqual(define, {
    __PAGES_THEME_SCRIPT__: JSON.stringify(theme.slice("public".length)),
    __PAGES_STYLESHEET__: JSON.stringify(styles.slice("public".length)),
    __PAGES_BOOTSTRAP_SHA256__: JSON.stringify(digest),
  });
  assert.throws(
    () =>
      shellAssetDefine(
        files.filter((file) => file !== theme),
        digest,
      ),
    /one hashed theme/,
  );
  const result = await build({
    entryPoints: [path.join(app, "shared/shell-assets.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    define,
  });
  const bundled = await import(
    "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
  );
  assert.deepEqual(
    [bundled.THEME_SCRIPT, bundled.STYLESHEET],
    [theme.slice("public".length), styles.slice("public".length)],
  );
  // Unbundled code keeps the source names.
  const shell = await import("../shared/shell-assets.ts");
  assert.deepEqual([shell.THEME_SCRIPT, shell.STYLESHEET], ["/theme.js", "/app.css"]);
});

test("the editor imports Mermaid from the URL the build passes", async () => {
  const result = await build({
    stdin: {
      contents: 'export const loadDiagram = () => import("@nteract/mermaid-renderer");',
      resolveDir: app,
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    plugins: [browserMermaidPlugin(app, "/mermaid-ABCDEFGH.js")],
  });
  assert.match(result.outputFiles[0].text, /import\("\/mermaid-ABCDEFGH\.js"\)/);
});

test("bundled /mcp stamps __PAGES_BUILD__ into serverInfo.version for both protocol eras", async () => {
  const buildId = "0123456789ab";
  const result = await build({
    entryPoints: [path.join(app, "mcp.ts")],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "es2022",
    define: { __PAGES_BUILD__: JSON.stringify(buildId) },
    plugins: [
      {
        name: "external-packages",
        setup(b) {
          b.onResolve({ filter: /^[^./]/ }, (args) => ({
            path: import.meta.resolve(args.path),
            external: true,
          }));
        },
      },
    ],
  });
  const bundled = await import(
    "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
  );
  const env = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example" };
  const noInvoke = async () => assert.fail("discovery must not invoke a tool");
  const post = (body, headers = {}) =>
    new Request("http://127.0.0.1:9477/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });

  const legacy = await bundled.handleMcp(
    post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "build-test", version: "1" },
      },
    }),
    noInvoke,
    env,
  );
  const serverInfo = (await legacy.json()).result.serverInfo;
  assert.equal(serverInfo.name, PRODUCT_NAME);
  assert.equal(serverInfo.version, buildId);
  assert.match(serverInfo.icons[0].src, /^data:image\/png;base64,/);
  assert.ok(JSON.stringify(serverInfo).length < 16000, "serverInfo fits Claude's 16k icon budget");
  assert.equal(serverInfo.icons[1].src, "https://pages.example/brand-mark.svg");

  const modern = await bundled.handleMcp(
    post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "build-test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" },
    ),
    noInvoke,
    env,
  );
  assert.deepEqual(
    (await modern.json()).result._meta["io.modelcontextprotocol/serverInfo"],
    serverInfo,
  );
});
