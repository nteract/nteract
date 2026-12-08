import type { PackageManifest, PackageResult } from "./package-service.ts";
import type { PythonExecution, PythonExecutionResult, PythonLiveEvent } from "./runtime-peer.ts";

export interface PoolRuntimeInfo {
  instanceId?: string;
  linearMemory?: number;
  installed?: string[];
  included?: string[];
  startupMs?: number;
  [key: string]: unknown;
}

export interface PoolRuntime {
  info: PoolRuntimeInfo;
  execute(
    execution: PythonExecution,
    options?: { onLive?: (event: PythonLiveEvent) => void },
  ): Promise<PythonExecutionResult>;
  install?(payload: unknown): Promise<unknown>;
  dispose(): Promise<void>;
}

export interface SessionPoolOptions {
  create: () => Promise<PoolRuntime>;
  maxSessions?: number;
  warmCount?: number;
  idleMs?: number;
  clock?: () => number;
  maxSessionsPerOwner?: number;
}

type CandidateResult =
  | { runtime: PoolRuntime; error?: undefined }
  | { runtime?: undefined; error: unknown };

interface SessionEntry {
  owner: string;
  releaseOwner: () => void;
  runtime: PoolRuntime | null;
  ready: Promise<PoolRuntimeInfo> | null;
  lastUsed: number;
  busy: boolean;
  executions: Set<string>;
  packageOperations: Set<string>;
  installed: string[];
  included: string[];
  packageManifest?: PackageManifest;
  packageDamaged?: boolean;
  packageAbort: AbortController | null;
  cancelled: boolean;
  cleanupComplete: boolean;
  closing: Promise<void> | undefined;
}

function isRetainedError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    (error as { runtimeRetained?: unknown }).runtimeRetained === true
  );
}

/** Only these failures prove this session generation cannot be resumed. */
export class SessionLostError extends Error {}

/** Clean runtimes are assigned once; released tenant state is always destroyed. */
export class SessionPool {
  #create: () => Promise<PoolRuntime>;
  #sessions = new Map<string, SessionEntry>();
  #warm: Promise<CandidateResult>[] = [];
  #warmQuarantined = false;
  #closed = false;
  #clock: () => number;
  #maxSessions: number;
  #warmCount: number;
  #idleMs: number;
  #runtimeCount = 0;
  #ownerCounts = new Map<string, number>();
  #maxSessionsPerOwner: number;
  onRelease?: (key: string) => Promise<void> | void;

  constructor({
    create,
    maxSessions = 4,
    warmCount = 1,
    idleMs = 15 * 60_000,
    clock = Date.now,
    maxSessionsPerOwner = maxSessions,
  }: SessionPoolOptions) {
    if (!Number.isInteger(maxSessions) || maxSessions < 1) throw new Error("Invalid session limit");
    if (!Number.isInteger(warmCount) || warmCount < 0 || warmCount > maxSessions)
      throw new Error("Invalid warm pool size");
    if (!Number.isFinite(idleMs) || idleMs <= 0) throw new Error("Invalid idle timeout");
    if (
      !Number.isInteger(maxSessionsPerOwner) ||
      maxSessionsPerOwner < 1 ||
      maxSessionsPerOwner > maxSessions
    )
      throw new Error("Invalid owner session limit");
    this.#maxSessionsPerOwner = maxSessionsPerOwner;
    this.#create = create;
    this.#clock = clock;
    this.#maxSessions = maxSessions;
    this.#warmCount = warmCount;
    this.#idleMs = idleMs;
  }

  #fresh(): Promise<CandidateResult> {
    // Settled failures are retained for admission to report, never unhandled.
    if (this.#runtimeCount >= this.#maxSessions)
      throw new Error("Python (sandboxed) capacity reached");
    this.#runtimeCount++;
    return Promise.resolve()
      .then(this.#create)
      .then(
        (runtime): CandidateResult => {
          let disposal: Promise<void> | undefined;
          return {
            runtime: {
              info: runtime.info,
              execute: (execution, options) => runtime.execute(execution, options),
              install: (payload) => {
                if (!runtime.install)
                  return Promise.reject(new Error("Package installation is unsupported"));
                return runtime.install(payload);
              },
              dispose: () =>
                (disposal ??= Promise.resolve()
                  .then(async () => {
                    await runtime.dispose();
                    this.#runtimeCount--;
                  })
                  .catch((error) => {
                    disposal = undefined;
                    throw error;
                  })),
            },
          };
        },
        (error): CandidateResult => {
          // Trusted factory reports uncertain host cleanup; quarantine the
          // reservation rather than admitting beyond the deployment limit.
          if (!isRetainedError(error)) this.#runtimeCount--;
          return { error };
        },
      );
  }

  warm(): void {
    if (this.#closed || this.#warmQuarantined) return;
    while (this.#warm.length < this.#warmCount && this.#runtimeCount < this.#maxSessions) {
      const candidate = this.#fresh();
      this.#warm.push(candidate);
      void candidate.then((result) => {
        if ("error" in result && result.error !== undefined) {
          if (isRetainedError(result.error)) this.#warmQuarantined = true;
          const index = this.#warm.indexOf(candidate);
          if (index !== -1) this.#warm.splice(index, 1);
          // A normal startup failure can retry on later discovery. Unconfirmed
          // destruction stops background warming until provider restart, so
          // polling cannot quarantine every deployment slot after a host fault.
        }
      });
    }
  }

  async prewarm(): Promise<PoolRuntimeInfo[]> {
    this.warm();
    const results = await Promise.all(this.#warm);
    for (const result of results) {
      if ("error" in result && result.error !== undefined) throw result.error;
    }
    return results.map((result) => (result as { runtime: PoolRuntime }).runtime.info);
  }

  has(key: string): boolean {
    const session = this.#sessions.get(key);
    return !this.#closed && !!session && !session.cancelled;
  }

  async open(
    key: string,
    owner = key,
    { resumeOnly = false }: { resumeOnly?: boolean } = {},
  ): Promise<PoolRuntimeInfo> {
    if (this.#closed) throw new Error("Provider is closed");
    if (typeof key !== "string" || !key) throw new Error("Missing session identity");
    if (typeof owner !== "string" || !owner) throw new Error("Missing session owner");
    let session = this.#sessions.get(key);
    if (session) {
      if (session.owner !== owner) throw new Error("Session owner mismatch");
      if (session.cancelled) throw new SessionLostError("Session is being released");
      if (!session.ready) throw new Error("Session initialization missing");
      return session.ready;
    }
    if (resumeOnly) throw new SessionLostError("Session expired; allocate a new runtime session");
    const owned = this.#ownerCounts.get(owner) ?? 0;
    if (owned >= this.#maxSessionsPerOwner)
      throw new Error(
        "Your Python session limit was reached. Stop another notebook session and try again.",
      );
    if (this.#sessions.size >= this.#maxSessions)
      throw new Error("Python (sandboxed) capacity reached");
    const warmCandidate = this.#warm.shift();
    const candidate = warmCandidate ?? this.#fresh();
    this.#ownerCounts.set(owner, owned + 1);
    let reserved = true;
    const releaseOwner = () => {
      if (!reserved) return;
      reserved = false;
      const remaining = (this.#ownerCounts.get(owner) ?? 0) - 1;
      if (remaining > 0) this.#ownerCounts.set(owner, remaining);
      else this.#ownerCounts.delete(owner);
    };
    session = {
      owner,
      releaseOwner,
      runtime: null,
      ready: null,
      lastUsed: this.#clock(),
      busy: false,
      executions: new Set(),
      packageOperations: new Set(),
      installed: [],
      included: [],
      packageAbort: null,
      cancelled: false,
      cleanupComplete: false,
      closing: undefined,
    };
    this.#sessions.set(key, session);
    session.ready = candidate.then(async (settled) => {
      if (!settled.runtime) {
        if (warmCandidate || !isRetainedError(settled.error)) {
          releaseOwner();
          session.cleanupComplete = true;
          if (this.#sessions.get(key) === session) this.#sessions.delete(key);
        }
        throw settled.error;
      }
      const runtime = settled.runtime;
      session.runtime = runtime;
      session.installed = runtime.info.installed ?? [];
      session.included = runtime.info.included ?? [];
      if (session.cancelled || this.#sessions.get(key) !== session || this.#closed) {
        await runtime.dispose();
        releaseOwner();
        session.cleanupComplete = true;
        throw new Error("Session expired during allocation");
      }
      session.lastUsed = this.#clock();
      this.warm();
      return runtime.info;
    });
    return session.ready;
  }

  async execute(
    key: string,
    execution: PythonExecution,
    options?: { onLive?: (event: PythonLiveEvent) => void },
  ): Promise<PythonExecutionResult> {
    const session = this.#sessions.get(key);
    if (!session) throw new Error("Session expired; allocate a new runtime session");
    await session.ready;
    if (this.#sessions.get(key) !== session || session.cancelled || !session.runtime)
      throw new Error("Session was replaced");
    if (session.busy) throw new Error("Session is already executing");
    if (session.packageDamaged) throw new Error("Package state is uncertain; restart Python");
    if (session.executions.has(execution.execution_id))
      throw new Error("Execution was already accepted");
    // Bound replay bookkeeping; a new generation is explicit rather than
    // forgetting IDs and accidentally replaying side effects after reconnect.
    if (session.executions.size >= 10_000)
      throw new Error("Session execution limit reached; restart");
    session.executions.add(execution.execution_id);
    session.busy = true;
    try {
      const result = await session.runtime.execute(execution, options);
      if (this.#sessions.get(key) !== session || session.cancelled)
        throw new Error("Discarded output from expired session");
      return result;
    } catch (error) {
      await this.release(key, session);
      throw error;
    } finally {
      session.busy = false;
      session.lastUsed = this.#clock();
    }
  }

  async release(key: string, expected = this.#sessions.get(key)): Promise<void> {
    if (!expected || this.#sessions.get(key) !== expected) return;
    expected.cancelled = true;
    expected.packageAbort?.abort();
    expected.closing ??= (async () => {
      if (!expected.runtime) {
        try {
          await expected.ready;
        } catch (error) {
          if (!expected.cleanupComplete && !expected.runtime) throw error;
        }
      }
      if (!expected.cleanupComplete) {
        await expected.runtime?.dispose();
        expected.releaseOwner();
        expected.cleanupComplete = true;
      }
      await this.onRelease?.(key);
      if (this.#sessions.get(key) === expected) this.#sessions.delete(key);
    })().finally(() => {
      expected.closing = undefined;
    });
    return expected.closing;
  }

  async packages(
    key: string,
    operationId: unknown,
    operation: (session: {
      runtime: PoolRuntime;
      installed: string[];
      signal: AbortSignal;
    }) => Promise<PackageResult>,
  ): Promise<PackageResult> {
    const session = this.#sessions.get(key);
    if (!session) throw new Error("Session expired; start a new Python session");
    await session.ready;
    if (this.#sessions.get(key) !== session || session.cancelled || !session.runtime)
      throw new Error("Session was replaced");
    if (session.busy) throw new Error("Python is busy. Wait for the current operation and retry.");
    if (session.packageDamaged) throw new Error("Package state is uncertain; restart Python");
    if (
      typeof operationId !== "string" ||
      !operationId ||
      operationId.length > 128 ||
      session.packageOperations.has(operationId)
    )
      throw new Error("Package operation was already accepted or is invalid");
    if (session.packageOperations.size >= 1000)
      throw new Error("Package operation limit reached; restart Python");
    session.packageOperations.add(operationId);
    session.busy = true;
    const abort = new AbortController();
    session.packageAbort = abort;
    try {
      const result = await operation({
        runtime: session.runtime,
        installed: session.installed,
        signal: abort.signal,
      });
      if (session.cancelled || this.#sessions.get(key) !== session)
        throw new Error("Package result belongs to an expired session");
      if (result.status === "ready") {
        session.installed = result.installed;
        session.packageManifest = result.manifest;
      }
      if (result.status === "error" && result.needs_restart) session.packageDamaged = true;
      return result;
    } finally {
      session.busy = false;
      session.packageAbort = null;
      session.lastUsed = this.#clock();
    }
  }

  packageInventory(key: string): {
    installed: string[];
    included: string[];
    manifest: PackageManifest | null;
  } {
    const session = this.#sessions.get(key);
    if (!session || session.cancelled) throw new SessionLostError("Python session is unavailable");
    if (!session.runtime) throw new Error("Python session is still starting");
    if (session.packageAbort || session.packageDamaged)
      throw new Error("Package state is uncertain; restart Python");
    return {
      installed: session.installed,
      included: session.included,
      manifest: session.packageManifest ?? null,
    };
  }

  inspect(
    key: string,
  ):
    | { phase: "absent"; busy?: undefined; lastUsed?: undefined }
    | { phase: "releasing" | "ready" | "allocating"; busy: boolean; lastUsed: number } {
    const session = this.#sessions.get(key);
    if (!session) return { phase: "absent" };
    return {
      phase: session.cancelled ? "releasing" : session.runtime ? "ready" : "allocating",
      busy: session.busy,
      lastUsed: session.lastUsed,
    };
  }

  async expire(): Promise<void> {
    const now = this.#clock();
    const pending: Promise<void>[] = [];
    for (const [key, session] of this.#sessions) {
      if (session.cancelled || (!session.busy && now - session.lastUsed >= this.#idleMs))
        pending.push(this.release(key, session));
    }
    const results = await Promise.allSettled(pending);
    this.warm();
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Session cleanup failed",
      );
  }

  async close(): Promise<void> {
    this.#closed = true;
    const results = await Promise.allSettled([
      ...Array.from(this.#sessions.keys(), (key) => this.release(key)),
      ...this.#warm.splice(0).map(async (pending) => {
        const { runtime } = await pending;
        await runtime?.dispose();
      }),
    ]);
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Session cleanup failed",
      );
  }
}
