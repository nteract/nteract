// @ts-check
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(appDir, "dist");
const port = Number(process.env.AUTHSU_PORT || 8787);

if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error(`Invalid AUTHSU_PORT: ${process.env.AUTHSU_PORT}`);
}

/** @type {string} */
const workerd = createRequire(import.meta.url)("workerd").default;

const child = spawn(
  workerd,
  ["serve", "--experimental", path.join(distDir, "wrangler.json"), "-s", `http=127.0.0.1:${port}`],
  { cwd: appDir, stdio: "inherit" },
);

console.log(`authsu (Rust/WASM): http://127.0.0.1:${port}`);

for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
  process.on(signal, () => child.kill(signal));
}

child.on("exit", (code) => {
  process.exit(code ?? 1);
});
