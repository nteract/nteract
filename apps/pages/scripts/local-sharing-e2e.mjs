// One bounded, headless local OIDC + celld + browser + MCP sharing qualification.
// No pre-existing server, provider account, credentials, or persistent dev state.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { celldCborPlugin } from "./celld-cbor.mjs";
import { CELLD_RELEASE, parseRuntimeVersion } from "./deployment/profiles.mjs";
import { fixtureWhoamiUrl, generateFixtureKeys } from "./fixtures/local-api-keys.mjs";
import { startLocalOutputFrame } from "./local-output-frame.mjs";
import { digestHash, publicShellAssetDefine, viewerAsset } from "./viewer-chunks.mjs";
import { WORKER_MODULES, workerWasmPlugin } from "./worker-modules.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.resolve(
  process.env.PAGES_E2E_OUTPUT || path.join(app, "test-results", `sharing-${Date.now()}`),
);
const domainView = process.argv.includes("--domain-view");
const images = process.argv.includes("--images");
const datasets = process.argv.includes("--datasets");
const views = process.argv.includes("--views");
const viewsLayout = process.argv.includes("--views-layout");
const viewsStored = process.argv.includes("--views-stored");
const sourcesPanel = process.argv.includes("--sources-panel");
const mcpImages = process.argv.includes("--mcp-images");
const taskLists = process.argv.includes("--task-lists");
const admission = process.argv.includes("--admission");
const buildUpdate = process.argv.includes("--build-update");
const trash = process.argv.includes("--trash");
const unopened = process.argv.includes("--unopened");
const projects = process.argv.includes("--projects");
const revocation = process.argv.includes("--revocation");
const coldOpen = process.argv.includes("--cold-open");
const commenter = process.argv.includes("--commenter");
const contentActivity = process.argv.includes("--content-activity");
const search = process.argv.includes("--search");
const cards = process.argv.includes("--cards");
const cardImages = process.argv.includes("--card-images");
const listingBench = process.argv.includes("--listing-bench");
const homeBoot = process.argv.includes("--home-boot");
const libraryLcp = process.argv.includes("--library-lcp");
if (
  [
    domainView,
    images,
    datasets,
    views,
    viewsLayout,
    viewsStored,
    sourcesPanel,
    mcpImages,
    taskLists,
    admission,
    buildUpdate,
    trash,
    unopened,
    projects,
    revocation,
    coldOpen,
    commenter,
    contentActivity,
    search,
    cards,
    cardImages,
    listingBench,
    homeBoot,
    libraryLcp,
  ].filter(Boolean).length > 1
)
  throw new Error(
    "Choose one qualification: --sources-panel, --domain-view, --images, --datasets, --views, --views-layout, --views-stored, --mcp-images, --task-lists, --admission, --build-update, --trash, --unopened, --projects, --revocation, --cold-open, --commenter, --content-activity, --search, --cards, --card-images, --listing-bench, --home-boot or --library-lcp",
  );
const children = new Set();
let canceled = false;
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await new Promise((resolve) => child.once("exit", resolve));
  } finally {
    clearTimeout(timeout);
  }
}
const abort = () => {
  canceled = true;
  for (const child of children) child.kill("SIGTERM");
};
process.once("SIGINT", abort);
process.once("SIGTERM", abort);
function start(command, args, options = {}) {
  if (canceled) throw new Error("E2E interrupted");
  const child = spawn(command, args, {
    cwd: app,
    stdio: "inherit",
    ...options,
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
async function run(command, args, options, onMessage) {
  const child = start(command, args, options);
  if (onMessage) child.on("message", (message) => onMessage(message, child));
  // The cold-open benchmark runs throttled page loads back to back, and the
  // listing benchmark restarts celld between samples.
  const timeout = setTimeout(
    () => {
      void stop(child);
    },
    coldOpen || listingBench || libraryLcp ? 1_800_000 : 180000,
  );
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        signal ? reject(new Error(`${command} stopped: ${signal}`)) : resolve(code),
      );
    });
  } finally {
    clearTimeout(timeout);
  }
  if (code !== 0) throw new Error(`${command} failed (${code})`);
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function portFree(port) {
  const server = createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    return true;
  } catch {
    return false;
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}
await mkdir(output, { recursive: true });
const scratch = await mkdtemp(path.join(tmpdir(), "pages-sharing-e2e-"));
let host, log, outputFrame;
try {
  if (!process.argv.includes("--skip-build")) await run(process.execPath, ["scripts/build.mjs"]);
  const port = await freePort(),
    origin = `http://localhost:${port}`;
  outputFrame = await startLocalOutputFrame(origin);
  // The MCP image smoke serves synthetic downloads from this loopback port. The
  // fixture Worker forwards them there with this run's fixture identity.
  const imageSource = mcpImages
    ? { port: await freePort(), identity: randomBytes(16).toString("hex") }
    : null;
  const runtime = path.join(scratch, "runtime");
  await mkdir(runtime);
  // Whitelist build outputs. Never copy .dev.vars, .celld, or a deployable receipt.
  for (const name of ["public", ...WORKER_MODULES, "wrangler.json"])
    await cp(path.join(app, "dist", name), path.join(runtime, name), {
      recursive: true,
    });
  const { keys, responses } = generateFixtureKeys();
  const keyFile = path.join(scratch, "fixture-keys.json");
  await writeFile(keyFile, JSON.stringify(keys), { mode: 0o600 });
  // The fixture Worker advertises the same build id the viewer bundle embeds.
  // It also records the library catalog the staged public/ carries.
  let buildId, libraryRevision;
  try {
    const receipt = JSON.parse(await readFile(path.join(app, "dist/build-receipt.json"), "utf8"));
    buildId = receipt.build_id;
    libraryRevision = receipt.library_catalog?.revision;
  } catch {
    if (buildUpdate) throw new Error("--build-update needs dist/build-receipt.json; build first");
  }
  const workerBuild = {
    entryPoints: [
      path.join(
        app,
        "scripts/fixtures",
        mcpImages
          ? "local-mcp-image-worker.mjs"
          : domainView
            ? "local-domain-sharing-worker.mjs"
            : unopened
              ? "local-unopened-worker.mjs"
              : "local-sharing-worker.mjs",
      ),
    ],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd"],
    tsconfig: path.join(app, "tsconfig.json"),
    external: ["node:*"],
    outfile: path.join(runtime, "index.js"),
    define: {
      PAGES_E2E_ORIGIN: JSON.stringify(origin),
      PAGES_E2E_RESPONSES: JSON.stringify(responses),
      ...(imageSource && {
        PAGES_E2E_IMAGE_SOURCE: JSON.stringify(`http://127.0.0.1:${imageSource.port}`),
        PAGES_E2E_FIXTURE_ID: JSON.stringify(imageSource.identity),
      }),
      ...(buildId ? { __PAGES_BUILD__: JSON.stringify(buildId) } : {}),
      ...(libraryRevision ? { __PAGES_LIBRARY_CATALOG__: JSON.stringify(libraryRevision) } : {}),
      ...publicShellAssetDefine(path.join(runtime, "public")),
    },
    plugins: [celldCborPlugin(), workerWasmPlugin(runtime)],
  };
  await build(workerBuild);
  // A fixed secret, so sessions survive a restart that rewrites the file.
  const sessionSecret = randomBytes(32).toString("hex");
  // `vars` overrides entries, for a restart that changes the host's switches.
  const writeVars = (vars = {}) =>
    writeFile(
      path.join(runtime, ".dev.vars"),
      Object.entries({
        PAGES_E2E_ONLY: "true",
        ...(domainView ? { PAGES_COMPANY_VIEW_DOMAINS: "anaconda.com" } : {}),
        PAGES_CATALOG_INDEX: "1",
        NOTEBOOK_CLOUD_APP_SESSION_SECRET: sessionSecret,
        NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
        NOTEBOOK_CLOUD_OIDC_FLOW: "server",
        NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
        NOTEBOOK_CLOUD_OIDC_ISSUER: `${origin}/dev/oidc`,
        NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "pages-e2e",
        NOTEBOOK_CLOUD_OIDC_AUDIENCE: "pages-e2e",
        NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: "pages-e2e",
        NOTEBOOK_CLOUD_ANACONDA_API_KEY_PRINCIPAL_NAMESPACE: "pages-e2e",
        NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: fixtureWhoamiUrl,
        PAGES_OUTPUT_FRAME_URL: outputFrame.url,
        ...vars,
      })
        .map(([key, value]) => `${key}=${value}`)
        .join("\n") + "\n",
      { mode: 0o600 },
    );
  await writeVars();
  log = createWriteStream(path.join(output, "celld.log"));
  // Do not inherit fleet, object-store, or provider credentials from the shell.
  const hostEnv = Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT"]
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]),
  );
  if (images || datasets || views || viewsLayout || viewsStored || mcpImages || coldOpen)
    hostEnv.CELLD_MAX_REQUEST_BODY_BYTES = String(6 * 1024 * 1024);
  const version = parseRuntimeVersion(
    execFileSync(process.env.CELLD_BIN || "celld", ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      env: hostEnv,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  if (version !== CELLD_RELEASE.version)
    throw new Error(`Sharing fixture requires ${CELLD_RELEASE.version}; found ${version}`);
  async function boot() {
    host = start(
      process.env.CELLD_BIN || "celld",
      // celld dev 0.6.3 opens a real private local fleet bucket beneath
      // runtime/.celld/dev, including R2 objects; no cloud credentials are used.
      ["dev", runtime, "--host", "127.0.0.1", "--port", String(port), "--no-watch", "--logs"],
      { cwd: scratch, env: hostEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    host.stdout.pipe(log, { end: false });
    host.stderr.pipe(log, { end: false });
    let startupError;
    host.on("error", (error) => {
      startupError = error;
    });
    const deadline = Date.now() + 60000;
    for (;;) {
      if (startupError) throw startupError;
      if (canceled || host.exitCode !== null || host.signalCode)
        throw new Error("Local celld stopped before qualification");
      try {
        const response = await fetch(`${origin}/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok && (await response.json()).prototype === "pages-celld-native") break;
      } catch {
        /* wait for local runtime startup */
      }
      if (Date.now() >= deadline)
        throw new Error(`Local celld did not become ready; see ${output}/celld.log`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  await boot();
  // Simulates a deploy for the build-update smoke: the Worker and the viewer
  // assets both move to another build id while the browser tab stays open.
  // Hashed files are served immutable, so a file whose bytes change must
  // change its name, as a rebuild would. Every hashed file moves to a new
  // name and every reference follows it; the old names stop resolving, as
  // they do when a release replaces the one before it.
  async function deploy(next) {
    if (!/^[0-9a-f]{12}$/.test(next) || next === buildId) throw new Error("Invalid next build");
    const shell = path.join(runtime, "public");
    const hashed = [
      ...(await readdir(shell)).filter((name) => viewerAsset(`public/${name}`)),
      ...(await readdir(path.join(shell, "chunks"))).map((name) => `chunks/${name}`),
    ];
    const hashOf = (file) => /([A-Z2-7]{8})\.[a-z]+$/.exec(file)[1];
    const moved = new Map(
      hashed.map((file) => [
        hashOf(file),
        digestHash(
          createHash("sha256")
            .update(`${hashOf(file)}:${next}`)
            .digest("hex"),
        ),
      ]),
    );
    const retarget = (text) => {
      for (const [from, to] of moved) text = text.replaceAll(from, to);
      return text;
    };
    let embedded = false;
    for (const file of [...hashed, "index.html", "_headers"]) {
      const from = path.join(shell, file);
      const to = path.join(shell, retarget(file));
      if (file.endsWith(".wasm")) {
        await rename(from, to);
        continue;
      }
      // The build id sits in whichever viewer script holds build-identity.mjs.
      const source = await readFile(from, "utf8");
      if (source.includes(JSON.stringify(buildId))) embedded = true;
      await writeFile(
        to,
        retarget(source.replaceAll(JSON.stringify(buildId), JSON.stringify(next))),
      );
      if (to !== from) await rm(from);
    }
    if (!embedded) throw new Error("Viewer bundle does not embed the build id");
    await build({
      ...workerBuild,
      define: {
        ...workerBuild.define,
        __PAGES_BUILD__: JSON.stringify(next),
        ...publicShellAssetDefine(shell),
      },
    });
    buildId = next;
  }
  // The admission, unopened-page, listing and search smokes ask the harness to stop
  // and restart the same runtime directory, so persisted Pages, sessions, and
  // bindings survive the restart.
  const restartOnRequest = async (message, child) => {
    if (message?.type !== "restart-celld") return;
    try {
      await stop(host);
      if (message.build) await deploy(message.build);
      if (message.vars) await writeVars(message.vars);
      // celld dev's local node can release the listener after its parent exits.
      const deadline = Date.now() + 30000;
      while (!(await portFree(port))) {
        if (Date.now() >= deadline)
          throw new Error(`Port ${port} stayed busy after stopping celld`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      await boot();
      child.send({ type: "celld-restarted" });
    } catch (error) {
      child.send({ type: "celld-restart-failed", message: error.message });
    }
  };
  await run(
    process.execPath,
    [
      sourcesPanel
        ? "scripts/sources-panel-smoke.mjs"
        : cards
          ? "scripts/cards-smoke.mjs"
          : cardImages
            ? "scripts/card-images-smoke.mjs"
            : contentActivity
              ? "scripts/content-activity-smoke.mjs"
              : search
                ? "scripts/search-smoke.mjs"
                : revocation
                  ? "scripts/revocation-smoke.mjs"
                  : coldOpen
                    ? "scripts/cold-open-benchmark.mjs"
                    : commenter
                      ? "scripts/commenter-smoke.mjs"
                      : projects
                        ? "scripts/projects-smoke.mjs"
                        : trash
                          ? "scripts/trash-smoke.mjs"
                          : unopened
                            ? "scripts/unopened-page-smoke.mjs"
                            : admission
                              ? "scripts/admission-smoke.mjs"
                              : taskLists
                                ? "scripts/task-lists-smoke.mjs"
                                : mcpImages
                                  ? "scripts/mcp-image-import-smoke.mjs"
                                  : images
                                    ? "scripts/images-smoke.mjs"
                                    : datasets
                                      ? "scripts/datasets-smoke.mjs"
                                      : views
                                        ? "scripts/views-smoke.mjs"
                                        : viewsLayout
                                          ? "scripts/views-layout-smoke.mjs"
                                          : viewsStored
                                            ? "scripts/views-stored-smoke.mjs"
                                            : domainView
                                              ? "scripts/domain-sharing-smoke.mjs"
                                              : buildUpdate
                                                ? "scripts/build-update-smoke.mjs"
                                                : listingBench
                                                  ? "scripts/listing-benchmark.mjs"
                                                  : homeBoot
                                                    ? "scripts/home-boot-smoke.mjs"
                                                    : libraryLcp
                                                      ? "scripts/library-lcp-benchmark.mjs"
                                                      : "scripts/sharing-smoke.mjs",
    ],
    {
      env: {
        ...process.env,
        PAGES_ORIGIN: origin,
        PAGES_SCREENSHOTS: output,
        PAGES_E2E_KEY_FILE: keyFile,
        PAGES_CELLD_LOG: path.join(output, "celld.log"),
        ...(imageSource && {
          PAGES_E2E_IMAGE_SOURCE_PORT: String(imageSource.port),
          PAGES_E2E_FIXTURE_ID: imageSource.identity,
        }),
      },
      ...((admission || buildUpdate || listingBench || unopened || search) && {
        stdio: ["inherit", "inherit", "inherit", "ipc"],
      }),
    },
    admission || buildUpdate || listingBench || unopened || search ? restartOnRequest : undefined,
  );
  const result = JSON.parse(await readFile(path.join(output, "report.json"), "utf8"));
  if (!result.cleaned || result.failure)
    throw new Error("Sharing qualification did not complete cleanly");
  console.log(
    `${coldOpen ? "Cold-open benchmark" : listingBench ? "Listing benchmark" : admission ? "Local admission and reconnect" : buildUpdate ? "Deploy while open" : "Local OIDC, sharing and MCP"} qualification passed. Artifacts: ${output}`,
  );
} finally {
  await Promise.all([...children].map(stop));
  await outputFrame?.close();
  if (log) await new Promise((resolve) => log.end(resolve));
  await rm(scratch, { recursive: true, force: true });
  process.removeListener("SIGINT", abort);
  process.removeListener("SIGTERM", abort);
}
