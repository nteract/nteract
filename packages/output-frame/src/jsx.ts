import { transform } from "sucrase";

const MAX_MODULE_BYTES = 5 * 1024 * 1024;

/**
 * Transpile JSX in a view module to plain browser ESM using the automatic
 * React JSX runtime (`react/jsx-runtime`). Modules without `<` return as-is
 * without invoking the parser.
 */
export function transpileJsx(code: string): string {
  if (code.length > MAX_MODULE_BYTES) {
    throw Error("A module is at most 5 MiB.");
  }
  if (!code.includes("<")) return code;
  return transform(code, {
    transforms: ["jsx"],
    jsxRuntime: "automatic",
    production: true,
    disableESTransforms: true,
  }).code;
}

/** Decode a UTF-8 module asset and transpile any JSX to plain ESM bytes.
 * If Sucrase rejects valid newer JS syntax that happens to contain `<`,
 * fall back to the original bytes so the browser's own module parser decides. */
export function transpileJsxBytes(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  if (bytes.byteLength > MAX_MODULE_BYTES) {
    throw Error("A module is at most 5 MiB.");
  }
  if (!bytes.includes(0x3c)) return bytes;
  const source = new TextDecoder().decode(bytes);
  try {
    const compiled = transpileJsx(source);
    return compiled === source ? bytes : new TextEncoder().encode(compiled);
  } catch (error) {
    console.warn("JSX transform skipped; loading module as plain JavaScript:", error);
    return bytes;
  }
}
