import { libraries } from "preview-python:packages";
// Adapted from the celld Python Workers experiment's compiled-Wasm bootstrap.
// These bindings are lexical to the bundle; never replace host globals.
import interpreter from "./pyodide.asm.wasm";
import sentinel from "./sentinel.wasm";
import sentinelBytes from "preview-python:sentinel";
import stdlib from "pyodide/python_stdlib.zip";

const wasmResponses = new WeakSet<Response>();
// Emscripten's convertJsFunctionToWasm synthesizes a 0-code-section Wasm stub
// importing e.f and exporting f. Native workerd blocks `new WebAssembly.Module`
// directly, so an explicit host UNSAFE_EVAL binding can compile only that stub.
const TRAMPOLINE_TAIL = [2, 7, 1, 1, 101, 1, 102, 0, 0, 7, 5, 1, 1, 102, 0, 0];
let trampolineCompiler: ((bytes: Uint8Array) => WebAssembly.Module) | undefined;

export function setWasmTrampolineCompiler(
  compiler?: (bytes: Uint8Array) => WebAssembly.Module,
): void {
  trampolineCompiler = compiler;
}

function isEmscriptenJsTrampoline(bytes: Uint8Array): boolean {
  if (bytes.length < 28 || bytes.length > 64) return false;
  if (
    bytes[0] !== 0x00 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d ||
    bytes[4] !== 0x01 ||
    bytes[5] !== 0x00 ||
    bytes[6] !== 0x00 ||
    bytes[7] !== 0x00 ||
    bytes[8] !== 0x01
  ) {
    return false;
  }
  const tailStart = bytes.length - TRAMPOLINE_TAIL.length;
  // The pinned generator emits exactly one function type. The size bound
  // makes every length a single byte, with no room for intervening sections.
  if (bytes[9] !== tailStart - 10 || bytes[10] !== 1 || bytes[11] !== 0x60) return false;
  const resultCountOffset = 13 + bytes[12];
  if (resultCountOffset >= tailStart) return false;
  const results = bytes[resultCountOffset];
  if (results > 1 || resultCountOffset + 1 + results !== tailStart) return false;
  for (let i = 13; i < tailStart; i++) {
    if (i !== resultCountOffset && ![127, 126, 125, 124, 111].includes(bytes[i])) return false;
  }
  for (let i = 0; i < TRAMPOLINE_TAIL.length; i++) {
    if (bytes[tailStart + i] !== TRAMPOLINE_TAIL[i]) return false;
  }
  return true;
}

export function importScripts(): never {
  throw new Error("Dynamic script loading is disabled");
}

export class WorkerGlobalScope {
  static [Symbol.hasInstance](value: unknown): boolean {
    return value === self;
  }
}

export const self: typeof globalThis = Object.create(globalThis);
Object.defineProperty(self, "location", { value: { href: "https://python-runtime.invalid/" } });

export async function fetch(input: RequestInfo | URL): Promise<Response> {
  if (String(input) === "https://python-runtime.invalid/python_stdlib.zip") {
    return new Response(new Uint8Array(stdlib));
  }
  if (String(input) === "https://python-runtime.invalid/pyodide.asm.wasm") {
    const response = new Response(null);
    wasmResponses.add(response);
    return response;
  }
  throw new Error("Python runtime asset is not bundled");
}

const compileWasm = async (input: BufferSource): Promise<WebAssembly.Module> => {
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  if (
    bytes.length === sentinelBytes.length &&
    bytes.every((byte, i) => byte === sentinelBytes[i])
  ) {
    return sentinel;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  for (const entry of libraries) {
    if (hash === entry.sha256) return entry.module;
  }
  throw new globalThis.WebAssembly.CompileError("Unbundled Python Wasm module");
};

function instantiateWasm(
  input: BufferSource,
  imports?: WebAssembly.Imports,
): Promise<WebAssembly.WebAssemblyInstantiatedSource>;
function instantiateWasm(
  input: WebAssembly.Module,
  imports?: WebAssembly.Imports,
): Promise<WebAssembly.Instance>;
async function instantiateWasm(
  input: BufferSource | WebAssembly.Module,
  imports?: WebAssembly.Imports,
): Promise<WebAssembly.Instance | WebAssembly.WebAssemblyInstantiatedSource> {
  if (input instanceof globalThis.WebAssembly.Module) {
    return globalThis.WebAssembly.instantiate(input, imports);
  }
  const module = await compileWasm(input);
  return { module, instance: await globalThis.WebAssembly.instantiate(module, imports) };
}

const instantiateStreamingWasm = async (
  pending: Response | PromiseLike<Response>,
  imports?: WebAssembly.Imports,
): Promise<WebAssembly.WebAssemblyInstantiatedSource> => {
  const response = await pending;
  if (wasmResponses.has(response)) {
    return {
      module: interpreter,
      instance: await globalThis.WebAssembly.instantiate(interpreter, imports),
    };
  }
  return instantiateWasm(await response.arrayBuffer(), imports);
};

const Module = function Module(input: BufferSource): WebAssembly.Module {
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  if (trampolineCompiler && isEmscriptenJsTrampoline(bytes)) {
    return trampolineCompiler(bytes);
  }
  return new globalThis.WebAssembly.Module(input);
} as unknown as typeof globalThis.WebAssembly.Module;
Module.prototype = globalThis.WebAssembly.Module.prototype;
Object.setPrototypeOf(Module, globalThis.WebAssembly.Module);

export const WebAssembly: typeof globalThis.WebAssembly = Object.assign(
  Object.create(globalThis.WebAssembly) as typeof globalThis.WebAssembly,
  {
    Module,
    compile: compileWasm,
    instantiate: instantiateWasm,
    instantiateStreaming: instantiateStreamingWasm,
  },
);
