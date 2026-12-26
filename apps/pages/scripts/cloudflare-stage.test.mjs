import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { outputStructuralConfig, stageWithConfig, structuralConfig } from "./cloudflare-stage.mjs";
import { workerShape } from "./worker-shape.mjs";
import { STATE_DIRECTORY } from "./local-workerd.mjs";
import { OUTPUT_WORKER, releaseArtifacts, releaseFilesOf } from "./stage-artifacts.mjs";
import { VIEWER_ASSETS, hashedAssetPath } from "./viewer-chunks.mjs";
import {
  LIBRARY_REVISION_FIXTURE,
  libraryCatalogContents,
  libraryCatalogFiles,
  libraryCatalogReceipt,
} from "./fixtures/library-catalog-fixture.mjs";

test("Cloudflare staging separates native modules from browser assets and excludes local secrets/state", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pages-cloudflare-stage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dist = path.join(dir, "dist");
  mkdirSync(path.join(dist, "public"), { recursive: true });
  const chunk = "public/chunks/ABCDEFGH.js";
  const sha256 = (value) => createHash("sha256").update(value).digest("hex");
  const assets = Object.fromEntries(
    VIEWER_ASSETS.map((name) => [hashedAssetPath(name, name), name]),
  );
  mkdirSync(path.join(dist, "public/chunks"));
  mkdirSync(path.join(dist, `public/catalog/${LIBRARY_REVISION_FIXTURE}`), { recursive: true });
  const contents = (file) => assets[file] ?? libraryCatalogContents[file] ?? file;
  for (const file of [...releaseArtifacts, chunk, ...Object.keys(assets), ...libraryCatalogFiles])
    writeFileSync(
      path.join(dist, file),
      file === "build-receipt.json"
        ? JSON.stringify({
            viewer_chunks: { [chunk]: sha256(chunk) },
            viewer_assets: Object.fromEntries(
              Object.entries(assets).map(([path, bytes]) => [path, sha256(bytes)]),
            ),
            library_catalog: libraryCatalogReceipt(),
            files: Object.fromEntries(
              releaseFilesOf([chunk], Object.keys(assets), libraryCatalogFiles).map((file) => [
                file,
                sha256(contents(file)),
              ]),
            ),
          })
        : contents(file),
    );
  writeFileSync(path.join(dist, ".dev.vars"), "secret-that-must-stay-local");
  mkdirSync(path.join(dist, STATE_DIRECTORY), { recursive: true });
  writeFileSync(path.join(dist, STATE_DIRECTORY, "private.sqlite"), "private");
  const destination = path.join(dir, "release");
  const config = JSON.parse(readFileSync(stageWithConfig(dist, destination, structuralConfig())));
  assert.deepEqual(readdirSync(destination).sort(), [
    "build-receipt.json",
    "public",
    "worker",
    "wrangler.json",
  ]);
  assert.deepEqual(readdirSync(path.join(destination, "worker")).sort(), [
    "automerge.wasm",
    "index.js",
    "sift.wasm",
  ]);
  const mermaid = hashedAssetPath("mermaid.js", "mermaid.js");
  assert.equal(readFileSync(path.join(destination, mermaid), "utf8"), "mermaid.js");
  assert.deepEqual(readdirSync(path.join(destination, "public/chunks")), ["ABCDEFGH.js"]);
  assert.equal(config.main, "worker/index.js");
  assert.throws(() => stageWithConfig(dist, destination, structuralConfig()), /must be new/);
});

test("the brand card is a deployment's own variable, never part of the package", () => {
  assert.equal("PAGES_SOCIAL_CARD" in structuralConfig().vars, false);
});

test("the package turns on Worker observability with traces off", () => {
  // STS refuses a trace-enabled binding on a Worker that holds secrets, so the
  // package fixes this rather than leaving it to each deployment.
  assert.deepEqual(structuralConfig().observability, {
    enabled: true,
    traces: { enabled: false },
  });
});

test("the Worker's classes, migrations, schedule and asset handling come from the shared shape", () => {
  const shape = workerShape();
  const config = structuralConfig();
  for (const field of Object.keys(shape).filter((field) => field !== "vars"))
    assert.deepEqual(config[field], shape[field], field);
  assert.deepEqual(config.triggers, { crons: ["5 0 * * *", "35 * * * *"] });
  assert.deepEqual(
    config.durable_objects.bindings.map((binding) => binding.name),
    ["PAGES", "CATALOGS", "PAGE_RECORDS", "PROJECTS", "TABLES"],
  );
  assert.equal(config.vars.NOTEBOOK_CLOUD_OIDC_FLOW, "server");
});

test("the Cloudflare package carries public metadata fetching with its routing boundary", () => {
  // Both settings are part of the release contract, so a deployment that
  // mirrors the package gets them without an opt-in of its own.
  const config = structuralConfig();
  assert.deepEqual(config.compatibility_flags, ["global_fetch_strictly_public"]);
  assert.equal(config.vars.PAGES_OAUTH_METADATA_EGRESS, "public-https");
  // Local workerd does not implement the Cloudflare boundary. Never give its build
  // the assertion just because both runtimes share the Worker shape.
  assert.equal(workerShape().vars.PAGES_OAUTH_METADATA_EGRESS, undefined);
  assert.equal(workerShape().compatibility_flags, undefined);
});

test("the output Worker's structural config names no deployment and matches the hand deploy file", () => {
  const config = outputStructuralConfig();
  assert.deepEqual(Object.keys(config), ["main", "no_bundle", "compatibility_date"]);
  assert.equal(config.main, "worker.js");
  assert.equal(config.no_bundle, true);
  // wrangler.output.toml deploys the same bundled module by hand, so it must
  // agree on every structural field; main is the module's path in a build.
  const toml = readFileSync(new URL("../wrangler.output.toml", import.meta.url), "utf8");
  const value = (key) => toml.match(new RegExp(`^${key} = (.+)$`, "m"))?.[1];
  assert.equal(value("main"), JSON.stringify(`dist/${OUTPUT_WORKER}`));
  assert.equal(OUTPUT_WORKER, `output/${config.main}`);
  assert.equal(value("no_bundle"), String(config.no_bundle));
  assert.equal(value("compatibility_date"), JSON.stringify(config.compatibility_date));
  assert.equal(value("compatibility_flags"), undefined);
});
