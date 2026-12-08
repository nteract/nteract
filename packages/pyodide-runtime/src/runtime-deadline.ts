export interface DeadlineOptions {
  timeoutMs: number;
  terminate: () => Promise<unknown>;
  message: string;
}

/** Reject only after host termination settles, including invalidation races. */
export async function runWithDeadline<T>(
  run: () => T | Promise<T>,
  { timeoutMs, terminate, message }: DeadlineOptions,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadlineError: Error | undefined;
  let termination: Promise<unknown> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      deadlineError = new Error(message);
      termination = Promise.resolve().then(terminate);
      termination.then(() => reject(deadlineError), reject);
    }, timeoutMs);
  });
  try {
    const result = await Promise.race([Promise.resolve().then(run), timeout]);
    if (deadlineError) {
      await termination;
      throw deadlineError;
    }
    return result;
  } catch (error) {
    if (deadlineError) {
      await termination;
      throw deadlineError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
