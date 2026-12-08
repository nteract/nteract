import { defer, firstValueFrom, ReplaySubject, share } from "rxjs";

export interface RuntimeControlEntrypoint {
  terminate(): Promise<void>;
  isAlive(): Promise<boolean>;
}

export interface LoadedPythonStub {
  getEntrypoint(
    name: "RuntimeControl",
    options?: { limits?: { cpuMs?: number; subRequests?: number } },
  ): RuntimeControlEntrypoint;
  getEntrypoint(
    name: null,
    options?: { limits?: { cpuMs?: number; subRequests?: number } },
  ): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  dispose(): void;
}

/** Control methods contain no guest dispatch; only the host can invalidate entry. */
export function retryableTermination<T>(terminate: () => Promise<T>): () => Promise<T> {
  const termination$ = defer(terminate).pipe(
    share({
      connector: () => new ReplaySubject<T>(1),
      resetOnError: true,
      resetOnComplete: false,
      resetOnRefCountZero: false,
    }),
  );
  return () => firstValueFrom(termination$);
}

export async function terminateLoadedPython(
  stub: Pick<LoadedPythonStub, "getEntrypoint">,
): Promise<void> {
  const control = () =>
    stub.getEntrypoint("RuntimeControl", {
      limits: { cpuMs: 10, subRequests: 0 },
    });
  try {
    await control().terminate();
  } catch {
    // Neither a CPU-looking guest error nor this call returning proves death.
  }
  let probeError: unknown;
  try {
    await control().isAlive();
  } catch (error) {
    probeError = error;
  }
  // celld rejects invalidated RPC entry before entering JavaScript. Guest
  // exceptions are wrapped as "rejected: ..." and must not match this marker.
  const message =
    probeError && typeof probeError === "object" && "message" in probeError
      ? (probeError as { message?: unknown }).message
      : undefined;
  if (message !== "Python runtime invalidated after execution termination; recreate the worker") {
    throw new Error("Python host did not confirm session invalidation", { cause: probeError });
  }
}
