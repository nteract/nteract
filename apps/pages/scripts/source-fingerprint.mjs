// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { viewComponents } from "../shared/widget-imports.ts";
import { RECORD_STORAGE_MODES, PLAIN_STORAGE_FORMATS } from "../shared/record-storage.ts";
import { OUTPUT_FRAME_PATH, OUTPUT_FRAME_PATHS } from "../shared/output-frame-paths.ts";

// Directories that are never source: build output, installs, test output,
// and `upstream` and `.source-cache`, which a checkout set up before Pages
// joined the workspace still holds.
const excluded = new Set([
  ".output-dist",
  ".wrangler",
  "dist",
  "node_modules",
  "upstream",
  ".source-cache",
  "test-results",
  "playwright-report",
  ".cloudflare",
  ".git",
]);
/** @param {string | Uint8Array} bytes */
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** @param {string} app */
const repository = (app) =>
  execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: app, encoding: "utf8" }).trim();

// What Sift's two generated files come from: its stylesheet
// (packages/sift/scripts/compile-css.mjs scans these directories for classes)
// and its WASM (SIFT_WASM_INPUTS in crates/xtask/src/main.rs, plus the
// toolchain). Both are built, not committed, so the source stands in for them.
export const SIFT_INPUTS = [
  "packages/sift/package.json",
  "packages/sift/scripts/compile-css.mjs",
  "packages/sift/src",
  "src/components/ui",
  "Cargo.lock",
  "Cargo.toml",
  "rust-toolchain.toml",
  "crates/sift-wasm/Cargo.toml",
  "crates/sift-wasm/build.rs",
  "crates/sift-wasm/src",
  "crates/nteract-predicate/Cargo.toml",
  "crates/nteract-predicate/src",
];
const CSS_IMPORT = /@import\s+(?:url\(\s*)?["'](\.[^"']+)["']/g;

/** Hash only the Pages app, the workspace manifests, and imported local source.
 * @param {string} app
 */
export function sourceFingerprint(app, { root = repository(app), verifyInstalled = false } = {}) {
  // Importing this module needs no build dependencies. Taking a fingerprint
  // needs TypeScript, resolved from this trusted checkout.
  /** @type {typeof import("typescript")} */
  const ts = createRequire(import.meta.url)("typescript");
  app = path.resolve(app);
  root = path.resolve(root);
  /** @type {Set<string>} */
  const inputs = new Set();
  let outputPackageVerified = false;
  let siftAdded = false;
  /** @param {string} file */
  const generated = (file) => {
    const relative = path.relative(app, file);
    return (
      !relative.startsWith("..") &&
      !path.isAbsolute(relative) &&
      relative.split(path.sep).some((segment) => excluded.has(segment))
    );
  };
  /** @param {string} file */
  function add(file) {
    file = path.resolve(file);
    const relative = path.relative(root, file);
    if (relative.startsWith("../") || path.isAbsolute(relative))
      throw new Error("Source input escapes repository");
    if (!lstatSync(file).isFile())
      throw new Error("Source input must be a regular file: " + relative);
    if (inputs.has(file)) return;
    inputs.add(file);
    if (file.endsWith(".css")) {
      for (const match of readFileSync(file, "utf8").matchAll(CSS_IMPORT)) {
        const target = path.resolve(path.dirname(file), match[1]);
        if (!existsSync(target) || !lstatSync(target).isFile())
          throw new Error(
            "Unresolved CSS import: " + match[1] + " in " + path.relative(root, file),
          );
        add(target);
      }
      return;
    }
    if (!/\.[cm]?[jt]sx?$/.test(file)) return;
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    /** @param {import("typescript").Node} node */
    function visit(node) {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined;
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const name = specifier.text;
        if (!siftAdded && /^@nteract\/sift(?:\/|$)/.test(name)) {
          siftAdded = true;
          for (const input of SIFT_INPUTS) {
            const source = path.join(root, input);
            if (lstatSync(source).isDirectory()) walk(source);
            else add(source);
          }
        }
        let base = name.startsWith(".")
          ? path.resolve(path.dirname(file), name)
          : name === "@nteract/output-frame"
            ? path.join(root, "packages/output-frame/src/host.ts")
            : name.startsWith("@nteract/output-frame/")
              ? path.join(root, "packages/output-frame/src", name.slice(22))
              : name === "@nteract/local-oidc"
                ? path.join(root, "packages/local-oidc/src/index.ts")
                : name === "@nteract/identity"
                  ? path.join(root, "packages/identity/src/index.ts")
                  : name === "@nteract/session"
                    ? path.join(root, "packages/session/src/index.ts")
                    : name === "@nteract/sharing-panel"
                      ? path.join(root, "packages/sharing-panel/src/index.ts")
                      : name === "@nteract/mermaid-renderer"
                        ? path.join(root, "packages/mermaid-renderer/src/index.ts")
                        : name.startsWith("@/components/ui/")
                          ? path.join(root, "src/components/ui", name.slice(16))
                          : name === "@/lib/utils"
                            ? path.join(root, "src/lib/utils.ts")
                            : undefined;
        // An import into a generated directory, such as the frame runtime in
        // .output-dist, is not source: the files that generate it are.
        if (base && generated(base)) base = undefined;
        if (base) {
          const resolved = [
            base,
            ...[".ts", ".tsx", ".mjs", ".js", ".jsx"].map((ext) => base + ext),
            ...[".ts", ".tsx", ".mjs", ".js", ".jsx"].map((ext) => path.join(base, `index${ext}`)),
          ].find((candidate) => existsSync(candidate) && lstatSync(candidate).isFile());
          if (!resolved)
            throw new Error(
              "Unresolved source import: " + name + " in " + path.relative(root, file),
            );
          add(resolved);
          if (name.startsWith("@nteract/output-frame")) {
            const packageRoot = path.join(root, "packages/output-frame");
            // Always hash package source, including runtime and CSS. Only builds
            // need its installed copy; artifact preparation has no dependencies.
            if (!outputPackageVerified) {
              outputPackageVerified = true;
              const installed = verifyInstalled
                ? path.join(app, "node_modules", "@nteract", "output-frame")
                : null;
              if (installed && !existsSync(path.join(installed, "package.json")))
                throw new Error(
                  "Cannot find module '@nteract/output-frame'. Run pnpm install from the repository root.",
                );
              const files = [
                "package.json",
                ...readdirSync(path.join(packageRoot, "src")).map((entry) => `src/${entry}`),
              ];
              for (const entry of files) {
                const source = path.join(packageRoot, entry);
                const copy = installed && path.join(installed, entry);
                if (copy && (!existsSync(copy) || !readFileSync(source).equals(readFileSync(copy))))
                  throw new Error(
                    "Installed @nteract/output-frame differs from this checkout. Run pnpm install from the repository root to refresh it.",
                  );
                add(source);
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  /** @param {string} directory */
  function walk(directory) {
    for (const name of readdirSync(directory).sort()) {
      if (
        excluded.has(name) ||
        name === ".DS_Store" ||
        name.startsWith(".env") ||
        name.startsWith(".dev.vars")
      )
        continue;
      const file = path.join(directory, name),
        stat = lstatSync(file);
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile()) add(file);
      else throw new Error("Symlink/special file in source inputs: " + file);
    }
  }
  walk(app);
  // The walk covers these. Naming them fails the fingerprint when one is missing.
  for (const name of ["package.json", "UPSTREAM.md"]) add(path.join(app, name));
  for (const name of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "scripts/licenses/katex-fonts.txt",
    "src/styles/notebook-tokens.css",
    ...Object.keys(viewComponents).map((id) => "src/" + id.slice(2) + ".tsx"),
  ])
    if (existsSync(path.join(root, name))) add(path.join(root, name));
  const files = Object.fromEntries(
    [...inputs]
      .map((file) => [
        path.relative(root, file).split(path.sep).join("/"),
        sha256(readFileSync(file)),
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return { algorithm: "sha256-paths-and-content-v1", sha256: sha256(JSON.stringify(files)), files };
}

/**
 * @typedef {object} BuildReceiptOptions
 * @property {string} [expectedFingerprint]
 * @property {string[]} [viewerChunks]
 * @property {string[]} [viewerAssets]
 * @property {string[]} [releaseFiles]
 * @property {{ revision?: string; files: string[] }} [libraryCatalog]
 * @property {string[]} [outputFiles]
 * @property {string} [outputFrameBootstrapSha256]
 * @property {ReturnType<typeof import("../model/document-types.ts").formatsByType>} [documentFormats]
 */

/** `viewerChunks` lists the viewer's hashed chunk files and `viewerAssets` its
 * hashed shell assets (paths in dist). The receipt maps each to the sha256 of
 * its bytes as built; staging copies exactly these files and only when their
 * bytes still match. `releaseFiles` lists every file the release carries
 * except build-receipt.json (see stage-artifacts.mjs `releaseFilesOf`); the
 * receipt's `files` maps each to its sha256, so a staged bundle can be
 * checked file by file without the source tree. `outputFiles` lists the
 * output Worker's files (stage-artifacts.mjs `OUTPUT_WORKER`), certified apart
 * from `files` because only the release package carries them.
 * @param {string} app
 * @param {BuildReceiptOptions} [options]
 */
export function writeBuildReceipt(
  app,
  {
    expectedFingerprint,
    viewerChunks = [],
    viewerAssets = [],
    releaseFiles = [],
    libraryCatalog = { revision: undefined, files: [] },
    outputFiles = [],
    outputFrameBootstrapSha256,
    documentFormats,
  } = {},
) {
  const root = repository(app);
  const fingerprint = sourceFingerprint(app, { root, verifyInstalled: true });
  if (expectedFingerprint && expectedFingerprint !== fingerprint.sha256)
    throw new Error("Source changed during the build; rebuild before validating");
  /** @param {string[]} files */
  const certify = (files) =>
    Object.fromEntries(
      [...files].sort().map((file) => [file, sha256(readFileSync(path.join(app, "dist", file)))]),
    );
  const receipt = {
    schema: 1,
    built_at: new Date().toISOString(),
    source_sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    source_dirty: Boolean(
      execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
    ),
    // Matches the X-Pages-Build header and /health `build` of this bundle.
    build_id: fingerprint.sha256.slice(0, 12),
    // The Page record storage modes this build's Worker opens. A deployment
    // compares them with the modes its Pages are stored in.
    record_storage: [...RECORD_STORAGE_MODES],
    plain_storage_formats: [...PLAIN_STORAGE_FORMATS],
    // The formats of each document type this build reads, by type. A build
    // that does not read a deployment's document formats cannot open them.
    document_formats: documentFormats,
    viewer_chunks: certify(viewerChunks),
    viewer_assets: certify(viewerAssets),
    // The view library catalog this build serves (scripts/library-catalog.mjs):
    // its revision and each of its files under public/catalog/<revision>/.
    // `files` lists them too.
    library_catalog: { revision: libraryCatalog.revision, files: certify(libraryCatalog.files) },
    files: certify(releaseFiles),
    // The frame paths this build's output Worker serves, and its bundled
    // module. The release package ships that module as output/worker.js.
    output_frame_paths: [...OUTPUT_FRAME_PATHS],
    // The frame path this build's viewer mounts, and the sha256 of the
    // bootstrap script it expects there. A deployment compares the script its
    // output host serves with it before switching.
    output_frame_path: OUTPUT_FRAME_PATH,
    output_frame_bootstrap_sha256: outputFrameBootstrapSha256,
    output_files: certify(outputFiles),
    fingerprint,
  };
  writeFileSync(path.join(app, "dist/build-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
  return receipt;
}
