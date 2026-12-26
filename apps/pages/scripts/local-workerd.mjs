// @ts-check
// Pages on a local workerd: `pnpm run dev` and the browser E2E harnesses.
// The exact `workerd` version in package.json, locked by pnpm-lock.yaml, is the
// only runtime they start.
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appendServices } from "./workerd-services.mjs";

// The package has no types; its default export is the binary's path.
/** @type {string} */
const workerd = createRequire(import.meta.url)("workerd").default;
const internet = fileURLToPath(new URL("./local-internet.capnp", import.meta.url));

/** Where workerd keeps a project's Durable Objects, D1 databases and R2 objects. */
export const STATE_DIRECTORY = ".cloudflare/state";

// The only variables workerd inherits: cluster settings, object-store and
// provider credentials in the caller's shell stay out of the local host.
const env = Object.fromEntries(
  ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT"]
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]),
);

/** @param {string} config @returns {Promise<Buffer>} */
const encode = async (config) =>
  (
    await promisify(execFile)(workerd, ["compile", config, "--config-only"], {
      encoding: "buffer",
      env,
      maxBuffer: 512 * 1024 * 1024,
    })
  ).stdout;

/**
 * The command that serves the built `project` (a directory with wrangler.json)
 * on 127.0.0.1. `vars` bind over the config's own. The Worker, its config and
 * `vars` are read now, so call this again before a restart that changes them.
 * State persists in the project directory between runs.
 *
 * @param {{ project: string, port: number, vars: Record<string, string> }} options
 */
export async function localWorkerd({ project, port, vars }) {
  const config = JSON.parse(await readFile(path.join(project, "wrangler.json"), "utf8"));
  // workerd resolves a config's paths, and its state, from the config's own
  // directory, so this one sits beside the build's. Both files hold the vars.
  const withVars = path.join(project, "wrangler.local.json");
  const encoded = path.join(project, "workerd.local.bin");
  // workerd embeds every .bin file under the project as a data module, so an
  // earlier start's config must be gone before this one compiles.
  await rm(encoded, { force: true });
  try {
    await writeFile(
      withVars,
      JSON.stringify({ ...config, vars: { ...config.vars, ...vars } }, null, 2),
      { mode: 0o600 },
    );
    const [base, network] = await Promise.all([encode(withVars), encode(internet)]);
    await writeFile(encoded, appendServices(base, network), { mode: 0o600 });
  } finally {
    await rm(withVars, { force: true });
  }
  return {
    command: workerd,
    // D1, R2, crons and the Cache API are experimental in workerd.
    args: ["serve", "--experimental", "-b", encoded, "-s", `http=127.0.0.1:${port}`],
    env,
  };
}

/**
 * Resolve once Pages answers its health check at `origin`. `stopped` reports
 * why waiting is pointless, such as a workerd that exited.
 *
 * @param {string} origin
 * @param {{ log: string, stopped: () => string | undefined, deadline?: number }} options
 */
export async function pagesReady(origin, { log, stopped, deadline = Date.now() + 60_000 }) {
  for (;;) {
    const reason = stopped();
    if (reason) throw new Error(`${reason} before Pages was ready; see ${log}`);
    try {
      const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) });
      const health = /** @type {{ ok?: boolean }} */ (await response.json());
      if (response.ok && health.ok) return;
    } catch {
      /* still starting */
    }
    if (Date.now() >= deadline) throw new Error(`Pages did not become ready; see ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
