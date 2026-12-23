import { transform } from "sucrase";

const MAX_MODULE_BYTES = 5 * 1024 * 1024;

/**
 * Transpile JSX in a view module to plain browser ESM using the automatic
 * React JSX runtime (`react/jsx-runtime`). Modules without `<` return as-is
 * without invoking the parser.
 */
export function transpileJsx(code: string): string {
  if (!code.includes("<")) return code;
  if (code.length > MAX_MODULE_BYTES) {
    throw Error("A module is at most 5 MiB.");
  }
  return transform(code, {
    transforms: ["jsx"],
    jsxRuntime: "automatic",
    production: true,
    disableESTransforms: true,
  }).code;
}

/** Decode a UTF-8 module asset and transpile any JSX to plain ESM bytes. */
export function transpileJsxBytes(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  if (bytes.byteLength > MAX_MODULE_BYTES) {
    throw Error("A module is at most 5 MiB.");
  }
  if (!bytes.includes(0x3c)) return bytes;
  const source = new TextDecoder().decode(bytes);
  const compiled = transpileJsx(source);
  return compiled === source ? bytes : new TextEncoder().encode(compiled);
}
