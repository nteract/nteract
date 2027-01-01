import { WorkerEntrypoint } from "cloudflare:workers";
import { wheels, libraries } from "preview-python:packages";
import "pyodide/pyodide.asm.js";
import { loadPyodide } from "pyodide";
import lockFileContents from "pyodide/pyodide-lock.json";
import source from "./session.py";
import packageSource from "./packages.py";
import bootstrap from "nteract:python-bootstrap";
import { includedPackageInventory } from "./package-inventory.ts";
import { setWasmTrampolineCompiler } from "./assets.ts";

interface PyProxyLike<T = unknown> extends PromiseLike<T> {
  toJs(): T;
  destroy(): void;
}

interface PyodideWorkerEnv {
  PACKAGES: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
  UNSAFE_EVAL?: {
    newWasmModule(bytes: Uint8Array): WebAssembly.Module;
  };
}

interface PyodideSessionGlobals {
  python: {
    _api: { loadDynlib(path: string): Promise<void> };
    _module: { HEAPU8: Uint8Array };
    globals: {
      set(name: string, value: unknown): void;
      get(name: string): unknown;
    };
    FS: {
      mkdirTree(path: string): void;
      writeFile(path: string, contents: string): void;
    };
    unpackArchive(bytes: Uint8Array, format: string, options: { extractDir: string }): void;
    runPython(code: string): unknown;
  };
  evaluate: (
    source: string,
    executionId: string,
    cellId: string,
    sink?: (line: string) => void,
  ) => PyProxyLike<string>;
  plan: (payloadJson: string) => PyProxyLike<string>;
  install: (payloadJson: string) => PyProxyLike<string>;
  inventory: () => PyProxyLike<string[]>;
  included: string[];
}

// The supervisor serializes this session. The guard also rejects accidental
// concurrent admission rather than mixing Python globals/output attribution.
let ready: Promise<PyodideSessionGlobals> | undefined;
let busy = false;
let instanceId: string | undefined;

async function initialize(env: PyodideWorkerEnv): Promise<PyodideSessionGlobals> {
  instanceId ??= crypto.randomUUID();
  if (env.UNSAFE_EVAL) {
    const unsafeEval = env.UNSAFE_EVAL;
    setWasmTrampolineCompiler((bytes) => unsafeEval.newWasmModule(bytes));
  }
  const python = (await loadPyodide({
    indexURL: "https://python-runtime.invalid/",
    lockFileContents: lockFileContents as unknown as NonNullable<
      Parameters<typeof loadPyodide>[0]
    >["lockFileContents"],
    stdout: () => {},
    stderr: () => {},
  })) as unknown as PyodideSessionGlobals["python"];
  python.globals.set("pyodide_lock_json", JSON.stringify(lockFileContents));
  for (const wheel of wheels) {
    const response = await env.PACKAGES.fetch("https://packages.invalid/" + wheel.filename);
    if (!response.ok) throw new Error("Pinned package unavailable: " + wheel.name);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (hash !== wheel.sha256) throw new Error("Pinned package hash mismatch: " + wheel.name);
    python.unpackArchive(bytes, "zip", { extractDir: "/packages/site-packages" });
  }
  python.runPython(
    "import sys, os; sys.path.insert(0, '/packages/site-packages'); os.environ['LD_LIBRARY_PATH'] = '/packages/site-packages'; os.environ['MPLBACKEND'] = 'Agg'",
  );
  for (const library of libraries) await python._api.loadDynlib(library.path);
  python.FS.mkdirTree("/packages/site-packages/nteract_kernel_launcher");
  for (const [name, contents] of Object.entries(bootstrap))
    python.FS.writeFile(`/packages/site-packages/nteract_kernel_launcher/${name}`, contents);
  python.runPython(source);
  python.runPython(packageSource);
  const inventory = python.globals.get("inventory") as PyodideSessionGlobals["inventory"];
  const initial = inventory();
  let included: string[];
  try {
    included = includedPackageInventory(wheels, initial.toJs());
  } finally {
    initial.destroy();
  }
  return {
    python,
    evaluate: python.globals.get("evaluate") as PyodideSessionGlobals["evaluate"],
    plan: python.globals.get("plan_packages") as PyodideSessionGlobals["plan"],
    install: python.globals.get("install_packages") as PyodideSessionGlobals["install"],
    inventory,
    included,
  };
}

let role: "planner" | "tenant" | undefined;

export default {
  async fetch(request: Request, env: PyodideWorkerEnv): Promise<Response> {
    const { python, evaluate, plan, install, inventory, included } = await (ready ??=
      initialize(env));
    const path = new URL(request.url).pathname;
    if (path === "/ready") {
      const packages = inventory();
      try {
        return Response.json({
          instanceId,
          linearMemory: python._module.HEAPU8.byteLength,
          installed: packages.toJs(),
          included,
        });
      } finally {
        packages.destroy();
      }
    }
    if (path === "/planner-artifacts" && import.meta.env?.DEV) {
      const urls = python.globals.get("planner_artifact_urls") as (() => PyProxyLike<unknown>) & {
        destroy(): void;
      };
      try {
        return Response.json(urls().toJs());
      } finally {
        urls.destroy();
      }
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (busy) return new Response("Session is executing", { status: 409 });
    busy = true;
    let streamOwnsBusy = false;
    try {
      const payload = (await request.json()) as Record<string, unknown>;
      if (path === "/plan" || path === "/install") {
        const roleForPath = path === "/plan" ? "planner" : "tenant";
        if (role && role !== roleForPath)
          return new Response("Session role mismatch", { status: 409 });
        role = roleForPath;
        const pending = (path === "/plan" ? plan : install)(JSON.stringify(payload));
        try {
          return new Response(await pending, { headers: { "content-type": "application/json" } });
        } finally {
          pending.destroy();
        }
      }
      if (path !== "/execute" || role === "planner")
        return new Response("Not found", { status: 404 });
      role = "tenant";
      if (
        typeof payload.source !== "string" ||
        typeof payload.execution_id !== "string" ||
        typeof payload.cell_id !== "string" ||
        !payload.cell_id
      ) {
        return new Response("Expected accepted source, execution_id and cell_id", { status: 400 });
      }
      const cellSource = payload.source;
      const executionId = payload.execution_id;
      const cellId = payload.cell_id;
      if (payload.stream === true) {
        // NDJSON: live {"type":"stream"|"boundary"|"live_stopped"} events as the
        // guest event loop flushes them, then one {"type":"result"} line with
        // the authoritative batch. The request stays busy until evaluate ends.
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();
        const sink = (line: string) => {
          void writer.write(encoder.encode(line + "\n")).catch(() => undefined);
        };
        streamOwnsBusy = true;
        void (async () => {
          let pending: PyProxyLike<string> | undefined;
          try {
            pending = evaluate(cellSource, executionId, cellId, sink);
            const result = await pending;
            await writer.write(encoder.encode(`{"type":"result","result":${result}}\n`));
            await writer.close();
          } catch (error) {
            await writer.abort(error).catch(() => undefined);
          } finally {
            pending?.destroy();
            busy = false;
          }
        })();
        return new Response(readable, { headers: { "content-type": "application/x-ndjson" } });
      }
      const pending = evaluate(cellSource, executionId, cellId);
      try {
        return new Response(await pending, { headers: { "content-type": "application/json" } });
      } finally {
        pending.destroy();
      }
    } finally {
      if (!streamOwnsBusy) busy = false;
    }
  },
};

// Only the supervisor holds this named entrypoint. No URL parsing, global
// constructors, Python callbacks or guest-controlled error text participate.
export class RuntimeControl extends WorkerEntrypoint {
  terminate(): never {
    while (true) {
      /* celld's host CPU limiter invalidates the isolate */
    }
  }
  isAlive(): boolean {
    return true;
  }
}
