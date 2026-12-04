// @ts-check
// The Cloudflare side of the release package (release-package.mjs): the
// structural Wrangler configuration of the Pages Worker and the output Worker,
// the binding names the Worker expects, and the staged worker/ and public/
// layout the archive holds. What a deployment decides (its name, account,
// address, databases, bucket and other plain variables) lives in the operator's
// own Wrangler file, and its secrets in the Worker's secret store. Nothing here
// creates a resource or deploys.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, outputWorkerFor, readBuildReceipt, stageArtifacts } from "./stage-artifacts.mjs";
import { sourceFingerprint } from "./source-fingerprint.mjs";
import { AUTH_D1, USAGE_D1 } from "./d1-databases.mjs";
import { workerShape } from "./worker-shape.mjs";
import { WORKER_MODULES } from "./worker-modules.mjs";

const R2_BINDING = "PAGES_ASSETS";

/** Cloudflare's public Internet fetch boundary travels with the code. The
 * release package requires these settings, so consumers validate them before
 * deploying a new pin. Do not put these in workerShape(): celld does not
 * implement Cloudflare's routing flag. */
function cloudflareShape() {
  const shape = workerShape();
  return {
    ...shape,
    compatibility_flags: ["global_fetch_strictly_public"],
    vars: { ...shape.vars, PAGES_OAUTH_METADATA_EGRESS: "public-https" },
  };
}

/** The Pages Worker's Wrangler fields that no deployment decides: the fields
 * the Worker's code and this build fix, with no name, account, address,
 * database, bucket or variable of a deployment in it. The release package
 * (release-package.mjs) ships exactly this object as its wrangler.json.
 *
 * Structural: main, no_bundle, compatibility_date, compatibility_flags, assets,
 * durable_objects, migrations, triggers, preview_urls, observability, and the
 * shape vars, NOTEBOOK_CLOUD_OIDC_FLOW and PAGES_OAUTH_METADATA_EGRESS. The
 * operator's own Wrangler file mirrors these and supplies the rest: name,
 * account_id, workers_dev, routes, d1_databases, r2_buckets and every other
 * var. */
export function structuralConfig() {
  const shape = cloudflareShape();
  return {
    main: "worker/index.js",
    ...shape,
    preview_urls: false,
    observability: { enabled: true, traces: { enabled: false } },
    vars: { ...shape.vars },
  };
}

/** The output Worker's counterpart to structuralConfig: the fields its code
 * fixes. The release package ships it as output/wrangler.json beside
 * output/worker.js, a self-contained module that needs no bundling, no
 * compatibility flag, no binding and no variable. A deployment's own Wrangler
 * file supplies the name and the route of the separate output origin.
 *
 * wrangler.output.toml deploys the same module by hand; keep its
 * compatibility_date equal to this one (release-package.test.mjs checks). */
export function outputStructuralConfig() {
  return { main: "worker.js", no_bundle: true, compatibility_date: "2026-11-15" };
}

/** Write the output Worker this build's receipt certifies, and its structural
 * config, under `destination`/output.
 * @param {string} dist
 * @param {string} destination
 */
export function stageOutputWorker(dist, destination) {
  const { bytes } = outputWorkerFor(dist);
  mkdirSync(path.join(destination, "output"));
  writeFileSync(path.join(destination, "output/worker.js"), bytes);
  writeFileSync(
    path.join(destination, "output/wrangler.json"),
    JSON.stringify(outputStructuralConfig(), null, 2) + "\n",
  );
}

/** Binding names the Worker expects a deployment to supply, by kind. The code
 * fixes the names; the operator's own Wrangler file binds each one to its
 * database id or bucket name. */
export function expectedBindings() {
  return { d1: [AUTH_D1.binding, USAGE_D1.binding], r2: [R2_BINDING] };
}

/** Stage the Worker/assets layout and write `config` as wrangler.json.
 * @param {string} dist
 * @param {string} destination
 * @param {Record<string, unknown>} config
 */
export function stageWithConfig(dist, destination, config) {
  stageArtifacts(dist, destination);
  mkdirSync(path.join(destination, "worker"));
  for (const file of ["index.js", ...WORKER_MODULES])
    renameSync(path.join(destination, file), path.join(destination, "worker", file));
  // Keeping the assets outside the entrypoint directory prevents Wrangler from
  // attaching the browser WASM copies as duplicate Worker modules.
  writeFileSync(path.join(destination, "wrangler.json"), JSON.stringify(config, null, 2) + "\n");
  return path.join(destination, "wrangler.json");
}

/** The dist directory of a clean, committed checkout whose build receipt
 * matches HEAD and the source on disk; throws otherwise. */
export function cleanBuildDist() {
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  /** @param {...string} args */
  const git = (...args) => execFileSync("git", args, { cwd: app, encoding: "utf8" }).trim();
  if (git("status", "--porcelain")) throw Error("Commit the reviewed source before staging");
  const dist = path.join(app, "dist");
  const receipt = readBuildReceipt(dist);
  if (
    receipt.source_dirty ||
    receipt.source_sha !== git("rev-parse", "HEAD") ||
    !isRecord(receipt.fingerprint) ||
    receipt.fingerprint.sha256 !== sourceFingerprint(app).sha256
  )
    throw Error("Rebuild the clean committed source before staging");
  return dist;
}
