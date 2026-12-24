// Bounded OAuth qualification against an isolated workerd and local OIDC provider.
// No pre-existing server, provider account, credentials, or persistent dev state.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { publicShellAssetDefine } from "./viewer-chunks.mjs";
import { fixtureWhoamiUrl, generateFixtureKeys } from "./fixtures/local-api-keys.mjs";
import { localWorkerd, pagesReady } from "./local-workerd.mjs";
import { runOAuthSmoke } from "./oauth-smoke.mjs";
import { WORKER_MODULES, checkerDefines, workerWasmPlugin } from "./worker-modules.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.resolve(
  process.env.PAGES_E2E_OUTPUT || path.join(app, "test-results", `oauth-${Date.now()}`),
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
  const child = spawn(command, args, { cwd: app, stdio: "inherit", ...options });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
async function run(command, args, options) {
  const child = start(command, args, options);
  const timeout = setTimeout(() => {
    void stop(child);
  }, 180000);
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
await mkdir(output, { recursive: true });
const scratch = await mkdtemp(path.join(tmpdir(), "pages-oauth-e2e-"));
let host, log;
try {
  if (!process.argv.includes("--skip-build")) await run(process.execPath, ["scripts/build.mjs"]);
  const port = await freePort(),
    origin = `http://localhost:${port}`;
  const runtime = path.join(scratch, "runtime");
  await mkdir(runtime);
  // Whitelist build outputs. Never copy .dev.vars, local state, or a deployable receipt.
  for (const name of ["public", ...WORKER_MODULES, "wrangler.json"])
    await cp(path.join(app, "dist", name), path.join(runtime, name), { recursive: true });
  const { keys, responses } = generateFixtureKeys();
  await build({
    entryPoints: [path.join(app, "scripts/fixtures/local-sharing-worker.mjs")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd"],
    tsconfig: path.join(app, "tsconfig.runtime.json"),
    external: ["node:*"],
    outfile: path.join(runtime, "index.js"),
    define: {
      ...checkerDefines(),
      PAGES_E2E_ORIGIN: JSON.stringify(origin),
      PAGES_E2E_RESPONSES: JSON.stringify(responses),
      ...publicShellAssetDefine(path.join(runtime, "public")),
    },
    plugins: [workerWasmPlugin(runtime)],
  });
  const vars = {
    PAGES_E2E_ONLY: "true",
    PAGES_OAUTH_METADATA_EGRESS: "public-https",
    PAGES_CATALOG_INDEX: "1",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: randomBytes(32).toString("hex"),
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_OIDC_ISSUER: `${origin}/dev/oidc`,
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "pages-e2e",
    NOTEBOOK_CLOUD_OIDC_AUDIENCE: "pages-e2e",
    NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: "pages-e2e",
    NOTEBOOK_CLOUD_ANACONDA_API_KEY_PRINCIPAL_NAMESPACE: "pages-e2e",
    NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: fixtureWhoamiUrl,
  };
  const hostLog = path.join(output, "workerd.log");
  log = createWriteStream(hostLog);
  async function boot() {
    // Private R2, D1 and Durable Object storage in the runtime directory; no
    // cloud credentials are used.
    const { command, args, env } = await localWorkerd({ project: runtime, port, vars });
    host = start(command, args, { cwd: scratch, env, stdio: ["ignore", "pipe", "pipe"] });
    host.stdout.pipe(log, { end: false });
    host.stderr.pipe(log, { end: false });
    let startupError;
    host.on("error", (error) => {
      startupError = error;
    });
    await pagesReady(origin, {
      log: hostLog,
      stopped: () =>
        startupError
          ? `workerd failed to start (${startupError.message})`
          : canceled || host.exitCode !== null || host.signalCode
            ? "workerd stopped"
            : undefined,
    });
  }
  await boot();
  const result = await runOAuthSmoke({
    origin,
    output,
    ownerKey: keys.owner,
    restart: async () => {
      await stop(host);
      await boot();
    },
  });
  if (!result.cleaned || result.failure)
    throw new Error("OAuth qualification did not complete cleanly");
  console.log(`Local OIDC, OAuth, SDK MCP and restart qualification passed. Artifacts: ${output}`);
} finally {
  await Promise.all([...children].map(stop));
  if (log) await new Promise((resolve) => log.end(resolve));
  await rm(scratch, { recursive: true, force: true });
  process.removeListener("SIGINT", abort);
  process.removeListener("SIGTERM", abort);
}
