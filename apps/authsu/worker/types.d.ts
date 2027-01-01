import type { D1Database, ImagesBinding, Queue, R2Bucket } from "@cloudflare/workers-types";

declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

export interface Env {
  DB: D1Database;
  PICTURES: R2Bucket;
  IMAGES: ImagesBinding;
  SYNC_QUEUE: Queue;
  API_ORIGIN: string;
  UI_ORIGIN: string;
  FIRST_RUN_SECRET?: string;
  AUTH_HMAC_SECRET?: string;
  OAUTH_SIGNING_KEY?: string;
}
