export type PageOpenErrorLike = {
  admission?: { retry?: unknown };
  status?: number | null;
  code?: unknown;
  cleanupPromise?: PromiseLike<unknown>;
};
export type OpenPageWithRetryOptions = {
  signal: AbortSignal;
  delays?: readonly number[];
  cleanupTimeoutMs?: number;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
};

const RETRY_DELAYS = [1000, 2000, 4000, 8000, 10000];
const CLEANUP_TIMEOUT_MS = 15_000;

function transient(error: unknown): boolean {
  const err = error as PageOpenErrorLike | null | undefined;
  if (!err) return false;
  // A permanent native refusal (for example a refused signing key) cannot be
  // fixed by reopening with the same tab identity.
  if (err.admission?.retry === "stop") return false;
  if (err.status != null) return err.status >= 500;
  return (
    typeof err.code === "string" &&
    ["NETWORK_ERROR", "REQUEST_TIMEOUT", "INVALID_RESPONSE"].includes(err.code)
  );
}

function wait(
  delay: number,
  signal: AbortSignal,
  schedule: typeof globalThis.setTimeout,
  cancel: typeof globalThis.clearTimeout,
): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      cancel(timer);
      reject(signal.reason);
    };
    const timer = schedule(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForCleanup(
  cleanup: PromiseLike<unknown>,
  signal: AbortSignal,
  timeoutMs: number,
  schedule: typeof globalThis.setTimeout,
  cancel: typeof globalThis.clearTimeout,
): Promise<void> {
  signal.throwIfAborted();

  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  let onAbort: (() => void) | undefined;
  const interrupted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    timer = schedule(
      () =>
        reject(
          Object.assign(
            Error(
              "The previous Page connection is still closing. Please reload before trying again.",
            ),
            { code: "PAGE_CLEANUP_PENDING" },
          ),
        ),
      timeoutMs,
    );
  });
  try {
    await Promise.race([
      Promise.resolve(cleanup).catch((cause) => {
        throw Object.assign(
          Error(
            "The previous Page connection could not close. Please reload before trying again.",
            { cause },
          ),
          { code: "PAGE_CLEANUP_FAILED" },
        );
      }),
      interrupted,
    ]);
  } finally {
    if (timer !== undefined) cancel(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

// Opening an existing Page is safe to repeat after a temporary connection
// failure. Creation and tool mutations do not use this retry loop.

export async function openPageWithRetry<T extends { close(): PromiseLike<unknown> | unknown }>(
  openPage: () => Promise<T>,
  {
    signal,
    delays = RETRY_DELAYS,
    cleanupTimeoutMs = CLEANUP_TIMEOUT_MS,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: cancel = globalThis.clearTimeout,
  }: OpenPageWithRetryOptions,
): Promise<T> {
  if (!Number.isFinite(cleanupTimeoutMs) || cleanupTimeoutMs <= 0)
    throw new TypeError("Page cleanup needs a positive, finite timeout");
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const session = await openPage();
      // The underlying open may finish after navigation or an account change.
      // It still owns resources, but must never become the visible editor.
      if (signal.aborted) {
        await session.close();
        signal.throwIfAborted();
      }
      return session;
    } catch (error) {
      signal.throwIfAborted();
      if (!transient(error) || attempt >= delays.length) throw error;
      // Failure is already visible to direct PageSession callers. This bounded
      // retry gate neither frees a live native backend nor opens a new signer
      // while the previous one still owns the same Page's replica.
      const err = error as PageOpenErrorLike | null | undefined;
      if (err?.cleanupPromise)
        await waitForCleanup(err.cleanupPromise, signal, cleanupTimeoutMs, schedule, cancel);
    }
    await wait(delays[attempt], signal, schedule, cancel);
  }
}
