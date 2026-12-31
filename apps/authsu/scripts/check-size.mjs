// @ts-check
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

// Regression guard for the compiled WASM binary, raised deliberately when justified.
const DEFAULT_MAX_BYTES = 512 * 1024;
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wasmPath = path.join(appDir, "dist/authsu_worker_bg.wasm");
const maxBytes = Number(process.env.AUTHSU_WASM_MAX_BYTES ?? DEFAULT_MAX_BYTES);

if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
  throw new Error(`Invalid AUTHSU_WASM_MAX_BYTES: ${process.env.AUTHSU_WASM_MAX_BYTES}`);
}

const bytes = await readFile(wasmPath);
const gzipBytes = gzipSync(bytes, { level: 9 }).byteLength;

console.log(
  `authsu_worker_bg.wasm: ${bytes.byteLength} bytes (${gzipBytes} bytes gzip), budget ${maxBytes} bytes`,
);

if (bytes.byteLength > maxBytes) {
  throw new Error(`authsu_worker_bg.wasm exceeds budget: ${bytes.byteLength} > ${maxBytes} bytes`);
}
