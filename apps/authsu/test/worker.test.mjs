// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(appDir, "dist/wrangler.json");
/** @type {string} */
const workerd = createRequire(import.meta.url)("workerd").default;

/** @returns {Promise<number>} */
function pickPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * @param {string} origin
 * @param {() => string | undefined} stopped
 */
async function waitReady(origin, stopped) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const reason = stopped();
    if (reason) throw new Error(`workerd exited before ready: ${reason}`);
    try {
      const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // Retry until ready.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for workerd at ${origin}/health`);
}

test("built Worker boots in workerd and handles /health and unknown routes", async () => {
  const port = await pickPort();
  const origin = `http://127.0.0.1:${port}`;
  let stderr = "";
  /** @type {string | undefined} */
  let exitReason;

  const child = spawn(
    workerd,
    ["serve", "--experimental", configPath, "-s", `http=127.0.0.1:${port}`],
    { cwd: appDir, stdio: ["ignore", "pipe", "pipe"] },
  );

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.once("exit", (code, signal) => {
    exitReason = `code=${code} signal=${signal} stderr=${stderr}`;
  });

  try {
    await waitReady(origin, () => exitReason);

    const okRes = await fetch(`${origin}/health`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.deepEqual(await okRes.json(), { ok: true, service: "authsu" });

    const methodRes = await fetch(`${origin}/health`, { method: "POST" });
    assert.equal(methodRes.status, 405);
    assert.deepEqual(await methodRes.json(), { error: "method_not_allowed" });

    const missingRes = await fetch(`${origin}/does-not-exist`);
    assert.equal(missingRes.status, 404);
    assert.deepEqual(await missingRes.json(), { error: "not_found" });
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
});
