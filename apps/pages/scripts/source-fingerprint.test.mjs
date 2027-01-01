import test from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PLAIN_STORAGE_FORMATS, RECORD_STORAGE_MODES } from "../shared/record-storage.ts";
import { SIFT_INPUTS, sourceFingerprint } from "./source-fingerprint.mjs";

test("artifact fingerprints need source only; builds also reject missing or stale installed code", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pages-artifact-fingerprint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "apps/pages");
  const write = (relative, value) => {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  write("apps/pages/package.json", "{}");
  write("apps/pages/UPSTREAM.md", "");
  write("apps/pages/view.mjs", 'import { mount } from "@nteract/output-frame";');
  const packageRoot = path.join(root, "packages/output-frame");
  write(
    "packages/output-frame/package.json",
    JSON.stringify({
      name: "@nteract/output-frame",
      type: "module",
      exports: "./src/host.ts",
    }),
  );
  write("packages/output-frame/src/host.ts", "export const mount = () => {};");
  write("packages/output-frame/src/runtime.ts", "export const runtime = 1;");
  write("packages/output-frame/src/styles.css", "button { color: red; }");

  // The deployment controller hashes an artifact checkout without node_modules.
  const artifact = sourceFingerprint(app, { root });
  assert.ok(artifact.files["packages/output-frame/src/styles.css"]);
  assert.ok(artifact.files["packages/output-frame/src/runtime.ts"]);
  assert.throws(
    () => sourceFingerprint(app, { root, verifyInstalled: true }),
    /Cannot find module/,
  );

  cpSync(packageRoot, path.join(app, "node_modules/@nteract/output-frame"), { recursive: true });
  assert.equal(sourceFingerprint(app, { root, verifyInstalled: true }).sha256, artifact.sha256);

  // A source-only change must affect the receipt and prevent a stale-copy build.
  write("packages/output-frame/src/styles.css", "button { color: blue; }");
  assert.notEqual(sourceFingerprint(app, { root }).sha256, artifact.sha256);
  assert.throws(
    () => sourceFingerprint(app, { root, verifyInstalled: true }),
    /differs from this checkout/,
  );
});

test("fingerprint follows imported auth source and ignores output and unrelated churn", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pages-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "apps/pages");
  const write = (file, value) => {
    const absolute = path.join(root, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, value);
  };
  for (const name of ["package.json", "UPSTREAM.md"])
    write("apps/pages/" + name, name.endsWith(".json") ? "{}" : "");
  write("apps/pages/worker.mjs", 'import "@nteract/session"; import "@nteract/local-oidc";');
  // The build writes .output-dist. An import into it has no file to follow
  // before a build, and the fingerprint neither follows nor needs it.
  write("apps/pages/output/worker.ts", 'import "../.output-dist/frame-html.mjs";');
  write("packages/local-oidc/src/index.ts", "export const local = true;");
  write("packages/identity/src/index.ts", 'export * from "./scope-capabilities";');
  write("packages/identity/src/scope-capabilities.ts", "export const scopes = ['reader'];");
  write(
    "packages/session/src/index.ts",
    'export * from "./session-keyring.ts"; export * from "@nteract/identity";',
  );
  write("packages/session/src/session-keyring.ts", "export const kid = 'k1';");
  const original = sourceFingerprint(app, { root });
  assert.equal(sourceFingerprint(app, { root }).sha256, original.sha256);
  for (const output of [
    "dist/app.js",
    ".output-dist/frame-html.mjs",
    "node_modules/fake/index.js",
    "test-results/out.txt",
    "upstream/packages/automerge-repo/src/index.ts",
    ".source-cache/README.md",
    ".cloudflare/state",
    ".env",
    ".dev.vars",
  ])
    write("apps/pages/" + output, "not an input");
  write("unrelated/README.md", "unrelated change");
  assert.equal(sourceFingerprint(app, { root }).sha256, original.sha256);
  write("packages/session/src/session-keyring.ts", "export const kid = 'k2';");
  assert.notEqual(sourceFingerprint(app, { root }).sha256, original.sha256);
  const updated = sourceFingerprint(app, { root }).sha256;
  write("apps/pages/new.mjs", "export const feature = true;");
  assert.notEqual(sourceFingerprint(app, { root }).sha256, updated);
  assert.ok(original.files["packages/identity/src/index.ts"]);
  assert.ok(original.files["packages/identity/src/scope-capabilities.ts"]);
  assert.ok(original.files["packages/session/src/index.ts"]);
  assert.ok(original.files["packages/session/src/session-keyring.ts"]);
});

test("fingerprint follows aliased shared UI primitives and notebook-tokens.css", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pages-ui-fingerprint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "apps/pages");
  const write = (file, value) => {
    const absolute = path.join(root, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, value);
  };
  for (const name of ["package.json", "UPSTREAM.md"])
    write("apps/pages/" + name, name.endsWith(".json") ? "{}" : "");
  write("src/styles/notebook-tokens.css", ":root { --radius: 0.625rem; }");
  write("src/styles/brand-override.css", ":root { --primary: #111; }");
  write(
    "apps/pages/viewer/tailwind.css",
    '@import "../../../src/styles/notebook-tokens.css";\n@import "../../../src/styles/brand-override.css";\n',
  );
  write("src/lib/utils.ts", "export const cn = (...xs) => xs.join(' ');");
  write(
    "src/components/ui/button/index.tsx",
    'import { cn } from "@/lib/utils"; export const Button = () => cn("rounded-md");',
  );
  write("apps/pages/viewer/sample.tsx", 'export { Button } from "@/components/ui/button";');

  const first = sourceFingerprint(app, { root });
  assert.ok(first.files["src/styles/notebook-tokens.css"]);
  assert.ok(first.files["src/styles/brand-override.css"]);
  assert.ok(first.files["src/components/ui/button/index.tsx"]);
  assert.ok(first.files["src/lib/utils.ts"]);

  write(
    "src/components/ui/button/index.tsx",
    'import { cn } from "@/lib/utils"; export const Button = () => cn("rounded-lg");',
  );
  const second = sourceFingerprint(app, { root });
  assert.notEqual(second.sha256, first.sha256);

  write("src/styles/brand-override.css", ":root { --primary: #222; }");
  assert.notEqual(sourceFingerprint(app, { root }).sha256, second.sha256);
});

test("fingerprint covers the source of Sift's generated stylesheet and WASM, not its npm CSV reader", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pages-sift-fingerprint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "apps/pages");
  const write = (file, value) => {
    const absolute = path.join(root, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, value);
  };
  write("apps/pages/package.json", "{}");
  write("apps/pages/UPSTREAM.md", "");
  write("apps/pages/viewer/csv.ts", 'import "@nteract/sift-csv";');
  const inputs = [
    "packages/sift/package.json",
    "packages/sift/scripts/compile-css.mjs",
    "packages/sift/src/table.ts",
    "src/components/ui/popover.tsx",
    "Cargo.lock",
    "Cargo.toml",
    "rust-toolchain.toml",
    "crates/sift-wasm/Cargo.toml",
    "crates/sift-wasm/build.rs",
    "crates/sift-wasm/src/store.rs",
    "crates/nteract-predicate/Cargo.toml",
    "crates/nteract-predicate/src/derive/mod.rs",
  ];
  for (const file of inputs) write(file, "");
  // The binary is build output: hashing it would give one commit two build ids.
  const generated = "packages/sift/public/wasm/sift_wasm_bg.wasm";
  write(generated, "built");
  assert.equal(sourceFingerprint(app, { root }).files["Cargo.lock"], undefined);

  write("apps/pages/worker/sift.ts", 'import "@nteract/sift/wasm";');
  let last = sourceFingerprint(app, { root });
  assert.equal(last.files[generated], undefined);
  for (const file of inputs) {
    write(file, "// changed");
    const next = sourceFingerprint(app, { root });
    assert.notEqual(next.sha256, last.sha256, file);
    last = next;
  }
});

test("every directory Sift's stylesheet takes classes from is in the fingerprint", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const src = path.join(root, "packages/sift/src");
  const sheets = readdirSync(src, { recursive: true }).filter((file) => file.endsWith(".css"));
  const scanned = sheets.flatMap((file) => {
    const sheet = path.join(src, file);
    return [...readFileSync(sheet, "utf8").matchAll(/@source\s+["']([^"']+)["']/g)].map(
      ([, source]) => path.relative(root, path.resolve(path.dirname(sheet), source)),
    );
  });
  assert.ok(scanned.length > 0);
  for (const source of [path.relative(root, src), ...scanned])
    assert.ok(SIFT_INPUTS.includes(source), source);
});

test("the build receipt lists every record storage mode the Worker opens", () => {
  assert.deepEqual([...RECORD_STORAGE_MODES], ["automerge"]);
  assert.deepEqual(PLAIN_STORAGE_FORMATS, ["doc-store-v2-host-actor-prefix"]);
  const source = readFileSync(new URL("./source-fingerprint.mjs", import.meta.url), "utf8");
  assert.match(source, /record_storage: \[\.\.\.RECORD_STORAGE_MODES\]/);
  assert.match(source, /plain_storage_formats: \[\.\.\.PLAIN_STORAGE_FORMATS\]/);
  assert.match(source, /document_formats: documentFormats/);
  const worker = readFileSync(new URL("../worker/page-host.ts", import.meta.url), "utf8");
  assert.match(worker, /!RECORD_STORAGE_MODES\.includes\(metadata\.recordStorage\)/);
});
