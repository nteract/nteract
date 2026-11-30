// Run a bundled Worker under `celld dev` for a prototype script: bundle an
// inline entry with esbuild against Pages' tsconfig, write its wrangler.json,
// start celld on a free loopback port and wait for it to answer. Nothing is
// fetched from a network. CELLD_BIN overrides the celld on PATH.
import { spawn, execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/**
 * Bundle `worker` (module source that imports Pages modules by absolute
 * path) into `directory`, with `config` merged into its wrangler.json, and
 * start celld on it. Returns `{ version, base, post, close }`: `post(route,
 * body)` sends JSON and answers the parsed reply, throwing on a non-2xx
 * status with the reply's `error`.
 */
export async function startCelld(directory, { name, worker, config }) {
  const celld = process.env.CELLD_BIN || "celld";
  const { build } = await import("esbuild");
  await build({
    stdin: { contents: worker, resolveDir: app, sourcefile: `${name}.mjs`, loader: "js" },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd"],
    tsconfig: path.join(app, "tsconfig.json"),
    external: ["node:*"],
    outfile: path.join(directory, "index.js"),
    logLevel: "error",
  });
  await writeFile(
    path.join(directory, "wrangler.json"),
    JSON.stringify({
      name,
      main: "index.js",
      no_bundle: true,
      compatibility_date: "2026-10-01",
      ...config,
    }),
  );
  const version = execFileSync(celld, ["--version"], { encoding: "utf8" })
    .split("\n")
    .find((line) => line.startsWith("celld "));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(
    ["PATH", "HOME", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
  );
  const child = spawn(
    celld,
    ["dev", directory, "--host", "127.0.0.1", "--port", String(port), "--no-watch"],
    { env, stdio: "ignore", detached: true },
  );
  const close = async () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
    await sleep(1000);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  };
  try {
    for (let i = 0; ; i++) {
      if (i > 300) throw new Error("celld did not start");
      try {
        if ((await fetch(`${base}/`, { signal: AbortSignal.timeout(500) })).ok) break;
      } catch {}
      await sleep(100);
    }
  } catch (error) {
    await close();
    throw error;
  }
  const post = async (route, body) => {
    const response = await fetch(`${base}${route}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(`${route}: ${value.error}`), value);
    return value;
  };
  return { version, base, post, close };
}
