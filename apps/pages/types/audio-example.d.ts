// The example runs directly in the browser. Its imports must retain their pinned CDN URLs.
declare module "https://cdn.jsdelivr.net/npm/apache-arrow@17.0.0/+esm" {
  export { tableFromIPC } from "apache-arrow";
}

// The portion of parquet-wasm 0.9.0's esm/parquet_wasm.d.ts used by the example.
declare module "https://cdn.jsdelivr.net/npm/parquet-wasm@0.9.0/esm/parquet_wasm.js" {
  export default function init(): Promise<unknown>;
  export function readParquet(bytes: Uint8Array): { intoIPCStream(): Uint8Array };
}
