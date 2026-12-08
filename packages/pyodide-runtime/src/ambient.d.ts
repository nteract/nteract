interface ImportMeta {
  readonly env?: {
    readonly DEV?: boolean;
  };
}

declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Env = unknown> {
    protected readonly ctx: unknown;
    protected readonly env: Env;
  }
}

declare module "*.py" {
  const source: string;
  export default source;
}

declare module "*.wasm" {
  const moduleOrDescriptor: WebAssembly.Module;
  export default moduleOrDescriptor;
}

declare module "pyodide/pyodide.asm.js" {}

declare module "pyodide/python_stdlib.zip" {
  const bytes: Uint8Array;
  export default bytes;
}

declare module "preview-python:sentinel" {
  const bytes: Uint8Array;
  export default bytes;
}

declare module "preview-python:packages" {
  export interface BundledWheel {
    name: string;
    version: string;
    filename: string;
    sha256: string;
  }
  export interface BundledLibrary {
    path: string;
    module: WebAssembly.Module;
    sha256: string;
  }
  export const wheels: BundledWheel[];
  export const libraries: BundledLibrary[];
}

declare module "nteract:python-bootstrap" {
  const bootstrap: Record<string, string>;
  export default bootstrap;
}

declare module "*/dist/session.js" {
  const source: string;
  export default source;
}

declare module "*/dist/library-modules.js" {
  export interface BundledWasmAsset {
    asset: string;
    sha256: string;
    size: number;
  }
  const libraries: Record<string, { wasm: Uint8Array | BundledWasmAsset }>;
  export default libraries;
}
