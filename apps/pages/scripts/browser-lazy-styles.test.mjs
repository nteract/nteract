import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { LAZY_STYLES, browserLazyStylesPlugin, lazyStyleModule } from "./browser-lazy-styles.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("lazyStyleModule injects before/after app.css idempotently", () => {
  const dom = new JSDOM(
    '<!doctype html><html><head><link rel="stylesheet" href="/app-ABCDEFGH.css"></head><body></body></html>',
  );
  const run = (code) => new Function("document", code)(dom.window.document);

  run(lazyStyleModule("comments.css", ".comments{color:red}", "before"));
  run(lazyStyleModule("comments.css", ".comments{color:red}", "before"));
  run(lazyStyleModule("formatting-toolbar.css", ".rich-toolbar{gap:4px}", "after"));

  const headChildren = [...dom.window.document.head.children];
  assert.equal(headChildren.length, 3, "duplicate injection is ignored");
  assert.equal(headChildren[0].getAttribute("data-pages-style"), "comments.css");
  assert.equal(headChildren[0].textContent, ".comments{color:red}");
  assert.equal(headChildren[1].tagName, "LINK");
  assert.equal(headChildren[2].getAttribute("data-pages-style"), "formatting-toolbar.css");
  assert.equal(headChildren[2].textContent, ".rich-toolbar{gap:4px}");
  dom.window.close();

  // Without an app.css link, `before` prepends (staying ahead of theme/other
  // stylesheets) and `after` appends.
  const noApp = new JSDOM(
    '<!doctype html><html><head><link rel="stylesheet" href="/deployment-theme.css"></head><body></body></html>',
  );
  const runNoApp = (code) => new Function("document", code)(noApp.window.document);
  runNoApp(lazyStyleModule("comments.css", ".c{}", "before"));
  runNoApp(lazyStyleModule("starter-cards.css", ".s{}", "after"));
  const kids = [...noApp.window.document.head.children];
  assert.equal(kids[0].getAttribute("data-pages-style"), "comments.css");
  assert.equal(kids[1].getAttribute("href"), "/deployment-theme.css");
  assert.equal(kids[2].getAttribute("data-pages-style"), "starter-cards.css");
  noApp.window.close();
});

test("browserLazyStylesPlugin turns lazy CSS imports into self-injecting JS without emitting chunk CSS", async (t) => {
  const scratch = mkdtempSync(path.join(tmpdir(), "pages-lazy-styles-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const entry = path.join(scratch, "entry.ts");
  writeFileSync(
    entry,
    `import "${path.join(app, "viewer/comments.css")}";\nimport "${path.join(app, "viewer/formatting-toolbar.css")}";\nexport const ok = true;\n`,
  );
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    outdir: scratch,
    write: false,
    plugins: [browserLazyStylesPlugin(app)],
  });
  assert.equal(
    result.outputFiles.some((file) => file.path.endsWith(".css")),
    false,
    "lazy CSS imports emit no standalone chunk CSS",
  );
  const js = result.outputFiles.find((file) => file.path.endsWith(".js"));
  assert.ok(js);
  assert.match(js.text, /data-pages-style/);
  assert.match(js.text, /comments\.css/);
  assert.match(js.text, /formatting-toolbar\.css/);
  assert.ok(Object.keys(LAZY_STYLES).length >= 10);
});
