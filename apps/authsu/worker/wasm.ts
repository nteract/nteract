// Cloudflare Workers disallow runtime WebAssembly codegen from bytes.
// Import the precompiled module bundled beside index.js and initialize the
// wasm-bindgen glue synchronously.
import wasmModule from "../target/pkg/authsu_worker_bg.wasm";
import { handle_fetch, handle_scheduled, initSync } from "../target/pkg/authsu_worker.js";

initSync({ module: wasmModule });

export { handle_fetch, handle_scheduled };
