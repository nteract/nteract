import { installPackageManifest, type PackageOperationInput } from "./package-service.ts";
import { safePackageFailure, type PackageResolver } from "./package-resolver.ts";
import { SessionLostError, type SessionPool } from "./session-pool.ts";
import { PackageAdmission } from "./package-admission.ts";
import type { PythonExecution } from "./runtime-peer.ts";

export interface ProviderFenceStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

/** Internal service-binding protocol. Never mount this on a public route. */
export function createProviderService(
  pool: SessionPool,
  storage?: ProviderFenceStorage,
  packageResolver?: PackageResolver,
): { fetch(request: Request): Promise<Response> } {
  const packageAdmission = new PackageAdmission();
  // Only admission/fencing is serialized. Never hold this queue while Python
  // initializes or executes: close must be able to interrupt either operation.
  let mutations: Promise<unknown> = Promise.resolve();
  const closed = new Set<string>();
  const mutate = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = mutations.then(fn);
    mutations = next.catch(() => undefined);
    return next;
  };
  return {
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path === "/health" && request.method === "GET") {
        return Response.json({
          provider: "celld-pyodide",
          version: 1,
          packages: {
            ...packageAdmission.status,
            planner: packageResolver?.status ?? "unavailable",
          },
        });
      }
      if (
        request.method !== "POST" ||
        !["/status", "/open", "/execute", "/close", "/packages", "/packages/inventory"].includes(
          path,
        )
      ) {
        return new Response("Not found", { status: 404 });
      }
      // These identities come from the cloud's authenticated attachment, never
      // from Python or a client-selected principal. Include every authority
      // dimension to prevent sessions crossing owners/notebooks/generations.
      const body = await request.text();
      if (body.length > 1_100_000) return new Response("Request too large", { status: 413 });
      let input: unknown;
      try {
        input = JSON.parse(body);
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      if (!input || typeof input !== "object" || Array.isArray(input))
        return new Response("Invalid request", { status: 400 });
      const payload = input as Record<string, unknown>;
      const parts = [payload.ownerPrincipal, payload.notebookId, payload.sessionId];
      if (
        parts.some((part) => typeof part !== "string" || part.length === 0 || part.length > 512)
      ) {
        return new Response("Invalid session identity", { status: 400 });
      }
      const ownerPrincipal = payload.ownerPrincipal as string;
      const key = JSON.stringify(parts);
      try {
        // Inspect only the in-memory interpreter. Saved release fences and
        // notebook attachments cannot prove that a Python session survived.
        if (path === "/status")
          return Response.json({ alive: pool.has(key), busy: pool.inspect(key).busy === true });
        if (path === "/open" || path === "/close") {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
          const fence =
            "released:" +
            Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
          const { operation } = await mutate(async () => {
            if (path === "/close") {
              // Persist before cleanup, including close-before-open. A delayed
              // request must never resurrect a released session generation.
              if (storage) await storage.put(fence, true);
              else closed.add(key);
              return {
                operation: Promise.all([
                  pool.release(key),
                  packageResolver?.disposeSession?.(key),
                ]) as Promise<unknown>,
              };
            }
            if (storage ? await storage.get(fence) : closed.has(key))
              throw new SessionLostError("Session was released; allocate a new runtime session");
            return {
              operation: pool.open(key, ownerPrincipal, {
                resumeOnly: payload.resumeOnly === true,
              }) as Promise<unknown>,
            };
          });
          // Attach rejection handling before yielding the admission queue.
          const result = await operation;
          return Response.json(path === "/open" ? { info: result } : { ok: true });
        }
        if (path === "/packages/inventory") return Response.json(pool.packageInventory(key));
        if (path === "/packages") {
          try {
            return Response.json(
              await pool.packages(key, payload.operation_id, (session) =>
                packageAdmission.run(ownerPrincipal, session.signal, () =>
                  installPackageManifest(
                    { ...session, key },
                    payload as unknown as PackageOperationInput,
                    packageResolver,
                  ),
                ),
              ),
            );
          } catch (error) {
            // Never promote exception text from a resolver or Python interpreter
            // into room diagnostics: it can contain arbitrary package metadata.
            return Response.json(safePackageFailure(error));
          }
        }
        const execution = payload.execution as PythonExecution;
        if (payload.stream === true) {
          // NDJSON: advisory live events, then one {"type":"result"} line or a
          // terminal {"type":"error"} line (the HTTP status is already sent).
          const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
          const writer = writable.getWriter();
          const encoder = new TextEncoder();
          const line = (event: unknown) =>
            writer.write(encoder.encode(JSON.stringify(event) + "\n")).catch(() => undefined);
          void (async () => {
            try {
              const result = await pool.execute(key, execution, {
                onLive: (event) => void line(event),
              });
              await line({ type: "result", result });
            } catch (error) {
              await line({ type: "error", error: String(error) });
            } finally {
              await writer.close().catch(() => undefined);
            }
          })();
          return new Response(readable, { headers: { "content-type": "application/x-ndjson" } });
        }
        return Response.json(await pool.execute(key, execution));
      } catch (error) {
        return Response.json(
          {
            error: String(error),
            ...(error instanceof SessionLostError ? { code: "session_lost" } : {}),
          },
          { status: 409 },
        );
      }
    },
  };
}
