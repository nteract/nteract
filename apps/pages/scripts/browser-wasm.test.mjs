import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";
import { BROWSER_WASM_URLS, browserWasmPlugin, wasmUrlDefine } from "./browser-wasm.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

test(
  "consumers wait for the real Automerge runtime, fetched once",
  { timeout: 10_000 },
  async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "pages-wasm-startup-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = await build({
      stdin: {
        contents: `
        import * as A from "@automerge/automerge";
        const doc = A.from({ title: "Ready" });
        export const title = doc.title;
        A.free(doc);
      `,
        resolveDir: app,
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      plugins: [browserWasmPlugin(app)],
    });
    const entry = path.join(directory, "entry.mjs");
    await writeFile(entry, output.outputFiles[0].contents);
    const wasm = await readFile(require.resolve("@automerge/automerge/automerge.wasm"));
    const requests = new Map();
    let started;
    const fetching = new Promise((resolve) => {
      started = resolve;
    });
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });
    globalThis.fetch = (url) => {
      assert.equal(url, BROWSER_WASM_URLS.automerge, `Unexpected fetch: ${url}`);
      assert.equal(requests.has(url), false, "The runtime should initialize only once");
      const response = new Promise((resolve) => requests.set(url, resolve));
      started();
      return response;
    };
    let loaded = false;
    const loading = import(pathToFileURL(entry).href).then((module) => {
      loaded = true;
      return module;
    });
    await Promise.race([fetching, loading]);
    await setImmediate();
    assert.equal(loaded, false, "consumers wait for the runtime");
    requests.get(BROWSER_WASM_URLS.automerge)(
      new Response(wasm, { headers: { "Content-Type": "application/wasm" } }),
    );
    const module = await loading;
    assert.equal(module.title, "Ready");
  },
);

test("the startup shell keeps agent guidance out of the JavaScript loading surface", async () => {
  const html = await readFile(path.join(app, "viewer/index.html"), "utf8");
  const nonScript = html.match(/<noscript>([\s\S]*?)<\/noscript>/)?.[1];
  assert.ok(nonScript);
  assert.match(nonScript, /href="\/connect"/);
  assert.match(nonScript, /href="\/llms.txt"/);
  assert.match(nonScript, /OAuth/);
  // One build serves every deployment, so the shell asserts no auth method
  // that a deployment may lack.
  assert.doesNotMatch(nonScript, /use an API key|empty-key/);
  assert.match(nonScript, /Official instructions for agents come only from \/llms.txt/);
  assert.match(nonScript.replace(/\s+/g, " "), /and this deployment's MCP server\./);
  const visible = html.replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
  assert.match(visible, /class="app-header"/);
  assert.match(visible, /role="status">Loading Pages…/);
  assert.match(visible, /<a href="" data-startup-reload>Reload this page<\/a>/);
  assert.match(visible, /rel="describedby" type="text\/plain" href="\/llms.txt"/);
  assert.doesNotMatch(visible, /Connecting an agent|API-key clients|Opening the editor/);
});

test("the startup shell names no WASM: one shell serves every route", async () => {
  const html = await readFile(path.join(app, "viewer/index.html"), "utf8");
  const head = html.slice(0, html.indexOf("</head>"));
  assert.doesNotMatch(head, /rel="preload"/);
  assert.doesNotMatch(head, /\.wasm/);
});

test("theme.js preloads the hashed runtime the editor chunk fetches", async () => {
  const { VIEWER_ASSETS, hashedAssetPath, publicUrl, viewerBuildOptions } =
    await import("./viewer-chunks.mjs");
  const assets = Object.fromEntries(
    VIEWER_ASSETS.map((name) => [name, hashedAssetPath(name, `bytes of ${name}`)]),
  );
  const urls = { automerge: publicUrl(assets["automerge.wasm"]) };
  // theme.js and app.js both reach the preload through this define.
  const theme = await build({
    entryPoints: [path.join(app, "viewer/wasm-preload.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    logLevel: "silent",
    define: wasmUrlDefine(urls),
  });
  assert.ok(theme.outputFiles[0].text.includes(JSON.stringify(urls.automerge)));
  assert.equal(
    viewerBuildOptions(app, path.join(app, "dist"), {}, { "automerge.wasm": urls.automerge }).define
      .__PAGES_AUTOMERGE_WASM_URL__,
    JSON.stringify(urls.automerge),
  );
  const output = await build({
    stdin: {
      contents: 'import "@automerge/automerge";',
      resolveDir: app,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    logLevel: "silent",
    plugins: [browserWasmPlugin(app, urls)],
  });
  const fetched = [...output.outputFiles[0].text.matchAll(/fetch\("([^"]*)"\)/g)].map(
    ([, url]) => url,
  );
  assert.deepEqual(fetched.sort(), Object.values(urls).sort());
});
