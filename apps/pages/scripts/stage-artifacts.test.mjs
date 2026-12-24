import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { releaseArtifacts, releaseFilesOf, stageArtifacts } from "./stage-artifacts.mjs";
import { VIEWER_ASSETS, hashedAssetPath } from "./viewer-chunks.mjs";
import {
  LIBRARY_REVISION_FIXTURE,
  libraryCatalogContents,
  libraryCatalogFiles,
  libraryCatalogReceipt,
} from "./fixtures/library-catalog-fixture.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const chunk = "public/chunks/ABCDEFGH.js";

/** A built dist whose receipt certifies every release file. `edit` adjusts
 * the receipt's `files` before it is written, and `editReceipt` the whole
 * receipt. */
function bundle(t, edit = (files) => files, editReceipt = (receipt) => receipt) {
  const root = mkdtempSync(path.join(tmpdir(), "pages-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, "dist");
  const assets = Object.fromEntries(
    VIEWER_ASSETS.map((name) => [hashedAssetPath(name, "asset:" + name), "asset:" + name]),
  );
  const contents = (file) => assets[file] ?? libraryCatalogContents[file] ?? "artifact:" + file;
  const write = (file, value) => {
    mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
    writeFileSync(path.join(dist, file), value);
  };
  const files = Object.fromEntries(
    releaseFilesOf([chunk], Object.keys(assets), libraryCatalogFiles).map((file) => [
      file,
      sha256(contents(file)),
    ]),
  );
  for (const file of Object.keys(files)) write(file, contents(file));
  const receipt = {
    viewer_chunks: { [chunk]: files[chunk] },
    viewer_assets: Object.fromEntries(Object.keys(assets).map((file) => [file, files[file]])),
    library_catalog: libraryCatalogReceipt(),
    files: edit({ ...files }),
  };
  write("build-receipt.json", JSON.stringify(editReceipt(receipt)));
  return { root, dist, files, write, contents };
}

test("the receipt's files include each library catalog file", () => {
  const listed = releaseFilesOf([chunk], [], libraryCatalogFiles);
  for (const file of libraryCatalogFiles) assert.ok(listed.includes(file), file);
});

test("staging copies the library catalog under its revision", (t) => {
  const { root, dist, contents } = bundle(t);
  const destination = path.join(root, "release");
  stageArtifacts(dist, destination);
  for (const file of libraryCatalogFiles)
    assert.equal(readFileSync(path.join(destination, file), "utf8"), contents(file));
});

for (const [name, change, message] of [
  [
    "a receipt with no library catalog",
    (t, b) => b(t, undefined, ({ library_catalog: _library_catalog, ...receipt }) => receipt),
    /must list the library catalog's files/,
  ],
  [
    "a revision that is not its manifest's sha256",
    (t, b) =>
      b(t, undefined, (receipt) => ({
        ...receipt,
        library_catalog: { ...receipt.library_catalog, revision: "f".repeat(64) },
      })),
    /must list the library catalog's files/,
  ],
  [
    "a second revision in public/catalog",
    (t, b) => {
      const built = b(t);
      built.write(`public/catalog/${"e".repeat(64)}/manifest.json`, "{}");
      return built;
    },
    /holds a revision the build receipt does not certify/,
  ],
  [
    "an extra file beside the catalog",
    (t, b) => {
      const built = b(t);
      built.write(`public/catalog/${LIBRARY_REVISION_FIXTURE}/extra.js`, "export {}");
      return built;
    },
    /public\/catalog differs from the library catalog/,
  ],
  [
    "a missing catalog file",
    (t, b) => {
      const built = b(t);
      rmSync(path.join(built.dist, `public/catalog/${LIBRARY_REVISION_FIXTURE}/shout.js`));
      return built;
    },
    /public\/catalog differs from the library catalog/,
  ],
  [
    "a catalog file changed since the build",
    (t, b) => {
      const built = b(t);
      built.write(`public/catalog/${LIBRARY_REVISION_FIXTURE}/shout.js`, "export {}");
      return built;
    },
    /Library file changed since the build/,
  ],
])
  test(`staging refuses ${name}`, (t) => {
    const { root, dist } = change(t, bundle);
    assert.throws(() => stageArtifacts(dist, path.join(root, "release")), message);
    assert.equal(existsSync(path.join(root, "release")), false);
  });

test("the receipt's files cover every release file but the receipt itself", () => {
  const listed = releaseFilesOf([chunk], ["public/app-ABCDEFGH.js"]);
  assert.ok(!listed.includes("build-receipt.json"));
  for (const file of releaseArtifacts.filter((name) => name !== "build-receipt.json"))
    assert.ok(listed.includes(file), file);
  assert.ok(listed.includes(chunk));
  assert.ok(listed.includes("public/app-ABCDEFGH.js"));
});

test("staging copies exactly the certified files and the receipt", (t) => {
  const { root, dist, files, contents } = bundle(t);
  const destination = path.join(root, "release");
  stageArtifacts(dist, destination);
  for (const file of Object.keys(files))
    assert.equal(readFileSync(path.join(destination, file), "utf8"), contents(file));
  assert.equal(
    readFileSync(path.join(destination, "build-receipt.json"), "utf8"),
    readFileSync(path.join(dist, "build-receipt.json"), "utf8"),
  );
});

// index.js, the Worker's WASM, wrangler.json and the shell's unhashed files
// carry no digest in their names, so only the receipt's `files` catches a change.
for (const file of [
  "index.js",
  "automerge.wasm",
  "sift.wasm",
  "wrangler.json",
  "public/index.html",
  "public/_headers",
])
  test(`staging refuses a tampered ${file}`, (t) => {
    const { root, dist, write } = bundle(t);
    write(file, "tampered");
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "release")),
      new RegExp(`Release file changed since the build: ${file.replace(".", "[.]")}$`),
    );
    assert.equal(existsSync(path.join(root, "release")), false);
  });

test("staging refuses a receipt without files", (t) => {
  for (const files of [undefined, {}, [], { "index.js": "not-a-digest" }]) {
    const { root, dist } = bundle(t, () => files);
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "release")),
      /must list the release files with their sha256/,
      JSON.stringify(files),
    );
    assert.equal(existsSync(path.join(root, "release")), false);
  }
});

test("staging refuses a receipt that lists an extra file", (t) => {
  for (const extra of [
    "unreviewed-worker.js",
    ".dev.vars",
    "public/extra.js",
    "build-receipt.json",
  ]) {
    const { root, dist, write } = bundle(t, (files) => ({
      ...files,
      [extra]: sha256("DO NOT SHIP"),
    }));
    write(extra === "build-receipt.json" ? "unused" : extra, "DO NOT SHIP");
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "release")),
      /files differ from the release allowlist/,
      extra,
    );
    assert.equal(existsSync(path.join(root, "release")), false);
  }
});

test("staging refuses a receipt that leaves a release file out", (t) => {
  for (const missing of ["index.js", "public/connect.js", "public/connect.css", chunk]) {
    const { root, dist } = bundle(t, ({ [missing]: _, ...files }) => files);
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "release")),
      /files differ from the release allowlist/,
      missing,
    );
    assert.equal(existsSync(path.join(root, "release")), false);
  }
});

test("staging refuses a missing release file", (t) => {
  const { root, dist } = bundle(t);
  rmSync(path.join(dist, "automerge.wasm"));
  assert.throws(() => stageArtifacts(dist, path.join(root, "release")), /automerge[.]wasm/);
  assert.equal(existsSync(path.join(root, "release")), false);
});

test("staging refuses a viewer digest that disagrees with files", (t) => {
  const { root, dist } = bundle(t, (files) => ({ ...files, [chunk]: sha256("other") }));
  assert.throws(
    () => stageArtifacts(dist, path.join(root, "release")),
    /lists two digests for public[/]chunks[/]ABCDEFGH[.]js/,
  );
});

test("release staging copies only built artifacts, never development credentials/state", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pages-artifacts-"));
  const dist = path.join(root, "dist"),
    destination = path.join(root, "release");
  function write(relative, value) {
    const file = path.join(dist, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
  function files(directory, prefix = "") {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? files(path.join(directory, entry.name), prefix + entry.name + "/")
        : [prefix + entry.name],
    );
  }
  const chunks = ["public/chunks/ABCDEFGH.js", "public/chunks/IJKLMN23.js"];
  const certified = Object.fromEntries(chunks.map((file) => [file, sha256("artifact:" + file)]));
  // Each shell asset's name carries the hash of its bytes.
  const assetBytes = Object.fromEntries(
    VIEWER_ASSETS.map((name) => [hashedAssetPath(name, "asset:" + name), "asset:" + name]),
  );
  const assets = Object.keys(assetBytes);
  const certifiedAssets = Object.fromEntries(
    Object.entries(assetBytes).map(([file, bytes]) => [file, sha256(bytes)]),
  );
  const contents = (artifact) =>
    artifact === "build-receipt.json"
      ? receipt
      : (assetBytes[artifact] ?? libraryCatalogContents[artifact] ?? "artifact:" + artifact);
  const releaseFiles = Object.fromEntries(
    releaseFilesOf(chunks, assets, libraryCatalogFiles).map((file) => [
      file,
      sha256(contents(file)),
    ]),
  );
  const receipt = JSON.stringify({
    viewer_chunks: certified,
    viewer_assets: certifiedAssets,
    library_catalog: libraryCatalogReceipt(),
    files: releaseFiles,
  });
  const hashed = [...chunks, ...assets, ...libraryCatalogFiles];
  const theme = assets.find((file) => file.startsWith("public/theme-"));
  try {
    for (const artifact of [...releaseArtifacts, ...hashed]) write(artifact, contents(artifact));
    for (const secret of [
      ".dev.vars",
      ".env",
      ".cloudflare/state/workerd/v1/d1/account.sqlite",
      "node_modules/extra.js",
      "public/.env",
      "unreviewed-worker.js",
    ])
      write(secret, "DO NOT SHIP");
    stageArtifacts(dist, destination);
    assert.deepEqual(files(destination).sort(), [...releaseArtifacts, ...hashed].sort());
    for (const artifact of [...releaseArtifacts, ...hashed])
      assert.equal(readFileSync(path.join(destination, artifact), "utf8"), contents(artifact));
    // public/chunks must match the receipt exactly: a stale chunk from an
    // earlier build, a missing chunk, or a receipt without the list all fail.
    write("public/chunks/STALE234.js", "artifact:stale");
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "stale-chunk")),
      /differs from the viewer chunks/,
    );
    rmSync(path.join(dist, "public/chunks/STALE234.js"));
    rmSync(path.join(dist, chunks[1]));
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "missing-chunk")),
      /differs from the viewer chunks/,
    );
    write(chunks[1], contents(chunks[1]));
    // A listed chunk whose bytes changed after the build keeps its name, so
    // only its digest gives it away. Nothing is staged.
    write(chunks[0], "artifact:tampered");
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "tampered-chunk")),
      /Viewer chunk changed since the build: public[/]chunks[/]ABCDEFGH[.]js/,
    );
    assert.throws(() => readdirSync(path.join(root, "tampered-chunk")));
    write(chunks[0], contents(chunks[0]));
    for (const listed of [
      undefined,
      {},
      chunks,
      { "public/chunks/../index.js": certified[chunks[0]] },
      { "public/app.js": certified[chunks[0]] },
      { ...certified, [chunks[1]]: "not-a-digest" },
      { ...certified, [chunks[1]]: certified[chunks[1]].toUpperCase() },
    ]) {
      write(
        "build-receipt.json",
        JSON.stringify({ viewer_chunks: listed, viewer_assets: certifiedAssets }),
      );
      assert.throws(
        () => stageArtifacts(dist, path.join(root, "unlisted-chunks")),
        /must list the viewer chunks with their sha256/,
      );
    }
    assert.throws(() => readdirSync(path.join(root, "stale-chunk")));
    assert.throws(() => readdirSync(path.join(root, "unlisted-chunks")));
    // The shell assets follow the same rules, and each name must carry the
    // hash of the digest it is listed with.
    const { [theme]: themeDigest, ...withoutTheme } = certifiedAssets;
    const otherTheme = hashedAssetPath("theme.js", "other theme");
    for (const listed of [
      undefined,
      {},
      assets,
      withoutTheme,
      { ...withoutTheme, [otherTheme]: themeDigest },
      { ...certifiedAssets, "public/app-ABCDEFGH.js": certifiedAssets[assets[0]] },
      { ...certifiedAssets, "public/theme.js": themeDigest },
      { ...certifiedAssets, [theme]: themeDigest.toUpperCase() },
    ]) {
      write(
        "build-receipt.json",
        JSON.stringify({ viewer_chunks: certified, viewer_assets: listed }),
      );
      assert.throws(
        () => stageArtifacts(dist, path.join(root, "unlisted-assets")),
        /must list the viewer assets with their sha256/,
        JSON.stringify(listed),
      );
    }
    assert.throws(() => readdirSync(path.join(root, "unlisted-assets")));
    write("build-receipt.json", receipt);
    write(otherTheme, "other theme");
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "stale-asset")),
      /public differs from the viewer assets/,
    );
    rmSync(path.join(dist, otherTheme));
    rmSync(path.join(dist, theme));
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "missing-theme")),
      /public differs from the viewer assets/,
    );
    assert.throws(() => readdirSync(path.join(root, "missing-theme")));
    write(theme, "asset:tampered");
    assert.throws(
      () => stageArtifacts(dist, path.join(root, "tampered-theme")),
      /Viewer asset changed since the build: public[/]theme-[A-Z2-7]{8}[.]js/,
    );
    assert.throws(() => readdirSync(path.join(root, "tampered-theme")));
    write(theme, contents(theme));
    rmSync(path.join(dist, "public/connect.js"));
    assert.throws(() => stageArtifacts(dist, path.join(root, "missing-connect")), /connect[.]js/);
    assert.throws(() => readdirSync(path.join(root, "missing-connect")));
    write("public/connect.js", contents("public/connect.js"));
    rmSync(path.join(dist, "index.js"));
    symlinkSync(path.join(dist, ".dev.vars"), path.join(dist, "index.js"));
    assert.throws(() => stageArtifacts(dist, path.join(root, "rejected")), /regular file/);
    assert.throws(() => readdirSync(path.join(root, "rejected")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
