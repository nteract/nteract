// Cloudflare Workers disallow runtime WebAssembly codegen from bytes.
// Import the precompiled module bundled beside index.js and initialize the
// wasm-bindgen glue synchronously.
import wasmModule from "../target/pkg/authsu_worker_bg.wasm";
import {
  type JsBatchResults,
  JsRequestMeta,
  type JsSyncTask,
  handle_fetch,
  handle_scheduled,
  initSync,
  run_dispatch_task,
} from "../target/pkg/authsu_worker.js";

initSync({ module: wasmModule });

export {
  type JsBatchResults,
  JsRequestMeta,
  type JsSyncTask,
  handle_fetch,
  handle_scheduled,
  run_dispatch_task,
};
