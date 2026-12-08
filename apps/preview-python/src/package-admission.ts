import { PackageOperationError } from "./package-resolver.ts";
import { PACKAGE_MAX_WAITING, PACKAGE_QUEUE_WAIT_MS } from "./package-limits.ts";

// Acquisition has 120s and installation has a separate 30s wall deadline.
// Keep FIFO positions through preceding turns and their cleanup allowance,
// instead of expiring every 20s and making
// restores race new adds during their retry backoff. No artifact buffers are
// acquired while waiting; abort removes a queued entry immediately.

interface AdmissionEntry<T> {
  owner: string;
  signal: AbortSignal;
  operation: () => Promise<T> | T;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  abort: (() => void) | undefined;
}

/** One acquisition/install buffer set for this provider, shared by adds and
 * restores. One outstanding request per owner and FIFO admission prevent an
 * owner with multiple notebooks from occupying every waiting slot.
 */
export class PackageAdmission {
  #active: AdmissionEntry<unknown> | null = null;
  #queue: AdmissionEntry<unknown>[] = [];
  #owners = new Set<string>();

  get status(): { active: boolean; waiting: number } {
    return { active: !!this.#active, waiting: this.#queue.length };
  }

  run<T>(owner: string, signal: AbortSignal, operation: () => Promise<T> | T): Promise<T> {
    signal.throwIfAborted();
    if (this.#owners.has(owner) || this.#queue.length >= PACKAGE_MAX_WAITING) {
      throw new PackageOperationError("planner_busy");
    }
    this.#owners.add(owner);
    return new Promise<T>((resolve, reject) => {
      const entry: AdmissionEntry<T> = {
        owner,
        signal,
        operation,
        resolve,
        reject,
        timer: undefined,
        abort: undefined,
      };
      const queued = entry as unknown as AdmissionEntry<unknown>;
      const remove = (error: unknown) => {
        const index = this.#queue.indexOf(queued);
        if (index < 0) return; // Active work is cancelled by its session signal.
        this.#queue.splice(index, 1);
        this.#owners.delete(owner);
        clearTimeout(entry.timer);
        if (entry.abort) signal.removeEventListener("abort", entry.abort);
        reject(error);
      };
      const enqueue = () => {
        if (signal.aborted) {
          remove(signal.reason);
          return;
        }
        if (this.#queue.length >= PACKAGE_MAX_WAITING) {
          this.#owners.delete(owner);
          if (entry.abort) signal.removeEventListener("abort", entry.abort);
          reject(new PackageOperationError("planner_busy"));
          return;
        }
        entry.timer = setTimeout(
          () => remove(new PackageOperationError("planner_busy")),
          PACKAGE_QUEUE_WAIT_MS,
        );
        this.#queue.push(queued);
        this.#pump();
      };
      entry.abort = () => remove(signal.reason);
      signal.addEventListener("abort", entry.abort, { once: true });
      enqueue();
    });
  }

  #pump(): void {
    if (this.#active) return;
    const entry = this.#queue.shift();
    if (!entry) return;
    this.#active = entry;
    clearTimeout(entry.timer);
    if (entry.abort) entry.signal.removeEventListener("abort", entry.abort);
    Promise.resolve()
      .then(() => {
        entry.signal.throwIfAborted();
        return entry.operation();
      })
      .then(entry.resolve, entry.reject)
      .finally(() => {
        this.#owners.delete(entry.owner);
        this.#active = null;
        this.#pump();
      });
  }
}
